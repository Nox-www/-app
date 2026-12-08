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
const ONLINE_TIMEOUT_MS = 8000;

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
  // ① 有道公开 JSON 接口（柯林斯 / 例句 / 短语 / 词态 / 同根词 / AI 释义）
  try {
    const raw = await fetchJson(YOUDAO_JSON_URL + encodeURIComponent(word), ONLINE_TIMEOUT_MS);
    const parsed = parseYoudaoJson(raw, word, key);
    if (parsed !== null) return parsed;
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 有道接口不可用：', word, error);
  }

  // ② 兜底：dictionaryapi.dev（英英释义 + 英文例句）
  try {
    const raw = await fetchJson(DICTIONARY_API_URL + encodeURIComponent(word), ONLINE_TIMEOUT_MS);
    const parsed = parseDictionaryApiJson(raw, word, key);
    if (parsed !== null) return parsed;
  } catch (error: unknown) {
    console.warn('[ext-dictionary] dictionaryapi 兜底接口不可用：', word, error);
  }

  return null;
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

  // ---------- ① 本地：words 表 + 离线包（本地内置精简高频释义优先级最高） ----------
  let merged = createEmptyEntry(trimmed, key);
  let localConciseMeanings: DictMeaning[] | null = null;

  try {
    const localWord = await getWordBySpelling(trimmed);
    if (localWord !== null) {
      localConciseMeanings = conciseWordMeanings(localWord.meanings, 3, 2);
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
    if (localConciseMeanings && localConciseMeanings.length > 0) {
      target.meanings = localConciseMeanings;
    } else if (target.meanings.length > 0) {
      target.meanings = conciseWordMeanings(target.meanings, 3, 2);
    }
    target.stars = deriveStars(target);
    return target;
  };

  // ---------- ① 缓存 ----------
  const cached = options.forceRefresh === true ? null : await readCachedEntry(key);
  if (cached !== null) {
    merged = mergeEntries(merged, cached);
    if (isRichEntry(cached)) {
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
