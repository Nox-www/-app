/**
 * 工单 #02 · 文件 ②  ——  src/core/database/PluginKVStore.ts
 * --------------------------------------------------------
 * 插件无损 KV 存取层（主键 = (plugin_id, key)，值统一 JSON 序列化）。
 *
 * 用途：AI 妙记缓存、i+1 例句缓存、Miraa 字幕笔记、播放进度……任何插件私有数据
 * 都只能经由本模块读写，严禁插件自行 ALTER TABLE 或新建表。
 *
 * 所有写操作都会：
 *   1) 自动刷新 updatedAt = Date.now()
 *   2) 在同一事务内追加一条 sync_oplog（table_name = 'plugin_kv'，
 *      record_id = 'pluginId::key'），供双安卓 WebDAV 增量 LWW 合并。
 */

import type { SQLiteDatabase } from 'expo-sqlite';

import {
  appendSyncOp,
  getDeviceId,
  initDatabase,
  nowMs,
  toJsonString,
  withExclusiveTransaction,
} from './schema';

/** 同步日志中的表名（与 SyncRecordEnvelope 的 tableName 对齐） */
export const PLUGIN_KV_SYNC_TABLE = 'plugin_kv' as const;

/** 复合主键在 sync_oplog.record_id 中的稳定表达形式 */
export function kvRecordId(pluginId: string, key: string): string {
  return pluginId + '::' + key;
}

function assertPluginId(pluginId: string): void {
  if (typeof pluginId !== 'string' || pluginId.trim().length === 0) {
    throw new Error('[PluginKVStore] pluginId 不能为空字符串。');
  }
}

function assertKey(key: string): void {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new Error('[PluginKVStore] key 不能为空字符串。');
  }
}

function safeParse<T>(raw: string, pluginId: string, key: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch (error: unknown) {
    console.warn('[PluginKVStore] JSON 解析失败，按 null 处理：', pluginId, key, error);
    return null;
  }
}

export async function getInTxn<T>(
  txn: SQLiteDatabase,
  pluginId: string,
  key: string
): Promise<T | null> {
  assertPluginId(pluginId);
  assertKey(key);
  const row = await txn.getFirstAsync<{ json_value: string }>(
    'SELECT json_value FROM plugin_kv WHERE plugin_id = ? AND key = ?;',
    [pluginId, key]
  );
  if (!row) return null;
  return safeParse<T>(row.json_value, pluginId, key);
}

export async function getByPrefixInTxn<T>(
  txn: SQLiteDatabase,
  pluginId: string,
  prefix: string
): Promise<Record<string, T>> {
  assertPluginId(pluginId);
  const rows = await txn.getAllAsync<{ key: string; json_value: string }>(
    'SELECT key, json_value FROM plugin_kv WHERE plugin_id = ? AND key >= ? AND key < ? ORDER BY key ASC;',
    [pluginId, prefix, prefix + '\uffff']
  );
  const result: Record<string, T> = {};
  for (const row of rows) {
    if (!row.key.startsWith(prefix)) continue;
    const parsed = safeParse<T>(row.json_value, pluginId, row.key);
    if (parsed === null) continue;
    result[row.key] = parsed;
  }
  return result;
}

export async function getByPrefix<T>(
  pluginId: string,
  prefix: string
): Promise<Record<string, T>> {
  assertPluginId(pluginId);
  const db = await initDatabase();
  return getByPrefixInTxn<T>(db, pluginId, prefix);
}

export async function setInTxn<T>(
  txn: SQLiteDatabase,
  pluginId: string,
  key: string,
  value: T,
  options?: { deviceId?: string; updatedAt?: number }
): Promise<void> {
  assertPluginId(pluginId);
  assertKey(key);
  const deviceId = options?.deviceId ?? (await getDeviceId());
  const updatedAt = options?.updatedAt ?? nowMs();
  const jsonValue = toJsonString(value);
  await txn.runAsync(
    'INSERT INTO plugin_kv (plugin_id, key, json_value, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(plugin_id, key) DO UPDATE SET json_value = excluded.json_value, updated_at = excluded.updated_at;',
    [pluginId, key, jsonValue, updatedAt]
  );
  await appendSyncOp(txn, {
    tableName: PLUGIN_KV_SYNC_TABLE,
    recordId: kvRecordId(pluginId, key),
    payload: {
      pluginId,
      key,
      value: safeParse<unknown>(jsonValue, pluginId, key),
      updatedAt,
    },
    isDeleted: false,
    deviceId,
    updatedAt,
  });
}

/**
 * 读取一个插件的某个 key。
 * - 不存在返回 null；存储内容损坏时返回 null 并打印警告，永不抛错（防崩）。
 * - 因此业务层无需 try/catch 即可安全使用。
 */
export async function get<T>(pluginId: string, key: string): Promise<T | null> {
  assertPluginId(pluginId);
  assertKey(key);
  const db = await initDatabase();
  return getInTxn<T>(db, pluginId, key);
}

/**
 * 写入一个插件的某个 key（存在即覆盖），并同步一条 sync_oplog。
 * value 可以是任意可 JSON 化的数据：对象 / 数组 / 字符串 / 数字 / 布尔。
 */
export async function set<T>(pluginId: string, key: string, value: T): Promise<void> {
  assertPluginId(pluginId);
  assertKey(key);
  const deviceId = await getDeviceId();
  const updatedAt = nowMs();
  const jsonValue = toJsonString(value);
  await upsertEntry(pluginId, key, jsonValue, updatedAt, deviceId);
}

async function upsertEntry(
  pluginId: string,
  key: string,
  jsonValue: string,
  updatedAt: number,
  deviceId: string
): Promise<void> {
  await withExclusiveTransaction(async (txn) => {
    await txn.runAsync(
      'INSERT INTO plugin_kv (plugin_id, key, json_value, updated_at) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(plugin_id, key) DO UPDATE SET json_value = excluded.json_value, updated_at = excluded.updated_at;',
      [pluginId, key, jsonValue, updatedAt]
    );
    await appendSyncOp(txn, {
      tableName: PLUGIN_KV_SYNC_TABLE,
      recordId: kvRecordId(pluginId, key),
      payload: {
        pluginId,
        key,
        value: safeParse<unknown>(jsonValue, pluginId, key),
        updatedAt,
      },
      isDeleted: false,
      deviceId,
      updatedAt,
    });
  });
}

/**
 * 批量写入同一插件下的多个 key（单事务，原子生效）。
 * 常用于：AI 一次性预生成 30 个词的妙记缓存后整批落库。
 */
export async function setMany(
  pluginId: string,
  entries: Readonly<Record<string, unknown>>
): Promise<void> {
  assertPluginId(pluginId);
  const keys = Object.keys(entries);
  if (keys.length === 0) return;

  const deviceId = await getDeviceId();
  const updatedAt = nowMs();

  await withExclusiveTransaction(async (txn) => {
    for (const key of keys) {
      assertKey(key);
      const jsonValue = toJsonString(entries[key]);
      await txn.runAsync(
        'INSERT INTO plugin_kv (plugin_id, key, json_value, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(plugin_id, key) DO UPDATE SET json_value = excluded.json_value, updated_at = excluded.updated_at;',
        [pluginId, key, jsonValue, updatedAt]
      );
      await appendSyncOp(txn, {
        tableName: PLUGIN_KV_SYNC_TABLE,
        recordId: kvRecordId(pluginId, key),
        payload: {
          pluginId,
          key,
          value: safeParse<unknown>(jsonValue, pluginId, key),
          updatedAt,
        },
        isDeleted: false,
        deviceId,
        updatedAt,
      });
    }
  });
}

/** 删除一个 key；返回是否真的存在过 */
export async function remove(pluginId: string, key: string): Promise<boolean> {
  assertPluginId(pluginId);
  assertKey(key);
  const deviceId = await getDeviceId();
  const updatedAt = nowMs();

  let existed = false;
  await withExclusiveTransaction(async (txn) => {
    const row = await txn.getFirstAsync<{ json_value: string }>(
      'SELECT json_value FROM plugin_kv WHERE plugin_id = ? AND key = ?;',
      [pluginId, key]
    );
    if (!row) return;
    existed = true;
    await txn.runAsync('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?;', [pluginId, key]);
    await appendSyncOp(txn, {
      tableName: PLUGIN_KV_SYNC_TABLE,
      recordId: kvRecordId(pluginId, key),
      payload: { pluginId, key, deleted: true, updatedAt },
      isDeleted: true,
      deviceId,
      updatedAt,
    });
  });
  return existed;
}

/** 清空某个插件的全部 KV（单事务 + 逐条删除日志） */
export async function clear(pluginId: string): Promise<number> {
  assertPluginId(pluginId);
  const deviceId = await getDeviceId();
  const updatedAt = nowMs();

  let removed = 0;
  await withExclusiveTransaction(async (txn) => {
    const rows = await txn.getAllAsync<{ key: string }>(
      'SELECT key FROM plugin_kv WHERE plugin_id = ?;',
      [pluginId]
    );
    for (const row of rows) {
      await txn.runAsync('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?;', [pluginId, row.key]);
      await appendSyncOp(txn, {
        tableName: PLUGIN_KV_SYNC_TABLE,
        recordId: kvRecordId(pluginId, row.key),
        payload: { pluginId, key: row.key, deleted: true, updatedAt },
        isDeleted: true,
        deviceId,
        updatedAt,
      });
      removed += 1;
    }
  });
  return removed;
}

/** 是否存在某个 key（不看值） */
export async function has(pluginId: string, key: string): Promise<boolean> {
  assertPluginId(pluginId);
  assertKey(key);
  const db = await initDatabase();
  const row = await db.getFirstAsync<{ key: string }>(
    'SELECT key FROM plugin_kv WHERE plugin_id = ? AND key = ?;',
    [pluginId, key]
  );
  return row !== null;
}

/** 列出某个插件已写入的全部 key（按 key 升序） */
export async function keys(pluginId: string): Promise<string[]> {
  assertPluginId(pluginId);
  const db = await initDatabase();
  const rows = await db.getAllAsync<{ key: string }>(
    'SELECT key FROM plugin_kv WHERE plugin_id = ? ORDER BY key ASC;',
    [pluginId]
  );
  return rows.map((row) => row.key);
}

/** 取出某个插件全部 KV 为普通对象（值已反序列化，损坏项跳过） */
export async function getAll(pluginId: string): Promise<Record<string, unknown>> {
  assertPluginId(pluginId);
  const db = await initDatabase();
  const rows = await db.getAllAsync<{ key: string; json_value: string }>(
    'SELECT key, json_value FROM plugin_kv WHERE plugin_id = ? ORDER BY key ASC;',
    [pluginId]
  );
  const result: Record<string, unknown> = {};
  for (const row of rows) {
    const parsed = safeParse<unknown>(row.json_value, pluginId, row.key);
    if (parsed === null) continue;
    result[row.key] = parsed;
  }
  return result;
}

/**
 * 命名空间对象：插件里 import { PluginKVStore } from '../core/database/PluginKVStore'
 * 然后 PluginKVStore.get<CacheShape>(this.id, wordId) 即可。
 */
export const PluginKVStore = {
  get,
  getInTxn,
  getByPrefix,
  getByPrefixInTxn,
  set,
  setInTxn,
  setMany,
  remove,
  clear,
  has,
  keys,
  getAll,
} as const;

export default PluginKVStore;
