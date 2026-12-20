/**
 * src/core/database/starredWords.ts
 * --------------------------------------------------------
 * 星标生词独立持久化仓库（支持退出保留、跨 List 共享、WebDAV 逐词 LWW 跨设备同步）：
 *   - 存储于 plugin_kv（pluginId = 'core-study', key = 'starred_words_v1'）
 *   - 每个 wordId 保留独立 { starred: boolean, updatedAt: number }，
 *     普通复习/不熟度变更/熟词归档绝不误覆星标状态，双端取消星标也可精确同步
 */

import { PluginKVStore } from './PluginKVStore';

export const STARRED_WORDS_PLUGIN_ID = 'core-study';
export const STARRED_WORDS_KEY = 'starred_words_v1';

export interface StarredWordEntry {
  starred: boolean;
  updatedAt: number;
}

export interface StarredWordsSnapshot {
  entries: Record<string, StarredWordEntry>;
  updatedAt: number;
}

type StarredChangeListener = (snapshot: StarredWordsSnapshot) => void;
const listeners = new Set<StarredChangeListener>();

let cachedSnapshot: StarredWordsSnapshot | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

function sanitizeSnapshot(raw: unknown): StarredWordsSnapshot {
  const entries: Record<string, StarredWordEntry> = {};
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
        const starred = entryRec.starred === true;
        const ts =
          typeof entryRec.updatedAt === 'number' &&
          Number.isFinite(entryRec.updatedAt) &&
          entryRec.updatedAt > 0
            ? Math.trunc(entryRec.updatedAt)
            : updatedAt;
        entries[wid] = { starred, updatedAt: ts };
        if (ts > updatedAt) updatedAt = ts;
      }
    }
  }
  return { entries, updatedAt };
}

/** 逐词按 updatedAt 做 LWW 合并（同时间戳时优先保留星标=true，避免并集丢失） */
export function mergeStarredWordsSnapshot(
  localRaw: unknown,
  incomingRaw: unknown
): StarredWordsSnapshot {
  const local = sanitizeSnapshot(localRaw);
  const incoming = sanitizeSnapshot(incomingRaw);
  const merged: Record<string, StarredWordEntry> = { ...local.entries };
  let maxTs = Math.max(local.updatedAt, incoming.updatedAt);

  for (const [wid, inc] of Object.entries(incoming.entries)) {
    const cur = merged[wid];
    if (!cur) {
      merged[wid] = { starred: inc.starred, updatedAt: inc.updatedAt };
    } else if (inc.updatedAt > cur.updatedAt) {
      merged[wid] = { starred: inc.starred, updatedAt: inc.updatedAt };
    } else if (inc.updatedAt === cur.updatedAt && inc.starred && !cur.starred) {
      merged[wid] = { starred: true, updatedAt: inc.updatedAt };
    }
    if (merged[wid].updatedAt > maxTs) maxTs = merged[wid].updatedAt;
  }

  return { entries: merged, updatedAt: maxTs };
}

function notifyListeners(snapshot: StarredWordsSnapshot): void {
  for (const fn of listeners) {
    try {
      fn(snapshot);
    } catch {
      // ignore listener error
    }
  }
}

export function subscribeStarredWords(listener: StarredChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function extractStarredWordIds(snapshot: StarredWordsSnapshot): string[] {
  return Object.entries(snapshot.entries)
    .filter(([, entry]) => entry.starred === true)
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
    .map(([wordId]) => wordId);
}

export function extractStarredWordMap(snapshot: StarredWordsSnapshot): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [wordId, entry] of Object.entries(snapshot.entries)) {
    if (entry.starred === true) out[wordId] = true;
  }
  return out;
}

export async function loadStarredWordsSnapshot(forceReload = false): Promise<StarredWordsSnapshot> {
  if (!forceReload && cachedSnapshot !== null) {
    return cachedSnapshot;
  }
  const stored = await PluginKVStore.get<StarredWordsSnapshot>(
    STARRED_WORDS_PLUGIN_ID,
    STARRED_WORDS_KEY
  );
  const clean = sanitizeSnapshot(stored);
  cachedSnapshot = clean;
  return clean;
}

export async function listStarredWordIds(forceReload = false): Promise<string[]> {
  const snapshot = await loadStarredWordsSnapshot(forceReload);
  return extractStarredWordIds(snapshot);
}

export async function loadStarredWordMap(forceReload = false): Promise<Record<string, boolean>> {
  const snapshot = await loadStarredWordsSnapshot(forceReload);
  return extractStarredWordMap(snapshot);
}

export async function setWordStarred(
  wordId: string,
  starred: boolean,
  now: number = Date.now()
): Promise<{ starred: boolean; snapshot: StarredWordsSnapshot }> {
  const run = async () => {
    const latest = await loadStarredWordsSnapshot(true);
    const prevEntry = latest.entries[wordId];
    const stamp = Math.max(Math.trunc(now), (prevEntry?.updatedAt ?? 0) + 1, latest.updatedAt + 1);
    const next: StarredWordsSnapshot = {
      entries: {
        ...latest.entries,
        [wordId]: { starred, updatedAt: stamp },
      },
      updatedAt: stamp,
    };
    cachedSnapshot = next;
    await PluginKVStore.set(STARRED_WORDS_PLUGIN_ID, STARRED_WORDS_KEY, next);
    notifyListeners(next);
    return { starred, snapshot: next };
  };
  const task = writeQueue.then(run, run);
  writeQueue = task.catch(() => undefined);
  return task;
}

export async function toggleWordStarred(
  wordId: string,
  now: number = Date.now()
): Promise<{ starred: boolean; snapshot: StarredWordsSnapshot }> {
  const latest = await loadStarredWordsSnapshot(true);
  const currentlyStarred = latest.entries[wordId]?.starred === true;
  return setWordStarred(wordId, !currentlyStarred, now);
}

export function clearStarredWordsMemoryCache(): void {
  cachedSnapshot = null;
}
