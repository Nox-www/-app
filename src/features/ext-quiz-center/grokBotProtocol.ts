/**
 * src/features/ext-quiz-center/grokBotProtocol.ts
 * --------------------------------------------------------
 * Parro × 坚果云 WebDAV × Grok Bot 对接协议 v1.1 核心实现（定稿）：
 *   1. Webhook 请求 JSON 严格符合 schema_version "1.1"：
 *      - generate_audio 仅允许 ["review_mix_mp3"]（不再逐词生成单个单词 MP3）
 *      - summary 包含 quiz_kind / total / correct / accuracy / weighted_error_rate / duration_sec / rounds
 *      - wrong_words / slow_words / batch_lookup_words
 *   2. Webhook HTTP 状态判定：
 *      - 严格只认 HTTP 200 为接单成功（pending）；其他状态（含 202/204/4xx/5xx）一律判失败，绝不进入轮询
 *   3. 轮询退避节奏：
 *      - 按 10s、18s、30s、48s、70s 检查 /VocabSync/reports/{quiz_id}.json
 *      - status === 'ready' 立刻展示；status === 'failed' 立刻停止并展示 error_message
 *      - 70s 之后仍是 pending 自动停表，交给用户手动刷新或下次进入报告页再拉取
 *   4. 开考前推荐词：
 *      - 只读 /VocabSync/meta/next_recommend.json，绝不现场等 Bot 计算
 */

import {
  DEFAULT_SLOW_THRESHOLD_MS,
  extractAudioHintCorrectWords,
  extractSlowWords,
  formatLocalIsoTimestamp,
  formatWordActionTimeline,
  rankFocusWords,
  summarizeQuizBehaviors,
  type QuizAiFocusNote,
  type QuizAiReportResult,
  type QuizAiShortStory,
  type QuizAiWordDetail,
  type QuizSessionRecord,
  type QuizWordOutcome,
} from './quizAnalytics';
import {
  DEFAULT_VOCAB_SYNC_DIR,
  isGrokBotWebhookReady,
  type GrokBotWebhookConfig,
} from './botWebhookSettings';
import {
  getVocabSyncJson,
  putVocabSyncText,
  vocabSyncPaths,
  type VocabSyncWebDavOptions,
} from './vocabSyncWebDav';

export const GROK_PROTOCOL_SCHEMA_VERSION = '1.1';
export const GROK_PROVIDER_DISPLAY_NAME = '外部 AI 助教';

/** 定稿轮询时间点（提交后 10s、18s、30s、48s、70s；70s 后停止自动轮询） */
export const GROK_POLL_CHECKPOINTS_SEC = [10, 18, 30, 48, 70] as const;

const WEBHOOK_TIMEOUT_MS = 15_000;
const NEXT_RECOMMEND_TIMEOUT_MS = 4_000;
const MAX_WRONG_WORDS_IN_REQUEST = 50;
const MAX_SLOW_WORDS_IN_REQUEST = 15;

export interface GrokWebhookRoundItem {
  round: number;
  asked: number;
  wrong: number;
}

export interface GrokWebhookWrongWordItem {
  word: string;
  meaning: string;
  user_answer: string;
  history_wrong_count: number;
  /** 全部错拼/误选原样记录（按时间顺序，保留每次错字长什么样） */
  wrong_attempts?: string[];
  audio_play_count?: number;
  used_audio_hint?: boolean;
  retyped_correctly?: boolean;
  answer_study_sec?: number;
  think_before_type_sec?: number;
  backspace_count?: number;
  /** 本词完整中文小动作时间线 */
  action_trace?: string[];
}

export interface GrokWebhookSlowWordItem {
  word: string;
  meaning: string;
  think_sec: number;
  used_audio_hint?: boolean;
  audio_play_count?: number;
  backspace_count?: number;
  action_trace?: string[];
}

export interface GrokWebhookAudioHintWordItem {
  word: string;
  meaning: string;
  audio_play_count: number;
  think_sec: number;
  backspace_count: number;
  action_trace: string[];
}

export interface GrokWebhookBehaviorSummary {
  total_recorded_actions: number;
  total_audio_hint_clicks: number;
  words_using_audio_hint: number;
  words_retyped_after_wrong: number;
  words_skipped_after_wrong: number;
  total_backspaces: number;
  total_option_inspects: number;
  avg_think_before_type_sec: number;
}

export interface GrokWebhookWordTraceItem {
  word: string;
  meaning: string;
  result:
    | 'wrong'
    | 'audio_hint_correct'
    | 'slow_correct'
    | 'revised_correct'
    | 'clean_correct';
  wrong_attempts: string[];
  audio_play_count: number;
  backspace_count: number;
  think_before_type_sec: number;
  answer_study_sec: number;
  actions: string[];
}

export interface GrokWebhookQuizReportRequest {
  schema_version: '1.1';
  task_type: 'quiz_report';
  quiz_id: string;
  timestamp: string;
  options: {
    generate_analysis: true;
    generate_text: ['examples', 'mnemonics', 'short_story'];
    generate_audio: ['review_mix_mp3'];
    accent: 'en-US' | 'en-GB';
  };
  summary: {
    quiz_kind: 'normal' | 'diagnostic';
    total: number;
    correct: number;
    accuracy: number;
    weighted_error_rate: number;
    duration_sec: number;
    rounds: GrokWebhookRoundItem[];
  };
  wrong_words: GrokWebhookWrongWordItem[];
  slow_words: GrokWebhookSlowWordItem[];
  /** 答对但依赖点击听音频提示的词（盯题 -> 听音频 -> 写出） */
  audio_hint_words?: GrokWebhookAudioHintWordItem[];
  /** 全场作答微动作行为汇总 */
  behavior_summary?: GrokWebhookBehaviorSummary;
  /** 全场逐词小动作还原轨迹 */
  word_traces?: GrokWebhookWordTraceItem[];
  batch_lookup_words: string[];
}

export interface GrokNextRecommendFile {
  schema_version: string;
  source_quiz_id: string;
  updated_at: string;
  recommended_next_words: string[];
}

export interface GrokWebhookSubmitResult {
  accepted: boolean;
  status: number;
  errorMessage?: string;
}

export type GrokReportFetchOutcome =
  | { state: 'pending' }
  | { state: 'ready'; report: QuizAiReportResult }
  | { state: 'failed'; report: QuizAiReportResult };

export type GrokPollOutcome =
  | { state: 'ready'; report: QuizAiReportResult; attempts: number }
  | { state: 'failed'; report: QuizAiReportResult; attempts: number }
  | { state: 'pending_timeout'; attempts: number; pollExhausted: true }
  | { state: 'aborted'; attempts: number };

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

function readStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === 'string' ? val.trim() : '';
}

function readStrArray(obj: Record<string, unknown>, key: string): string[] {
  const val = obj[key];
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

/** 构造严格符合 v1.1 定稿协议的 Webhook 请求 JSON */
export function buildGrokQuizReportRequest(
  record: QuizSessionRecord,
  options: {
    quizId?: string;
    accent?: 'us' | 'uk';
    historyWrongCountByWordId?: Record<string, number>;
    liveUnfamiliarMap?: Record<string, number>;
    liveStarredMap?: Record<string, boolean>;
  } = {}
): GrokWebhookQuizReportRequest {
  const quizId = (options.quizId && options.quizId.trim()) || record.id;
  const total = Math.max(0, record.metrics.totalWords);
  const firstWrong = Math.max(0, Math.min(total, record.metrics.firstRoundWrong));
  const correct = Math.max(0, total - firstWrong);
  const accuracy = total > 0 ? round4(correct / total) : 1;
  const weightedErrorRate = round4(
    Math.max(0, Math.min(1, record.metrics.weightedErrorRate))
  );
  const durationSec = Math.max(1, Math.round(record.metrics.totalDurationMs / 1000));

  const latestRound =
    record.rounds.length > 0 ? record.rounds[record.rounds.length - 1].roundNumber : 1;
  const rankedWrong = rankFocusWords(
    record.wordOutcomes,
    latestRound,
    options.liveUnfamiliarMap,
    options.liveStarredMap
  ).slice(0, MAX_WRONG_WORDS_IN_REQUEST);

  const slowWords = extractSlowWords(
    record.wordOutcomes,
    DEFAULT_SLOW_THRESHOLD_MS,
    MAX_SLOW_WORDS_IN_REQUEST
  );

  const audioHintWords = extractAudioHintCorrectWords(record.wordOutcomes, 30);
  const behavior = summarizeQuizBehaviors(record.wordOutcomes);
  const toSec1 = (ms?: number) =>
    typeof ms === 'number' && ms > 0 ? Math.round((ms / 1000) * 10) / 10 : 0;

  const wrongPayload: GrokWebhookWrongWordItem[] = rankedWrong.map((item) => {
    const historyWrong =
      options.historyWrongCountByWordId?.[item.wordId] ??
      Math.max(item.unfamiliarSnapshot ?? 0, item.wrongRounds.length);
    const trace = formatWordActionTimeline(item);
    const attempts =
      item.wrongAttempts && item.wrongAttempts.length > 0
        ? item.wrongAttempts.slice()
        : item.lastWrongInput !== undefined
          ? [item.lastWrongInput]
          : item.confusedWithSpelling
            ? [item.confusedWithSpelling]
            : [];
    return {
      word: item.spelling,
      meaning: item.meaning,
      user_answer: item.lastWrongInput || item.confusedWithSpelling || '',
      history_wrong_count: Math.max(1, Math.floor(historyWrong)),
      wrong_attempts: attempts,
      audio_play_count: item.audioPlayCount ?? 0,
      used_audio_hint: Boolean(item.audioPlayedBeforeSubmit || (item.audioPlayCount ?? 0) > 0),
      retyped_correctly: Boolean(item.retypedCorrectlyAfterWrong),
      answer_study_sec: toSec1(item.answerStudyMs),
      think_before_type_sec: toSec1(item.thinkBeforeTypeMs),
      backspace_count: item.backspaceCount ?? 0,
      action_trace: trace,
    };
  });

  const slowPayload: GrokWebhookSlowWordItem[] = slowWords.map((item) => ({
    word: item.spelling,
    meaning: item.meaning,
    think_sec: Math.max(1, Math.round(item.maxElapsedMs / 1000)),
    used_audio_hint: Boolean(item.audioPlayedBeforeSubmit || (item.audioPlayCount ?? 0) > 0),
    audio_play_count: item.audioPlayCount ?? 0,
    backspace_count: item.backspaceCount ?? 0,
    action_trace: formatWordActionTimeline(item),
  }));

  const audioHintPayload: GrokWebhookAudioHintWordItem[] = audioHintWords.map((item) => ({
    word: item.spelling,
    meaning: item.meaning,
    audio_play_count: Math.max(1, item.audioPlayCount ?? 1),
    think_sec: toSec1(item.maxElapsedMs),
    backspace_count: item.backspaceCount ?? 0,
    action_trace: formatWordActionTimeline(item),
  }));

  const classifyResult = (o: QuizWordOutcome): GrokWebhookWordTraceItem['result'] => {
    if (o.wrongRounds.length > 0) return 'wrong';
    if (o.audioPlayedBeforeSubmit || (o.audioPlayCount ?? 0) > 0) return 'audio_hint_correct';
    if (o.maxElapsedMs >= DEFAULT_SLOW_THRESHOLD_MS) return 'slow_correct';
    if ((o.backspaceCount ?? 0) >= 1 || (o.inspectCount ?? 0) >= 1) return 'revised_correct';
    return 'clean_correct';
  };

  // 逐词小动作轨迹：优先排错词 -> 听音提示词 -> 卡壳/删改词 -> 其他词，最多带 120 词保证单包体积可控
  const tracePriority = (r: GrokWebhookWordTraceItem['result']) =>
    r === 'wrong' ? 0 : r === 'audio_hint_correct' ? 1 : r === 'slow_correct' ? 2 : r === 'revised_correct' ? 3 : 4;

  const wordTraces: GrokWebhookWordTraceItem[] = record.wordOutcomes
    .filter((o) => (o.actions?.length ?? 0) > 0 || o.wrongRounds.length > 0)
    .map((o) => ({
      word: o.spelling,
      meaning: o.meaning,
      result: classifyResult(o),
      wrong_attempts: o.wrongAttempts ? o.wrongAttempts.slice() : [],
      audio_play_count: o.audioPlayCount ?? 0,
      backspace_count: o.backspaceCount ?? 0,
      think_before_type_sec: toSec1(o.thinkBeforeTypeMs),
      answer_study_sec: toSec1(o.answerStudyMs),
      actions: formatWordActionTimeline(o),
    }))
    .sort((a, b) => tracePriority(a.result) - tracePriority(b.result))
    .slice(0, 120);

  return {
    schema_version: GROK_PROTOCOL_SCHEMA_VERSION,
    task_type: 'quiz_report',
    quiz_id: quizId,
    timestamp: formatLocalIsoTimestamp(record.finishedAt || Date.now()),
    options: {
      generate_analysis: true,
      generate_text: ['examples', 'mnemonics', 'short_story'],
      generate_audio: ['review_mix_mp3'],
      accent: options.accent === 'uk' ? 'en-GB' : 'en-US',
    },
    summary: {
      quiz_kind: record.quizKind === 'diagnostic' ? 'diagnostic' : 'normal',
      total,
      correct,
      accuracy,
      weighted_error_rate: weightedErrorRate,
      duration_sec: durationSec,
      rounds: record.rounds.map((r) => ({
        round: r.roundNumber,
        asked: r.totalCount,
        wrong: r.wrongCount,
      })),
    },
    wrong_words: wrongPayload,
    slow_words: slowPayload,
    audio_hint_words: audioHintPayload,
    behavior_summary: {
      total_recorded_actions: behavior.totalRecordedActions,
      total_audio_hint_clicks: behavior.totalAudioClicks,
      words_using_audio_hint: behavior.wordsUsingAudioHint,
      words_retyped_after_wrong: behavior.wordsRetypedAfterWrong,
      words_skipped_after_wrong: behavior.wordsSkippedAfterWrong,
      total_backspaces: behavior.totalBackspaces,
      total_option_inspects: behavior.totalOptionInspects,
      avg_think_before_type_sec: toSec1(behavior.avgThinkBeforeTypeMs),
    },
    word_traces: wordTraces,
    batch_lookup_words: [],
  };
}

/** 解析坚果云 `/VocabSync/reports/{quiz_id}.json`（支持 status = ready / failed / pending） */
export function parseGrokRemoteReport(
  raw: unknown,
  fallbackQuizId: string,
  outcomes: readonly QuizWordOutcome[] = [],
  providerDisplayName: string = GROK_PROVIDER_DISPLAY_NAME
): GrokReportFetchOutcome {
  const rec = asRecord(raw);
  if (!rec) return { state: 'pending' };

  const statusRaw = readStr(rec, 'status').toLowerCase();
  const remoteQuizId = readStr(rec, 'quiz_id') || fallbackQuizId;
  const schemaVersion = readStr(rec, 'schema_version') || GROK_PROTOCOL_SCHEMA_VERSION;
  const generatedAtStr = readStr(rec, 'generated_at');
  const parsedTime = generatedAtStr ? Date.parse(generatedAtStr) : NaN;
  const generatedAt = Number.isFinite(parsedTime) ? parsedTime : Date.now();
  const displayName = providerDisplayName.trim() || GROK_PROVIDER_DISPLAY_NAME;

  if (statusRaw === 'failed') {
    const errorMessage =
      readStr(rec, 'error_message') || `${displayName} 未能生成报告，请检查学习档案或稍后重试。`;
    return {
      state: 'failed',
      report: {
        status: 'failed',
        providerName: displayName,
        generatedAt,
        summary: '',
        weaknessPatterns: [],
        focusNotes: [],
        nextActionTip: '',
        recommendedWordIds: [],
        schemaVersion,
        remoteQuizId,
        pollExhausted: false,
        errorMessage,
      },
    };
  }

  if (statusRaw !== 'ready') {
    return { state: 'pending' };
  }

  const outcomeBySpelling = new Map<string, QuizWordOutcome>();
  for (const o of outcomes) {
    outcomeBySpelling.set(o.spelling.trim().toLowerCase(), o);
  }

  const wordDetails: QuizAiWordDetail[] = [];
  const focusNotes: QuizAiFocusNote[] = [];
  if (Array.isArray(rec.word_details)) {
    for (const item of rec.word_details) {
      const d = asRecord(item);
      if (!d) continue;
      const word = readStr(d, 'word');
      if (!word) continue;
      const mnemonic = readStr(d, 'mnemonic');
      const confusable = readStr(d, 'confusable');
      const exampleEn = readStr(d, 'example_en');
      const exampleZh = readStr(d, 'example_zh');
      wordDetails.push({
        word,
        mnemonic: mnemonic || undefined,
        confusable: confusable || undefined,
        exampleEn: exampleEn || undefined,
        exampleZh: exampleZh || undefined,
      });

      const matched = outcomeBySpelling.get(word.toLowerCase());
      const tipParts = [
        mnemonic,
        confusable ? `易混：${confusable}` : '',
      ].filter((p) => p.length > 0);
      if (tipParts.length > 0) {
        focusNotes.push({
          wordId: matched?.wordId ?? '',
          spelling: word,
          tip: tipParts.join(' · '),
        });
      }
    }
  }

  let shortStory: QuizAiShortStory | null = null;
  const rawStory = asRecord(rec.short_story);
  if (rawStory) {
    const contentEn = readStr(rawStory, 'content_en');
    const contentZh = readStr(rawStory, 'content_zh');
    const title = readStr(rawStory, 'title') || '错词串联短文';
    if (contentEn.length > 0 || contentZh.length > 0) {
      shortStory = { title, contentEn, contentZh };
    }
  }

  const reviewMixAudioPath = readStr(rec, 'review_mix_audio_path') || undefined;
  const recommendedNextWords = readStrArray(rec, 'recommended_next_words');
  const recommendedWordIds = recommendedNextWords
    .map((sp) => outcomeBySpelling.get(sp.toLowerCase())?.wordId ?? '')
    .filter((id) => id.length > 0);

  return {
    state: 'ready',
    report: {
      status: 'ready',
      providerName: displayName,
      generatedAt,
      summary: readStr(rec, 'overview'),
      weaknessPatterns: readStrArray(rec, 'weak_patterns'),
      focusNotes,
      nextActionTip: readStr(rec, 'next_review_plan'),
      recommendedWordIds,
      schemaVersion,
      remoteQuizId,
      pollExhausted: false,
      wordDetails,
      shortStory,
      reviewMixAudioPath,
      recommendedNextWords,
      errorMessage: readStr(rec, 'error_message') || undefined,
    },
  };
}

/** 解析 `/VocabSync/meta/next_recommend.json` */
export function parseGrokNextRecommend(raw: unknown): GrokNextRecommendFile | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const words = readStrArray(rec, 'recommended_next_words');
  if (words.length === 0) return null;
  return {
    schema_version: readStr(rec, 'schema_version') || GROK_PROTOCOL_SCHEMA_VERSION,
    source_quiz_id: readStr(rec, 'source_quiz_id'),
    updated_at: readStr(rec, 'updated_at'),
    recommended_next_words: words,
  };
}

/**
 * 向 Grok Bot Webhook 发起 HTTP POST：
 * 严格遵循定稿协议——仅认 HTTP 200 为接单成功；其他状态一律判失败且不进入轮询！
 */
export async function submitQuizReportToGrokWebhook(
  request: GrokWebhookQuizReportRequest,
  botConfig: GrokBotWebhookConfig,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<GrokWebhookSubmitResult> {
  if (!isGrokBotWebhookReady(botConfig)) {
    return {
      accepted: false,
      status: 0,
      errorMessage: '尚未启用或完整填写 Webhook URL 与 Webhook Key。',
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(),
    Math.max(2000, options.timeoutMs ?? WEBHOOK_TIMEOUT_MS)
  );

  try {
    const response = await fetchFn(botConfig.webhookUrl.trim(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${botConfig.webhookKey.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    });

    // 定稿硬性规则：只认 HTTP 200 为接单成功，其余任何状态均视为未接单，不进入轮询
    if (response.status === 200) {
      return { accepted: true, status: 200 };
    }

    let serverDetail = '';
    try {
      const txt = (await response.text()).trim();
      if (txt.length > 0) serverDetail = `（${txt.slice(0, 120)}）`;
    } catch {
      // ignore
    }

    if (response.status === 401 || response.status === 403) {
      return {
        accepted: false,
        status: response.status,
        errorMessage: `Webhook 鉴权失败（HTTP ${response.status}），请检查 Webhook Key 是否正确${serverDetail}`,
      };
    }

    return {
      accepted: false,
      status: response.status,
      errorMessage: `Webhook 未接单（返回 HTTP ${response.status}，协议仅认 HTTP 200）${serverDetail}`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const isAbort = /abort/i.test(msg);
    return {
      accepted: false,
      status: 0,
      errorMessage: isAbort
        ? 'Webhook 请求超时，未进入后台处理，请稍后重试。'
        : `Webhook 网络异常：${msg}`,
    };
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/** 可选备份原始测验请求到 `/VocabSync/raw/{quiz_id}.json`（失败不阻断主流程） */
export async function backupRawQuizRequestBestEffort(
  request: GrokWebhookQuizReportRequest,
  options: VocabSyncWebDavOptions = {}
): Promise<boolean> {
  try {
    const paths = vocabSyncPaths(options.vocabSyncDir ?? DEFAULT_VOCAB_SYNC_DIR);
    await putVocabSyncText(
      paths.rawRecord(request.quiz_id),
      JSON.stringify(request, null, 2),
      'application/json; charset=utf-8',
      options
    );
    return true;
  } catch {
    return false;
  }
}

/** 单次拉取 `/VocabSync/reports/{quiz_id}.json` */
export async function fetchGrokReportOnce(
  quizId: string,
  options: VocabSyncWebDavOptions & {
    outcomes?: readonly QuizWordOutcome[];
    providerDisplayName?: string;
  } = {}
): Promise<GrokReportFetchOutcome> {
  const paths = vocabSyncPaths(options.vocabSyncDir ?? DEFAULT_VOCAB_SYNC_DIR);
  const res = await getVocabSyncJson<unknown>(paths.report(quizId), options);
  if (!res.found || res.data === null) {
    return { state: 'pending' };
  }
  return parseGrokRemoteReport(
    res.data,
    quizId,
    options.outcomes ?? [],
    options.providerDisplayName ?? GROK_PROVIDER_DISPLAY_NAME
  );
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 按定稿时间点（10s、18s、30s、48s、70s）轮询坚果云 `/VocabSync/reports/{quiz_id}.json`。
 * - 遇到 status === 'ready' 或 'failed' 立即停止返回；
 * - 70s 检查后仍未就绪则停止轮询，返回 pending_timeout（交由用户手动刷新或下次进入报告页再拉取）。
 * - 若用户中途离开报告页又重新进入（submittedAt 已过部分时间），先立即查一次，再只跑剩余未到达的时间点。
 */
export async function pollGrokReportUntilSettled(
  quizId: string,
  options: VocabSyncWebDavOptions & {
    submittedAt?: number;
    checkImmediateFirst?: boolean;
    outcomes?: readonly QuizWordOutcome[];
    providerDisplayName?: string;
    checkpointsSec?: readonly number[];
    onCheck?: (info: { attempt: number; totalAttempts: number; checkpointSec: number }) => void;
    sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
    nowImpl?: () => number;
  } = {}
): Promise<GrokPollOutcome> {
  const sleep = options.sleepImpl ?? defaultSleep;
  const nowFn = options.nowImpl ?? Date.now;
  const checkpoints = options.checkpointsSec ?? GROK_POLL_CHECKPOINTS_SEC;
  const submittedAt = options.submittedAt ?? nowFn();
  let attempts = 0;

  if (options.checkImmediateFirst) {
    if (options.signal?.aborted) return { state: 'aborted', attempts };
    attempts += 1;
    try {
      const immediate = await fetchGrokReportOnce(quizId, options);
      if (immediate.state === 'ready') {
        return { state: 'ready', report: immediate.report, attempts };
      }
      if (immediate.state === 'failed') {
        return { state: 'failed', report: immediate.report, attempts };
      }
    } catch {
      // 网络瞬断继续进入后续检查点
    }
  }

  for (let i = 0; i < checkpoints.length; i += 1) {
    if (options.signal?.aborted) {
      return { state: 'aborted', attempts };
    }
    const targetSec = checkpoints[i];
    const elapsedMs = Math.max(0, nowFn() - submittedAt);
    const waitMs = targetSec * 1000 - elapsedMs;

    // 已超过该检查点（例如用户离开 50s 后重进）：跳过已过点，但保留最后一个 70s 内剩余点
    if (waitMs < -500) {
      continue;
    }

    if (waitMs > 0) {
      const keptGoing = await sleep(waitMs, options.signal);
      if (!keptGoing || options.signal?.aborted) {
        return { state: 'aborted', attempts };
      }
    }

    attempts += 1;
    options.onCheck?.({
      attempt: attempts,
      totalAttempts: checkpoints.length,
      checkpointSec: targetSec,
    });

    try {
      const fetched = await fetchGrokReportOnce(quizId, options);
      if (fetched.state === 'ready') {
        return { state: 'ready', report: fetched.report, attempts };
      }
      if (fetched.state === 'failed') {
        return { state: 'failed', report: fetched.report, attempts };
      }
    } catch {
      // 单次 GET 波动不直接中断，继续按剩余退避点重试
    }
  }

  return { state: 'pending_timeout', attempts, pollExhausted: true };
}

/**
 * 开考前快速读取 `/VocabSync/meta/next_recommend.json`：
 * 绝不调用 Webhook，超时严格控制在 4 秒内，不存在或离线时返回 null 立即走本地智能组卷。
 */
export async function fetchPrecomputedNextRecommend(
  options: VocabSyncWebDavOptions = {}
): Promise<GrokNextRecommendFile | null> {
  try {
    const paths = vocabSyncPaths(options.vocabSyncDir ?? DEFAULT_VOCAB_SYNC_DIR);
    const res = await getVocabSyncJson<unknown>(paths.nextRecommend, {
      ...options,
      timeoutMs: options.timeoutMs ?? NEXT_RECOMMEND_TIMEOUT_MS,
    });
    if (!res.found || res.data === null) return null;
    return parseGrokNextRecommend(res.data);
  } catch {
    return null;
  }
}
