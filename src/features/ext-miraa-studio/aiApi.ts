/**
 * 插件 · ext-miraa-studio · 文件 ⑥ —— src/features/ext-miraa-studio/aiApi.ts
 * --------------------------------------------------------
 * OpenAI 兼容 API 客户端（插件私有，Key/模型配置存 plugin_kv）：
 *   1. 多模态视觉 OCR：真题/外刊截图 -> 提取英文正文（/chat/completions + image_url）
 *   2. 流式 TTS：逐句合成 mp3（/audio/speech），配合引擎做「句级流水线」朗读，
 *      当前句播放时预取下一句，实现无原声文档的听读联动 + 实时词句高亮。
 * 兼容 DashScope(qwen-vl / cosyvoice)、OpenAI、OneAPI 等一切 OpenAI 形态网关。
 */

import { Platform } from 'react-native';
import { File } from 'expo-file-system';

import { DEFAULT_AI_CONFIG, type AiApiConfig } from './types';

const OCR_TIMEOUT_MS = 90000;
const TTS_TIMEOUT_MS = 25000;

// ==========================================================
// 0. 配置清洗
// ==========================================================

export function sanitizeAiConfig(raw: unknown): AiApiConfig {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_AI_CONFIG };
  const record = raw as Record<string, unknown>;
  const readStr = (key: string, fallback: string): string => {
    const value = record[key];
    return typeof value === 'string' ? value.trim() : fallback;
  };
  return {
    baseUrl: readStr('baseUrl', '').replace(/\/+$/, ''),
    apiKey: readStr('apiKey', ''),
    ocrModel: readStr('ocrModel', DEFAULT_AI_CONFIG.ocrModel) || DEFAULT_AI_CONFIG.ocrModel,
    ttsModel: readStr('ttsModel', DEFAULT_AI_CONFIG.ttsModel) || DEFAULT_AI_CONFIG.ttsModel,
    ttsVoice: readStr('ttsVoice', DEFAULT_AI_CONFIG.ttsVoice) || DEFAULT_AI_CONFIG.ttsVoice,
    ttsStyle:
      record.ttsStyle === 'clear_no_liaison' || record.ttsStyle === 'word_by_word'
        ? record.ttsStyle
        : 'natural',
    remoteTtsEnabled: record.remoteTtsEnabled === true,
  };
}

export function isOcrConfigured(cfg: AiApiConfig): boolean {
  return cfg.baseUrl.length > 0 && cfg.apiKey.length > 0 && cfg.ocrModel.length > 0;
}

export type RemoteTtsProtocol = 'dashscope_native' | 'siliconflow' | 'openai_speech' | 'unsupported';

export interface RemoteTtsCapability {
  supported: boolean;
  protocol: RemoteTtsProtocol;
  providerLabel: string;
  reason?: string;
}

const UNSUPPORTED_REMOTE_TTS_HOSTS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /(?:^|\/\/)(?:api\.)?deepseek\.com(?:\/|$)/i, label: 'DeepSeek 官方' },
  { pattern: /(?:^|\/\/)(?:api\.)?moonshot\.cn(?:\/|$)/i, label: 'Kimi（Moonshot）' },
  { pattern: /(?:^|\/\/)open\.bigmodel\.cn(?:\/|$)/i, label: '智谱 GLM' },
];

export function isDashScopeCodingPlan(baseUrl: string, apiKey = ''): boolean {
  return (
    /coding\.dashscope(?:-intl)?\.aliyuncs\.com/i.test(baseUrl.trim()) ||
    /^sk-sp-/i.test(apiKey.trim())
  );
}

export function isDashScopeBaseUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (/coding\.dashscope(?:-intl)?\.aliyuncs\.com/i.test(trimmed)) return false;
  return /dashscope(?:-intl)?\.aliyuncs\.com/i.test(trimmed);
}

/**
 * 服务商云端 TTS 能力矩阵：
 *   - 阿里云百炼 Coding Plan（coding.dashscope.aliyuncs.com / sk-sp-）：仅含代码对话模型，明确标记不支持云端 TTS
 *   - 阿里云百炼（标准 DashScope）：走原生 HTTPS `/api/v1/services/aigc/multimodal-generation/generation`（并兜底 `SpeechSynthesizer`）
 *   - 硅基流动（SiliconFlow）：走 OpenAI 兼容 `/audio/speech` + 公开模型自动回退
 *   - DeepSeek / Kimi / 智谱官方：明确标记不支持云端 TTS，直接给出可操作中文提示，避免发出 404 请求
 *   - OpenAI / OneAPI / 自定义网关：走标准 `/audio/speech`
 */
export function getRemoteTtsCapability(
  cfg: Pick<AiApiConfig, 'baseUrl' | 'apiKey' | 'ttsModel'>
): RemoteTtsCapability {
  const baseUrl = (cfg.baseUrl ?? '').trim();
  const apiKey = (cfg.apiKey ?? '').trim();
  if (!baseUrl || !apiKey) {
    return {
      supported: false,
      protocol: 'unsupported',
      providerLabel: '未配置',
      reason: '请先在「设置 → 统一 AI 接口中心」填写 API 地址与 API Key。',
    };
  }
  if (isDashScopeCodingPlan(baseUrl, apiKey)) {
    return {
      supported: false,
      protocol: 'unsupported',
      providerLabel: '阿里云百炼 Coding Plan',
      reason:
        '阿里云百炼 Coding Plan 套餐 Key（sk-sp-...）仅包含代码对话模型，不包含云端 TTS 语音合成；可直接使用「本机离线合成音轨」，或改用标准阿里云百炼（非 Coding Plan）/ 硅基流动 Key。',
    };
  }
  if (isDashScopeBaseUrl(baseUrl)) {
    return {
      supported: true,
      protocol: 'dashscope_native',
      providerLabel: '阿里云百炼（千问）',
    };
  }
  if (/siliconflow/i.test(baseUrl)) {
    return {
      supported: true,
      protocol: 'siliconflow',
      providerLabel: '硅基流动',
    };
  }
  for (const host of UNSUPPORTED_REMOTE_TTS_HOSTS) {
    if (host.pattern.test(baseUrl)) {
      return {
        supported: false,
        protocol: 'unsupported',
        providerLabel: host.label,
        reason: `当前服务商（${host.label}）不支持云端 TTS 音轨合成，请改用阿里云百炼（千问）、硅基流动或支持 /audio/speech 的 OpenAI 兼容中转站；日常播放可继续使用免费本地朗读。`,
      };
    }
  }
  return {
    supported: true,
    protocol: 'openai_speech',
    providerLabel: 'OpenAI 兼容接口',
  };
}

export function isRemoteTtsReady(cfg: AiApiConfig): boolean {
  if (!cfg.remoteTtsEnabled) return false;
  const cap = getRemoteTtsCapability(cfg);
  if (!cap.supported) return false;
  if (cap.protocol === 'dashscope_native') return true;
  return cfg.ttsModel.length > 0;
}

/** 将阿里云百炼兼容模式地址或域名转换为 DashScope 原生多模态语音合成 HTTP 端点 */
export function resolveDashScopeTtsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed;
  const match = withProto.match(/^(https?:\/\/[^/]+)/i);
  const origin = match ? match[1] : 'https://dashscope.aliyuncs.com';
  return `${origin}/api/v1/services/aigc/multimodal-generation/generation`;
}

/** 阿里云百炼 Qwen-Audio-3.x HTTP 语音合成端点（当 multimodal-generation 模型未开通时自动兜底尝试） */
export function resolveDashScopeSpeechEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed;
  const match = withProto.match(/^(https?:\/\/[^/]+)/i);
  const origin = match ? match[1] : 'https://dashscope.aliyuncs.com';
  return `${origin}/api/v1/services/audio/tts/SpeechSynthesizer`;
}

// ==========================================================
// 1. HTTP 基础
// ==========================================================

function joinUrl(baseUrl: string, path: string): string {
  const url = baseUrl.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|audio\/speech)$/i, '');
  const root = /^https?:\/\//i.test(url) ? url : 'https://' + url;
  return (/^https?:\/\/[^/]+$/i.test(root) ? root + '/v1' : root) + path;
}

async function postWithTimeout(
  url: string,
  apiKey: string,
  body: unknown,
  timeoutMs: number,
  label: string
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.text()).trim().slice(0, 300);
      } catch {
        detail = '';
      }
      if (label === 'TTS' && response.status === 404) {
        if (/Model not exist|model_not_found/i.test(detail)) {
          throw new Error(
            `[TTS] 语音合成模型不存在或当前账号/地域未开通（HTTP 404：${detail}）`
          );
        }
        const suffix = detail.length > 0 ? `（服务端返回：${detail}）` : '';
        throw new Error(
          `[TTS] 当前 AI 服务商接口不支持该语音合成路径（HTTP 404）${suffix}。请确认服务商预设为阿里云百炼（千问）、硅基流动或支持 /audio/speech 的 OpenAI 兼容网关，或改用本机离线合成/本地朗读。`
        );
      }
      throw new Error(
        '[' + label + '] HTTP ' + String(response.status) + (detail.length > 0 ? '：' + detail : '（服务端未返回错误详情）')
      );
    }
    return response;
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('[' + label + '] 请求超时（' + String(Math.round(timeoutMs / 1000)) + 's），请检查网络或 API 地址');
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
  }
}

// ==========================================================
// 2. 多模态视觉 OCR：截图 -> 英文正文
// ==========================================================

const OCR_SYSTEM_PROMPT =
  'You are an OCR engine for English study materials (exam papers, journal articles, textbook screenshots). ' +
  'Extract ONLY the English body text from the image. Rules: ' +
  '1) Keep original paragraph breaks; merge line-wrap hyphenation (e.g. "exam-\\nple" -> "example"). ' +
  '2) Drop page numbers, headers, footers, watermarks, question numbers and Chinese annotations. ' +
  '3) Do NOT translate, summarize, answer questions or add commentary. ' +
  '4) Output plain text only. If there is no English body text, output exactly: NO_ENGLISH_TEXT';

function imageMimeOf(uri: string): string {
  const lower = uri.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.heic')) return 'image/heic';
  return 'image/jpeg';
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (typeof item === 'object' && item !== null) {
        const record = item as Record<string, unknown>;
        if (typeof record.text === 'string') parts.push(record.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return typeof btoa === 'function' ? btoa(binary) : '';
}

async function readImageBase64(imageUri: string): Promise<string> {
  if (Platform.OS === 'web') {
    const resp = await fetch(imageUri);
    const buf = await resp.arrayBuffer();
    return arrayBufferToBase64(buf);
  }
  const file = new File(imageUri);
  if (!file.exists) throw new Error('[OCR] 图片文件不存在：' + imageUri);
  return file.base64();
}

/** 调用多模态视觉模型提取图片中的英文正文（返回原始文本，清洗交给 textUtils） */
export async function ocrExtractEnglish(imageUri: string, cfg: AiApiConfig): Promise<string> {
  if (!isOcrConfigured(cfg)) {
    throw new Error('[OCR] 尚未配置视觉 API：请先在「⚙️ API 设置」填写 Base URL / API Key / 视觉模型');
  }
  const base64 = await readImageBase64(imageUri);
  const mime = imageMimeOf(imageUri);

  const response = await postWithTimeout(
    joinUrl(cfg.baseUrl, '/chat/completions'),
    cfg.apiKey,
    {
      model: cfg.ocrModel,
      temperature: 0,
      messages: [
        { role: 'system', content: OCR_SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Extract the English body text from this image.' },
            { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + base64 } },
          ],
        },
      ],
    },
    OCR_TIMEOUT_MS,
    'OCR'
  );

  const data: unknown = await response.json();
  const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  const choices = Array.isArray(record.choices) ? record.choices : [];
  const first =
    choices.length > 0 && typeof choices[0] === 'object' && choices[0] !== null
      ? (choices[0] as Record<string, unknown>)
      : {};
  const message =
    typeof first.message === 'object' && first.message !== null
      ? (first.message as Record<string, unknown>)
      : {};
  const text = extractMessageText(message.content).trim();
  if (text.length === 0 || text === 'NO_ENGLISH_TEXT') {
    throw new Error('[OCR] 图片中没有识别到英文正文，请换一张更清晰的截图');
  }
  return text;
}

// ==========================================================
// 3. 流式 TTS：逐句合成 mp3 并落地缓存文件
// ==========================================================

/** 根据朗读风格（自然连读 / 清晰不连读）调整送入 TTS 的文本停顿 */
export function shapeTextForTtsStyle(text: string, style: AiApiConfig['ttsStyle']): string {
  const cleaned = text.trim();
  if (style !== 'clear_no_liaison') return cleaned;
  // 清晰不连读：在英文单词间加入轻微停顿提示，减少弱读与连读吞音
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length <= 2) return cleaned;
  return words
    .map((w, idx) => (idx < words.length - 1 && !/[,.;:!?]$/.test(w) ? w + ',' : w))
    .join(' ');
}

const SILICONFLOW_PUBLIC_TTS_FALLBACKS = [
  'FunAudioLLM/CosyVoice2-0.5B',
  'fnlp/MOSS-TTSD-v0.5',
  'fishaudio/fish-speech-1.5',
] as const;

const SILICONFLOW_PRESET_VOICES = new Set([
  'alex',
  'anna',
  'bella',
  'benjamin',
  'charles',
  'claire',
  'david',
  'diana',
]);

/** 记录当前会话已验证可用的硅基流动模型，避免同一篇文章每句重复试错 */
let resolvedSiliconFlowTtsModel: string | null = null;

function extractVoiceSuffix(voice: string): string {
  const trimmed = voice.trim();
  if (!trimmed) return 'alex';
  const idx = trimmed.lastIndexOf(':');
  return idx >= 0 ? trimmed.slice(idx + 1) || 'alex' : trimmed;
}

function resolveSiliconFlowVoice(model: string, rawVoice: string): string {
  const trimmed = rawVoice.trim();
  // 保留用户自定义上传音色 URI（speech:...）
  if (trimmed.startsWith('speech:')) return trimmed;
  const suffix = extractVoiceSuffix(trimmed).toLowerCase();
  const safeSuffix = SILICONFLOW_PRESET_VOICES.has(suffix) ? suffix : 'alex';
  return `${model}:${safeSuffix}`;
}

const DASHSCOPE_MULTIMODAL_TTS_MODELS = [
  'qwen3-tts-flash',
  'qwen3-tts-instruct-flash',
  'qwen3-tts-flash-2025-11-27',
  'qwen-tts-latest',
  'qwen-tts-2025-05-22',
] as const;

const DASHSCOPE_SPEECH_SYNTH_MODELS = [
  { model: 'qwen-audio-3.1-tts-flash', voice: 'longanhuan_v3.1' },
  { model: 'qwen-audio-3.0-tts-flash', voice: 'longanhuan_v3.0' },
] as const;

const DASHSCOPE_QWEN_TTS_VOICES = new Set([
  'Cherry',
  'Ethan',
  'Serena',
  'Chelsie',
  'Dylan',
  'Jada',
  'Sunny',
]);

interface DashScopeTtsRoute {
  origin: string;
  endpoint: string;
  kind: 'multimodal' | 'speech_synth';
  model: string;
  voice: string;
  minimalPayload?: boolean;
}

let resolvedDashScopeTtsRoute: DashScopeTtsRoute | null = null;

function resolveDashScopeVoice(rawVoice: string): string {
  const trimmed = rawVoice.trim();
  if (!trimmed) return 'Cherry';
  for (const preset of DASHSCOPE_QWEN_TTS_VOICES) {
    if (preset.toLowerCase() === trimmed.toLowerCase()) return preset;
  }
  // 兼容旧版百炼预设（longxiaochun / longwan 等为 CosyVoice WebSocket 音色，不适用于 Qwen-TTS HTTP）
  if (
    /^long/i.test(trimmed) ||
    /^(alloy|alex|anna|bella|nova|echo|shimmer|onyx|fable)$/i.test(trimmed) ||
    trimmed.includes(':')
  ) {
    return 'Cherry';
  }
  return trimmed;
}

function inferDashScopeLanguageType(text: string): 'English' | 'Chinese' | 'Auto' {
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (latin > 0 && cjk === 0) return 'English';
  if (cjk > 0 && latin === 0) return 'Chinese';
  return 'Auto';
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const clean = b64.replace(/\s+/g, '');
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes.buffer;
  }
  const Buf = (globalThis as { Buffer?: { from: (s: string, enc: string) => Uint8Array } }).Buffer;
  if (Buf) {
    const u8 = Buf.from(clean, 'base64');
    return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
  }
  return new ArrayBuffer(0);
}

/**
 * 将云端返回的明文 http:// 音频下载链接自动升级为 https://（阿里云百炼 DashScope 返回的
 * OSS 签名链接默认为 http://dashscope-result-*.oss-*.aliyuncs.com/...，在 Android 9+ 会直接
 * 触发 `java.net.UnknownServiceException: CLEARTEXT communication not permitted`）。
 * 阿里云 OSS 预签名 URL 对 http/https 协议头通用，直接升级 https 即可安全下载。
 */
export function upgradeAudioDownloadUrlToHttps(url: string): string {
  const trimmed = url.trim();
  if (!/^http:\/\//i.test(trimmed)) return trimmed;
  // 本地调试回环/局域网地址保持原样，其余公网音频链接统一走 HTTPS
  if (/^http:\/\/(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/^http:\/\//i, 'https://');
}

async function fetchBinaryWithTimeout(url: string, timeoutMs: number, label: string): Promise<ArrayBuffer> {
  const safeUrl = upgradeAudioDownloadUrlToHttps(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(safeUrl, { method: 'GET', signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`[${label}] 下载合成音频失败（HTTP ${resp.status}）`);
    }
    return await resp.arrayBuffer();
  } catch (error: unknown) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`[${label}] 下载合成音频超时（${Math.round(timeoutMs / 1000)}s）`);
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 阿里云百炼（DashScope）原生 HTTPS 语音合成：
 *   1. 优先尝试 /api/v1/services/aigc/multimodal-generation/generation（qwen3-tts-flash / qwen3-tts-instruct-flash / qwen-tts-latest 等），
 *      若因参数格式返回 400 自动降级为精简入参重试；
 *   2. 若全部 multimodal-generation 模型均不可用，自动兜底尝试 2026 Audio 3.x 端点 /api/v1/services/audio/tts/SpeechSynthesizer；
 *   3. 成功一次即缓存有效路由，后续句单次直达；若全部失败则汇总真实原因（不再用已废弃的 qwen-tts 掩盖首条报错）。
 */
async function synthesizeDashScopeTtsBuffer(
  shapedInput: string,
  cfg: AiApiConfig
): Promise<ArrayBuffer> {
  const multimodalEndpoint = resolveDashScopeTtsEndpoint(cfg.baseUrl);
  const speechEndpoint = resolveDashScopeSpeechEndpoint(cfg.baseUrl);
  const originMatch = multimodalEndpoint.match(/^(https?:\/\/[^/]+)/i);
  const origin = originMatch ? originMatch[1] : 'https://dashscope.aliyuncs.com';
  const voice = resolveDashScopeVoice(cfg.ttsVoice);
  const languageType = inferDashScopeLanguageType(shapedInput);

  const routes: DashScopeTtsRoute[] = [];
  const pushRoute = (route: DashScopeTtsRoute) => {
    const key = `${route.kind}|${route.model}`;
    if (!route.model.trim() || routes.some((r) => `${r.kind}|${r.model}` === key)) return;
    routes.push(route);
  };

  if (resolvedDashScopeTtsRoute && resolvedDashScopeTtsRoute.origin === origin) {
    pushRoute(resolvedDashScopeTtsRoute);
  }

  const configuredModel = cfg.ttsModel?.trim() ?? '';
  if (configuredModel && /^qwen/i.test(configuredModel) && configuredModel.toLowerCase() !== 'qwen-tts') {
    if (/^qwen-audio-3/i.test(configuredModel)) {
      pushRoute({
        origin,
        endpoint: speechEndpoint,
        kind: 'speech_synth',
        model: configuredModel,
        voice: 'longanhuan_v3.1',
      });
    } else {
      pushRoute({
        origin,
        endpoint: multimodalEndpoint,
        kind: 'multimodal',
        model: configuredModel,
        voice,
      });
    }
  }

  for (const fallback of DASHSCOPE_MULTIMODAL_TTS_MODELS) {
    pushRoute({
      origin,
      endpoint: multimodalEndpoint,
      kind: 'multimodal',
      model: fallback,
      voice,
    });
  }

  for (const speechFallback of DASHSCOPE_SPEECH_SYNTH_MODELS) {
    pushRoute({
      origin,
      endpoint: speechEndpoint,
      kind: 'speech_synth',
      model: speechFallback.model,
      voice: speechFallback.voice,
    });
  }

  const attemptErrors: string[] = [];
  let lastError: unknown = null;

  const parseDashScopeAudioResponse = async (response: Response): Promise<ArrayBuffer> => {
    const contentType = response.headers.get('content-type') ?? '';
    if (/audio\/|application\/octet-stream/i.test(contentType)) {
      const bin = await response.arrayBuffer();
      if (bin.byteLength <= 128) {
        throw new Error('[TTS] 阿里云百炼返回的音频内容为空，请重试');
      }
      return bin;
    }
    const payload = (await response.json()) as {
      code?: string;
      message?: string;
      output?: {
        audio?: {
          url?: string;
          data?: string;
        };
      };
    };
    if (payload.code && payload.message && !payload.output?.audio) {
      throw new Error(`[TTS] 百炼返回错误（${payload.code}）：${payload.message}`);
    }
    const audioUrl = payload.output?.audio?.url?.trim() ?? '';
    const audioBase64 = payload.output?.audio?.data?.trim() ?? '';
    let buffer: ArrayBuffer;
    if (audioBase64.length > 64) {
      buffer = base64ToArrayBuffer(audioBase64);
    } else if (audioUrl.length > 0) {
      buffer = await fetchBinaryWithTimeout(
        upgradeAudioDownloadUrlToHttps(audioUrl),
        TTS_TIMEOUT_MS,
        'TTS'
      );
    } else {
      throw new Error('[TTS] 阿里云百炼未返回音频数据或下载链接，请检查语音合成模型权限');
    }
    if (buffer.byteLength <= 128) {
      throw new Error('[TTS] 阿里云百炼返回的音频内容为空，请重试');
    }
    return buffer;
  };

  for (const route of routes) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const body =
          route.kind === 'speech_synth'
            ? {
                model: route.model,
                input: {
                  text: shapedInput,
                  voice: route.voice,
                  format: 'mp3',
                },
              }
            : route.minimalPayload
              ? {
                  model: route.model,
                  input: {
                    text: shapedInput,
                    voice: 'Cherry',
                  },
                }
              : {
                  model: route.model,
                  input: {
                    text: shapedInput,
                    voice: route.voice,
                    language_type: languageType,
                  },
                };

        const response = await postWithTimeout(
          route.endpoint,
          cfg.apiKey,
          body,
          TTS_TIMEOUT_MS,
          'TTS'
        );
        const buffer = await parseDashScopeAudioResponse(response);
        resolvedDashScopeTtsRoute = route;
        return buffer;
      } catch (err: unknown) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        // 鉴权/欠费错误不重试下一个模型，直接返回明确原因
        if (/401|InvalidApiKey|Arrearage|Quota/i.test(msg)) {
          throw err;
        }
        // 参数格式 400（非 Model not exist）：对同一模型剥离 language_type/自定义音色重试一次
        if (
          route.kind === 'multimodal' &&
          !route.minimalPayload &&
          attempt === 0 &&
          /HTTP 400/i.test(msg) &&
          !/Model not exist/i.test(msg)
        ) {
          route.minimalPayload = true;
          continue;
        }
        const isTransient = /429|500|502|503|504|超时|network|fetch/i.test(msg);
        if (isTransient && attempt === 0) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        attemptErrors.push(`${route.model}(${msg.includes('Model not exist') ? 'Model not exist' : msg.slice(0, 60)})`);
        console.warn('[TTS] 百炼原生模型尝试失败，自动回退下一个候选：', route.model, msg);
        break;
      }
    }
  }

  const allModelNotExist =
    attemptErrors.length > 0 && attemptErrors.every((e) => /Model not exist/i.test(e));
  if (allModelNotExist) {
    const tried = routes
      .slice(0, 4)
      .map((r) => r.model)
      .join(' / ');
    throw new Error(
      `[TTS] 阿里云百炼返回「Model not exist」（已尝试 ${tried} 等模型均不存在或未开通）。请核对：1）百炼控制台是否已开通 Qwen-TTS 语音合成；2）API Key 所属地域（北京/新加坡）与 BaseURL 是否一致；3）若是 Coding Plan 套餐 Key 则不含云端 TTS。可直接点击「改用本机离线合成」免费生成同步音轨。`
    );
  }

  if (attemptErrors.length > 0) {
    throw new Error(
      `[TTS] 阿里云百炼语音合成失败（${attemptErrors.slice(0, 2).join('；')}）。请检查百炼语音模型权限，或改用本机离线合成音轨。`
    );
  }

  throw lastError instanceof Error ? lastError : new Error('[TTS] 阿里云百炼语音合成失败');
}

/** 合成一句英文并返回原始音频二进制（MP3 或 WAV，Web/Native 均自动识别格式） */
export async function synthesizeSentenceAudioBuffer(
  text: string,
  cfg: AiApiConfig
): Promise<ArrayBuffer> {
  const capability = getRemoteTtsCapability(cfg);
  if (!capability.supported) {
    throw new Error('[TTS] ' + (capability.reason ?? '当前服务商暂不支持云端 TTS 合成'));
  }

  const shapedInput = shapeTextForTtsStyle(text, cfg.ttsStyle);
  if (capability.protocol === 'dashscope_native') {
    return synthesizeDashScopeTtsBuffer(shapedInput, cfg);
  }

  const isSiliconFlow = capability.protocol === 'siliconflow';

  const candidates: Array<{ model: string; voice: string }> = [];
  const pushCandidate = (model: string, voice: string) => {
    if (!model || candidates.some((c) => c.model === model)) return;
    candidates.push({ model, voice });
  };

  if (isSiliconFlow) {
    // 跳过已知私有/非硅基流动的默认模型名，优先尝试用户配置或已验证可用的公开模型
    if (
      cfg.ttsModel &&
      cfg.ttsModel !== 'IndexTeam/IndexTTS-2' &&
      cfg.ttsModel !== 'gpt-4o-mini-tts' &&
      cfg.ttsModel !== 'tts-1'
    ) {
      pushCandidate(cfg.ttsModel, resolveSiliconFlowVoice(cfg.ttsModel, cfg.ttsVoice));
    }
    if (resolvedSiliconFlowTtsModel) {
      pushCandidate(
        resolvedSiliconFlowTtsModel,
        resolveSiliconFlowVoice(resolvedSiliconFlowTtsModel, cfg.ttsVoice)
      );
    }
    for (const fallbackModel of SILICONFLOW_PUBLIC_TTS_FALLBACKS) {
      pushCandidate(fallbackModel, resolveSiliconFlowVoice(fallbackModel, cfg.ttsVoice));
    }
  } else {
    pushCandidate(cfg.ttsModel || 'gpt-4o-mini-tts', cfg.ttsVoice || 'alloy');
  }

  let lastError: unknown = null;
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const body: Record<string, unknown> = {
          model: candidate.model,
          voice: candidate.voice,
          input: shapedInput,
          response_format: 'mp3',
        };
        const response = await postWithTimeout(
          joinUrl(cfg.baseUrl, '/audio/speech'),
          cfg.apiKey,
          body,
          TTS_TIMEOUT_MS,
          'TTS'
        );
        const buffer = await response.arrayBuffer();
        if (/json|text\//i.test(response.headers.get('content-type') ?? '')) {
          throw new Error('[TTS] 接口返回了文本，请检查语音合成模型、音色及接口地址');
        }
        if (buffer.byteLength <= 128) {
          throw new Error('[TTS] 返回音频为空，请检查 TTS 模型与音色配置');
        }
        if (isSiliconFlow) {
          resolvedSiliconFlowTtsModel = candidate.model;
        }
        return buffer;
      } catch (err: unknown) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        // 限流或临时服务抖动：短暂退避后同模型重试一次
        const isTransient = /429|500|502|503|504|超时|network|fetch/i.test(msg);
        if (isTransient && attempt === 0) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        const isRetryableModel =
          /400|403|404|429|500|502|503|504|30004|超时|private|not exist|does not exist|unsupported|invalid/i.test(
            msg
          );
        if (!isSiliconFlow || !isRetryableModel) {
          throw err;
        }
        console.warn('[TTS] 模型不可用或响应超时，自动回退下一个公开模型：', candidate.model, msg);
        break;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('[TTS] 云端朗读合成失败');
}

/** 合成一句英文到 dest 文件（mp3）。调用方负责缓存命中判断与流水线预取。 */
export async function synthesizeSentenceAudio(
  text: string,
  cfg: AiApiConfig,
  dest: File
): Promise<File> {
  const buffer = await synthesizeSentenceAudioBuffer(text, cfg);
  if (dest.exists) dest.delete();
  await dest.write(new Uint8Array(buffer));
  return dest;
}