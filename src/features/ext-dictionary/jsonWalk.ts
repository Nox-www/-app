/**
 * 插件 · ext-dictionary · 文件 ② —— src/features/ext-dictionary/jsonWalk.ts
 * --------------------------------------------------------
 * 防御式 JSON 读取工具：在线词典接口的字段层级会随版本漂移，
 * 这里全部用 unknown + 类型守卫，绝不用 any，遇到脏数据直接跳过而不是抛错。
 */

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as JsonRecord;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** 读取 record[key]（key 可为 "a.b.c" 形式的多级路径） */
export function readPath(root: unknown, path: string): unknown {
  const segments = path.split('.');
  let cursor: unknown = root;
  for (const segment of segments) {
    const record = asRecord(cursor);
    if (record === null) return undefined;
    cursor = record[segment];
  }
  return cursor;
}

export function readStringAt(root: unknown, path: string): string | null {
  return asString(readPath(root, path));
}

/** 读取「字符串或字符串数组」为 string[]（过滤空串） */
export function readStringList(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  const result: string[] = [];
  for (const item of asArray(value)) {
    const text = asString(item);
    if (text !== null) result.push(text);
  }
  return result;
}

/** 深度优先收集所有名为 key 的值（无论嵌套层级），用于字段位置漂移的兜底 */
export function deepCollect(root: unknown, key: string, maxDepth = 14): unknown[] {
  const result: unknown[] = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > maxDepth || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const record = node as JsonRecord;
    for (const entryKey of Object.keys(record)) {
      const value = record[entryKey];
      if (entryKey === key) result.push(value);
      walk(value, depth + 1);
    }
  };
  walk(root, 0);
  return result;
}

/** 去掉 <b> / <i> / <br> 等标签并解码常见实体，保留换行 */
export function stripHtml(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** "adj. 短暂的" -> { pos: 'adj.', zh: '短暂的' } */
export function splitPosLine(raw: string): { pos: string; zh: string } {
  const text = raw.trim();
  const match = /^([a-zA-Z]{1,8}\.)\s*(.*)$/.exec(text);
  if (match === null) return { pos: '', zh: text };
  const zh = match[2].trim();
  return { pos: match[1], zh: zh.length > 0 ? zh : text };
}

/** 数组去重（按 keyOf 生成的字符串键） */
export function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}
