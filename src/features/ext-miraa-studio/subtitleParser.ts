/**
 * 插件 · ext-miraa-studio · 文件 ③ —— src/features/ext-miraa-studio/subtitleParser.ts
 * --------------------------------------------------------
 * SRT / WebVTT 字幕解析 -> SubtitleCue[]：
 *   - 句级时间戳精确解析（00:01:02,345 / 00:01:02.345 / 01:02.345）
 *   - 双语字幕自动识别：英文行进 enText，中文行进 zhText（阅读模式可一键隐藏）
 *   - 词级 WordTimingToken 在句内按词长加权估算（支撑点词跳播）
 *   - 自动剥离 VTT 标签 <c>/<v>、ASS 残留 {\an8}、HTML 实体
 */

import type { SubtitleCue } from '@core/contracts/types';

import { buildCue, containsCjk } from './textUtils';

/** 时间戳 -> 毫秒；解析失败返回 null */
export function parseTimestamp(raw: string): number | null {
  const trimmed = raw.trim().replace(',', '.');
  const match = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (match === null) return null;
  const hours = match[1] !== undefined ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millisRaw = match[4] !== undefined ? match[4] : '0';
  const millis = Number(millisRaw.padEnd(3, '0'));
  if (minutes > 59 || seconds > 59) return null;
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

/** 剥离字幕行内标签与实体，保留纯文本 */
export function stripCueMarkup(line: string): string {
  return line
    .replace(/<\d{2}:\d{2}:\d{2}\.\d{3}>/g, '') // VTT 内联时间戳
    .replace(/<[^>]+>/g, '') // <c> <v> <b> <i> 等标签
    .replace(/\{[^}]*\}/g, '') // ASS 残留 {\an8}
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const TIMING_LINE =
  /^\s*(\d{1,3}:)?\d{1,2}:\d{1,2}[.,]\d{1,3}\s*-->\s*(\d{1,3}:)?\d{1,2}:\d{1,2}[.,]\d{1,3}/m;

interface RawBlock {
  startMs: number;
  endMs: number;
  lines: string[];
}

/** 把 SRT/VTT 全文拆成 {时间戳, 文本行} 块 */
function parseBlocks(rawText: string): RawBlock[] {
  const normalized = rawText.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: RawBlock[] = [];
  let current: RawBlock | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      if (current !== null) {
        blocks.push(current);
        current = null;
      }
      continue;
    }
    if (/^WEBVTT/i.test(trimmed) || /^NOTE\b/.test(trimmed) || /^STYLE\b/.test(trimmed) || /^REGION\b/.test(trimmed)) {
      continue;
    }
    if (TIMING_LINE.test(trimmed)) {
      if (current !== null) blocks.push(current);
      const parts = trimmed.split('-->');
      const startMs = parseTimestamp(parts[0] ?? '');
      // 结束时间戳后面可能跟 VTT 定位参数（position:10% 等），只取第一个 token
      const endToken = (parts[1] ?? '').trim().split(/\s+/)[0] ?? '';
      const endMs = parseTimestamp(endToken);
      current =
        startMs !== null && endMs !== null && endMs >= startMs
          ? { startMs, endMs, lines: [] }
          : null;
      continue;
    }
    if (current === null) continue; // 序号行 / 头信息
    const cleaned = stripCueMarkup(trimmed);
    if (cleaned.length > 0) current.lines.push(cleaned);
  }
  if (current !== null) blocks.push(current);
  return blocks;
}

/**
 * SRT / VTT 全文 -> SubtitleCue[]。
 * 双语识别：含 CJK 的行归译文，其余归英文；全中文块（纯中文字幕）跳过英文为空的块。
 */
export function parseSubtitle(rawText: string): SubtitleCue[] {
  const blocks = parseBlocks(rawText);
  const cues: SubtitleCue[] = [];
  for (const block of blocks) {
    const enLines: string[] = [];
    const zhLines: string[] = [];
    for (const line of block.lines) {
      if (containsCjk(line)) zhLines.push(line);
      else enLines.push(line);
    }
    const enText = enLines.join(' ').trim();
    if (enText.replace(/[^A-Za-z]/g, '').length === 0) continue;
    cues.push(
      buildCue(enText, {
        indexOffset: cues.length,
        startMs: block.startMs,
        endMs: block.endMs,
        zhText: zhLines.length > 0 ? zhLines.join(' ') : undefined,
      })
    );
  }
  return cues;
}

/** 是否像一份字幕文件（供导入器自动识别 .txt 内容实为 SRT/VTT 的情况） */
export function looksLikeSubtitle(rawText: string): boolean {
  const head = rawText.slice(0, 4000);
  return /^WEBVTT/i.test(head.trim()) || TIMING_LINE.test(head.split('\n').slice(0, 40).join('\n'));
}