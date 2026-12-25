/**
 * src/features/ext-quiz-center/quizAiAdapter.ts
 * --------------------------------------------------------
 * Parro 测验中心「通用外部 AI 助教适配中枢」（不绑定单一厂商，任意 AI 均可接入）：
 *
 *   支持 3 层统一接入通道：
 *   1. 编程式插件槽位（`registerQuizAiAdapter`）：保留最高优先级，供任意高级插件直接接管；
 *   2. 同步直连 LLM API 模式（`direct_openai`）：
 *      - 支持一键复用「统一 AI 接口中心」或单独填任意 OpenAI 兼容 `/chat/completions` 接口
 *        （DeepSeek / 通义千问 / ChatGPT / Gemini / Claude 中转 / 硅基流动 / Ollama）；
 *      - 发送本场测验与逐词小动作轨迹，直接返回与 v1.1 同构的深度报告并缓存下次推荐词；
 *   3. 异步 Webhook + WebDAV 模式（`webhook_webdav`，开放协议 v1.1）：
 *      - 适用于 Grok Bot / Coze / Dify / n8n / FastGPT / 自建 Agent 等任意外部机器人；
 *      - 严格 HTTP 200 接单，按 10s / 18s / 30s / 48s / 70s 拉取 `/VocabSync/reports/{quiz_id}.json`；
 *      - 开考前直接读取 `/VocabSync/meta/next_recommend.json` 或本地推荐词缓存（0 等待秒开）。
 */

import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  getWordBySpelling,
  listAllWordProgress,
  listProgressByWordIds,
  listStudyListsByBook,
  listWordBooks,
  listWords,
} from '@core/database/repositories';
import { loadStarredWordMap } from '@core/database/starredWords';
import { webDavSyncEngine } from '@core/sync/WebDavSyncEngine';
import { loadAiCoachSettings } from '@features/ext-ai-coach/aiSettings';
import { exportSkillNow } from '@features/ext-ai-coach/SkillAutoExporter';

import {
  DEFAULT_VOCAB_SYNC_DIR,
  isExternalQuizAiReady,
  isGrokBotWebhookReady,
  loadExternalQuizAiConfig,
  resolveExternalQuizAiDisplayName,
  type ExternalQuizAiMode,
} from './botWebhookSettings';
import {
  generateDirectOpenAiQuizReport,
  type DirectOpenAiEndpoint,
} from './directOpenAiQuizClient';
import {
  GROK_PROVIDER_DISPLAY_NAME,
  backupRawQuizRequestBestEffort,
  buildGrokQuizReportRequest,
  fetchGrokReportOnce,
  fetchPrecomputedNextRecommend,
  pollGrokReportUntilSettled,
  submitQuizReportToGrokWebhook,
} from './grokBotProtocol';
import {
  buildCompactAiReportPayload,
  rankFocusWords,
  type CompactAiReportPayload,
  type QuizAiReportResult,
  type QuizSessionRecord,
} from './quizAnalytics';
import {
  QUIZ_HISTORY_PLUGIN_ID,
  createQuizSessionId,
  listQuizHistoryRecords,
  updateQuizRecordAiReport,
} from './quizHistoryStore';
import { isWebDavReadyForVocabSync } from './vocabSyncWebDav';

const LOCAL_RECOMMEND_CACHE_KEY = 'last_ai_recommend_v1';

interface LocalRecommendCache {
  words: string[];
  providerName: string;
  sourceQuizId: string;
  updatedAt: number;
}

export interface QuizAiCandidateWord {
  wordId: string;
  unfamiliarCount: number;
  wrongCount: number;
  spellingWrongCount: number;
  recentQuizWrongCount: number;
  isStarred: boolean;
  isMastered: boolean;
}

export interface QuizReportAiRequest {
  recordId: string;
  payload: CompactAiReportPayload;
  candidatePool: QuizAiCandidateWord[];
}

export interface QuizRecommendAiRequest {
  purpose: 'ai_recommend' | 'next_after_report' | 'diagnostic';
  targetCount: number;
  latestReport?: CompactAiReportPayload | null;
  candidatePool: QuizAiCandidateWord[];
}

export interface QuizRecommendAiResult {
  wordIds: string[];
  source: 'external_ai' | 'local_placeholder';
  adapterConnected: boolean;
  providerName: string;
  reasonSummary: string;
}

export interface ExternalQuizAiStatusSummary {
  ready: boolean;
  mode: ExternalQuizAiMode | 'custom_adapter' | 'unconfigured';
  displayName: string;
}

/**
 * 外部自定义 AI 接口契约：
 * 后续对接其他外部接口时实现此接口并通过 `registerQuizAiAdapter(...)` 注册即可。
 */
export interface QuizAiAdapter {
  readonly id: string;
  readonly name: string;
  /** 自动生成单次测验报告总结与重点词点拨（支持 onPartial 流式回填） */
  generateReportSummary?: (
    request: QuizReportAiRequest,
    hooks?: {
      onPartial?: (partial: Partial<QuizAiReportResult>) => void;
      signal?: AbortSignal;
    }
  ) => Promise<QuizAiReportResult>;
  /** 根据历史测验、不熟度与星标词智能推荐下一套练习/综合诊断考词表 */
  recommendWords?: (
    request: QuizRecommendAiRequest,
    hooks?: { signal?: AbortSignal }
  ) => Promise<{ wordIds: string[]; reasonSummary?: string }>;
}

let activeAdapter: QuizAiAdapter | null = null;

/** 注册外部自定义 AI 适配器（传 null 恢复内置通用外部 AI 通道） */
export function registerQuizAiAdapter(adapter: QuizAiAdapter | null): void {
  activeAdapter = adapter;
}

export function getActiveQuizAiAdapter(): QuizAiAdapter | null {
  return activeAdapter;
}

export function isQuizAiAdapterConnected(): boolean {
  return activeAdapter !== null;
}

async function resolveDirectOpenAiEndpoint(
  cfg: Awaited<ReturnType<typeof loadExternalQuizAiConfig>>
): Promise<DirectOpenAiEndpoint | null> {
  if (!cfg.enabled || cfg.connectionMode !== 'direct_openai') return null;
  const customName = resolveExternalQuizAiDisplayName(cfg);
  if (cfg.reuseUnifiedAiApi) {
    if (typeof loadAiCoachSettings !== 'function') return null;
    try {
      const unified = await loadAiCoachSettings();
      if (!unified.baseUrl.trim() || !unified.model.trim() || !unified.apiKey.trim()) {
        return null;
      }
      return {
        baseUrl: unified.baseUrl.trim(),
        model: unified.model.trim(),
        apiKey: unified.apiKey.trim(),
        providerName: cfg.providerName.trim() || `${unified.model.trim()}`,
      };
    } catch {
      return null;
    }
  }
  if (!cfg.directBaseUrl.trim() || !cfg.directModel.trim() || !cfg.directApiKey.trim()) {
    return null;
  }
  return {
    baseUrl: cfg.directBaseUrl.trim(),
    model: cfg.directModel.trim(),
    apiKey: cfg.directApiKey.trim(),
    providerName: customName,
  };
}

/** 供测验中心与报告页查询当前接入状态与展示名（彻底去单一厂商绑定） */
export async function getExternalQuizAiStatus(): Promise<ExternalQuizAiStatusSummary> {
  if (activeAdapter) {
    return {
      ready: true,
      mode: 'custom_adapter',
      displayName: activeAdapter.name,
    };
  }
  if (typeof loadExternalQuizAiConfig !== 'function') {
    return { ready: false, mode: 'unconfigured', displayName: GROK_PROVIDER_DISPLAY_NAME };
  }
  const cfg = await loadExternalQuizAiConfig(true);
  if (cfg.connectionMode === 'direct_openai') {
    const endpoint = await resolveDirectOpenAiEndpoint(cfg);
    return {
      ready: endpoint !== null,
      mode: endpoint ? 'direct_openai' : 'unconfigured',
      displayName: endpoint?.providerName ?? resolveExternalQuizAiDisplayName(cfg),
    };
  }
  const webhookReady = isGrokBotWebhookReady(cfg);
  return {
    ready: webhookReady,
    mode: webhookReady ? 'webhook_webdav' : 'unconfigured',
    displayName: resolveExternalQuizAiDisplayName(cfg),
  };
}

async function saveLocalRecommendCache(
  words: readonly string[],
  providerName: string,
  sourceQuizId: string
): Promise<void> {
  if (!words || words.length === 0 || !PluginKVStore || typeof PluginKVStore.set !== 'function') {
    return;
  }
  try {
    const clean = words.map((w) => w.trim()).filter((w) => w.length > 0).slice(0, 60);
    if (clean.length === 0) return;
    await PluginKVStore.set<LocalRecommendCache>(
      QUIZ_HISTORY_PLUGIN_ID,
      LOCAL_RECOMMEND_CACHE_KEY,
      {
        words: clean,
        providerName,
        sourceQuizId,
        updatedAt: Date.now(),
      }
    );
  } catch {
    // ignore
  }
}

async function loadLocalRecommendCache(): Promise<LocalRecommendCache | null> {
  if (!PluginKVStore || typeof PluginKVStore.get !== 'function') return null;
  try {
    const cached = await PluginKVStore.get<LocalRecommendCache>(
      QUIZ_HISTORY_PLUGIN_ID,
      LOCAL_RECOMMEND_CACHE_KEY
    );
    if (cached && Array.isArray(cached.words) && cached.words.length > 0) {
      return cached;
    }
  } catch {
    // ignore
  }
  return null;
}

/** 构造本地候选词池（融合近期历史测验错词 + 不熟度 + 星标 + 熟知词抽检） */
export async function buildLocalCandidatePool(
  bookId: string | null,
  latestRecord?: QuizSessionRecord | null
): Promise<QuizAiCandidateWord[]> {
  const [allProgress, starredMap, recentHistory] = await Promise.all([
    listAllWordProgress(),
    loadStarredWordMap(true),
    listQuizHistoryRecords('desc'),
  ]);

  const recentWrongCounts = new Map<string, number>();
  const sliceHistory = recentHistory.slice(0, 8);
  for (const rec of sliceHistory) {
    for (const outcome of rec.wordOutcomes) {
      if (outcome.wrongRounds.length > 0) {
        recentWrongCounts.set(
          outcome.wordId,
          (recentWrongCounts.get(outcome.wordId) ?? 0) + outcome.wrongRounds.length
        );
      }
    }
  }
  if (latestRecord) {
    for (const outcome of latestRecord.wordOutcomes) {
      if (outcome.wrongRounds.length > 0) {
        recentWrongCounts.set(
          outcome.wordId,
          (recentWrongCounts.get(outcome.wordId) ?? 0) + outcome.wrongRounds.length * 2
        );
      }
    }
  }

  const byId = new Map<string, QuizAiCandidateWord>();
  for (const p of allProgress) {
    const isLearned =
      p.colorTag !== 'unlearned' || p.totalReviewCount > 0 || (p.unfamiliarCount ?? 0) > 0;
    if (!isLearned && !starredMap[p.wordId] && !recentWrongCounts.has(p.wordId)) continue;
    byId.set(p.wordId, {
      wordId: p.wordId,
      unfamiliarCount: p.unfamiliarCount ?? 0,
      wrongCount: p.wrongCount ?? 0,
      spellingWrongCount: p.spellingWrongCount ?? 0,
      recentQuizWrongCount: recentWrongCounts.get(p.wordId) ?? 0,
      isStarred: Boolean(starredMap[p.wordId]),
      isMastered: p.colorTag === 'mastered_green',
    });
  }

  for (const wid of Object.keys(starredMap)) {
    if (!starredMap[wid] || byId.has(wid)) continue;
    byId.set(wid, {
      wordId: wid,
      unfamiliarCount: 0,
      wrongCount: 0,
      spellingWrongCount: 0,
      recentQuizWrongCount: recentWrongCounts.get(wid) ?? 0,
      isStarred: true,
      isMastered: false,
    });
  }

  if (byId.size === 0) {
    let fallbackIds: string[] = [];
    const books = await listWordBooks();
    const targetBook = books.find((b) => b.id === bookId) ?? books[0] ?? null;
    if (targetBook) {
      const lists = await listStudyListsByBook(targetBook.id);
      for (const l of lists.slice(0, 2)) {
        for (const wid of l.wordIds) fallbackIds.push(wid);
      }
    }
    if (fallbackIds.length === 0) {
      const words = await listWords(40, 0);
      fallbackIds = words.map((w) => w.id);
    }
    for (const wid of fallbackIds) {
      if (!byId.has(wid)) {
        byId.set(wid, {
          wordId: wid,
          unfamiliarCount: 0,
          wrongCount: 0,
          spellingWrongCount: 0,
          recentQuizWrongCount: 0,
          isStarred: false,
          isMastered: false,
        });
      }
    }
  }

  return Array.from(byId.values());
}

/** 本地确定性打分排序（用于未接外部 AI 接口或离线时的智能组卷兜底） */
export function selectLocalSmartDeck(
  candidates: readonly QuizAiCandidateWord[],
  purpose: 'ai_recommend' | 'next_after_report' | 'diagnostic',
  targetCount: number
): string[] {
  if (candidates.length === 0) return [];
  const limit = Math.max(1, Math.min(targetCount, candidates.length));

  const scoreOf = (c: QuizAiCandidateWord): number => {
    const base =
      c.recentQuizWrongCount * 12 +
      c.unfamiliarCount * 5 +
      c.spellingWrongCount * 2.5 +
      c.wrongCount * 1.2 +
      (c.isStarred ? 9 : 0);
    return c.isMastered ? base * 0.25 : base + 4;
  };

  if (purpose === 'diagnostic') {
    const nonMastered = candidates.filter((c) => !c.isMastered).sort((a, b) => scoreOf(b) - scoreOf(a));
    const mastered = candidates.filter((c) => c.isMastered).sort((a, b) => scoreOf(b) - scoreOf(a));
    const masteredQuota =
      mastered.length > 0 ? Math.min(mastered.length, Math.max(1, Math.round(limit * 0.15))) : 0;
    const primaryQuota = Math.min(nonMastered.length, limit - masteredQuota);
    const picked = nonMastered.slice(0, primaryQuota).concat(mastered.slice(0, masteredQuota));
    if (picked.length < limit) {
      const used = new Set(picked.map((p) => p.wordId));
      for (const rest of nonMastered.concat(mastered)) {
        if (picked.length >= limit) break;
        if (!used.has(rest.wordId)) {
          used.add(rest.wordId);
          picked.push(rest);
        }
      }
    }
    return picked.map((p) => p.wordId);
  }

  return candidates
    .slice()
    .sort((a, b) => scoreOf(b) - scoreOf(a))
    .slice(0, limit)
    .map((c) => c.wordId);
}

/** 将英文单词拼写列表解析为本地数据库合法 wordId（去重并保持原顺序） */
async function resolveSpellingsToLocalWordIds(spellings: readonly string[]): Promise<string[]> {
  if (spellings.length === 0 || typeof getWordBySpelling !== 'function') return [];
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const sp of spellings) {
    const clean = sp.trim();
    if (!clean) continue;
    try {
      const found = await getWordBySpelling(clean);
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        resolved.push(found.id);
      }
    } catch {
      // ignore
    }
  }
  return resolved;
}

async function buildHistoryWrongMap(record: QuizSessionRecord): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  try {
    const outcomeIds = record.wordOutcomes.map((w) => w.wordId).filter(Boolean);
    if (outcomeIds.length > 0 && typeof listProgressByWordIds === 'function') {
      const progMap = await listProgressByWordIds(outcomeIds);
      for (const wid of outcomeIds) {
        const p = progMap[wid];
        if (p) {
          out[wid] = Math.max(1, (p.wrongCount ?? 0) + (p.spellingWrongCount ?? 0));
        }
      }
    }
  } catch {
    // ignore
  }
  return out;
}

/**
 * 手动刷新一条 pending 状态的异步 Webhook 报告（直接从坚果云拉一次 `/VocabSync/reports/{quiz_id}.json`）。
 */
export async function refreshPendingGrokReport(
  record: QuizSessionRecord,
  options: { signal?: AbortSignal } = {}
): Promise<QuizAiReportResult> {
  const existing = record.aiReport;
  const remoteQuizId = existing?.remoteQuizId || record.id;
  const botConfig =
    typeof loadExternalQuizAiConfig === 'function' ? await loadExternalQuizAiConfig() : null;
  const vocabSyncDir = botConfig?.vocabSyncDir ?? DEFAULT_VOCAB_SYNC_DIR;
  const displayName = existing?.providerName || resolveExternalQuizAiDisplayName(botConfig);

  const fetched = await fetchGrokReportOnce(remoteQuizId, {
    vocabSyncDir,
    outcomes: record.wordOutcomes,
    providerDisplayName: displayName,
    signal: options.signal,
  });

  if (fetched.state === 'ready' || fetched.state === 'failed') {
    const merged: QuizAiReportResult = {
      ...fetched.report,
      remoteQuizId,
      submittedAt: existing?.submittedAt,
      submittedRoundCount: existing?.submittedRoundCount ?? record.rounds.length,
    };
    await updateQuizRecordAiReport(record.id, merged);
    if (merged.status === 'ready' && merged.recommendedNextWords?.length) {
      await saveLocalRecommendCache(merged.recommendedNextWords, displayName, remoteQuizId);
    }
    return merged;
  }

  return {
    status: 'pending',
    providerName: displayName,
    generatedAt: existing?.generatedAt ?? Date.now(),
    summary: '',
    weaknessPatterns: existing?.weaknessPatterns ?? [],
    focusNotes: existing?.focusNotes ?? [],
    nextActionTip: '',
    recommendedWordIds: existing?.recommendedWordIds ?? [],
    remoteQuizId,
    submittedAt: existing?.submittedAt ?? Date.now(),
    submittedRoundCount: existing?.submittedRoundCount ?? record.rounds.length,
    pollExhausted: existing?.pollExhausted ?? true,
  };
}

/**
 * 自动运行测验报告 AI 分析（统一路由：插件适配器 -> 直连 OpenAI 兼容 API -> 异步 Webhook+WebDAV -> 预留占位）
 */
export async function runQuizReportAiAnalysis(
  record: QuizSessionRecord,
  options: {
    bookId?: string | null;
    accent?: 'us' | 'uk';
    force?: boolean;
    allowAutoSubmit?: boolean;
    onPartial?: (partial: Partial<QuizAiReportResult>) => void;
    onPollProgress?: (info: { attempt: number; totalAttempts: number; checkpointSec: number }) => void;
    signal?: AbortSignal;
  } = {}
): Promise<{ result: QuizAiReportResult; payload: CompactAiReportPayload }> {
  const payload = buildCompactAiReportPayload(record);

  if (!options.force && record.aiReport && record.aiReport.status === 'ready') {
    return { result: record.aiReport, payload };
  }

  // 1. 显式注册的自定义外部适配器（最高优先级）
  const adapter = activeAdapter;
  if (adapter && typeof adapter.generateReportSummary === 'function') {
    try {
      const candidatePool = await buildLocalCandidatePool(options.bookId ?? null, record);
      const result = await adapter.generateReportSummary(
        {
          recordId: record.id,
          payload,
          candidatePool: candidatePool.slice(0, 60),
        },
        { onPartial: options.onPartial, signal: options.signal }
      );
      const normalized: QuizAiReportResult = {
        ...result,
        status: 'ready',
        providerName: result.providerName || adapter.name,
        generatedAt: result.generatedAt || Date.now(),
      };
      await updateQuizRecordAiReport(record.id, normalized);
      return { result: normalized, payload };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        result: {
          status: 'error',
          providerName: adapter.name,
          generatedAt: Date.now(),
          summary: '',
          weaknessPatterns: [],
          focusNotes: [],
          nextActionTip: '',
          recommendedWordIds: [],
          errorMessage: message,
        },
        payload,
      };
    }
  }

  const extConfig =
    typeof loadExternalQuizAiConfig === 'function' ? await loadExternalQuizAiConfig() : null;

  // 2. 同步直连 OpenAI 兼容 API 模式（任意 LLM：DeepSeek / 千问 / ChatGPT / Gemini / Claude / Ollama）
  if (extConfig && extConfig.enabled && extConfig.connectionMode === 'direct_openai') {
    const endpoint = await resolveDirectOpenAiEndpoint(extConfig);
    if (endpoint) {
      if (!options.force && record.aiReport && record.aiReport.status === 'failed') {
        return { result: record.aiReport, payload };
      }
      if (!options.force && options.allowAutoSubmit === false && !record.aiReport) {
        const latestRound =
          record.rounds.length > 0 ? record.rounds[record.rounds.length - 1].roundNumber : 1;
        const topFocus = rankFocusWords(record.wordOutcomes, latestRound).slice(0, 8);
        return {
          result: {
            status: 'awaiting_adapter',
            providerName: endpoint.providerName,
            generatedAt: Date.now(),
            summary: '',
            weaknessPatterns: payload.errorBreakdown
              .slice(0, 3)
              .map((b) => `${b.label}（${b.count} 词，占比 ${b.pct}%）`),
            focusNotes: [],
            nextActionTip: '',
            recommendedWordIds: topFocus.map((w) => w.wordId),
          },
          payload,
        };
      }

      try {
        const historyWrongCountByWordId = await buildHistoryWrongMap(record);
        const reqBody = buildGrokQuizReportRequest(record, {
          quizId: record.id,
          accent: options.accent,
          historyWrongCountByWordId,
        });
        const report = await generateDirectOpenAiQuizReport(reqBody, endpoint, {
          outcomes: record.wordOutcomes,
          signal: options.signal,
        });
        const finalReport: QuizAiReportResult = {
          ...report,
          submittedRoundCount: record.rounds.length,
        };
        await updateQuizRecordAiReport(record.id, finalReport);
        if (finalReport.recommendedNextWords?.length) {
          await saveLocalRecommendCache(
            finalReport.recommendedNextWords,
            endpoint.providerName,
            record.id
          );
        }
        return { result: finalReport, payload };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        const failed: QuizAiReportResult = {
          status: 'failed',
          providerName: endpoint.providerName,
          generatedAt: Date.now(),
          summary: '',
          weaknessPatterns: [],
          focusNotes: [],
          nextActionTip: '',
          recommendedWordIds: [],
          submittedRoundCount: record.rounds.length,
          errorMessage: message,
        };
        await updateQuizRecordAiReport(record.id, failed);
        return { result: failed, payload };
      }
    }
  }

  // 3. 异步 Webhook + 坚果云 WebDAV 模式（开放协议 v1.1，适用任意外部 Bot / Agent）
  if (extConfig && typeof isGrokBotWebhookReady === 'function' && isGrokBotWebhookReady(extConfig)) {
    const displayName = resolveExternalQuizAiDisplayName(extConfig);
    const webdavCfg =
      webDavSyncEngine && typeof webDavSyncEngine.loadConfig === 'function'
        ? await webDavSyncEngine.loadConfig()
        : null;
    if (!isWebDavReadyForVocabSync(webdavCfg)) {
      return {
        result: {
          status: 'failed',
          providerName: displayName,
          generatedAt: Date.now(),
          summary: '',
          weaknessPatterns: [],
          focusNotes: [],
          nextActionTip: '',
          recommendedWordIds: [],
          errorMessage:
            '请先在「设置 → WebDAV 双机同步」中启用并配置网盘，用于接收外部 AI 写回的报告与音频。',
        },
        payload,
      };
    }

    // 3a. 已有 pending 记录且非 force：绝不重复 POST，直接查一次并按剩余检查点续轮询
    if (!options.force && record.aiReport && record.aiReport.status === 'pending') {
      const remoteQuizId = record.aiReport.remoteQuizId || record.id;
      const submittedAt = record.aiReport.submittedAt ?? record.finishedAt ?? Date.now();
      options.onPartial?.(record.aiReport);

      const pollOutcome = await pollGrokReportUntilSettled(remoteQuizId, {
        vocabSyncDir: extConfig.vocabSyncDir,
        submittedAt,
        checkImmediateFirst: true,
        outcomes: record.wordOutcomes,
        providerDisplayName: displayName,
        onCheck: options.onPollProgress,
        signal: options.signal,
      });

      if (pollOutcome.state === 'ready' || pollOutcome.state === 'failed') {
        const settled: QuizAiReportResult = {
          ...pollOutcome.report,
          remoteQuizId,
          submittedAt,
          submittedRoundCount: record.aiReport.submittedRoundCount ?? record.rounds.length,
        };
        await updateQuizRecordAiReport(record.id, settled);
        if (settled.status === 'ready' && settled.recommendedNextWords?.length) {
          await saveLocalRecommendCache(settled.recommendedNextWords, displayName, remoteQuizId);
        }
        return { result: settled, payload };
      }

      if (pollOutcome.state === 'pending_timeout') {
        const paused: QuizAiReportResult = {
          ...record.aiReport,
          status: 'pending',
          remoteQuizId,
          submittedAt,
          pollExhausted: true,
        };
        await updateQuizRecordAiReport(record.id, paused);
        return { result: paused, payload };
      }

      return { result: record.aiReport, payload };
    }

    // 3b. 历史失败记录保持失败态，交由用户决定是否重发
    if (!options.force && record.aiReport && record.aiReport.status === 'failed') {
      return { result: record.aiReport, payload };
    }

    // 3c. 历史页打开从未提交过的旧记录，仅在 allowAutoSubmit !== false 时自动发单
    if (!options.force && options.allowAutoSubmit === false && !record.aiReport) {
      const latestRound =
        record.rounds.length > 0 ? record.rounds[record.rounds.length - 1].roundNumber : 1;
      const topFocus = rankFocusWords(record.wordOutcomes, latestRound).slice(0, 8);
      return {
        result: {
          status: 'awaiting_adapter',
          providerName: displayName,
          generatedAt: Date.now(),
          summary: '',
          weaknessPatterns: payload.errorBreakdown
            .slice(0, 3)
            .map((b) => `${b.label}（${b.count} 词，占比 ${b.pct}%）`),
          focusNotes: [],
          nextActionTip: '',
          recommendedWordIds: topFocus.map((w) => w.wordId),
        },
        payload,
      };
    }

    // 3d. 发起 Webhook POST（严格只认 HTTP 200 接单）
    const remoteQuizId =
      options.force && record.aiReport?.remoteQuizId ? createQuizSessionId() : record.id;

    const historyWrongCountByWordId = await buildHistoryWrongMap(record);
    const requestBody = buildGrokQuizReportRequest(record, {
      quizId: remoteQuizId,
      accent: options.accent,
      historyWrongCountByWordId,
    });

    if (typeof exportSkillNow === 'function') {
      try {
        await Promise.race([
          exportSkillNow({ trigger: 'auto' }),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]);
      } catch {
        // ignore
      }
    }

    void backupRawQuizRequestBestEffort(requestBody, {
      vocabSyncDir: extConfig.vocabSyncDir,
    });

    const submitRes = await submitQuizReportToGrokWebhook(requestBody, extConfig, {
      signal: options.signal,
    });

    if (!submitRes.accepted) {
      const rejected: QuizAiReportResult = {
        status: 'failed',
        providerName: displayName,
        generatedAt: Date.now(),
        summary: '',
        weaknessPatterns: [],
        focusNotes: [],
        nextActionTip: '',
        recommendedWordIds: [],
        remoteQuizId,
        submittedRoundCount: record.rounds.length,
        pollExhausted: false,
        errorMessage: submitRes.errorMessage ?? `Webhook 返回 HTTP ${submitRes.status}，未接单。`,
      };
      await updateQuizRecordAiReport(record.id, rejected);
      return { result: rejected, payload };
    }

    const submittedAt = Date.now();
    const pendingReport: QuizAiReportResult = {
      status: 'pending',
      providerName: displayName,
      generatedAt: submittedAt,
      summary: '',
      weaknessPatterns: payload.errorBreakdown
        .slice(0, 3)
        .map((b) => `${b.label}（${b.count} 词，占比 ${b.pct}%）`),
      focusNotes: [],
      nextActionTip: '',
      recommendedWordIds: [],
      remoteQuizId,
      submittedAt,
      submittedRoundCount: record.rounds.length,
      pollExhausted: false,
    };
    await updateQuizRecordAiReport(record.id, pendingReport);
    options.onPartial?.(pendingReport);

    const pollOutcome = await pollGrokReportUntilSettled(remoteQuizId, {
      vocabSyncDir: extConfig.vocabSyncDir,
      submittedAt,
      outcomes: record.wordOutcomes,
      providerDisplayName: displayName,
      onCheck: options.onPollProgress,
      signal: options.signal,
    });

    if (pollOutcome.state === 'ready' || pollOutcome.state === 'failed') {
      const settled: QuizAiReportResult = {
        ...pollOutcome.report,
        remoteQuizId,
        submittedAt,
        submittedRoundCount: record.rounds.length,
      };
      await updateQuizRecordAiReport(record.id, settled);
      if (settled.status === 'ready' && settled.recommendedNextWords?.length) {
        await saveLocalRecommendCache(settled.recommendedNextWords, displayName, remoteQuizId);
      }
      return { result: settled, payload };
    }

    if (pollOutcome.state === 'pending_timeout') {
      const timedOut: QuizAiReportResult = {
        ...pendingReport,
        pollExhausted: true,
      };
      await updateQuizRecordAiReport(record.id, timedOut);
      return { result: timedOut, payload };
    }

    return { result: pendingReport, payload };
  }

  // 4. 尚未接入任何外部 AI -> 返回开放入口占位对象（0ms、不报错）
  const latestRound =
    record.rounds.length > 0 ? record.rounds[record.rounds.length - 1].roundNumber : 1;
  const topFocus = rankFocusWords(record.wordOutcomes, latestRound).slice(0, 8);
  return {
    result: {
      status: 'awaiting_adapter',
      providerName: '外部 AI 接入预留位',
      generatedAt: Date.now(),
      summary: '',
      weaknessPatterns: payload.errorBreakdown
        .slice(0, 3)
        .map((b) => `${b.label}（${b.count} 词，占比 ${b.pct}%）`),
      focusNotes: [],
      nextActionTip: '',
      recommendedWordIds: topFocus.map((w) => w.wordId),
    },
    payload,
  };
}

/**
 * 为「AI 推荐」「AI 推荐下一测」「综合诊断考」生成词表：
 *   1. 自定义插件适配器 -> 2. 坚果云 /VocabSync/meta/next_recommend.json（不现场等 Bot）
 *   -> 3. 本地缓存的上一次任意 AI 推荐词（兼容直连 LLM 与 Webhook 模式）-> 4. 本地智能弱词组卷。
 */
export async function buildRecommendedQuizDeck(options: {
  purpose: 'ai_recommend' | 'next_after_report' | 'diagnostic';
  bookId: string | null;
  targetCount?: number;
  latestRecord?: QuizSessionRecord | null;
  signal?: AbortSignal;
}): Promise<QuizRecommendAiResult> {
  const targetCount = Math.max(
    5,
    Math.min(200, Math.floor(options.targetCount ?? (options.purpose === 'diagnostic' ? 40 : 30)))
  );
  const candidates = await buildLocalCandidatePool(options.bookId, options.latestRecord);
  const validIdSet = new Set(candidates.map((c) => c.wordId));
  const latestPayload = options.latestRecord
    ? buildCompactAiReportPayload(options.latestRecord)
    : null;

  // 1. 编程式自定义适配器
  const adapter = activeAdapter;
  if (adapter && typeof adapter.recommendWords === 'function') {
    try {
      const res = await adapter.recommendWords(
        {
          purpose: options.purpose,
          targetCount,
          latestReport: latestPayload,
          candidatePool: candidates.slice(0, 120),
        },
        { signal: options.signal }
      );
      const filtered = (res.wordIds ?? []).filter((id) => validIdSet.has(id));
      if (filtered.length > 0) {
        return {
          wordIds: filtered.slice(0, targetCount),
          source: 'external_ai',
          adapterConnected: true,
          providerName: adapter.name,
          reasonSummary: res.reasonSummary || `由 ${adapter.name} 智能组卷（${filtered.length} 词）`,
        };
      }
    } catch (err: unknown) {
      console.warn('[quizAiAdapter] 外部推荐接口异常，自动回退本地智能组卷：', err);
    }
  }

  // 2. 读取坚果云 `/VocabSync/meta/next_recommend.json` + 本机缓存的任意外部 AI 推荐词（零等待）
  try {
    const extConfig =
      typeof loadExternalQuizAiConfig === 'function' ? await loadExternalQuizAiConfig() : null;
    const vocabSyncDir = extConfig?.vocabSyncDir ?? DEFAULT_VOCAB_SYNC_DIR;
    const displayName = resolveExternalQuizAiDisplayName(extConfig);

    const [remoteRec, localRec] = await Promise.all([
      typeof fetchPrecomputedNextRecommend === 'function'
        ? fetchPrecomputedNextRecommend({ vocabSyncDir, signal: options.signal })
        : Promise.resolve(null),
      loadLocalRecommendCache(),
    ]);

    const spellings: string[] = [];
    const seenSpelling = new Set<string>();
    const absorbSpellings = (list?: readonly string[]) => {
      for (const s of list ?? []) {
        const key = s.trim().toLowerCase();
        if (!key || seenSpelling.has(key)) continue;
        seenSpelling.add(key);
        spellings.push(s.trim());
      }
    };

    if (options.purpose === 'next_after_report') {
      absorbSpellings(options.latestRecord?.aiReport?.recommendedNextWords);
    }
    absorbSpellings(remoteRec?.recommended_next_words);
    absorbSpellings(localRec?.words);

    if (spellings.length > 0) {
      const aiWordIds = await resolveSpellingsToLocalWordIds(spellings);
      if (aiWordIds.length > 0) {
        const picked: string[] = aiWordIds.slice(0, targetCount);
        const pickedSet = new Set(picked);
        if (picked.length < targetCount) {
          const localPad = selectLocalSmartDeck(candidates, options.purpose, targetCount);
          for (const id of localPad) {
            if (picked.length >= targetCount) break;
            if (!pickedSet.has(id)) {
              pickedSet.add(id);
              picked.push(id);
            }
          }
        }
        const provider = localRec?.providerName || displayName;
        return {
          wordIds: picked,
          source: 'external_ai',
          adapterConnected: true,
          providerName: provider,
          reasonSummary: `已优先载入 ${provider} 推荐词 ${Math.min(aiWordIds.length, targetCount)} 个，共组卷 ${picked.length} 词`,
        };
      }
    }
  } catch {
    // 不可达或未配置时静默回退本地智能组卷
  }

  // 3. 本地智能弱词兜底组卷
  const localPicked = selectLocalSmartDeck(candidates, options.purpose, targetCount);
  const reasonSummary =
    options.purpose === 'diagnostic'
      ? `综合历史错词、高不熟度、星标词与熟知词抽检（${localPicked.length} 词）`
      : options.purpose === 'next_after_report'
        ? `结合本场错词与近期薄弱词组卷（${localPicked.length} 词）`
        : `按近期错词、不熟度与星标权重精选（${localPicked.length} 词）`;

  return {
    wordIds: localPicked,
    source: 'local_placeholder',
    adapterConnected: false,
    providerName: '外部 AI 接入预留位',
    reasonSummary,
  };
}

export { isExternalQuizAiReady };
