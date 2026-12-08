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

import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';
import { Directory, File, Paths } from 'expo-file-system';
import * as Speech from 'expo-speech';

export type PronunciationAccent = 'us' | 'uk';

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
  private wordPlayerToken = 0;
  private sfxPlayers = new Map<string, AudioPlayer>();
  private sfxFiles = new Map<string, File>();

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
        await this.ensureSfxFile('correct', CORRECT_TONES);
        await this.ensureSfxFile('wrong', WRONG_TONES);
      })().catch((error: unknown) => {
        this.initPromise = null;
        console.warn('[AudioService] 初始化失败，将在下次调用时重试：', error);
      });
    }
    return this.initPromise;
  }

  private ensureDirectories(): void {
    if (this.pronDir === null) {
      const dir = new Directory(Paths.cache, 'tantan_pron');
      if (!dir.exists) {
        dir.create({ intermediates: true });
      }
      this.pronDir = dir;
    }
    if (this.sfxDir === null) {
      const dir = new Directory(Paths.cache, 'tantan_sfx');
      if (!dir.exists) {
        dir.create({ intermediates: true });
      }
      this.sfxDir = dir;
    }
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
   * 发音主入口：本地缓存 -> 有道下载 -> 离线 TTS 三级兜底。
   * 任何网络异常都不会抛给调用方（背词流程永不因发音中断）。
   */
  public async speakWord(
    word: string,
    accent: PronunciationAccent = 'us',
    rate = 1.0
  ): Promise<void> {
    const trimmed = word.trim();
    if (trimmed.length === 0) return;
    const safeRate = Math.min(2.0, Math.max(0.45, Number.isFinite(rate) ? rate : 1.0));
    await this.init();

    const token = ++this.wordPlayerToken;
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

    try {
      Speech.stop();
      this.releaseWordPlayer();
      const player = createAudioPlayer({ uri: file.uri });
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
    } catch (error: unknown) {
      console.warn('[AudioService] 本地发音播放失败，降级离线 TTS：', error);
      this.speakViaTts(trimmed, accent, safeRate);
    }
  }

  /** 静默预缓存一批单词发音（随身听 / List 预加载用），失败 silently 跳过 */
  public async prefetchWords(
    words: readonly string[],
    accent: PronunciationAccent = 'us'
  ): Promise<void> {
    await this.init();
    for (const word of words) {
      const trimmed = word.trim();
      if (trimmed.length === 0) continue;
      try {
        const file = this.pronunciationFile(trimmed, accent);
        if (file.exists && file.size > 0) continue;
        const url =
          YOUDAO_DICTVOICE_URL +
          '?audio=' +
          encodeURIComponent(trimmed) +
          '&type=' +
          String(youdaoTypeOf(accent));
        await withTimeout(
          File.downloadFileAsync(url, file, { idempotent: true }),
          DOWNLOAD_TIMEOUT_MS,
          '预缓存发音'
        );
      } catch {
        // 无网时跳过，正式发音时还有 TTS 兜底
      }
    }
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