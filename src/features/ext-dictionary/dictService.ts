/**
 * 插件 · ext-dictionary · 文件 ⑧ —— src/features/ext-dictionary/dictService.ts
 * --------------------------------------------------------
 * 三级数据源编排（离线优先 + 在线结构化抓取 + 永久缓存）：
 *   ① 本地 words 表 + ECDICT 离线包 + plugin_kv 词典详情缓存  -> 断网秒查
 *   ② 缓存不够详尽时，静默请求公开词典 JSON 接口（有道 jsonapi，兜底 dictionaryapi.dev），
 *      解析成干净结构后永久写入缓存（二次打开 0.01 秒瞬开）
 *   ③ 极端生僻词：面板右上角保留一个极低调的「外部欧路打开」图标（UI 层处理）
 *
 * 任何网络异常都不会让面板崩掉：拿不到在线数据就退回本地结果。
 */

import { Platform } from 'react-native';

import type { Word } from '@core/contracts/types';
import { getWordBySpelling, normalizeSpellingKey, wordIdForSpelling } from '@core/database/repositories';
import { conciseWordMeanings } from '@core/utils/conciseMeaning';

import { readCachedEntry, writeCachedEntry } from './dictCache';
import { parseDictionaryApiJson } from './dictionaryApiParser';
import { lookupEcdictRecord, type EcdictRecord } from './ecdictPack';
import { deriveStars, isRichEntry, mergeEntries } from './entryOps';
import { splitPosLine } from './jsonWalk';
import {
  createEmptyEntry,
  type DictDefinition,
  type DictEntry,
  type DictLookupResult,
  type DictMeaning,
} from './types';
import { parseYoudaoJson } from './youdaoParser';

const YOUDAO_JSON_URL = 'https://dict.youdao.com/jsonapi?q=';
const DICTIONARY_API_URL = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const ONLINE_TIMEOUT_MS = 6000;

// ==========================================================
// 1. 本地来源 -> DictEntry
// ==========================================================

function parseMeaningLines(text: string): DictMeaning[] {
  const result: DictMeaning[] = [];
  for (const line of text.split(/\r?\n|；|;/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    result.push(splitPosLine(trimmed));
  }
  return result;
}

function parseDefinitionLines(text: string): DictDefinition[] {
  const result: DictDefinition[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const split = splitPosLine(trimmed);
    result.push({
      pos: split.pos,
      text: split.zh,
      note: null,
      source: 'ecdict',
      example: null,
    });
  }
  return result;
}

/** 本地 words 表词条 */
export function entryFromLocalWord(word: Word, key: string): DictEntry {
  const entry = createEmptyEntry(word.spelling, key);
  entry.phoneticUs = word.phoneticUs ?? null;
  entry.phoneticUk = word.phoneticUk ?? null;
  entry.meanings = word.meanings.map((meaning) => ({ pos: meaning.pos, zh: meaning.zh }));
  entry.syllables = word.syllables !== undefined ? word.syllables.slice() : [];
  entry.rootAffix = word.rootAffix ?? null;
  entry.examTags = (word.tags ?? []).map((tag) => tag.toUpperCase());
  entry.sources = ['local'];
  entry.fetchedAt = word.updatedAt;
  return entry;
}

/** ECDICT 离线包词条 */
export function entryFromEcdict(record: EcdictRecord): DictEntry {
  const entry = createEmptyEntry(record.word, record.key);
  entry.phoneticUs = record.phonetic;
  entry.phoneticUk = null;
  if (record.translation !== null) {
    entry.meanings = parseMeaningLines(record.translation);
  }
  if (record.definition !== null) {
    entry.englishDefs = parseDefinitionLines(record.definition);
  }
  entry.examTags = record.tags.map((tag) => tag.toUpperCase());
  if (record.collins !== null && record.collins > 0) {
    entry.stars = Math.max(0, Math.min(5, Math.round(record.collins)));
  }
  entry.sources = ['ecdict'];
  entry.fetchedAt = 0;
  return entry;
}

// ==========================================================
// 2. 在线抓取（带超时，绝不抛给 UI）
// ==========================================================

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error('HTTP ' + String(response.status));
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOnlineEntry(word: string, key: string): Promise<DictEntry | null> {
  // ① 原生端优先查有道公开 JSON 接口（Web 端浏览器会因 CORS 拦截有道 JSON，直接跳过省去超时等待）
  if (Platform.OS !== 'web') {
    try {
      const raw = await fetchJson(YOUDAO_JSON_URL + encodeURIComponent(word), ONLINE_TIMEOUT_MS);
      const parsed = parseYoudaoJson(raw, word, key);
      if (parsed !== null) return parsed;
    } catch (error: unknown) {
      console.warn('[ext-dictionary] 有道接口不可用：', word, error);
    }
  }

  // ② dictionaryapi.dev（全端无 CORS，响应快，含英英释义 + 英文例句）
  try {
    const raw = await fetchJson(DICTIONARY_API_URL + encodeURIComponent(word), ONLINE_TIMEOUT_MS);
    const parsed = parseDictionaryApiJson(raw, word, key);
    if (parsed !== null) return parsed;
  } catch (error: unknown) {
    console.warn('[ext-dictionary] dictionaryapi 兜底接口不可用：', word, error);
  }

  return null;
}

/** 极速纯本地查词（仅读 SQLite words + 离线 ECDICT + 本地缓存，<5ms 瞬开零等待） */
export async function lookupDictionaryEntryFastLocal(word: string): Promise<DictEntry> {
  const trimmed = word.trim();
  const key = normalizeSpellingKey(trimmed);
  let merged = createEmptyEntry(trimmed, key);
  if (key.length === 0) return merged;

  const [localWord, packRecord, cached] = await Promise.all([
    getWordBySpelling(trimmed).catch(() => null),
    lookupEcdictRecord(key).catch(() => null),
    readCachedEntry(key).catch(() => null),
  ]);

  if (localWord !== null) merged = mergeEntries(merged, entryFromLocalWord(localWord, key));
  if (packRecord !== null) merged = mergeEntries(merged, entryFromEcdict(packRecord));
  if (cached !== null) merged = mergeEntries(merged, cached);

  const dedup: DictMeaning[] = [];
  const seen = new Set<string>();
  for (const m of merged.meanings) {
    const pos = m.pos.trim();
    const zh = m.zh.trim();
    if (!zh) continue;
    const sig = `${pos.toLowerCase()}|${zh}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    dedup.push({ pos, zh });
    if (dedup.length >= 8) break;
  }
  merged.meanings = dedup.length > 0 ? dedup : conciseWordMeanings(merged.meanings, 4, 3);
  merged.stars = deriveStars(merged);
  return merged;
}

// ==========================================================
// 3. 查词主流程
// ==========================================================

export interface DictLookupOptions {
  /** 忽略缓存强制重新联网抓取 */
  forceRefresh?: boolean;
}

export async function lookupDictionaryEntry(
  word: string,
  options: DictLookupOptions = {}
): Promise<DictLookupResult> {
  const trimmed = word.trim();
  const key = normalizeSpellingKey(trimmed);
  if (key.length === 0) {
    throw new Error('请输入要查询的单词');
  }

  // ---------- ① 本地：words 表 + 离线包（保留完整词典多词性释义，不再强行截断为单行） ----------
  let merged = createEmptyEntry(trimmed, key);

  try {
    const localWord = await getWordBySpelling(trimmed);
    if (localWord !== null) {
      merged = mergeEntries(merged, entryFromLocalWord(localWord, key));
    }
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 本地词表读取失败：', trimmed, error);
  }

  try {
    const packRecord = await lookupEcdictRecord(key);
    if (packRecord !== null) {
      merged = mergeEntries(merged, entryFromEcdict(packRecord));
    }
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 离线包查询失败：', trimmed, error);
  }

  const finalizeMeanings = (target: DictEntry): DictEntry => {
    // 合并去重完整词典释义（优先保留有道 / ECDICT 完整多词性释义，最多保留 8 条词性）
    const dedup: DictMeaning[] = [];
    const seen = new Set<string>();
    for (const m of target.meanings) {
      const pos = m.pos.trim();
      const zh = m.zh.trim();
      if (!zh) continue;
      const sig = `${pos.toLowerCase()}|${zh}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      dedup.push({ pos, zh });
      if (dedup.length >= 8) break;
    }
    target.meanings = dedup.length > 0 ? dedup : conciseWordMeanings(target.meanings, 4, 3);
    target.stars = deriveStars(target);
    return target;
  };

  // ---------- ① 缓存 ----------
  const cached = options.forceRefresh === true ? null : await readCachedEntry(key);
  if (cached !== null) {
    merged = mergeEntries(merged, cached);
    // 若旧缓存仅保留了单行简版释义或缺少例句，允许联网补全一次
    const hasFullMeanings =
      merged.meanings.length >= 2 ||
      (merged.meanings.length === 1 && merged.meanings[0].zh.length >= 16);
    const hasExamples = merged.examples.length > 0;
    if (isRichEntry(cached) && hasFullMeanings && hasExamples) {
      return {
        entry: finalizeMeanings(merged),
        fromCache: true,
        onlineAttempted: false,
        onlineFailed: false,
      };
    }
  }

  // ---------- ② 在线补全 ----------
  const onlineEntry = await fetchOnlineEntry(trimmed, key);
  if (onlineEntry !== null) {
    merged = mergeEntries(merged, onlineEntry);
    finalizeMeanings(merged);
    await writeCachedEntry(merged);
    return {
      entry: merged,
      fromCache: false,
      onlineAttempted: true,
      onlineFailed: false,
    };
  }

  return {
    entry: finalizeMeanings(merged),
    fromCache: cached !== null,
    onlineAttempted: true,
    onlineFailed: true,
  };
}

// ==========================================================
// 4. 词条 -> Word（供 wordDetail.bottomSection 插槽的 AI 插件使用）
// ==========================================================

export function entryToWordObject(entry: DictEntry): Word {
  const word: Word = {
    id: wordIdForSpelling(entry.word),
    spelling: entry.word,
    meanings:
      entry.meanings.length > 0
        ? entry.meanings.map((meaning) => ({ pos: meaning.pos, zh: meaning.zh }))
        : [{ pos: '', zh: '（暂无释义）' }],
    updatedAt: Date.now(),
  };
  if (entry.phoneticUs !== null) word.phoneticUs = entry.phoneticUs;
  if (entry.phoneticUk !== null) word.phoneticUk = entry.phoneticUk;
  if (entry.syllables.length > 0) word.syllables = entry.syllables.slice();
  if (entry.rootAffix !== null) word.rootAffix = entry.rootAffix;
  if (entry.examTags.length > 0) word.tags = entry.examTags.map((tag) => tag.toLowerCase());
  return word;
}
