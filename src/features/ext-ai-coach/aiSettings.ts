/**
 * 插件 · ext-ai-coach · aiSettings.ts
 * --------------------------------------------------------
 * AI 配置的持久化（plugin_kv，自动进 sync_oplog 双机同步）与客户端缓存。
 *
 * 设置页的 BaseURL / Model / API Key 全部落在这里；任何页面要发请求，
 * 统一 `await getAiClient()`，改配置后调用 `invalidateAiClientCache()` 即时生效。
 *
 * ⚠️ 安全提示：API Key 只存在本机 SQLite 的 plugin_kv。
 *    如果用户开启 WebDAV 双机同步，它会随 plugin_kv 一起上传到用户自己的私有网盘，
 *    因此设置页会明确提示用户妥善保管网盘账号。
 */

import { Platform } from 'react-native';
import { create } from 'zustand';

import { PluginKVStore } from '@core/database/PluginKVStore';
import { syncApiVaultSnapshot } from '@core/database/userCenterRepository';

import { AiClient, AiClientError } from './AiClient';
import {
  DEFAULT_AI_COACH_SETTINGS,
  type AiChatMessage,
  type AiCoachSettings,
  type AiProviderPreset,
} from './types';

export { DEFAULT_AI_COACH_SETTINGS };

/** 本插件在 plugin_kv 里的命名空间 */
export const AI_COACH_PLUGIN_ID = 'ext-ai-coach';

const SETTINGS_KV_KEY = 'ai_coach_settings_v1';

/** 主流 OpenAI 兼容服务商预设（一次填 Key，全软件查词 / 妙记 / 纠音对讲 / Miraa 通用） */
export const AI_PROVIDER_PRESETS: readonly AiProviderPreset[] = [
  {
    id: 'siliconflow',
    label: '硅基流动（推荐·一号全通）',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3',
    visionModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
    sttModel: 'FunAudioLLM/SenseVoiceSmall',
    ttsModel: 'FunAudioLLM/CosyVoice2-0.5B',
    ttsVoice: 'FunAudioLLM/CosyVoice2-0.5B:alex',
    hint: '强烈推荐：只填 1 个 Key，同时支持 DeepSeek 对话、图片 OCR、SenseVoice 语音识别与 CosyVoice2 / MOSS-TTSD / Fish-Speech 朗读。',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    visionModel: 'deepseek-chat',
    sttModel: '',
    ttsModel: '',
    ttsVoice: '',
    hint: '高性价比中文对话查词与 AI 妙记；语音朗读自动走本地高清发音与离线 TTS。',
  },
  {
    id: 'qwen',
    label: '阿里云百炼（千问）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    visionModel: 'qwen-vl-plus',
    sttModel: 'paraformer-v2',
    ttsModel: 'qwen3-tts-flash',
    ttsVoice: 'Cherry',
    hint: '通义千问接口，支持文本查词、qwen-vl-plus 截图识文与百炼原生 HTTP 语音合成（qwen3-tts-flash）。',
  },
  {
    id: 'openai',
    label: 'OpenAI / OneAPI 中转',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    visionModel: 'gpt-4o-mini',
    sttModel: 'whisper-1',
    ttsModel: 'tts-1',
    ttsVoice: 'alloy',
    hint: '标准 OpenAI 或任意聚合中转站（OneAPI / NewAPI），一处配置全功能打通。',
  },
  {
    id: 'glm',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    visionModel: 'glm-4v-flash',
    sttModel: 'glm-asr',
    ttsModel: '',
    ttsVoice: '',
    hint: 'glm-4-flash / glm-4v-flash 免费额度充足，支持日常查词与识图。',
  },
  {
    id: 'kimi',
    label: 'Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    visionModel: 'moonshot-v1-8k-vision-preview',
    sttModel: '',
    ttsModel: '',
    ttsVoice: '',
    hint: '长文本阅读与查词解析稳定流畅。',
  },
  {
    id: 'custom',
    label: '自定义网关',
    baseUrl: '',
    model: '',
    visionModel: '',
    sttModel: 'whisper-1',
    ttsModel: 'tts-1',
    ttsVoice: 'alloy',
    hint: '任何兼容 OpenAI 格式的地址（OneAPI、Ollama、vLLM）均可。',
  },
];

export interface TtsModelPreset {
  id: string;
  label: string;
  model: string;
  defaultVoiceSuffix: string;
}

/** 精选自然人声云端 TTS 模型预设（全部为公开可用模型，403 私有模型会自动跳过回退） */
export const TTS_MODEL_PRESETS: Record<string, readonly TtsModelPreset[]> = {
  siliconflow: [
    { id: 'cosyvoice2', label: 'CosyVoice2（公开稳定·8音色）', model: 'FunAudioLLM/CosyVoice2-0.5B', defaultVoiceSuffix: 'alex' },
    { id: 'moss_ttsd', label: 'MOSS-TTSD（播客级自然语调）', model: 'fnlp/MOSS-TTSD-v0.5', defaultVoiceSuffix: 'alex' },
    { id: 'fish_speech', label: 'Fish-Speech 1.5（英文极自然）', model: 'fishaudio/fish-speech-1.5', defaultVoiceSuffix: 'alex' },
  ],
  openai: [
    { id: 'gpt4o_tts', label: 'GPT-4o-mini-TTS（最自然）', model: 'gpt-4o-mini-tts', defaultVoiceSuffix: 'nova' },
    { id: 'tts1hd', label: 'TTS-1-HD（高清）', model: 'tts-1-hd', defaultVoiceSuffix: 'alloy' },
  ],
  qwen: [
    { id: 'qwen3_tts_flash', label: 'Qwen3-TTS-Flash（百炼原生·推荐）', model: 'qwen3-tts-flash', defaultVoiceSuffix: 'Cherry' },
    { id: 'qwen3_tts_instruct', label: 'Qwen3-TTS-Instruct（可控语调）', model: 'qwen3-tts-instruct-flash', defaultVoiceSuffix: 'Cherry' },
    { id: 'qwen_audio_31_tts', label: 'Qwen-Audio-3.1-TTS（Audio 3.1）', model: 'qwen-audio-3.1-tts-flash', defaultVoiceSuffix: 'Cherry' },
  ],
};

export interface TtsVoicePreset {
  id: string;
  label: string;
  voice: string;
}

/** 根据当前模型动态拼接硅基流动等平台的音色前缀 */
export function buildVoiceForModel(providerId: string, model: string, voiceKey: string): string {
  if (providerId === 'siliconflow' && model.includes('/')) {
    const bare = voiceKey.includes(':') ? voiceKey.split(':').pop() ?? voiceKey : voiceKey;
    return `${model}:${bare}`;
  }
  return voiceKey;
}

/** 各服务商常用云端 TTS 音色预设 */
export const TTS_VOICE_PRESETS: Record<string, readonly TtsVoicePreset[]> = {
  siliconflow: [
    { id: 'alex', label: 'Alex · 沉稳男声', voice: 'FunAudioLLM/CosyVoice2-0.5B:alex' },
    { id: 'anna', label: 'Anna · 温柔女声', voice: 'FunAudioLLM/CosyVoice2-0.5B:anna' },
    { id: 'bella', label: 'Bella · 甜美女声', voice: 'FunAudioLLM/CosyVoice2-0.5B:bella' },
    { id: 'benjamin', label: 'Benjamin · 磁性男声', voice: 'FunAudioLLM/CosyVoice2-0.5B:benjamin' },
    { id: 'charles', label: 'Charles · 清晰男声', voice: 'FunAudioLLM/CosyVoice2-0.5B:charles' },
    { id: 'claire', label: 'Claire · 知性女声', voice: 'FunAudioLLM/CosyVoice2-0.5B:claire' },
    { id: 'david', label: 'David · 标准男声', voice: 'FunAudioLLM/CosyVoice2-0.5B:david' },
    { id: 'diana', label: 'Diana · 活力女声', voice: 'FunAudioLLM/CosyVoice2-0.5B:diana' },
  ],
  openai: [
    { id: 'alloy', label: 'Alloy · 中性均衡', voice: 'alloy' },
    { id: 'nova', label: 'Nova · 自然女声', voice: 'nova' },
    { id: 'shimmer', label: 'Shimmer · 清亮女声', voice: 'shimmer' },
    { id: 'echo', label: 'Echo · 温润男声', voice: 'echo' },
    { id: 'onyx', label: 'Onyx · 低沉男声', voice: 'onyx' },
    { id: 'fable', label: 'Fable · 英伦叙事', voice: 'fable' },
  ],
  qwen: [
    { id: 'cherry', label: 'Cherry · 自然女声（中英双语）', voice: 'Cherry' },
    { id: 'ethan', label: 'Ethan · 阳光男声（中英双语）', voice: 'Ethan' },
    { id: 'serena', label: 'Serena · 温柔女声', voice: 'Serena' },
    { id: 'chelsie', label: 'Chelsie · 清亮女声', voice: 'Chelsie' },
  ],
};

export function findAiProviderPreset(providerId: string): AiProviderPreset | undefined {
  return AI_PROVIDER_PRESETS.find((preset) => preset.id === providerId);
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function clampTemperature(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_AI_COACH_SETTINGS.temperature;
  }
  return Math.min(1.5, Math.max(0, value));
}

/** 任何来源（旧版本 KV / 手改 JSON）都收敛成合法设置，永不抛错 */
export function sanitizeAiCoachSettings(raw: Partial<AiCoachSettings> | null): AiCoachSettings {
  if (raw === null || typeof raw !== 'object') {
    return { ...DEFAULT_AI_COACH_SETTINGS };
  }
  const providerId = readString(raw.providerId, DEFAULT_AI_COACH_SETTINGS.providerId);
  const preset = findAiProviderPreset(providerId);
  const baseUrl = readString(
    raw.baseUrl,
    preset !== undefined ? preset.baseUrl : DEFAULT_AI_COACH_SETTINGS.baseUrl
  );
  const model = readString(
    raw.model,
    preset !== undefined ? preset.model : DEFAULT_AI_COACH_SETTINGS.model
  );
  let ttsModel =
    typeof raw.ttsModel === 'string'
      ? raw.ttsModel.trim()
      : preset?.ttsModel ?? DEFAULT_AI_COACH_SETTINGS.ttsModel;
  let ttsVoice =
    typeof raw.ttsVoice === 'string'
      ? raw.ttsVoice.trim()
      : preset?.ttsVoice ?? DEFAULT_AI_COACH_SETTINGS.ttsVoice;

  // 自动迁移硅基流动私有不可访问模型 IndexTeam/IndexTTS-2 -> 公开可用模型
  if (ttsModel === 'IndexTeam/IndexTTS-2') {
    ttsModel = 'FunAudioLLM/CosyVoice2-0.5B';
    ttsVoice = buildVoiceForModel('siliconflow', ttsModel, ttsVoice || 'alex');
  }

  // 自动迁移阿里云百炼旧版 WebSocket 专有预设 cosyvoice-v1 / 已废弃 qwen-tts / long* -> DashScope 原生 HTTP 模型 qwen3-tts-flash
  const isDashScope = providerId === 'qwen' || /dashscope(?:-intl)?\.aliyuncs\.com/i.test(baseUrl);
  if (isDashScope) {
    if (
      !ttsModel ||
      /^cosyvoice/i.test(ttsModel) ||
      ttsModel.toLowerCase() === 'qwen-tts' ||
      ttsModel === 'gpt-4o-mini-tts' ||
      ttsModel === 'tts-1'
    ) {
      ttsModel = 'qwen3-tts-flash';
    }
    if (!ttsVoice || /^long/i.test(ttsVoice) || /^(alloy|alex|nova|echo)$/i.test(ttsVoice) || ttsVoice.includes(':')) {
      ttsVoice = 'Cherry';
    }
  }

  return {
    providerId,
    baseUrl,
    model,
    apiKey:
      typeof raw.apiKey === 'string'
        ? raw.apiKey.replace(/[\s\u200B-\u200D\uFEFF]/g, '')
        : '',
    temperature: clampTemperature(raw.temperature),
    visionModel: readString(raw.visionModel, preset?.visionModel ?? model),
    sttModel:
      typeof raw.sttModel === 'string'
        ? raw.sttModel.trim()
        : preset?.sttModel ?? DEFAULT_AI_COACH_SETTINGS.sttModel,
    ttsModel,
    ttsVoice,
    ttsStyle:
      raw.ttsStyle === 'clear_no_liaison' || raw.ttsStyle === 'word_by_word'
        ? raw.ttsStyle
        : 'natural',
    remoteTtsEnabled: raw.remoteTtsEnabled === true,
    autoGenerateCard:
      typeof raw.autoGenerateCard === 'boolean'
        ? raw.autoGenerateCard
        : DEFAULT_AI_COACH_SETTINGS.autoGenerateCard,
    autoExportSkill:
      typeof raw.autoExportSkill === 'boolean'
        ? raw.autoExportSkill
        : DEFAULT_AI_COACH_SETTINGS.autoExportSkill,
  };
}

export function isAiConfigured(settings: AiCoachSettings): boolean {
  return (
    settings.baseUrl.trim().length > 0 &&
    settings.model.trim().length > 0 &&
    settings.apiKey.trim().length > 0
  );
}

/** 设置页展示用：sk-abcd••••wxyz（永不完整泄露） */
export function maskApiKey(apiKey: string): string {
  const key = apiKey.trim();
  if (key.length === 0) return '未填写';
  if (key.length <= 8) return '••••' + key.slice(-2);
  return key.slice(0, 4) + '••••••' + key.slice(-4);
}

// ==========================================================
// Zustand 设置仓库
// ==========================================================

interface AiCoachSettingsState {
  settings: AiCoachSettings;
  loaded: boolean;
  loadError: string | null;
}

export const useAiCoachSettingsStore = create<AiCoachSettingsState>()(() => ({
  settings: { ...DEFAULT_AI_COACH_SETTINGS },
  loaded: false,
  loadError: null,
}));

let loadPromise: Promise<void> | null = null;

/** 幂等加载（插件 onInit 与任意页面都可重复调用） */
export function ensureAiCoachSettingsLoaded(): Promise<void> {
  if (useAiCoachSettingsStore.getState().loaded) return Promise.resolve();
  if (loadPromise !== null) return loadPromise;

  loadPromise = (async () => {
    try {
      const stored = await PluginKVStore.get<Partial<AiCoachSettings>>(
        AI_COACH_PLUGIN_ID,
        SETTINGS_KV_KEY
      );
      useAiCoachSettingsStore.setState({
        settings: sanitizeAiCoachSettings(stored),
        loaded: true,
        loadError: null,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[ext-ai-coach] 读取 AI 设置失败，使用默认值：', error);
      useAiCoachSettingsStore.setState((state) => ({
        settings: state.settings,
        loaded: true,
        loadError: message,
      }));
    } finally {
      loadPromise = null;
    }
  })();

  return loadPromise;
}

export async function loadAiCoachSettings(): Promise<AiCoachSettings> {
  await ensureAiCoachSettingsLoaded();
  return useAiCoachSettingsStore.getState().settings;
}

export async function saveAiCoachSettings(next: AiCoachSettings): Promise<AiCoachSettings> {
  const clean = sanitizeAiCoachSettings(next);
  await PluginKVStore.set(AI_COACH_PLUGIN_ID, SETTINGS_KV_KEY, clean);
  void syncApiVaultSnapshot({
    providerId: clean.providerId,
    baseUrl: clean.baseUrl,
    model: clean.model,
    apiKey: clean.apiKey,
  }).catch(() => undefined);
  invalidateAiClientCache();
  useAiCoachSettingsStore.setState({ settings: clean, loaded: true, loadError: null });
  return clean;
}

export async function patchAiCoachSettings(
  patch: Partial<AiCoachSettings>
): Promise<AiCoachSettings> {
  const current = await loadAiCoachSettings();
  return saveAiCoachSettings({ ...current, ...patch });
}

// ==========================================================
// 客户端缓存
// ==========================================================

let cachedClient: { signature: string; client: AiClient } | null = null;

export function invalidateAiClientCache(): void {
  cachedClient = null;
}

/** 取当前配置对应的客户端；配置变化后自动重建 */
export async function getAiClient(forceRebuild = false): Promise<AiClient> {
  const settings = await loadAiCoachSettings();
  if (!isAiConfigured(settings)) {
    throw new AiClientError(
      'not_configured',
      '还没有配置 AI 模型。请到「我的 / 设置 → 🤖 AI 教练」填写 BaseURL、Model 与 API Key。'
    );
  }
  const signature = [
    settings.baseUrl,
    settings.model,
    settings.apiKey,
    String(settings.temperature),
  ].join('|');
  if (!forceRebuild && cachedClient !== null && cachedClient.signature === signature) {
    return cachedClient.client;
  }
  const client = new AiClient({
    baseUrl: settings.baseUrl,
    model: settings.model,
    apiKey: settings.apiKey,
    temperature: settings.temperature,
    timeoutMs: 45000,
  });
  cachedClient = { signature, client };
  return client;
}

/** 给外部（如测试连接）直接用一套临时配置建客户端 */
export function createAiClientFromSettings(settings: AiCoachSettings): AiClient {
  return new AiClient({
    baseUrl: settings.baseUrl,
    model: settings.model,
    apiKey: settings.apiKey,
    temperature: settings.temperature,
    timeoutMs: 45000,
  });
}

/** 统一的练习用 system 消息（外部想快速验证客户端时可复用） */
export const AI_CLIENT_PING_MESSAGES: readonly AiChatMessage[] = [
  { role: 'system', content: '你是接口连通性检测助手。' },
  { role: 'user', content: '只回复：可用' },
];

function resolveOpenAiRootUrl(baseUrl: string): string {
  let url = baseUrl.trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  url = url.replace(/\/+$/, '');
  url = url.replace(/\/chat\/completions$/i, '');
  if (/\/v\d+(\.\d+)?$/i.test(url)) return url;
  return url + '/v1';
}

/**
 * 统一语音识别（STT）：调用全局 AI 接口中心的 /audio/transcriptions 将录音转为英文文本。
 * 兼容硅基流动 SenseVoiceSmall（免费）、OpenAI Whisper、OneAPI 等。
 */
export async function transcribeSpeechAudio(audioUri: string): Promise<string> {
  const settings = await loadAiCoachSettings();
  if (!settings.apiKey.trim() || !settings.baseUrl.trim()) {
    throw new AiClientError(
      'not_configured',
      '尚未填写统一 AI 接口 Key。请先在「设置 → 统一 AI 接口中心」填入 API Key（推荐硅基流动，免费支持语音识别）。'
    );
  }
  const sttModel = settings.sttModel.trim() || 'FunAudioLLM/SenseVoiceSmall';
  const endpoint = resolveOpenAiRootUrl(settings.baseUrl) + '/audio/transcriptions';

  const formData = new FormData();
  if (Platform.OS === 'web') {
    const blobResp = await fetch(audioUri);
    const blob = await blobResp.blob();
    formData.append('file', blob, 'speech.webm');
  } else {
    const ext = audioUri.split('.').pop()?.toLowerCase() ?? 'm4a';
    const mime = ext === 'wav' ? 'audio/wav' : ext === 'mp3' ? 'audio/mpeg' : 'audio/mp4';
    formData.append('file', {
      uri: audioUri,
      name: `speech.${ext}`,
      type: mime,
    } as unknown as Blob);
  }
  formData.append('model', sttModel);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + settings.apiKey.trim(),
      },
      body: formData,
      signal: controller.signal,
    });
    const rawText = await resp.text();
    if (!resp.ok) {
      throw new AiClientError(
        'http',
        `当前服务商不支持语音转文字（HTTP ${resp.status}）。建议在「设置 → 统一 AI 接口中心」选用硅基流动或 OpenAI 中转，或直接在下方输入英文对话。`
      );
    }
    try {
      const parsed = JSON.parse(rawText) as { text?: string };
      return (parsed.text ?? '').trim();
    } catch {
      return rawText.trim();
    }
  } finally {
    clearTimeout(timer);
  }
}
