/**
 * src/core/database/roundDismissed.ts
 * --------------------------------------------------------
 * 「本轮移除」独立持久化仓库（不复用熟词标记字段）：
 *   - 存储于 plugin_kv（pluginId = 'core-study', key = 'round_dismissed_v1'）
 *   - 按 (bookId, unitId, wordId) 精确隔离：
 *       · 退出页面、切换 List、重启应用均持久保留本轮移除状态
 *       · 同一 List 进入下一次计划复习时 unitId 自动变化（new_<list> -> rev_<list>_s0 -> rev_<list>_s1 ...），
 *         自动恢复全部本轮移除单词
 *   - 自动兼容本地 SQLite、.parro.json 备份与 WebDAV 逐词 LWW 跨设备同步
 */

import { PluginKVStore } from './PluginKVStore';

export const ROUND_DISMISSED_PLUGIN_ID = 'core-study';
export const ROUND_DISMISSED_KEY = 'round_dismissed_v1';

const MAX_PERSISTED_ROUND_SCOPES = 80;

export interface RoundDismissWordEntry {
  dismissed: boolean;
  updatedAt: number;
}

export interface RoundDismissUnitBucket {
  entries: Record<string, RoundDismissWordEntry>;
  updatedAt: number;
}

export interface RoundDismissedSnapshot {
  byScopeKey: Record<string, RoundDismissUnitBucket>;
  updatedAt: number;
}

type RoundDismissChangeListener = (snapshot: RoundDismissedSnapshot) => void;
const listeners = new Set<RoundDismissChangeListener>();

let cachedSnapshot: RoundDismissedSnapshot | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

/** 生成 (词书, 计划学习单元) 唯一作用域键 */
export function buildRoundScopeKey(bookId: string, unitId: string): string {
  const cleanBook = typeof bookId === 'string' && bookId.trim().length > 0 ? bookId.trim() : 'default';
  const cleanUnit = typeof unitId === 'string' ? unitId.trim() : '';
  if (!cleanUnit) return '';
  return `${cleanBook}::${cleanUnit}`;
}

function sanitizeBucket(raw: unknown): RoundDismissUnitBucket {
  const entries: Record<string, RoundDismissWordEntry> = {};
  let updatedAt = 0;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0) {
      updatedAt = Math.trunc(rec.updatedAt);
    }
    const rawEntries = rec.entries;
    if (rawEntries && typeof rawEntries === 'object' && !Array.isArray(rawEntries)) {
      for (const [wid, val] of Object.entries(rawEntries as Record<string, unknown>)) {
        if (!wid || !val || typeof val !== 'object' || Array.isArray(val)) continue;
        const entryRec = val as Record<string, unknown>;
        const dismissed = entryRec.dismissed === true;
        const ts =
          typeof entryRec.updatedAt === 'number' &&
          Number.isFinite(entryRec.updatedAt) &&
          entryRec.updatedAt > 0
            ? Math.trunc(entryRec.updatedAt)
            : updatedAt;
        entries[wid] = { dismissed, updatedAt: ts };
        if (ts > updatedAt) updatedAt = ts;
      }
    }
  }
  return { entries, updatedAt };
}

function pruneScopes(
  byScopeKey: Record<string, RoundDismissUnitBucket>
): Record<string, RoundDismissUnitBucket> {
  const keys = Object.keys(byScopeKey);
  if (keys.length <= MAX_PERSISTED_ROUND_SCOPES) return byScopeKey;
  keys.sort((a, b) => {
    const diff = (byScopeKey[b]?.updatedAt ?? 0) - (byScopeKey[a]?.updatedAt ?? 0);
    return diff !== 0 ? diff : b.localeCompare(a);
  });
  const trimmed: Record<string, RoundDismissUnitBucket> = {};
  for (const k of keys.slice(0, MAX_PERSISTED_ROUND_SCOPES)) {
    trimmed[k] = byScopeKey[k];
  }
  return trimmed;
}

function sanitizeSnapshot(raw: unknown): RoundDismissedSnapshot {
  const byScopeKey: Record<string, RoundDismissUnitBucket> = {};
  let updatedAt = 0;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0) {
      updatedAt = Math.trunc(rec.updatedAt);
    }
    const rawScopes = rec.byScopeKey;
    if (rawScopes && typeof rawScopes === 'object' && !Array.isArray(rawScopes)) {
      for (const [scopeKey, bucketRaw] of Object.entries(rawScopes as Record<string, unknown>)) {
        if (!scopeKey) continue;
        const bucket = sanitizeBucket(bucketRaw);
        if (Object.keys(bucket.entries).length === 0) continue;
        byScopeKey[scopeKey] = bucket;
        if (bucket.updatedAt > updatedAt) updatedAt = bucket.updatedAt;
      }
    }
  }
  return { byScopeKey: pruneScopes(byScopeKey), updatedAt };
}

/** 按 (scopeKey, wordId) 逐词做 LWW 合并（同时间戳优先保留 dismissed=true，满足交换律） */
export function mergeRoundDismissedSnapshot(
  localRaw: unknown,
  incomingRaw: unknown
): RoundDismissedSnapshot {
  const local = sanitizeSnapshot(localRaw);
  const incoming = sanitizeSnapshot(incomingRaw);
  const allScopeKeys = new Set<string>([
    ...Object.keys(local.byScopeKey),
    ...Object.keys(incoming.byScopeKey),
  ]);

  const mergedScopes: Record<string, RoundDismissUnitBucket> = {};
  let maxTs = Math.max(local.updatedAt, incoming.updatedAt);

  for (const scopeKey of allScopeKeys) {
    const localBucket = local.byScopeKey[scopeKey];
    const incBucket = incoming.byScopeKey[scopeKey];
    const entries: Record<string, RoundDismissWordEntry> = { ...(localBucket?.entries ?? {}) };
    let bucketTs = Math.max(localBucket?.updatedAt ?? 0, incBucket?.updatedAt ?? 0);

    for (const [wid, inc] of Object.entries(incBucket?.entries ?? {})) {
      const cur = entries[wid];
      if (!cur || inc.updatedAt > cur.updatedAt) {
        entries[wid] = { dismissed: inc.dismissed, updatedAt: inc.updatedAt };
      } else if (inc.updatedAt === cur.updatedAt && inc.dismissed && !cur.dismissed) {
        entries[wid] = { dismissed: true, updatedAt: inc.updatedAt };
      }
      if (entries[wid].updatedAt > bucketTs) bucketTs = entries[wid].updatedAt;
    }

    if (Object.keys(entries).length > 0) {
      mergedScopes[scopeKey] = { entries, updatedAt: bucketTs };
      if (bucketTs > maxTs) maxTs = bucketTs;
    }
  }

  return {
    byScopeKey: pruneScopes(mergedScopes),
    updatedAt: maxTs,
  };
}

function notifyListeners(snapshot: RoundDismissedSnapshot): void {
  for (const fn of listeners) {
    try {
      fn(snapshot);
    } catch {
      // ignore listener error
    }
  }
}

export function subscribeRoundDismissed(listener: RoundDismissChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function extractDismissedMapForScope(
  snapshot: RoundDismissedSnapshot,
  scopeKey: string
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!scopeKey) return out;
  const bucket = snapshot.byScopeKey[scopeKey];
  if (!bucket) return out;
  for (const [wordId, entry] of Object.entries(bucket.entries)) {
    if (entry.dismissed === true) out[wordId] = true;
  }
  return out;
}

export async function loadRoundDismissedSnapshot(
  forceReload = false
): Promise<RoundDismissedSnapshot> {
  if (!forceReload && cachedSnapshot !== null) {
    return cachedSnapshot;
  }
  const stored = await PluginKVStore.get<RoundDismissedSnapshot>(
    ROUND_DISMISSED_PLUGIN_ID,
    ROUND_DISMISSED_KEY
  );
  const clean = sanitizeSnapshot(stored);
  cachedSnapshot = clean;
  return clean;
}

export async function loadRoundDismissedMap(
  scopeKey: string,
  forceReload = false
): Promise<Record<string, boolean>> {
  if (!scopeKey) return {};
  const snapshot = await loadRoundDismissedSnapshot(forceReload);
  return extractDismissedMapForScope(snapshot, scopeKey);
}

export async function setWordRoundDismissed(
  scopeKey: string,
  wordId: string,
  dismissed: boolean,
  now: number = Date.now()
): Promise<{ dismissed: boolean; snapshot: RoundDismissedSnapshot }> {
  const run = async () => {
    const latest = await loadRoundDismissedSnapshot(true);
    if (!scopeKey || !wordId) {
      return { dismissed: false, snapshot: latest };
    }
    const prevBucket = latest.byScopeKey[scopeKey];
    const prevEntry = prevBucket?.entries[wordId];
    const stamp = Math.max(
      Math.trunc(now),
      (prevEntry?.updatedAt ?? 0) + 1,
      (prevBucket?.updatedAt ?? 0) + 1,
      latest.updatedAt + 1
    );
    const nextBucket: RoundDismissUnitBucket = {
      entries: {
        ...(prevBucket?.entries ?? {}),
        [wordId]: { dismissed, updatedAt: stamp },
      },
      updatedAt: stamp,
    };
    const next: RoundDismissedSnapshot = {
      byScopeKey: pruneScopes({
        ...latest.byScopeKey,
        [scopeKey]: nextBucket,
      }),
      updatedAt: stamp,
    };
    cachedSnapshot = next;
    await PluginKVStore.set(ROUND_DISMISSED_PLUGIN_ID, ROUND_DISMISSED_KEY, next);
    notifyListeners(next);
    return { dismissed, snapshot: next };
  };
  const task = writeQueue.then(run, run);
  writeQueue = task.catch(() => undefined);
  return task;
}

/** 恢复当前计划单元内全部被「本轮移除」的单词（不影响熟词标记与其他单元） */
export async function restoreAllInRoundScope(
  scopeKey: string,
  wordIds?: readonly string[],
  now: number = Date.now()
): Promise<{ restoredCount: number; snapshot: RoundDismissedSnapshot }> {
  const run = async () => {
    const latest = await loadRoundDismissedSnapshot(true);
    if (!scopeKey) {
      return { restoredCount: 0, snapshot: latest };
    }
    const prevBucket = latest.byScopeKey[scopeKey];
    if (!prevBucket) {
      return { restoredCount: 0, snapshot: latest };
    }
    const allowSet = wordIds && wordIds.length > 0 ? new Set(wordIds) : null;
    const targetIds: string[] = [];
    for (const [wid, entry] of Object.entries(prevBucket.entries)) {
      if (entry.dismissed !== true) continue;
      if (allowSet && !allowSet.has(wid)) continue;
      targetIds.push(wid);
    }
    if (targetIds.length === 0) {
      return { restoredCount: 0, snapshot: latest };
    }
    const stamp = Math.max(Math.trunc(now), prevBucket.updatedAt + 1, latest.updatedAt + 1);
    const nextEntries: Record<string, RoundDismissWordEntry> = { ...prevBucket.entries };
    for (const wid of targetIds) {
      nextEntries[wid] = { dismissed: false, updatedAt: stamp };
    }
    const next: RoundDismissedSnapshot = {
      byScopeKey: pruneScopes({
        ...latest.byScopeKey,
        [scopeKey]: {
          entries: nextEntries,
          updatedAt: stamp,
        },
      }),
      updatedAt: stamp,
    };
    cachedSnapshot = next;
    await PluginKVStore.set(ROUND_DISMISSED_PLUGIN_ID, ROUND_DISMISSED_KEY, next);
    notifyListeners(next);
    return { restoredCount: targetIds.length, snapshot: next };
  };
  const task = writeQueue.then(run, run);
  writeQueue = task.catch(() => undefined);
  return task;
}

export function clearRoundDismissedMemoryCache(): void {
  cachedSnapshot = null;
}
