/**
 * src/core/database/excelWordbookImporter.ts
 * --------------------------------------------------------
 * Parro v3.02 Excel (.xlsx) / CSV / TXT 词书本地离线导入器：
 *   - 零第三方依赖：复用项目内置 inflateRaw 纯 TS 解压 .xlsx ZIP 归档
 *   - 严格支持「第一列 = 单词拼写，第二列 = 中文释义（可填可不填）」
 *   - 第二列留空时，自动从本地 8,000+ 词全量 SQLite 词库补全简易释义与音标
 *   - 兼容 Android / iOS (expo-file-system) 与 Web (File / fetch arrayBuffer)
 */

import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { Platform } from 'react-native';

import { inflateRaw } from '../../features/ext-miraa-studio/inflate';
import { utf8Decode } from '../../features/ext-miraa-studio/textUtils';
import type { WordMeaning } from '../contracts/types';
import {
  getWordsByIds,
  importParsedWordBook,
  normalizeSpellingKey,
  wordIdForSpelling,
  type ParsedWordBook,
  type ParsedWordEntry,
  type WordImportResult,
} from './repositories';

const HEADER_TOKENS = new Set<string>([
  'word',
  'words',
  'spelling',
  'term',
  'english',
  'vocabulary',
  'no',
  'no.',
  'id',
  'index',
  '单词',
  '词汇',
  '词条',
  '生词',
  '英文',
  '序号',
  '编号',
]);

const POS_PATTERN = /^([a-zA-Z]{1,8}\.)\s*/;
const MEANING_SPLIT = /[;；]|[,，](?=\s*[a-zA-Z]{1,8}\.)/g;

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9A-Fa-f]+);/g, (_all, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function bytesToLatin1(bytes: Uint8Array): string {
  const parts: string[] = [];
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK))));
  }
  return parts.join('');
}

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)) +
    bytes[offset + 3] * 0x1000000
  );
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localHeaderOffset: number;
}

function readZipEntries(bytes: Uint8Array): ZipEntry[] {
  const minPos = Math.max(0, bytes.length - 65557);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= minPos; i -= 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error('文件不是有效的 .xlsx 表格（ZIP 中央目录缺失）');
  }

  const entryCount = readU16(bytes, eocd + 10);
  let cursor = readU32(bytes, eocd + 16);
  const entries: ZipEntry[] = [];
  const latin1 = bytesToLatin1(bytes);

  for (let i = 0; i < entryCount; i += 1) {
    if (
      bytes[cursor] !== 0x50 ||
      bytes[cursor + 1] !== 0x4b ||
      bytes[cursor + 2] !== 0x01 ||
      bytes[cursor + 3] !== 0x02
    ) {
      break;
    }
    const method = readU16(bytes, cursor + 10);
    const compressedSize = readU32(bytes, cursor + 20);
    const nameLen = readU16(bytes, cursor + 28);
    const extraLen = readU16(bytes, cursor + 30);
    const commentLen = readU16(bytes, cursor + 32);
    const localHeaderOffset = readU32(bytes, cursor + 42);
    const name = latin1.slice(cursor + 46, cursor + 46 + nameLen);
    entries.push({ name, method, compressedSize, localHeaderOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntryData(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  const offset = entry.localHeaderOffset;
  if (
    bytes[offset] !== 0x50 ||
    bytes[offset + 1] !== 0x4b ||
    bytes[offset + 2] !== 0x03 ||
    bytes[offset + 3] !== 0x04
  ) {
    throw new Error('xlsx 归档局部文件头损坏：' + entry.name);
  }
  const nameLen = readU16(bytes, offset + 26);
  const extraLen = readU16(bytes, offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  const raw = bytes.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return inflateRaw(raw);
  throw new Error('不支持的 xlsx 压缩方式：' + String(entry.method));
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/\d+/g, '').toUpperCase();
  if (!letters) return -1;
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function extractXmlTextRuns(fragment: string): string {
  const parts: string[] = [];
  const regex = /<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi;
  let match: RegExpExecArray | null = regex.exec(fragment);
  while (match !== null) {
    parts.push(decodeXmlEntities(match[1]));
    match = regex.exec(fragment);
  }
  return parts.join('');
}

function parseSharedStringsXml(xml: string): string[] {
  const result: string[] = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let match: RegExpExecArray | null = siRegex.exec(xml);
  while (match !== null) {
    result.push(extractXmlTextRuns(match[1]));
    match = siRegex.exec(xml);
  }
  return result;
}

/** 解析 .xlsx 字节流，返回第一张工作表的二维文本矩阵（按列号精确对齐，空列保留空串） */
export function parseXlsxRows(bytes: Uint8Array): string[][] {
  const entries = readZipEntries(bytes);
  const sharedEntry = entries.find((e) => e.name.toLowerCase() === 'xl/sharedstrings.xml');
  const sharedStrings = sharedEntry
    ? parseSharedStringsXml(utf8Decode(readZipEntryData(bytes, sharedEntry)))
    : [];

  const sheetEntries = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const targetSheet = sheetEntries[0];
  if (!targetSheet) {
    throw new Error('xlsx 中未找到工作表（xl/worksheets/sheet1.xml）');
  }

  const sheetXml = utf8Decode(readZipEntryData(bytes, targetSheet));
  const rows: string[][] = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rowMatch: RegExpExecArray | null = rowRegex.exec(sheetXml);

  while (rowMatch !== null) {
    const rowBody = rowMatch[1];
    const cells: string[] = [];
    const cellRegex = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cellMatch: RegExpExecArray | null = cellRegex.exec(rowBody);
    let fallbackCol = 0;

    while (cellMatch !== null) {
      const attrs = cellMatch[1] ?? '';
      const inner = cellMatch[2] ?? '';

      const refMatch = attrs.match(/\br="([^"]+)"/i);
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : fallbackCol;
      fallbackCol = colIdx >= 0 ? colIdx + 1 : fallbackCol + 1;

      const typeMatch = attrs.match(/\bt="([^"]+)"/i);
      const cellType = typeMatch ? typeMatch[1] : '';

      let value = '';
      if (cellType === 's') {
        const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/i);
        const idx = vMatch ? Number.parseInt(vMatch[1].trim(), 10) : -1;
        value = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
      } else if (cellType === 'inlineStr') {
        value = extractXmlTextRuns(inner);
      } else {
        const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/i);
        value = vMatch ? decodeXmlEntities(vMatch[1]) : '';
      }

      if (colIdx >= 0) {
        while (cells.length <= colIdx) cells.push('');
        cells[colIdx] = value.trim();
      }
      cellMatch = cellRegex.exec(rowBody);
    }

    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
    rowMatch = rowRegex.exec(sheetXml);
  }

  return rows;
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (ch === '"') {
      if (inQuotes && line.charAt(i + 1) === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/** 解析 CSV / TSV / TXT 文本为二维行数组 */
export function parseDelimitedRows(rawText: string): string[][] {
  const normalized = (rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText).replace(
    /\r\n?/g,
    '\n'
  );
  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^(#|\/\/)/.test(l));

  if (lines.length === 0) return [];
  const sample = lines.slice(0, 10);
  const tabHits = sample.filter((l) => l.includes('\t')).length;
  const commaHits = sample.filter((l) => l.includes(',')).length;

  return lines.map((line) => {
    if (tabHits > 0 && tabHits >= commaHits) {
      return line.split('\t').map((c) => c.trim());
    }
    if (commaHits > 0) {
      return splitCsvLine(line);
    }
    // 纯文本「word 释义」或单列「word」
    const m = line.match(/^([A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2})\s+(.+)$/);
    if (m) return [m[1].trim(), m[2].trim()];
    return [line];
  });
}

function isValidEnglishWord(value: string): boolean {
  const s = value.trim();
  if (s.length < 1 || s.length > 64) return false;
  return /^[A-Za-z][A-Za-z'’\-\s]*$/.test(s);
}

function splitMeaningText(raw: string): WordMeaning[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  const segments = cleaned
    .split(MEANING_SPLIT)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const result: WordMeaning[] = [];
  for (const seg of segments) {
    const posMatch = seg.match(POS_PATTERN);
    if (posMatch) {
      const pos = posMatch[1];
      const zh = seg.slice(posMatch[0].length).trim();
      if (zh.length > 0) result.push({ pos, zh });
    } else {
      result.push({ pos: '', zh: seg });
    }
  }
  return result;
}

/**
 * 将表格二维行转为 ParsedWordBook：
 *   - 第一列为单词，第二列为意思（可填可不填；不填则 meanings 为空数组，入库时自动复用内置词库精简释义）
 */
export function buildParsedBookFromRows(
  rows: readonly string[][],
  options: { title: string; wordsPerList?: number }
): {
  parsed: ParsedWordBook;
  blankMeaningWordIds: string[];
} {
  const entries: ParsedWordEntry[] = [];
  const blankMeaningWordIds: string[] = [];
  const seen = new Set<string>();
  let checkedHeader = false;

  for (const rawRow of rows) {
    if (rawRow.length === 0) continue;
    const c0 = (rawRow[0] ?? '').trim();
    const c1 = (rawRow[1] ?? '').trim();
    const c2 = (rawRow[2] ?? '').trim();

    if (!checkedHeader) {
      checkedHeader = true;
      if (HEADER_TOKENS.has(c0.toLowerCase())) {
        continue;
      }
    }

    // 兼容首列是纯序号（1, 2, 3...）的情况：自动取第二列为单词、第三列为释义
    let wordCell = c0;
    let meaningCell = c1;
    if (/^\d+$/.test(c0) && isValidEnglishWord(c1)) {
      wordCell = c1;
      meaningCell = c2;
    }

    // 清洗单词两端常见符号/编号
    const cleanedWord = wordCell.replace(/^\d+\s*[.)、,:：\-]\s*/, '').trim();
    if (!isValidEnglishWord(cleanedWord)) continue;

    const key = normalizeSpellingKey(cleanedWord);
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const meanings = splitMeaningText(meaningCell);
    if (meanings.length === 0) {
      blankMeaningWordIds.push(wordIdForSpelling(cleanedWord));
    }

    entries.push({
      spelling: cleanedWord,
      meanings,
      tags: ['custom'],
    });
  }

  if (entries.length === 0) {
    throw new Error('未在表格中识别到有效英文单词，请确认第一列为单词、第二列为可选释义。');
  }

  return {
    parsed: {
      title: options.title.trim() || 'Excel 导入词书',
      category: 'custom',
      wordsPerList: options.wordsPerList ?? 30,
      isShuffle: false,
      words: entries,
    },
    blankMeaningWordIds,
  };
}

async function readPickedAssetBytes(
  asset: DocumentPicker.DocumentPickerAsset
): Promise<Uint8Array> {
  if (Platform.OS === 'web') {
    const webFile = (asset as unknown as { file?: Blob }).file;
    if (webFile && typeof webFile.arrayBuffer === 'function') {
      return new Uint8Array(await webFile.arrayBuffer());
    }
    const resp = await fetch(asset.uri);
    return new Uint8Array(await resp.arrayBuffer());
  }
  const nativeFile = new File(asset.uri);
  return nativeFile.bytes();
}

export type ExcelImportOutcome =
  | { cancelled: true }
  | {
      cancelled: false;
      fileName: string;
      result: WordImportResult;
      autoFilledCount: number;
      unmatchedCount: number;
    };

/**
 * 弹出系统文件选择器并导入 .xlsx / .csv / .txt 词书：
 *   - 第一列为单词，第二列为中文意思（可留空，自动匹配内置 8,000+ 词库精简释义）
 */
export async function pickAndImportExcelWordBook(options?: {
  title?: string;
  wordsPerList?: number;
}): Promise<ExcelImportOutcome> {
  const picked = await DocumentPicker.getDocumentAsync({
    type: [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'text/csv',
      'text/comma-separated-values',
      'text/plain',
      '*/*',
    ],
    copyToCacheDirectory: true,
    multiple: false,
  });

  if (picked.canceled || !picked.assets || picked.assets.length === 0) {
    return { cancelled: true };
  }

  const asset = picked.assets[0];
  const fileName = asset.name || 'custom_words.xlsx';
  const lowerName = fileName.toLowerCase();
  const bytes = await readPickedAssetBytes(asset);

  if (bytes.length === 0) {
    throw new Error('所选文件为空，请重新选择。');
  }

  // 检查老式二进制 .xls (OLE2 复合文档魔数 D0 CF 11 E0)
  if (
    bytes.length >= 4 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0
  ) {
    throw new Error(
      '检测到旧版二进制 .xls 文件，请在 Excel / WPS 中「另存为 .xlsx 或 .csv」后再导入。'
    );
  }

  const isZipXlsx =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (lowerName.endsWith('.xlsx') || !lowerName.endsWith('.csv'));

  const rows = isZipXlsx ? parseXlsxRows(bytes) : parseDelimitedRows(utf8Decode(bytes));

  const fallbackTitle = fileName.replace(/\.(xlsx|xls|csv|tsv|txt)$/i, '').trim() || 'Excel 导入词书';
  const bookTitle = options?.title?.trim() || fallbackTitle;

  const { parsed, blankMeaningWordIds } = buildParsedBookFromRows(rows, {
    title: bookTitle,
    wordsPerList: options?.wordsPerList ?? 30,
  });

  // 统计未填写第二列释义的词中，有多少能在本地 8,000+ 内置词库中自动补全释义
  let autoFilledCount = 0;
  let unmatchedCount = 0;
  if (blankMeaningWordIds.length > 0) {
    const existingWords = await getWordsByIds(blankMeaningWordIds);
    const matchedIds = new Set(
      existingWords.filter((w) => w.meanings.length > 0).map((w) => w.id)
    );
    for (const wid of blankMeaningWordIds) {
      if (matchedIds.has(wid)) autoFilledCount += 1;
      else unmatchedCount += 1;
    }
  }

  const result = await importParsedWordBook(parsed);
  return {
    cancelled: false,
    fileName,
    result,
    autoFilledCount,
    unmatchedCount,
  };
}
