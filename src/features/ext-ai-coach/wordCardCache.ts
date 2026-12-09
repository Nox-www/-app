/**
 * 插件 · ext-ai-coach · wordCardCache.ts
 * --------------------------------------------------------
 * 「AI 深度查词卡片 + 继续提问笔记」的缓存与生成服务。
 *
 * 缓存全部落在 plugin_kv（pluginId = ext-ai-coach）：
 *   word_card_v1:<wordId>       -> AiWordCardCacheRecord（5 栏深度解析）
 *   word_followup_v1:<wordId>   -> AiFollowUpCacheRecord（多轮追问笔记）
 *   word_context_hint_v1:<wordId> -> string（Miraa/阅读器写入的原句语境，可选）
 *
 * 命中缓存 0 延迟展示；未命中时同一单词并发只发一次请求（inflight 去重）。
 */

import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import {
  buildWordLookupSkillPrompts,
  type UnifiedAiWordLookupResult,
  type WordFollowUpMessage,
} from '@core/ai-skills/wordLookupSkill';
import { PluginKVStore } from '@core/database/PluginKVStore';

import { AiClientError } from './AiClient';
import { AI_COACH_PLUGIN_ID, getAiClient } from './aiSettings';
import type { AiFollowUpCacheRecord, AiWordCardCacheRecord } from './types';

const CARD_PREFIX = 'word_card_v1:';
const FOLLOWUP_PREFIX = 'word_followup_v1:';
const CONTEXT_PREFIX = 'word_context_hint_v1:';

const MAX_HISTORY_MESSAGES = 60;

function cardKey(wordId: string): string {
  return CARD_PREFIX + wordId;
}

function followUpKey(wordId: string): string {
  return FOLLOWUP_PREFIX + wordId;
}

function contextKey(wordId: string): string {
  return CONTEXT_PREFIX + wordId;
}

// ==========================================================
// 1. 读取 / 写入缓存
// ==========================================================

export async function readCachedWordCard(wordId: string): Promise<AiWordCardCacheRecord | null> {
  if (wordId.trim().length === 0) return null;
  try {
    const record = await PluginKVStore.get<AiWordCardCacheRecord>(AI_COACH_PLUGIN_ID, cardKey(wordId));
    if (record === null || typeof record !== 'object') return null;
    const result = record.result;
    if (result === null || typeof result !== 'object') return null;
    if (typeof result.coreNuance !== 'string' || typeof result.aiMnemonic !== 'string') return null;
    if (!Array.isArray(result.collocations) || !Array.isArray(result.iPlusOneSentences)) return null;
    return record;
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取词卡缓存失败：', error);
    return null;
  }
}

export async function writeCachedWordCard(result: UnifiedAiWordLookupResult): Promise<void> {
  const record: AiWordCardCacheRecord = {
    wordId: result.wordId,
    spelling: result.spelling,
    result,
    cachedAt: Date.now(),
  };
  try {
    await PluginKVStore.set(AI_COACH_PLUGIN_ID, cardKey(result.wordId), record);
  } catch (error: unknown) {
    // 缓存失败不影响本次展示
    console.warn('[ext-ai-coach] 写入词卡缓存失败：', error);
  }
}

function isValidFollowUpMessage(value: unknown): value is WordFollowUpMessage {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    (record.role === 'user' || record.role === 'assistant') &&
    typeof record.content === 'string' &&
    record.content.trim().length > 0 &&
    typeof record.createdAt === 'number'
  );
}

export async function readFollowUpHistory(wordId: string): Promise<WordFollowUpMessage[]> {
  if (wordId.trim().length === 0) return [];
  try {
    const record = await PluginKVStore.get<AiFollowUpCacheRecord>(
      AI_COACH_PLUGIN_ID,
      followUpKey(wordId)
    );
    if (record === null || !Array.isArray(record.messages)) return [];
    return record.messages
      .filter(isValidFollowUpMessage)
      .slice(-MAX_HISTORY_MESSAGES)
      .map((message) => ({ ...message }));
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取追问笔记失败：', error);
    return [];
  }
}

export async function saveFollowUpHistory(
  word: Word,
  messages: readonly WordFollowUpMessage[]
): Promise<void> {
  const record: AiFollowUpCacheRecord = {
    wordId: word.id,
    spelling: word.spelling,
    messages: messages.slice(-MAX_HISTORY_MESSAGES).map((message) => ({ ...message })),
    updatedAt: Date.now(),
  };
  await PluginKVStore.set(AI_COACH_PLUGIN_ID, followUpKey(word.id), record);
}

export async function appendFollowUpMessage(
  word: Word,
  message: WordFollowUpMessage
): Promise<WordFollowUpMessage[]> {
  const history = await readFollowUpHistory(word.id);
  const next = [...history, message].slice(-MAX_HISTORY_MESSAGES);
  await saveFollowUpHistory(word, next);
  return next;
}

export async function clearFollowUpHistory(wordId: string): Promise<void> {
  try {
    await PluginKVStore.remove(AI_COACH_PLUGIN_ID, followUpKey(wordId));
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 清空追问笔记失败：', error);
  }
}

/** 供 Miraa 阅读器 / 词典面板等场景写入「用户遇到该词的原句」，拔高追问质量 */
export async function rememberWordContextHint(
  wordId: string,
  contextSentence: string | null
): Promise<void> {
  try {
    if (contextSentence === null || contextSentence.trim().length === 0) {
      await PluginKVStore.remove(AI_COACH_PLUGIN_ID, contextKey(wordId));
      return;
    }
    await PluginKVStore.set(
      AI_COACH_PLUGIN_ID,
      contextKey(wordId),
      contextSentence.trim().slice(0, 600)
    );
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 写入语境提示失败：', error);
  }
}

export async function readWordContextHint(wordId: string): Promise<string | undefined> {
  if (wordId.trim().length === 0) return undefined;
  try {
    const value = await PluginKVStore.get<unknown>(AI_COACH_PLUGIN_ID, contextKey(wordId));
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    return undefined;
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取语境提示失败：', error);
    return undefined;
  }
}

// ==========================================================
// 2. 模型输出归一化（容错模型偶尔跑偏的字段名）
// ==========================================================

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function cleanupText(value: string): string {
  return value
    .replace(/^[\s"'“”‘’]+/, '')
    .replace(/[\s"'“”‘’]+$/, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return cleanupText(value);
    }
  }
  return '';
}

function pickArray(record: Record<string, unknown>, keys: readonly string[]): unknown[] {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const result: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item.trim().length > 0) result.push(item.trim());
    }
    return result;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return value
      .split(/[,，;；、|/]/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return [];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findReusedWords(sentence: string, candidates: readonly string[]): string[] {
  const result: string[] = [];
  for (const candidate of candidates) {
    const word = candidate.trim();
    if (word.length < 2) continue;
    const pattern = new RegExp('\\b' + escapeRegExp(word) + '\\b', 'i');
    if (pattern.test(sentence)) result.push(word);
    if (result.length >= 3) break;
  }
  return result;
}

function normalizeDetailedMeanings(
  value: unknown,
  fallback: Word['meanings']
): Array<{ pos: string; zh: string }> {
  const result: Array<{ pos: string; zh: string }> = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        const text = cleanupText(item);
        if (!text) continue;
        const m = /^([a-zA-Z]{1,8}\.)\s*(.+)$/.exec(text);
        if (m) result.push({ pos: m[1].trim(), zh: m[2].trim() });
        else result.push({ pos: '', zh: text });
      } else {
        const rec = asRecord(item);
        if (!rec) continue;
        const pos = pickString(rec, ['pos', 'partOfSpeech', '词性']);
        const zh = pickString(rec, ['zh', 'meaning', 'definition', 'cn', '释义', '详细释义']);
        if (!zh) continue;
        result.push({ pos, zh });
      }
      if (result.length >= 6) break;
    }
  }
  if (result.length > 0) return result;
  return fallback.map((m) => ({ pos: m.pos, zh: m.zh })).filter((m) => m.zh.trim().length > 0);
}

function normalizeCollocations(value: unknown): Array<{ en: string; zh: string }> {
  if (!Array.isArray(value)) return [];
  const result: Array<{ en: string; zh: string }> = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const text = cleanupText(item);
      if (text.length === 0) continue;
      const split = /^(.+?)\s*[—–:：-]\s*(.+)$/.exec(text);
      if (split !== null) {
        result.push({ en: split[1].trim(), zh: split[2].trim() });
      } else {
        result.push({ en: text, zh: '' });
      }
    } else {
      const record = asRecord(item);
      if (record === null) continue;
      const en = pickString(record, ['en', 'phrase', 'collocation', 'expression', 'text']);
      const zh = pickString(record, ['zh', 'meaning', 'cn', 'translation', 'explanation']);
      if (en.length === 0) continue;
      result.push({ en, zh });
    }
    if (result.length >= 3) break;
  }
  return result;
}

function normalizeSentences(
  value: unknown,
  learnedWords: readonly string[]
): Array<{ en: string; zh: string; reusedLearnedWords: string[] }> {
  if (!Array.isArray(value)) return [];
  const result: Array<{ en: string; zh: string; reusedLearnedWords: string[] }> = [];
  for (const item of value) {
    let en = '';
    let zh = '';
    let reused: string[] = [];

    if (typeof item === 'string') {
      en = cleanupText(item);
    } else {
      const record = asRecord(item);
      if (record === null) continue;
      en = pickString(record, ['en', 'sentence', 'example', 'text', 'english']);
      zh = pickString(record, ['zh', 'translation', 'cn', 'meaning', 'chinese']);
      reused = toStringList(
        record.reusedLearnedWords ?? record.reusedWords ?? record.reused ?? record.learnedWords
      );
    }

    if (en.length === 0) continue;
    if (reused.length === 0) {
      reused = findReusedWords(en, learnedWords);
    }
    result.push({ en, zh, reusedLearnedWords: reused.slice(0, 4) });
    if (result.length >= 2) break;
  }
  return result;
}

/**
 * 把任意模型输出规整成统一 5 栏结构（字段名容错 + 缺字段兜底）。
 * 完全无法识别时抛 json_parse，由 UI 提示重新生成。
 */
export function normalizeWordLookupResult(
  raw: unknown,
  word: Word,
  profile: UserProficiencyProfile
): UnifiedAiWordLookupResult {
  let record = asRecord(raw);
  for (let depth = 0; record !== null && depth < 3; depth += 1) {
    if (record.coreNuance !== undefined || record.aiMnemonic !== undefined || record.collocations !== undefined) {
      break;
    }
    const nested =
      asRecord(record.data) ?? asRecord(record.result) ?? asRecord(record.word) ?? null;
    if (nested === null) break;
    record = nested;
  }

  if (record === null) {
    throw new AiClientError('json_parse', 'AI 返回的内容结构无法识别，请点 🔄 重新生成。', {
      rawText: typeof raw === 'string' ? raw.slice(0, 1200) : JSON.stringify(raw).slice(0, 1200),
    });
  }

  const detailedMeanings = normalizeDetailedMeanings(
    pickArray(record, ['detailedMeanings', 'meanings', 'definitions', '详细释义', '释义']),
    word.meanings
  );
  const coreNuance = pickString(record, [
    'coreNuance',
    'core',
    'nuance',
    'essence',
    '核心神韵',
  ]);
  const aiMnemonic = pickString(record, ['aiMnemonic', 'mnemonic', 'memory', '助记', '一秒妙记']);
  const collocations = normalizeCollocations(
    pickArray(record, ['collocations', 'collocation', 'phrases', '搭配'])
  );
  const iPlusOneSentences = normalizeSentences(
    pickArray(record, ['iPlusOneSentences', 'sentences', 'examples', 'iPlusOne', '例句']),
    profile.masteredSampleWords
  );
  const confusableCompare = pickString(record, [
    'confusableCompare',
    'confusable',
    'compare',
    'confusion',
    '易混',
    '易混秒辨',
  ]);

  if (
    coreNuance.length === 0 &&
    aiMnemonic.length === 0 &&
    collocations.length === 0 &&
    iPlusOneSentences.length === 0
  ) {
    throw new AiClientError(
      'json_parse',
      'AI 返回的卡片缺少核心字段（神韵/妙记/搭配/例句全空），请点 🔄 重新生成。',
      { rawText: JSON.stringify(raw).slice(0, 1200) }
    );
  }

  return {
    wordId: word.id,
    spelling: word.spelling,
    targetLevel: profile.targetLevel,
    detailedMeanings,
    coreNuance:
      coreNuance.length > 0 ? coreNuance : '（本次未返回核心神韵，可点右上角 🔄 重新生成）',
    aiMnemonic: aiMnemonic.length > 0 ? aiMnemonic : '（本次未返回助记，可点 🔄 重新生成）',
    collocations,
    iPlusOneSentences,
    confusableCompare,
    generatedAt: Date.now(),
  };
}

// ==========================================================
// 3. 生成（并发去重 + 命中缓存直接返回）
// ==========================================================

export interface GenerateWordCardOptions {
  force?: boolean;
  contextSentence?: string;
}

const inflightCards = new Map<string, Promise<UnifiedAiWordLookupResult>>();

export async function generateWordCard(
  word: Word,
  profile: UserProficiencyProfile,
  options: GenerateWordCardOptions = {}
): Promise<UnifiedAiWordLookupResult> {
  if (options.force !== true) {
    const cached = await readCachedWordCard(word.id);
    if (cached !== null) return cached.result;
  }

  const inflightKey = word.id + '|' + profile.targetLevel;
  const running = inflightCards.get(inflightKey);
  if (running !== undefined) return running;

  const task: Promise<UnifiedAiWordLookupResult> = (async () => {
    const client = await getAiClient();
    const { systemPrompt, userPrompt } = buildWordLookupSkillPrompts(
      word,
      profile,
      options.contextSentence
    );
    const raw = await client.chatJson<unknown>(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { maxTokens: 1500, timeoutMs: 60000 }
    );
    const result = normalizeWordLookupResult(raw, word, profile);
    await writeCachedWordCard(result);
    return result;
  })().finally(() => {
    inflightCards.delete(inflightKey);
  });

  inflightCards.set(inflightKey, task);
  return task;
}

// ==========================================================
// 4. 缓存统计 / 清理（设置页用）
// ==========================================================

export async function countCachedWordCards(): Promise<number> {
  try {
    const keys = await PluginKVStore.keys(AI_COACH_PLUGIN_ID);
    return keys.filter((key) => key.startsWith(CARD_PREFIX)).length;
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 统计词卡缓存失败：', error);
    return 0;
  }
}

export async function clearAllWordCardCaches(): Promise<number> {
  let removed = 0;
  try {
    const keys = await PluginKVStore.keys(AI_COACH_PLUGIN_ID);
    for (const key of keys) {
      if (!key.startsWith(CARD_PREFIX)) continue;
      const existed = await PluginKVStore.remove(AI_COACH_PLUGIN_ID, key);
      if (existed) removed += 1;
    }
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 清空词卡缓存失败：', error);
  }
  return removed;
}

export async function clearAllFollowUpHistories(): Promise<number> {
  let removed = 0;
  try {
    const keys = await PluginKVStore.keys(AI_COACH_PLUGIN_ID);
    for (const key of keys) {
      if (!key.startsWith(FOLLOWUP_PREFIX)) continue;
      const existed = await PluginKVStore.remove(AI_COACH_PLUGIN_ID, key);
      if (existed) removed += 1;
    }
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 清空追问笔记失败：', error);
  }
  return removed;
}
