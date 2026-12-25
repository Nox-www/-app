/**
 * src/features/ext-quiz-center/quizAnalytics.ts
 * --------------------------------------------------------
 * Parro 测验核心分析纯函数层（零 RN 依赖，100% 单元测试可覆盖）：
 *   1. 方案 A 多轮综合加权错误率（样本量 × 轮次指数衰减 r = 0.4）
 *   2. 拼写错因自动分类（漏字母 / 错位 / 元音双写 / 空白 / 其他）
 *   3. 重点关注单词（顽固错词）排序与隐性卡壳词提取
 *   4. 极简压缩 AI 报告请求包生成（无论 20 词还是 500 词，输入恒定 ~350 tokens）
 */

export const DEFAULT_ROUND_DECAY = 0.4;
export const DEFAULT_SLOW_THRESHOLD_MS = 6000;

export type QuizModeKind = 'spelling' | 'choice';
export type QuizTierKind = 'normal' | 'diagnostic';

export type QuizOriginKind =
  | 'ai_recommend'
  | 'notebook'
  | 'list'
  | 'mastered'
  | 'starred'
  | 'unfamiliar_rank'
  | 'diagnostic'
  | 'today'
  | 'custom';

export type SpellingErrorCategory =
  | 'blank'
  | 'missing_letters'
  | 'transposition'
  | 'vowel_or_double'
  | 'other';

export type QuizMicroActionType =
  | 'play_audio'
  | 'first_input'
  | 'edit_backspace'
  | 'submit_wrong'
  | 'retype_start'
  | 'submit_correct'
  | 'manual_next'
  | 'choice_correct'
  | 'choice_wrong'
  | 'reveal_answer'
  | 'inspect_option'
  | 'open_dictionary'
  | 'toggle_mastered'
  | 'toggle_bookmark'
  | 'decrement_unfamiliar'
  | 'go_previous';

export interface QuizWordActionEvent {
  /** 所属轮次（1, 2, ...） */
  round: number;
  /** 小动作类型 */
  type: QuizMicroActionType;
  /** 相对本题出现时的毫秒偏移 */
  atMs: number;
  /** 精确原样载荷（如错拼字形、重拼字形、误选词、删改前草稿、查词对象） */
  value?: string;
  /** 补充元信息（如错误类别、看答案耗时 ms、是否听音后答对等） */
  meta?: string;
}

export interface QuizRoundRecord {
  roundNumber: number;
  totalCount: number;
  wrongCount: number;
  /** 本轮局部错误率 0~100（保留 1 位小数） */
  errorPct: number;
  durationMs: number;
}

export interface QuizWordOutcome {
  wordId: string;
  spelling: string;
  meaning: string;
  /** 出现错误的轮次序号数组（如 [1, 2] 表示第 1、2 轮都错了） */
  wrongRounds: number[];
  /** 本场所有错拼/误选原样记录（按时间顺序，完整保留每次错字长什么样） */
  wrongAttempts?: string[];
  /** 最后一次答错时用户输入（拼写题） */
  lastWrongInput?: string;
  /** 最后一次答错时误选的单词（选择题） */
  confusedWithSpelling?: string;
  /** 拼写错因分类 */
  errorCategory?: SpellingErrorCategory;
  /** 本场该词首次作答耗时（ms） */
  firstAttemptMs: number;
  /** 本场该词累计最高单次思考耗时（ms） */
  maxElapsedMs: number;
  /** 盯题到首次敲键盘前的犹豫思考时长（ms） */
  thinkBeforeTypeMs?: number;
  /** 主动点击播放音频提示总次数 */
  audioPlayCount?: number;
  /** 是否在提交作答前借助了音频提示 */
  audioPlayedBeforeSubmit?: boolean;
  /** 拼错看到正确答案后，是否最终亲手重拼正确 */
  retypedCorrectlyAfterWrong?: boolean;
  /** 拼错后未重拼直接点「下一个」跳过的次数 */
  skippedAfterWrongCount?: number;
  /** 看到正确答案后停顿观察了多久才开始重拼（ms） */
  answerStudyMs?: number;
  /** 输入途中退格/修改次数 */
  backspaceCount?: number;
  /** 选择题答题后点看干扰项或长按查词次数 */
  inspectCount?: number;
  /** 选择题未选直接点「看答案」 */
  revealedDirectly?: boolean;
  /** 按时间顺序完整记录的每一个小动作 */
  actions?: QuizWordActionEvent[];
  /** 记录快照时的不熟度 */
  unfamiliarSnapshot?: number;
  /** 记录快照时是否星标 */
  starredSnapshot?: boolean;
}

export interface QuizBehaviorSummary {
  totalRecordedActions: number;
  totalAudioClicks: number;
  wordsUsingAudioHint: number;
  audioHintCorrectWords: QuizWordOutcome[];
  hesitantRevisedWords: QuizWordOutcome[];
  wordsRetypedAfterWrong: number;
  wordsSkippedAfterWrong: number;
  totalBackspaces: number;
  totalOptionInspects: number;
  avgThinkBeforeTypeMs: number;
}

export interface QuizAiFocusNote {
  wordId: string;
  spelling: string;
  tip: string;
}

export interface QuizAiWordDetail {
  word: string;
  mnemonic?: string;
  confusable?: string;
  exampleEn?: string;
  exampleZh?: string;
}

export interface QuizAiShortStory {
  title: string;
  contentEn: string;
  contentZh: string;
}

export interface QuizAiReportResult {
  status: 'pending' | 'ready' | 'failed' | 'awaiting_adapter' | 'error';
  providerName: string;
  generatedAt: number;
  summary: string;
  weaknessPatterns: string[];
  focusNotes: QuizAiFocusNote[];
  nextActionTip: string;
  recommendedWordIds: string[];
  /** v1.1 Grok Bot × WebDAV 协议扩展字段 */
  schemaVersion?: string;
  /** 实际提交到 Webhook 与坚果云 /VocabSync/reports/{remoteQuizId}.json 对应的 quiz_id */
  remoteQuizId?: string;
  /** Webhook 收到 HTTP 200 接单时间戳（ms） */
  submittedAt?: number;
  /** 本次提交时对应的测验轮次数（用于多轮重测后提示可重新分析） */
  submittedRoundCount?: number;
  /** 70s 轮询窗口结束后是否仍为 pending（停止自动轮询，改为手动刷新） */
  pollExhausted?: boolean;
  wordDetails?: QuizAiWordDetail[];
  shortStory?: QuizAiShortStory | null;
  /** 唯一串讲音频路径，如 /VocabSync/audio/{quiz_id}/review_mix.mp3 */
  reviewMixAudioPath?: string;
  /** Bot 推荐的下一轮英文词表 */
  recommendedNextWords?: string[];
  errorMessage?: string;
}

export interface QuizComputedMetrics {
  /** 方案 A 综合加权错误率 0~1 */
  weightedErrorRate: number;
  /** 方案 A 综合加权错误率百分比 0~100（1 位小数） */
  weightedErrorPct: number;
  /** 第 1 轮冷测错误率 0~1 */
  firstRoundErrorRate: number;
  /** 第 1 轮冷测错误率百分比 0~100（1 位小数） */
  firstRoundErrorPct: number;
  /** 各轮次实际生效权重占比（总和 = 1） */
  effectiveRoundWeights: number[];
  /** 首轮总词数 */
  totalWords: number;
  /** 首轮错词数 */
  firstRoundWrong: number;
  /** 最后一轮仍错词数 */
  finalRoundWrong: number;
  /** 轮次数 */
  roundCount: number;
  /** 测验总耗时（ms） */
  totalDurationMs: number;
  /** 平均每题耗时（ms） */
  avgMsPerWord: number;
}

export interface QuizSessionRecord {
  id: string;
  startedAt: number;
  finishedAt: number;
  updatedAt: number;
  /** "YYYY-MM-DD" */
  dateKey: string;
  /** 当日第几次测验（1, 2, 3...） */
  daySequence: number;
  quizKind: QuizTierKind;
  mode: QuizModeKind;
  sourceKind: QuizOriginKind;
  sourceLabel: string;
  listId?: string | null;
  /** 首轮考过的全部单词 ID（用于「再测一次」与候选词参考） */
  initialWordIds: string[];
  /** 每一轮的统计记录 */
  rounds: QuizRoundRecord[];
  /** 错词与隐性卡壳词的明细（避免 500 词全量膨胀存储） */
  wordOutcomes: QuizWordOutcome[];
  metrics: QuizComputedMetrics;
  aiReport?: QuizAiReportResult | null;
}

export interface ErrorBreakdownItem {
  category: SpellingErrorCategory;
  label: string;
  count: number;
  pct: number;
}

export interface CompactAiReportPayload {
  quizKind: QuizTierKind;
  mode: QuizModeKind;
  sourceLabel: string;
  dateKey: string;
  totalWords: number;
  roundCount: number;
  weightedErrorPct: number;
  firstRoundErrorPct: number;
  avgSecPerWord: number;
  roundsSummary: Array<{ round: number; wrong: number; total: number; pct: number }>;
  errorBreakdown: ErrorBreakdownItem[];
  topFocusWords: Array<{
    wordId: string;
    spelling: string;
    meaning: string;
    wrongRounds: number[];
    wrongInput?: string;
    confusedWith?: string;
    unfamiliarCount: number;
    starred: boolean;
  }>;
  slowWords: Array<{ wordId: string; spelling: string; seconds: number }>;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 方案 A：样本量 × 轮次指数衰减加权错误率
 *   ER = sum(w_k * E_k) / sum(w_k * N_k),  w_k = decay^(k - 1), 默认 decay = 0.4
 */
export function computeWeightedErrorRate(
  rounds: readonly Pick<QuizRoundRecord, 'totalCount' | 'wrongCount' | 'durationMs'>[],
  decay: number = DEFAULT_ROUND_DECAY
): QuizComputedMetrics {
  const safeDecay = Number.isFinite(decay) && decay > 0 && decay <= 1 ? decay : DEFAULT_ROUND_DECAY;
  const validRounds = rounds.filter(
    (r) => typeof r.totalCount === 'number' && Number.isFinite(r.totalCount) && r.totalCount > 0
  );
  if (validRounds.length === 0) {
    return {
      weightedErrorRate: 0,
      weightedErrorPct: 0,
      firstRoundErrorRate: 0,
      firstRoundErrorPct: 0,
      effectiveRoundWeights: [],
      totalWords: 0,
      firstRoundWrong: 0,
      finalRoundWrong: 0,
      roundCount: 0,
      totalDurationMs: 0,
      avgMsPerWord: 0,
    };
  }

  let numerator = 0;
  let denominator = 0;
  let totalDurationMs = 0;
  let totalAttemptedItems = 0;
  const rawTerms: number[] = [];

  for (let i = 0; i < validRounds.length; i += 1) {
    const r = validRounds[i];
    const n = Math.max(1, Math.floor(r.totalCount));
    const e = Math.max(0, Math.min(n, Math.floor(r.wrongCount)));
    const w = Math.pow(safeDecay, i);
    numerator += w * e;
    denominator += w * n;
    rawTerms.push(w * n);
    totalDurationMs += Math.max(0, Math.floor(r.durationMs ?? 0));
    totalAttemptedItems += n;
  }

  const weightedErrorRate = denominator > 0 ? Math.max(0, Math.min(1, numerator / denominator)) : 0;
  const first = validRounds[0];
  const last = validRounds[validRounds.length - 1];
  const firstN = Math.max(1, Math.floor(first.totalCount));
  const firstE = Math.max(0, Math.min(firstN, Math.floor(first.wrongCount)));
  const lastN = Math.max(1, Math.floor(last.totalCount));
  const lastE = Math.max(0, Math.min(lastN, Math.floor(last.wrongCount)));
  const firstRoundErrorRate = firstE / firstN;

  return {
    weightedErrorRate,
    weightedErrorPct: round1(weightedErrorRate * 100),
    firstRoundErrorRate,
    firstRoundErrorPct: round1(firstRoundErrorRate * 100),
    effectiveRoundWeights: rawTerms.map((t) => (denominator > 0 ? t / denominator : 0)),
    totalWords: firstN,
    firstRoundWrong: firstE,
    finalRoundWrong: lastE,
    roundCount: validRounds.length,
    totalDurationMs,
    avgMsPerWord: totalAttemptedItems > 0 ? Math.round(totalDurationMs / totalAttemptedItems) : 0,
  };
}

/** 拼写错误自动归类（纯本地启发式） */
export function classifySpellingError(expected: string, typed: string): SpellingErrorCategory {
  const a = expected.trim().toLowerCase().replace(/\s+/g, '');
  const b = typed.trim().toLowerCase().replace(/\s+/g, '');
  if (b.length === 0) return 'blank';
  if (a === b) return 'other';

  // 相邻字母颠倒（如 teh / the, recieve / receive）
  if (a.length === b.length) {
    const diffs: number[] = [];
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) diffs.push(i);
    }
    if (diffs.length === 2 && diffs[1] === diffs[0] + 1 && a[diffs[0]] === b[diffs[1]] && a[diffs[1]] === b[diffs[0]]) {
      return 'transposition';
    }
    // 仅元音差异（a/e/i/o/u/y）
    const isVowel = (ch: string) => 'aeiouy'.includes(ch);
    if (diffs.length > 0 && diffs.every((idx) => isVowel(a[idx]) && isVowel(b[idx]))) {
      return 'vowel_or_double';
    }
  }

  // 双写字母漏写或多写（去重连续同字母后完全相同，如 accomodate vs accommodate）
  const dedupe = (s: string) => s.replace(/(.)\1+/g, '$1');
  if (dedupe(a) === dedupe(b)) {
    return 'vowel_or_double';
  }

  // 漏写字母（输入明显比标准答案短，且大部分字符按序出现在答案中）
  if (b.length < a.length) {
    let bi = 0;
    for (let ai = 0; ai < a.length && bi < b.length; ai += 1) {
      if (a[ai] === b[bi]) bi += 1;
    }
    if (bi >= Math.max(1, b.length - 1)) {
      return 'missing_letters';
    }
  }

  return 'other';
}

const ERROR_CATEGORY_LABELS: Record<SpellingErrorCategory, string> = {
  blank: '完全遗忘/空白',
  missing_letters: '漏写字母',
  transposition: '字母顺序颠倒',
  vowel_or_double: '元音/双写失误',
  other: '词尾/拼写偏差',
};

export function errorCategoryLabel(cat: SpellingErrorCategory): string {
  return ERROR_CATEGORY_LABELS[cat] ?? '拼写偏差';
}

/** 汇总拼写错误类型分布 */
export function summarizeErrorBreakdown(outcomes: readonly QuizWordOutcome[]): ErrorBreakdownItem[] {
  const wrongOnes = outcomes.filter((o) => o.wrongRounds.length > 0);
  if (wrongOnes.length === 0) return [];
  const counts = new Map<SpellingErrorCategory, number>();
  for (const item of wrongOnes) {
    const cat = item.errorCategory ?? 'other';
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  const total = wrongOnes.length;
  return Array.from(counts.entries())
    .map(([category, count]) => ({
      category,
      label: errorCategoryLabel(category),
      count,
      pct: Math.round((count / total) * 100),
    }))
    .sort((a, b) => b.count - a.count);
}

/**
 * 重点关注单词排序：
 * 优先跨轮反复错 > 最后一轮仍错 > 星标词 > 历史不熟度高 > 思考耗时久
 */
export function rankFocusWords(
  outcomes: readonly QuizWordOutcome[],
  latestRoundNumber: number,
  liveUnfamiliarMap?: Record<string, number>,
  liveStarredMap?: Record<string, boolean>
): QuizWordOutcome[] {
  const wrongOnes = outcomes.filter((o) => o.wrongRounds.length > 0);
  const scoreOf = (item: QuizWordOutcome): number => {
    const roundsFailed = item.wrongRounds.length;
    const missedLatest = item.wrongRounds.includes(latestRoundNumber) ? 1 : 0;
    const unfam = liveUnfamiliarMap?.[item.wordId] ?? item.unfamiliarSnapshot ?? 0;
    const starred = liveStarredMap?.[item.wordId] ?? item.starredSnapshot ?? false;
    return roundsFailed * 14 + missedLatest * 5 + (starred ? 4 : 0) + Math.min(12, unfam) * 1.5;
  };
  return wrongOnes.slice().sort((a, b) => {
    const diff = scoreOf(b) - scoreOf(a);
    if (diff !== 0) return diff;
    return b.maxElapsedMs - a.maxElapsedMs;
  });
}

/** 提取「隐性卡壳词」：虽答对但思考时间明显偏长的单词（默认 >= 6s，最多 5 个） */
export function extractSlowWords(
  outcomes: readonly QuizWordOutcome[],
  thresholdMs: number = DEFAULT_SLOW_THRESHOLD_MS,
  limit = 5
): QuizWordOutcome[] {
  return outcomes
    .filter((o) => o.wrongRounds.length === 0 && o.maxElapsedMs >= thresholdMs)
    .slice()
    .sort((a, b) => b.maxElapsedMs - a.maxElapsedMs)
    .slice(0, limit);
}

/** 提取「听音提示后写出」的单词：本场未判错，但在作答前主动点击了音频提示 */
export function extractAudioHintCorrectWords(
  outcomes: readonly QuizWordOutcome[],
  limit = 20
): QuizWordOutcome[] {
  return outcomes
    .filter(
      (o) =>
        o.wrongRounds.length === 0 &&
        (o.audioPlayedBeforeSubmit === true || (o.audioPlayCount ?? 0) > 0)
    )
    .slice()
    .sort(
      (a, b) =>
        (b.audioPlayCount ?? 0) - (a.audioPlayCount ?? 0) || b.maxElapsedMs - a.maxElapsedMs
    )
    .slice(0, limit);
}

function fmtSec(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/** 将单个测验微动作格式化为高信息密度中文可读步骤（供报告页、Webhook 与 SKILL.md 共用） */
export function formatMicroActionStep(event: QuizWordActionEvent): string {
  const prefix = event.round > 1 ? `第${event.round}轮 ${fmtSec(event.atMs)}` : fmtSec(event.atMs);
  const val = (event.value ?? '').trim();
  const meta = (event.meta ?? '').trim();

  switch (event.type) {
    case 'play_audio':
      if (meta === 'after_wrong') return `${prefix} 拼错看答案时点击听发音`;
      if (meta === 'after_answer') return `${prefix} 答题后重播发音`;
      if (val.length > 0) return `${prefix} 输入「${val}」中途点击听发音`;
      return `${prefix} 点击听发音提示`;
    case 'first_input':
      return `${prefix} 盯题后开始输入`;
    case 'edit_backspace':
      if (val.length > 0) {
        return `${prefix} 删改拼写（改前「${val}」${meta ? `，${meta}` : ''}）`;
      }
      return `${prefix} 删改拼写${meta ? `（${meta}）` : ''}`;
    case 'submit_wrong': {
      const catLabel =
        meta && meta in ERROR_CATEGORY_LABELS
          ? `（${errorCategoryLabel(meta as SpellingErrorCategory)}）`
          : '';
      if (val.length === 0) {
        return `${prefix} 空白点确认（完全遗忘），查看正确拼写`;
      }
      return `${prefix} 误拼「${val}」${catLabel}并点确认，查看正确拼写`;
    }
    case 'retype_start': {
      const studyMs = Number(meta);
      if (Number.isFinite(studyMs) && studyMs > 0) {
        return `${prefix} 看正确词 ${fmtSec(studyMs)} 后开始重拼`;
      }
      return `${prefix} 看正确词后开始重拼`;
    }
    case 'submit_correct':
      if (meta === 'after_wrong_reveal') {
        return `${prefix} 看正确词后重拼正确${val ? `「${val}」` : ''}`;
      }
      if (meta === 'after_audio') {
        return `${prefix} 听音提示后拼写正确${val ? `「${val}」` : ''}`;
      }
      return `${prefix} 独立拼写正确${val ? `「${val}」` : ''}`;
    case 'manual_next':
      if (meta === 'skipped_after_wrong') {
        return `${prefix} 未重拼直接点「下一个」跳过`;
      }
      if (meta === 'skipped_unanswered') {
        return `${prefix} 未作答直接点「下一个」跳过`;
      }
      return `${prefix} 点击「下一题」继续`;
    case 'choice_correct':
      if (meta === 'after_audio') return `${prefix} 重播发音后选对答案`;
      return `${prefix} 选对答案`;
    case 'choice_wrong':
      return `${prefix} 误选${val ? `「${val}」` : '错误项'}${meta ? `（${meta}）` : ''}`;
    case 'reveal_answer':
      return `${prefix} 未选直接点「看答案」`;
    case 'inspect_option':
      return `${prefix} 答题后点看干扰项${val ? `「${val}」` : ''}`;
    case 'open_dictionary':
      return `${prefix} 长按打开词典查${val ? `「${val}」` : '词'}`;
    case 'toggle_mastered':
      return `${prefix} ${val === 'unmark' ? '取消标记熟词' : '点击标记为熟词'}`;
    case 'toggle_bookmark':
      return `${prefix} ${val === 'remove' ? '取消收藏' : '点击加入收藏'}`;
    case 'decrement_unfamiliar':
      return `${prefix} 点击不熟度 -1`;
    case 'go_previous':
      return `${prefix} 点击返回上一题回看`;
    default:
      return `${prefix} ${event.type}${val ? `「${val}」` : ''}`;
  }
}

/** 输出单个单词完整的中文小动作轨迹列表 */
export function formatWordActionTimeline(outcome: QuizWordOutcome): string[] {
  if (!Array.isArray(outcome.actions) || outcome.actions.length === 0) return [];
  return outcome.actions.map((ev) => formatMicroActionStep(ev));
}

/** 汇总本场测验的整体作答微动作特征 */
export function summarizeQuizBehaviors(
  outcomes: readonly QuizWordOutcome[]
): QuizBehaviorSummary {
  let totalRecordedActions = 0;
  let totalAudioClicks = 0;
  let wordsUsingAudioHint = 0;
  let wordsRetypedAfterWrong = 0;
  let wordsSkippedAfterWrong = 0;
  let totalBackspaces = 0;
  let totalOptionInspects = 0;
  let thinkSum = 0;
  let thinkCount = 0;

  for (const o of outcomes) {
    totalRecordedActions += o.actions?.length ?? 0;
    const plays = o.audioPlayCount ?? 0;
    totalAudioClicks += plays;
    if (o.audioPlayedBeforeSubmit || plays > 0) wordsUsingAudioHint += 1;
    if (o.retypedCorrectlyAfterWrong) wordsRetypedAfterWrong += 1;
    if ((o.skippedAfterWrongCount ?? 0) > 0) wordsSkippedAfterWrong += 1;
    totalBackspaces += o.backspaceCount ?? 0;
    totalOptionInspects += o.inspectCount ?? 0;
    if (typeof o.thinkBeforeTypeMs === 'number' && o.thinkBeforeTypeMs > 0) {
      thinkSum += o.thinkBeforeTypeMs;
      thinkCount += 1;
    }
  }

  const audioHintCorrectWords = extractAudioHintCorrectWords(outcomes, 30);
  const hesitantRevisedWords = outcomes
    .filter(
      (o) =>
        o.wrongRounds.length === 0 &&
        !o.audioPlayedBeforeSubmit &&
        ((o.backspaceCount ?? 0) >= 2 ||
          (o.thinkBeforeTypeMs ?? 0) >= 4000 ||
          (o.inspectCount ?? 0) >= 1)
    )
    .slice()
    .sort(
      (a, b) =>
        (b.backspaceCount ?? 0) * 2000 +
        (b.thinkBeforeTypeMs ?? 0) -
        ((a.backspaceCount ?? 0) * 2000 + (a.thinkBeforeTypeMs ?? 0))
    )
    .slice(0, 20);

  return {
    totalRecordedActions,
    totalAudioClicks,
    wordsUsingAudioHint,
    audioHintCorrectWords,
    hesitantRevisedWords,
    wordsRetypedAfterWrong,
    wordsSkippedAfterWrong,
    totalBackspaces,
    totalOptionInspects,
    avgThinkBeforeTypeMs: thinkCount > 0 ? Math.round(thinkSum / thinkCount) : 0,
  };
}

/** 构造压缩后的 AI 报告请求包（无论 20 词还是 500 词，永远只带 Top 15 重点词与汇总指标） */
export function buildCompactAiReportPayload(
  record: QuizSessionRecord,
  liveUnfamiliarMap?: Record<string, number>,
  liveStarredMap?: Record<string, boolean>
): CompactAiReportPayload {
  const latestRound = record.rounds.length > 0 ? record.rounds[record.rounds.length - 1].roundNumber : 1;
  const focus = rankFocusWords(record.wordOutcomes, latestRound, liveUnfamiliarMap, liveStarredMap).slice(0, 15);
  const slow = extractSlowWords(record.wordOutcomes, DEFAULT_SLOW_THRESHOLD_MS, 5);
  return {
    quizKind: record.quizKind,
    mode: record.mode,
    sourceLabel: record.sourceLabel,
    dateKey: record.dateKey,
    totalWords: record.metrics.totalWords,
    roundCount: record.metrics.roundCount,
    weightedErrorPct: record.metrics.weightedErrorPct,
    firstRoundErrorPct: record.metrics.firstRoundErrorPct,
    avgSecPerWord: round1(record.metrics.avgMsPerWord / 1000),
    roundsSummary: record.rounds.map((r) => ({
      round: r.roundNumber,
      wrong: r.wrongCount,
      total: r.totalCount,
      pct: r.errorPct,
    })),
    errorBreakdown: record.mode === 'spelling' ? summarizeErrorBreakdown(record.wordOutcomes) : [],
    topFocusWords: focus.map((w) => ({
      wordId: w.wordId,
      spelling: w.spelling,
      meaning: w.meaning,
      wrongRounds: w.wrongRounds,
      wrongInput: w.lastWrongInput,
      confusedWith: w.confusedWithSpelling,
      unfamiliarCount: liveUnfamiliarMap?.[w.wordId] ?? w.unfamiliarSnapshot ?? 0,
      starred: Boolean(liveStarredMap?.[w.wordId] ?? w.starredSnapshot),
    })),
    slowWords: slow.map((w) => ({
      wordId: w.wordId,
      spelling: w.spelling,
      seconds: round1(w.maxElapsedMs / 1000),
    })),
  };
}

/** 格式化「12月12日 · 第1次测验」风格标题 */
export function formatQuizDateLabel(dateKey: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!m) return dateKey;
  return `${Number.parseInt(m[2], 10)}月${Number.parseInt(m[3], 10)}日`;
}

export function formatQuizShortDate(dateKey: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!m) return dateKey;
  return `${Number.parseInt(m[2], 10)}/${Number.parseInt(m[3], 10)}`;
}

export function formatQuizSessionTitle(record: Pick<QuizSessionRecord, 'dateKey' | 'daySequence' | 'quizKind'>): string {
  const datePart = formatQuizDateLabel(record.dateKey);
  const seq = Math.max(1, Math.floor(record.daySequence || 1));
  return record.quizKind === 'diagnostic'
    ? `${datePart} · 第${seq}次综合诊断考`
    : `${datePart} · 第${seq}次测验`;
}

export function formatDurationShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}分${rem}秒` : `${min}分钟`;
}

/** 格式化带本地时区偏移的 ISO 8601 时间戳（如 2026-12-25T21:10:00+08:00） */
export function formatLocalIsoTimestamp(ms: number = Date.now()): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const offsetMinutes = -d.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMinutes);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${offH}:${offM}`
  );
}
