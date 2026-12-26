/**
 * 工单 #05 · 文件 ⑪  ——  src/features/core-study/index.ts
 * --------------------------------------------------------
 * 核心背词模块对外出口（页面只从这里 import）。
 */

export type {
  FeedbackMap,
  MaskMode,
  ProgressMap,
  SessionPayload,
  SessionSourceKind,
  SessionSummary,
  SessionWordItem,
  StudyFeedback,
} from './types';

export {
  FLASHCARD_BUTTON_OPTIONS,
  LIST_DOT_OPTIONS,
  MASK_OPTIONS,
  feedbackColorTag,
  formatPhonetic,
  joinMeanings,
  joinSyllables,
  pickPhonetic,
  shuffleCopy,
  sourceLabel,
  summarizeFeedback,
} from './studyHelpers';

export {
  CORE_STUDY_PLUGIN_ID,
  useStudyPrefsStore,
  type StudyPrefsState,
  type StudyUiPrefs,
  type TapWordAction,
} from './studyPrefs';

export {
  DEFAULT_USER_PROFILE,
  buildUserProficiencyProfile,
  getCachedUserProficiencyProfile,
} from './profileService';
export { loadStudySession, type LoadSessionOptions } from './sessionData';
export {
  useStudySession,
  type StudySessionController,
  type StudySessionStatus,
  type UseStudySessionOptions,
} from './useStudySession';
export { ListMaskView, type ListMaskViewProps } from './ListMaskView';
export {
  ZhToEnFlashcardView,
  type FlashcardFrontMode,
  type FlashcardUndoRequest,
  type ZhToEnFlashcardViewProps,
} from './ZhToEnFlashcardView';
export {
  FLIP_COMMIT_DEG,
  UNFLIPPED_AUTO_FLIP_PAUSE_MS,
  applyProgressiveResistance,
  computeHoverTransform,
  exitDirectionForFeedback,
  resolveDragFlipDirection,
  type CardExitDirection,
  type HoverTransformSample,
} from './flashcardPhysics';
export { WordLongPressSheet, type WordLongPressSheetProps } from './WordLongPressSheet';
export {
  StudyPrefsSettingsSection,
  type StudyPrefsSettingsSectionProps,
} from './StudyPrefsSettingsSection';
