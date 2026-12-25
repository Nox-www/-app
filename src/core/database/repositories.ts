/**
 * 工单 #02 · 文件 ③  ——  src/core/database/repositories.ts
 * --------------------------------------------------------
 * 词书 / 单词 / List / 艾宾浩斯进度 / 额外加词池 的全量数据访问层。
 *
 * 三条硬约束（与本文件每个写函数一一对应）：
 *   1. 词书批量导入 = 单事务：要么整本落地，要么一字不留。
 *   2. addExtraWordForDate 突破每日固定新词数限制：词不在本地 words 表就自动建词条。
 *   3. 所有写操作自动 updatedAt = Date.now()，并在同一事务里追加 sync_oplog
 *      （双安卓 WebDAV 按 LWW 无损合并）。
 */

import type { SQLiteDatabase } from 'expo-sqlite';

import type {
  BookCategory,
  ExtraScheduledWord,
  ExtraWordSource,
  MasteryColorTag,
  PracticeMode,
  StudyList,
  Word,
  WordBook,
  WordMeaning,
  WordStudyProgress,
} from '../contracts/types';

import {
  CORE_PLUGIN_ID,
  appendSyncOp,
  getDeviceId,
  initDatabase,
  nowMs,
  parseJsonArray,
  toJsonString,
  withExclusiveTransaction,
  type ExtraScheduledWordRow,
  type StudyListRow,
  type WordBookRow,
  type WordProgressRow,
  type WordRow,
} from './schema';

// ==========================================================
// 0. 常量与小工具
// ==========================================================

const DEFAULT_WORDS_PER_LIST = 50;
const MAX_WORDS_PER_LIST = 500;
const MIN_TAIL_LIST_SIZE = 3;
const SQL_IN_CHUNK = 400;

/** 词性标记，如 "adj." / "vt." / "n." */
const POS_PATTERN = /^([a-zA-Z]{1,8}\.)\s*/;

/** 释义切分：分号必定切；逗号仅在后接词性标记时切（保留 "n. 短暂的,微弱的" 整体） */
const MEANING_SPLIT = /[;；]|[,，](?=\s*[a-zA-Z]{1,8}\.)/g;

/** 去掉行首编号：1. / 1) / 1、 / 1: / 1- */
const LEADING_NUMBER = /^\s*\d{1,4}\s*[.)、,:：\-]\s*/;

/** 行内音标：word /fəˈnetɪk/ 释义 */
const INLINE_PHONETIC = /^([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,3})\s*(\/[^/]+\/|\[[^\]]+\])\s*(.*)$/;

const CJK_RANGE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

const HEADER_TOKENS = new Set<string>([
  'word',
  'words',
  'spelling',
  'term',
  'english',
  'vocabulary',
  '单词',
  '词汇',
  '词条',
  '生词',
  '英文',
]);

const EXTRA_WORD_SOURCES: readonly ExtraWordSource[] = [
  'manual',
  'miraa_subtitle',
  'ai_tutor',
  'clipboard_batch',
];

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function placeholders(count: number): string {
  const marks: string[] = [];
  for (let i = 0; i < count; i += 1) {
    marks.push('?');
  }
  return marks.join(', ');
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function emptyToUndefined(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function shortHash(input: string): string {
  let hash = 5381;
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function slugifyAscii(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** 拼写归一化：去零宽字符、折叠空白、转小写（唯一索引与查词的统一口径） */
export function normalizeSpellingKey(spelling: string): string {
  return spelling
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * 单词ID：确定性生成（同一拼写在两台安卓上得到同一 ID，天然利于 LWW 合并）。
 * 形如 w_ephemeral_1k3f9z
 */
export function wordIdForSpelling(spelling: string): string {
  const key = normalizeSpellingKey(spelling);
  const slug = slugifyAscii(key);
  const base = slug.length > 0 ? slug : 'word';
  return 'w_' + base + '_' + shortHash(key);
}

/** 词书ID：未显式指定时按 标题+分类 确定性生成 */
export function makeBookId(title: string, category: BookCategory): string {
  const slug = slugifyAscii(title);
  const base = slug.length > 0 ? slug : category;
  return 'book_' + base + '_' + shortHash(category + '|' + title);
}

/** 额外加词池ID：按 wordId + 日期 确定性生成，重复加词不会产生第二条 */
export function makeExtraWordId(wordId: string, targetDate: string): string {
  return 'ex_' + shortHash(wordId + '|' + targetDate);
}

// ==========================================================
// 1. 日期工具（全项目统一 "YYYY-MM-DD" 本地日期口径）
// ==========================================================

export function isDateKey(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function formatDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  return String(year) + '-' + month + '-' + day;
}

export function todayKey(): string {
  return formatDateKey(new Date());
}

export function tomorrowKey(): string {
  const now = new Date();
  now.setDate(now.getDate() + 1);
  return formatDateKey(now);
}

export function addDaysToDateKey(dateKey: string, days: number): string {
  const parts = dateKey.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const base = new Date(year, month - 1, day);
  base.setDate(base.getDate() + days);
  return formatDateKey(base);
}

// ==========================================================
// 2. 行 -> 契约对象 映射
// ==========================================================

function toMeanings(raw: string | null): WordMeaning[] {
  const parsed = parseJsonArray<unknown>(raw);
  const result: WordMeaning[] = [];
  for (const item of parsed) {
    if (typeof item === 'string') {
      const split = splitMeaningText(item);
      for (const meaning of split) {
        result.push(meaning);
      }
      continue;
    }
    if (item !== null && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      const pos = typeof record.pos === 'string' ? record.pos : '';
      const zh = typeof record.zh === 'string' ? record.zh : '';
      if (zh.trim().length > 0) {
        result.push({ pos, zh });
      }
    }
  }
  return result;
}

function toNumberArray(raw: string | null): number[] {
  const parsed = parseJsonArray<unknown>(raw);
  const result: number[] = [];
  for (const item of parsed) {
    if (typeof item === 'number' && Number.isFinite(item)) {
      result.push(item);
    }
  }
  return result;
}

function toStringArray(raw: string | null): string[] {
  const parsed = parseJsonArray<unknown>(raw);
  const result: string[] = [];
  for (const item of parsed) {
    if (typeof item === 'string' && item.length > 0) {
      result.push(item);
    }
  }
  return result;
}

export function wordRowToWord(row: WordRow): Word {
  return {
    id: row.id,
    spelling: row.spelling,
    phoneticUs: emptyToUndefined(row.phonetic_us),
    phoneticUk: emptyToUndefined(row.phonetic_uk),
    meanings: toMeanings(row.meanings),
    syllables: row.syllables === null ? undefined : toStringArray(row.syllables),
    rootAffix: emptyToUndefined(row.root_affix),
    tags: row.tags === null ? undefined : toStringArray(row.tags),
    updatedAt: row.updated_at,
  };
}

export function wordBookRowToWordBook(row: WordBookRow): WordBook {
  return {
    id: row.id,
    title: row.title,
    category: row.category as BookCategory,
    totalWords: row.total_words,
    wordsPerList: row.words_per_list,
    isShuffle: row.is_shuffle === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function studyListRowToStudyList(row: StudyListRow): StudyList {
  return {
    id: row.id,
    bookId: row.book_id,
    listIndex: row.list_index,
    title: row.title,
    wordIds: toStringArray(row.word_ids),
    firstStudiedDate: emptyToUndefined(row.first_studied_date),
    completedReviewStages: toNumberArray(row.completed_review_stages),
    updatedAt: row.updated_at,
  };
}

export function wordProgressRowToProgress(row: WordProgressRow): WordStudyProgress {
  return {
    wordId: row.word_id,
    colorTag: row.color_tag as MasteryColorTag,
    inVocabNotebook: row.in_vocab_notebook === 1,
    ebbinghausStage: row.ebbinghaus_stage,
    nextReviewDate: emptyToUndefined(row.next_review_date) ?? null,
    totalReviewCount: row.total_review_count,
    wrongCount: row.wrong_count,
    spellingWrongCount: row.spelling_wrong_count,
    unfamiliarCount: typeof row.unfamiliar_count === 'number' ? row.unfamiliar_count : 0,
    unfamiliarUpdatedAt:
      typeof row.unfamiliar_updated_at === 'number' ? row.unfamiliar_updated_at : 0,
    lastStudiedAt: row.last_studied_at,
    lastPracticeMode: emptyToUndefined(row.last_practice_mode) as PracticeMode | undefined,
    deviceId: row.device_id,
    updatedAt: row.updated_at,
  };
}

export function extraScheduledWordRowToExtra(row: ExtraScheduledWordRow): ExtraScheduledWord {
  const source = EXTRA_WORD_SOURCES.includes(row.source as ExtraWordSource)
    ? (row.source as ExtraWordSource)
    : 'manual';
  return {
    id: row.id,
    wordId: row.word_id,
    targetDate: row.target_date,
    source,
    contextSentence: emptyToUndefined(row.context_sentence),
    contextTranslation: emptyToUndefined(row.context_translation),
    isConsumed: row.is_consumed === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ==========================================================
// 3. 写行 SQL（全部参数化，绝不字符串拼接用户输入）
// ==========================================================

const WORD_UPSERT_SQL = [
  'INSERT INTO words (id, spelling, spelling_key, phonetic_us, phonetic_uk, meanings, syllables, root_affix, tags, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT DO UPDATE SET',
  '  spelling = excluded.spelling,',
  '  spelling_key = excluded.spelling_key,',
  '  phonetic_us = excluded.phonetic_us,',
  '  phonetic_uk = excluded.phonetic_uk,',
  '  meanings = excluded.meanings,',
  '  syllables = excluded.syllables,',
  '  root_affix = excluded.root_affix,',
  '  tags = excluded.tags,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const BOOK_UPSERT_SQL = [
  'INSERT INTO word_books (id, title, category, total_words, words_per_list, is_shuffle, created_at, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(id) DO UPDATE SET',
  '  title = excluded.title,',
  '  category = excluded.category,',
  '  total_words = excluded.total_words,',
  '  words_per_list = excluded.words_per_list,',
  '  is_shuffle = excluded.is_shuffle,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const STUDY_LIST_UPSERT_SQL = [
  'INSERT INTO study_lists (id, book_id, list_index, title, word_ids, first_studied_date, completed_review_stages, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(id) DO UPDATE SET',
  '  book_id = excluded.book_id,',
  '  list_index = excluded.list_index,',
  '  title = excluded.title,',
  '  word_ids = excluded.word_ids,',
  '  first_studied_date = excluded.first_studied_date,',
  '  completed_review_stages = excluded.completed_review_stages,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const PROGRESS_UPSERT_SQL = [
  'INSERT INTO word_progress (word_id, color_tag, in_vocab_notebook, ebbinghaus_stage, next_review_date,',
  '  total_review_count, wrong_count, spelling_wrong_count, unfamiliar_count, unfamiliar_updated_at, last_studied_at, last_practice_mode, device_id, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(word_id) DO UPDATE SET',
  '  color_tag = excluded.color_tag,',
  '  in_vocab_notebook = excluded.in_vocab_notebook,',
  '  ebbinghaus_stage = excluded.ebbinghaus_stage,',
  '  next_review_date = excluded.next_review_date,',
  '  total_review_count = excluded.total_review_count,',
  '  wrong_count = excluded.wrong_count,',
  '  spelling_wrong_count = excluded.spelling_wrong_count,',
  '  unfamiliar_count = excluded.unfamiliar_count,',
  '  unfamiliar_updated_at = excluded.unfamiliar_updated_at,',
  '  last_studied_at = excluded.last_studied_at,',
  '  last_practice_mode = excluded.last_practice_mode,',
  '  device_id = excluded.device_id,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const EXTRA_WORD_UPSERT_SQL = [
  'INSERT INTO extra_scheduled_words (id, word_id, target_date, source, context_sentence, context_translation, is_consumed, created_at, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(word_id, target_date) DO UPDATE SET',
  '  source = excluded.source,',
  '  context_sentence = COALESCE(excluded.context_sentence, extra_scheduled_words.context_sentence),',
  '  context_translation = COALESCE(excluded.context_translation, extra_scheduled_words.context_translation),',
  '  is_consumed = excluded.is_consumed,',
  '  updated_at = excluded.updated_at;',
].join('\n');

async function writeWordRow(db: SQLiteDatabase, word: Word): Promise<void> {
  await db.runAsync(WORD_UPSERT_SQL, [
    word.id,
    word.spelling,
    normalizeSpellingKey(word.spelling),
    word.phoneticUs !== undefined ? word.phoneticUs : null,
    word.phoneticUk !== undefined ? word.phoneticUk : null,
    toJsonString(word.meanings),
    word.syllables !== undefined ? toJsonString(word.syllables) : null,
    word.rootAffix !== undefined ? word.rootAffix : null,
    word.tags !== undefined ? toJsonString(word.tags) : null,
    word.updatedAt,
  ]);
}

async function writeBookRow(db: SQLiteDatabase, book: WordBook): Promise<void> {
  await db.runAsync(BOOK_UPSERT_SQL, [
    book.id,
    book.title,
    book.category,
    book.totalWords,
    book.wordsPerList,
    book.isShuffle ? 1 : 0,
    book.createdAt,
    book.updatedAt,
  ]);
}

async function writeStudyListRow(db: SQLiteDatabase, list: StudyList): Promise<void> {
  await db.runAsync(STUDY_LIST_UPSERT_SQL, [
    list.id,
    list.bookId,
    list.listIndex,
    list.title,
    toJsonString(list.wordIds),
    list.firstStudiedDate !== undefined ? list.firstStudiedDate : null,
    toJsonString(list.completedReviewStages),
    list.updatedAt,
  ]);
}

async function writeProgressRow(db: SQLiteDatabase, progress: WordStudyProgress): Promise<void> {
  await db.runAsync(PROGRESS_UPSERT_SQL, [
    progress.wordId,
    progress.colorTag,
    progress.inVocabNotebook ? 1 : 0,
    progress.ebbinghausStage,
    progress.nextReviewDate !== null ? progress.nextReviewDate : null,
    progress.totalReviewCount,
    progress.wrongCount,
    progress.spellingWrongCount,
    typeof progress.unfamiliarCount === 'number' ? Math.max(0, Math.floor(progress.unfamiliarCount)) : 0,
    typeof progress.unfamiliarUpdatedAt === 'number' && Number.isFinite(progress.unfamiliarUpdatedAt)
      ? Math.max(0, Math.floor(progress.unfamiliarUpdatedAt))
      : 0,
    progress.lastStudiedAt,
    progress.lastPracticeMode !== undefined ? progress.lastPracticeMode : null,
    progress.deviceId,
    progress.updatedAt,
  ]);
}

/** 写词 + 记同步日志（唯一入口，杜绝漏写 oplog） */
async function persistWord(
  db: SQLiteDatabase,
  word: Word,
  deviceId: string
): Promise<void> {
  await writeWordRow(db, word);
  await appendSyncOp(db, {
    tableName: 'words',
    recordId: word.id,
    payload: word,
    isDeleted: false,
    deviceId,
    updatedAt: word.updatedAt,
  });
}

// ==========================================================
// 4. 文本 / JSON 解析器（自定义 TXT / CSV 与内置 JSON）
// ==========================================================

export interface ParsedWordEntry {
  spelling: string;
  phoneticUs?: string;
  phoneticUk?: string;
  meanings: WordMeaning[];
  syllables?: string[];
  rootAffix?: string;
  tags?: string[];
}

export interface ParsedWordBook {
  id?: string;
  title: string;
  category: BookCategory;
  wordsPerList: number;
  isShuffle: boolean;
  words: ParsedWordEntry[];
}

export interface ImportOptions {
  id?: string;
  title?: string;
  category?: BookCategory;
  wordsPerList?: number;
  isShuffle?: boolean;
  tags?: string[];
}

export interface WordImportResult {
  book: WordBook;
  lists: StudyList[];
  insertedWordCount: number;
  updatedWordCount: number;
  unchangedWordCount: number;
  listCount: number;
}

/** "adj. 短暂的; vt. 使..." -> [{pos:'adj.',zh:'短暂的'}, ...] */
export function splitMeaningText(raw: string): WordMeaning[] {
  const text = raw.replace(/\u3000/g, ' ').trim();
  if (text.length === 0) return [];
  const segments = text.split(MEANING_SPLIT);
  const result: WordMeaning[] = [];
  for (const segment of segments) {
    const piece = segment.trim();
    if (piece.length === 0) continue;
    const match = POS_PATTERN.exec(piece);
    if (match !== null) {
      const pos = match[1];
      const zh = piece.slice(match[0].length).trim();
      result.push({ pos, zh: zh.length > 0 ? zh : piece });
    } else {
      result.push({ pos: '', zh: piece });
    }
  }
  return result;
}

function stripLeadingNumber(value: string): string {
  return value.replace(LEADING_NUMBER, '').trim();
}

function unwrapPhonetic(cell: string): string {
  return cell.replace(/^[/[]+|[/\]]+$/g, '').trim();
}

function isPhoneticCell(cell: string): boolean {
  return /^[/[][^/\]]+[/\]]$/.test(cell.trim());
}

function isValidSpelling(spelling: string): boolean {
  if (spelling.length === 0 || spelling.length > 45) return false;
  if (!/^[A-Za-z][A-Za-z0-9'’\- ]*$/.test(spelling)) return false;
  const words = spelling.trim().split(/\s+/);
  return words.length >= 1 && words.length <= 4;
}

function mergeTags(...groups: Array<readonly string[] | undefined>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (!group) continue;
    for (const tag of group) {
      const trimmed = tag.trim();
      if (trimmed.length === 0) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(trimmed);
    }
  }
  return result;
}

function normalizeTags(tags: readonly string[]): string[] {
  return mergeTags(tags);
}

function normalizeCategory(value: string | undefined): BookCategory {
  const raw = (value === undefined ? '' : value).toLowerCase();
  if (raw.indexOf('cet4') >= 0 || raw.indexOf('cet-4') >= 0 || raw.indexOf('四级') >= 0) return 'cet4';
  if (raw.indexOf('cet6') >= 0 || raw.indexOf('cet-6') >= 0 || raw.indexOf('六级') >= 0) return 'cet6';
  if (raw.indexOf('kaoyan') >= 0 || raw.indexOf('考研') >= 0 || raw.indexOf('postgrad') >= 0) return 'kaoyan';
  return 'custom';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function readNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function readBoolean(record: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      const raw = value.trim().toLowerCase();
      if (raw === 'true' || raw === '1' || raw === 'yes' || raw === 'shuffle' || raw === '乱序') return true;
      if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'order' || raw === '正序') return false;
    }
  }
  return undefined;
}

function readStringArray(
  record: Record<string, unknown>,
  keys: readonly string[]
): string[] | undefined {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (const item of value) {
        if (typeof item === 'string' && item.trim().length > 0) items.push(item.trim());
      }
      if (items.length > 0) return items;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      const parts = value
        .split(/[,，;；|]/)
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (parts.length > 0) return parts;
    }
  }
  return undefined;
}

function readMeanings(record: Record<string, unknown>): WordMeaning[] {
  const value =
    record.meanings !== undefined
      ? record.meanings
      : record.meaning !== undefined
        ? record.meaning
        : record.definitions !== undefined
          ? record.definitions
          : record.zh !== undefined
            ? record.zh
            : record.translation;

  if (typeof value === 'string') {
    return splitMeaningText(value);
  }

  if (Array.isArray(value)) {
    const result: WordMeaning[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        const split = splitMeaningText(item);
        for (const meaning of split) result.push(meaning);
        continue;
      }
      const itemRecord = asRecord(item);
      if (!itemRecord) continue;
      const pos = readString(itemRecord, ['pos', 'partOfSpeech', 'type', 'part_of_speech']);
      const zh = readString(itemRecord, ['zh', 'cn', 'meaning', 'text', 'translation', 'def']);
      if (zh !== undefined) {
        result.push({ pos: pos !== undefined ? pos : '', zh });
      }
    }
    return result;
  }

  const nested = asRecord(value);
  if (nested) {
    const pos = readString(nested, ['pos', 'partOfSpeech', 'type']);
    const zh = readString(nested, ['zh', 'cn', 'meaning', 'text', 'translation']);
    if (zh !== undefined) {
      return [{ pos: pos !== undefined ? pos : '', zh }];
    }
  }
  return [];
}

function withTags(entry: ParsedWordEntry, extraTags: readonly string[]): ParsedWordEntry {
  const tags = mergeTags(entry.tags, extraTags);
  return {
    spelling: entry.spelling,
    phoneticUs: entry.phoneticUs,
    phoneticUk: entry.phoneticUk,
    meanings: entry.meanings,
    syllables: entry.syllables,
    rootAffix: entry.rootAffix,
    tags: tags.length > 0 ? tags : undefined,
  };
}

/** 把一个 JSON 里的单词对象/字符串，规整成 ParsedWordEntry */
function coerceWordEntry(value: unknown, extraTags: readonly string[]): ParsedWordEntry | null {
  if (typeof value === 'string') {
    const entry = entryFromText(value, extraTags);
    return entry;
  }
  const record = asRecord(value);
  if (!record) return null;

  const spelling = readString(record, ['spelling', 'word', 'en', 'term', 'title', 'text']);
  if (spelling === undefined) return null;
  if (!isValidSpelling(spelling)) return null;

  const meanings = readMeanings(record);
  const entry: ParsedWordEntry = {
    spelling,
    phoneticUs: readString(record, ['phoneticUs', 'phonetic_us', 'usPhonetic', 'phoneticUS', 'us']),
    phoneticUk: readString(record, ['phoneticUk', 'phonetic_uk', 'ukPhonetic', 'phoneticUK', 'uk']),
    meanings,
    syllables: readStringArray(record, ['syllables', 'syllableSplit', 'syllable_split']),
    rootAffix: readString(record, ['rootAffix', 'root_affix', 'root', 'affix']),
    tags: readStringArray(record, ['tags', 'labels']),
  };
  return withTags(entry, extraTags);
}

/** 解析内置词书 JSON（支持 {words:[]} / {book:{},words:[]} / 纯数组 三种形态） */
export function parseWordBookJson(rawJson: string, options: ImportOptions = {}): ParsedWordBook {
  let root: unknown;
  try {
    root = JSON.parse(stripBom(rawJson));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error('[parseWordBookJson] JSON 解析失败：' + message);
  }

  const rootRecord = asRecord(root);
  const nestedBook = rootRecord ? asRecord(rootRecord.book) : null;

  let rawWords: unknown[] = [];
  if (Array.isArray(root)) {
    rawWords = root;
  } else if (rootRecord) {
    const candidates: unknown[] = [
      rootRecord.words,
      rootRecord.wordList,
      rootRecord.items,
      rootRecord.data,
    ];
    if (nestedBook) {
      candidates.push(nestedBook.words, nestedBook.wordList, nestedBook.items, nestedBook.data);
    }
    for (const candidate of candidates) {
      if (Array.isArray(candidate)) {
        rawWords = candidate;
        break;
      }
    }
  }

  if (rawWords.length === 0) {
    throw new Error('[parseWordBookJson] 未找到单词数组：请提供 words / wordList / items 字段。');
  }

  const metaSource = nestedBook !== null ? nestedBook : rootRecord;
  const titleOption = options.title;
  const categoryOption = options.category;
  const metaTitle = metaSource !== null ? readString(metaSource, ['title', 'name', 'bookTitle']) : undefined;
  const metaCategory =
    metaSource !== null ? readString(metaSource, ['category', 'bookCategory', 'book_category']) : undefined;
  const metaWordsPerList =
    metaSource !== null
      ? readNumber(metaSource, ['wordsPerList', 'words_per_list', 'wordsPerListSize'])
      : undefined;
  const metaShuffle =
    metaSource !== null ? readBoolean(metaSource, ['isShuffle', 'is_shuffle', 'shuffle']) : undefined;
  const metaId = metaSource !== null ? readString(metaSource, ['id', 'bookId', 'book_id']) : undefined;

  const category = categoryOption !== undefined ? categoryOption : normalizeCategory(metaCategory);
  const title =
    titleOption !== undefined && titleOption.trim().length > 0
      ? titleOption.trim()
      : metaTitle !== undefined
        ? metaTitle
        : '未命名词库';
  const wordsPerList = clampInt(
    options.wordsPerList !== undefined ? options.wordsPerList : metaWordsPerList,
    1,
    MAX_WORDS_PER_LIST,
    DEFAULT_WORDS_PER_LIST
  );
  const isShuffle =
    options.isShuffle !== undefined ? options.isShuffle : metaShuffle !== undefined ? metaShuffle : false;

  const tags = normalizeTags([...(options.tags !== undefined ? options.tags : []), category]);
  const words: ParsedWordEntry[] = [];
  const seen = new Set<string>();

  for (const raw of rawWords) {
    const entry = coerceWordEntry(raw, tags);
    if (entry === null) continue;
    const key = normalizeSpellingKey(entry.spelling);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    words.push(entry);
  }

  if (words.length === 0) {
    throw new Error('[parseWordBookJson] 解析完成但没有任何有效单词，请检查 JSON 字段拼写。');
  }

  const parsed: ParsedWordBook = {
    title,
    category,
    wordsPerList,
    isShuffle,
    words,
  };
  if (options.id !== undefined) {
    parsed.id = options.id;
  } else if (metaId !== undefined) {
    parsed.id = metaId;
  }
  return parsed;
}

/** CSV 单行切分（支持双引号包裹与 "" 转义） */
function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line.charAt(i);
    if (inQuotes) {
      if (char === '"') {
        if (line.charAt(i + 1) === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === ',') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function detectDelimiter(lines: readonly string[]): ',' | '\t' | '|' | null {
  const sample = lines.slice(0, 10);
  const countOf = (char: string): number => {
    let total = 0;
    for (const line of sample) {
      const parts = line.split(char);
      total += parts.length - 1;
    }
    return total;
  };
  const tabs = countOf('\t');
  const commas = countOf(',');
  const pipes = countOf('|');
  if (tabs > 0 && tabs >= commas && tabs >= pipes) return '\t';
  if (commas > 0 && commas >= pipes) return ',';
  if (pipes > 0) return '|';
  return null;
}

/** "ephemeral adj. 短暂的" -> head="ephemeral", tail="adj. 短暂的" */
function splitHeadAndTail(field: string): { head: string; tail: string; inlinePhonetic?: string } {
  const cleaned = stripLeadingNumber(field);
  if (cleaned.length === 0) return { head: '', tail: '' };

  const inline = INLINE_PHONETIC.exec(cleaned);
  if (inline !== null) {
    return {
      head: inline[1].trim(),
      tail: inline[3].trim(),
      inlinePhonetic: unwrapPhonetic(inline[2]),
    };
  }

  const tokens = cleaned.split(/\s+/).filter((token) => token.length > 0);
  const headParts: string[] = [];
  let index = 0;

  while (index < tokens.length && headParts.length < 4) {
    const token = tokens[index];
    if (POS_PATTERN.test(token)) break;
    if (CJK_RANGE.test(token)) break;
    if (!/[A-Za-z]/.test(token)) break;
    if (token.indexOf('/') >= 0) {
      const segment = token.split('/')[0];
      if (/^[A-Za-z'’\-]+$/.test(segment)) headParts.push(segment);
      index += 1;
      break;
    }
    headParts.push(token);
    index += 1;
  }

  return { head: headParts.join(' '), tail: tokens.slice(index).join(' ') };
}

function isHeaderRow(cells: readonly string[]): boolean {
  if (cells.length === 0) return false;
  const first = cells[0].trim().toLowerCase();
  return HEADER_TOKENS.has(first);
}

function entryFromCells(cells: readonly string[], extraTags: readonly string[]): ParsedWordEntry | null {
  if (cells.length === 0) return null;
  const first = cells[0];
  if (first === undefined || first.trim().length === 0) return null;

  let phoneticUs: string | undefined;
  let phoneticUk: string | undefined;
  const rest: string[] = [];

  for (let i = 1; i < cells.length; i += 1) {
    const cell = cells[i].trim();
    if (cell.length === 0) continue;
    if (isPhoneticCell(cell)) {
      if (phoneticUs === undefined) {
        phoneticUs = unwrapPhonetic(cell);
      } else if (phoneticUk === undefined) {
        phoneticUk = unwrapPhonetic(cell);
      }
      continue;
    }
    rest.push(cell);
  }

  const split = splitHeadAndTail(first);
  if (!isValidSpelling(split.head)) return null;
  if (phoneticUs === undefined && split.inlinePhonetic !== undefined) {
    phoneticUs = split.inlinePhonetic;
  }

  const meaningText = [split.tail, ...rest].filter((part) => part.length > 0).join(' ; ');
  const entry: ParsedWordEntry = {
    spelling: split.head,
    phoneticUs,
    phoneticUk,
    meanings: splitMeaningText(meaningText),
  };
  return withTags(entry, extraTags);
}

function entryFromText(line: string, extraTags: readonly string[]): ParsedWordEntry | null {
  const cells = splitCsvLine(line);
  if (cells.length > 1) return entryFromCells(cells, extraTags);
  return entryFromCells([line.trim()], extraTags);
}

/**
 * 解析自定义 TXT / CSV 文本。
 * 支持：
 *   ephemeral adj. 短暂的
 *   ephemeral,adj. 短暂的,短暂的
 *   1. ephemeral /əˈfemərəl/ adj. 短暂的
 *   单词表头（word / spelling / 单词）自动跳过；# 与 // 开头视为注释。
 */
export function parseWordListText(rawText: string, options: ImportOptions = {}): ParsedWordBook {
  const normalized = stripBom(rawText).replace(/\r\n?/g, '\n');
  const dataLines = normalized
    .split('\n')
    .filter((line) => line.trim().length > 0 && !/^\s*(#|\/\/)/.test(line));

  if (dataLines.length === 0) {
    throw new Error('[parseWordListText] 文本为空：没有可解析的单词行。');
  }

  const delimiter = detectDelimiter(dataLines);
  const category = options.category !== undefined ? options.category : normalizeCategory(options.title);
  const tags = normalizeTags([...(options.tags !== undefined ? options.tags : []), category]);
  const words: ParsedWordEntry[] = [];
  const seen = new Set<string>();
  let headerChecked = false;

  for (const line of dataLines) {
    let cells: string[];
    if (delimiter === ',') {
      cells = splitCsvLine(line);
    } else if (delimiter === '\t') {
      cells = line.split('\t').map((cell) => cell.trim());
    } else if (delimiter === '|') {
      cells = line.split('|').map((cell) => cell.trim());
    } else {
      cells = [line.trim()];
    }

    if (!headerChecked) {
      headerChecked = true;
      if (isHeaderRow(cells)) continue;
    }

    const entry = entryFromCells(cells, tags);
    if (entry === null) continue;
    const key = normalizeSpellingKey(entry.spelling);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    words.push(entry);
  }

  if (words.length === 0) {
    throw new Error('[parseWordListText] 解析完成但没有任何有效单词，请检查文件格式。');
  }

  const title =
    options.title !== undefined && options.title.trim().length > 0 ? options.title.trim() : '我的自定义词本';
  const parsed: ParsedWordBook = {
    title,
    category,
    wordsPerList: clampInt(options.wordsPerList, 1, MAX_WORDS_PER_LIST, DEFAULT_WORDS_PER_LIST),
    isShuffle: options.isShuffle !== undefined ? options.isShuffle : false,
    words,
  };
  if (options.id !== undefined) {
    parsed.id = options.id;
  }
  return parsed;
}

// ==========================================================
// 5. List 切分（正序 / 乱序 + 尾部小 List 合并）
// ==========================================================

function shuffleCopy<T>(items: readonly T[]): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const swap = copy[i];
    copy[i] = copy[j];
    copy[j] = swap;
  }
  return copy;
}

/**
 * 把一个词书的 wordIds 按 wordsPerList 切分成 StudyList 数组。
 * - 正序：严格按导入顺序；乱序：Fisher-Yates 洗牌后切分。
 * - 尾组过小时并入上一组，避免出现 "List 17 (2 词)" 这种鸡肋分组。
 */
export function buildStudyLists(
  book: WordBook,
  wordIds: readonly string[],
  wordsPerList: number,
  isShuffle: boolean,
  updatedAt: number
): StudyList[] {
  const perList = clampInt(wordsPerList, 1, MAX_WORDS_PER_LIST, DEFAULT_WORDS_PER_LIST);
  const ordered = isShuffle ? shuffleCopy(wordIds) : wordIds.slice();

  const chunks: string[][] = [];
  for (let i = 0; i < ordered.length; i += perList) {
    chunks.push(ordered.slice(i, i + perList));
  }

  if (chunks.length > 1) {
    const last = chunks[chunks.length - 1];
    const minTail = Math.min(MIN_TAIL_LIST_SIZE, perList);
    if (last.length < minTail) {
      chunks.pop();
      const previous = chunks[chunks.length - 1];
      chunks[chunks.length - 1] = previous.concat(last);
    }
  }

  return chunks.map((ids, index) => {
    const listIndex = index + 1;
    return {
      id: book.id + '_list_' + pad2(listIndex),
      bookId: book.id,
      listIndex,
      title: 'List ' + pad2(listIndex),
      wordIds: ids,
      completedReviewStages: [],
      updatedAt,
    };
  });
}

// ==========================================================
// 6. 词书批量事务导入
// ==========================================================

async function loadWordRowsByKeys(
  db: SQLiteDatabase,
  keys: readonly string[]
): Promise<Map<string, WordRow>> {
  const map = new Map<string, WordRow>();
  for (const chunk of chunkArray(keys, SQL_IN_CHUNK)) {
    if (chunk.length === 0) continue;
    const sql =
      'SELECT * FROM words WHERE spelling_key IN (' + placeholders(chunk.length) + ');';
    const rows = await db.getAllAsync<WordRow>(sql, chunk);
    for (const row of rows) {
      map.set(row.spelling_key, row);
    }
  }
  return map;
}

function mergeWordEntry(
  entry: ParsedWordEntry,
  existing: Word | null,
  id: string,
  updatedAt: number
): Word {
  const spelling = entry.spelling.trim().replace(/\s+/g, ' ');
  const meanings = entry.meanings.length > 0 ? entry.meanings : existing !== null ? existing.meanings : [];
  const tags = mergeTags(existing !== null ? existing.tags : undefined, entry.tags);
  const merged: Word = {
    id,
    spelling,
    meanings,
    updatedAt,
  };
  const phoneticUs = entry.phoneticUs !== undefined ? entry.phoneticUs : existing !== null ? existing.phoneticUs : undefined;
  const phoneticUk = entry.phoneticUk !== undefined ? entry.phoneticUk : existing !== null ? existing.phoneticUk : undefined;
  const syllables = entry.syllables !== undefined ? entry.syllables : existing !== null ? existing.syllables : undefined;
  const rootAffix = entry.rootAffix !== undefined ? entry.rootAffix : existing !== null ? existing.rootAffix : undefined;
  if (phoneticUs !== undefined) merged.phoneticUs = phoneticUs;
  if (phoneticUk !== undefined) merged.phoneticUk = phoneticUk;
  if (syllables !== undefined) merged.syllables = syllables;
  if (rootAffix !== undefined) merged.rootAffix = rootAffix;
  if (tags.length > 0) merged.tags = tags;
  return merged;
}

function wordFingerprint(word: Word): string {
  return toJsonString({
    spelling: word.spelling,
    phoneticUs: word.phoneticUs !== undefined ? word.phoneticUs : null,
    phoneticUk: word.phoneticUk !== undefined ? word.phoneticUk : null,
    meanings: word.meanings,
    syllables: word.syllables !== undefined ? word.syllables : null,
    rootAffix: word.rootAffix !== undefined ? word.rootAffix : null,
    tags: word.tags !== undefined ? word.tags : null,
  });
}

/**
 * 核心导入：整本词书在单个事务里落地。
 * 已存在的单词按 spelling_key 复用原 ID 并合并字段（不覆盖已有释义），
 * 已存在的 List 保留 firstStudiedDate / completedReviewStages，只更新词表本身。
 */
export async function importParsedWordBook(parsed: ParsedWordBook): Promise<WordImportResult> {
  if (!Array.isArray(parsed.words) || parsed.words.length === 0) {
    throw new Error('[importParsedWordBook] 词库为空：没有解析到任何有效单词。');
  }

  const deviceId = await getDeviceId();
  const stamp = nowMs();
  const wordsPerList = clampInt(parsed.wordsPerList, 1, MAX_WORDS_PER_LIST, DEFAULT_WORDS_PER_LIST);
  const title = parsed.title.trim().length > 0 ? parsed.title.trim() : '未命名词库';
  const bookId =
    parsed.id !== undefined && parsed.id.trim().length > 0
      ? parsed.id.trim()
      : makeBookId(title, parsed.category);

  return withExclusiveTransaction<WordImportResult>(async (txn) => {
    const existingBookRow = await txn.getFirstAsync<WordBookRow>(
      'SELECT * FROM word_books WHERE id = ?;',
      [bookId]
    );
    const createdAt = existingBookRow !== null ? existingBookRow.created_at : stamp;

    const keys: string[] = [];
    const keySeen = new Set<string>();
    for (const entry of parsed.words) {
      const key = normalizeSpellingKey(entry.spelling);
      if (key.length === 0 || keySeen.has(key)) continue;
      keySeen.add(key);
      keys.push(key);
    }
    const existingByKey = await loadWordRowsByKeys(txn, keys);

    const importedWords: Word[] = [];
    const importedKeys = new Set<string>();
    let insertedWordCount = 0;
    let updatedWordCount = 0;
    let unchangedWordCount = 0;

    for (const entry of parsed.words) {
      const key = normalizeSpellingKey(entry.spelling);
      if (key.length === 0 || importedKeys.has(key)) continue;
      importedKeys.add(key);

      const existingRow = existingByKey.get(key);
      const existingWord = existingRow !== undefined ? wordRowToWord(existingRow) : null;
      const wordId = existingWord !== null ? existingWord.id : wordIdForSpelling(entry.spelling);
      const merged = mergeWordEntry(entry, existingWord, wordId, stamp);
      importedWords.push(merged);

      if (existingWord === null) {
        await persistWord(txn, merged, deviceId);
        insertedWordCount += 1;
        continue;
      }
      if (wordFingerprint(existingWord) === wordFingerprint(merged)) {
        unchangedWordCount += 1;
        continue;
      }
      await persistWord(txn, merged, deviceId);
      updatedWordCount += 1;
    }

    const book: WordBook = {
      id: bookId,
      title,
      category: parsed.category,
      totalWords: importedWords.length,
      wordsPerList,
      isShuffle: parsed.isShuffle,
      createdAt,
      updatedAt: stamp,
    };
    await writeBookRow(txn, book);
    await appendSyncOp(txn, {
      tableName: 'word_books',
      recordId: book.id,
      payload: book,
      isDeleted: false,
      deviceId,
      updatedAt: stamp,
    });

    const desiredLists = buildStudyLists(
      book,
      importedWords.map((word) => word.id),
      wordsPerList,
      parsed.isShuffle,
      stamp
    );
    const desiredIds = new Set(desiredLists.map((list) => list.id));

    const existingListRows = await txn.getAllAsync<StudyListRow>(
      'SELECT * FROM study_lists WHERE book_id = ? ORDER BY list_index ASC;',
      [bookId]
    );
    const existingById = new Map<string, StudyListRow>();
    for (const row of existingListRows) {
      existingById.set(row.id, row);
    }

    for (const row of existingListRows) {
      if (desiredIds.has(row.id)) continue;
      await txn.runAsync('DELETE FROM study_lists WHERE id = ?;', [row.id]);
      await appendSyncOp(txn, {
        tableName: 'study_lists',
        recordId: row.id,
        payload: { id: row.id, bookId, deleted: true },
        isDeleted: true,
        deviceId,
        updatedAt: stamp,
      });
    }

    const finalLists: StudyList[] = [];
    for (const list of desiredLists) {
      const previous = existingById.get(list.id);
      const preserved: StudyList = {
        id: list.id,
        bookId: list.bookId,
        listIndex: list.listIndex,
        title: list.title,
        wordIds: list.wordIds,
        completedReviewStages:
          previous !== undefined ? toNumberArray(previous.completed_review_stages) : list.completedReviewStages,
        updatedAt: stamp,
      };
      if (previous !== undefined && previous.first_studied_date !== null) {
        preserved.firstStudiedDate = previous.first_studied_date;
      }
      finalLists.push(preserved);

      if (previous !== undefined) {
        const unchanged =
          previous.word_ids === toJsonString(preserved.wordIds) &&
          previous.title === preserved.title &&
          previous.list_index === preserved.listIndex &&
          (previous.first_studied_date === null ? undefined : previous.first_studied_date) ===
            preserved.firstStudiedDate &&
          previous.completed_review_stages === toJsonString(preserved.completedReviewStages);
        if (unchanged) continue;
      }

      await writeStudyListRow(txn, preserved);
      await appendSyncOp(txn, {
        tableName: 'study_lists',
        recordId: preserved.id,
        payload: preserved,
        isDeleted: false,
        deviceId,
        updatedAt: stamp,
      });
    }

    return {
      book,
      lists: finalLists,
      insertedWordCount,
      updatedWordCount,
      unchangedWordCount,
      listCount: finalLists.length,
    };
  });
}

/** 内置词书 JSON 导入 */
export async function importWordBookFromJson(
  rawJson: string,
  options: ImportOptions = {}
): Promise<WordImportResult> {
  return importParsedWordBook(parseWordBookJson(rawJson, options));
}

/** 自定义 TXT / CSV 文本导入 */
export async function importWordBookFromText(
  rawText: string,
  options: ImportOptions = {}
): Promise<WordImportResult> {
  return importParsedWordBook(parseWordListText(rawText, options));
}

/** 按文件名后缀自动选择解析器（.json -> JSON，其余按 TXT/CSV） */
export async function importWordBookFromFile(
  fileText: string,
  fileName: string,
  options: ImportOptions = {}
): Promise<WordImportResult> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.json')) {
    return importWordBookFromJson(fileText, options);
  }
  return importWordBookFromText(fileText, options);
}

// ==========================================================
// 7. 「明日 / 指定日额外待背单词池」—— 突破每日新词上限
// ==========================================================

export interface ExtraWordInput {
  spelling: string;
  meanings?: WordMeaning[];
  phoneticUs?: string;
  phoneticUk?: string;
  syllables?: string[];
  rootAffix?: string;
  tags?: string[];
}

/**
 * 把任意一个单词塞进「某天额外待背池」。
 * - 传字符串：本地没有该词 → 自动建 words 词条（id 确定性生成）。
 * - 传完整 Word：已存在则合并字段并落库。
 * - 同一天重复加同一个词：走 ON CONFLICT 合并上下文，不会出现两条。
 * - 该池完全不受 wordsPerList / 每日新词数限制。
 */
export async function addExtraWordForDate(
  spellingOrWord: string | Word,
  targetDate: string,
  source: ExtraWordSource,
  contextSentence?: string,
  contextTranslation?: string
): Promise<ExtraScheduledWord> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();
  const dateKey = isDateKey(targetDate) ? targetDate : todayKey();

  const rawSpelling = typeof spellingOrWord === 'string' ? spellingOrWord : spellingOrWord.spelling;
  const spelling = rawSpelling.replace(/\s+/g, ' ').trim();
  if (spelling.length === 0) {
    throw new Error('[addExtraWordForDate] 单词拼写为空，无法加入额外待背池。');
  }

  const key = normalizeSpellingKey(spelling);
  const inputWord = typeof spellingOrWord === 'string' ? null : spellingOrWord;

  return withExclusiveTransaction<ExtraScheduledWord>(async (txn) => {
    const existingRow = await txn.getFirstAsync<WordRow>(
      'SELECT * FROM words WHERE spelling_key = ?;',
      [key]
    );
    const existingWord = existingRow !== null ? wordRowToWord(existingRow) : null;

    let wordId: string;
    if (existingWord !== null) {
      wordId = existingWord.id;
      if (inputWord !== null) {
        const entry: ParsedWordEntry = {
          spelling,
          phoneticUs: inputWord.phoneticUs,
          phoneticUk: inputWord.phoneticUk,
          meanings: inputWord.meanings,
          syllables: inputWord.syllables,
          rootAffix: inputWord.rootAffix,
          tags: inputWord.tags,
        };
        const merged = mergeWordEntry(entry, existingWord, wordId, stamp);
        if (wordFingerprint(existingWord) !== wordFingerprint(merged)) {
          await persistWord(txn, merged, deviceId);
        }
      }
    } else {
      wordId = inputWord !== null ? inputWord.id : wordIdForSpelling(spelling);
      const created: Word = {
        id: wordId,
        spelling,
        meanings: inputWord !== null ? inputWord.meanings : [],
        updatedAt: stamp,
      };
      if (inputWord !== null) {
        if (inputWord.phoneticUs !== undefined) created.phoneticUs = inputWord.phoneticUs;
        if (inputWord.phoneticUk !== undefined) created.phoneticUk = inputWord.phoneticUk;
        if (inputWord.syllables !== undefined) created.syllables = inputWord.syllables;
        if (inputWord.rootAffix !== undefined) created.rootAffix = inputWord.rootAffix;
        if (inputWord.tags !== undefined) created.tags = inputWord.tags;
      }
      await persistWord(txn, created, deviceId);
    }

    const extraId = makeExtraWordId(wordId, dateKey);
    await txn.runAsync(EXTRA_WORD_UPSERT_SQL, [
      extraId,
      wordId,
      dateKey,
      source,
      contextSentence !== undefined && contextSentence.trim().length > 0 ? contextSentence.trim() : null,
      contextTranslation !== undefined && contextTranslation.trim().length > 0
        ? contextTranslation.trim()
        : null,
      0,
      stamp,
      stamp,
    ]);

    const storedRow = await txn.getFirstAsync<ExtraScheduledWordRow>(
      'SELECT * FROM extra_scheduled_words WHERE word_id = ? AND target_date = ?;',
      [wordId, dateKey]
    );
    if (storedRow === null) {
      throw new Error('[addExtraWordForDate] 写入额外待背池失败，未能读回记录。');
    }

    const stored = extraScheduledWordRowToExtra(storedRow);
    await appendSyncOp(txn, {
      tableName: 'extra_words',
      recordId: stored.id,
      payload: stored,
      isDeleted: false,
      deviceId,
      updatedAt: stored.updatedAt,
    });
    return stored;
  });
}

/** 批量加词（剪贴板批量粘贴 / Miraa 一次点查多个生词） */
export async function addExtraWordsForDate(
  spellings: readonly string[],
  targetDate: string,
  source: ExtraWordSource,
  contextSentence?: string,
  contextTranslation?: string
): Promise<ExtraScheduledWord[]> {
  const result: ExtraScheduledWord[] = [];
  for (const spelling of spellings) {
    const trimmed = spelling.trim();
    if (trimmed.length === 0) continue;
    const added = await addExtraWordForDate(trimmed, targetDate, source, contextSentence, contextTranslation);
    result.push(added);
  }
  return result;
}

/** 读取某天的额外待背池（按加入时间正序） */
export async function listExtraWordsByDate(targetDate: string): Promise<ExtraScheduledWord[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<ExtraScheduledWordRow>(
    'SELECT * FROM extra_scheduled_words WHERE target_date = ? ORDER BY created_at ASC;',
    [targetDate]
  );
  return rows.map(extraScheduledWordRowToExtra);
}

/** 读取某天额外待背池并附带词条本体（首页横幅、今日任务聚合直接可用） */
export async function listExtraWordsWithWordByDate(
  targetDate: string
): Promise<Array<{ extra: ExtraScheduledWord; word: Word | null }>> {
  const extras = await listExtraWordsByDate(targetDate);
  if (extras.length === 0) return [];
  const wordIds = extras.map((extra) => extra.wordId);
  const words = await getWordsByIds(wordIds);
  const byId = new Map<string, Word>();
  for (const word of words) {
    byId.set(word.id, word);
  }
  return extras.map((extra) => {
    const word = byId.get(extra.wordId);
    return { extra, word: word !== undefined ? word : null };
  });
}

/** 统计某天额外待背词数（未并入当日学习的那部分） */
export async function countExtraWordsByDate(
  targetDate: string,
  onlyPending = true
): Promise<number> {
  const db = await initDatabase();
  const sql = onlyPending
    ? 'SELECT COUNT(*) AS total FROM extra_scheduled_words WHERE target_date = ? AND is_consumed = 0;'
    : 'SELECT COUNT(*) AS total FROM extra_scheduled_words WHERE target_date = ?;';
  const row = await db.getFirstAsync<{ total: number }>(sql, [targetDate]);
  return row !== null && typeof row.total === 'number' ? row.total : 0;
}

/** 把某天的额外待背词标记为「已并入当日学习并完成初记」 */
export async function consumeExtraWordsForDate(
  targetDate: string,
  wordIds?: readonly string[]
): Promise<number> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();

  return withExclusiveTransaction<number>(async (txn) => {
    const base =
      'SELECT * FROM extra_scheduled_words WHERE target_date = ? AND is_consumed = 0';
    const rows =
      wordIds !== undefined && wordIds.length > 0
        ? await txn.getAllAsync<ExtraScheduledWordRow>(
            base + ' AND word_id IN (' + placeholders(wordIds.length) + ');',
            [targetDate, ...wordIds]
          )
        : await txn.getAllAsync<ExtraScheduledWordRow>(base + ';', [targetDate]);

    for (const row of rows) {
      await txn.runAsync(
        'UPDATE extra_scheduled_words SET is_consumed = 1, updated_at = ? WHERE id = ?;',
        [stamp, row.id]
      );
      const consumed: ExtraScheduledWord = {
        id: row.id,
        wordId: row.word_id,
        targetDate: row.target_date,
        source: EXTRA_WORD_SOURCES.includes(row.source as ExtraWordSource)
          ? (row.source as ExtraWordSource)
          : 'manual',
        contextSentence: emptyToUndefined(row.context_sentence),
        contextTranslation: emptyToUndefined(row.context_translation),
        isConsumed: true,
        createdAt: row.created_at,
        updatedAt: stamp,
      };
      await appendSyncOp(txn, {
        tableName: 'extra_words',
        recordId: consumed.id,
        payload: consumed,
        isDeleted: false,
        deviceId,
        updatedAt: stamp,
      });
    }
    return rows.length;
  });
}

/** 从额外待背池移除一个词（逻辑删除 + 同步日志） */
export async function removeExtraWord(id: string): Promise<boolean> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();

  return withExclusiveTransaction<boolean>(async (txn) => {
    const row = await txn.getFirstAsync<ExtraScheduledWordRow>(
      'SELECT * FROM extra_scheduled_words WHERE id = ?;',
      [id]
    );
    if (row === null) return false;
    await txn.runAsync('DELETE FROM extra_scheduled_words WHERE id = ?;', [id]);
    await appendSyncOp(txn, {
      tableName: 'extra_words',
      recordId: id,
      payload: extraScheduledWordRowToExtra(row),
      isDeleted: true,
      deviceId,
      updatedAt: stamp,
    });
    return true;
  });
}

// ==========================================================
// 8. 词书 / 单词 / List 常规读写
// ==========================================================

export async function upsertWordBook(book: WordBook): Promise<WordBook> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();
  const record: WordBook = { ...book, updatedAt: stamp };
  await withExclusiveTransaction<void>(async (txn) => {
    await writeBookRow(txn, record);
    await appendSyncOp(txn, {
      tableName: 'word_books',
      recordId: record.id,
      payload: record,
      isDeleted: false,
      deviceId,
      updatedAt: stamp,
    });
  });
  return record;
}

export async function getWordBookById(id: string): Promise<WordBook | null> {
  const db = await initDatabase();
  const row = await db.getFirstAsync<WordBookRow>('SELECT * FROM word_books WHERE id = ?;', [id]);
  return row !== null ? wordBookRowToWordBook(row) : null;
}

export async function listWordBooks(): Promise<WordBook[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<WordBookRow>(
    'SELECT * FROM word_books ORDER BY updated_at DESC;'
  );
  return rows.map(wordBookRowToWordBook);
}

/**
 * 重新排版指定词书的「每单元单词量」与「排序方式（原书序 / 随机序）」：
 *   - 首次重排时将原书初始词序持久化到 plugin_kv (`book_orig_order:<bookId>`)，确保切到随机序后随时可无损恢复原书序；
 *   - 随机序：先将原书全部单词 Fisher-Yates 随机打乱，再按新「每单元词量」重新切片为 List 1..N；
 *   - 原书序：严格按原书原始顺序，按新「每单元词量」重新切片；
 *   - 单事务原子更新 word_books 与 study_lists，绝不丢失 word_progress 中的任何个人学习进度。
 */
export async function reorganizeWordBookLists(
  bookId: string,
  options: {
    wordsPerList: number;
    isShuffle: boolean;
  }
): Promise<{ book: WordBook; lists: StudyList[] }> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();
  const perList = clampInt(options.wordsPerList, 1, MAX_WORDS_PER_LIST, DEFAULT_WORDS_PER_LIST);
  const isShuffle = Boolean(options.isShuffle);

  return withExclusiveTransaction<{ book: WordBook; lists: StudyList[] }>(async (txn) => {
    const bookRow = await txn.getFirstAsync<WordBookRow>(
      'SELECT * FROM word_books WHERE id = ?;',
      [bookId]
    );
    if (bookRow === null) {
      throw new Error('[reorganizeWordBookLists] 未找到词书：' + bookId);
    }

    const prevLists = await txn.getAllAsync<StudyListRow>(
      'SELECT * FROM study_lists WHERE book_id = ? ORDER BY list_index ASC;',
      [bookId]
    );
    const prevByIndex = new Map<number, StudyListRow>();
    const currentOrderedIds: string[] = [];
    const seen = new Set<string>();
    for (const row of prevLists) {
      prevByIndex.set(row.list_index, row);
      const ids = parseJsonArray<string>(row.word_ids);
      for (const id of ids) {
        if (typeof id === 'string' && id.length > 0 && !seen.has(id)) {
          seen.add(id);
          currentOrderedIds.push(id);
        }
      }
    }

    if (currentOrderedIds.length === 0) {
      const existing = wordBookRowToWordBook(bookRow);
      return { book: existing, lists: [] };
    }

    // 读取或首次快照原书顺序，保证切回「原书序」时 100% 还原初始顺序
    const origKey = 'book_orig_order:' + bookId;
    const origRow = await txn.getFirstAsync<{ json_value: string }>(
      'SELECT json_value FROM plugin_kv WHERE plugin_id = ? AND key = ?;',
      [CORE_PLUGIN_ID, origKey]
    );
    let canonicalOrder: string[];
    if (origRow !== null) {
      const parsed = parseJsonArray<string>(origRow.json_value);
      const validSet = new Set(currentOrderedIds);
      const kept: string[] = [];
      const keptSet = new Set<string>();
      for (const id of parsed) {
        if (validSet.has(id) && !keptSet.has(id)) {
          keptSet.add(id);
          kept.push(id);
        }
      }
      for (const id of currentOrderedIds) {
        if (!keptSet.has(id)) {
          keptSet.add(id);
          kept.push(id);
        }
      }
      canonicalOrder = kept;
    } else {
      canonicalOrder = currentOrderedIds.slice();
      await txn.runAsync(
        'INSERT INTO plugin_kv (plugin_id, key, json_value, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(plugin_id, key) DO UPDATE SET json_value = excluded.json_value, updated_at = excluded.updated_at;',
        [CORE_PLUGIN_ID, origKey, toJsonString(canonicalOrder), stamp]
      );
    }

    const updatedBook: WordBook = {
      ...wordBookRowToWordBook(bookRow),
      totalWords: canonicalOrder.length,
      wordsPerList: perList,
      isShuffle,
      updatedAt: stamp,
    };

    const rawLists = buildStudyLists(updatedBook, canonicalOrder, perList, isShuffle, stamp);
    const newLists: StudyList[] = rawLists.map((list) => {
      const old = prevByIndex.get(list.listIndex);
      return {
        ...list,
        firstStudiedDate: old?.first_studied_date ?? undefined,
        completedReviewStages: old ? parseJsonArray<number>(old.completed_review_stages) : [],
      };
    });

    await writeBookRow(txn, updatedBook);
    await appendSyncOp(txn, {
      tableName: 'word_books',
      recordId: updatedBook.id,
      payload: updatedBook,
      isDeleted: false,
      deviceId,
      updatedAt: stamp,
    });

    const newIdSet = new Set(newLists.map((l) => l.id));
    for (const old of prevLists) {
      if (!newIdSet.has(old.id)) {
        await txn.runAsync('DELETE FROM study_lists WHERE id = ?;', [old.id]);
        await appendSyncOp(txn, {
          tableName: 'study_lists',
          recordId: old.id,
          payload: { id: old.id, bookId, deleted: true },
          isDeleted: true,
          deviceId,
          updatedAt: stamp,
        });
      }
    }

    for (const list of newLists) {
      await txn.runAsync(
        'INSERT INTO study_lists (id, book_id, list_index, title, word_ids, first_studied_date, completed_review_stages, updated_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(id) DO UPDATE SET ' +
          'list_index = excluded.list_index, title = excluded.title, word_ids = excluded.word_ids, ' +
          'first_studied_date = excluded.first_studied_date, completed_review_stages = excluded.completed_review_stages, ' +
          'updated_at = excluded.updated_at;',
        [
          list.id,
          list.bookId,
          list.listIndex,
          list.title,
          toJsonString(list.wordIds),
          list.firstStudiedDate ?? null,
          toJsonString(list.completedReviewStages),
          stamp,
        ]
      );
      await appendSyncOp(txn, {
        tableName: 'study_lists',
        recordId: list.id,
        payload: list,
        isDeleted: false,
        deviceId,
        updatedAt: stamp,
      });
    }

    return { book: updatedBook, lists: newLists };
  });
}

/** 删除词书及其全部 List（单词本体保留，供其它词书复用） */
export async function removeWordBook(bookId: string): Promise<void> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();
  await withExclusiveTransaction<void>(async (txn) => {
    const listRows = await txn.getAllAsync<{ id: string }>(
      'SELECT id FROM study_lists WHERE book_id = ?;',
      [bookId]
    );
    for (const row of listRows) {
      await txn.runAsync('DELETE FROM study_lists WHERE id = ?;', [row.id]);
      await appendSyncOp(txn, {
        tableName: 'study_lists',
        recordId: row.id,
        payload: { id: row.id, bookId, deleted: true },
        isDeleted: true,
        deviceId,
        updatedAt: stamp,
      });
    }
    await txn.runAsync('DELETE FROM word_books WHERE id = ?;', [bookId]);
    await appendSyncOp(txn, {
      tableName: 'word_books',
      recordId: bookId,
      payload: { id: bookId, deleted: true },
      isDeleted: true,
      deviceId,
      updatedAt: stamp,
    });
  });
}

export async function upsertWord(word: Word): Promise<Word> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();
  const record: Word = { ...word, updatedAt: stamp };
  await withExclusiveTransaction<void>(async (txn) => {
    await persistWord(txn, record, deviceId);
  });
  return record;
}

export async function getWordById(id: string): Promise<Word | null> {
  const db = await initDatabase();
  const row = await db.getFirstAsync<WordRow>('SELECT * FROM words WHERE id = ?;', [id]);
  return row !== null ? wordRowToWord(row) : null;
}

export async function getWordBySpelling(spelling: string): Promise<Word | null> {
  const db = await initDatabase();
  const row = await db.getFirstAsync<WordRow>('SELECT * FROM words WHERE spelling_key = ?;', [
    normalizeSpellingKey(spelling),
  ]);
  return row !== null ? wordRowToWord(row) : null;
}

export async function getWordsByIds(ids: readonly string[]): Promise<Word[]> {
  if (ids.length === 0) return [];
  const db = await initDatabase();
  const result: Word[] = [];
  const seen = new Set<string>();
  for (const chunk of chunkArray(Array.from(new Set(ids)), SQL_IN_CHUNK)) {
    const rows = await db.getAllAsync<WordRow>(
      'SELECT * FROM words WHERE id IN (' + placeholders(chunk.length) + ');',
      chunk
    );
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      result.push(wordRowToWord(row));
    }
  }
  return result;
}

export async function listWords(limit = 500, offset = 0): Promise<Word[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<WordRow>(
    'SELECT * FROM words ORDER BY spelling ASC LIMIT ? OFFSET ?;',
    [limit, offset]
  );
  return rows.map(wordRowToWord);
}

export async function countWords(): Promise<number> {
  const db = await initDatabase();
  const row = await db.getFirstAsync<{ total: number }>('SELECT COUNT(*) AS total FROM words;');
  return row !== null && typeof row.total === 'number' ? row.total : 0;
}

export async function upsertStudyList(list: StudyList): Promise<StudyList> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();
  const record: StudyList = { ...list, updatedAt: stamp };
  await withExclusiveTransaction<void>(async (txn) => {
    await writeStudyListRow(txn, record);
    await appendSyncOp(txn, {
      tableName: 'study_lists',
      recordId: record.id,
      payload: record,
      isDeleted: false,
      deviceId,
      updatedAt: stamp,
    });
  });
  return record;
}

export async function getStudyListById(id: string): Promise<StudyList | null> {
  const db = await initDatabase();
  const row = await db.getFirstAsync<StudyListRow>('SELECT * FROM study_lists WHERE id = ?;', [id]);
  return row !== null ? studyListRowToStudyList(row) : null;
}

export async function listStudyListsByBook(bookId: string): Promise<StudyList[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<StudyListRow>(
    'SELECT * FROM study_lists WHERE book_id = ? ORDER BY list_index ASC;',
    [bookId]
  );
  return rows.map(studyListRowToStudyList);
}

export async function listAllStudyLists(): Promise<StudyList[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<StudyListRow>(
    'SELECT * FROM study_lists ORDER BY book_id ASC, list_index ASC;'
  );
  return rows.map(studyListRowToStudyList);
}

/** 在调用方已有独占事务内标记某个 List 已完成首学（幂等，自动写 sync_oplog） */
export async function markStudyListFirstStudiedInTxn(
  txn: SQLiteDatabase,
  listId: string,
  studiedDate: string | undefined,
  deviceId: string,
  stamp: number
): Promise<StudyList | null> {
  const dateKey = studiedDate !== undefined && isDateKey(studiedDate) ? studiedDate : todayKey();
  const row = await txn.getFirstAsync<StudyListRow>('SELECT * FROM study_lists WHERE id = ?;', [
    listId,
  ]);
  if (row === null) return null;
  if (row.first_studied_date !== null && row.first_studied_date.trim().length > 0) {
    return studyListRowToStudyList(row);
  }

  const record: StudyList = {
    id: row.id,
    bookId: row.book_id,
    listIndex: row.list_index,
    title: row.title,
    wordIds: toStringArray(row.word_ids),
    firstStudiedDate: dateKey,
    completedReviewStages: toNumberArray(row.completed_review_stages),
    updatedAt: Math.max(stamp, row.updated_at + 1),
  };
  await writeStudyListRow(txn, record);
  await appendSyncOp(txn, {
    tableName: 'study_lists',
    recordId: record.id,
    payload: record,
    isDeleted: false,
    deviceId,
    updatedAt: record.updatedAt,
  });
  return record;
}

/** 标记某个 List 已完成首学（幂等，自动写 study_lists 与 sync_oplog 供跨设备同步） */
export async function markStudyListFirstStudied(
  listId: string,
  studiedDate?: string
): Promise<StudyList | null> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();

  return withExclusiveTransaction<StudyList | null>((txn) =>
    markStudyListFirstStudiedInTxn(txn, listId, studiedDate, deviceId, stamp)
  );
}

/** 在调用方已有独占事务内标记某个 List 完成第 N 个艾宾浩斯复习阶段（幂等） */
export async function markReviewStageCompletedInTxn(
  txn: SQLiteDatabase,
  listId: string,
  stage: number,
  studiedDate: string | undefined,
  deviceId: string,
  stamp: number
): Promise<StudyList | null> {
  const dateKey = studiedDate !== undefined && isDateKey(studiedDate) ? studiedDate : todayKey();
  const row = await txn.getFirstAsync<StudyListRow>('SELECT * FROM study_lists WHERE id = ?;', [
    listId,
  ]);
  if (row === null) return null;

  const stages = toNumberArray(row.completed_review_stages);
  const hasStage = stages.some((item) => item === stage);
  if (hasStage) return studyListRowToStudyList(row);

  const nextStages = stages.concat([stage]).sort((a, b) => a - b);
  const record: StudyList = {
    id: row.id,
    bookId: row.book_id,
    listIndex: row.list_index,
    title: row.title,
    wordIds: toStringArray(row.word_ids),
    firstStudiedDate: row.first_studied_date !== null ? row.first_studied_date : dateKey,
    completedReviewStages: nextStages,
    updatedAt: Math.max(stamp, row.updated_at + 1),
  };
  await writeStudyListRow(txn, record);
  await appendSyncOp(txn, {
    tableName: 'study_lists',
    recordId: record.id,
    payload: record,
    isDeleted: false,
    deviceId,
    updatedAt: record.updatedAt,
  });
  return record;
}

/** 标记某个 List 完成第 N 个艾宾浩斯复习阶段（幂等） */
export async function markReviewStageCompleted(
  listId: string,
  stage: number,
  studiedDate?: string
): Promise<StudyList | null> {
  const deviceId = await getDeviceId();
  const stamp = nowMs();

  return withExclusiveTransaction<StudyList | null>((txn) =>
    markReviewStageCompletedInTxn(txn, listId, stage, studiedDate, deviceId, stamp)
  );
}

// ==========================================================
// 9. 艾宾浩斯进度读写
// ==========================================================

export function createDefaultProgress(
  wordId: string,
  deviceId: string,
  updatedAt: number,
  nextReviewDate: string | null = null
): WordStudyProgress {
  return {
    wordId,
    colorTag: 'unlearned',
    inVocabNotebook: false,
    ebbinghausStage: 0,
    nextReviewDate,
    totalReviewCount: 0,
    wrongCount: 0,
    spellingWrongCount: 0,
    lastStudiedAt: 0,
    unfamiliarCount: 0,
    unfamiliarUpdatedAt: 0,
    deviceId,
    updatedAt,
  };
}

/**
 * 覆盖写入一条进度（updatedAt 强制刷新为当前时刻，deviceId 强制落本机 ID 防止 sync_oplog 失联）。
 * 不熟度拥有独立修改时间戳 unfamiliarUpdatedAt：仅当不熟度变化或标熟清零时推进，
 * 普通学习操作不会篡改 unfamiliarUpdatedAt，避免覆盖另一台设备上的熟悉度标记。
 */
export async function upsertWordProgress(progress: WordStudyProgress): Promise<WordStudyProgress> {
  // 永远使用当前设备 ID 落盘与写 oplog：避免修改来自对端/备份恢复的行时，沿用旧 deviceId 导致本机同步队列漏发
  const deviceId = await getDeviceId();
  return withExclusiveTransaction<WordStudyProgress>(async (txn) => {
    const existing = await txn.getFirstAsync<{
      color_tag: string;
      unfamiliar_count: number | null;
      unfamiliar_updated_at: number | null;
      updated_at: number;
    }>(
      'SELECT color_tag, unfamiliar_count, unfamiliar_updated_at, updated_at FROM word_progress WHERE word_id = ?;',
      [progress.wordId]
    );
    const prevUnfamiliar =
      typeof existing?.unfamiliar_count === 'number' ? Math.max(0, Math.floor(existing.unfamiliar_count)) : 0;
    const prevUnfamiliarUpdatedAt =
      typeof existing?.unfamiliar_updated_at === 'number' && Number.isFinite(existing.unfamiliar_updated_at)
        ? Math.max(0, Math.floor(existing.unfamiliar_updated_at))
        : 0;
    const prevUpdatedAt =
      typeof existing?.updated_at === 'number' && Number.isFinite(existing.updated_at)
        ? Math.max(0, Math.floor(existing.updated_at))
        : 0;
    const requestedUnfamiliarUpdatedAt =
      typeof progress.unfamiliarUpdatedAt === 'number' && Number.isFinite(progress.unfamiliarUpdatedAt)
        ? Math.max(0, Math.floor(progress.unfamiliarUpdatedAt))
        : 0;

    // 相对已观测到的本地行时间戳单调递增（兼容双设备轻微时钟偏差）
    const now = nowMs();
    const stamp = Math.max(now, prevUpdatedAt + 1);

    let record: WordStudyProgress;
    if (progress.colorTag === 'mastered_green') {
      // 方案 A 互斥规则：一旦单词被归为熟知词（mastered_green），自动清零不熟度并推进独立熟悉度时间戳
      const nextUnfamiliarUpdatedAt = Math.max(
        stamp,
        prevUnfamiliarUpdatedAt + 1,
        requestedUnfamiliarUpdatedAt
      );
      record = {
        ...progress,
        unfamiliarCount: 0,
        unfamiliarUpdatedAt: nextUnfamiliarUpdatedAt,
        inVocabNotebook: false,
        nextReviewDate: null,
        deviceId,
        updatedAt: Math.max(stamp, nextUnfamiliarUpdatedAt),
      };
    } else {
      const hasExplicitCount =
        typeof progress.unfamiliarCount === 'number' && Number.isFinite(progress.unfamiliarCount);
      const nextUnfamiliar = hasExplicitCount
        ? Math.max(0, Math.floor(progress.unfamiliarCount as number))
        : prevUnfamiliar;
      const unfamiliarChanged =
        nextUnfamiliar !== prevUnfamiliar ||
        (existing?.color_tag === 'mastered_green' && nextUnfamiliar > 0);
      const nextUnfamiliarUpdatedAt = unfamiliarChanged
        ? Math.max(stamp, prevUnfamiliarUpdatedAt + 1, requestedUnfamiliarUpdatedAt)
        : Math.max(prevUnfamiliarUpdatedAt, requestedUnfamiliarUpdatedAt);
      record = {
        ...progress,
        unfamiliarCount: nextUnfamiliar,
        unfamiliarUpdatedAt: nextUnfamiliarUpdatedAt,
        deviceId,
        updatedAt: unfamiliarChanged ? Math.max(stamp, nextUnfamiliarUpdatedAt) : stamp,
      };
    }

    await writeProgressRow(txn, record);
    await appendSyncOp(txn, {
      tableName: 'word_progress',
      recordId: record.wordId,
      payload: record,
      isDeleted: false,
      deviceId,
      updatedAt: record.updatedAt,
    });
    return record;
  });
}

export async function getWordProgress(wordId: string): Promise<WordStudyProgress | null> {
  const db = await initDatabase();
  const row = await db.getFirstAsync<WordProgressRow>(
    'SELECT * FROM word_progress WHERE word_id = ?;',
    [wordId]
  );
  return row !== null ? wordProgressRowToProgress(row) : null;
}

/** 取进度，没有就按默认值建一条（背词页第一次遇到该词时调用） */
export async function getOrCreateWordProgress(wordId: string): Promise<WordStudyProgress> {
  const existing = await getWordProgress(wordId);
  if (existing !== null) return existing;
  const deviceId = await getDeviceId();
  const stamp = nowMs();
  const created = createDefaultProgress(wordId, deviceId, stamp);
  await withExclusiveTransaction<void>(async (txn) => {
    await writeProgressRow(txn, created);
    await appendSyncOp(txn, {
      tableName: 'word_progress',
      recordId: created.wordId,
      payload: created,
      isDeleted: false,
      deviceId,
      updatedAt: stamp,
    });
  });
  return created;
}

/** 今日（含逾期）待复习进度，按日期升序 */
export async function listDueProgress(dateKey: string): Promise<WordStudyProgress[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<WordProgressRow>(
    'SELECT * FROM word_progress WHERE next_review_date IS NOT NULL AND next_review_date <= ? ' +
      'ORDER BY next_review_date ASC, updated_at ASC;',
    [dateKey]
  );
  return rows.map(wordProgressRowToProgress);
}

/** 今日待复习的单词本体（艾宾浩斯到期词，直接喂给 DailyTaskBundle.dueReviewWords） */
export async function listDueWords(dateKey: string): Promise<Word[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<WordRow>(
    'SELECT w.* FROM words w INNER JOIN word_progress p ON p.word_id = w.id ' +
      'WHERE p.next_review_date IS NOT NULL AND p.next_review_date <= ? ' +
      'ORDER BY p.next_review_date ASC, w.spelling ASC;',
    [dateKey]
  );
  return rows.map(wordRowToWord);
}

export async function listProgressByColorTag(
  colorTag: MasteryColorTag,
  limit = 500
): Promise<WordStudyProgress[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<WordProgressRow>(
    'SELECT * FROM word_progress WHERE color_tag = ? ORDER BY updated_at DESC LIMIT ?;',
    [colorTag, limit]
  );
  return rows.map(wordProgressRowToProgress);
}

/** 生词本（in_vocab_notebook = 1） */
export async function listVocabNotebookProgress(limit = 1000): Promise<WordStudyProgress[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<WordProgressRow>(
    'SELECT * FROM word_progress WHERE in_vocab_notebook = 1 ORDER BY updated_at DESC LIMIT ?;',
    [limit]
  );
  return rows.map(wordProgressRowToProgress);
}

/** 批量查询一组词的全局进度（跨词书共享不熟悉度与熟知状态） */
export async function listProgressByWordIds(
  wordIds: readonly string[]
): Promise<Record<string, WordStudyProgress>> {
  const map: Record<string, WordStudyProgress> = {};
  if (wordIds.length === 0) return map;
  const db = await initDatabase();
  for (const chunk of chunkArray(wordIds, SQL_IN_CHUNK)) {
    const rows = await db.getAllAsync<WordProgressRow>(
      `SELECT * FROM word_progress WHERE word_id IN (${placeholders(chunk.length)});`,
      chunk
    );
    for (const row of rows) {
      map[row.word_id] = wordProgressRowToProgress(row);
    }
  }
  return map;
}

/** 全库所有学习进度记录（用于图12 累计学习单词总数、已学/待学统计） */
export async function listAllWordProgress(): Promise<WordStudyProgress[]> {
  const db = await initDatabase();
  const rows = await db.getAllAsync<WordProgressRow>('SELECT * FROM word_progress;');
  return rows.map(wordProgressRowToProgress);
}

/**
 * 跨词书原子调整单词「不熟悉度」（+1 / -1），单事务内读-改-写并同步记入 sync_oplog，
 * 杜绝并发写覆盖与任意人为封顶（支持 20+ 级无限累计）。
 */
export async function adjustWordUnfamiliarCount(
  wordId: string,
  delta: number
): Promise<WordStudyProgress> {
  const deviceId = await getDeviceId();
  return withExclusiveTransaction<WordStudyProgress>(async (txn) => {
    const existingRow = await txn.getFirstAsync<WordProgressRow>(
      'SELECT * FROM word_progress WHERE word_id = ?;',
      [wordId]
    );
    const now = nowMs();
    const current =
      existingRow !== null
        ? wordProgressRowToProgress(existingRow)
        : createDefaultProgress(wordId, deviceId, now);
    const prevCount =
      typeof current.unfamiliarCount === 'number'
        ? Math.max(0, Math.floor(current.unfamiliarCount))
        : 0;
    const nextCount = Math.max(0, prevCount + delta);
    const prevUnfamTs =
      typeof current.unfamiliarUpdatedAt === 'number' && Number.isFinite(current.unfamiliarUpdatedAt)
        ? Math.max(0, Math.floor(current.unfamiliarUpdatedAt))
        : 0;
    const prevUpdatedAt =
      typeof current.updatedAt === 'number' && Number.isFinite(current.updatedAt)
        ? Math.max(0, Math.floor(current.updatedAt))
        : 0;
    const stamp = Math.max(now, prevUpdatedAt + 1);
    const unfamiliarChanged =
      nextCount !== prevCount || (current.colorTag === 'mastered_green' && nextCount > 0);
    const nextUnfamTs = unfamiliarChanged
      ? Math.max(stamp, prevUnfamTs + 1)
      : prevUnfamTs;
    const nextColor: MasteryColorTag =
      delta > 0 && (current.colorTag === 'unlearned' || current.colorTag === 'mastered_green')
        ? 'unfamiliar_red'
        : current.colorTag;
    const record: WordStudyProgress = {
      ...current,
      unfamiliarCount: nextCount,
      unfamiliarUpdatedAt: nextUnfamTs,
      colorTag: nextColor,
      wrongCount: delta > 0 ? current.wrongCount + 1 : current.wrongCount,
      lastStudiedAt: now,
      deviceId,
      updatedAt: unfamiliarChanged ? Math.max(stamp, nextUnfamTs) : stamp,
    };
    await writeProgressRow(txn, record);
    await appendSyncOp(txn, {
      tableName: 'word_progress',
      recordId: record.wordId,
      payload: record,
      isDeleted: false,
      deviceId,
      updatedAt: record.updatedAt,
    });
    return record;
  });
}

// ==========================================================
// 9.5 内置全量词库极速批量灌库 + 浏览器级实时联想猜测搜索
// ==========================================================

function editDistanceAtMost2(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 2) return 3;
  const prev = new Array<number>(lb + 1);
  const curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;
  for (let i = 1; i <= la; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= lb; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > 2) return 3;
    for (let j = 0; j <= lb; j += 1) prev[j] = curr[j];
  }
  return prev[lb];
}

/**
 * 网页搜索式智能猜测联想（前缀优先 -> 子串匹配 -> 拼写纠错容错）
 */
export async function searchWordsAutocomplete(rawQuery: string, limit = 16): Promise<Word[]> {
  const key = normalizeSpellingKey(rawQuery);
  if (key.length === 0) return [];
  const db = await initDatabase();

  // 1. 精确 + 前缀优先（按词长升序，最常用短词排最前）
  const prefixRows = await db.getAllAsync<WordRow>(
    'SELECT * FROM words WHERE spelling_key LIKE ? ORDER BY CASE WHEN spelling_key = ? THEN 0 ELSE 1 END, LENGTH(spelling_key) ASC, spelling_key ASC LIMIT ?;',
    [`${key}%`, key, limit]
  );

  const results: Word[] = prefixRows.map(wordRowToWord);
  const seen = new Set<string>(prefixRows.map((r) => r.spelling_key));
  if (results.length >= limit) return results;

  // 2. 包含子串匹配（如输入 "viron" -> "environment"）
  if (key.length >= 2) {
    const remain = limit - results.length;
    const subRows = await db.getAllAsync<WordRow>(
      'SELECT * FROM words WHERE spelling_key LIKE ? AND spelling_key NOT LIKE ? ORDER BY LENGTH(spelling_key) ASC, spelling_key ASC LIMIT ?;',
      [`%${key}%`, `${key}%`, remain]
    );
    for (const row of subRows) {
      if (!seen.has(row.spelling_key)) {
        seen.add(row.spelling_key);
        results.push(wordRowToWord(row));
      }
    }
  }

  // 3. 拼写容错猜测（如输入 "problm" / "enviroment" 时自动猜出正确单词）
  if (results.length < Math.min(6, limit) && key.length >= 3) {
    const firstChar = key.slice(0, 1);
    const candidates = await db.getAllAsync<WordRow>(
      'SELECT * FROM words WHERE spelling_key LIKE ? AND LENGTH(spelling_key) BETWEEN ? AND ? LIMIT 400;',
      [`${firstChar}%`, Math.max(2, key.length - 2), key.length + 2]
    );
    const scored: Array<{ dist: number; row: WordRow }> = [];
    for (const row of candidates) {
      if (seen.has(row.spelling_key)) continue;
      const dist = editDistanceAtMost2(key, row.spelling_key);
      if (dist <= 2) scored.push({ dist, row });
    }
    scored.sort(
      (a, b) =>
        a.dist - b.dist ||
        a.row.spelling_key.length - b.row.spelling_key.length ||
        a.row.spelling_key.localeCompare(b.row.spelling_key)
    );
    for (const item of scored.slice(0, limit - results.length)) {
      seen.add(item.row.spelling_key);
      results.push(wordRowToWord(item.row));
    }
  }

  return results;
}

/**
 * 内置词书极速单事务批量灌库（多行 VALUES 批处理，不污染 sync_oplog，覆写精简高频释义）
 */
export async function seedBuiltinWordBooks(rawBooks: readonly unknown[]): Promise<void> {
  const stamp = nowMs();
  const parsedBooks: ParsedWordBook[] = [];
  for (const raw of rawBooks) {
    parsedBooks.push(parseWordBookJson(JSON.stringify(raw)));
  }

  await withExclusiveTransaction<void>(async (txn) => {
    // 1. 聚合去重所有内置单词（合并 tags，释义采用最新精简版）
    const wordMap = new Map<string, Word>();
    for (const parsed of parsedBooks) {
      for (const entry of parsed.words) {
        const key = normalizeSpellingKey(entry.spelling);
        if (!key) continue;
        const prev = wordMap.get(key);
        if (prev) {
          const mergedTags = Array.from(new Set([...(prev.tags ?? []), ...(entry.tags ?? [])]));
          wordMap.set(key, {
            ...prev,
            phoneticUs: prev.phoneticUs ?? entry.phoneticUs,
            tags: mergedTags.length > 0 ? mergedTags : undefined,
          });
        } else {
          wordMap.set(key, {
            id: wordIdForSpelling(entry.spelling),
            spelling: entry.spelling.trim(),
            phoneticUs: entry.phoneticUs,
            phoneticUk: entry.phoneticUk,
            meanings: entry.meanings,
            syllables: entry.syllables,
            rootAffix: entry.rootAffix,
            tags: entry.tags,
            updatedAt: stamp,
          });
        }
      }
    }

    // 2. 每批 75 词执行一次多行 UPSERT（750 参数 < SQLite 999 上限）
    const allWords = Array.from(wordMap.values());
    for (const batch of chunkArray(allWords, 75)) {
      if (batch.length === 0) continue;
      const valueTuples: string[] = [];
      const params: Array<string | number | null> = [];
      for (const w of batch) {
        valueTuples.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        params.push(
          w.id,
          w.spelling,
          normalizeSpellingKey(w.spelling),
          w.phoneticUs ?? null,
          w.phoneticUk ?? null,
          toJsonString(w.meanings),
          w.syllables ? toJsonString(w.syllables) : null,
          w.rootAffix ?? null,
          w.tags ? toJsonString(w.tags) : null,
          w.updatedAt
        );
      }
      const sql =
        'INSERT INTO words (id, spelling, spelling_key, phonetic_us, phonetic_uk, meanings, syllables, root_affix, tags, updated_at) VALUES ' +
        valueTuples.join(', ') +
        ' ON CONFLICT(id) DO UPDATE SET ' +
        'phonetic_us = COALESCE(excluded.phonetic_us, words.phonetic_us), ' +
        'phonetic_uk = COALESCE(excluded.phonetic_uk, words.phonetic_uk), ' +
        'meanings = excluded.meanings, ' +
        'tags = COALESCE(excluded.tags, words.tags), ' +
        'updated_at = excluded.updated_at;';
      await txn.runAsync(sql, params);
    }

    // 3. 写入内置词书与对应 StudyList（保留已有学习打卡进度）
    for (const parsed of parsedBooks) {
      const bookId =
        parsed.id && parsed.id.trim().length > 0
          ? parsed.id.trim()
          : makeBookId(parsed.title, parsed.category);
      const existingBook = await txn.getFirstAsync<WordBookRow>(
        'SELECT * FROM word_books WHERE id = ?;',
        [bookId]
      );
      const bookWordIds: string[] = [];
      const seenInBook = new Set<string>();
      for (const entry of parsed.words) {
        const key = normalizeSpellingKey(entry.spelling);
        if (!key || seenInBook.has(key)) continue;
        seenInBook.add(key);
        bookWordIds.push(wordIdForSpelling(entry.spelling));
      }

      const book: WordBook = {
        id: bookId,
        title: parsed.title,
        category: parsed.category,
        totalWords: bookWordIds.length,
        wordsPerList: existingBook ? existingBook.words_per_list : parsed.wordsPerList,
        isShuffle: existingBook ? existingBook.is_shuffle === 1 : parsed.isShuffle,
        createdAt: existingBook ? existingBook.created_at : stamp,
        updatedAt: stamp,
      };
      await writeBookRow(txn, book);

      const prevLists = await txn.getAllAsync<StudyListRow>(
        'SELECT * FROM study_lists WHERE book_id = ? ORDER BY list_index ASC;',
        [bookId]
      );

      // 升级防覆盖保护：若用户本地已有该词书的单元划分（尤其是已自定义每单元词量、开启随机序或已有打卡进度），
      // 绝不重写已有 study_lists.word_ids，仅把词库新增词汇追加到末尾新 List，确保跨版本升级零覆盖。
      if (existingBook && prevLists.length > 0) {
        const coveredWordIds = new Set<string>();
        let maxListIndex = 0;
        for (const r of prevLists) {
          if (r.list_index > maxListIndex) maxListIndex = r.list_index;
          let ids: string[] = [];
          try {
            const parsedIds = JSON.parse(r.word_ids);
            if (Array.isArray(parsedIds)) ids = parsedIds.filter((x): x is string => typeof x === 'string');
          } catch {
            ids = [];
          }
          for (const wid of ids) coveredWordIds.add(wid);
        }
        const addedWordIds = bookWordIds.filter((wid) => !coveredWordIds.has(wid));
        if (addedWordIds.length > 0) {
          const perList = Math.max(1, existingBook.words_per_list || 50);
          const extraChunks = chunkArray(addedWordIds, perList);
          for (let ci = 0; ci < extraChunks.length; ci += 1) {
            const nextIdx = maxListIndex + ci + 1;
            const listId = `${bookId}_list_${String(nextIdx).padStart(3, '0')}`;
            await txn.runAsync(
              `INSERT OR IGNORE INTO study_lists
                (id, book_id, list_index, title, word_ids, first_studied_date, completed_review_stages, updated_at)
               VALUES (?, ?, ?, ?, ?, NULL, '[]', ?);`,
              [listId, bookId, nextIdx, `List ${nextIdx}`, toJsonString(extraChunks[ci]), stamp]
            );
          }
        }
        continue;
      }

      const desiredLists = buildStudyLists(
        book,
        bookWordIds,
        book.wordsPerList,
        book.isShuffle,
        stamp
      );
      const prevMap = new Map(prevLists.map((r) => [r.id, r]));

      for (const batchLists of chunkArray(desiredLists, 80)) {
        if (batchLists.length === 0) continue;
        const tuples: string[] = [];
        const lParams: Array<string | number | null> = [];
        for (const list of batchLists) {
          const old = prevMap.get(list.id);
          tuples.push('(?, ?, ?, ?, ?, ?, ?, ?)');
          lParams.push(
            list.id,
            list.bookId,
            list.listIndex,
            list.title,
            toJsonString(list.wordIds),
            old?.first_studied_date ?? null,
            old?.completed_review_stages ?? '[]',
            stamp
          );
        }
        const listSql =
          'INSERT INTO study_lists (id, book_id, list_index, title, word_ids, first_studied_date, completed_review_stages, updated_at) VALUES ' +
          tuples.join(', ') +
          ' ON CONFLICT(id) DO UPDATE SET ' +
          'title = excluded.title, word_ids = excluded.word_ids, updated_at = excluded.updated_at;';
        await txn.runAsync(listSql, lParams);
      }
    }

    // 4. 若旧版 30 词演示词书无打卡记录，自动清理以免干扰正式词库
    const demoLists = await txn.getAllAsync<StudyListRow>(
      'SELECT * FROM study_lists WHERE book_id = ?;',
      ['book_starter_demo']
    );
    const demoStudied = demoLists.some(
      (r) => r.first_studied_date !== null || (r.completed_review_stages && r.completed_review_stages !== '[]')
    );
    if (!demoStudied) {
      await txn.runAsync('DELETE FROM study_lists WHERE book_id = ?;', ['book_starter_demo']);
      await txn.runAsync('DELETE FROM word_books WHERE id = ?;', ['book_starter_demo']);
    }
  });
}

// ==========================================================
// 10. 仓储聚合对象（供 zustand store / 页面直接注入使用）
// ==========================================================

export const wordBookRepository = {
  importParsed: importParsedWordBook,
  importFromJson: importWordBookFromJson,
  importFromText: importWordBookFromText,
  importFromFile: importWordBookFromFile,
  parseJson: parseWordBookJson,
  parseText: parseWordListText,
  buildStudyLists,
  upsert: upsertWordBook,
  getById: getWordBookById,
  listAll: listWordBooks,
  remove: removeWordBook,
} as const;

export const wordRepository = {
  upsert: upsertWord,
  getById: getWordById,
  getBySpelling: getWordBySpelling,
  getByIds: getWordsByIds,
  list: listWords,
  count: countWords,
  wordIdForSpelling,
} as const;

export const studyListRepository = {
  upsert: upsertStudyList,
  getById: getStudyListById,
  listByBook: listStudyListsByBook,
  listAll: listAllStudyLists,
  markReviewStageCompleted,
} as const;

export const wordProgressRepository = {
  upsert: upsertWordProgress,
  get: getWordProgress,
  getOrCreate: getOrCreateWordProgress,
  listDue: listDueProgress,
  listDueWords,
  listByColorTag: listProgressByColorTag,
  listVocabNotebook: listVocabNotebookProgress,
  listByWordIds: listProgressByWordIds,
  listAll: listAllWordProgress,
  adjustUnfamiliarCount: adjustWordUnfamiliarCount,
  createDefault: createDefaultProgress,
} as const;

export const extraWordRepository = {
  addForDate: addExtraWordForDate,
  addBatchForDate: addExtraWordsForDate,
  listByDate: listExtraWordsByDate,
  listWithWordByDate: listExtraWordsWithWordByDate,
  countByDate: countExtraWordsByDate,
  consumeForDate: consumeExtraWordsForDate,
  remove: removeExtraWord,
} as const;

export const repositories = {
  wordBooks: wordBookRepository,
  words: wordRepository,
  studyLists: studyListRepository,
  progress: wordProgressRepository,
  extraWords: extraWordRepository,
} as const;

export default repositories;
