/**
 * src/features/ext-quiz-center/quizHistoryStore.ts
 * --------------------------------------------------------
 * 测验历史持久化仓库（存于 plugin_kv，零新增核心表）：
 *   - pluginId = 'ext-quiz-center'，key = 'quiz_history_v1'
 *   - 支持多设备并集 + 单条记录 LWW + 逻辑删除墓碑合并（兼容 WebDAV 与 .parro.json 备份）
 *   - 自动维护同一日期下的当日场次序号（如 12月25日 · 第1次测验 / 第2次测验）
 */

import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  computeWeightedErrorRate,
  type QuizAiReportResult,
  type QuizModeKind,
  type QuizOriginKind,
  type QuizRoundRecord,
  type QuizSessionRecord,
  type QuizTierKind,
  type QuizWordOutcome,
} from './quizAnalytics';

export const QUIZ_HISTORY_PLUGIN_ID = 'ext-quiz-center';
export const QUIZ_HISTORY_KEY = 'quiz_history_v1';
const MAX_PERSISTED_SESSIONS = 200;

export interface QuizHistorySnapshot {
  records: QuizSessionRecord[];
  deletedIds: Record<string, number>;
  updatedAt: number;
}

type QuizHistoryListener = (snapshot: QuizHistorySnapshot) => void;
const listeners = new Set<QuizHistoryListener>();

let cachedSnapshot: QuizHistorySnapshot | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

function sanitizeRounds(raw: unknown): QuizRoundRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: QuizRoundRecord[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const totalCount =
      typeof rec.totalCount === 'number' && Number.isFinite(rec.totalCount)
        ? Math.max(0, Math.floor(rec.totalCount))
        : 0;
    const wrongCount =
      typeof rec.wrongCount === 'number' && Number.isFinite(rec.wrongCount)
        ? Math.max(0, Math.min(totalCount, Math.floor(rec.wrongCount)))
        : 0;
    const roundNumber =
      typeof rec.roundNumber === 'number' && Number.isFinite(rec.roundNumber)
        ? Math.max(1, Math.floor(rec.roundNumber))
        : i + 1;
    const durationMs =
      typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs)
        ? Math.max(0, Math.floor(rec.durationMs))
        : 0;
    const errorPct = totalCount > 0 ? Math.round((wrongCount / totalCount) * 1000) / 10 : 0;
    out.push({ roundNumber, totalCount, wrongCount, errorPct, durationMs });
  }
  return out;
}

function sanitizeActions(raw: unknown): QuizWordOutcome['actions'] {
  if (!Array.isArray(raw)) return undefined;
  const out: NonNullable<QuizWordOutcome['actions']> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const ev = item as Record<string, unknown>;
    if (typeof ev.type !== 'string' || !ev.type.trim()) continue;
    out.push({
      round:
        typeof ev.round === 'number' && Number.isFinite(ev.round) && ev.round >= 1
          ? Math.floor(ev.round)
          : 1,
      type: ev.type.trim() as NonNullable<QuizWordOutcome['actions']>[number]['type'],
      atMs:
        typeof ev.atMs === 'number' && Number.isFinite(ev.atMs)
          ? Math.max(0, Math.floor(ev.atMs))
          : 0,
      value: typeof ev.value === 'string' ? ev.value.slice(0, 80) : undefined,
      meta: typeof ev.meta === 'string' ? ev.meta.slice(0, 80) : undefined,
    });
    if (out.length >= 32) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeWordOutcomes(raw: unknown): QuizWordOutcome[] {
  if (!Array.isArray(raw)) return [];
  const out: QuizWordOutcome[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.wordId !== 'string' || !rec.wordId.trim()) continue;
    const wrongRounds = Array.isArray(rec.wrongRounds)
      ? rec.wrongRounds
          .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 1)
          .map((n) => Math.floor(n))
      : [];
    const wrongAttempts = Array.isArray(rec.wrongAttempts)
      ? rec.wrongAttempts
          .filter((s): s is string => typeof s === 'string')
          .map((s) => s.slice(0, 64))
          .slice(0, 12)
      : undefined;
    const optNum = (key: string) =>
      typeof rec[key] === 'number' && Number.isFinite(rec[key] as number)
        ? Math.max(0, Math.floor(rec[key] as number))
        : undefined;
    out.push({
      wordId: rec.wordId.trim(),
      spelling: typeof rec.spelling === 'string' ? rec.spelling : rec.wordId.trim(),
      meaning: typeof rec.meaning === 'string' ? rec.meaning : '',
      wrongRounds,
      wrongAttempts: wrongAttempts && wrongAttempts.length > 0 ? wrongAttempts : undefined,
      lastWrongInput: typeof rec.lastWrongInput === 'string' ? rec.lastWrongInput : undefined,
      confusedWithSpelling:
        typeof rec.confusedWithSpelling === 'string' ? rec.confusedWithSpelling : undefined,
      errorCategory:
        typeof rec.errorCategory === 'string'
          ? (rec.errorCategory as QuizWordOutcome['errorCategory'])
          : undefined,
      firstAttemptMs: optNum('firstAttemptMs') ?? 0,
      maxElapsedMs: optNum('maxElapsedMs') ?? 0,
      thinkBeforeTypeMs: optNum('thinkBeforeTypeMs'),
      audioPlayCount: optNum('audioPlayCount'),
      audioPlayedBeforeSubmit:
        typeof rec.audioPlayedBeforeSubmit === 'boolean' ? rec.audioPlayedBeforeSubmit : undefined,
      retypedCorrectlyAfterWrong:
        typeof rec.retypedCorrectlyAfterWrong === 'boolean'
          ? rec.retypedCorrectlyAfterWrong
          : undefined,
      skippedAfterWrongCount: optNum('skippedAfterWrongCount'),
      answerStudyMs: optNum('answerStudyMs'),
      backspaceCount: optNum('backspaceCount'),
      inspectCount: optNum('inspectCount'),
      revealedDirectly:
        typeof rec.revealedDirectly === 'boolean' ? rec.revealedDirectly : undefined,
      actions: sanitizeActions(rec.actions),
      unfamiliarSnapshot: optNum('unfamiliarSnapshot'),
      starredSnapshot: typeof rec.starredSnapshot === 'boolean' ? rec.starredSnapshot : undefined,
    });
  }
  return out;
}

function sanitizeRecord(raw: unknown): QuizSessionRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.id !== 'string' || !rec.id.trim()) return null;
  const rounds = sanitizeRounds(rec.rounds);
  const metrics = computeWeightedErrorRate(rounds);
  const startedAt =
    typeof rec.startedAt === 'number' && Number.isFinite(rec.startedAt) && rec.startedAt > 0
      ? Math.trunc(rec.startedAt)
      : Date.now();
  const finishedAt =
    typeof rec.finishedAt === 'number' && Number.isFinite(rec.finishedAt) && rec.finishedAt > 0
      ? Math.trunc(rec.finishedAt)
      : startedAt;
  const updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? Math.trunc(rec.updatedAt)
      : finishedAt;
  const dateKey =
    typeof rec.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rec.dateKey)
      ? rec.dateKey
      : new Date(startedAt).toISOString().slice(0, 10);
  const daySequence =
    typeof rec.daySequence === 'number' && Number.isFinite(rec.daySequence) && rec.daySequence >= 1
      ? Math.floor(rec.daySequence)
      : 1;
  const quizKind: QuizTierKind = rec.quizKind === 'diagnostic' ? 'diagnostic' : 'normal';
  const mode: QuizModeKind = rec.mode === 'choice' ? 'choice' : 'spelling';
  const sourceKind: QuizOriginKind =
    typeof rec.sourceKind === 'string' ? (rec.sourceKind as QuizOriginKind) : 'notebook';
  const sourceLabel =
    typeof rec.sourceLabel === 'string' && rec.sourceLabel.trim().length > 0
      ? rec.sourceLabel.trim()
      : quizKind === 'diagnostic'
        ? '综合诊断考'
        : '词汇测验';
  const initialWordIds = Array.isArray(rec.initialWordIds)
    ? rec.initialWordIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];

  return {
    id: rec.id.trim(),
    startedAt,
    finishedAt,
    updatedAt,
    dateKey,
    daySequence,
    quizKind,
    mode,
    sourceKind,
    sourceLabel,
    listId: typeof rec.listId === 'string' && rec.listId.trim() ? rec.listId.trim() : null,
    initialWordIds,
    rounds,
    wordOutcomes: sanitizeWordOutcomes(rec.wordOutcomes),
    metrics,
    aiReport:
      rec.aiReport && typeof rec.aiReport === 'object'
        ? (rec.aiReport as QuizAiReportResult)
        : null,
  };
}

function pruneSnapshot(snapshot: QuizHistorySnapshot): QuizHistorySnapshot {
  const sorted = snapshot.records
    .slice()
    .sort((a, b) => (b.finishedAt !== a.finishedAt ? b.finishedAt - a.finishedAt : b.id.localeCompare(a.id)))
    .slice(0, MAX_PERSISTED_SESSIONS);

  const deletedEntries = Object.entries(snapshot.deletedIds)
    .filter(([, ts]) => typeof ts === 'number' && Number.isFinite(ts) && ts > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_PERSISTED_SESSIONS);
  const deletedIds: Record<string, number> = {};
  for (const [k, v] of deletedEntries) deletedIds[k] = Math.trunc(v);

  return {
    records: sorted,
    deletedIds,
    updatedAt: snapshot.updatedAt,
  };
}

export function sanitizeQuizHistorySnapshot(raw: unknown): QuizHistorySnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { records: [], deletedIds: {}, updatedAt: 0 };
  }
  const rec = raw as Record<string, unknown>;
  let updatedAt =
    typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? Math.trunc(rec.updatedAt)
      : 0;
  const deletedIds: Record<string, number> = {};
  if (rec.deletedIds && typeof rec.deletedIds === 'object' && !Array.isArray(rec.deletedIds)) {
    for (const [id, ts] of Object.entries(rec.deletedIds as Record<string, unknown>)) {
      if (!id || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue;
      deletedIds[id] = Math.trunc(ts);
      if (ts > updatedAt) updatedAt = Math.trunc(ts);
    }
  }
  const byId = new Map<string, QuizSessionRecord>();
  if (Array.isArray(rec.records)) {
    for (const rawItem of rec.records) {
      const clean = sanitizeRecord(rawItem);
      if (!clean) continue;
      const delTs = deletedIds[clean.id] ?? 0;
      if (delTs >= clean.updatedAt) continue;
      const existing = byId.get(clean.id);
      if (!existing || clean.updatedAt > existing.updatedAt) {
        byId.set(clean.id, clean);
      }
      if (clean.updatedAt > updatedAt) updatedAt = clean.updatedAt;
    }
  }
  return pruneSnapshot({
    records: Array.from(byId.values()),
    deletedIds,
    updatedAt,
  });
}

/** 跨设备合并测验历史（按 record.id 并集 + updatedAt LWW + 墓碑删除，满足交换律与幂等性） */
export function mergeQuizHistorySnapshot(localRaw: unknown, incomingRaw: unknown): QuizHistorySnapshot {
  const local = sanitizeQuizHistorySnapshot(localRaw);
  const incoming = sanitizeQuizHistorySnapshot(incomingRaw);
  const deletedIds: Record<string, number> = { ...local.deletedIds };
  let maxTs = Math.max(local.updatedAt, incoming.updatedAt);

  for (const [id, ts] of Object.entries(incoming.deletedIds)) {
    const prev = deletedIds[id] ?? 0;
    if (ts > prev) deletedIds[id] = ts;
    if (ts > maxTs) maxTs = ts;
  }

  const byId = new Map<string, QuizSessionRecord>();
  const absorb = (item: QuizSessionRecord) => {
    const delTs = deletedIds[item.id] ?? 0;
    if (delTs >= item.updatedAt) return;
    const prev = byId.get(item.id);
    if (!prev || item.updatedAt > prev.updatedAt) {
      byId.set(item.id, item);
    } else if (item.updatedAt === prev.updatedAt && item.rounds.length > prev.rounds.length) {
      byId.set(item.id, item);
    }
    if (item.updatedAt > maxTs) maxTs = item.updatedAt;
  };
  for (const r of local.records) absorb(r);
  for (const r of incoming.records) absorb(r);

  return pruneSnapshot({
    records: Array.from(byId.values()),
    deletedIds,
    updatedAt: maxTs,
  });
}

function notifyListeners(snapshot: QuizHistorySnapshot): void {
  for (const fn of listeners) {
    try {
      fn(snapshot);
    } catch {
      // ignore
    }
  }
}

export function subscribeQuizHistory(listener: QuizHistoryListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function loadQuizHistorySnapshot(forceReload = false): Promise<QuizHistorySnapshot> {
  if (!forceReload && cachedSnapshot !== null) {
    return cachedSnapshot;
  }
  const stored = await PluginKVStore.get<QuizHistorySnapshot>(
    QUIZ_HISTORY_PLUGIN_ID,
    QUIZ_HISTORY_KEY
  );
  const clean = sanitizeQuizHistorySnapshot(stored);
  cachedSnapshot = clean;
  return clean;
}

export async function listQuizHistoryRecords(
  order: 'desc' | 'asc' = 'desc',
  forceReload = false
): Promise<QuizSessionRecord[]> {
  const snap = await loadQuizHistorySnapshot(forceReload);
  const copy = snap.records.slice();
  copy.sort((a, b) =>
    order === 'asc'
      ? a.finishedAt - b.finishedAt || a.startedAt - b.startedAt
      : b.finishedAt - a.finishedAt || b.startedAt - a.startedAt
  );
  return copy;
}

export async function getQuizHistoryRecordById(
  id: string,
  forceReload = false
): Promise<QuizSessionRecord | null> {
  const snap = await loadQuizHistorySnapshot(forceReload);
  return snap.records.find((r) => r.id === id) ?? null;
}

/** 生成符合定稿协议 v1.1 的唯一 quiz_id：yyyyMMdd_HHmmss_<4位随机>（如 20261225_211000_a1b2） */
export function createQuizSessionId(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let rand = '';
  for (let i = 0; i < 4; i += 1) {
    rand += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${datePart}_${timePart}_${rand}`;
}

/** 写入或原地更新一次测验记录（同一场第 1/2/3 轮共用同一 id，首次落盘自动计算当日第 N 次） */
export async function upsertQuizHistoryRecord(
  input: Omit<QuizSessionRecord, 'metrics' | 'daySequence' | 'updatedAt'> & {
    daySequence?: number;
    updatedAt?: number;
  }
): Promise<QuizSessionRecord> {
  const run = async (): Promise<QuizSessionRecord> => {
    const latest = await loadQuizHistorySnapshot(true);
    const now = Math.max(Date.now(), latest.updatedAt + 1);
    const existing = latest.records.find((r) => r.id === input.id) ?? null;

    let daySequence = existing?.daySequence ?? input.daySequence ?? 0;
    if (daySequence <= 0) {
      let maxSeqOnDay = 0;
      for (const r of latest.records) {
        if (r.dateKey === input.dateKey && r.daySequence > maxSeqOnDay) {
          maxSeqOnDay = r.daySequence;
        }
      }
      daySequence = maxSeqOnDay + 1;
    }

    const cleanRounds = sanitizeRounds(input.rounds);
    const metrics = computeWeightedErrorRate(cleanRounds);
    const record: QuizSessionRecord = {
      ...input,
      daySequence,
      rounds: cleanRounds,
      metrics,
      updatedAt: Math.max(now, input.updatedAt ?? 0, (existing?.updatedAt ?? 0) + 1),
      aiReport: input.aiReport !== undefined ? input.aiReport : existing?.aiReport ?? null,
    };

    const nextRecords = latest.records.filter((r) => r.id !== record.id);
    nextRecords.unshift(record);
    const nextDeleted = { ...latest.deletedIds };
    delete nextDeleted[record.id];

    const nextSnapshot = pruneSnapshot({
      records: nextRecords,
      deletedIds: nextDeleted,
      updatedAt: record.updatedAt,
    });
    cachedSnapshot = nextSnapshot;
    await PluginKVStore.set(QUIZ_HISTORY_PLUGIN_ID, QUIZ_HISTORY_KEY, nextSnapshot);
    notifyListeners(nextSnapshot);
    return record;
  };
  const task = writeQueue.then(run, run);
  writeQueue = task.catch(() => undefined);
  return task;
}

/** 仅更新某次历史测验的 AI 总结缓存 */
export async function updateQuizRecordAiReport(
  id: string,
  aiReport: QuizAiReportResult
): Promise<QuizSessionRecord | null> {
  const existing = await getQuizHistoryRecordById(id, true);
  if (!existing) return null;
  return upsertQuizHistoryRecord({
    ...existing,
    aiReport,
  });
}

/** 删除一条历史测验记录（写墓碑时间戳，同步后对端也删除） */
export async function deleteQuizHistoryRecord(id: string): Promise<void> {
  const run = async () => {
    const latest = await loadQuizHistorySnapshot(true);
    const now = Math.max(Date.now(), latest.updatedAt + 1);
    const nextSnapshot = pruneSnapshot({
      records: latest.records.filter((r) => r.id !== id),
      deletedIds: {
        ...latest.deletedIds,
        [id]: now,
      },
      updatedAt: now,
    });
    cachedSnapshot = nextSnapshot;
    await PluginKVStore.set(QUIZ_HISTORY_PLUGIN_ID, QUIZ_HISTORY_KEY, nextSnapshot);
    notifyListeners(nextSnapshot);
  };
  const task = writeQueue.then(run, run);
  writeQueue = task.catch(() => undefined);
  return task;
}

export function clearQuizHistoryMemoryCache(): void {
  cachedSnapshot = null;
}
