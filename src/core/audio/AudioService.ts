/**
 * 工单 #04 · 文件 ②  ——  src/core/audio/AudioService.ts
 * --------------------------------------------------------
 * 单词发音 + 反馈音效统一服务（Expo SDK 58，严禁 expo-av）：
 *
 *   1. 单词发音：优先请求有道免费发音接口
 *        https://dict.youdao.com/dictvoice?audio=${word}&type=2  (美音)
 *        https://dict.youdao.com/dictvoice?audio=${word}&type=1  (英音)
 *      下载成功后缓存到本地 cache 目录，二次发音零流量、零延迟。
 *   2. 无网 / 下载超时 / 接口异常：自动降级 expo-speech 离线 TTS，永不哑火。
 *   3. 答对 / 答错清脆提示音 + A-Z 拼写按键音：
 *      本地合成 16-bit PCM WAV（无需任何音频素材文件），首次合成后缓存复用。
 *
 * 全部播放走 expo-audio createAudioPlayer；播放器即用即管，杜绝泄漏。
 */

import { Platform } from 'react-native';
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';
import { Directory, File, Paths } from 'expo-file-system';
import * as Speech from 'expo-speech';

import { eventBus } from '../event-bus/EventBus';

export type PronunciationAccent = 'us' | 'uk';

/**
 * 可选自定义云端 TTS 解析器（由 ext-ai-coach 插件注册）：
 * 若用户启用了云端 TTS，返回永久缓存或实时合成的可播放音频 URI；返回 null 时回退有道/本地朗读。
 */
export type CustomWordTtsResolver = (
  word: string,
  accent: PronunciationAccent
) => Promise<string | null>;

const YOUDAO_DICTVOICE_URL = 'https://dict.youdao.com/dictvoice';
const DOWNLOAD_TIMEOUT_MS = 6000;
const WAV_SAMPLE_RATE = 22050;

/** 有道 type 参数：2 = 美音，1 = 英音 */
function youdaoTypeOf(accent: PronunciationAccent): 1 | 2 {
  return accent === 'uk' ? 1 : 2;
}

function ttsLanguageOf(accent: PronunciationAccent): string {
  return accent === 'uk' ? 'en-GB' : 'en-US';
}

/** 缓存文件名安全化：只保留字母数字与连字符 */
function safeFileKey(word: string): string {
  return word
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('[AudioService] ' + label + ' 超时（' + String(ms) + 'ms）'));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

// ==========================================================
// 本地 WAV 合成（答对 / 答错 / 按键音，零素材依赖）
// ==========================================================

interface ToneSegment {
  /** 频率 Hz */
  freq: number;
  /** 时长 ms */
  durationMs: number;
  /** 音量 0..1 */
  volume: number;
}

/** 把若干正弦音段拼成一个 16-bit 单声道 WAV 文件字节（含 6ms 淡入淡出防爆音） */
function synthesizeWav(segments: readonly ToneSegment[]): Uint8Array {
  const fadeSamples = Math.max(1, Math.round(0.006 * WAV_SAMPLE_RATE));
  const segmentSamples = segments.map((segment) =>
    Math.max(1, Math.round((segment.durationMs / 1000) * WAV_SAMPLE_RATE))
  );
  const totalSamples = segmentSamples.reduce((sum, count) => sum + count, 0);
  const dataBytes = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, WAV_SAMPLE_RATE, true);
  view.setUint32(28, WAV_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let sampleIndex = 0;
  segments.forEach((segment, segmentIndex) => {
    const count = segmentSamples[segmentIndex];
    for (let i = 0; i < count; i += 1) {
      const t = i / WAV_SAMPLE_RATE;
      const fadeIn = Math.min(1, i / fadeSamples);
      const fadeOut = Math.min(1, (count - 1 - i) / fadeSamples);
      const envelope = Math.min(fadeIn, fadeOut);
      const value =
        Math.sin(2 * Math.PI * segment.freq * t) * segment.volume * envelope;
      const clamped = Math.max(-1, Math.min(1, value));
      view.setInt16(44 + sampleIndex * 2, Math.round(clamped * 32767), true);
      sampleIndex += 1;
    }
  });

  return new Uint8Array(buffer);
}

/** 答对：E5 -> B5 双上行清脆音 */
const CORRECT_TONES: readonly ToneSegment[] = [
  { freq: 659.25, durationMs: 90, volume: 0.5 },
  { freq: 987.77, durationMs: 150, volume: 0.5 },
];

/** 答错：A3 -> F3 双下行低柔音（不刺耳、不打击） */
const WRONG_TONES: readonly ToneSegment[] = [
  { freq: 220.0, durationMs: 110, volume: 0.42 },
  { freq: 174.61, durationMs: 160, volume: 0.42 },
];

/** A-Z 按键音：每个字母一个微升调的 38ms 轻点音 */
function keyTapTones(letter: string): ToneSegment[] {
  const upper = letter.toUpperCase();
  const index = upper >= 'A' && upper <= 'Z' ? upper.charCodeAt(0) - 65 : 0;
  return [{ freq: 720 + index * 16, durationMs: 38, volume: 0.3 }];
}

// ==========================================================
// AudioService 本体
// ==========================================================

class AudioService {
  private initPromise: Promise<void> | null = null;
  private pronDir: Directory | null = null;
  private sfxDir: Directory | null = null;
  private wordPlayer: AudioPlayer | null = null;
  private webAudio: HTMLAudioElement | null = null;
  private wordPlayerToken = 0;
  private sfxPlayers = new Map<string, AudioPlayer>();
  private sfxFiles = new Map<string, File>();
  private customWordTtsResolver: CustomWordTtsResolver | null = null;

  /** 注册全局单词云端 TTS 音频解析器（供背单词 / 闪卡 / 词卡统一复用用户所选 TTS 音色） */
  public setCustomWordTtsResolver(resolver: CustomWordTtsResolver | null): void {
    this.customWordTtsResolver = resolver;
  }

  /** 幂等初始化：音频会话模式 + 缓存目录 + 预合成对错提示音 */
  public init(): Promise<void> {
    if (this.initPromise === null) {
      this.initPromise = (async () => {
        try {
          await setAudioModeAsync({
            playsInSilentMode: true,
            interruptionMode: 'duckOthers',
            shouldPlayInBackground: false,
          });
        } catch (error: unknown) {
          console.warn('[AudioService] setAudioModeAsync 失败（不影响播放兜底）：', error);
        }
        this.ensureDirectories();
        if (Platform.OS !== 'web') {
          await this.ensureSfxFile('correct', CORRECT_TONES);
          await this.ensureSfxFile('wrong', WRONG_TONES);
        }
      })().catch((error: unknown) => {
        this.initPromise = null;
        console.warn('[AudioService] 初始化失败，将在下次调用时重试：', error);
      });
    }
    return this.initPromise;
  }

  private legacyPronMigrated = false;

  private ensureDirectories(): void {
    if (Platform.OS === 'web') return;
    if (this.pronDir === null) {
      // 持久化存储在 Paths.document/parro_pron，避免系统清缓存或版本更新导致已下载的有道离线发音丢失
      const dir = new Directory(Paths.document, 'parro_pron');
      if (typeof dir.create === 'function' && !dir.exists) {
        dir.create({ intermediates: true });
      }
      this.pronDir = dir;
    }
    if (!this.legacyPronMigrated && this.pronDir !== null) {
      this.legacyPronMigrated = true;
      for (const legacyName of ['parro_pron', 'tantan_pron']) {
        try {
          const legacyDir = new Directory(Paths.cache, legacyName);
          if (legacyDir.exists && typeof legacyDir.list === 'function') {
            for (const entry of legacyDir.list()) {
              if (entry instanceof File && entry.name.endsWith('.mp3') && entry.size > 0) {
                const dest = new File(this.pronDir, entry.name);
                if (!dest.exists || dest.size === 0) {
                  try {
                    entry.copy(dest);
                  } catch {
                    // ignore individual copy error
                  }
                }
              }
            }
          }
        } catch {
          // ignore legacy dir probe failure
        }
      }
    }
    if (this.sfxDir === null) {
      const dir = new Directory(Paths.cache, 'tantan_sfx');
      if (typeof dir.create === 'function' && !dir.exists) {
        dir.create({ intermediates: true });
      }
      this.sfxDir = dir;
    }
  }

  /** 快速扫描本地已缓存的非空发音文件名集合，避免逐词 stat 5000+ 次 */
  private listExistingPronFileNames(): Set<string> | null {
    if (Platform.OS === 'web') return null;
    this.ensureDirectories();
    const dir = this.pronDir;
    if (!dir || typeof dir.list !== 'function') return null;
    try {
      const names = new Set<string>();
      for (const entry of dir.list()) {
        if (entry instanceof File && entry.size > 0) {
          names.add(entry.name);
        }
      }
      return names;
    } catch {
      return null;
    }
  }

  private pronFileName(word: string, accent: PronunciationAccent): string {
    return safeFileKey(word) + '_' + String(youdaoTypeOf(accent)) + '.mp3';
  }

  private async ensureSfxFile(name: string, tones: readonly ToneSegment[]): Promise<File> {
    this.ensureDirectories();
    const cached = this.sfxFiles.get(name);
    if (cached !== undefined && cached.exists) return cached;
    const dir = this.sfxDir;
    if (dir === null) {
      throw new Error('[AudioService] 音效目录未就绪。');
    }
    const file = new File(dir, name + '.wav');
    if (!file.exists || file.size === 0) {
      file.write(synthesizeWav(tones));
    }
    this.sfxFiles.set(name, file);
    return file;
  }

  private getSfxPlayer(name: string, file: File): AudioPlayer {
    const existing = this.sfxPlayers.get(name);
    if (existing !== undefined) return existing;
    const player = createAudioPlayer({ uri: file.uri });
    this.sfxPlayers.set(name, player);
    return player;
  }

  private async playSfx(name: string, tones: readonly ToneSegment[]): Promise<void> {
    if (Platform.OS === 'web') return;
    try {
      await this.init();
      const file = await this.ensureSfxFile(name, tones);
      const player = this.getSfxPlayer(name, file);
      player.pause();
      await player.seekTo(0);
      player.play();
    } catch (error: unknown) {
      console.warn('[AudioService] 音效播放失败：', name, error);
    }
  }

  /** 答对清脆提示音 */
  public async playCorrect(): Promise<void> {
    await this.playSfx('correct', CORRECT_TONES);
  }

  /** 答错低柔提示音 */
  public async playWrong(): Promise<void> {
    await this.playSfx('wrong', WRONG_TONES);
  }

  /** A-Z 拼写按键音（传入任意字符，非法字符按 A 处理） */
  public async playKeyTap(letter: string): Promise<void> {
    const upper = (letter.length > 0 ? letter.charAt(0) : 'A').toUpperCase();
    const key = upper >= 'A' && upper <= 'Z' ? upper : 'A';
    await this.playSfx('key_' + key, keyTapTones(key));
  }

  private releaseWordPlayer(): void {
    const webEl = this.webAudio;
    this.webAudio = null;
    if (webEl !== null) {
      try {
        webEl.pause();
        webEl.src = '';
      } catch {
        // 忽略
      }
    }
    const player = this.wordPlayer;
    this.wordPlayer = null;
    if (player === null) return;
    try {
      player.pause();
      player.remove();
    } catch {
      // 播放器可能已被native侧回收，忽略
    }
  }

  /** 跨端播放本地或 Blob/HTTP 音频 URI */
  private async playWordUri(uri: string, safeRate: number, token: number): Promise<boolean> {
    if (token !== this.wordPlayerToken) return true;
    try {
      Speech.stop();
      this.releaseWordPlayer();

      if (Platform.OS === 'web' && typeof Audio !== 'undefined') {
        const audio = new Audio(uri);
        audio.playbackRate = safeRate;
        audio.volume = 1.0;
        this.webAudio = audio;
        audio.onended = () => {
          if (this.webAudio === audio) this.webAudio = null;
        };
        await audio.play();
        return true;
      }

      const player = createAudioPlayer({ uri });
      this.wordPlayer = player;
      this.applyPlayerRateAndVolume(player, safeRate);
      let rateAppliedOnLoad = false;
      const subscription = player.addListener('playbackStatusUpdate', (status) => {
        if (!rateAppliedOnLoad && status.isLoaded) {
          rateAppliedOnLoad = true;
          this.applyPlayerRateAndVolume(player, safeRate);
        }
        if (!status.didJustFinish) return;
        subscription.remove();
        setTimeout(() => {
          if (this.wordPlayer === player) {
            this.releaseWordPlayer();
          } else {
            try {
              player.remove();
            } catch {
              // 已回收
            }
          }
        }, 0);
      });
      player.play();
      this.applyPlayerRateAndVolume(player, safeRate);
      return true;
    } catch (error: unknown) {
      console.warn('[AudioService] 音频 URI 播放失败：', error);
      return false;
    }
  }

  private speakViaTts(word: string, accent: PronunciationAccent, rate = 1.0): void {
    const safeRate = Math.min(1.6, Math.max(0.45, Number.isFinite(rate) ? rate : 1.0));
    try {
      Speech.stop();
      Speech.speak(word, {
        language: ttsLanguageOf(accent),
        rate: safeRate,
        pitch: 1.0,
        volume: 1.0,
      });
    } catch (error: unknown) {
      console.warn('[AudioService] 离线 TTS 也失败了：', error);
    }
  }

  private applyPlayerRateAndVolume(player: AudioPlayer, rate: number): void {
    const safeRate = Math.min(2.0, Math.max(0.45, Number.isFinite(rate) ? rate : 1.0));
    try {
      player.volume = 1.0;
      player.shouldCorrectPitch = true;
      player.setPlaybackRate(safeRate, 'high');
    } catch {
      try {
        player.volume = 1.0;
        player.playbackRate = safeRate;
      } catch {
        // 忽略尚未加载完成的瞬态
      }
    }
  }

  /** 实时动态调整当前正在播放单词的倍速（供拖动滑块即时生效） */
  public setActivePlaybackRate(rate: number): void {
    if (this.wordPlayer !== null) {
      this.applyPlayerRateAndVolume(this.wordPlayer, rate);
    }
  }

  private pronunciationFile(word: string, accent: PronunciationAccent): File {
    this.ensureDirectories();
    const dir = this.pronDir;
    if (dir === null) {
      throw new Error('[AudioService] 发音缓存目录未就绪。');
    }
    const key = safeFileKey(word);
    return new File(dir, key + '_' + String(youdaoTypeOf(accent)) + '.mp3');
  }

  /**
   * 单词发音主入口（统一使用有道真人发音 + 永久本地离线缓存 -> 断网兜底 expo-speech）：
   *   1. 优先复用本地已缓存的有道 MP3（Paths.document/parro_pron，0 延迟离线可播）
   *   2. 未缓存时即时拉取有道美音/英音并落盘
   *   3. 离线且未缓存时无感降级 expo-speech，绝不哑火
   */
  public async speakWord(
    word: string,
    accent: PronunciationAccent = 'us',
    rate = 1.0
  ): Promise<void> {
    const trimmed = word.trim();
    if (trimmed.length === 0) return;
    void eventBus.emit('audio:focus-claim', { owner: 'word_pronunciation' });
    const safeRate = Math.min(2.0, Math.max(0.45, Number.isFinite(rate) ? rate : 1.0));
    await this.init();

    const token = ++this.wordPlayerToken;

    // 1. Web 端：直接播放有道音频直链 -> 失败降级离线 TTS
    if (Platform.OS === 'web') {
      const url =
        YOUDAO_DICTVOICE_URL +
        '?audio=' +
        encodeURIComponent(trimmed) +
        '&type=' +
        String(youdaoTypeOf(accent));
      const ok = await this.playWordUri(url, safeRate, token);
      if (!ok && token === this.wordPlayerToken) {
        this.speakViaTts(trimmed, accent, safeRate);
      }
      return;
    }

    // 2. 原生端：永久本地有道缓存 -> 下载有道 -> 失败降级离线 TTS
    let file: File;
    try {
      file = this.pronunciationFile(trimmed, accent);
    } catch (error: unknown) {
      console.warn('[AudioService] 缓存文件创建失败，直接走 TTS：', error);
      this.speakViaTts(trimmed, accent, safeRate);
      return;
    }

    if (!file.exists || file.size === 0) {
      const url =
        YOUDAO_DICTVOICE_URL +
        '?audio=' +
        encodeURIComponent(trimmed) +
        '&type=' +
        String(youdaoTypeOf(accent));
      try {
        await withTimeout(
          File.downloadFileAsync(url, file, { idempotent: true }),
          DOWNLOAD_TIMEOUT_MS,
          '有道发音下载'
        );
      } catch (error: unknown) {
        console.warn('[AudioService] 有道发音不可用，降级离线 TTS：', trimmed, error);
        if (file.exists) {
          try {
            file.delete();
          } catch {
            // 残留半截文件删不掉也无妨，下次 idempotent 覆盖
          }
        }
        if (token === this.wordPlayerToken) {
          this.speakViaTts(trimmed, accent, safeRate);
        }
        return;
      }
    }

    if (token !== this.wordPlayerToken) return;
    if (!file.exists || file.size === 0) {
      this.speakViaTts(trimmed, accent, safeRate);
      return;
    }

    const ok = await this.playWordUri(file.uri, safeRate, token);
    if (!ok && token === this.wordPlayerToken) {
      this.speakViaTts(trimmed, accent, safeRate);
    }
  }

  /** 统计给定单词列表中已有本地离线缓存的有道发音数（仅原生端精确统计，支持快速目录扫描） */
  public async countCachedWords(
    words: readonly string[],
    accent: PronunciationAccent = 'us'
  ): Promise<number> {
    if (Platform.OS === 'web') return 0;
    await this.init();
    const existingNames = this.listExistingPronFileNames();
    const seen = new Set<string>();
    let count = 0;
    for (const word of words) {
      const trimmed = word.trim();
      const lower = trimmed.toLowerCase();
      if (!trimmed || seen.has(lower)) continue;
      seen.add(lower);
      try {
        if (existingNames !== null) {
          if (existingNames.has(this.pronFileName(trimmed, accent))) count += 1;
        } else {
          const file = this.pronunciationFile(trimmed, accent);
          if (file.exists && file.size > 0) count += 1;
        }
      } catch {
        // 忽略单条异常
      }
    }
    return count;
  }

  /**
   * 带实时进度与断点续传的批量离线缓存有道发音（礼貌并发限速，防风控）：
   * 先一次性跳过全部本地已缓存词，直接从已有进度继续下载缺失词，点击「继续缓存」绝不从 0 重头开始！
   */
  public async prefetchWordsWithProgress(
    words: readonly string[],
    accent: PronunciationAccent = 'us',
    options: {
      concurrency?: number;
      signal?: { cancelled: boolean };
      onProgress?: (done: number, total: number, cachedCount: number) => void;
    } = {}
  ): Promise<{ done: number; total: number; cachedCount: number }> {
    await this.init();
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const w of words) {
      const t = w.trim();
      const k = t.toLowerCase();
      if (!t || seen.has(k)) continue;
      seen.add(k);
      unique.push(t);
    }

    const total = unique.length;
    if (total === 0) {
      options.onProgress?.(0, 0, 0);
      return { done: 0, total: 0, cachedCount: 0 };
    }

    // 预筛本地已存在的音频：直接计入初始 done 与 cachedCount，只对缺失词发起网络请求
    let alreadyCachedCount = 0;
    const missing: string[] = [];
    if (Platform.OS === 'web') {
      missing.push(...unique);
    } else {
      const existingNames = this.listExistingPronFileNames();
      for (const word of unique) {
        let hasLocal = false;
        try {
          if (existingNames !== null) {
            hasLocal = existingNames.has(this.pronFileName(word, accent));
          } else {
            const file = this.pronunciationFile(word, accent);
            hasLocal = file.exists && file.size > 0;
          }
        } catch {
          hasLocal = false;
        }
        if (hasLocal) {
          alreadyCachedCount += 1;
        } else {
          missing.push(word);
        }
      }
    }

    let done = alreadyCachedCount;
    let cachedCount = alreadyCachedCount;
    // 立刻上报真实已有进度，避免点击「继续缓存」时进度条跳回 0
    options.onProgress?.(done, total, cachedCount);
    if (missing.length === 0) {
      return { done, total, cachedCount };
    }

    const concurrency = Math.max(1, Math.min(4, options.concurrency ?? 3));
    let cursor = 0;

    const worker = async () => {
      while (cursor < missing.length) {
        if (options.signal?.cancelled) return;
        const word = missing[cursor++];
        const url =
          YOUDAO_DICTVOICE_URL +
          '?audio=' +
          encodeURIComponent(word) +
          '&type=' +
          String(youdaoTypeOf(accent));

        try {
          if (Platform.OS === 'web') {
            await fetch(url, { mode: 'no-cors' });
            cachedCount += 1;
          } else {
            const file = this.pronunciationFile(word, accent);
            if (file.exists && file.size > 0) {
              cachedCount += 1;
            } else {
              await withTimeout(
                File.downloadFileAsync(url, file, { idempotent: true }),
                DOWNLOAD_TIMEOUT_MS,
                '离线缓存有道发音'
              );
              if (file.exists && file.size > 0) cachedCount += 1;
              // 礼貌限速 65ms，避免高频请求触发限流
              await new Promise((r) => setTimeout(r, 65));
            }
          }
        } catch {
          // 单条失败跳过，继续下一词
        } finally {
          done += 1;
          options.onProgress?.(done, total, cachedCount);
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.min(concurrency, missing.length); i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return { done, total, cachedCount };
  }

  /** 静默预缓存一批单词发音（进入今日背词 List / 随身听后台预加载用），失败 silently 跳过 */
  public async prefetchWords(
    words: readonly string[],
    accent: PronunciationAccent = 'us'
  ): Promise<void> {
    await this.prefetchWordsWithProgress(words, accent, { concurrency: 2 });
  }

  /** 停止一切发声（离开背词页 / 会话结束时调用） */
  public stopAll(): void {
    this.wordPlayerToken += 1;
    try {
      Speech.stop();
    } catch {
      // TTS 未启动过
    }
    this.releaseWordPlayer();
    for (const player of this.sfxPlayers.values()) {
      try {
        player.pause();
      } catch {
        // 已回收
      }
    }
  }
}

/** 全局单例：页面与插件统一 import { audioService } 使用 */
export const audioService = new AudioService();

export default audioService;