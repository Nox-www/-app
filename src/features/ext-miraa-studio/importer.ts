/**
 * 插件 · ext-miraa-studio · 文件 ⑦ —— src/features/ext-miraa-studio/importer.ts
 * --------------------------------------------------------
 * 多源导入编排（expo-document-picker，严禁 expo-av）：
 *   🎬 音视频 MP3/MP4 (+可选 SRT/VTT 字幕)  -> 原声听读联动
 *   📄 PDF / Word(.docx) / TXT             -> 纯文档阅读 + TTS 听读
 *   🖼️ 图片（真题/外刊截图）                -> 多模态视觉 OCR 提取英文正文
 *   ✍️ 粘贴正文 / 字幕                      -> 直接生成文章流
 * 产物统一为契约 MediaEpisode（SubtitleCue[] + WordTimingToken[]），
 * 媒体文件拷贝到应用持久目录，元数据全部经 PluginKVStore 落 plugin_kv。
 */

import { Platform } from 'react-native';
import { createAudioPlayer } from 'expo-audio';
import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import { createVideoPlayer } from 'expo-video';

import type {
  EchoPracticeRecord,
  MediaEpisode,
  StudioSourceType,
  SubtitleCue,
} from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import { localStudioFile } from '@core/sync/studioMedia';
export { localStudioFile, isMissingStudioMedia } from '@core/sync/studioMedia';

import { ocrExtractEnglish } from './aiApi';
import { extractDocumentText } from './docExtract';
import { looksLikeSubtitle, parseSubtitle } from './subtitleParser';
import { alignCuesToDuration, cleanArticleText, cuesFromArticle, makeId } from './textUtils';
import { MIRAA_PLUGIN_ID, type AiApiConfig, type EpisodeSummary, type ImportProgress } from './types';

// ==========================================================
// 0. KV 键位与持久目录
// ==========================================================

const KEY_INDEX = 'episode_index';
const KEY_EP_PREFIX = 'ep:';
const KEY_ECHO_PREFIX = 'echo:';

let studioRootDir: Directory | null = null;
let mediaDir: Directory | null = null;
let echoDir: Directory | null = null;
let ttsCacheDir: Directory | null = null;

function ensureDir(dir: Directory): Directory {
  if (Platform.OS !== 'web' && typeof dir.create === 'function' && !dir.exists) {
    dir.create({ intermediates: true });
  }
  return dir;
}

export function getStudioRoot(): Directory {
  if (studioRootDir === null) studioRootDir = ensureDir(new Directory(Paths.document, 'miraa_studio'));
  return studioRootDir;
}

export function getMediaDir(): Directory {
  if (mediaDir === null) mediaDir = ensureDir(new Directory(getStudioRoot(), 'media'));
  return mediaDir;
}

export function getEchoDir(): Directory {
  if (echoDir === null) echoDir = ensureDir(new Directory(getStudioRoot(), 'echo'));
  return echoDir;
}

/** 句级 TTS 缓存目录（可再生数据放 cache，不占持久空间） */
export function getTtsCacheDir(): Directory {
  if (ttsCacheDir === null) ttsCacheDir = ensureDir(new Directory(Paths.cache, 'miraa_tts'));
  return ttsCacheDir;
}

export function ttsCacheFileFor(key: string): File {
  return new File(getTtsCacheDir(), key + '.mp3');
}

/** Echo 跟读录音的确定性文件路径（同句重录直接覆盖） */
export function echoRecordingFile(episodeId: string, cueId: string): File {
  return new File(getEchoDir(), episodeId + '_' + cueId + '.m4a');
}

// ==========================================================
// 1. 文件选择与媒体探测
// ==========================================================

export type PickedAsset = DocumentPicker.DocumentPickerAsset;

export function defaultTitleFromAssetName(name: string): string {
  return titleOf(name);
}

export async function pickMediaAsset(): Promise<PickedAsset | null> {
  return pickOne(['audio/*', 'video/*']);
}

export async function pickDocumentAsset(): Promise<PickedAsset | null> {
  return pickOne([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain',
    'image/jpeg',
    'image/png',
    'image/webp',
  ]);
}

async function pickOne(type: string | string[]): Promise<PickedAsset | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type,
    multiple: false,
    copyToCacheDirectory: true,
  });
  if (result.canceled || result.assets.length === 0) return null;
  return result.assets[0];
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function titleOf(name: string): string {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  return base.trim().length > 0 ? base.trim() : '未命名素材';
}

const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.3gp']);

function detectMediaType(asset: PickedAsset): 'audio' | 'video' {
  if ((asset.mimeType ?? '').startsWith('video/')) return 'video';
  if ((asset.mimeType ?? '').startsWith('audio/')) return 'audio';
  return VIDEO_EXTENSIONS.has(extensionOf(asset.name)) ? 'video' : 'audio';
}

/** 把选中的媒体拷贝进持久媒体库（Native 落 document 目录；Web 转为高速 Blob URL） */
export async function copyMediaToLibraryUri(asset: PickedAsset): Promise<string> {
  if (Platform.OS === 'web') {
    if (asset.uri.startsWith('blob:')) return asset.uri;
    try {
      const resp = await fetch(asset.uri);
      const blob = await resp.blob();
      return URL.createObjectURL(blob);
    } catch {
      return asset.uri;
    }
  }
  const ext = extensionOf(asset.name) || '.bin';
  const dest = new File(getMediaDir(), makeId('media') + ext);
  await new File(asset.uri).copy(dest);
  return dest.uri;
}

async function readPickedTextUri(uri: string): Promise<string> {
  if (Platform.OS === 'web') {
    const resp = await fetch(uri);
    return resp.text();
  }
  return new File(uri).text();
}

async function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 用 HTML5 Media (Web) 或 expo-audio / expo-video (Native) 探测媒体时长（严禁 expo-av） */
export async function probeDurationMs(uri: string, mediaType: 'audio' | 'video'): Promise<number> {
  if (Platform.OS === 'web' && typeof document !== 'undefined') {
    return new Promise<number>((resolve) => {
      const el = document.createElement(mediaType);
      let done = false;
      const finish = (ms: number) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        el.removeAttribute('src');
        resolve(ms);
      };
      const timer = setTimeout(() => finish(0), 5000);
      el.preload = 'metadata';
      el.onloadedmetadata = () => {
        const d = Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 1000) : 0;
        finish(d);
      };
      el.onerror = () => finish(0);
      el.src = uri;
    });
  }
  const deadline = Date.now() + 10000;
  if (mediaType === 'audio') {
    const player = createAudioPlayer({ uri });
    try {
      while (Date.now() < deadline) {
        if (player.isLoaded && player.duration > 0) return Math.round(player.duration * 1000);
        await wait(150);
      }
      return 0;
    } finally {
      try {
        player.remove();
      } catch {
        // 已被回收
      }
    }
  }
  const player = createVideoPlayer(uri);
  try {
    while (Date.now() < deadline) {
      if (player.status === 'readyToPlay' && player.duration > 0) {
        return Math.round(player.duration * 1000);
      }
      if (player.status === 'error') return 0;
      await wait(150);
    }
    return 0;
  } finally {
    try {
      player.pause();
    } catch {
      // 已被回收
    }
  }
}

// ==========================================================
// 2. Episode 组装与持久化
// ==========================================================

function buildEpisode(params: {
  title: string;
  mediaType: 'audio' | 'video';
  sourceType: StudioSourceType;
  localUriOrUrl: string;
  durationMs: number;
  cues: SubtitleCue[];
}): MediaEpisode {
  const stamp = Date.now();
  return {
    id: makeId('ep'),
    title: params.title,
    mediaType: params.mediaType,
    sourceType: params.sourceType,
    localUriOrUrl: params.localUriOrUrl,
    durationMs: params.durationMs,
    cues: params.cues,
    createdAt: stamp,
    updatedAt: stamp,
  };
}

function episodeToSummary(ep: MediaEpisode): EpisodeSummary {
  return {
    id: ep.id,
    title: ep.title,
    sourceType: ep.sourceType ?? 'plain_text',
    mediaType: ep.mediaType,
    hasMedia: ep.localUriOrUrl.length > 0,
    cueCount: ep.cues.length,
    durationMs: ep.durationMs,
    createdAt: ep.createdAt,
    updatedAt: ep.updatedAt,
  };
}

export async function listEpisodeSummaries(): Promise<EpisodeSummary[]> {
  const raw = await PluginKVStore.get<EpisodeSummary[]>(MIRAA_PLUGIN_ID, KEY_INDEX);
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      typeof item.id === 'string' &&
      typeof item.title === 'string'
  );
}

async function writeIndex(summaries: EpisodeSummary[]): Promise<void> {
  await PluginKVStore.set(MIRAA_PLUGIN_ID, KEY_INDEX, summaries);
}

/** 落库一篇文章（正文 + 索引），PluginKVStore 自动 updatedAt + sync_oplog 双机同步 */
export async function saveEpisode(ep: MediaEpisode): Promise<MediaEpisode> {
  const record: MediaEpisode = { ...ep, updatedAt: Date.now() };
  await PluginKVStore.set(MIRAA_PLUGIN_ID, KEY_EP_PREFIX + record.id, record);
  const summaries = await listEpisodeSummaries();
  const next = summaries.filter((item) => item.id !== record.id);
  next.unshift(episodeToSummary(record));
  await writeIndex(next);
  return record;
}

export async function loadEpisode(id: string): Promise<MediaEpisode | null> {
  const raw = await PluginKVStore.get<MediaEpisode>(MIRAA_PLUGIN_ID, KEY_EP_PREFIX + id);
  if (
    raw === null ||
    typeof raw !== 'object' ||
    typeof raw.id !== 'string' ||
    !Array.isArray(raw.cues)
  ) {
    return null;
  }
  const local = localStudioFile(raw.localUriOrUrl);
  return local ? { ...raw, localUriOrUrl: local.uri } : raw;
}

export async function deleteEpisode(id: string): Promise<void> {
  const ep = await loadEpisode(id);
  if (ep !== null && ep.localUriOrUrl.startsWith('file://')) {
    try {
      const file = localStudioFile(ep.localUriOrUrl);
      if (file?.exists) file.delete();
    } catch (error: unknown) {
      console.warn('[ext-miraa-studio] 媒体文件删除失败（元数据仍会移除）：', error);
    }
  }
  await PluginKVStore.remove(MIRAA_PLUGIN_ID, KEY_EP_PREFIX + id);
  await PluginKVStore.set('__sync__', 'deleted:ep:' + id, Date.now());
  await PluginKVStore.remove(MIRAA_PLUGIN_ID, KEY_ECHO_PREFIX + id);
  const summaries = await listEpisodeSummaries();
  await writeIndex(summaries.filter((item) => item.id !== id));
}

export async function renameEpisodeData(id: string, newTitle: string): Promise<MediaEpisode | null> {
  const ep = await loadEpisode(id);
  if (ep === null) return null;
  const cleaned = newTitle.trim();
  if (!cleaned) return ep;
  return saveEpisode({ ...ep, title: cleaned });
}

// ==========================================================
// 3. Echo 跟读记录持久化
// ==========================================================

export async function loadEchoRecords(episodeId: string): Promise<EchoPracticeRecord[]> {
  const raw = await PluginKVStore.get<EchoPracticeRecord[]>(MIRAA_PLUGIN_ID, KEY_ECHO_PREFIX + episodeId);
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item) => typeof item === 'object' && item !== null && typeof item.cueId === 'string'
  );
}

/** 同一句保留最新一条录音记录（文件同名覆盖），历史按时间倒序，封顶 300 条 */
export async function upsertEchoRecord(
  episodeId: string,
  record: EchoPracticeRecord
): Promise<EchoPracticeRecord[]> {
  const records = await loadEchoRecords(episodeId);
  const next = [record, ...records.filter((item) => item.cueId !== record.cueId)].slice(0, 300);
  await PluginKVStore.set(MIRAA_PLUGIN_ID, KEY_ECHO_PREFIX + episodeId, next);
  return next;
}

// ==========================================================
// 4. 导入流水线
// ==========================================================

export interface ImportOutcome {
  episode: MediaEpisode;
  warning: string | null;
}

/** 文本 -> 句子流：自动识别字幕格式，否则按文章切句 */
export function cuesFromAnyText(rawText: string): SubtitleCue[] {
  if (looksLikeSubtitle(rawText)) {
    const cues = parseSubtitle(rawText);
    if (cues.length > 0) return cues;
  }
  return cuesFromArticle(rawText);
}

export type MediaSubtitleImportMode = 'ai_vad' | 'srt_file' | 'none';

/**
 * 🎬 音视频导入（支持自定义命名 + 三种字幕模式：AI 本地 VAD 自动生成 / 选择 SRT 文件 / 仅导入媒体）
 */
export async function finalizeMediaImport(
  asset: PickedAsset,
  options: {
    customTitle?: string;
    subtitleMode: MediaSubtitleImportMode;
    onProgress: ImportProgress;
  }
): Promise<ImportOutcome> {
  const mediaType = detectMediaType(asset);
  options.onProgress('拷贝媒体到素材库…');
  const mediaUri = await copyMediaToLibraryUri(asset);
  options.onProgress('读取媒体时长…');
  const durationMs = await probeDurationMs(mediaUri, mediaType);

  let cues: SubtitleCue[] = [];
  let warning: string | null = null;
  if (options.subtitleMode === 'srt_file') {
    options.onProgress('选择 SRT / VTT 字幕文件…');
    const subAsset = await pickOne('*/*');
    if (subAsset !== null) {
      try {
        const subText = await readPickedTextUri(subAsset.uri);
        cues = parseSubtitle(subText);
        if (cues.length === 0) {
          warning = '字幕文件没有解析出英文句子，可在播放器内点「AI 生成双语字幕」自动生成。';
        }
      } catch (error: unknown) {
        warning = '字幕读取失败：' + (error instanceof Error ? error.message : String(error));
      }
    }
  }

  const finalTitle =
    typeof options.customTitle === 'string' && options.customTitle.trim().length > 0
      ? options.customTitle.trim()
      : titleOf(asset.name);

  options.onProgress('生成精听素材…');
  const episode = await saveEpisode(
    buildEpisode({
      title: finalTitle,
      mediaType,
      sourceType: mediaType,
      localUriOrUrl: mediaUri,
      durationMs,
      cues,
    })
  );
  return { episode, warning };
}

/** 保留旧签名兼容 */
export async function importMediaFlow(options: {
  confirmSubtitle: () => Promise<boolean>;
  onProgress: ImportProgress;
}): Promise<ImportOutcome | null> {
  const asset = await pickMediaAsset();
  if (asset === null) return null;
  const wantSub = await options.confirmSubtitle();
  return finalizeMediaImport(asset, {
    subtitleMode: wantSub ? 'srt_file' : 'none',
    onProgress: options.onProgress,
  });
}

/** 📄 PDF / Word(.docx) / TXT / 图片(.jpg/.png) 导入（支持自定义命名） */
export async function finalizeDocumentImport(
  asset: PickedAsset,
  options: {
    customTitle?: string;
    onProgress: ImportProgress;
    aiCfg?: AiApiConfig;
  }
): Promise<ImportOutcome> {
  const { onProgress, aiCfg } = options;
  const finalTitle =
    typeof options.customTitle === 'string' && options.customTitle.trim().length > 0
      ? options.customTitle.trim()
      : titleOf(asset.name);

  const ext = extensionOf(asset.name);
  const isImage =
    (asset.mimeType ?? '').startsWith('image/') ||
    ext === '.jpg' ||
    ext === '.jpeg' ||
    ext === '.png' ||
    ext === '.webp';

  if (isImage) {
    if (!aiCfg || !aiCfg.apiKey.trim()) {
      throw new Error('已选择图片（.jpg/.png），请先在「设置 → 统一 AI 接口中心」配置支持识图的 API Key。');
    }
    onProgress('调用视觉模型 OCR 识别图片中的英文正文…');
    const rawText = await ocrExtractEnglish(asset.uri, aiCfg);
    const cues = cuesFromArticle(cleanArticleText(rawText));
    if (cues.length === 0) {
      throw new Error('[导入] 图片 OCR 结果里没有可用英文句子，请换更清晰的图片');
    }
    const episode = await saveEpisode(
      buildEpisode({
        title: finalTitle,
        mediaType: 'audio',
        sourceType: 'image_ocr',
        localUriOrUrl: '',
        durationMs: 0,
        cues,
      })
    );
    return { episode, warning: null };
  }

  onProgress('解析文档正文…');
  const extracted = await extractDocumentText(asset.uri, asset.name, asset.mimeType);
  const cues = cuesFromAnyText(extracted.text);
  if (cues.length === 0) {
    throw new Error('[导入] 文档中没有解析出英文句子，请确认内容以英文正文为主');
  }
  onProgress('切分句子与词级对齐…');
  const episode = await saveEpisode(
    buildEpisode({
      title: finalTitle,
      mediaType: 'audio',
      sourceType: extracted.sourceType,
      localUriOrUrl: '',
      durationMs: 0,
      cues,
    })
  );
  return { episode, warning: null };
}

export async function importDocumentFlow(
  onProgress: ImportProgress,
  aiCfg?: AiApiConfig
): Promise<ImportOutcome | null> {
  const asset = await pickDocumentAsset();
  if (asset === null) return null;
  return finalizeDocumentImport(asset, { onProgress, aiCfg });
}

/** 🖼️ 图片 OCR 导入（真题/外刊截图 -> 多模态视觉 API 提取英文正文） */
export async function importImageOcrFlow(
  cfg: AiApiConfig,
  onProgress: ImportProgress
): Promise<ImportOutcome | null> {
  const asset = await pickOne('image/*');
  if (asset === null) return null;

  onProgress('调用视觉模型 OCR 识别英文正文…');
  const rawText = await ocrExtractEnglish(asset.uri, cfg);
  const cues = cuesFromArticle(cleanArticleText(rawText));
  if (cues.length === 0) {
    throw new Error('[导入] OCR 结果里没有可用英文句子，请换更清晰的截图');
  }
  const episode = await saveEpisode(
    buildEpisode({
      title: titleOf(asset.name),
      mediaType: 'audio',
      sourceType: 'image_ocr',
      localUriOrUrl: '',
      durationMs: 0,
      cues,
    })
  );
  return { episode, warning: null };
}

/** ✍️ 粘贴正文 / 字幕导入 */
export async function importPastedText(title: string, rawText: string): Promise<ImportOutcome> {
  const cues = cuesFromAnyText(rawText);
  if (cues.length === 0) {
    throw new Error('[导入] 粘贴内容没有解析出英文句子');
  }
  const episode = await saveEpisode(
    buildEpisode({
      title: title.trim().length > 0 ? title.trim() : '粘贴文章 ' + new Date().toLocaleDateString(),
      mediaType: 'audio',
      sourceType: 'plain_text',
      localUriOrUrl: '',
      durationMs: 0,
      cues,
    })
  );
  return { episode, warning: null };
}

/** 给无字幕音频补挂正文：切句后按词长加权估算对齐到整条音频 */
export async function attachTextToEpisode(ep: MediaEpisode, rawText: string): Promise<MediaEpisode> {
  let cues = cuesFromAnyText(rawText);
  if (cues.length === 0) throw new Error('[导入] 正文没有解析出英文句子');
  const hasRealTiming = cues.some((cue) => cue.endMs > cue.startMs);
  if (!hasRealTiming && ep.durationMs > 0) {
    cues = alignCuesToDuration(cues, ep.durationMs);
  }
  return saveEpisode({ ...ep, cues });
}
