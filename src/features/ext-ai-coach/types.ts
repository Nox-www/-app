/**
 * 插件 · ext-ai-coach · types.ts
 * --------------------------------------------------------
 * 本插件全部私有类型（不改动任何 core/contracts 冻结契约）：
 *   - 多模型 API 配置与服务商预设
 *   - 查词卡片 / 追问笔记的 plugin_kv 缓存形状
 *   - AI 口语陪练会话与单轮结构化回复
 *   - 外部 Skill 学习状态文件（ExternalSkillSnapshot 的超集）
 */

import type {
  ExternalSkillSnapshot,
  MasteryColorTag,
  UserProficiencyProfile,
} from '@core/contracts/types';
import type {
  UnifiedAiWordLookupResult,
  WordFollowUpMessage,
} from '@core/ai-skills/wordLookupSkill';

// ==========================================================
// 1. 通用多模型客户端
// ==========================================================

export interface AiClientConfig {
  /** 例如 https://api.deepseek.com/v1（也支持直接填 .../chat/completions） */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 0 ~ 1.5，默认 0.6 */
  temperature?: number;
  /** 单次请求超时，默认 45 秒 */
  timeoutMs?: number;
}

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiChatOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 临时覆盖本次请求的模型名 */
  model?: string;
  /** 尝试启用 OpenAI 兼容 JSON Mode（服务端不支持返回 400 时自动降级去掉并记忆） */
  responseFormatJson?: boolean;
}

export interface AiProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  visionModel?: string;
  sttModel?: string;
  ttsModel?: string;
  ttsVoice?: string;
  /** 设置页展示的一句话说明 */
  hint: string;
}

export type TtsReadingStyle = 'natural' | 'clear_no_liaison' | 'word_by_word';

export interface AiCoachSettings {
  providerId: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
  /** 统一多模态视觉 OCR 模型（供 Miraa 截图识文调用） */
  visionModel: string;
  /** 统一语音识别 STT 模型（供纠音对讲机按住说话转文字调用） */
  sttModel: string;
  /** 统一可选云端 TTS 模型与音色（失败或关闭时自动回退本地免费 TTS） */
  ttsModel: string;
  ttsVoice: string;
  ttsStyle: TtsReadingStyle;
  remoteTtsEnabled: boolean;
  /** 查词卡片未命中缓存时，是否自动生成（关闭后改为手动点按钮） */
  autoGenerateCard: boolean;
  /** 背词结束 / 拼写出错时，是否自动刷新外部 SKILL.md */
  autoExportSkill: boolean;
}

export const DEFAULT_AI_COACH_SETTINGS: AiCoachSettings = {
  providerId: 'siliconflow',
  baseUrl: 'https://api.siliconflow.cn/v1',
  model: 'deepseek-ai/DeepSeek-V3',
  apiKey: '',
  temperature: 0.6,
  visionModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
  sttModel: 'FunAudioLLM/SenseVoiceSmall',
  ttsModel: 'FunAudioLLM/CosyVoice2-0.5B',
  ttsVoice: 'FunAudioLLM/CosyVoice2-0.5B:alex',
  ttsStyle: 'natural',
  remoteTtsEnabled: false,
  autoGenerateCard: true,
  autoExportSkill: true,
};

// ==========================================================
// 2. 查词卡片与追问笔记缓存
// ==========================================================

export interface AiWordCardCacheRecord {
  wordId: string;
  spelling: string;
  result: UnifiedAiWordLookupResult;
  cachedAt: number;
}

export interface AiFollowUpCacheRecord {
  wordId: string;
  spelling: string;
  messages: WordFollowUpMessage[];
  updatedAt: number;
}

// ==========================================================
// 3. AI 口语陪练
// ==========================================================

export type TutorWordReason = '今日新学' | '明日加餐' | '今日复习' | '模糊词' | '拼错词';

export interface TutorTargetWord {
  wordId: string;
  spelling: string;
  zh: string;
  reason: TutorWordReason;
}

export interface AiTutorCorrection {
  original: string;
  better: string;
  /** 中文一句话解释（方便用户秒懂，不破坏英文对话主体） */
  whyZh: string;
}

export interface AiTutorNewWord {
  word: string;
  zh: string;
  /** 该词在教练回复中的原句片段 */
  sample?: string;
}

export interface AiTutorTurnPayload {
  reply: string;
  corrections: AiTutorCorrection[];
  newWords: AiTutorNewWord[];
}

export interface AiTutorMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  corrections?: AiTutorCorrection[];
  newWords?: AiTutorNewWord[];
  createdAt: number;
}

export interface AiTutorSession {
  date: string;
  startedAt: number;
  updatedAt: number;
  targets: TutorTargetWord[];
  messages: AiTutorMessage[];
  /** 已一键加入「明日额外待背池」的单词（小写），用于按钮去重 */
  addedSpellings: string[];
}

// ==========================================================
// 4. 外部 AI Skill 导出
// ==========================================================

export interface SkillExportCounts {
  plannedNewWords: number;
  extraAddedWords: number;
  dueReviewWords: number;
  fuzzyWords: number;
  spellingErrorWords: number;
  quizWords: number;
}

/**
 * learning_state.json 的完整形状。
 * 前 5 个字段严格满足 ExternalSkillSnapshot 契约，其余为本插件扩展字段，
 * 方便外部 AI 更精细地区分「加餐词 / 模糊词 / 拼错词」。
 */
export interface SkillLearnerOverview {
  activeBookTitle: string;
  targetVocabSize: number;
  learnedWordCount: number;
  progressPercent: number;
  masteredCount: number;
  knownCount: number;
  fuzzyCount: number;
  unfamiliarCount: number;
  dailyNewListQuota: number;
}

export interface SkillHardWordItem {
  spelling: string;
  zh: string;
  unfamiliarCount: number;
  wrongCount: number;
  spellingWrongCount: number;
  status: MasteryColorTag;
}

export interface SkillListeningItem {
  title: string;
  sourceType: string;
  cueCount: number;
}

export interface SkillRecentQuizItem {
  id: string;
  dateKey: string;
  quizKind: 'normal' | 'diagnostic';
  mode: 'spelling' | 'choice';
  sourceLabel: string;
  totalWords: number;
  firstRoundWrong: number;
  weightedErrorPct: number;
  roundCount: number;
  audioHintWordCount: number;
  retypedAfterWrongCount: number;
  skippedAfterWrongCount: number;
  totalBackspaces: number;
}

export interface SkillQuizWordTraceItem {
  spelling: string;
  meaning: string;
  dateKey: string;
  wrongAttempts: string[];
  usedAudioHint: boolean;
  retypedCorrectly: boolean;
  actions: string[];
}

export interface SkillLearningState extends ExternalSkillSnapshot {
  schemaVersion: number;
  extraAddedWords: Array<{ spelling: string; zh: string }>;
  fuzzyWords: Array<{ spelling: string; zh: string }>;
  spellingErrorWords: Array<{ spelling: string; zh: string; errorCount: number }>;
  counts: SkillExportCounts;
  /** 详细学习者全景画像（供外部 AI 替代内置教练深度分析） */
  learnerOverview?: SkillLearnerOverview;
  /** 全局历史最高不熟度 / 高频顽固词 Top 25 */
  topUnfamiliarWords?: SkillHardWordItem[];
  /** 星标重点词 Top 30 */
  starredWords?: Array<{ spelling: string; zh: string }>;
  /** 最近测验成绩与行为汇总（最多 5 场） */
  recentQuizzes?: SkillRecentQuizItem[];
  /** 最近测验逐词小动作轨迹（错拼原样、听音提示、看答案重拼、删改等，最多 25 词） */
  recentQuizMicroTraces?: SkillQuizWordTraceItem[];
  /** 最近在精听室学习过的文章 / 播客主题 */
  recentListeningEpisodes?: SkillListeningItem[];
}

export interface SkillExportMeta {
  generatedAtIso: string;
  date: string;
  directoryUri: string;
  skillMdUri: string;
  stateJsonUri: string;
  counts: SkillExportCounts;
  synced: boolean;
  syncStatus?: string;
  syncError?: string;
}

export interface SpellingErrorLogEntry {
  wordId: string;
  spelling: string;
  count: number;
  lastAt: number;
  lastInput?: string;
}

export interface SpellingErrorRecord extends SpellingErrorLogEntry {
  zh: string;
}

// ==========================================================
// 5. 学习快照（导出器与陪练页共用的内存视图）
// ==========================================================

export interface TodayLearningSnapshot {
  date: string;
  profile: UserProficiencyProfile;
  plannedWords: SnapshotWordItem[];
  extraWords: SnapshotWordItem[];
  dueReviewWords: SnapshotWordItem[];
  fuzzyWords: Array<{ wordId: string; spelling: string; zh: string }>;
  spellingErrors: SpellingErrorRecord[];
}

export interface SnapshotWordItem {
  wordId: string;
  spelling: string;
  zh: string;
  status: MasteryColorTag;
  wrongCount: number;
  spellingWrongCount: number;
}

export type SkillExportTrigger = 'manual' | 'auto' | 'boot' | 'sync_flush';
