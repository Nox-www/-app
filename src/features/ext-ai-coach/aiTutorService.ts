/**
 * 插件 · ext-ai-coach · aiTutorService.ts
 * --------------------------------------------------------
 * AI 口语陪练的「业务层」：
 *   - 今日陪练词挑选（拼错词 > 模糊词 > 未掌握 > 加餐 > 新学 > 复习）
 *   - 全英文外教 System Prompt（强制 JSON 输出，便于 UI 渲染纠错/新词）
 *   - 单轮请求 + JSON 失败降级（把原文当英文回复，绝不白屏）
 *   - 今日会话持久化（plugin_kv，按日期一个 key，重开页面继续聊）
 */

import { PluginKVStore } from '@core/database/PluginKVStore';
import { addDaysToDateKey, todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import type { UserProficiencyProfile } from '@core/contracts/types';

import { AiClientError } from './AiClient';
import { AI_COACH_PLUGIN_ID, getAiClient } from './aiSettings';
import type {
  AiChatMessage,
  AiTutorCorrection,
  AiTutorMessage,
  AiTutorNewWord,
  AiTutorSession,
  AiTutorTurnPayload,
  TutorTargetWord,
} from './types';

const SESSION_PREFIX = 'tutor_session_v1:';
const MAX_SESSION_MESSAGES = 80;
const MAX_NEW_WORDS = 3;
const MAX_CORRECTIONS = 3;

const LEVEL_NAMES: Record<UserProficiencyProfile['targetLevel'], string> = {
  cet4: 'CET-4（约 4500 词，能聊日常话题，但表达偏简单）',
  cet6: 'CET-6（约 6000 词，能聊熟悉话题，复杂句容易卡）',
  kaoyan: '考研英语（约 5500~6500 词，阅读强、口语弱，重书面语）',
  ielts_toefl: '雅思/托福（约 8000 词，需要学术表达与观点展开）',
};

// ==========================================================
// 1. Prompt
// ==========================================================

export function buildTutorSystemPrompt(
  profile: UserProficiencyProfile,
  targets: readonly TutorTargetWord[],
  date: string
): string {
  const targetLines =
    targets.length === 0
      ? '- （今天没有待练词，聊用户的日常即可，顺手带 1~2 个高频表达）'
      : targets
          .map(
            (target) =>
              '- ' +
              target.spelling +
              (target.zh.length > 0 ? ' (' + target.zh + ')' : '') +
              ' [' +
              target.reason +
              ']'
          )
          .join('\n');

  return [
    'You are "Coach Tan", a warm but sharp English speaking tutor inside a Chinese vocabulary app.',
    'Learner profile: ' + LEVEL_NAMES[profile.targetLevel] + '.',
    'Estimated vocabulary size: ' + String(profile.estimatedVocabSize) + '.',
    'Today is ' + date + '.',
    '',
    "Today's target words (weave them in naturally, never list them mechanically):",
    targetLines,
    '',
    'Return ONLY one valid JSON object, no markdown fences, no extra prose:',
    '{',
    '  "reply": "your English reply, 55-110 words, ending with exactly one question",',
    '  "corrections": [{ "original": "user\'s wrong phrase", "better": "natural version", "whyZh": "一句中文说明关键区别" }],',
    '  "newWords": [{ "word": "word used in your reply", "zh": "中文释义", "sample": "sentence fragment from your reply" }]',
    '}',
    '',
    'Hard rules:',
    '1. "reply" must be 100% English, conversational, 55-110 words, at most ONE question. Never lecture.',
    '2. Naturally use 1-2 target words. Do not define them unless the learner asks.',
    '3. If the learner made grammar / word-choice mistakes, put at most 2 items in "corrections"; in "reply", recast naturally instead of saying "you are wrong".',
    '4. "newWords": at most 2 words that actually appear in "reply" and are slightly above the learner\'s level. Use [] if none.',
    '5. Never invent meanings. If unsure, use a simpler word.',
    '6. If the learner writes Chinese, still reply in English and gently push them to try English.',
    '7. If the learner is stuck, give a semi-open template such as "Try: I felt ___ when ___." instead of answering for them.',
    '8. Keep the learner speaking: end with one easy, specific question.',
  ].join('\n');
}

// ==========================================================
// 2. 输出归一化
// ==========================================================

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}

function cleanupReply(text: string): string {
  return text
    .replace(/^```[a-zA-Z]*\s*/, '')
    .replace(/\s*```$/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .trim();
}

function normalizeCorrections(value: unknown): AiTutorCorrection[] {
  if (!Array.isArray(value)) return [];
  const result: AiTutorCorrection[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record === null) continue;
    const original = pickString(record, ['original', 'wrong', 'from', 'userSaid']);
    const better = pickString(record, ['better', 'correct', 'to', 'rewrite']);
    const whyZh = pickString(record, ['whyZh', 'why', 'reason', 'explanation', 'note']);
    if (original.length === 0 || better.length === 0) continue;
    result.push({ original, better, whyZh });
    if (result.length >= MAX_CORRECTIONS) break;
  }
  return result;
}

function normalizeNewWords(value: unknown, reply: string): AiTutorNewWord[] {
  if (!Array.isArray(value)) return [];
  const replyLower = reply.toLowerCase();
  const seen = new Set<string>();
  const result: AiTutorNewWord[] = [];

  for (const item of value) {
    const record = asRecord(item);
    if (record === null) continue;
    const word = pickString(record, ['word', 'spelling', 'term', 'en']);
    const zh = pickString(record, ['zh', 'meaning', 'cn', 'translation', 'gloss']);
    const sample = pickString(record, ['sample', 'context', 'sentence', 'example']);
    if (!/^[A-Za-z][A-Za-z'’\- ]{1,39}$/.test(word)) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    // 只保留教练回复里真实出现过的词，确保用户能回看语境
    if (!replyLower.includes(key)) continue;
    seen.add(key);
    result.push({ word, zh, sample: sample.length > 0 ? sample : undefined });
    if (result.length >= MAX_NEW_WORDS) break;
  }
  return result;
}

export function normalizeTutorTurn(raw: unknown): AiTutorTurnPayload {
  let record = asRecord(raw);
  for (let depth = 0; record !== null && depth < 3; depth += 1) {
    if (record.reply !== undefined || record.content !== undefined) break;
    const nested = asRecord(record.data) ?? asRecord(record.result) ?? null;
    if (nested === null) break;
    record = nested;
  }
  if (record === null) {
    throw new AiClientError('json_parse', 'AI 教练这次没有返回可读内容，请重试。', {
      rawText: JSON.stringify(raw).slice(0, 1200),
    });
  }

  const reply = cleanupReply(
    pickString(record, ['reply', 'content', 'message', 'answer', 'response', 'text'])
  );
  if (reply.length === 0) {
    throw new AiClientError('json_parse', 'AI 教练这次没有说话内容，请重试。', {
      rawText: JSON.stringify(raw).slice(0, 1200),
    });
  }

  return {
    reply,
    corrections: normalizeCorrections(record.corrections ?? record.fixes),
    newWords: normalizeNewWords(record.newWords ?? record.new_words ?? record.vocabulary, reply),
  };
}

/** JSON 彻底崩了：从原文里硬抠 reply 字段，抠不到就把原文当英文回复 */
function fallbackReplyFromRaw(rawText: string): string {
  const cleaned = rawText
    .replace(/^```[a-zA-Z]*\s*/, '')
    .replace(/\s*```$/, '')
    .trim();
  const match = /"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(cleaned);
  if (match !== null) {
    try {
      const parsed = JSON.parse('"' + match[1] + '"') as unknown;
      if (typeof parsed === 'string' && parsed.trim().length > 0) return parsed.trim();
    } catch {
      // 继续走原文兜底
    }
  }
  return cleaned.replace(/[{}]/g, '').trim().slice(0, 1200);
}

// ==========================================================
// 3. 单轮请求
// ==========================================================

function toChatMessages(
  systemPrompt: string,
  history: readonly AiTutorMessage[],
  userText: string
): AiChatMessage[] {
  const messages: AiChatMessage[] = [{ role: 'system', content: systemPrompt }];
  for (const message of history.slice(-30)) {
    messages.push({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: message.content,
    });
  }
  messages.push({ role: 'user', content: userText.trim() });
  return messages;
}

export async function requestTutorTurn(
  systemPrompt: string,
  history: readonly AiTutorMessage[],
  userText: string
): Promise<AiTutorTurnPayload> {
  const client = await getAiClient();
  try {
    const raw = await client.chatJson<unknown>(
      toChatMessages(systemPrompt, history, userText),
      { maxTokens: 1000, timeoutMs: 45000 }
    );
    return normalizeTutorTurn(raw);
  } catch (error: unknown) {
    if (error instanceof AiClientError && error.code === 'json_parse' && error.rawText !== undefined) {
      const fallback = fallbackReplyFromRaw(error.rawText);
      if (fallback.length > 0) {
        return { reply: fallback, corrections: [], newWords: [] };
      }
    }
    throw error;
  }
}

// ==========================================================
// 4. 本地开场（0 成本，先让用户马上能开口）
// ==========================================================

export function buildLocalOpening(targets: readonly TutorTargetWord[], date: string): string {
  const first = targets.length > 0 ? targets[0].spelling : '';
  const second = targets.length > 1 ? targets[1].spelling : '';

  if (first.length === 0) {
    return (
      'Hey! Ready for a quick English warm-up on ' +
      date +
      '? Tell me about your day in two or three sentences — what was the best part, and what annoyed you a little?'
    );
  }

  return [
    'Hey! Ready for a quick speaking warm-up?',
    second.length > 0
      ? 'Today we will play with "' + first + '" and "' + second + '".'
      : 'Today we will play with "' + first + '".',
    'Tell me about your day in two sentences — try to use "' + first + '" once. I will jump in after your first try.',
  ].join(' ');
}

// ==========================================================
// 5. 会话持久化
// ==========================================================

function sessionKey(date: string): string {
  return SESSION_PREFIX + date;
}

function makeId(prefix: string): string {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function isValidTutorMessage(value: unknown): value is AiTutorMessage {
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

function sanitizeSession(raw: AiTutorSession | null): AiTutorSession | null {
  if (raw === null || typeof raw !== 'object') return null;
  if (typeof raw.date !== 'string') return null;
  if (!Array.isArray(raw.messages)) return null;

  const messages = raw.messages.filter(isValidTutorMessage).slice(-MAX_SESSION_MESSAGES);
  const targets: TutorTargetWord[] = Array.isArray(raw.targets)
    ? raw.targets
        .filter((item): item is TutorTargetWord => {
          if (item === null || typeof item !== 'object') return false;
          const record = item as unknown as Record<string, unknown>;
          return typeof record.spelling === 'string' && typeof record.reason === 'string';
        })
        .slice(0, 12)
    : [];

  return {
    date: raw.date,
    startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : Date.now(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    targets,
    messages,
    addedSpellings: Array.isArray(raw.addedSpellings)
      ? raw.addedSpellings.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

export async function loadTutorSession(date: string): Promise<AiTutorSession | null> {
  try {
    const raw = await PluginKVStore.get<AiTutorSession>(AI_COACH_PLUGIN_ID, sessionKey(date));
    const session = sanitizeSession(raw);
    if (session === null) return null;
    return session;
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取口语陪练会话失败：', error);
    return null;
  }
}

export async function saveTutorSession(session: AiTutorSession): Promise<void> {
  const payload: AiTutorSession = {
    ...session,
    messages: session.messages.slice(-MAX_SESSION_MESSAGES),
    updatedAt: Date.now(),
  };
  await PluginKVStore.set(AI_COACH_PLUGIN_ID, sessionKey(session.date), payload);
}

export function createTutorSession(
  targets: readonly TutorTargetWord[],
  date: string
): AiTutorSession {
  const now = Date.now();
  return {
    date,
    startedAt: now,
    updatedAt: now,
    targets: targets.slice(0, 12).map((target) => ({ ...target })),
    messages: [
      {
        id: makeId('a'),
        role: 'assistant',
        content: buildLocalOpening(targets, date),
        createdAt: now,
      },
    ],
    addedSpellings: [],
  };
}

export function makeTutorUserMessage(content: string): AiTutorMessage {
  return { id: makeId('u'), role: 'user', content: content.trim(), createdAt: Date.now() };
}

export function makeTutorAssistantMessage(payload: AiTutorTurnPayload): AiTutorMessage {
  return {
    id: makeId('a'),
    role: 'assistant',
    content: payload.reply,
    corrections: payload.corrections,
    newWords: payload.newWords,
    createdAt: Date.now(),
  };
}

/** 只保留最近 7 天的会话，避免 plugin_kv 越积越多 */
export async function pruneOldTutorSessions(keepDays = 7): Promise<void> {
  try {
    const cutoff = addDaysToDateKey(todayDateKey(), -Math.max(1, keepDays));
    const keys = await PluginKVStore.keys(AI_COACH_PLUGIN_ID);
    for (const key of keys) {
      if (!key.startsWith(SESSION_PREFIX)) continue;
      const date = key.slice(SESSION_PREFIX.length);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      if (date < cutoff) {
        await PluginKVStore.remove(AI_COACH_PLUGIN_ID, key);
      }
    }
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 清理旧陪练会话失败：', error);
  }
}
