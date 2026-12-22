/**
 * 插件 · ext-ai-coach · index.ts
 * --------------------------------------------------------
 * aiCoachAndSkillPlugin：AI 深度查词助记 + 自动外部 Skill 导出 + AI 口语陪练。
 *
 * 接入方式（属插件注册工单范围，本文件只负责导出）：
 *   src/features/registerAllPlugins.ts 中加入
 *     import { aiCoachAndSkillPlugin } from '@features/ext-ai-coach';
 *     featureRegistry.register(aiCoachAndSkillPlugin);
 *
 * 挂载点：
 *   - wordDetail.bottomSection : UniversalAiWordCard（全 App 四个查词场景自动生效）
 *   - home.quickActions        : AI 口语陪练入口
 *   - settings.section         : 多模型 API 配置 / Skill 导出 / 缓存管理
 *   - route 'ai-tutor'         : 全英文对话陪练页
 */

import type { FeaturePlugin } from '@core/contracts/types';

import {
  AI_COACH_PLUGIN_ID,
  ensureAiCoachSettingsLoaded,
} from './aiSettings';
import { AiTutorScreen } from './AiTutorScreen';
import { initSkillAutoExporter } from './SkillAutoExporter';
import { AiCoachSettingsSlot, AiTutorQuickAction, AiWordDetailSection } from './slots';
import { WalkieTalkieCoachPanel, WalkieTalkieTutorRoute } from './WalkieTalkieCoachPanel';

export const aiCoachAndSkillPlugin: FeaturePlugin = {
  id: AI_COACH_PLUGIN_ID,
  name: 'AI 深度助记 · 外部 Skill',
  version: '1.0.0',
  enabledByDefault: true,
  onInit: async () => {
    await ensureAiCoachSettingsLoaded();
    await initSkillAutoExporter();
  },
  routes: [
    {
      path: 'ai-tutor',
      title: '对讲口语陪练',
      Component: WalkieTalkieTutorRoute,
      fullScreen: true,
    },
  ],
  slots: {
    'wordDetail.bottomSection': AiWordDetailSection,
    'settings.section': AiCoachSettingsSlot,
  },
};

// ----------------------------------------------------------
// 对外能力（同步插件 / 其他插件可直接调用）
// ----------------------------------------------------------

export {
  AiClient,
  AiClientError,
  describeAiError,
  extractJson,
  extractMessageContent,
  resolveChatCompletionsUrl,
} from './AiClient';
export type { AiErrorCode } from './AiClient';

export {
  AI_COACH_PLUGIN_ID,
  AI_PROVIDER_PRESETS,
  DEFAULT_AI_COACH_SETTINGS,
  createAiClientFromSettings,
  ensureAiCoachSettingsLoaded,
  findAiProviderPreset,
  getAiClient,
  invalidateAiClientCache,
  isAiConfigured,
  loadAiCoachSettings,
  maskApiKey,
  patchAiCoachSettings,
  sanitizeAiCoachSettings,
  saveAiCoachSettings,
  useAiCoachSettingsStore,
} from './aiSettings';

export {
  UniversalAiWordCard,
  type UniversalAiWordCardProps,
} from './UniversalAiWordCard';
export {
  WalkieTalkieCoachPanel,
  WalkieTalkieTutorRoute,
  type WalkieTalkieCoachPanelProps,
} from './WalkieTalkieCoachPanel';
export { AiTutorScreen } from './AiTutorScreen';
export { AiCoachSettingsSection } from './AiCoachSettingsSection';
export { AiCoachSettingsSlot, AiTutorQuickAction, AiWordDetailSection } from './slots';

export {
  appendFollowUpMessage,
  clearAllFollowUpHistories,
  clearAllWordCardCaches,
  clearFollowUpHistory,
  countCachedWordCards,
  extractPartialWordLookup,
  generateWordCard,
  normalizeWordLookupResult,
  prefetchWordCard,
  readCachedWordCard,
  readFollowUpHistory,
  readWordContextHint,
  rememberWordContextHint,
  saveFollowUpHistory,
  writeCachedWordCard,
  type GenerateWordCardOptions,
} from './wordCardCache';

export {
  AI_SKILL_DIR_NAME,
  AI_SKILL_MD_NAME,
  AI_SKILL_STATE_NAME,
  buildSkillLearningState,
  buildSkillMarkdown,
  disposeSkillAutoExporter,
  exportSkillNow,
  flushPendingSkillSync,
  getSkillDirectory,
  getSkillFileUris,
  hasSkillSyncAdapter,
  initSkillAutoExporter,
  readSkillExportMeta,
  readSkillMarkdown,
  registerSkillSyncAdapter,
  type SkillFileUris,
} from './SkillAutoExporter';

export {
  buildLocalOpening,
  buildTutorSystemPrompt,
  createTutorSession,
  loadTutorSession,
  makeTutorAssistantMessage,
  makeTutorUserMessage,
  normalizeTutorTurn,
  pruneOldTutorSessions,
  requestTutorTurn,
  saveTutorSession,
} from './aiTutorService';

export {
  loadTodayLearningSnapshot,
  primaryMeaning,
  readAppSettingsSlice,
  selectTutorTargets,
} from './learningSnapshot';

export {
  clearSpellingErrorLog,
  listRecentSpellingErrors,
  readSpellingErrorLog,
  recordSpellingError,
} from './spellingLog';

export type {
  AiChatMessage,
  AiChatOptions,
  AiClientConfig,
  AiCoachSettings,
  AiFollowUpCacheRecord,
  AiProviderPreset,
  AiTutorCorrection,
  AiTutorMessage,
  AiTutorNewWord,
  AiTutorSession,
  AiTutorTurnPayload,
  AiWordCardCacheRecord,
  SkillExportCounts,
  SkillExportMeta,
  SkillExportTrigger,
  SkillLearningState,
  SnapshotWordItem,
  SpellingErrorLogEntry,
  SpellingErrorRecord,
  TodayLearningSnapshot,
  TutorTargetWord,
  TutorWordReason,
} from './types';

export default aiCoachAndSkillPlugin;
