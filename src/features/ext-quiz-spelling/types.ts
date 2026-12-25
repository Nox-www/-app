/**
 * 工单 #08 · 文件 ①  ——  src/features/ext-quiz-spelling/types.ts
 * --------------------------------------------------------
 * 「拼写默写 + 英汉互选」插件的内部类型与常量。
 *
 * 铁律遵守说明：
 *   - 只 import `@core/contracts/types` 的冻结契约，绝不新增/修改核心字段；
 *   - 插件私有偏好全部走 PluginKVStore（pluginId = 'ext-quiz-spelling'），不建表、不 ALTER；
 *   - 练习模式严格使用契约里已有的 PracticeMode：
 *       'spelling_dictation' / 'choice_quiz'。
 */

import type { PracticeMode, Word, WordMeaning } from '@core/contracts/types';

/** 本插件在 plugin_kv / FeatureRegistry 里的唯一 ID */
export const QUIZ_SPELLING_PLUGIN_ID = 'ext-quiz-spelling';

/** 两个路由页在 app/plugin/[route].tsx 里的 path */
export const SPELLING_ROUTE_PATH = 'spelling-dictation';
export const CHOICE_ROUTE_PATH = 'choice-quiz';

/** 写入 word_progress.last_practice_mode 的口径 */
export const SPELLING_PRACTICE_MODE: PracticeMode = 'spelling_dictation';
export const CHOICE_PRACTICE_MODE: PracticeMode = 'choice_quiz';

// ==========================================================
// 1. 拼写默写：音节提示档位 / 输入方式
// ==========================================================

/**
 * 炭炭式音节拆分提示档位：
 *   - off             完全不给提示，只按音节数量给出空格子
 *   - first_letter    每个音节揭示首字母，其余留空（a | b _ _ | d _ _）
 *   - first_syllable  首音节整段揭示，其余音节仍只揭首字母（最温和）
 */
export type SyllableHintMode = 'off' | 'first_letter' | 'first_syllable';

/**
 * 拼写输入方式：
 *   - system   安卓系统键盘（平板可直接切到手写笔输入法在框里书写）
 *   - builtin  内置 A-Z 软键盘（每敲一个字母触发 AudioService 按键音）
 */
export type SpellingInputMode = 'system' | 'builtin';

export const SYLLABLE_HINT_OPTIONS: ReadonlyArray<{
  mode: SyllableHintMode;
  label: string;
  hint: string;
}> = [
  { mode: 'off', label: '无提示', hint: '只按音节给出空格子，全凭回忆' },
  { mode: 'first_letter', label: '首字母', hint: 'abandon → a | b _ _ | d _ _' },
  { mode: 'first_syllable', label: '首音节', hint: 'absorb → a b | s _ _ _' },
];

export const INPUT_MODE_OPTIONS: ReadonlyArray<{
  mode: SpellingInputMode;
  label: string;
  hint: string;
}> = [
  { mode: 'system', label: '系统键盘', hint: '安卓输入法；平板可切手写笔直接在框里书写' },
  { mode: 'builtin', label: '内置键盘', hint: 'A-Z 软键盘，每次敲击都带按键音' },
];

// ==========================================================
// 2. 音节提示格模型（字母格 / 分隔格）
// ==========================================================

export interface HintCell {
  /** 答案在该下标上的原始字符（保留大小写与连字符） */
  char: string;
  /** 在 word.spelling 中的字符下标 */
  index: number;
  /** letter = 需要默写的字母；gap = 空格 / 连字符 / 撇号等分隔符 */
  kind: 'letter' | 'gap';
  /** 该字母是否被提示直接揭示 */
  revealed: boolean;
}

export interface HintGroup {
  cells: HintCell[];
  /** 纯分隔符组（短语里的空格），渲染时不画「|」 */
  isGapGroup: boolean;
}

// ==========================================================
// 3. 英汉互选：题型与选项
// ==========================================================

/** 英译汉 / 汉译英 / 听音选义（统一四选一） */
export type ChoiceQuizKind = 'en_to_zh' | 'zh_to_en' | 'audio_to_zh';

export const CHOICE_KIND_OPTIONS: ReadonlyArray<{
  kind: ChoiceQuizKind;
  label: string;
  shortLabel: string;
  hint: string;
}> = [
  { kind: 'en_to_zh', label: '英译汉', shortLabel: '英→汉', hint: '看英文拼写，选中文释义' },
  { kind: 'zh_to_en', label: '汉译英', shortLabel: '汉→英', hint: '看中文释义，选英文拼写' },
  { kind: 'audio_to_zh', label: '听音选义', shortLabel: '听→汉', hint: '只听发音，选中文释义' },
];

export interface QuizChoiceOption {
  id: string;
  /** 该选项对应的真实单词 ID（用于答题后查看对应词义/发音/长按查词） */
  wordId: string;
  /** 选项展示文本（中文释义或英文拼写） */
  label: string;
  isCorrect: boolean;
}

// ==========================================================
// 4. 会话装载结果
// ==========================================================

/** 本轮题目来源：指定 List / 今日任务 / 已学单词 / 熟知词 / 星标单词 / 本书已学 / 不熟度排行 / 自定义词集 */
export type QuizSourceKind =
  | 'list'
  | 'today'
  | 'notebook'
  | 'mastered'
  | 'starred'
  | 'learned'
  | 'unfamiliar_rank'
  | 'custom';

export interface QuizRequest {
  source: QuizSourceKind;
  listId: string | null;
  /** 自定义词 ID 列表（如首页加餐单元、词本自定义集合） */
  wordIds?: readonly string[] | null;
  /** 熟词归位回顾节点（如第 7/15/30 天）开启时，保留熟词共同参与测验 */
  includeMastered?: boolean;
  /** 本轮最多考多少个词；null 表示用默认上限 */
  limit: number | null;
}

/** 一个可考单元：单词 + 本轮固定考察的那条释义（装载时定死，避免重渲染跳题面） */
export interface QuizWordItem {
  key: string;
  word: Word;
  meaning: WordMeaning;
}

export interface QuizLoadResult {
  title: string;
  subtitle: string;
  items: QuizWordItem[];
  /** 同词书干扰项候选池（含本轮题目词本身） */
  distractorPool: Word[];
}

/** 默写单词的收尾方式 */
export type SpellingOutcome = 'correct' | 'revealed';
