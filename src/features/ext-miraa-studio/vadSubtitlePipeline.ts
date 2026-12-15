/**
 * src/features/ext-miraa-studio/vadSubtitlePipeline.ts
 * --------------------------------------------------------
 * Parro 精听「本地硬件抽轨 + 本地声学 VAD 静音切片 + 流式并发双语字幕」全流程引擎：
 *   1. 本地极速抽 16kHz 单声道 PCM：
 *        - Android：调用原生硬件 MediaExtractor + MediaCodec 模块（modules/parro-audio-extractor），
 *          几百 MB 的 MP4 长视频也能在 1~2 秒内流式解出 16kHz WAV，零重度依赖
 *        - Web：直接用浏览器原生 AudioContext + OfflineAudioContext 本地重采样至 16kHz
 *   2. 本地声学能量 VAD 精准切句：
 *        - 20ms 帧能量扫描 + 自适应底噪阈值，自动剔除片头曲、BGM 空白与长静音
 *        - 按真实换气停顿切为 2.2s~14s 的人声小切片（每片仅 100~350KB），天生锁定物理级精准 [startMs, endMs]
 *   3. 分段识别、退避重试 + 批量大模型中文翻译：
 *        - 复用「统一 AI 接口中心」API Key（硅基流动 SenseVoiceSmall / OpenAI whisper-1）
 *        - 前 2~3 句识别完成即刻流式刷新 UI 并增量落盘 SQLite，用户无需干等即可边播边看双语字幕
 */

import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

import type { SubtitleCue, WordTimingToken } from '@core/contracts/types';
import { createAiClientFromSettings, loadAiCoachSettings } from '@features/ext-ai-coach/aiSettings';

import {
  extractMono16kWavNative,
  hasNativeAudioExtractor,
} from '../../../modules/parro-audio-extractor';
import { makeId, tokenizeWithSpans } from './textUtils';
import type { AiApiConfig } from './types';

const TARGET_SAMPLE_RATE = 16000;
const FRAME_MS = 20;
const SAMPLES_PER_FRAME = (TARGET_SAMPLE_RATE * FRAME_MS) / 1000; // 320 samples
const ASR_CONCURRENCY = 2;
const ASR_TIMEOUT_MS = 45000;
const SENSE_VOICE = 'FunAudioLLM/SenseVoiceSmall';

interface SpeechIsland {
  startMs: number;
  endMs: number;
}

interface VadAudioChunk {
  index: number;
  startMs: number;
  endMs: number;
  startSample: number;
  endSample: number;
  /** 相对于本切片起点的真实发声子区间（用于词级卡拉 OK 时间轴映射） */
  relativeIslands: SpeechIsland[];
}

export interface VadPipelineOptions {
  mediaUri: string;
  previousCues?: readonly SubtitleCue[];
  onCount?: (done: number, total: number, failed: number) => void;
  fallbackAiConfig?: AiApiConfig;
  signal?: { cancelled: boolean };
  onProgress?: (statusText: string) => void;
  onIncomplete?: (failed: number, reason: string) => void;
  /** 每完成一批识别/翻译实时回调，驱动播放器边听边刷出字幕并增量落库 */
  onPartialCues?: (cues: SubtitleCue[], doneCount: number, totalCount: number) => Promise<void> | void;
}

// ==========================================================
// 1. 统一 AI 凭证解析（优先读统一 AI 接口中心，兜底读精听旧配置）
// ==========================================================

interface ResolvedAsrCredentials {
  baseUrl: string;
  apiKey: string;
  sttModel: string;
}

async function resolveAsrCredentials(fallback?: AiApiConfig): Promise<ResolvedAsrCredentials> {
  const unified = await loadAiCoachSettings();
  const apiKey = (unified.apiKey || fallback?.apiKey || '').trim();
  const baseUrl = (unified.baseUrl || fallback?.baseUrl || '').trim().replace(/\/+$/, '');
  const isSilicon = /siliconflow/i.test(baseUrl);
  const configured = unified.sttModel.trim();
  // Older settings may contain only the publisher name or the model suffix.
  const useSenseVoice = isSilicon && (
    !configured || /^(?:FunAudioLLM(?:\/SenseVoiceSmall)?|SenseVoiceSmall)$/i.test(configured)
  );
  const sttModel = useSenseVoice ? SENSE_VOICE : configured || 'whisper-1';

  if (!apiKey || !baseUrl) {
    throw new Error('请先在「我的 → 设置 → 统一 AI 接口中心」填写 API Key 与 BaseURL');
  }
  return { baseUrl, apiKey, sttModel };
}

function resolveTranscriptionsEndpoint(baseUrl: string): string {
  const url = /^https?:\/\//i.test(baseUrl) ? baseUrl : 'https://' + baseUrl;
  const clean = url.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  if (/\/audio\/transcriptions$/i.test(clean)) return clean;
  if (/\/v\d+(\.\d+)?$/i.test(clean)) return clean + '/audio/transcriptions';
  return clean + '/v1/audio/transcriptions';
}

// ==========================================================
// 2. 跨端本地抽 16kHz 单声道 PCM（Web AudioContext / Android MediaCodec）
// ==========================================================

async function decodeMediaTo16kPcmWeb(mediaUri: string): Promise<Int16Array> {
  const AudioCtx =
    typeof window !== 'undefined'
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;
  if (!AudioCtx || typeof OfflineAudioContext === 'undefined') {
    throw new Error('当前浏览器不支持 Web Audio 本地音轨提取');
  }

  const resp = await fetch(mediaUri);
  const rawBuffer = await resp.arrayBuffer();
  const ctx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(rawBuffer.slice(0));
  } finally {
    void ctx.close().catch(() => undefined);
  }

  const targetLength = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();
  const ch = rendered.getChannelData(0);

  const pcm = new Int16Array(ch.length);
  for (let i = 0; i < ch.length; i += 1) {
    const s = Math.max(-1, Math.min(1, ch[i]));
    pcm[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return pcm;
}

async function decodeMediaTo16kPcmNative(mediaUri: string): Promise<Int16Array> {
  const tempWav = new File(Paths.cache, `parro_extract_${Date.now()}.wav`);
  try {
    await extractMono16kWavNative(mediaUri, tempWav.uri);
    const bytes = await tempWav.bytes();
    if (bytes.byteLength <= 44) {
      throw new Error('提取到的音轨为空，请确认视频包含有效声音');
    }
    const pcmByteLen = bytes.byteLength - 44;
    const sampleCount = Math.floor(pcmByteLen / 2);
    return new Int16Array(bytes.buffer, bytes.byteOffset + 44, sampleCount);
  } finally {
    try {
      if (tempWav.exists) tempWav.delete();
    } catch {
      // ignore
    }
  }
}

// ==========================================================
// 3. 本地声学能量 VAD 静音切句器（生成物理级精确时间戳切片）
// ==========================================================

function slicePcmByAcousticVad(pcm: Int16Array): VadAudioChunk[] {
  const totalSamples = pcm.length;
  const totalFrames = Math.floor(totalSamples / SAMPLES_PER_FRAME);
  if (totalFrames <= 0) return [];

  // 1. 计算每 20ms 帧的 RMS 能量
  const rawRms = new Float32Array(totalFrames);
  for (let f = 0; f < totalFrames; f += 1) {
    const offset = f * SAMPLES_PER_FRAME;
    let sumSq = 0;
    for (let i = 0; i < SAMPLES_PER_FRAME; i += 1) {
      const v = pcm[offset + i];
      sumSq += v * v;
    }
    rawRms[f] = Math.sqrt(sumSq / SAMPLES_PER_FRAME);
  }

  // 2. 3 帧平滑去毛刺
  const rms = new Float32Array(totalFrames);
  for (let f = 0; f < totalFrames; f += 1) {
    const prev = rawRms[Math.max(0, f - 1)];
    const curr = rawRms[f];
    const next = rawRms[Math.min(totalFrames - 1, f + 1)];
    rms[f] = (prev + curr * 2 + next) / 4;
  }

  // 3. 自适应计算人声激活阈值（基于 20% 底噪分位与 85% 人声峰值分位）
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const p20 = sorted[Math.floor(sorted.length * 0.2)] ?? 0;
  const p85 = sorted[Math.floor(sorted.length * 0.85)] ?? 1000;
  const threshold = Math.max(190, p20 * 2.15 + (p85 - p20) * 0.11);

  // 4. 提取连续发声岛（桥接 <= 220ms 的爆破音短停顿，过滤 < 160ms 的孤立杂音）
  const bridgeFrames = Math.round(220 / FRAME_MS); // 11 frames
  const minIslandFrames = Math.round(160 / FRAME_MS); // 8 frames

  const islands: Array<{ startFrame: number; endFrame: number }> = [];
  let inSpeech = false;
  let islandStart = 0;
  let silenceRun = 0;

  for (let f = 0; f < totalFrames; f += 1) {
    if (rms[f] >= threshold) {
      if (!inSpeech) {
        inSpeech = true;
        islandStart = f;
      }
      silenceRun = 0;
    } else if (inSpeech) {
      silenceRun += 1;
      if (silenceRun > bridgeFrames) {
        const islandEnd = f - silenceRun + 1;
        if (islandEnd - islandStart >= minIslandFrames) {
          islands.push({ startFrame: islandStart, endFrame: islandEnd });
        }
        inSpeech = false;
        silenceRun = 0;
      }
    }
  }
  if (inSpeech) {
    const islandEnd = Math.max(islandStart + 1, totalFrames - silenceRun);
    if (islandEnd - islandStart >= minIslandFrames) {
      islands.push({ startFrame: islandStart, endFrame: islandEnd });
    }
  }

  // 若整段音频极其平缓未检出明显分岛，按固定 8s 能量最低谷兜底切分
  if (islands.length === 0) {
    const fallbackChunks: VadAudioChunk[] = [];
    const stepSamples = TARGET_SAMPLE_RATE * 8;
    let idx = 0;
    for (let s = 0; s < totalSamples; s += stepSamples) {
      const e = Math.min(totalSamples, s + stepSamples);
      const startMs = Math.round((s / TARGET_SAMPLE_RATE) * 1000);
      const endMs = Math.round((e / TARGET_SAMPLE_RATE) * 1000);
      fallbackChunks.push({
        index: idx++,
        startMs,
        endMs,
        startSample: s,
        endSample: e,
        relativeIslands: [{ startMs: 0, endMs: Math.max(100, endMs - startMs) }],
      });
    }
    return fallbackChunks;
  }

  // 5. 对超长连续发声岛（> 12s 无明显 220ms 停顿的快语速段落）在局部能量最低谷二次切开
  const maxSingleIslandFrames = Math.round(12500 / FRAME_MS);
  const targetSplitFrames = Math.round(8500 / FRAME_MS);
  const refinedIslands: Array<{ startFrame: number; endFrame: number }> = [];

  for (const isl of islands) {
    let curStart = isl.startFrame;
    while (isl.endFrame - curStart > maxSingleIslandFrames) {
      const searchFrom = curStart + Math.round(4500 / FRAME_MS);
      const searchTo = Math.min(isl.endFrame - Math.round(2000 / FRAME_MS), curStart + maxSingleIslandFrames);
      let bestFrame = Math.min(isl.endFrame - 1, curStart + targetSplitFrames);
      let minEnergy = Number.POSITIVE_INFINITY;
      for (let f = searchFrom; f <= searchTo; f += 1) {
        if (rms[f] < minEnergy) {
          minEnergy = rms[f];
          bestFrame = f;
        }
      }
      refinedIslands.push({ startFrame: curStart, endFrame: bestFrame });
      curStart = bestFrame + 1;
    }
    if (isl.endFrame > curStart) {
      refinedIslands.push({ startFrame: curStart, endFrame: isl.endFrame });
    }
  }

  // 6. 将相邻短发声岛聚合成自然句级切片（2.4s ~ 10.5s，遇到 >= 360ms 换气停顿优先断句）
  const minChunkFrames = Math.round(2400 / FRAME_MS);
  const idealMaxFrames = Math.round(10500 / FRAME_MS);
  const sentencePauseFrames = Math.round(360 / FRAME_MS);
  const padLeadFrames = Math.round(90 / FRAME_MS);
  const padTailFrames = Math.round(140 / FRAME_MS);

  const chunks: VadAudioChunk[] = [];
  let group: Array<{ startFrame: number; endFrame: number }> = [];

  const flushGroup = () => {
    if (group.length === 0) return;
    const rawStartF = Math.max(0, group[0].startFrame - padLeadFrames);
    const rawEndF = Math.min(totalFrames, group[group.length - 1].endFrame + padTailFrames);
    const startMs = rawStartF * FRAME_MS;
    const endMs = Math.max(startMs + 200, rawEndF * FRAME_MS);
    const startSample = Math.max(0, rawStartF * SAMPLES_PER_FRAME);
    const endSample = Math.min(totalSamples, rawEndF * SAMPLES_PER_FRAME);
    const relativeIslands: SpeechIsland[] = group.map((g) => ({
      startMs: Math.max(0, g.startFrame * FRAME_MS - startMs),
      endMs: Math.max(40, g.endFrame * FRAME_MS - startMs),
    }));
    chunks.push({
      index: chunks.length,
      startMs,
      endMs,
      startSample,
      endSample,
      relativeIslands,
    });
    group = [];
  };

  for (let i = 0; i < refinedIslands.length; i += 1) {
    const curr = refinedIslands[i];
    if (group.length === 0) {
      group.push(curr);
      continue;
    }
    const firstF = group[0].startFrame;
    const prevEndF = group[group.length - 1].endFrame;
    const gapFrames = curr.startFrame - prevEndF;
    const currentSpan = prevEndF - firstF;
    const nextSpan = curr.endFrame - firstF;

    if (nextSpan > idealMaxFrames || (currentSpan >= minChunkFrames && gapFrames >= sentencePauseFrames)) {
      flushGroup();
      group.push(curr);
    } else {
      group.push(curr);
    }
  }
  flushGroup();

  return chunks;
}

/** 将 PCM 采样区间编码为标准 44 字节头 16kHz 单声道 WAV 二进制 */
function encodePcmSliceToWavBytes(pcm: Int16Array, startSample: number, endSample: number): Uint8Array {
  const count = Math.max(1, endSample - startSample);
  const dataBytes = count * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let byteOffset = 44;
  for (let i = startSample; i < startSample + count; i += 1) {
    view.setInt16(byteOffset, pcm[i] ?? 0, true);
    byteOffset += 2;
  }
  return new Uint8Array(buf);
}

// ==========================================================
// 4. 切片云端 ASR 识别 + 词级卡拉 OK 对齐 + 批量中文翻译
// ==========================================================

function cleanSenseVoiceText(raw: string): string {
  // 剥离 SenseVoice 可能附带的 <|en|><|NEUTRAL|><|Speech|> 等特殊情感/语种标签
  return raw
    .replace(/<\|[^|>]+?\|>/g, ' ')
    .replace(/[🎼🎵🎶😊😔😡😰🤢😮😢😄]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

class AsrRequestError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterMs = 0) {
    super(`语音识别 HTTP ${status}：${message}`);
  }
}

async function requestTranscript(
  file: File | Blob,
  creds: ResolvedAsrCredentials,
  timeoutMs: number
): Promise<string> {
  const endpoint = resolveTranscriptionsEndpoint(creds.baseUrl);
  const models = /siliconflow/i.test(creds.baseUrl)
    ? [...new Set([creds.sttModel, SENSE_VOICE, 'TeleAI/TeleSpeechASR'])]
    : [creds.sttModel];

  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const form = new FormData();
      form.append('model', model);
      // Expo 58 fetch reads File.bytes(). A plain { uri, type, name } fails before HTTP.
      if (Platform.OS === 'web') form.append('file', file, 'segment.wav');
      else form.append('file', file);
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + creds.apiKey },
        body: form,
        signal: controller.signal,
      });
      if (!resp.ok) {
        const status = resp.status;
        if ([400, 404, 422].includes(status) && model !== models[models.length - 1]) continue;
        const message = status === 401 || status === 403
          ? '请检查统一 AI 接口中心的 API Key 和语音识别权限'
          : status === 429 ? '请求过于频繁或额度不足，请稍后重试'
          : status === 413 ? '文件过大，请使用较短的音视频'
          : status >= 500 ? '服务暂时不可用，请稍后重试'
          : `请检查接口是否支持 /audio/transcriptions 和模型 ${model}`;
        const after = resp.headers.get('retry-after');
        const waitMs = after && /^\d+$/.test(after)
          ? Number(after) * 1000
          : Math.max(0, (Date.parse(after ?? '') || 0) - Date.now());
        throw new AsrRequestError(status, message, waitMs);
      }
      const data = await resp.json() as { text?: string } | null;
      if (typeof data?.text !== 'string') throw new Error('语音识别接口未返回 text 字段，请检查模型与接口地址');
      return cleanSenseVoiceText(data.text);
    } catch (error) {
      if (controller.signal.aborted) throw new Error('语音识别请求超时，请检查网络后重试');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('未配置语音识别模型');
}

async function transcribeWavSlice(
  wavBytes: Uint8Array,
  workerSlot: number,
  creds: ResolvedAsrCredentials
): Promise<string> {
  if (Platform.OS === 'web') {
    const blob = new Blob([new Uint8Array(wavBytes)], { type: 'audio/wav' });
    return requestTranscript(blob, creds, ASR_TIMEOUT_MS);
  }
  const tempFile = new File(Paths.cache, `parro_vad_seg_${workerSlot}_${Date.now()}.wav`);
  try {
    await tempFile.write(wavBytes);
    return await requestTranscript(tempFile, creds, ASR_TIMEOUT_MS);
  } finally {
    try {
      if (tempFile.exists) tempFile.delete();
    } catch {
      // Cleanup must not mask the transcription result.
    }
  }
}

/** 利用切片内的真实发声子岛 + 音节重量，生成与视频原声严丝合缝的绝对时间词级 Token */
function buildAbsoluteWordTokens(
  enText: string,
  chunkStartMs: number,
  chunkEndMs: number,
  relativeIslands: readonly SpeechIsland[]
): WordTimingToken[] {
  const spans = tokenizeWithSpans(enText);
  if (spans.length === 0) return [];

  const chunkDuration = Math.max(120, chunkEndMs - chunkStartMs);
  const islands =
    relativeIslands.length > 0
      ? relativeIslands
      : [{ startMs: 0, endMs: chunkDuration }];
  const totalSpeechMs = Math.max(
    100,
    islands.reduce((acc, s) => acc + Math.max(20, s.endMs - s.startMs), 0)
  );

  const weights = spans.map((sp) => {
    const clean = sp.token.text.replace(/[^A-Za-z0-9]/g, '');
    const vowels = (clean.toLowerCase().match(/[aeiouy]+/g) ?? []).length;
    const punct = /[,;:]/.test(sp.token.text) ? 1.8 : /[.!?]/.test(sp.token.text) ? 2.3 : 0;
    return Math.max(1.6, Math.max(1, vowels) * 1.6 + clean.length * 0.3) + punct;
  });
  const totalW = Math.max(1, weights.reduce((a, b) => a + b, 0));

  const mapOffset = (speechOffset: number): number => {
    let rem = Math.max(0, Math.min(totalSpeechMs, speechOffset));
    for (const seg of islands) {
      const len = Math.max(20, seg.endMs - seg.startMs);
      if (rem <= len) return Math.round(chunkStartMs + seg.startMs + rem);
      rem -= len;
    }
    return chunkEndMs;
  };

  const tokens: WordTimingToken[] = [];
  let acc = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const sOff = (acc / totalW) * totalSpeechMs;
    acc += weights[i];
    const eOff = (acc / totalW) * totalSpeechMs;
    const startMs = mapOffset(sOff);
    const endMs = Math.max(startMs + 40, mapOffset(eOff));
    tokens.push({
      ...spans[i].token,
      startMs,
      endMs,
    });
  }
  return tokens;
}

/** 批量为一组已识别的英文句子补齐地道中文翻译（保持句数 1:1 严格对齐） */
async function translateCueBatchToChinese(cues: SubtitleCue[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (cues.length === 0) return map;
  try {
    const settings = await loadAiCoachSettings();
    if (!settings.apiKey.trim()) return map;
    const client = createAiClientFromSettings(settings);
    const numbered = cues.map((c, idx) => `${idx + 1}. ${c.enText}`).join('\n');
    const raw = await client.chatJson<{ translations?: string[] } | string[]>(
      [
        {
          role: 'system',
          content:
            '你是专业英语精听双语字幕译者。请将输入的英文句子逐条翻译为自然简练的中文。严格输出 JSON：{"translations":["第1句中文","第2句中文",...]}，数组长度必须与输入条数完全一致，不要漏译或合并。',
        },
        {
          role: 'user',
          content: numbered,
        },
      ],
      { maxTokens: 800, timeoutMs: 22000 }
    );
    const arr = Array.isArray(raw)
      ? raw
      : raw && Array.isArray(raw.translations)
        ? raw.translations
        : [];
    for (let i = 0; i < cues.length; i += 1) {
      const zh = typeof arr[i] === 'string' ? arr[i].trim().replace(/^\d+\.\s*/, '') : '';
      if (zh) map.set(cues[i].id, zh);
    }
  } catch {
    // 翻译偶发失败时保留英文主字幕，用户仍可在右上角点「英+中」一键重译
  }
  return map;
}

/** 当运行环境无原生抽轨器（如旧版 Expo Go）时的整文件直传降级兜底 */
async function fallbackWholeFileTranscribe(
  mediaUri: string,
  creds: ResolvedAsrCredentials,
  onProgress?: (msg: string) => void
): Promise<SubtitleCue[]> {
  const media = new File(mediaUri);
  if (!media.exists) throw new Error('本机找不到媒体文件，请重新导入');
  // Expo serializes the entire multipart body in memory when no extractor is available.
  if (media.size > 25 * 1024 * 1024) {
    throw new Error('当前环境未加载音轨提取模块，无法直接上传大文件。请使用含原生模块的 Android 安装包');
  }
  onProgress?.('未加载抽轨模块，正在上传完整媒体文件识别字幕…');
  const text = await requestTranscript(media, creds, 90000);
  if (!text) throw new Error('未从音视频中识别到有效英文语音');

  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const cues: SubtitleCue[] = sentences.map((s, idx) => ({
    id: makeId('cue_' + idx),
    index: idx,
    startMs: idx * 3500,
    endMs: (idx + 1) * 3500,
    enText: s,
    zhText: undefined,
    wordTokens: tokenizeWithSpans(s).map((sp) => sp.token),
  }));
  onProgress?.('正在生成中文双语翻译…');
  const zhMap = await translateCueBatchToChinese(cues);
  return cues.map((c) => ({ ...c, zhText: zhMap.get(c.id) ?? c.zhText }));
}

// ==========================================================
// 5. 对外主入口：执行完整「本地抽轨 -> 本地 VAD -> 流式并发双语字幕」
// ==========================================================

export async function generateAiSubtitlesWithLocalVad(
  options: VadPipelineOptions
): Promise<SubtitleCue[]> {
  const previous = options.previousCues ?? [];
  if (previous.some(c => !c.id.startsWith('vad_'))) throw new Error('已有手动字幕，已保留原文');
  const creds = await resolveAsrCredentials(options.fallbackAiConfig);

  if (Platform.OS !== 'web' && !hasNativeAudioExtractor()) {
    if (previous.length) throw new Error('补齐已有字幕需要本地抽轨模块，请使用正式 Android 版');
    const fallbackCues = await fallbackWholeFileTranscribe(
      options.mediaUri,
      creds,
      options.onProgress
    );
    if (options.signal?.cancelled) return [];
    options.onCount?.(fallbackCues.length, fallbackCues.length, 0);
    await options.onPartialCues?.(fallbackCues, fallbackCues.length, fallbackCues.length);
    return fallbackCues;
  }

  options.onProgress?.('本地硬件提取 16kHz 音轨中…');
  const pcm =
    Platform.OS === 'web'
      ? await decodeMediaTo16kPcmWeb(options.mediaUri)
      : await decodeMediaTo16kPcmNative(options.mediaUri);

  if (options.signal?.cancelled) return [];

  options.onProgress?.('本地声学 VAD 扫描人声停顿并精准切分时间轴…');
  const chunks = slicePcmByAcousticVad(pcm);
  if (chunks.length === 0) {
    throw new Error('未检测到有效人声片段，请确认音视频中包含清晰语音');
  }

  const cueSlots: Array<SubtitleCue | null> = new Array(chunks.length).fill(null);
  // Original cue.index is compacted after failures. Resume by physical time, not list order.
  const byTime = new Map(chunks.map(c => [c.startMs + ':' + c.endMs, c.index]));
  for (const cue of previous) {
    const slot = byTime.get(cue.startMs + ':' + cue.endMs);
    if (slot === undefined || cueSlots[slot]) throw new Error('音轨时间与已有字幕不匹配，已保留原字幕。请确认关联的是原视频');
    cueSlots[slot] = { ...cue, enText: cleanSenseVoiceText(cue.enText),
      zhText: cue.zhText ? cleanSenseVoiceText(cue.zhText) : undefined };
  }
  const queue = chunks.filter(chunk => !cueSlots[chunk.index]);
  const snapshot = () => cueSlots.filter((c): c is SubtitleCue => c !== null)
    .map((c, index) => ({ ...c, index }));
  const silicon = /siliconflow/i.test(creds.baseUrl);
  let done = previous.length;
  let failed = 0;
  let firstError = '';
  let stopped = false;
  let next = 0;
  let consecutiveFailures = 0;
  let nextRequest = 0;
  let interval = silicon ? 1000 : 0;
  let storageFailure: Error | undefined;
  const cancelled = () => !!options.signal?.cancelled || !!storageFailure;
  const report = (message: string) => {
    if (cancelled()) return;
    options.onCount?.(done, chunks.length, failed);
    options.onProgress?.(message);
  };
  const waitUntil = async (until: number) => {
    while (!cancelled() && Date.now() < until) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(400, until - Date.now())));
    }
  };
  // Keep the first preview; avoid appending a full episode to the sync log on every segment.
  let saves = Promise.resolve();
  let lastSaved = -1;
  let lastSavedAt = 0;
  const save = (force = false) => {
    saves = saves.then(async () => {
      if (cancelled()) return;
      if (!force && lastSaved >= 0 && done - lastSaved < 6 && Date.now() - lastSavedAt < 15000) return;
      const rows = snapshot();
      if (!rows.length) return;
      await options.onPartialCues?.(rows, done, chunks.length);
      lastSaved = done;
      lastSavedAt = Date.now();
    }).catch((error: unknown) => {
      storageFailure = new Error('字幕保存失败：' + (error instanceof Error ? error.message : String(error)));
    });
    return saves;
  };

  const attempted = new Set<string>();
  let translating = false;
  const translate = async (flush: boolean) => {
    if (translating || cancelled()) return;
    translating = true;
    try {
      while (!cancelled()) {
        const pending = snapshot().filter(c => !c.zhText?.trim() && !attempted.has(c.id));
        if (!pending.length || (!flush && pending.length < (attempted.size ? 5 : 2))) break;
        const batch = pending.slice(0, 6);
        batch.forEach(c => attempted.add(c.id));
        const translations = await translateCueBatchToChinese(batch);
        if (cancelled()) return;
        if (translations.size) {
          cueSlots.forEach((c, i) => {
            if (c && translations.has(c.id)) cueSlots[i] = { ...c, zhText: translations.get(c.id) };
          });
          await save(attempted.size <= 2);
        }
        if (!flush) break;
      }
    } finally {
      translating = false;
    }
  };

  let translation: Promise<void> | undefined;
  report('正在核对已保存的字幕，已有 ' + done + ' / ' + chunks.length + ' 段');
  const worker = async (slot: number) => {
    while (!stopped && !cancelled() && next < queue.length) {
      const chunk = queue[next++];
      const bytes = encodePcmSliceToWavBytes(pcm, chunk.startSample, chunk.endSample);
      let transcript = '';
      for (let attempt = 0; attempt < 4; attempt++) {
        await waitUntil(nextRequest);
        if (cancelled() || stopped) return;
        nextRequest = Date.now() + interval;
        try {
          transcript = await transcribeWavSlice(bytes, slot, creds);
          interval = Math.max(silicon ? 1000 : 0, interval - 250);
          consecutiveFailures = 0;
          break;
        } catch (err) {
          const status = err instanceof AsrRequestError ? err.status : 0;
          const detail = err instanceof Error ? err.message : '语音识别请求失败';
          const temporary = status === 408 || status === 429 || status >= 500 ||
            (!status && /network|fetch|timeout|超时|连接|socket|abort/i.test(detail));
          const retryAfter = err instanceof AsrRequestError ? err.retryAfterMs : 0;
          if (temporary && attempt < 3 && retryAfter <= 120000) {
            if (status === 429) interval = Math.min(6000, Math.max(2000, interval * 2));
            const delay = Math.max(retryAfter, (status === 429 ? 6000 : 1500) * 2 ** attempt);
            nextRequest = Math.max(nextRequest, Date.now() + delay);
            report(detail + '，' + Math.ceil(delay / 1000) + ' 秒后重试第 ' + (chunk.index + 1) + ' 段（' + (attempt + 1) + '/3）');
            await save(true);
            continue;
          }
          failed++;
          consecutiveFailures++;
          firstError ||= detail;
          stopped = [401, 403, 404, 429].includes(status) || consecutiveFailures >= 3;
          if (stopped) firstError = detail;
          break;
        }
      }
      if (cancelled()) return;
      if (transcript) {
        cueSlots[chunk.index] = {
          id: makeId('vad_' + chunk.index), index: chunk.index, startMs: chunk.startMs,
          endMs: chunk.endMs, enText: transcript,
          wordTokens: buildAbsoluteWordTokens(transcript, chunk.startMs, chunk.endMs, chunk.relativeIslands),
        };
        done++;
      }
      report('已识别 ' + done + ' / ' + chunks.length + ' 段' + (failed ? '，失败 ' + failed + ' 段。' + firstError : ''));
      await save();
      if (!stopped && !translating) translation = translate(false);
    }
  };
  await Promise.all(Array.from({ length: Math.min(silicon ? 1 : ASR_CONCURRENCY, queue.length) },
    (_, slot) => worker(slot)));
  if (options.signal?.cancelled) return [];
  if (storageFailure) throw storageFailure;
  if (!done) throw new Error(firstError || '没有识别到台词，请确认音视频中有人声');

  await translation;
  if (cancelled()) {
    if (storageFailure) throw storageFailure;
    return [];
  }
  failed = chunks.length - done;
  if (!stopped) {
    report('正在补齐中文翻译…');
    await translate(true);
    if (snapshot().some(c => !c.zhText?.trim())) {
      attempted.clear();
      report('正在重试未完成的中文翻译…');
      await translate(true);
    }
  }
  if (options.signal?.cancelled) return [];
  if (storageFailure) throw storageFailure;
  const missingZh = snapshot().filter(c => !c.zhText?.trim()).length;
  const reason = firstError || '部分片段没有返回语音文本';
  const summary = failed ? '有 ' + failed + ' 段未完成。' + reason : '已识别全部 ' + done + ' 段';
  report(summary + (missingZh ? '，还有 ' + missingZh + ' 句待翻译' : ''));
  await save(true);
  if (storageFailure) throw storageFailure;
  if (failed) options.onIncomplete?.(failed, reason);
  return snapshot();
}
