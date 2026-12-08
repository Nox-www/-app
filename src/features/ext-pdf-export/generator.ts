/**
 * 插件 · ext-pdf-export · 文件 ② —— src/features/ext-pdf-export/generator.ts
 * --------------------------------------------------------
 * PDF 生成 / 分享 / 打印封装（expo-print + expo-sharing，Expo SDK 58）。
 *
 *   生成：printToFileAsync({ html, width: 595, height: 842 })  -> A4（72 PPI）
 *   分享：Sharing.shareAsync(uri, { mimeType: 'application/pdf', UTI: 'com.adobe.pdf' })
 *   打印：printAsync({ html, width, height })（直接走系统打印面板）
 */

import { printAsync, printToFileAsync } from 'expo-print';
import * as Sharing from 'expo-sharing';

import type { Word } from '@core/contracts/types';

import { buildPdfHtml, type PdfTemplateId } from './templates';

/** A4 @ 72 PPI */
export const A4_WIDTH_PX = 595;
export const A4_HEIGHT_PX = 842;

export interface GeneratePdfOptions {
  title: string;
  subtitle: string;
  words: readonly Word[];
  template: PdfTemplateId;
  dateLabel: string;
}

export interface GeneratedPdf {
  uri: string;
  pageCount: number;
  html: string;
}

export async function generatePdfFile(options: GeneratePdfOptions): Promise<GeneratedPdf> {
  const html = buildPdfHtml({
    title: options.title,
    subtitle: options.subtitle,
    words: options.words,
    template: options.template,
    dateLabel: options.dateLabel,
  });

  const result = await printToFileAsync({
    html,
    width: A4_WIDTH_PX,
    height: A4_HEIGHT_PX,
  });

  return { uri: result.uri, pageCount: result.numberOfPages, html };
}

export type ShareOutcome = 'shared' | 'unavailable';

export async function sharePdfFile(uri: string, dialogTitle: string): Promise<ShareOutcome> {
  const available = await Sharing.isAvailableAsync();
  if (!available) return 'unavailable';
  await Sharing.shareAsync(uri, {
    mimeType: 'application/pdf',
    UTI: 'com.adobe.pdf',
    dialogTitle,
  });
  return 'shared';
}

export async function printPdfHtml(html: string): Promise<void> {
  await printAsync({ html, width: A4_WIDTH_PX, height: A4_HEIGHT_PX });
}
