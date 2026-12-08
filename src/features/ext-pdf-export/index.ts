/**
 * 插件 · ext-pdf-export · 文件 ⑤ —— src/features/ext-pdf-export/index.ts
 * --------------------------------------------------------
 * pdfExportPlugin：一键把任意 StudyList 或生词本导出为双栏 A4 PDF（分享 / 打印）。
 *
 * 接入方式（属插件注册工单范围，本文件只负责导出）：
 *   src/features/registerAllPlugins.ts 中加入
 *     import { pdfExportPlugin } from '@features/ext-pdf-export';
 *     featureRegistry.register(pdfExportPlugin);
 */

import type { FeaturePlugin } from '@core/contracts/types';

import { PdfExportScreen } from './PdfExportScreen';
import { PdfExportListToolbarItem } from './slots';

export const pdfExportPlugin: FeaturePlugin = {
  id: 'ext-pdf-export',
  name: '导出打印 PDF',
  version: '1.0.0',
  enabledByDefault: true,
  routes: [
    {
      path: 'pdf-export',
      title: '导出打印 PDF',
      Component: PdfExportScreen,
    },
  ],
  slots: {
    'studyList.headerToolbar': PdfExportListToolbarItem,
  },
};

export { PdfExportScreen, PDF_EXPORT_PLUGIN_ID } from './PdfExportScreen';
export {
  A4_HEIGHT_PX,
  A4_WIDTH_PX,
  generatePdfFile,
  printPdfHtml,
  sharePdfFile,
  type GeneratePdfOptions,
  type GeneratedPdf,
  type ShareOutcome,
} from './generator';
export {
  PDF_TEMPLATES,
  buildPdfHtml,
  type PdfRenderInput,
  type PdfTemplateId,
  type PdfTemplateMeta,
} from './templates';
