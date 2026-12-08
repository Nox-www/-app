/**
 * 插件 · ext-miraa-studio · 文件 ⑫ —— src/features/ext-miraa-studio/index.ts
 * --------------------------------------------------------
 * miraaStudioPlugin：Miraa 全媒介沉浸式精听 + 多格式文章阅读器 + Echo 回声跟读。
 *
 * 接入方式（属插件注册工单范围，本文件只负责导出）：
 *   src/features/registerAllPlugins.ts 中加入
 *     import { miraaStudioPlugin } from '@features/ext-miraa-studio';
 *     featureRegistry.register(miraaStudioPlugin);
 */

import type { FeaturePlugin } from '@core/contracts/types';

import { MiraaStudioScreen } from './MiraaStudioScreen';
import { MiraaQuickAction } from './slots';

export const miraaStudioPlugin: FeaturePlugin = {
  id: 'ext-miraa-studio',
  name: 'Miraa 全媒介精听',
  version: '1.0.0',
  enabledByDefault: true,
  routes: [
    {
      path: 'miraa',
      title: 'Miraa 沉浸式精听',
      Component: MiraaStudioScreen,
      fullScreen: true,
    },
  ],
  slots: {
    'home.quickActions': MiraaQuickAction,
  },
};

export { MiraaStudioScreen } from './MiraaStudioScreen';
export { MiraaReaderScreen, type MiraaReaderScreenProps } from './MiraaReaderScreen';
export { MiraaQuickAction } from './slots';
export {
  MiraaStudioEngine,
  loadStudioPrefs,
  saveStudioPrefs,
  sanitizeStudioPrefs,
} from './engine';
export { useMiraaStudio, type MiraaStudioController, type WordSheetState } from './useMiraaStudio';
export {
  importMediaFlow,
  importDocumentFlow,
  importImageOcrFlow,
  importPastedText,
  attachTextToEpisode,
  listEpisodeSummaries,
  loadEpisode,
  saveEpisode,
  deleteEpisode,
  loadEchoRecords,
  upsertEchoRecord,
  type ImportOutcome,
} from './importer';
export { parseSubtitle, parseTimestamp, looksLikeSubtitle } from './subtitleParser';
export { extractDocumentText, extractDocxText, extractPdfText } from './docExtract';
export { ocrExtractEnglish, synthesizeSentenceAudio, isOcrConfigured, isRemoteTtsReady } from './aiApi';
export {
  splitSentences,
  cuesFromArticle,
  tokenizeWithSpans,
  tokenCharStart,
  tokenCharRatio,
  resolveWordStartMs,
  estimateWordTimings,
  alignCuesToDuration,
  cleanArticleText,
} from './textUtils';
export {
  MIRAA_PLUGIN_ID,
  DEFAULT_STUDIO_PREFS,
  DEFAULT_AI_CONFIG,
  type AiApiConfig,
  type EchoState,
  type EchoStep,
  type EpisodeSummary,
  type MediaClock,
  type StudioMode,
  type StudioPrefs,
  type StudioSnapshot,
  type TtsDriverKind,
} from './types';