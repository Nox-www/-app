/**
 * 插件 · ext-pdf-export · 文件 ① —— src/features/ext-pdf-export/templates.ts
 * --------------------------------------------------------
 * 炭炭同款双栏 A4 排版模板（纯 HTML/CSS，交给 expo-print 渲染成 PDF）。
 *
 * 三套模板：
 *   full     完整背诵版      英文 + 音标 + 中文释义
 *   mask_en  遮英文默写版    隐藏英文，留横线默写拼写（附音标与中文提示）
 *   mask_zh  遮中文自测版    隐藏中文释义，留横线自测（附英文与音标）
 */

import type { Word } from '@core/contracts/types';

export type PdfTemplateId = 'full' | 'mask_en' | 'mask_zh';

export interface PdfTemplateMeta {
  id: PdfTemplateId;
  name: string;
  desc: string;
}

export const PDF_TEMPLATES: readonly PdfTemplateMeta[] = [
  { id: 'full', name: '完整背诵版', desc: '英文 + 音标 + 中文释义，适合通读背诵' },
  { id: 'mask_en', name: '遮英文默写版', desc: '隐藏英文，留横线默写拼写' },
  { id: 'mask_zh', name: '遮中文自测版', desc: '隐藏中文释义，留横线自测' },
];

export interface PdfRenderInput {
  title: string;
  subtitle: string;
  words: readonly Word[];
  template: PdfTemplateId;
  /** 生成日期文案，如 "2026-12-06" */
  dateLabel: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function phoneticOf(word: Word): string {
  const raw = word.phoneticUs !== undefined && word.phoneticUs.trim().length > 0
    ? word.phoneticUs
    : word.phoneticUk !== undefined
      ? word.phoneticUk
      : '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.startsWith('/') || trimmed.startsWith('[')) return trimmed;
  return '/' + trimmed + '/';
}

function meaningsOf(word: Word): string {
  if (word.meanings.length === 0) return '（暂无释义）';
  return word.meanings
    .map((meaning) =>
      meaning.pos.trim().length > 0 ? meaning.pos.trim() + ' ' + meaning.zh : meaning.zh
    )
    .join('；');
}

function renderItem(word: Word, index: number, template: PdfTemplateId): string {
  const indexLabel = '<span class="idx">' + String(index + 1) + '.</span>';
  const phonetic = phoneticOf(word);
  const phoneticHtml = phonetic.length > 0 ? '<span class="ph">' + escapeHtml(phonetic) + '</span>' : '';
  const zh = escapeHtml(meaningsOf(word));
  const en = escapeHtml(word.spelling);

  if (template === 'mask_en') {
    return (
      '<div class="item">' +
      indexLabel +
      '<span class="ph">' +
      (phonetic.length > 0 ? escapeHtml(phonetic) : '&nbsp;') +
      '</span>' +
      '<div class="line"></div>' +
      '<div class="zh">' +
      zh +
      '</div>' +
      '</div>'
    );
  }

  if (template === 'mask_zh') {
    return (
      '<div class="item">' +
      indexLabel +
      '<span class="en">' +
      en +
      '</span>' +
      phoneticHtml +
      '<div class="line"></div>' +
      '</div>'
    );
  }

  return (
    '<div class="item">' +
    indexLabel +
    '<span class="en">' +
    en +
    '</span>' +
    phoneticHtml +
    '<div class="zh">' +
    zh +
    '</div>' +
    '</div>'
  );
}

const STYLE = `
@page { size: A4 portrait; margin: 12mm 10mm; }
* { box-sizing: border-box; }
body {
  margin: 0;
  color: #1C1C1E;
  font-family: -apple-system, "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
}
.header { border-bottom: 1.4pt solid #1C1C1E; padding-bottom: 3mm; margin-bottom: 4mm; }
.header h1 { font-size: 16pt; margin: 0 0 1.2mm; letter-spacing: 0.3pt; }
.header .meta { font-size: 8.5pt; color: #6E6E73; }
.columns { column-count: 2; column-gap: 8mm; }
.item {
  break-inside: avoid;
  -webkit-column-break-inside: avoid;
  padding: 1.7mm 0;
  border-bottom: 0.4pt dashed #D8D8D4;
}
.idx { font-size: 7.5pt; color: #A1A1A6; margin-right: 1.6mm; }
.en { font-size: 11pt; font-weight: 700; }
.ph { font-size: 8.5pt; color: #6E6E73; font-weight: 400; margin-left: 2mm; }
.zh { font-size: 9.5pt; color: #3A3A3C; margin-top: 0.7mm; line-height: 1.35; }
.line { border-bottom: 0.7pt solid #A1A1A6; height: 6.5mm; margin-top: 1.2mm; }
.footer { margin-top: 5mm; font-size: 7.5pt; color: #A1A1A6; text-align: center; }
`;

export function buildPdfHtml(input: PdfRenderInput): string {
  const templateMeta = PDF_TEMPLATES.find((item) => item.id === input.template);
  const templateName = templateMeta !== undefined ? templateMeta.name : input.template;

  const items = input.words
    .map((word, index) => renderItem(word, index, input.template))
    .join('');

  const body =
    input.words.length === 0
      ? '<div class="item"><span class="zh">（当前没有可导出的单词）</span></div>'
      : items;

  return (
    '<!DOCTYPE html>' +
    '<html lang="zh-CN"><head><meta charset="utf-8" />' +
    '<meta name="viewport" content="width=device-width, initial-scale=1" />' +
    '<title>' +
    escapeHtml(input.title) +
    '</title>' +
    '<style>' +
    STYLE +
    '</style></head><body>' +
    '<div class="header">' +
    '<h1>' +
    escapeHtml(input.title) +
    '</h1>' +
    '<div class="meta">' +
    escapeHtml(input.subtitle) +
    ' · ' +
    escapeHtml(templateName) +
    ' · 共 ' +
    String(input.words.length) +
    ' 词 · ' +
    escapeHtml(input.dateLabel) +
    '</div>' +
    '</div>' +
    '<div class="columns">' +
    body +
    '</div>' +
    '<div class="footer">炭炭背单词 · 双栏 A4 打印版</div>' +
    '</body></html>'
  );
}
