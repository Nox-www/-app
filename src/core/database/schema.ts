/**
 * 工单 #02 · 文件 ①  ——  src/core/database/schema.ts
 * --------------------------------------------------------
 * 核心本地数据库层：建表 DDL、版本迁移、单例连接、设备ID、同步增量日志写入器。
 *
 * 铁律：核心表永远只有这 7 张 ——
 *   word_books / words / study_lists / word_progress /
 *   extra_scheduled_words / plugin_kv / sync_oplog
 * 插件私有数据一律走 PluginKVStore，禁止任何插件自行 ALTER TABLE。
 */

import { Platform } from 'react-native';
import * as SQLite from 'expo-sqlite';

/** 数据库文件名（expo-sqlite 默认目录） */
export const DATABASE_NAME = 'tantan_miraa_vocab.db';

/** 当前 schema 版本，后续加表/加索引时 +1 并追加一个 Migration 即可 */
export const SCHEMA_VERSION = 3;

/** 内核自用插件ID（存放 device_id 等内核级 KV，不污染业务插件命名空间） */
export const CORE_PLUGIN_ID = '__core__';

/** 内核 KV：本机设备ID 的 key */
export const DEVICE_ID_KEY = 'device_id';

// ==========================================================
// 1. 建表 DDL
// ==========================================================

/**
 * 词书表。created_at / updated_at 均为毫秒时间戳。
 * total_words 记录导入时的去重后词数（用于列表页展示，不做强约束）。
 */
export const DDL_WORD_BOOKS = `
CREATE TABLE IF NOT EXISTS word_books (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  total_words INTEGER NOT NULL DEFAULT 0,
  words_per_list INTEGER NOT NULL DEFAULT 50,
  is_shuffle INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/**
 * 单词表。
 * - meanings / syllables / tags 均以 JSON 字符串落库（无损存取数组），
 *   由 repositories 层统一序列化 / 反序列化。
 * - spelling_key = spelling 归一化（去零宽字符、折叠空白、转小写），
 *   建唯一索引用于「跨词书去重 + 生词池按拼写查词」。
 * - spelling 本身也单独建索引（满足查词/前缀检索需求）。
 */
export const DDL_WORDS = `
CREATE TABLE IF NOT EXISTS words (
  id TEXT PRIMARY KEY NOT NULL,
  spelling TEXT NOT NULL,
  spelling_key TEXT NOT NULL,
  phonetic_us TEXT,
  phonetic_uk TEXT,
  meanings TEXT NOT NULL DEFAULT '[]',
  syllables TEXT,
  root_affix TEXT,
  tags TEXT,
  updated_at INTEGER NOT NULL
);
`;

export const IDX_WORDS_SPELLING = `
CREATE INDEX IF NOT EXISTS idx_words_spelling ON words (spelling);
`;

export const IDX_WORDS_SPELLING_KEY = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_words_spelling_key ON words (spelling_key);
`;

export const IDX_WORDS_UPDATED_AT = `
CREATE INDEX IF NOT EXISTS idx_words_updated_at ON words (updated_at);
`;

/**
 * List 表。word_ids / completed_review_stages 均为 JSON 数组字符串。
 * 不设外键：跨设备增量同步时可能出现「List 先于词书落地」的乱序合并，
 * 由 repositories 层保证引用完整性，DB 层保持最大容错。
 */
export const DDL_STUDY_LISTS = `
CREATE TABLE IF NOT EXISTS study_lists (
  id TEXT PRIMARY KEY NOT NULL,
  book_id TEXT NOT NULL,
  list_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  word_ids TEXT NOT NULL DEFAULT '[]',
  first_studied_date TEXT,
  completed_review_stages TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
`;

export const IDX_STUDY_LISTS_BOOK = `
CREATE INDEX IF NOT EXISTS idx_study_lists_book ON study_lists (book_id, list_index);
`;

export const IDX_STUDY_LISTS_UPDATED_AT = `
CREATE INDEX IF NOT EXISTS idx_study_lists_updated_at ON study_lists (updated_at);
`;

/**
 * 艾宾浩斯学习进度表（一词一行的 LWW 记录）。
 * next_review_date 为 "YYYY-MM-DD" 文本（ISO 字典序 == 时间序，可直接比较），
 * 熟词为 NULL，故对 next_review_date 建索引以支撑「今日到期复习」查询。
 */
export const DDL_WORD_PROGRESS = `
CREATE TABLE IF NOT EXISTS word_progress (
  word_id TEXT PRIMARY KEY NOT NULL,
  color_tag TEXT NOT NULL DEFAULT 'unlearned',
  in_vocab_notebook INTEGER NOT NULL DEFAULT 0,
  ebbinghaus_stage INTEGER NOT NULL DEFAULT 0,
  next_review_date TEXT,
  total_review_count INTEGER NOT NULL DEFAULT 0,
  wrong_count INTEGER NOT NULL DEFAULT 0,
  spelling_wrong_count INTEGER NOT NULL DEFAULT 0,
  last_studied_at INTEGER NOT NULL DEFAULT 0,
  last_practice_mode TEXT,
  device_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const IDX_PROGRESS_NEXT_REVIEW_DATE = `
CREATE INDEX IF NOT EXISTS idx_word_progress_next_review ON word_progress (next_review_date);
`;

export const IDX_PROGRESS_COLOR_TAG = `
CREATE INDEX IF NOT EXISTS idx_word_progress_color_tag ON word_progress (color_tag);
`;

export const IDX_PROGRESS_NOTEBOOK = `
CREATE INDEX IF NOT EXISTS idx_word_progress_notebook ON word_progress (in_vocab_notebook);
`;

export const IDX_PROGRESS_UPDATED_AT = `
CREATE INDEX IF NOT EXISTS idx_word_progress_updated_at ON word_progress (updated_at);
`;

/**
 * 「明日 / 指定日额外待背单词池」—— 用户定制核心表。
 * 不受词书与每日固定新词数限制；同一单词同一天只保留一条（唯一索引兜底），
 * 重复点「加入明日必背」走 ON CONFLICT 合并，不产生重复条目。
 */
export const DDL_EXTRA_SCHEDULED_WORDS = `
CREATE TABLE IF NOT EXISTS extra_scheduled_words (
  id TEXT PRIMARY KEY NOT NULL,
  word_id TEXT NOT NULL,
  target_date TEXT NOT NULL,
  source TEXT NOT NULL,
  context_sentence TEXT,
  context_translation TEXT,
  is_consumed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const IDX_EXTRA_TARGET_DATE = `
CREATE INDEX IF NOT EXISTS idx_extra_scheduled_words_target_date ON extra_scheduled_words (target_date);
`;

export const IDX_EXTRA_IS_CONSUMED = `
CREATE INDEX IF NOT EXISTS idx_extra_scheduled_words_is_consumed ON extra_scheduled_words (is_consumed);
`;

export const IDX_EXTRA_WORD_DATE_UNIQUE = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_extra_scheduled_words_word_date ON extra_scheduled_words (word_id, target_date);
`;

export const IDX_EXTRA_UPDATED_AT = `
CREATE INDEX IF NOT EXISTS idx_extra_scheduled_words_updated_at ON extra_scheduled_words (updated_at);
`;

/**
 * 插件无损 KV 表（主键 = (plugin_id, key)）。
 * value 一律以 JSON 文本存储：字符串 / 数字 / 布尔 / 数组 / 对象全部无损往返。
 * 未来任何插件（AI妙记缓存、i+1 例句缓存、Miraa 字幕笔记）都只能写这张表。
 */
export const DDL_PLUGIN_KV = `
CREATE TABLE IF NOT EXISTS plugin_kv (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  json_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, key)
);
`;

export const IDX_PLUGIN_KV_UPDATED_AT = `
CREATE INDEX IF NOT EXISTS idx_plugin_kv_updated_at ON plugin_kv (updated_at);
`;

/**
 * 增量同步操作日志（自增 seq 全局单调递增）。
 * 双安卓设备经 WebDAV 拉取 seq 区间，按 updated_at 做 LWW 合并。
 * table_name 统一采用契约名：extra_scheduled_words 记为 'extra_words'
 * （与 SyncRecordEnvelope['tableName'] 对齐），words 记为 'words'。
 */
export const DDL_SYNC_OPLOG = `
CREATE TABLE IF NOT EXISTS sync_oplog (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  device_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const IDX_SYNC_OPLOG_UPDATED_AT = `
CREATE INDEX IF NOT EXISTS idx_sync_oplog_updated_at ON sync_oplog (updated_at);
`;

export const IDX_SYNC_OPLOG_TABLE = `
CREATE INDEX IF NOT EXISTS idx_sync_oplog_table ON sync_oplog (table_name, updated_at);
`;

/** v1 全量建表语句（顺序敏感：先表后索引） */
export const TABLE_DDL: readonly string[] = [
  DDL_WORD_BOOKS,
  DDL_WORDS,
  IDX_WORDS_SPELLING,
  IDX_WORDS_SPELLING_KEY,
  IDX_WORDS_UPDATED_AT,
  DDL_STUDY_LISTS,
  IDX_STUDY_LISTS_BOOK,
  IDX_STUDY_LISTS_UPDATED_AT,
  DDL_WORD_PROGRESS,
  IDX_PROGRESS_NEXT_REVIEW_DATE,
  IDX_PROGRESS_COLOR_TAG,
  IDX_PROGRESS_NOTEBOOK,
  IDX_PROGRESS_UPDATED_AT,
  DDL_EXTRA_SCHEDULED_WORDS,
  IDX_EXTRA_TARGET_DATE,
  IDX_EXTRA_IS_CONSUMED,
  IDX_EXTRA_WORD_DATE_UNIQUE,
  IDX_EXTRA_UPDATED_AT,
  DDL_PLUGIN_KV,
  IDX_PLUGIN_KV_UPDATED_AT,
  DDL_SYNC_OPLOG,
  IDX_SYNC_OPLOG_UPDATED_AT,
  IDX_SYNC_OPLOG_TABLE,
];

// ==========================================================
// 2. 迁移定义（版本号单调递增，只追加、不修改历史项）
// ==========================================================

export interface Migration {
  version: number;
  statements: readonly string[];
  description?: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'v1 核心 7 表 + 全部业务索引',
    statements: TABLE_DDL,
  },
  {
    version: 2,
    description: 'v2 word_progress 新增跨词书全局不熟悉度计数 unfamiliar_count',
    statements: [
      'ALTER TABLE word_progress ADD COLUMN unfamiliar_count INTEGER NOT NULL DEFAULT 0;',
    ],
  },
  {
    version: 3,
    description: 'v3 word_progress 新增不熟度独立修改时间戳 unfamiliar_updated_at，避免普通学习操作覆盖熟悉度',
    statements: [
      'ALTER TABLE word_progress ADD COLUMN unfamiliar_updated_at INTEGER NOT NULL DEFAULT 0;',
      "UPDATE word_progress SET unfamiliar_updated_at = updated_at WHERE (unfamiliar_count > 0 OR color_tag = 'mastered_green') AND unfamiliar_updated_at = 0;",
    ],
  },
];

// ==========================================================
// 3. 行类型（DB 层原始快照，snake_case；映射由 repositories 负责）
// ==========================================================

export interface WordBookRow {
  id: string;
  title: string;
  category: string;
  total_words: number;
  words_per_list: number;
  is_shuffle: number;
  created_at: number;
  updated_at: number;
}

export interface WordRow {
  id: string;
  spelling: string;
  spelling_key: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meanings: string;
  syllables: string | null;
  root_affix: string | null;
  tags: string | null;
  updated_at: number;
}

export interface StudyListRow {
  id: string;
  book_id: string;
  list_index: number;
  title: string;
  word_ids: string;
  first_studied_date: string | null;
  completed_review_stages: string;
  updated_at: number;
}

export interface WordProgressRow {
  word_id: string;
  color_tag: string;
  in_vocab_notebook: number;
  ebbinghaus_stage: number;
  next_review_date: string | null;
  total_review_count: number;
  wrong_count: number;
  spelling_wrong_count: number;
  unfamiliar_count?: number;
  unfamiliar_updated_at?: number;
  last_studied_at: number;
  last_practice_mode: string | null;
  device_id: string;
  updated_at: number;
}

export interface ExtraScheduledWordRow {
  id: string;
  word_id: string;
  target_date: string;
  source: string;
  context_sentence: string | null;
  context_translation: string | null;
  is_consumed: number;
  created_at: number;
  updated_at: number;
}

export interface PluginKVRow {
  plugin_id: string;
  key: string;
  json_value: string;
  updated_at: number;
}

export interface SyncOpLogRow {
  seq: number;
  table_name: string;
  record_id: string;
  payload_json: string;
  is_deleted: number;
  device_id: string;
  updated_at: number;
}

// ==========================================================
// 4. 同步日志表名（与 SyncRecordEnvelope['tableName'] 对齐）
// ==========================================================

export type SyncTableName =
  | 'word_books'
  | 'words'
  | 'study_lists'
  | 'word_progress'
  | 'extra_words'
  | 'plugin_kv';

/** 物理表名 → 同步日志表名的映射（extra_scheduled_words 对外统一叫 extra_words） */
export const SYNC_TABLE_NAMES: Readonly<Record<string, SyncTableName>> = {
  word_books: 'word_books',
  words: 'words',
  study_lists: 'study_lists',
  word_progress: 'word_progress',
  extra_scheduled_words: 'extra_words',
  plugin_kv: 'plugin_kv',
};

// ==========================================================
// 5. JSON 工具（插件 KV / 数组列共用的无损序列化）
// ==========================================================

/** 安全 JSON 序列化：永不抛错，undefined / 循环引用退化为 'null' */
export function toJsonString(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json : 'null';
  } catch {
    return 'null';
  }
}

/** 安全 JSON 解析：失败返回 null */
export function parseJsonValue<T>(raw: string | null | undefined): T | null {
  if (raw === null || raw === undefined || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 安全 JSON 数组解析：非数组 / 解析失败一律返回空数组 */
export function parseJsonArray<T>(raw: string | null | undefined): T[] {
  const parsed = parseJsonValue<unknown>(raw);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

/** 毫秒时间戳（统一入口，便于测试注入） */
export function nowMs(): number {
  return Date.now();
}

// ==========================================================
// 6. 单例连接 + 初始化迁移
// ==========================================================

type Database = SQLite.SQLiteDatabase;

let connectionPromise: Promise<Database> | null = null;
let initializationPromise: Promise<Database> | null = null;
let cachedDeviceId: string | null = null;

/** 低层连接：只负责打开 + PRAGMA，不做迁移（迁移需要连接自身，避免递归） */
export function openConnection(): Promise<Database> {
  if (connectionPromise === null) {
    connectionPromise = SQLite.openDatabaseAsync(DATABASE_NAME)
      .then(async (db) => {
        if (Platform.OS !== 'web') {
          await db.execAsync('PRAGMA journal_mode = WAL;');
          await db.execAsync('PRAGMA synchronous = NORMAL;');
        }
        return db;
      })
      .catch((error: unknown) => {
        connectionPromise = null;
        throw error;
      });
  }
  return connectionPromise;
}

/** 对外统一入口：已建表、已迁移、device_id 已就绪的连接 */
export function getDatabase(): Promise<Database> {
  return initDatabase();
}

/** 初始化（幂等）：建表迁移 + 设备ID 落盘 */
export function initDatabase(): Promise<Database> {
  if (initializationPromise === null) {
    initializationPromise = (async () => {
      const db = await openConnection();
      await runMigrations(db);
      await ensureDeviceId(db);
      return db;
    })().catch((error: unknown) => {
      initializationPromise = null;
      throw error;
    });
  }
  return initializationPromise;
}

/** 读取 PRAGMA user_version */
export async function readUserVersion(db: Database): Promise<number> {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
  if (!row || typeof row.user_version !== 'number') return 0;
  return row.user_version;
}

/** 按版本号执行未落地的迁移，返回执行后的版本号 */
export async function runMigrations(db: Database): Promise<number> {
  let current = await readUserVersion(db);
  const pending = MIGRATIONS.filter((migration) => migration.version > current).sort(
    (a, b) => a.version - b.version
  );

  for (const migration of pending) {
    const script = migration.statements.join(String.fromCharCode(10));
    const version = Math.floor(migration.version);
    if (Platform.OS === 'web') {
      await db.withTransactionAsync(async () => {
        await db.execAsync(script);
        await db.execAsync('PRAGMA user_version = ' + String(version) + ';');
      });
    } else {
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.execAsync(script);
        await txn.execAsync('PRAGMA user_version = ' + String(version) + ';');
      });
    }
    current = migration.version;
  }

  if (current < SCHEMA_VERSION) {
    throw new Error(
      '[schema] 数据库版本落后：当前 ' + String(current) + '，期望 ' + String(SCHEMA_VERSION)
    );
  }
  return current;
}

let transactionQueue: Promise<unknown> = Promise.resolve();

/**
 * 在独占事务内执行任务（全局 Promise 互斥队列 + SQLite 独占事务双重保护）：
 * 即使列表页连续毫秒级快速点击标记多个单词，所有写事务也会严格按 FIFO 顺序排队落盘，
 * 彻底杜绝并发调用 withExclusiveTransactionAsync 引发的 database is locked 竞态报错。
 */
export async function withExclusiveTransaction<T>(
  task: (db: Database) => Promise<T>
): Promise<T> {
  const run = async (): Promise<T> => {
    const db = await initDatabase();
    let result: T | undefined;
    let finished = false;
    if (Platform.OS === 'web') {
      await db.withTransactionAsync(async () => {
        result = await task(db);
        finished = true;
      });
    } else {
      await db.withExclusiveTransactionAsync(async (txn) => {
        result = await task(txn);
        finished = true;
      });
    }
    if (!finished) {
      throw new Error('[schema] 事务未正常完成。');
    }
    return result as T;
  };

  const next = transactionQueue.then(run, run);
  transactionQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

// ==========================================================
// 7. 设备ID（双安卓 LWW 合并的区分依据）
// ==========================================================

function createDeviceId(): string {
  const stamp = Date.now().toString(36);
  const partA = Math.floor(Math.random() * 0x100000000).toString(36);
  const partB = Math.floor(Math.random() * 0x100000000).toString(36);
  return 'dev_' + stamp + '_' + partA + partB;
}

async function ensureDeviceId(db: Database): Promise<string> {
  if (cachedDeviceId !== null) return cachedDeviceId;

  const existing = await db.getFirstAsync<{ json_value: string }>(
    'SELECT json_value FROM plugin_kv WHERE plugin_id = ? AND key = ?;',
    [CORE_PLUGIN_ID, DEVICE_ID_KEY]
  );
  if (existing) {
    const parsed = parseJsonValue<unknown>(existing.json_value);
    if (typeof parsed === 'string' && parsed.trim().length > 0) {
      cachedDeviceId = parsed;
      return parsed;
    }
  }

  const fresh = createDeviceId();
  await db.runAsync(
    'INSERT INTO plugin_kv (plugin_id, key, json_value, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(plugin_id, key) DO UPDATE SET json_value = excluded.json_value, updated_at = excluded.updated_at;',
    [CORE_PLUGIN_ID, DEVICE_ID_KEY, toJsonString(fresh), nowMs()]
  );
  cachedDeviceId = fresh;
  return fresh;
}

/** 当前安卓设备的稳定ID（首次调用自动生成并落盘） */
export async function getDeviceId(): Promise<string> {
  const db = await initDatabase();
  return ensureDeviceId(db);
}

/** 同步缓存里的设备ID（未初始化时为 null），供同步层同步读取 */
export function getCachedDeviceId(): string | null {
  return cachedDeviceId;
}

/** 手动指定设备ID（换机恢复 / 单元测试用） */
export async function setDeviceId(deviceId: string): Promise<void> {
  const trimmed = deviceId.trim();
  if (trimmed.length === 0) {
    throw new Error('[schema] setDeviceId: 设备ID不能为空。');
  }
  const db = await initDatabase();
  const stamp = nowMs();
  await db.runAsync(
    'INSERT INTO plugin_kv (plugin_id, key, json_value, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(plugin_id, key) DO UPDATE SET json_value = excluded.json_value, updated_at = excluded.updated_at;',
    [CORE_PLUGIN_ID, DEVICE_ID_KEY, toJsonString(trimmed), stamp]
  );
  cachedDeviceId = trimmed;
}

// ==========================================================
// 8. 同步增量日志写入器（所有写操作的最后一步）
// ==========================================================

export interface SyncOpEntry {
  /** 同步日志表名（见 SyncTableName） */
  tableName: SyncTableName;
  /** 记录主键；plugin_kv 用 'pluginId::key' */
  recordId: string;
  /** 记录全量快照（LWW 合并时可直接覆盖） */
  payload: unknown;
  /** 逻辑删除标记 */
  isDeleted?: boolean;
  deviceId: string;
  updatedAt: number;
}

/**
 * 追加一条增量同步日志。
 * 必须与业务写入处于同一事务内，保证「数据改了但没进同步队列」永不发生。
 */
export async function appendSyncOp(db: Database, entry: SyncOpEntry): Promise<void> {
  await db.runAsync(
    'INSERT INTO sync_oplog (table_name, record_id, payload_json, is_deleted, device_id, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?);',
    [
      entry.tableName,
      entry.recordId,
      toJsonString(entry.payload),
      entry.isDeleted === true ? 1 : 0,
      entry.deviceId,
      entry.updatedAt,
    ]
  );
}

/** 读取某个 seq 之后的同步日志（供 ISyncAdapter 推送） */
export async function listSyncOpsSince(sinceSeq: number, limit = 500): Promise<SyncOpLogRow[]> {
  const db = await initDatabase();
  return db.getAllAsync<SyncOpLogRow>(
    'SELECT * FROM sync_oplog WHERE seq > ? ORDER BY seq ASC LIMIT ?;',
    [sinceSeq, limit]
  );
}

/** 同步日志水位（当前最大 seq） */
export async function getSyncOpWatermark(): Promise<number> {
  const db = await initDatabase();
  const row = await db.getFirstAsync<{ max_seq: number | null }>(
    'SELECT MAX(seq) AS max_seq FROM sync_oplog;'
  );
  return row && typeof row.max_seq === 'number' ? row.max_seq : 0;
}

/** 清理 sinceSeq 之前「已推送」的日志（防止 oplog 无限膨胀） */
export async function pruneSyncOps(sinceSeq: number): Promise<void> {
  const db = await initDatabase();
  await db.runAsync('DELETE FROM sync_oplog WHERE seq <= ?;', [sinceSeq]);
}
