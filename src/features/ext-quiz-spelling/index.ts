/**
 * 工单 #08 · 文件 ⑮  ——  src/features/ext-quiz-spelling/index.ts
 * --------------------------------------------------------
 * 「拼写默写 & 英汉互选」插件对外唯一出口。
 *
 * 外部（registerAllPlugins.ts / 未来的设置页）只需要：
 *   import { quizAndSpellingPlugin } from '@features/ext-quiz-spelling';
 * 其余导出仅为便于单测与二次开发，核心页面不要直接 import 本插件内部文件。
 */

export { quizAndSpellingPlugin, quizAndSpellingPlugin as default } from './plugin';

export {
  CHOICE_KIND_OPTIONS,
  CHOICE_PRACTICE_MODE,
  CHOICE_ROUTE_PATH,
  INPUT_MODE_OPTIONS,
  QUIZ_SPELLING_PLUGIN_ID,
  SPELLING_PRACTICE_MODE,
  SPELLING_ROUTE_PATH,
  SYLLABLE_HINT_OPTIONS,
} from './types';

export type {
  ChoiceQuizKind,
  HintCell,
  HintGroup,
  QuizChoiceOption,
  QuizLoadResult,
  QuizRequest,
  QuizSourceKind,
  QuizWordItem,
  SpellingInputMode,
  SpellingOutcome,
  SyllableHintMode,
} from './types';

export {
  DEFAULT_QUIZ_PREFS,
  sanitizePrefs,
  useQuizPrefsStore,
  type QuizPrefsState,
  type QuizSpellingPrefs,
} from './quizPrefs';

export {
  buildHintModel,
  compareSpelling,
  countAnswerLetters,
  countSyllables,
  detectAppendedLetters,
  fallbackSyllables,
  formatHintText,
  inputLetterSequence,
  isLetterChar,
  lastLetterOf,
  letterCharsOf,
  lettersOnly,
  normalizeSpellingInput,
  resolveSyllables,
  type SpellingComparison,
} from './spellingUtils';

export {
  OPTION_COUNT,
  allMeaningsLabel,
  buildAllChoiceOptions,
  buildChoiceOptions,
  loadQuizData,
  meaningLabel,
  pickMeaningForQuiz,
  shuffleCopy,
  type QuizLoadOptions,
} from './quizData';

export {
  commitChoiceAnswer,
  commitSpellingResult,
  finishQuizSession,
  recordSpellingError,
} from './progressOps';

export { HintSlots, type HintSlotsProps } from './HintSlots';
export { LetterKeyboard, type LetterKeyboardProps } from './LetterKeyboard';
export {
  SegmentRow,
  SwitchRow,
  type SegmentOption,
  type SegmentRowProps,
  type SwitchRowProps,
} from './Controls';
export { QuizSummaryCard, type QuizSummaryCardProps, type SummaryLine, type SummaryTone } from './QuizSummaryCard';
export { SpellingDictationScreen } from './SpellingDictationScreen';
export { ChoiceQuizScreen } from './ChoiceQuizScreen';
export { HomeQuickActionsSlot, type HomeQuickActionsSlotProps } from './HomeQuickActionsSlot';
export { StudyListToolbarSlot, type StudyListToolbarSlotProps } from './StudyListToolbarSlot';
