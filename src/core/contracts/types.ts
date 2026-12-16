/**
 * 🔒 GLOBAL FROZEN CONTRACTS (全局唯一冻结接口契约)
 * --------------------------------------------------------
 * 铁律：任何业务模块 / AI 模型只准 import 本文件中的类型，
 * 严禁私自删改已有字段！如需扩展私有数据，请使用 PluginKVStore。
 */

import type React from 'react';

// ==========================================
// 1. 词库、单词与「明日额外加词池」核心模型
// ==========================================

export type BookCategory = 'cet4' | 'cet6' | 'kaoyan' | 'custom';

export interface Word {
  id: string;                  // 唯一ID (例如单词小写hash或UUID)
  spelling: string;            // 英文拼写, 如 "ephemeral"
  phoneticUs?: string;         // 美式音标
  phoneticUk?: string;         // 英式音标
  meanings: WordMeaning[];     // 词性与中文释义数组（供汉翻英卡片正面展示）
  syllables?: string[];        // 音节切分, 如 ["e", "phem", "er", "al"]（供炭炭式拼写拆分用）
  rootAffix?: string;          // 基础词根词缀文本
  tags?: string[];             // 标签, 如 ["cet4", "cet6", "kaoyan"]
  updatedAt: number;           // 毫秒时间戳（供双安卓设备增量合并）
}

export interface WordMeaning {
  pos: string;                 // 词性, 如 "adj.", "vt."
  zh: string;                  // 中文释义
}

export interface WordBook {
  id: string;
  title: string;               // 如 "四级核心词库"、"2027考研高频词"、"我的自定义阅读词本"
  category: BookCategory;
  totalWords: number;
  wordsPerList: number;        // 每个 List 切分词数（默认 30~50，可调）
  isShuffle: boolean;          // 正序 / 乱序切分 List
  createdAt: number;
  updatedAt: number;
}

export interface StudyList {
  id: string;                  // 如 "kaoyan_list_01"
  bookId: string;
  listIndex: number;           // List 序号 (1, 2, 3...)
  title: string;               // 如 "List 01"
  wordIds: string[];
  firstStudiedDate?: string;   // 初学日期 "YYYY-MM-DD"（用于生成炭炭式艾宾浩斯计划复习表）
  completedReviewStages: number[]; // 已完成的艾宾浩斯阶段索引，如 [0, 1, 2] 对应 1/2/4天
  updatedAt: number;
}

/**
 * 🔥 用户定制核心需求：「明日/指定日额外待背单词池」
 * 不受原定词书和每日固定新词数量限制！支持手动输入、批量粘贴、Miraa字幕点查生词一键塞入明日计划。
 */
export type ExtraWordSource = 'manual' | 'miraa_subtitle' | 'ai_tutor' | 'clipboard_batch';

export interface ExtraScheduledWord {
  id: string;
  wordId: string;
  targetDate: string;          // 计划背诵日期 "YYYY-MM-DD"（默认明天，也可指定今天加餐）
  source: ExtraWordSource;
  contextSentence?: string;    // 来源上下文原句（如在 Miraa 美剧/播客里点查时的原句）
  contextTranslation?: string;
  isConsumed: boolean;         // 是否已并入当日学习并完成初记
  createdAt: number;
  updatedAt: number;
}

// ==========================================
// 2. 艾宾浩斯记忆状态、颜色标记与复习计划表
// ==========================================

/** 炭炭风格熟练度与颜色标记：熟词(绿/剔除) | 认识(蓝) | 模糊(黄/加密复习) | 不认识/生词(红/进生词本) */
export type MasteryColorTag = 'unlearned' | 'mastered_green' | 'known_blue' | 'fuzzy_yellow' | 'unfamiliar_red';

export type PracticeMode =
  | 'list_mask'                // 炭炭经典列表遮挡式（遮英/遮汉/点击显隐/点击仅发音防误触）
  | 'zh_to_en_flashcard'       // 用户定制：正面汉语 -> 背面英文+音标+AI妙记+i+1个性化扩展
  | 'choice_quiz'              // 英译汉 / 汉译英 / 听音选义
  | 'spelling_dictation'       // 拼写默写（含音节拆分提示 + A-Z按键音 + 平板手写输入）
  | 'walkman_audio';           // 随身听磨耳朵

export interface WordStudyProgress {
  wordId: string;
  colorTag: MasteryColorTag;
  inVocabNotebook: boolean;    // 是否在生词本中
  ebbinghausStage: number;     // 当前处于艾宾浩斯第几阶段 (0 -> 1d, 1 -> 2d, 2 -> 4d, 3 -> 7d, 4 -> 15d, 5 -> 30d)
  nextReviewDate: string | null; // 下次复习日期 "YYYY-MM-DD"，熟词为 null
  totalReviewCount: number;
  wrongCount: number;          // 综合答错/标模糊或生词次数
  spellingWrongCount: number;  // 拼写默写错误次数（供导出给外部 AI Skill 重点考察！）
  unfamiliarCount?: number;    // 跨词书全局累计「不熟悉」点击红度次数（支持 20+ 级递进加深）
  unfamiliarUpdatedAt?: number; // 不熟度独立修改毫秒时间戳（+1/-1/标熟清零时刷新，避免普通学习操作覆盖不熟度）
  lastStudiedAt: number;
  lastPracticeMode?: PracticeMode;
  deviceId: string;            // 最后修改的安卓设备ID
  updatedAt: number;
}

/** 图12「我的收藏」条目（收藏的 AI 妙记、权威词典例句卡、自建助记等） */
export interface FavoriteSnippet {
  id: string;
  wordId: string;
  spelling: string;
  kind: 'mnemonic' | 'sentence' | 'ai_note';
  title: string;
  content: string;
  translation?: string;
  createdAt: number;
}

/** 每日学习队列汇总（常规新词 List + 明日额外加餐词 + 艾宾浩斯到期复习词） */
export interface DailyTaskBundle {
  date: string;                // "YYYY-MM-DD"
  plannedNewLists: StudyList[];
  extraNewWords: ExtraScheduledWord[]; // 不受限额限制的额外待背词
  dueReviewWords: Word[];      // 艾宾浩斯今日待复习单词
  dueReviewLists: StudyList[]; // 按炭炭“复习表”维度展示今日待复习的 List
}

export interface IScheduler {
  readonly id: string;
  readonly intervalsDays: number[]; // 默认 [1, 2, 4, 7, 15, 30]
  calculateNextReview(
    current: WordStudyProgress | null,
    feedback: 'know' | 'fuzzy' | 'unfamiliar' | 'mastered',
    todayDate: string
  ): Pick<WordStudyProgress, 'ebbinghausStage' | 'nextReviewDate' | 'colorTag'>;
  buildScheduleSheet(lists: StudyList[], startDate: string): Array<{
    date: string;
    newLearnListIds: string[];
    reviewListIds: string[];
  }>;
}

// ==========================================
// 3. 用户能力画像与 i+1 个性化 AI 助记/扩展
// ==========================================

export interface UserProficiencyProfile {
  targetLevel: 'cet4' | 'cet6' | 'kaoyan' | 'ielts_toefl';
  estimatedVocabSize: number;  // 估算词汇量（根据熟词率动态微调）
  masteredSampleWords: string[]; // 最近已掌握代表词（供 AI 造句联动复现）
  recentWeakWords: string[];   // 最近薄弱/拼错词（供 AI 扩展顺带串记）
  preferredAiProvider: string; // 如 'deepseek' | 'qwen' | 'glm' | 'kimi' | 'gemini_nano_local'
}

/** 汉翻英闪卡背面的 AI 个性化扩展（严格控制 i+1 难度，缓存在本地 plugin_kv） */
export interface AIWordCardBackContent {
  wordId: string;
  targetLevel: string;
  aiMnemonic: string;          // AI 妙记（词根拆解 / 谐音联想 / 图像记忆）
  collocations: Array<{ en: string; zh: string }>; // 2~3个高频地道短语搭配
  iPlusOneSentences: Array<{   // 1~2句符合用户当前水平（不超纲也不幼稚）的个性化例句
    en: string;
    zh: string;
    reusedLearnedWords: string[]; // 句中巧妙复现了你刚背过的哪些词
  }>;
  confusableCompare?: string;  // 形近/近义易混词一句话辨析
  generatedAt: number;
}

// ==========================================
// 4. Miraa 全媒介沉浸式精听 + 多格式文章阅读器契约
// ==========================================

export type StudioSourceType = 'audio' | 'video' | 'pdf' | 'docx' | 'image_ocr' | 'plain_text';

/** 词级时间戳对齐（支撑「短按选中 -> 再短按直接跳到该单词音频位置继续播放」） */
export interface WordTimingToken {
  tokenIndex: number;
  text: string;                // 原始展示词（含标点或纯词）
  normalizedWord?: string;     // 清洗后的英文单词（可查词），纯标点则为 undefined
  startMs?: number;            // 在整篇/整段音频中的起始毫秒（有原声对齐或TTS时间戳时存在）
  endMs?: number;
}

export interface MediaEpisode {
  id: string;
  title: string;
  mediaType: 'audio' | 'video';
  sourceType?: StudioSourceType; // 扩展支持 PDF / Word / 图片OCR 生成的可听可读文章
  localUriOrUrl: string;         // 音视频URI，纯文档阅读时可为空字符串 ''
  durationMs: number;
  subtitleProgress?: { done: number; total: number; failed: number; message: string };
  cues: SubtitleCue[];           // 视频为字幕句；PDF/Word/图片文章为自然段或分句列表
  createdAt: number;
  updatedAt: number;
}

export interface SubtitleCue {
  id: string;
  index: number;
  startMs: number;
  endMs: number;
  enText: string;                // 英文句子/段落
  zhText?: string;               // 双语对照翻译（纯英文阅读模式下可一键隐藏）
  wordTokens?: WordTimingToken[]; // 词级定位数组：支持短按选中、二次短按跳音频位置/朗读、长按查词
  aiGrammarNote?: string;        // AI 语境难点/连读弱读/长难句拆解缓存
}

/** Echo 回声法四步跟读记录（听原声 -> 看解析 -> 模仿录音 -> 原声对比回放） */
export interface EchoPracticeRecord {
  cueId: string;
  userRecordingUri: string;
  selfScore?: number;          // 自评或语音比对得分 (<80 播加油音, >=80 播炭炭奖励音)
  practicedAt: number;
}

// ==========================================
// 5. 自动更新外部 AI Skill 协议（供外部模型与内置口语陪练调用）
// ==========================================

/**
 * 每次完成背词/拼写/同步时，App 自动在本地同步目录输出标准 Skill 文件夹：
 * `vocab-memory-skill/SKILL.md` + `vocab-memory-skill/learning_state.json`
 * 任何支持 Skill 或文件读取的外部 AI（Antigravity / Claude / Kimi / DeepSeek / 豆包等）
 * 读取后即可精准围绕你“今天刚背的词”和“拼写易错词”与你进行全英文对话考察！
 */
export interface ExternalSkillSnapshot {
  generatedAtIso: string;
  profile: UserProficiencyProfile;
  todayDate: string;
  todayStudiedWords: Array<{
    spelling: string;
    zh: string;
    status: MasteryColorTag;
    isExtraAdded: boolean;
  }>;
  highPriorityQuizWords: Array<{ // 今日模糊词 + 拼写错词 + 艾宾浩斯反复遗忘词（要求 AI 对话必考！）
    spelling: string;
    zh: string;
    spellingWrongCount: number;
    wrongCount: number;
  }>;
  suggestedConversationPrompt: string; // 自动拼装好的外部 AI 口语陪练启动指令
}

// ==========================================
// 6. 双安卓设备（及 PC）无感互通同步契约
// ==========================================

export interface SyncRecordEnvelope<T = unknown> {
  tableName: 'word_progress' | 'extra_words' | 'study_lists' | 'word_books' | 'plugin_kv';
  recordId: string;
  payload: T;
  isDeleted?: boolean;
  deviceId: string;
  updatedAt: number;           // LWW (Last-Write-Wins) 毫秒级无冲突合并依据
}

export interface ISyncAdapter {
  readonly id: 'webdav' | 'local_file_share';
  /** false 表示适配器未启用，本次没有上传。 */
  pushChanges(changes: SyncRecordEnvelope[], skillFiles?: { skillMd: string; stateJson: string }): Promise<void | boolean>;
  pullChanges(sinceTimestamp: number): Promise<SyncRecordEnvelope[]>;
}

// ==========================================
// 7. 微内核「无伤插拔」插件注册契约 (FeaturePlugin & UI Slots)
// ==========================================

/** 预留插槽名称：新功能只需往对应插槽塞组件，零修改原有页面代码！ */
export type SlotName =
  | 'home.quickActions'        // 首页快捷功能入口区（如：随身听、拼写测试、Miraa精听、AI口语陪练）
  | 'home.extraBanner'         // 首页「明日额外加词」快捷添加条插槽
  | 'studyList.headerToolbar'  // List 顶部工具栏插槽（如：一键导出打印 PDF、本组随身听、本组互选测试）
  | 'wordItem.longPressMenu'   // 单词长按弹出菜单插槽（如：跳转欧路词典、跳转有道、加入明日必背）
  | 'wordDetail.bottomSection' // 单词详情/闪卡底部扩展插槽（如：AI妙记卡片、i+1例句卡片）
  | 'settings.section';        // 设置页扩展配置区插槽（如：WebDAV双机同步设置、AI API Key配置、导出Skill设置）

export interface SlotContextMap {
  'home.quickActions': { todayBundle: DailyTaskBundle | null };
  'home.extraBanner': { tomorrowCount: number };
  'studyList.headerToolbar': { list: StudyList; words: Word[] };
  'wordItem.longPressMenu': { word: Word; onClose: () => void };
  'wordDetail.bottomSection': { word: Word; profile: UserProficiencyProfile };
  'settings.section': Record<string, never>;
}

export interface FeatureRoute {
  path: string;                // 如 "walkman", "miraa", "pdf-export", "ai-tutor"
  title: string;
  Component: React.ComponentType<any>;
  fullScreen?: boolean;        // 若插件页自带顶栏与滚动/弹性布局（如词典抽屉、随身听、PDF导出），设为 true 避免外层套 ScrollView
}

export interface FeaturePlugin {
  id: string;                  // 唯一插件ID，如 "ext-eudic-linker"、"ext-miraa-studio"
  name: string;
  version: string;
  enabledByDefault?: boolean;
  onInit?: () => Promise<void> | void;
  routes?: FeatureRoute[];
  slots?: {
    [K in SlotName]?: React.ComponentType<SlotContextMap[K]>;
  };
}
