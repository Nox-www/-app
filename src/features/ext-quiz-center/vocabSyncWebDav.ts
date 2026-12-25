/**
 * src/features/ext-quiz-center/vocabSyncWebDav.ts
 * --------------------------------------------------------
 * Parro × 坚果云 WebDAV `/VocabSync/` 协作目录客户端：
 *   - 复用用户在「设置 → WebDAV 双机同步」里已配置的坚果云地址、账号与应用密码（HTTP Basic）
 *   - 严格遵循定稿协议 v1.1 目录约定：
 *       /VocabSync/profile/SKILL.md
 *       /VocabSync/profile/learning_state.json
 *       /VocabSync/raw/{quiz_id}.json
 *       /VocabSync/reports/{quiz_id}.json
 *       /VocabSync/audio/{quiz_id}/review_mix.mp3
 *       /VocabSync/meta/index.json
 *       /VocabSync/meta/next_recommend.json
 *   - 支持下载并本地缓存 review_mix.mp3（原生落盘 Paths.document/parro_quiz_audio/，Web 走 Blob URL）
 */

import { Platform } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';

import { isValidAudioBytes } from '@core/audio/AudioService';
import {
  base64Encode,
  normalizeBaseUrl,
  webDavSyncEngine,
  type WebDavConfig,
} from '@core/sync/WebDavSyncEngine';

import { DEFAULT_VOCAB_SYNC_DIR, normalizeVocabSyncDir } from './botWebhookSettings';

const DEFAULT_TIMEOUT_MS = 12_000;
const AUDIO_TIMEOUT_MS = 35_000;
const QUIZ_AUDIO_CACHE_DIR = 'parro_quiz_audio';

const webAudioBlobUrlCache = new Map<string, string>();

export interface VocabSyncWebDavOptions {
  webdavConfig?: WebDavConfig;
  vocabSyncDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export function vocabSyncPaths(vocabSyncDir: string = DEFAULT_VOCAB_SYNC_DIR) {
  const root = normalizeVocabSyncDir(vocabSyncDir);
  return {
    root,
    profileSkillMd: `${root}/profile/SKILL.md`,
    profileLearningState: `${root}/profile/learning_state.json`,
    rawRecord: (quizId: string) => `${root}/raw/${quizId}.json`,
    report: (quizId: string) => `${root}/reports/${quizId}.json`,
    reviewMixAudio: (quizId: string) => `${root}/audio/${quizId}/review_mix.mp3`,
    metaIndex: `${root}/meta/index.json`,
    nextRecommend: `${root}/meta/next_recommend.json`,
  };
}

function splitCleanSegments(rawPath: string): string[] {
  return rawPath
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
}

function originOf(url: string): string {
  const m = /^(https?:\/\/[^/]+)/i.exec(url);
  return m ? m[1].toLowerCase() : '';
}

/**
 * 将协议里的路径（如 '/VocabSync/reports/20261225_211000_a1b2.json' 或相对路径 'reports/xxx.json'
 * 或完整 'https://...' URL）安全拼接到坚果云 WebDAV baseUrl 上，自动防止 '/VocabSync/VocabSync' 重复。
 */
export function resolveVocabSyncUrl(
  baseUrl: string,
  relativeOrAbsolutePath: string,
  vocabSyncDir: string = DEFAULT_VOCAB_SYNC_DIR
): string {
  const trimmedPath = relativeOrAbsolutePath.trim();
  if (/^https?:\/\//i.test(trimmedPath)) {
    return trimmedPath;
  }

  const base = normalizeBaseUrl(baseUrl);
  if (!base) return '';

  const rootSegments = splitCleanSegments(normalizeVocabSyncDir(vocabSyncDir));
  let targetSegments = splitCleanSegments(trimmedPath);

  // 如果是相对路径（不以 '/' 开头）且没有带根目录前缀，则补上根目录（默认 VocabSync）
  if (!trimmedPath.startsWith('/') && rootSegments.length > 0) {
    const startsWithRoot =
      targetSegments.length >= rootSegments.length &&
      rootSegments.every((seg, i) => targetSegments[i].toLowerCase() === seg.toLowerCase());
    if (!startsWithRoot) {
      targetSegments = [...rootSegments, ...targetSegments];
    }
  }

  // 如果用户的 baseUrl 末尾本身已经包含 '/VocabSync'，避免拼出双层 '/VocabSync/VocabSync'
  const basePathSegments = splitCleanSegments(base.replace(/^https?:\/\/[^/]+/i, ''));
  if (
    rootSegments.length > 0 &&
    basePathSegments.length >= rootSegments.length &&
    targetSegments.length >= rootSegments.length
  ) {
    const baseTail = basePathSegments.slice(-rootSegments.length);
    const matchesTail = rootSegments.every(
      (seg, i) =>
        baseTail[i].toLowerCase() === seg.toLowerCase() &&
        targetSegments[i].toLowerCase() === seg.toLowerCase()
    );
    if (matchesTail) {
      targetSegments = targetSegments.slice(rootSegments.length);
    }
  }

  if (targetSegments.length === 0) return base;
  return base + '/' + targetSegments.map((s) => encodeURIComponent(s)).join('/');
}

function buildBasicAuthHeader(config: WebDavConfig): string | null {
  if (!config.username && !config.password) return null;
  return 'Basic ' + base64Encode(`${config.username}:${config.password}`);
}

async function resolveWebDavConfig(override?: WebDavConfig): Promise<WebDavConfig> {
  if (override) return override;
  return webDavSyncEngine.loadConfig();
}

export function isWebDavReadyForVocabSync(config: WebDavConfig | null | undefined): boolean {
  return Boolean(config && config.enabled && normalizeBaseUrl(config.baseUrl).length > 0);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/** 逐级 MKCOL 创建目录（忽略 405 已存在 / 409 已存在），保证坚果云深层目录可写 */
export async function ensureVocabSyncParentDirs(
  filePath: string,
  options: VocabSyncWebDavOptions = {}
): Promise<void> {
  const config = await resolveWebDavConfig(options.webdavConfig);
  const base = normalizeBaseUrl(config.baseUrl);
  if (!base) {
    throw new Error('未配置坚果云 WebDAV 地址');
  }
  const fullUrl = resolveVocabSyncUrl(base, filePath, options.vocabSyncDir);
  if (!fullUrl.startsWith(base + '/')) return;

  const relPart = fullUrl.slice(base.length + 1);
  const segments = relPart.split('/').filter((s) => s.length > 0);
  if (segments.length <= 1) return;

  const dirSegments = segments.slice(0, -1);
  const auth = buildBasicAuthHeader(config);
  const headers: Record<string, string> = { Accept: '*/*' };
  if (auth) headers.Authorization = auth;

  for (let depth = 1; depth <= dirSegments.length; depth += 1) {
    const dirUrl = base + '/' + dirSegments.slice(0, depth).join('/') + '/';
    const res = await fetchWithTimeout(
      dirUrl,
      { method: 'MKCOL', headers, body: '' },
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.signal,
      options.fetchImpl
    );
    const s = res.status;
    if (
      s === 200 ||
      s === 201 ||
      s === 204 ||
      s === 405 ||
      s === 409 ||
      s === 301 ||
      s === 302 ||
      s === 307 ||
      s === 308
    ) {
      continue;
    }
    if (s === 401) throw new Error('坚果云 WebDAV 鉴权失败（401），请检查账号与应用密码');
    if (s === 403) throw new Error('坚果云 WebDAV 无目录写入权限（403）');
    throw new Error(`创建坚果云目录失败（HTTP ${s}）`);
  }
}

/** 写入文本文件到坚果云 /VocabSync/... */
export async function putVocabSyncText(
  relativeOrAbsolutePath: string,
  content: string,
  contentType: string,
  options: VocabSyncWebDavOptions = {}
): Promise<void> {
  const config = await resolveWebDavConfig(options.webdavConfig);
  if (!isWebDavReadyForVocabSync(config)) {
    throw new Error('请先在「设置 → WebDAV 双机同步」中启用并配置坚果云网盘');
  }
  const url = resolveVocabSyncUrl(config.baseUrl, relativeOrAbsolutePath, options.vocabSyncDir);
  if (!url) throw new Error('无效的 WebDAV 目标路径');

  await ensureVocabSyncParentDirs(relativeOrAbsolutePath, { ...options, webdavConfig: config });

  const auth = buildBasicAuthHeader(config);
  const headers: Record<string, string> = {
    Accept: '*/*',
    'Content-Type': contentType,
  };
  if (auth) headers.Authorization = auth;

  const res = await fetchWithTimeout(
    url,
    { method: 'PUT', headers, body: content },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
    options.fetchImpl
  );
  if (res.status === 200 || res.status === 201 || res.status === 204) return;
  if (res.status === 401) throw new Error('坚果云 WebDAV 鉴权失败（401）');
  if (res.status === 403) throw new Error('坚果云 WebDAV 拒绝写入（403）');
  throw new Error(`上传至坚果云失败（HTTP ${res.status}）`);
}

/** 从坚果云 /VocabSync/... 拉取并解析 JSON（404 返回 found: false，不抛错） */
export async function getVocabSyncJson<T = unknown>(
  relativeOrAbsolutePath: string,
  options: VocabSyncWebDavOptions = {}
): Promise<{ found: boolean; data: T | null; status: number }> {
  const config = await resolveWebDavConfig(options.webdavConfig);
  if (!isWebDavReadyForVocabSync(config)) {
    return { found: false, data: null, status: 0 };
  }
  const url = resolveVocabSyncUrl(config.baseUrl, relativeOrAbsolutePath, options.vocabSyncDir);
  if (!url) return { found: false, data: null, status: 0 };

  const auth = buildBasicAuthHeader(config);
  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
    'Cache-Control': 'no-cache',
  };
  if (auth && originOf(url) === originOf(normalizeBaseUrl(config.baseUrl))) {
    headers.Authorization = auth;
  }

  const res = await fetchWithTimeout(
    url,
    { method: 'GET', headers },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    options.signal,
    options.fetchImpl
  );
  if (res.status === 404) {
    return { found: false, data: null, status: 404 };
  }
  if (res.status === 401) {
    throw new Error('读取坚果云失败（401）：请检查 WebDAV 账号与应用密码');
  }
  if (res.status !== 200) {
    throw new Error(`读取坚果云失败（HTTP ${res.status}）`);
  }
  const rawText = await res.text();
  const clean = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const parsed = JSON.parse(clean) as T;
  return { found: true, data: parsed, status: 200 };
}

/** 同步上传 SKILL.md 与 learning_state.json 到 /VocabSync/profile/ */
export async function uploadProfileToVocabSync(
  skillMd: string,
  stateJson: string,
  options: VocabSyncWebDavOptions = {}
): Promise<boolean> {
  const config = await resolveWebDavConfig(options.webdavConfig);
  if (!isWebDavReadyForVocabSync(config)) return false;
  const paths = vocabSyncPaths(options.vocabSyncDir);
  await putVocabSyncText(paths.profileSkillMd, skillMd, 'text/markdown; charset=utf-8', {
    ...options,
    webdavConfig: config,
  });
  await putVocabSyncText(paths.profileLearningState, stateJson, 'application/json; charset=utf-8', {
    ...options,
    webdavConfig: config,
  });
  return true;
}

function safeAudioFileName(quizId: string): string {
  const clean = quizId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return (clean.length > 0 ? clean : 'review') + '_review_mix.mp3';
}

function getQuizAudioCacheDir(): Directory {
  return new Directory(Paths.document, QUIZ_AUDIO_CACHE_DIR);
}

/** 查询某场测验的 review_mix.mp3 是否已在本地落盘缓存 */
export function getCachedReviewMixAudioUri(quizId: string, audioPath?: string): string | null {
  if (Platform.OS === 'web') {
    const key = `${quizId}|${audioPath ?? ''}`;
    return webAudioBlobUrlCache.get(key) ?? null;
  }
  try {
    const file = new File(getQuizAudioCacheDir(), safeAudioFileName(quizId));
    if (file.exists && (file.size ?? 0) >= 256) {
      return file.uri;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * 从坚果云下载 review_mix.mp3 并缓存到本地（仅下载 1 个串讲音频，绝不逐词拉取单词 MP3）。
 * 命中本地缓存时 0 流量秒开。
 */
export async function downloadAndCacheReviewMixAudio(
  quizId: string,
  audioPath: string,
  options: VocabSyncWebDavOptions = {}
): Promise<string> {
  const cached = getCachedReviewMixAudioUri(quizId, audioPath);
  if (cached) return cached;

  const config = await resolveWebDavConfig(options.webdavConfig);
  const url = resolveVocabSyncUrl(config.baseUrl, audioPath, options.vocabSyncDir);
  if (!url) {
    throw new Error('音频路径无效或尚未配置坚果云 WebDAV');
  }

  const auth = buildBasicAuthHeader(config);
  const headers: Record<string, string> = { Accept: 'audio/mpeg, audio/*, */*' };
  const baseNorm = normalizeBaseUrl(config.baseUrl);
  if (auth && baseNorm && originOf(url) === originOf(baseNorm)) {
    headers.Authorization = auth;
  }

  const res = await fetchWithTimeout(
    url,
    { method: 'GET', headers },
    options.timeoutMs ?? AUDIO_TIMEOUT_MS,
    options.signal,
    options.fetchImpl
  );
  if (res.status === 404) {
    throw new Error('串讲音频尚未写入坚果云（404），请稍后刷新重试');
  }
  if (res.status === 401) {
    throw new Error('下载音频鉴权失败（401），请检查坚果云 WebDAV 应用密码');
  }
  if (res.status !== 200) {
    throw new Error(`下载串讲音频失败（HTTP ${res.status}）`);
  }

  const buffer = await res.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (!isValidAudioBytes(bytes)) {
    throw new Error('下载到的音频文件格式异常或内容不完整');
  }

  if (Platform.OS === 'web') {
    const blob = new Blob([bytes], { type: 'audio/mpeg' });
    const blobUrl = URL.createObjectURL(blob);
    webAudioBlobUrlCache.set(`${quizId}|${audioPath}`, blobUrl);
    return blobUrl;
  }

  const dir = getQuizAudioCacheDir();
  if (!dir.exists) {
    dir.create({ intermediates: true });
  }
  const dest = new File(dir, safeAudioFileName(quizId));
  const tmp = new File(dir, `${safeAudioFileName(quizId)}.tmp_${Date.now()}`);
  try {
    tmp.write(bytes);
    if (dest.exists) dest.delete();
    tmp.move(dest);
  } catch (err) {
    try {
      if (tmp.exists) tmp.delete();
    } catch {
      // ignore
    }
    throw err;
  }
  return dest.uri;
}
