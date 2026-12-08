/**
 * 插件 · ext-dictionary · 文件 ⑥ —— src/features/ext-dictionary/dictCache.ts
 * --------------------------------------------------------
 * 词典详情永久缓存（plugin_kv，命名空间 ext-dictionary）。
 * 命中缓存 = 0.01 秒瞬开；写入自动 updatedAt + sync_oplog（双安卓 LWW 合并）。
 * 结构损坏的缓存直接丢弃，绝不让脏数据把面板搞崩。
 */

import { PluginKVStore } from '@core/database/PluginKVStore';

import { normalizeEntry } from './entryOps';
import type { DictEntry } from './types';

/** 本插件在 plugin_kv 里的命名空间 */
export const DICTIONARY_PLUGIN_ID = 'ext-dictionary';

const ENTRY_KEY_PREFIX = 'entry::';

function entryKeyOf(key: string): string {
  return ENTRY_KEY_PREFIX + key;
}

export async function readCachedEntry(key: string): Promise<DictEntry | null> {
  try {
    const raw = await PluginKVStore.get<unknown>(DICTIONARY_PLUGIN_ID, entryKeyOf(key));
    if (raw === null) return null;
    return normalizeEntry(raw, key, key);
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 读取词典缓存失败：', key, error);
    return null;
  }
}

export async function writeCachedEntry(entry: DictEntry): Promise<void> {
  try {
    await PluginKVStore.set(DICTIONARY_PLUGIN_ID, entryKeyOf(entry.key), entry);
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 写入词典缓存失败：', entry.key, error);
  }
}

/** 已缓存词条数 */
export async function countCachedEntries(): Promise<number> {
  try {
    const keys = await PluginKVStore.keys(DICTIONARY_PLUGIN_ID);
    return keys.filter((key) => key.startsWith(ENTRY_KEY_PREFIX)).length;
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 统计缓存失败：', error);
    return 0;
  }
}

/** 清空全部词典详情缓存（保留离线包），返回实际删除条数 */
export async function clearDictionaryCache(): Promise<number> {
  let removed = 0;
  try {
    const keys = await PluginKVStore.keys(DICTIONARY_PLUGIN_ID);
    for (const key of keys) {
      if (!key.startsWith(ENTRY_KEY_PREFIX)) continue;
      const existed = await PluginKVStore.remove(DICTIONARY_PLUGIN_ID, key);
      if (existed) removed += 1;
    }
  } catch (error: unknown) {
    console.warn('[ext-dictionary] 清空缓存失败：', error);
  }
  return removed;
}
