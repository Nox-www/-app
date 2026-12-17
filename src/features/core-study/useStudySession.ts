/**
 * 工单 #05 · 文件 ⑥  ——  src/features/core-study/useStudySession.ts
 * --------------------------------------------------------
 * 背词会话控制器（两种模式共用同一份状态，顶部可无缝切换）：
 *   - 装载会话词条 + 已有进度
 *   - 提交反馈：EbbinghausScheduler 纯函数算新状态 -> wordProgressRepository.upsert 落库
 *     （repositories 内部自动 updatedAt = Date.now() + 写 sync_oplog，满足双安卓 LWW 合并）
 *   - 生词(红) 自动进生词本、熟词(绿) 移出复习队列（applyFeedbackToProgress 已处理）
 *   - 加餐词完成初记后标记 isConsumed
 *   - 整组完成：写 List 首学日期 / 打勾到期复习阶段，并广播
 *     'list:completed' 与 'session:finished'（触发外部 SKILL.md 更新与 WebDAV 同步）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { audioService } from '@core/audio/AudioService';
import type { PracticeMode, Word } from '@core/contracts/types';
import { getDeviceId } from '@core/database/schema';
import {
  consumeExtraWordsForDate,
  formatDateKey,
  wordProgressRepository,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import { applyFeedbackToProgress } from '@core/scheduler/EbbinghausScheduler';
import {
  completeStudyUnit,
  saveUnitRevealProgress,
} from '@core/scheduler/flexiblePlanRepository';
import { useAppStore } from '@core/state/appStore';

import { loadStudySession } from './sessionData';
import { summarizeFeedback } from './studyHelpers';
import type {
  FeedbackMap,
  ProgressMap,
  SessionPayload,
  SessionSummary,
  SessionWordItem,
  StudyFeedback,
} from './types';

export type StudySessionStatus = 'loading' | 'ready' | 'error' | 'finished';

export interface UseStudySessionOptions {
  dateKey: string;
  bookId: string | null;
  dailyNewListQuota: number;
  listId: string | null;
  /** 当前练习模式（列表遮挡 / 汉→英闪卡），写入 lastPracticeMode */
  practiceMode: PracticeMode;
  accent: 'us' | 'uk';
}

export interface StudySessionController {
  status: StudySessionStatus;
  errorMessage: string | null;
  payload: SessionPayload | null;
  items: SessionWordItem[];
  progressById: ProgressMap;
  feedbackById: FeedbackMap;
  summary: SessionSummary;
  reload: () => Promise<void>;
  speak: (word: Word) => void;
  submitFeedback: (item: SessionWordItem, feedback: StudyFeedback) => Promise<void>;
}

const EMPTY_ITEMS: readonly SessionWordItem[] = [];
const EMPTY_PROGRESS: ProgressMap = {};
const EMPTY_FEEDBACK: FeedbackMap = {};

function colorTagToFeedback(tag: string): StudyFeedback | undefined {
  if (tag === 'mastered_green') return 'mastered';
  if (tag === 'known_blue') return 'know';
  if (tag === 'fuzzy_yellow') return 'fuzzy';
  if (tag === 'unfamiliar_red') return 'unfamiliar';
  return undefined;
}

/**
 * 整组收尾：
 * - 指定 List 练习绝不自动代打卡或登记整日完成；
 * - 今日任务模式：严格校验某单元的全部词均已完成反馈（绝不凭 touched 误判整组完成，
 *   也不会因跨组词去重而误把另一组标为已完成），并通过与首页共用的 completeStudyUnit 落盘。
 */
async function finalizeStudySession(
  payload: SessionPayload,
  feedbackById: FeedbackMap,
  dateKey: string
): Promise<void> {
  if (!payload.isTargetedListPractice && payload.planContext) {
    const { bookId, activeDay, lists, reviewIntervals, dailyNewListQuota, units } =
      payload.planContext;
    // 仅记录本次会话中真正被学习过且归属该 listId 的词，避免去重跨组误判
    const completedWordIdsByList = new Map<string, Set<string>>();
    for (const item of payload.items) {
      if (feedbackById[item.key] === undefined) continue;
      if (item.listId) {
        const set = completedWordIdsByList.get(item.listId) ?? new Set<string>();
        set.add(item.word.id);
        completedWordIdsByList.set(item.listId, set);
      }
    }

    for (const unit of units) {
      if (!unit.listId || unit.wordIds.length === 0) continue;
      const doneInThisList = completedWordIdsByList.get(unit.listId);
      if (!doneInThisList) continue;
      const allWordsCompleted = unit.wordIds.every((wid) => doneInThisList.has(wid));
      if (!allWordsCompleted) continue;

      const revealedWordIds: Record<string, boolean> = {};
      for (const wid of unit.wordIds) revealedWordIds[wid] = true;

      await completeStudyUnit({
        bookId,
        day: activeDay,
        unit,
        lists,
        reviewIntervals,
        dailyNewListQuota,
        todayKey: dateKey,
        source: 'study_session',
        revealedWordIds,
      });

      await eventBus.emit('list:completed', { listId: unit.listId, date: dateKey });
    }
  }

  await eventBus.emit('session:finished', { studiedCount: payload.items.length, date: dateKey });
}

export function useStudySession(options: UseStudySessionOptions): StudySessionController {
  const { dateKey, bookId, dailyNewListQuota, listId, practiceMode, accent } = options;

  const [status, setStatus] = useState<StudySessionStatus>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [payload, setPayload] = useState<SessionPayload | null>(null);
  const [progressById, setProgressById] = useState<ProgressMap>(EMPTY_PROGRESS);
  const [feedbackById, setFeedbackById] = useState<FeedbackMap>(EMPTY_FEEDBACK);

  const finishedRef = useRef(false);
  const practiceModeRef = useRef<PracticeMode>(practiceMode);
  practiceModeRef.current = practiceMode;

  // 进度镜像：连续快速点击同一词时也能拿到最新进度，避免闭包读到旧值
  const progressRef = useRef<ProgressMap>(EMPTY_PROGRESS);
  progressRef.current = progressById;

  const load = useCallback(async () => {
    finishedRef.current = false;
    setStatus('loading');
    setErrorMessage(null);
    setFeedbackById(EMPTY_FEEDBACK);
    setProgressById(EMPTY_PROGRESS);

    try {
      const loaded = await loadStudySession({ dateKey, bookId, dailyNewListQuota, listId });

      const entries = await Promise.all(
        loaded.items.map(async (item) => {
          const progress = await wordProgressRepository.get(item.word.id);
          return progress !== null ? ([item.word.id, progress, item.key] as const) : null;
        })
      );

      const map: ProgressMap = {};
      const restoredFeedback: FeedbackMap = {};
      for (const entry of entries) {
        if (entry !== null) {
          const [wordId, progress, itemKey] = entry;
          map[wordId] = progress;
          if (progress.lastStudiedAt > 0 && formatDateKey(new Date(progress.lastStudiedAt)) === dateKey) {
            const restored = colorTagToFeedback(progress.colorTag);
            if (restored !== undefined) {
              restoredFeedback[itemKey] = restored;
            }
          }
        }
      }

      setPayload(loaded);
      setProgressById(map);
      setFeedbackById(restoredFeedback);
      setStatus('ready');
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[core-study] 会话装载失败：', error);
      setErrorMessage(message);
      setStatus('error');
    }
  }, [dateKey, bookId, dailyNewListQuota, listId]);

  useEffect(() => {
    void load();
  }, [load]);

  const speak = useCallback(
    (word: Word) => {
      void audioService.speakWord(word.spelling, accent);
    },
    [accent]
  );

  const submitFeedback = useCallback(
    async (item: SessionWordItem, feedback: StudyFeedback) => {
      try {
        const deviceId = await getDeviceId();
        const next = applyFeedbackToProgress(
          progressRef.current[item.word.id] ?? null,
          item.word.id,
          feedback,
          dateKey,
          deviceId,
          practiceModeRef.current
        );
        const saved = await wordProgressRepository.upsert(next);

        progressRef.current = { ...progressRef.current, [item.word.id]: saved };
        setProgressById(progressRef.current);
        setFeedbackById((prev) => ({ ...prev, [item.key]: feedback }));

        void eventBus.emit('word:reviewed', {
          wordId: item.word.id,
          isCorrect: feedback === 'know' || feedback === 'mastered',
          mode: practiceModeRef.current,
        });

        // 首个词反馈仅记录「已开始」（写入单元揭词进度，绝不提前登记首学完成或打卡）
        if (
          !payload?.isTargetedListPractice &&
          payload?.planContext &&
          item.listId !== null
        ) {
          const matchingUnit = payload.planContext.units.find((u) => u.listId === item.listId);
          if (matchingUnit) {
            void saveUnitRevealProgress({
              bookId: payload.planContext.bookId,
              unitId: matchingUnit.id,
              revealedWordIds: { [item.word.id]: true },
            });
          }
        }

        // 加餐词完成初记 -> 标记已消费（明天不会重复出现在今日队列里）
        if (item.extra !== null && !item.extra.isConsumed) {
          await consumeExtraWordsForDate(item.extra.targetDate, [item.word.id]);
        }
      } catch (error: unknown) {
        console.warn('[core-study] 保存复习反馈失败：', item.word.spelling, error);
      }
    },
    [dateKey, payload]
  );

  // 整组完成检测（幂等，只收尾一次）
  useEffect(() => {
    if (status !== 'ready' || payload === null || payload.items.length === 0) return;
    if (finishedRef.current) return;
    const allDone = payload.items.every((item) => feedbackById[item.key] !== undefined);
    if (!allDone) return;

    finishedRef.current = true;
    void finalizeStudySession(payload, feedbackById, dateKey)
      .then(() => {
        setStatus('finished');
        useAppStore.getState().bumpPlanRevision();
        void useAppStore.getState().refreshToday();
      })
      .catch((error: unknown) => {
        console.error('[core-study] 会话收尾失败：', error);
        setStatus('finished');
      });
  }, [status, payload, feedbackById, dateKey]);

  const items = payload !== null ? payload.items : EMPTY_ITEMS;

  const summary = useMemo(
    () => summarizeFeedback(items, feedbackById),
    [items, feedbackById]
  );

  return {
    status,
    errorMessage,
    payload,
    items: items as SessionWordItem[],
    progressById,
    feedbackById,
    summary,
    reload: load,
    speak,
    submitFeedback,
  };
}
