/**
 * 插件 · ext-dictionary · 文件 ⑦ —— src/features/ext-dictionary/ecdictPack.ts
 * --------------------------------------------------------
 * 开源 ECDICT 离线词典包导入与查询（断网秒查）。
 *
 * 存储策略（严守「插件不得自建表 / 不得 ALTER TABLE」）：
 *   - 全部词条按拼写键升序排序后，切成固定大小分片，每片写一条 plugin_kv
 *     （key = ecdict_chunk_<id>，value = 该片词条数组）；
 *   - 另写一条索引 ecdict_index（每片的 [from, to] 键区间 + 词数）；
 *   - 查询时对索引做二分定位分片，再读该片（内存缓存最近一片）。
 * 这样几万~几十万词条也只产生「分片数」级别的 KV 行与同步日志，
 * 不会像逐词一行那样把 sync_oplog 撑爆。
 */

import { PluginKVStore } from '@core/database/PluginKVStore';
import { normalizeSpellingKey } from '@core/database/repositories';

import { DICTIONARY_PLUGIN_ID } from './dictCache';
import { asArray, asNumber, asRecord, asString, readStringList } from './jsonWalk';

export interface EcdictRecord {
  key: string;
  word: string;
  phonetic: string | null;
  /** 中文释义（多行文本） */
  translation: string | null;
  /** 英文释义（多行文本） */
  definition: string | null;
  tags: string[];
  collins: number | null;
  bnc: number | null;
  frq: number | null;
}

interface EcdictChunkMeta {
  id: number;
  from: string;
  to: string;
  count: number;
}

export interface EcdictIndex {
  version: number;
  sourceName: string;
  importedAt: number;
  total: number;
  chunkSize: number;
  chunks: EcdictChunkMeta[];
}

const INDEX_KEY = 'ecdict_index';
const CHUNK_KEY_PREFIX = 'ecdict_chunk_';
const CHUNK_SIZE = 400;
const INDEX_VERSION = 1;

let indexCache: EcdictIndex | null | undefined = undefined;
let chunkCacheId: number | null = null;
let chunkCacheRecords: Map<string, EcdictRecord> | null = null;

function chunkKeyOf(id: number): string {
  return CHUNK_KEY_PREFIX + String(id);
}

function resetMemoryCache(): void {
  indexCache = undefined;
  chunkCacheId = null;
  chunkCacheRecords = null;
}

// ==========================================================
// 1. 解析导入包（兼容多种 ECDICT 导出形态）
// ==========================================================

function readFirstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value !== null) return value;
  }
  return null;
}

function readTagList(record: Record<string, unknown>): string[] {
  const raw = record.tag !== undefined ? record.tag : record.tags;
  if (typeof raw === 'string') {
    return raw
      .split(/[\s,;|/]+/)
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
  }
  return readStringList(raw);
}

function toRecord(item: unknown): EcdictRecord | null {
  const record = asRecord(item);
  if (record === null) return null;

  const word = readFirstString(record, ['word', 'spelling', 'headword', 'term']);
  if (word === null) return null;
  const key = normalizeSpellingKey(word);
  if (key.length === 0) return null;

  const translation = readFirstString(record, ['translation', 'trans', 'zh', 'cn', 'meaning']);
  const definition = readFirstString(record, ['definition', 'def', 'en', 'english']);
  if (translation === null && definition === null) return null;

  return {
    key,
    word,
    phonetic: readFirstString(record, ['phonetic', 'usphone', 'ukphone', 'us', 'uk']),
    translation,
    definition,
    tags: readTagList(record),
    collins: asNumber(record.collins),
    bnc: asNumber(record.bnc),
    frq: asNumber(record.frq),
  };
}

/** 兼容：纯数组 / { words: [] } / { items: [] } / { data: [] } / { list: [] } */
export function parseEcdictPack(raw: unknown): EcdictRecord[] {
  let items: unknown[] = asArray(raw);
  if (items.length === 0) {
    const record = asRecord(raw);
    if (record !== null) {
      const candidates = [record.words, record.items, record.data, record.list, record.entries];
      for (const candidate of candidates) {
        const array = asArray(candidate);
        if (array.length > 0) {
          items = array;
          break;
        }
      }
    }
  }

  const records: EcdictRecord[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const record = toRecord(item);
    if (record === null) continue;
    if (seen.has(record.key)) continue;
    seen.add(record.key);
    records.push(record);
  }

  records.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  return records;
}

// ==========================================================
// 2. 导入（分片写入 + 索引）
// ==========================================================

export interface EcdictImportProgress {
  doneChunks: number;
  totalChunks: number;
  doneWords: number;
  totalWords: number;
}

export async function importEcdictPack(
  raw: unknown,
  sourceName: string,
  onProgress?: (progress: EcdictImportProgress) => void
): Promise<EcdictIndex> {
  const records = parseEcdictPack(raw);
  if (records.length === 0) {
    throw new Error('未识别到有效词条：请提供 ECDICT 导出的 JSON 数组（含 word 与 translation/definition 字段）。');
  }

  // 先清掉旧包，避免新旧分片混在一起
  await clearEcdictPack();

  const chunks: EcdictChunkMeta[] = [];
  const totalChunks = Math.ceil(records.length / CHUNK_SIZE);
  let doneWords = 0;

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const slice = records.slice(chunkIndex * CHUNK_SIZE, (chunkIndex + 1) * CHUNK_SIZE);
    const id = chunkIndex + 1;
    await PluginKVStore.setMany(DICTIONARY_PLUGIN_ID, { [chunkKeyOf(id)]: slice });
    chunks.push({ id, from: slice[0].key, to: slice[slice.length - 1].key, count: slice.length });
    doneWords += slice.length;
    if (onProgress !== undefined) {
      onProgress({
        doneChunks: chunkIndex + 1,
        totalChunks,
        doneWords,
        totalWords: records.length,
      });
    }
  }

  const index: EcdictIndex = {
    version: INDEX_VERSION,
    sourceName,
    importedAt: Date.now(),
    total: records.length,
    chunkSize: CHUNK_SIZE,
    chunks,
  };
  await PluginKVStore.set(DICTIONARY_PLUGIN_ID, INDEX_KEY, index);

  indexCache = index;
  chunkCacheId = null;
  chunkCacheRecords = null;
  return index;
}

// ==========================================================
// 3. 查询（二分定位分片）
// ==========================================================

export async function readEcdictIndex(): Promise<EcdictIndex | null> {
  if (indexCache !== undefined) return indexCache;
  try {
    const raw = await PluginKVStore.get<unknown>(DICTIONARY_PLUGIN_ID, INDEX_KEY);
    const record = asRecord(raw);
    if (record === null || record.version !== INDEX_VERSION) {
      indexCache = null;
      return null;
    }
    const chunks: EcdictChunkMeta[] = [];
    for (const item of asArray(record.chunks)) {
      const chunkRecord = asRecord(item);
      if (chunkRecord === null) continue;
      const id = asNumber(chunkRecord.id);
      const from = asString(chunkRecord.from);
      const to = asString(chunkRecord.to);
      const count = asNumber(chunkRecord.count);
      if (id === null || from === null || to === null || count === null) continue;
      chunks.push({ id, from, to, count });
    }
    if (chunks.length === 0) {
      indexCache = null;
      return null;
    }
    indexCache = {
      version: INDEX_VERSION,
      sourceName: asString(record.sourceName) ?? 'ECDICT',
      importedAt: asNumber(record.importedAt) ?? 0,
      total: asNumber(record.total) ?? 0,
      chunkSize: asNumber(record.chunkSize) ?? CHUNK_SIZE,
      chunks,
    };
    return indexCache;
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 读取离线包索引失败：', error);
    indexCache = null;
    return null;
  }
}

async function loadChunk(id: number): Promise<Map<string, EcdictRecord> | null> {
  if (chunkCacheId === id && chunkCacheRecords !== null) return chunkCacheRecords;
  try {
    const raw = await PluginKVStore.get<unknown>(DICTIONARY_PLUGIN_ID, chunkKeyOf(id));
    const map = new Map<string, EcdictRecord>();
    for (const item of asArray(raw)) {
      const record = asRecord(item);
      if (record === null) continue;
      const key = asString(record.key);
      const word = asString(record.word);
      if (key === null || word === null) continue;
      map.set(key, {
        key,
        word,
        phonetic: asString(record.phonetic),
        translation: asString(record.translation),
        definition: asString(record.definition),
        tags: readStringList(record.tags),
        collins: asNumber(record.collins),
        bnc: asNumber(record.bnc),
        frq: asNumber(record.frq),
      });
    }
    chunkCacheId = id;
    chunkCacheRecords = map;
    return map;
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 读取离线包分片失败：', id, error);
    return null;
  }
}

export async function lookupEcdictRecord(key: string): Promise<EcdictRecord | null> {
  const index = await readEcdictIndex();
  if (index === null || index.chunks.length === 0) return null;

  // 二分：找第一个 to >= key 的分片
  let low = 0;
  let high = index.chunks.length - 1;
  let found: EcdictChunkMeta | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const chunk = index.chunks[middle];
    if (key <= chunk.to) {
      found = chunk;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  if (found === null || key < found.from) return null;

  const records = await loadChunk(found.id);
  if (records === null) return null;
  const record = records.get(key);
  return record !== undefined ? record : null;
}

// ==========================================================
// 4. 卸载离线包
// ==========================================================

export async function clearEcdictPack(): Promise<void> {
  try {
    const index = await readEcdictIndex();
    if (index !== null) {
      for (const chunk of index.chunks) {
        await PluginKVStore.remove(DICTIONARY_PLUGIN_ID, chunkKeyOf(chunk.id));
      }
    }
    await PluginKVStore.remove(DICTIONARY_PLUGIN_ID, INDEX_KEY);
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 卸载离线包失败：', error);
  } finally {
    resetMemoryCache();
  }
}
