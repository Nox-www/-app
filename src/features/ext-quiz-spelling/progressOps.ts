/**
 * 工单 #08 · 文件 ⑤  ——  src/features/ext-quiz-spelling/progressOps.ts
 * --------------------------------------------------------
 * 本插件唯一的「进度写入 + 事件广播」出口，全部经由 core 的
 * repositories / EbbinghausScheduler / eventBus，绝不自己拼 SQL。
 *
 * 三条关键设计：
 *   1. 拼错一次只累加 spellingWrongCount（+ updatedAt / deviceId 由 repositories 自动补齐，
 *      并在同一事务写 sync_oplog，满足双安卓 LWW 合并），
 *      **不动 colorTag / ebbinghausStage / nextReviewDate / lastStudiedAt** ——
 *      一次手滑不该把艾宾浩斯计划打回原点，也不该让核心背词页误判「今天已标记过」。
 *   2. 一个词默写收尾时才用 applyFeedbackToProgress 走完整状态机：
 *        一次拼对 -> know(蓝) ；拼错过但最终拼对 -> fuzzy(黄) ；看答案 -> unfamiliar(红，进生词本)。
 *      此时把 spellingWrongCount 还原为「已逐次累加过的值」，避免核心纯函数再 +1 造成重复计数。
 *   3. 每次判定都广播 'word:reviewed'；整轮结束广播 'session:finished'
 *      （触发外部 SKILL.md 重写与 WebDAV 后台同步）。
 */

import type { WordStudyProgress } from '@core/contracts/types';
import { getDeviceId } from '@core/database/schema';
import { wordProgressRepository } from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import {
  applyFeedbackToProgress,
  todayDateKey,
  type ReviewFeedback,
} from '@core/scheduler/EbbinghausScheduler';

import { CHOICE_PRACTICE_MODE, SPELLING_PRACTICE_MODE } from './types';
import type { SpellingOutcome } from './types';

/**
 * 拼错一次：累加 word_progress.spellingWrongCount 并广播 'word:spellingError'。
 * 返回落库后的最新进度（失败返回 null，页面据此决定是否重试，绝不中断作答流程）。
 */
export async function recordSpellingError(
  wordId: string,
  input: string
): Promise<WordStudyProgress | null> {
  try {
    const deviceId = await getDeviceId();
    const existing = await wordProgressRepository.get(wordId);
    const base =
      existing !== null
        ? existing
        : wordProgressRepository.createDefault(wordId, deviceId, Date.now());

    const { unfamiliarCount: _skipUnfam, unfamiliarUpdatedAt: _skipUnfamTs, ...restBase } = base;
    const next: WordStudyProgress = {
      ...restBase,
      spellingWrongCount: base.spellingWrongCount + 1,
      deviceId,
      updatedAt: Date.now(),
    };
    const saved = await wordProgressRepository.upsert(next);

    await eventBus.emit('word:spellingError', { wordId, input });
    return saved;
  } catch (error: unknown) {
    console.warn('[ext-quiz-spelling] 拼写错误计数写入失败：', wordId, error);
    return null;
  }
}

/** 通用收尾：跑一遍艾宾浩斯状态机并落库 + 广播 'word:reviewed' */
async function commitReview(
  wordId: string,
  feedback: ReviewFeedback,
  mode: typeof SPELLING_PRACTICE_MODE | typeof CHOICE_PRACTICE_MODE
): Promise<WordStudyProgress | null> {
  try {
    const deviceId = await getDeviceId();
    const dateKey = todayDateKey();
    const base = await wordProgressRepository.get(wordId);
    const next = applyFeedbackToProgress(base, wordId, feedback, dateKey, deviceId, mode);

    // 拼写错误已在 recordSpellingError 里逐次累加过，避免 applyFeedbackToProgress 重复 +1
    if (base !== null) {
      next.spellingWrongCount = base.spellingWrongCount;
    }

    // 非标熟场景不携带可能过期的 unfamiliarCount，让 upsertWordProgress 在事务内原子保留最新不熟度
    let toPersist: WordStudyProgress = next;
    if (next.colorTag !== 'mastered_green') {
      const { unfamiliarCount: _skipUnfam, unfamiliarUpdatedAt: _skipUnfamTs, ...restNext } = next;
      toPersist = restNext;
    }

    const saved = await wordProgressRepository.upsert(toPersist);
    await eventBus.emit('word:reviewed', {
      wordId,
      isCorrect: feedback === 'know' || feedback === 'mastered',
      mode,
    });
    return saved;
  } catch (error: unknown) {
    console.warn('[ext-quiz-spelling] 复习进度写入失败：', wordId, error);
    return null;
  }
}

/**
 * 默写收尾：
 *   - outcome = 'correct' 且 wrongAttempts = 0 -> know（蓝，推进艾宾浩斯阶段）
 *   - outcome = 'correct' 且 wrongAttempts > 0 -> fuzzy（黄，明天必须再复习）
 *   - outcome = 'revealed'（看答案 / 放弃）      -> unfamiliar（红，自动进生词本）
 */
export async function commitSpellingResult(
  wordId: string,
  outcome: SpellingOutcome,
  wrongAttempts: number
): Promise<WordStudyProgress | null> {
  const feedback: ReviewFeedback =
    outcome === 'revealed' ? 'unfamiliar' : wrongAttempts <= 0 ? 'know' : 'fuzzy';
  return commitReview(wordId, feedback, SPELLING_PRACTICE_MODE);
}

/** 互选答题收尾：答对 know（蓝）/ 答错 fuzzy（黄，明天再见一次） */
export async function commitChoiceAnswer(
  wordId: string,
  isCorrect: boolean
): Promise<WordStudyProgress | null> {
  return commitReview(wordId, isCorrect ? 'know' : 'fuzzy', CHOICE_PRACTICE_MODE);
}

/** 整轮结束：广播 'session:finished'，触发外部 SKILL.md 更新与 WebDAV 同步 */
export async function finishQuizSession(studiedCount: number, dateKey?: string): Promise<void> {
  try {
    await eventBus.emit('session:finished', {
      studiedCount,
      date: dateKey !== undefined && dateKey.trim().length > 0 ? dateKey : todayDateKey(),
    });
  } catch (error: unknown) {
    console.warn('[ext-quiz-spelling] session:finished 广播失败：', error);
  }
}
