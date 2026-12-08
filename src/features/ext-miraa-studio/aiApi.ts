/**
 * 插件 · ext-miraa-studio · 文件 ⑥ —— src/features/ext-miraa-studio/aiApi.ts
 * --------------------------------------------------------
 * OpenAI 兼容 API 客户端（插件私有，Key/模型配置存 plugin_kv）：
 *   1. 多模态视觉 OCR：真题/外刊截图 -> 提取英文正文（/chat/completions + image_url）
 *   2. 流式 TTS：逐句合成 mp3（/audio/speech），配合引擎做「句级流水线」朗读，
 *      当前句播放时预取下一句，实现无原声文档的听读联动 + 实时词句高亮。
 * 兼容 DashScope(qwen-vl / cosyvoice)、OpenAI、OneAPI 等一切 OpenAI 形态网关。
 */

import { File } from 'expo-file-system';

import { DEFAULT_AI_CONFIG, type AiApiConfig } from './types';

const OCR_TIMEOUT_MS = 90000;
const TTS_TIMEOUT_MS = 45000;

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
    remoteTtsEnabled: record.remoteTtsEnabled === true,
  };
}

export function isOcrConfigured(cfg: AiApiConfig): boolean {
  return cfg.baseUrl.length > 0 && cfg.apiKey.length > 0 && cfg.ocrModel.length > 0;
}

export function isRemoteTtsReady(cfg: AiApiConfig): boolean {
  return cfg.remoteTtsEnabled && cfg.baseUrl.length > 0 && cfg.apiKey.length > 0 && cfg.ttsModel.length > 0;
}

// ==========================================================
// 1. HTTP 基础
// ==========================================================

function joinUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, '') + path;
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
        detail = (await response.text()).slice(0, 300);
      } catch {
        detail = '';
      }
      throw new Error(
        '[' + label + '] HTTP ' + String(response.status) + (detail.length > 0 ? '：' + detail : '')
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

/** 调用多模态视觉模型提取图片中的英文正文（返回原始文本，清洗交给 textUtils） */
export async function ocrExtractEnglish(imageUri: string, cfg: AiApiConfig): Promise<string> {
  if (!isOcrConfigured(cfg)) {
    throw new Error('[OCR] 尚未配置视觉 API：请先在「⚙️ API 设置」填写 Base URL / API Key / 视觉模型');
  }
  const file = new File(imageUri);
  if (!file.exists) throw new Error('[OCR] 图片文件不存在：' + imageUri);
  const base64 = await file.base64();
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

/** 合成一句英文到 dest 文件（mp3）。调用方负责缓存命中判断与流水线预取。 */
export async function synthesizeSentenceAudio(
  text: string,
  cfg: AiApiConfig,
  dest: File
): Promise<File> {
  if (!isRemoteTtsReady(cfg)) {
    throw new Error('[TTS] 远程 TTS 未配置或未启用');
  }
  const response = await postWithTimeout(
    joinUrl(cfg.baseUrl, '/audio/speech'),
    cfg.apiKey,
    {
      model: cfg.ttsModel,
      voice: cfg.ttsVoice,
      input: text,
      response_format: 'mp3',
    },
    TTS_TIMEOUT_MS,
    'TTS'
  );
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength < 128) {
    throw new Error('[TTS] 返回音频为空，请检查 TTS 模型与音色配置');
  }
  if (dest.exists) dest.delete();
  await dest.write(new Uint8Array(buffer));
  return dest;
}