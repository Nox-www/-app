/**
 * 插件 · ext-miraa-studio · 文件 ② —— src/features/ext-miraa-studio/textUtils.ts
 * --------------------------------------------------------
 * 英文正文 -> 结构化句子 SubtitleCue[] 与词级 WordTimingToken[] 的纯函数层：
 *   - 句子切分（缩写保护 / 小数保护 / 超长句按从句二次切分）
 *   - 词级分词（保留原始展示词 + 清洗出可查词的 normalizedWord + 字符偏移）
 *   - 无原声时间戳时按词长加权的「估算对齐」（有 SRT/VTT 时句级精确、词级估算）
 * 不依赖任何 React / 数据库 / 网络模块，可独立测试。
 */

import type { SubtitleCue, WordTimingToken } from '@core/contracts/types';

// ==========================================================
// 0. 小工具
// ==========================================================

let idCounter = 0;

/** 插件内通用短 ID（时间戳 + 自增 + 随机，双机冲突概率可忽略） */
export function makeId(prefix: string): string {
  idCounter = (idCounter + 1) % 46656;
  return (
    prefix +
    '_' +
    Date.now().toString(36) +
    '_' +
    idCounter.toString(36) +
    '_' +
    Math.floor(Math.random() * 46656).toString(36)
  );
}

const KANA_PATTERN = /[\u3040-\u30ff]/;
const HAN_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const CJK_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]/;

export function containsCjk(text: string): boolean {
  return CJK_PATTERN.test(text);
}

export function containsJapaneseKana(text: string): boolean {
  return KANA_PATTERN.test(text);
}

/** 判断一行是否为纯中文译文（含汉字、不含假名、且拉丁字母占比低） */
export function isChineseTranslationLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  if (containsJapaneseKana(trimmed)) return false;
  if (!HAN_PATTERN.test(trimmed)) return false;
  const letters = trimmed.replace(/[^A-Za-z]/g, '').length;
  return letters < trimmed.length * 0.35;
}

/** 简易 UTF-8 解码（Hermes 无 TextDecoder 时的兜底，docx/pdf 解析用） */
export function utf8Decode(bytes: Uint8Array): string {
  const parts: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b1 = bytes[i];
    if (b1 < 0x80) {
      parts.push(String.fromCharCode(b1));
      i += 1;
      continue;
    }
    let codePoint = 0xfffd;
    if (b1 >= 0xc2 && b1 <= 0xdf && i + 1 < bytes.length && (bytes[i + 1] & 0xc0) === 0x80) {
      codePoint = ((b1 & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      i += 2;
    } else if (
      b1 >= 0xe0 &&
      b1 <= 0xef &&
      i + 2 < bytes.length &&
      (bytes[i + 1] & 0xc0) === 0x80 &&
      (bytes[i + 2] & 0xc0) === 0x80
    ) {
      codePoint = ((b1 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      i += 3;
    } else if (
      b1 >= 0xf0 &&
      b1 <= 0xf4 &&
      i + 3 < bytes.length &&
      (bytes[i + 1] & 0xc0) === 0x80 &&
      (bytes[i + 2] & 0xc0) === 0x80 &&
      (bytes[i + 3] & 0xc0) === 0x80
    ) {
      codePoint =
        ((b1 & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      i += 4;
    } else {
      i += 1;
    }
    if (codePoint > 0xffff) {
      const shifted = codePoint - 0x10000;
      parts.push(String.fromCharCode(0xd800 + (shifted >> 10), 0xdc00 + (shifted & 0x3ff)));
    } else {
      parts.push(String.fromCharCode(codePoint));
    }
  }
  return parts.join('');
}

// ==========================================================
// 1. 正文清洗（OCR / PDF / TXT 提取后的统一口径）
// ==========================================================

/** 清洗英文正文：去零宽字符、修复断词连字符、折叠空白、丢弃纯中文/纯页码行 */
export function cleanArticleText(raw: string): string {
  const normalized = raw
    .replace(/^\ufeff/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    // 行尾断词连字符："exam-\nple" -> "example"
    .replace(/([A-Za-z])-\n([a-z])/g, '$1$2')
    // 软换行合并：同一自然段内换行视为空格
    .replace(/([^\n.!?:"”])\n(?!\n)/g, '$1 ');

  const lines = normalized
    .split('\n')
    .map((line) => line.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter((line) => {
      if (line.length === 0) return true; // 保留空行作为段落边界
      if (/^\d{1,4}$/.test(line)) return false; // 页码
      if (/^[-–—=*_·•\s]+$/.test(line)) return false; // 分隔线
      const letters = line.replace(/[^A-Za-z]/g, '').length;
      // 中文占比过高且几乎没有英文字母的行（OCR 混入的中文注释/页眉）
      if (containsCjk(line) && letters < line.length * 0.3) return false;
      return true;
    });

  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ==========================================================
// 2. 句子切分
// ==========================================================

/** 常见缩写：其后的句点不视为句尾 */
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'e.g', 'i.e',
  'fig', 'no', 'vol', 'pp', 'ed', 'al', 'approx', 'dept', 'est', 'inc', 'ltd',
  'co', 'corp', 'u.s', 'u.k', 'u.n', 'a.m', 'p.m', 'jan', 'feb', 'mar', 'apr',
  'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);

const MAX_CUE_LENGTH = 240;

function isAbbreviationEnd(text: string, dotIndex: number): boolean {
  let start = dotIndex - 1;
  while (start >= 0 && /[A-Za-z.]/.test(text.charAt(start))) start -= 1;
  const word = text.slice(start + 1, dotIndex).toLowerCase().replace(/\.$/, '');
  if (word.length === 0) return false;
  if (ABBREVIATIONS.has(word)) return true;
  // 单个大写字母缩写（人名首字母 "J. K. Rowling"）
  if (/^[A-Z]$/.test(text.slice(start + 1, dotIndex))) return true;
  return false;
}

/** 把一段连续文本切成句子（保护缩写 / 小数 / 引号内句点尽量不误切） */
export function splitSentences(paragraph: string): string[] {
  const text = paragraph.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return [];

  const sentences: string[] = [];
  let start = 0;
  let inDoubleQuote = false;
  let inSingleQuotePair = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (char === '"' || char === '“' || char === '”') {
      inDoubleQuote = char === '”' ? false : char === '“' ? true : !inDoubleQuote;
      continue;
    }
    if (char === "'") {
      // 只对成对引号敏感，所有格 apostrophe 不切换
      const prev = i > 0 ? text.charAt(i - 1) : ' ';
      const next = i + 1 < text.length ? text.charAt(i + 1) : ' ';
      if (/\s/.test(prev) || /\s/.test(next)) inSingleQuotePair = !inSingleQuotePair;
      continue;
    }
    if (char !== '.' && char !== '!' && char !== '?' && char !== '。' && char !== '！' && char !== '？') {
      continue;
    }
    if (inDoubleQuote || inSingleQuotePair) continue;
    if (char === '.') {
      const prev = i > 0 ? text.charAt(i - 1) : '';
      const next = i + 1 < text.length ? text.charAt(i + 1) : '';
      // 小数 3.14 / 版本号
      if (/\d/.test(prev) && /\d/.test(next)) continue;
      if (isAbbreviationEnd(text, i)) continue;
      // 省略号 "..." 只在最后一个点切
      if (next === '.') continue;
    }
    // 吃掉连续句尾标点（?! / !! / ..."）
    let end = i + 1;
    while (end < text.length && /[.!?"'”’)]/.test(text.charAt(end))) end += 1;
    const nextChar = end < text.length ? text.charAt(end) : ' ';
    if (nextChar !== ' ' && end < text.length) continue;
    const sentence = text.slice(start, end).trim();
    if (sentence.length > 0) sentences.push(sentence);
    start = end;
    i = end - 1;
  }

  const tail = text.slice(start).trim();
  if (tail.length > 0) sentences.push(tail);

  // 超长句按从句边界二次切分，保证跟读/高亮粒度合适
  const result: string[] = [];
  for (const sentence of sentences) {
    if (sentence.length <= MAX_CUE_LENGTH) {
      result.push(sentence);
      continue;
    }
    let pieceStart = 0;
    let lastBreak = -1;
    for (let i = 0; i < sentence.length; i += 1) {
      const char = sentence.charAt(i);
      if ((char === ',' || char === ';' || char === ':') && /\s/.test(sentence.charAt(i + 1) || ' ')) {
        lastBreak = i + 1;
      }
      if (i - pieceStart >= MAX_CUE_LENGTH && lastBreak > pieceStart) {
        result.push(sentence.slice(pieceStart, lastBreak).trim());
        pieceStart = lastBreak;
        lastBreak = -1;
      }
    }
    const rest = sentence.slice(pieceStart).trim();
    if (rest.length > 0) result.push(rest);
  }
  return result;
}

// ==========================================================
// 3. 词级分词（WordTimingToken + 字符偏移）
// ==========================================================

export interface TokenSpan {
  token: WordTimingToken;
  /** 该词在原句中的起始字符偏移（onBoundary 高亮映射用） */
  start: number;
  end: number;
}

/** 清洗出可查词的英文单词；纯标点/数字返回 undefined */
export function normalizeTokenWord(text: string): string | undefined {
  const stripped = text
    .replace(/^[^A-Za-z]+/, '')
    .replace(/[^A-Za-z'’\-]+$/, '')
    .replace(/’/g, "'")
    .toLowerCase();
  if (stripped.length === 0 || stripped.length > 30) return undefined;
  if (!/^[a-z][a-z'\-]*$/.test(stripped)) return undefined;
  return stripped;
}

/** 按空白切词并记录字符偏移（保留原始展示词，含标点） */
export function tokenizeWithSpans(sentence: string, indexOffset = 0): TokenSpan[] {
  const spans: TokenSpan[] = [];
  const pattern = /\S+/g;
  let match: RegExpExecArray | null = pattern.exec(sentence);
  let tokenIndex = indexOffset;
  while (match !== null) {
    const text = match[0];
    const normalized = normalizeTokenWord(text);
    const token: WordTimingToken = { tokenIndex, text };
    if (normalized !== undefined) token.normalizedWord = normalized;
    spans.push({ token, start: match.index, end: match.index + text.length });
    tokenIndex += 1;
    match = pattern.exec(sentence);
  }
  return spans;
}

/** onBoundary(charIndex) -> 词下标（找不到返回 -1） */
export function tokenIndexAtChar(spans: readonly TokenSpan[], charIndex: number): number {
  for (let i = 0; i < spans.length; i += 1) {
    if (charIndex >= spans[i].start && charIndex < spans[i].end) return i;
  }
  // 落在空白上：取下一个词
  for (let i = 0; i < spans.length; i += 1) {
    if (spans[i].start >= charIndex) return i;
  }
  return spans.length > 0 ? spans.length - 1 : -1;
}

/** 词长权重（字母数 + 1，标点权重低），估算对齐用 */
function tokenWeight(text: string): number {
  const letters = text.replace(/[^A-Za-z0-9]/g, '').length;
  return letters > 0 ? letters + 1.5 : 1;
}

/**
 * 词级估算对齐：把 [startMs, endMs) 按词长加权分给每个词。
 * 有 SRT/VTT 时句级时间戳精确、词级用此估算；TTS 无 boundary 事件时同样用它。
 */
export function estimateWordTimings(
  spans: readonly TokenSpan[],
  startMs: number,
  endMs: number
): WordTimingToken[] {
  if (spans.length === 0) return [];
  const total = Math.max(endMs - startMs, spans.length * 60);
  const weights = spans.map((span) => tokenWeight(span.token.text));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  let cursor = startMs;
  return spans.map((span, index) => {
    const duration = (weights[index] / weightSum) * total;
    const token: WordTimingToken = {
      ...span.token,
      startMs: Math.round(cursor),
      endMs: Math.round(cursor + duration),
    };
    cursor += duration;
    return token;
  });
}

// ==========================================================
// 4. 句子 -> SubtitleCue 组装
// ==========================================================

export interface CueBuildOptions {
  /** 已有精确句级时间戳（字幕导入）时传入 */
  startMs?: number;
  endMs?: number;
  zhText?: string;
  indexOffset?: number;
}

export function buildCue(sentence: string, options: CueBuildOptions = {}): SubtitleCue {
  const index = options.indexOffset ?? 0;
  const startMs = options.startMs ?? 0;
  const endMs = options.endMs ?? 0;
  const spans = tokenizeWithSpans(sentence);
  const cue: SubtitleCue = {
    id: makeId('cue'),
    index,
    startMs,
    endMs,
    enText: sentence,
    wordTokens:
      endMs > startMs
        ? estimateWordTimings(spans, startMs, endMs)
        : spans.map((span) => span.token),
  };
  if (options.zhText !== undefined && options.zhText.trim().length > 0) {
    cue.zhText = options.zhText.trim();
  }
  return cue;
}

/** 整篇正文 -> 结构化句子列表（支持英文段落、中英/日中双语行对、及带假名注音的日文句） */
export function cuesFromArticle(rawText: string): SubtitleCue[] {
  const normalized = rawText
    .replace(/^\ufeff/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/([A-Za-z])-\n([a-z])/g, '$1$2');

  // 优先检测「原文行 + 紧随中文译文行」的双语块（用空行或单行分隔均可）
  const rawBlocks = normalized
    .split(/\n{2,}/)
    .map((b) =>
      b
        .split('\n')
        .map((l) => l.replace(/[ \t\u3000]+/g, ' ').trim())
        .filter((l) => l.length > 0 && !/^\d{1,4}$/.test(l) && !/^[-–—=*_·•\s]+$/.test(l))
    )
    .filter((lines) => lines.length > 0);

  const hasBilingualPairs = rawBlocks.some(
    (lines) =>
      lines.length >= 2 &&
      !isChineseTranslationLine(lines[0]) &&
      isChineseTranslationLine(lines[lines.length - 1])
  );

  if (hasBilingualPairs) {
    const cues: SubtitleCue[] = [];
    for (const lines of rawBlocks) {
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        if (isChineseTranslationLine(line)) {
          if (cues.length > 0 && !cues[cues.length - 1].zhText) {
            cues[cues.length - 1].zhText = line;
          }
          i += 1;
          continue;
        }
        const nextLine = i + 1 < lines.length ? lines[i + 1] : undefined;
        const zhText = nextLine && isChineseTranslationLine(nextLine) ? nextLine : undefined;
        if (zhText) i += 2;
        else i += 1;
        cues.push(buildCue(line, { indexOffset: cues.length, zhText }));
      }
    }
    if (cues.length > 0) return cues;
  }

  // 日文单语/注音文本支持（含假名时保留原文，不按英文清洗规则过滤）
  if (containsJapaneseKana(normalized)) {
    const cues: SubtitleCue[] = [];
    for (const lines of rawBlocks) {
      for (const line of lines) {
        for (const sentence of splitSentences(line)) {
          if (sentence.trim().length === 0) continue;
          cues.push(buildCue(sentence, { indexOffset: cues.length }));
        }
      }
    }
    if (cues.length > 0) return cues;
  }

  const cleaned = cleanArticleText(rawText);
  const paragraphs = cleaned.split(/\n{2,}|\n/).filter((piece) => piece.trim().length > 0);
  const cues: SubtitleCue[] = [];
  for (const paragraph of paragraphs) {
    for (const sentence of splitSentences(paragraph)) {
      if (sentence.replace(/[^A-Za-z]/g, '').length === 0) continue;
      cues.push(buildCue(sentence, { indexOffset: cues.length }));
    }
  }
  return cues;
}

/**
 * 无字幕音频的「按词长估算整篇对齐」：
 * 把 durationMs 按句长加权分给每句，句内再按词长加权分词。
 */
export function alignCuesToDuration(cues: readonly SubtitleCue[], durationMs: number): SubtitleCue[] {
  if (cues.length === 0 || durationMs <= 0) return cues.slice();
  const weights = cues.map((cue) => {
    const letters = cue.enText.replace(/[^A-Za-z0-9]/g, '').length;
    return Math.max(letters, 1) + 8; // 句间停顿权重
  });
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  let cursor = 0;
  return cues.map((cue, index) => {
    const span = (weights[index] / weightSum) * durationMs;
    const startMs = Math.round(cursor);
    const endMs = Math.round(cursor + span);
    cursor += span;
    const spans = tokenizeWithSpans(cue.enText);
    return {
      ...cue,
      startMs,
      endMs,
      wordTokens: estimateWordTimings(spans, startMs, endMs),
    };
  });
}

/** 毫秒 -> "mm:ss"（超过一小时自动带小时） */
export function formatMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? String(hours) + ':' + mm + ':' + ss : mm + ':' + ss;
}

// ==========================================================
// 5. 词级精准定位（手势「短按第二下」跳播的时间点解析）
// ==========================================================

/** 某个词在原句中的起始字符偏移（优先用分词 span，兜底按 token 文本累加） */
export function tokenCharStart(cue: SubtitleCue, tokenIndex: number): number {
  const tokens = cue.wordTokens ?? [];
  if (tokenIndex <= 0 || tokens.length === 0) return 0;
  const spans = tokenizeWithSpans(cue.enText);
  if (spans.length === tokens.length) {
    const span = spans[tokenIndex];
    return span !== undefined ? span.start : cue.enText.length;
  }
  let offset = 0;
  for (let i = 0; i < tokenIndex && i < tokens.length; i += 1) {
    offset += tokens[i].text.length + 1;
  }
  return Math.min(offset, cue.enText.length);
}

/** 某个词在句内的字符比例（0..1），供 TTS 句内定位与无词级时间戳时估算 */
export function tokenCharRatio(cue: SubtitleCue, tokenIndex: number): number {
  const length = cue.enText.length;
  if (length === 0) return 0;
  return Math.max(0, Math.min(1, tokenCharStart(cue, tokenIndex) / length));
}

/**
 * 解析「短按第二下」要跳到的音频时间点（毫秒）：
 *   1) 优先取词级精确时间戳 token.startMs；
 *   2) 没有词级时间戳时，按 cue.startMs + 词在句中的字符比例偏移精准定位；
 *   3) 句子本身没有时间跨度（纯文档）时退回 cue.startMs。
 */
export function resolveWordStartMs(cue: SubtitleCue, tokenIndex: number): number {
  const tokens = cue.wordTokens ?? [];
  const token = tokens[tokenIndex];
  if (token !== undefined && token.startMs !== undefined) return token.startMs;
  const span = Math.max(cue.endMs - cue.startMs, 0);
  if (span <= 0) return cue.startMs;
  return Math.round(cue.startMs + tokenCharRatio(cue, tokenIndex) * span);
}