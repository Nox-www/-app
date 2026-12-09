/**
 * 插件 · ext-miraa-studio · 文件 ① —— src/features/ext-miraa-studio/types.ts
 * --------------------------------------------------------
 * Miraa 全媒介工作室的「插件私有类型」。
 * 公共契约（MediaEpisode / SubtitleCue / WordTimingToken / EchoPracticeRecord /
 * StudioSourceType）一律 import 自 @core/contracts/types，此处绝不重复定义。
 * 私有数据全部经 PluginKVStore 落库（plugin_kv），不碰核心表。
 */

import type { EchoPracticeRecord, StudioSourceType } from '@core/contracts/types';

export const MIRAA_PLUGIN_ID = 'ext-miraa-studio';

/** 双模式：📖 纯看英文阅读 / 🎧 听读联动 */
export type StudioMode = 'read' | 'listen';

/** 听读联动的发声来源：原声媒体对齐 or TTS 朗读 */
export type PlaybackSourceKind = 'media' | 'tts';

/** TTS 驱动：系统离线 expo-speech / OpenAI 兼容流式 TTS 接口（逐句流水线） */
export type TtsDriverKind = 'system' | 'remote';

/** TTS 朗读风格：自然连读 / 清晰不连读 / 逐词精听 */
export type TtsReadingStyle = 'natural' | 'clear_no_liaison' | 'word_by_word';

/** OpenAI 兼容 API 配置（多模态 OCR + 流式 TTS），存 plugin_kv */
export interface AiApiConfig {
  /** 兼容 OpenAI 的 Base URL，如 https://dashscope.aliyuncs.com/compatible-mode/v1 */
  baseUrl: string;
  apiKey: string;
  /** 多模态视觉模型（图片 OCR / 提取英文正文），如 qwen-vl-max / gpt-4o */
  ocrModel: string;
  /** /audio/speech 语音合成模型，如 gpt-4o-mini-tts / cosyvoice-v1 */
  ttsModel: string;
  /** TTS 音色，如 alloy / Cherry */
  ttsVoice: string;
  /** TTS 朗读风格：natural(自然连读) / clear_no_liaison(清晰不连读) / word_by_word(逐词精听) */
  ttsStyle?: TtsReadingStyle;
  /** 无原声时是否优先走远程 TTS（false 则用系统离线 TTS） */
  remoteTtsEnabled: boolean;
}

export interface StudioPrefs {
  mode: StudioMode;
  /** 📖 阅读模式下是否显示双语译文 */
  showTranslation: boolean;
  /** 播放/朗读倍速 */
  rate: number;
  accent: 'us' | 'uk';
  /** 听读时自动滚动到当前句 */
  autoScroll: boolean;
  ai: AiApiConfig;
}

export const DEFAULT_AI_CONFIG: AiApiConfig = {
  baseUrl: '',
  apiKey: '',
  ocrModel: 'qwen-vl-max',
  ttsModel: 'gpt-4o-mini-tts',
  ttsVoice: 'alloy',
  ttsStyle: 'natural',
  remoteTtsEnabled: false,
};

export const DEFAULT_STUDIO_PREFS: StudioPrefs = {
  mode: 'listen',
  showTranslation: true,
  rate: 1,
  accent: 'us',
  autoScroll: true,
  ai: { ...DEFAULT_AI_CONFIG },
};

/** 书库列表条目（episode_index 里只存轻量摘要，正文按 id 单独取） */
export interface EpisodeSummary {
  id: string;
  title: string;
  sourceType: StudioSourceType;
  mediaType: 'audio' | 'video';
  hasMedia: boolean;
  cueCount: number;
  durationMs: number;
  createdAt: number;
  updatedAt: number;
}

export type EngineStatus = 'idle' | 'playing' | 'paused' | 'finished' | 'error';

/** 引擎实时快照（订阅式推送给 UI） */
export interface StudioSnapshot {
  status: EngineStatus;
  sourceKind: PlaybackSourceKind;
  activeCueIndex: number;
  activeTokenIndex: number;
  positionMs: number;
  durationMs: number;
  rate: number;
  /** 远程 TTS 正在合成当前句（转圈提示） */
  ttsPreparing: boolean;
  error: string | null;
}

export const INITIAL_SNAPSHOT: StudioSnapshot = {
  status: 'idle',
  sourceKind: 'tts',
  activeCueIndex: 0,
  activeTokenIndex: -1,
  positionMs: 0,
  durationMs: 0,
  rate: 1,
  ttsPreparing: false,
  error: null,
};

/**
 * 外部媒体时钟：原声播放（expo-audio AudioPlayer / expo-video VideoPlayer）
 * 由 useMiraaStudio 创建并适配成统一接口后 attach 给引擎。
 */
export interface MediaClock {
  getTimeMs(): number;
  getDurationMs(): number;
  seek(ms: number): void;
  play(): void;
  pause(): void;
  setRate(rate: number): void;
}

/** Echo 回声法四步：0 听原声 -> 1 看解析 -> 2 模仿录音 -> 3 原声对比回放 */
export type EchoStep = 0 | 1 | 2 | 3;

export interface EchoState {
  cueId: string | null;
  cueIndex: number;
  step: EchoStep;
  isRecording: boolean;
  recordingUri: string | null;
  isComparing: boolean;
  /** 当前句的历史跟读记录（含自评分） */
  records: EchoPracticeRecord[];
}

export const INITIAL_ECHO_STATE: EchoState = {
  cueId: null,
  cueIndex: -1,
  step: 0,
  isRecording: false,
  recordingUri: null,
  isComparing: false,
  records: [],
};

/** 一次多源导入的进度回调 */
export type ImportProgress = (message: string) => void;