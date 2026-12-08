/**
 * 插件 · ext-ai-coach · spellingLog.ts
 * --------------------------------------------------------
 * 拼写错误流水账（plugin_kv，双机同步）：
 *   - 监听 eventBus 'word:spellingError' 时累加次数并记录最近一次错误输入；
 *   - 供外部 Skill 的 highPriorityQuizWords、AI 口语陪练的高优先级考察词使用；
 *   - 只保留最近 14 天、最多 200 条，避免 KV 无限膨胀。
 */

import { PluginKVStore } from '@core/database/PluginKVStore';
import { getWordById } from '@core/database/repositories';

import { AI_COACH_PLUGIN_ID } from './aiSettings';
import type { SpellingErrorLogEntry } from './types';

const SPELLING_LOG_KEY = 'spelling_error_log_v1';
const MAX_ENTRIES = 200;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export type SpellingErrorLog = Record<string, SpellingErrorLogEntry>;

function isValidEntry(value: unknown): value is SpellingErrorLogEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.wordId === 'string' &&
    typeof record.spelling === 'string' &&
    typeof record.count === 'number' &&
    typeof record.lastAt === 'number'
  );
}

/** 读取全部流水（损坏项丢弃，永不抛错） */
export async function readSpellingErrorLog(): Promise<SpellingErrorLog> {
  try {
    const stored = await PluginKVStore.get<Record<string, unknown>>(
      AI_COACH_PLUGIN_ID,
      SPELLING_LOG_KEY
    );
    if (stored === null || typeof stored !== 'object') return {};
    const result: SpellingErrorLog = {};
    for (const [key, value] of Object.entries(stored)) {
      if (isValidEntry(value)) result[key] = value;
    }
    return result;
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取拼写错误日志失败：', error);
    return {};
  }
}

/**
 * 记录一次拼写错误。
 * 优先用词库里的正确拼写（payload.input 是用户敲错的内容，不能当词条名）。
 */
export async function recordSpellingError(wordId: string, wrongInput: string): Promise<void> {
  const trimmedWordId = wordId.trim();
  if (trimmedWordId.length === 0) return;

  let correctSpelling = wrongInput.trim();
  try {
    const word = await getWordById(trimmedWordId);
    if (word !== null) correctSpelling = word.spelling;
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 拼写错误回查词条失败，暂用输入内容：', error);
  }

  const log = await readSpellingErrorLog();
  const previous = log[trimmedWordId];
  const now = Date.now();

  log[trimmedWordId] = {
    wordId: trimmedWordId,
    spelling:
      correctSpelling.length > 0
        ? correctSpelling
        : previous !== undefined
          ? previous.spelling
          : wrongInput.trim(),
    count: (previous !== undefined ? previous.count : 0) + 1,
    lastAt: now,
    lastInput: wrongInput.trim().length > 0 ? wrongInput.trim() : previous?.lastInput,
  };

  const pruned = Object.values(log)
    .filter((entry) => now - entry.lastAt <= MAX_AGE_MS)
    .sort((left, right) => right.lastAt - left.lastAt)
    .slice(0, MAX_ENTRIES);

  const next: SpellingErrorLog = {};
  for (const entry of pruned) {
    next[entry.wordId] = entry;
  }

  try {
    await PluginKVStore.set(AI_COACH_PLUGIN_ID, SPELLING_LOG_KEY, next);
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 写入拼写错误日志失败：', error);
  }
}

/** 清空流水（设置页「清空学习日志」用；不影响词库与进度） */
export async function clearSpellingErrorLog(): Promise<void> {
  await PluginKVStore.remove(AI_COACH_PLUGIN_ID, SPELLING_LOG_KEY);
}

/** 最近 N 条（按时间倒序） */
export async function listRecentSpellingErrors(limit = 30): Promise<SpellingErrorLogEntry[]> {
  const log = await readSpellingErrorLog();
  return Object.values(log)
    .sort((left, right) => right.lastAt - left.lastAt)
    .slice(0, Math.max(1, limit));
}
