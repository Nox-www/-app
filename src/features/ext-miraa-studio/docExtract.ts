/**
 * 插件 · ext-miraa-studio · 文件 ⑤ —— src/features/ext-miraa-studio/docExtract.ts
 * --------------------------------------------------------
 * PDF / Word(.docx) / TXT 纯本地文本提取（零第三方依赖，Expo Go 可用）：
 *   - TXT  : expo-file-system File.text()
 *   - DOCX : 手写 zip 中央目录解析 + inflate + word/document.xml 段落提取
 *   - PDF  : 扫描内容流（FlateDecode 用纯 TS zlib 解压）+ Tj/TJ 文本算子解析
 * 扫描件 / CID 特殊编码 PDF 提取不到正文时明确报错，引导走「图片 OCR」通道。
 */

import { File } from 'expo-file-system';

import { inflateRaw, zlibInflate } from './inflate';
import { cleanArticleText, utf8Decode } from './textUtils';

export type DocSourceKind = 'pdf' | 'docx' | 'plain_text';

export interface ExtractedDoc {
  text: string;
  sourceType: DocSourceKind;
}

// ==========================================================
// 0. 通用小工具
// ==========================================================

/** 字节 -> latin1 字符串（PDF 结构扫描 / zip 名字比较用，分块防调用栈溢出） */
function bytesToLatin1(bytes: Uint8Array): string {
  const parts: string[] = [];
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK))));
  }
  return parts.join('');
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9A-Fa-f]+);/g, (_all, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** UTF-16BE 解码（PDF 中带 FEFF BOM 的文本串） */
function utf16beDecode(bytes: Uint8Array, start: number): string {
  const parts: string[] = [];
  for (let i = start; i + 1 < bytes.length; i += 2) {
    parts.push(String.fromCharCode((bytes[i] << 8) | bytes[i + 1]));
  }
  return parts.join('');
}

// ==========================================================
// 1. DOCX：zip 解析 + document.xml 提取
// ==========================================================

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

/** 解析 zip 中央目录，返回全部条目 */
function readZipEntries(bytes: Uint8Array): ZipEntry[] {
  // 从尾部向前找 EOCD 签名 0x06054b50（最多回看 64KB + 22）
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
  if (eocd < 0) throw new Error('[docExtract] 不是有效的 zip/docx 文件（找不到中央目录）');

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
    throw new Error('[docExtract] zip 本地文件头损坏：' + entry.name);
  }
  const nameLen = readU16(bytes, offset + 26);
  const extraLen = readU16(bytes, offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  const raw = bytes.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) return inflateRaw(raw);
  throw new Error('[docExtract] 不支持的 zip 压缩算法：' + String(entry.method));
}

/** docx 字节 -> 正文文本（按 <w:p> 段落换行） */
export function extractDocxText(bytes: Uint8Array): string {
  const entries = readZipEntries(bytes);
  const documentEntry = entries.find((entry) => entry.name === 'word/document.xml');
  if (documentEntry === undefined) {
    throw new Error('[docExtract] docx 内缺少 word/document.xml（可能是 .doc 老格式，请另存为 .docx）');
  }
  const xml = utf8Decode(readZipEntryData(bytes, documentEntry));
  const text = decodeXmlEntities(
    xml
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n\n')
      .replace(/<[^>]+>/g, '')
  );
  return cleanArticleText(text);
}

// ==========================================================
// 2. PDF：内容流扫描 + 文本算子解析
// ==========================================================

type PdfToken =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'op'; name: string }
  | { kind: 'arrayStart' }
  | { kind: 'arrayEnd' };

/** 解析 PDF 字面字符串 (...)：平衡括号 + 转义 + 八进制 + 行 continuation */
function parseLiteralString(content: string, startIndex: number): { value: string; next: number } {
  let depth = 1;
  let i = startIndex + 1;
  const codes: number[] = [];
  while (i < content.length && depth > 0) {
    const char = content.charAt(i);
    if (char === '\\') {
      const next = content.charAt(i + 1);
      if (next === 'n') codes.push(10);
      else if (next === 'r') codes.push(13);
      else if (next === 't') codes.push(9);
      else if (next === 'b') codes.push(8);
      else if (next === 'f') codes.push(12);
      else if (next === '(') codes.push(40);
      else if (next === ')') codes.push(41);
      else if (next === '\\') codes.push(92);
      else if (next >= '0' && next <= '7') {
        let octal = next;
        let consumed = 1;
        while (consumed < 3) {
          const digit = content.charAt(i + 1 + consumed);
          if (digit < '0' || digit > '7') break;
          octal += digit;
          consumed += 1;
        }
        codes.push(parseInt(octal, 8) & 0xff);
        i += consumed;
      } else if (next === '\n') {
        // 行 continuation：反斜杠+换行不产生字符
      } else if (next === '\r') {
        if (content.charAt(i + 2) === '\n') i += 1;
      } else {
        codes.push(next.charCodeAt(0));
      }
      i += 2;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        i += 1;
        break;
      }
    }
    if (depth > 0) codes.push(char.charCodeAt(0) & 0xff);
    i += 1;
  }
  // UTF-16BE BOM
  if (codes.length >= 2 && codes[0] === 0xfe && codes[1] === 0xff) {
    return { value: utf16beDecode(new Uint8Array(codes), 2), next: i };
  }
  return { value: String.fromCharCode.apply(null, codes), next: i };
}

function parseHexString(content: string, startIndex: number): { value: string; next: number } {
  const end = content.indexOf('>', startIndex);
  if (end < 0) return { value: '', next: content.length };
  const hex = content.slice(startIndex + 1, end).replace(/\s+/g, '');
  const codes: number[] = [];
  for (let i = 0; i < hex.length; i += 2) {
    const pair = hex.slice(i, i + 2).padEnd(2, '0');
    codes.push(parseInt(pair, 16));
  }
  if (codes.length >= 2 && codes[0] === 0xfe && codes[1] === 0xff) {
    return { value: utf16beDecode(new Uint8Array(codes), 2), next: end + 1 };
  }
  return { value: String.fromCharCode.apply(null, codes), next: end + 1 };
}

/** 把一段内容流切成 字符串/数字/算子/数组 标记 */
function tokenizeContentStream(content: string): PdfToken[] {
  const tokens: PdfToken[] = [];
  let i = 0;
  while (i < content.length) {
    const char = content.charAt(i);
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t' || char === '\0') {
      i += 1;
      continue;
    }
    if (char === '%') {
      while (i < content.length && content.charAt(i) !== '\n' && content.charAt(i) !== '\r') i += 1;
      continue;
    }
    if (char === '(') {
      const parsed = parseLiteralString(content, i);
      tokens.push({ kind: 'string', value: parsed.value });
      i = parsed.next;
      continue;
    }
    if (char === '<' && content.charAt(i + 1) !== '<') {
      const parsed = parseHexString(content, i);
      tokens.push({ kind: 'string', value: parsed.value });
      i = parsed.next;
      continue;
    }
    if (char === '<' && content.charAt(i + 1) === '<') {
      i += 2;
      continue;
    }
    if (char === '>' && content.charAt(i + 1) === '>') {
      i += 2;
      continue;
    }
    if (char === '[') {
      tokens.push({ kind: 'arrayStart' });
      i += 1;
      continue;
    }
    if (char === ']') {
      tokens.push({ kind: 'arrayEnd' });
      i += 1;
      continue;
    }
    if (char === '/') {
      i += 1;
      while (i < content.length && !/[\s()[\]<>/%]/.test(content.charAt(i))) i += 1;
      continue;
    }
    if (/[+\-.0-9]/.test(char)) {
      let j = i + 1;
      while (j < content.length && /[.0-9eE+\-]/.test(content.charAt(j))) j += 1;
      const value = Number(content.slice(i, j));
      if (Number.isFinite(value)) tokens.push({ kind: 'number', value });
      i = j;
      continue;
    }
    if (/[A-Za-z*'"']/.test(char)) {
      let j = i + 1;
      while (j < content.length && /[A-Za-z0-9*]/.test(content.charAt(j))) j += 1;
      tokens.push({ kind: 'op', name: content.slice(i, j) });
      i = j;
      continue;
    }
    i += 1;
  }
  return tokens;
}

/** 可打印 ASCII 占比（过滤 CID 字体导致的乱码流） */
function printableRatio(text: string): number {
  if (text.length === 0) return 0;
  let printable = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 32 && code <= 126) || code === 10 || code === 13 || code === 9) printable += 1;
  }
  return printable / text.length;
}

/** 单个内容流 -> 文本（Tj / TJ / 单双引号算子 + Td、TD、T星、Tm 换行启发） */
function extractStreamText(content: string): string {
  const tokens = tokenizeContentStream(content);
  let result = '';
  let pending: string[] = [];
  let arrayParts: Array<string | number> | null = null;

  const pushNewline = (): void => {
    if (result.length > 0 && !result.endsWith('\n')) result += '\n';
  };

  for (const token of tokens) {
    if (token.kind === 'string') {
      if (arrayParts !== null) arrayParts.push(token.value);
      else pending.push(token.value);
      continue;
    }
    if (token.kind === 'number') {
      if (arrayParts !== null) arrayParts.push(token.value);
      continue;
    }
    if (token.kind === 'arrayStart') {
      arrayParts = [];
      continue;
    }
    if (token.kind === 'arrayEnd') {
      continue;
    }
    const op = token.name;
    if (op === 'Tj') {
      result += pending.join('');
      pending = [];
    } else if (op === 'TJ') {
      if (arrayParts !== null) {
        for (const part of arrayParts) {
          if (typeof part === 'string') result += part;
          else if (part <= -120) result += ' ';
        }
      }
      arrayParts = null;
      pending = [];
    } else if (op === "'" || op === '"') {
      pushNewline();
      result += pending.join('');
      pending = [];
    } else if (op === 'Td' || op === 'TD' || op === 'T*' || op === 'Tm' || op === 'ET') {
      pushNewline();
      arrayParts = null;
    }
  }
  if (printableRatio(result) < 0.75) return '';
  return result;
}

/** PDF 字节 -> 英文正文（尽力提取；扫描件明确报错引导 OCR） */
export function extractPdfText(bytes: Uint8Array): string {
  const latin1 = bytesToLatin1(bytes);
  if (latin1.slice(0, 1024).indexOf('%PDF') < 0) {
    throw new Error('[docExtract] 不是有效的 PDF 文件');
  }
  if (/\/Encrypt\b/.test(latin1)) {
    throw new Error('[docExtract] PDF 已加密，无法提取文本，请解除密码后重试');
  }

  const pieces: string[] = [];
  const streamPattern = /stream\r\n|stream\n|stream\r/g;
  let match: RegExpExecArray | null = streamPattern.exec(latin1);
  while (match !== null) {
    const dataStart = match.index + match[0].length;
    const dictStart = Math.max(0, match.index - 800);
    const dict = latin1.slice(dictStart, match.index);
    const endIndex = latin1.indexOf('endstream', dataStart);
    if (endIndex < 0) break;

    const isImage =
      /\/Subtype\s*\/Image/.test(dict) ||
      /\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode|\/JBIG2Decode/.test(dict);
    const isFont = /\/FontFile/.test(dict);
    if (!isImage && !isFont) {
      let dataEnd = endIndex;
      // 去掉 endstream 前的 EOL
      while (dataEnd > dataStart && (latin1.charAt(dataEnd - 1) === '\n' || latin1.charAt(dataEnd - 1) === '\r')) {
        dataEnd -= 1;
      }
      const rawBytes = bytes.subarray(dataStart, dataEnd);
      let content: string | null = null;
      try {
        if (/\/FlateDecode|\/Fl\b/.test(dict)) {
          content = bytesToLatin1(zlibInflate(rawBytes));
        } else if (!/\/Filter/.test(dict)) {
          content = bytesToLatin1(rawBytes);
        }
      } catch {
        content = null; // 单个流损坏不影响其余流
      }
      if (content !== null && /(Tj|TJ)\b/.test(content)) {
        const text = extractStreamText(content);
        if (text.replace(/[^A-Za-z]/g, '').length > 0) pieces.push(text);
      }
    }
    streamPattern.lastIndex = endIndex + 9;
    match = streamPattern.exec(latin1);
  }

  const merged = cleanArticleText(pieces.join('\n\n'));
  if (merged.replace(/[^A-Za-z]/g, '').length < 40) {
    throw new Error(
      '[docExtract] 这份 PDF 提取不到可用英文正文（扫描件或特殊字体编码）。' +
        '请对页面截图后走「🖼️ 图片 OCR」导入，或直接粘贴正文。'
    );
  }
  return merged;
}

// ==========================================================
// 3. 统一入口
// ==========================================================

export function detectDocKind(fileName: string, mimeType?: string): DocSourceKind | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf') || mimeType === 'application/pdf') return 'pdf';
  if (
    lower.endsWith('.docx') ||
    mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'docx';
  }
  if (lower.endsWith('.txt') || lower.endsWith('.md') || (mimeType ?? '').startsWith('text/')) {
    return 'plain_text';
  }
  return null;
}

/** 按文件类型提取正文（TXT 内容实为字幕时由导入器再走字幕解析） */
export async function extractDocumentText(
  uri: string,
  fileName: string,
  mimeType?: string
): Promise<ExtractedDoc> {
  const kind = detectDocKind(fileName, mimeType);
  if (kind === null) {
    throw new Error('[docExtract] 不支持的文档类型：' + fileName + '（支持 PDF / .docx / TXT）');
  }
  const file = new File(uri);
  if (kind === 'plain_text') {
    const text = cleanArticleText(await file.text());
    if (text.length === 0) throw new Error('[docExtract] 文本文件内容为空');
    return { text, sourceType: 'plain_text' };
  }
  const bytes = await file.bytes();
  if (kind === 'docx') {
    const text = extractDocxText(bytes);
    if (text.length === 0) throw new Error('[docExtract] docx 未提取到正文');
    return { text, sourceType: 'docx' };
  }
  return { text: extractPdfText(bytes), sourceType: 'pdf' };
}