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
const WAV_SAMPLE_RATE = 44100;
const SFX_VERSION = 'v4';

export type KeyTapKind = 'letter' | 'space' | 'backspace' | 'enter';
export type KeyTapStyle = 'mahjong' | 'creamy' | 'crisp_ios';

export const KEY_TAP_STYLE_OPTIONS: readonly {
  key: KeyTapStyle;
  label: string;
  desc: string;
}[] = [
  { key: 'mahjong', label: '润轴麻将音', desc: '圆润实心 PBT「哒哒哒」' },
  { key: 'creamy', label: '醇厚静音闷轴', desc: '低沉柔和，深夜护耳' },
  { key: 'crisp_ios', label: '清脆轻敲', desc: '轻盈利落，静电容手感' },
];

/** 有道 type 参数：2 = 美音，1 = 英音 */
function youdaoTypeOf(accent: PronunciationAccent): 1 | 2 {
  return accent === 'uk' ? 1 : 2;
}

const MIN_VALID_AUDIO_BYTES = 256;

/**
 * 校验下载到的本地音频字节是否为合法音频（MP3/ID3/WAV/OGG/FLAC/M4A），
 * 拦截有道限流/网络劫持返回的空文件、HTML 报错页或 JSON 文本，防止脏缓存导致播放失败降级本地 TTS。
 */
export function isValidAudioBytes(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < MIN_VALID_AUDIO_BYTES) return false;
  const b0 = bytes[0];
  // 明显是 HTML / XML / JSON / 空白文本错误页，直接判无效
  if (b0 === 0x3c || b0 === 0x7b || b0 === 0x5b) return false;
  // ID3v2 ("ID3")
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true;
  // WAV ("RIFF")
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return true;
  // OGG ("OggS")
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return true;
  // FLAC ("fLaC")
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return true;
  // MP4 / M4A ("ftyp" at offset 4)
  if (
    bytes.length >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return true;
  }
  // 裸 MPEG / ADTS 音频帧同步头（允许开头少量 0x00 padding）
  const scanLimit = Math.min(bytes.length - 1, 64);
  for (let i = 0; i < scanLimit; i += 1) {
    if (bytes[i] === 0xff && (bytes[i + 1] & 0xe0) === 0xe0) {
      return true;
    }
    if (bytes[i] !== 0x00) break;
  }
  return false;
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
// 本地高质感 WAV 合成（清脆机械「哒哒哒」按键声 + 温润清脆答对/答错音，零素材依赖）
// ==========================================================

function encodeMono16BitWav(samples: Float32Array, sampleRate = WAV_SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2;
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
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return new Uint8Array(buffer);
}

/** 确定性伪随机噪声（用于极轻柔的键帽触感纹理，避免每次重算抖动） */
function createPrng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return (s / 0xffffffff) * 2 - 1;
  };
}

/** 二阶 Biquad 滤波器（构建真实 PBT 键帽与客制化壳体物理共鸣腔，彻底消除刺耳高频「咔哒」） */
function createBiquad(
  type: 'lowpass' | 'highpass' | 'bandpass',
  freqHz: number,
  q: number,
  sampleRate = WAV_SAMPLE_RATE
): (x: number) => number {
  const w0 = (2 * Math.PI * Math.min(freqHz, sampleRate * 0.45)) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Math.max(0.2, q));

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  const a0 = 1 + alpha;
  const a1 = -2 * cosW0;
  const a2 = 1 - alpha;

  if (type === 'lowpass') {
    b0 = (1 - cosW0) / 2;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) / 2;
  } else if (type === 'highpass') {
    b0 = (1 + cosW0) / 2;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) / 2;
  } else {
    // 恒定 0dB 峰值带通
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
  }

  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;

  return (x: number) => {
    const y = nb0 * x + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    return y;
  };
}

/**
 * 真实物理腔体建模机械键盘「哒哒哒」敲击声：
 *   - 超短平滑钟形碰撞脉冲（0.6~1.1ms）+ 极短触点微纹激励三个并行物理共振腔，
 *     碰撞结束后由键帽与底壳自然自由衰减；
 *   - 既没有长噪声带来的「沙沙/咔哒」廉价塑料感，也没有纯正弦波的「嘟嘟」电子音高感；
 *   - 支持 3 套手感音色：mahjong（润轴麻将音，默认）、creamy（醇厚静音闷轴）、crisp_ios（清脆轻敲）。
 */
export function synthesizeMechanicalClickWav(
  kind: KeyTapKind = 'letter',
  variant = 0,
  style: KeyTapStyle = 'mahjong'
): Uint8Array {
  const freqScale =
    kind === 'space' ? 0.78 : kind === 'enter' ? 0.85 : kind === 'backspace' ? 1.12 : 1.0;
  const durScale =
    kind === 'space' ? 1.25 : kind === 'enter' ? 1.18 : kind === 'backspace' ? 0.88 : 1.0;

  const slot = ((variant % 6) + 6) % 6;
  const seed = 7331 + slot * 1009 + kind.charCodeAt(0) * 149 + style.charCodeAt(0) * 71;
  const rand = createPrng(seed);
  // 极轻微的自然键位差异（±2.2%），连打如真人敲击不同键位，绝不跑调也不机械死板
  const micro = 1 + (((slot * 5 + 1) % 5) - 2) * 0.011;
  const levelVar = kind === 'letter' ? 0.93 + ((slot * 3) % 4) * 0.024 : 1.0;

  const p =
    style === 'creamy'
      ? {
          dur: 0.036,
          impactMs: 0.0011,
          burstDecay: 0.00095,
          noiseMix: 0.34,
          f1: { hz: 175, q: 1.9, w: 1.65 },
          f2: { hz: 610, q: 2.8, w: 1.2 },
          f3: { hz: 1260, q: 2.1, w: 0.34 },
          lpf: 1950,
          hpf: 68,
          targetPeak: 0.52,
        }
      : style === 'crisp_ios'
        ? {
            dur: 0.024,
            impactMs: 0.0006,
            burstDecay: 0.0006,
            noiseMix: 0.48,
            f1: { hz: 310, q: 1.9, w: 1.1 },
            f2: { hz: 1180, q: 2.8, w: 1.3 },
            f3: { hz: 2250, q: 2.1, w: 0.42 },
            lpf: 3250,
            hpf: 110,
            targetPeak: 0.48,
          }
        : {
            // 默认 mahjong：客制化润轴 PBT 麻将音「哒哒哒」
            dur: 0.032,
            impactMs: 0.00085,
            burstDecay: 0.00075,
            noiseMix: 0.42,
            f1: { hz: 215, q: 2.1, w: 1.45 },
            f2: { hz: 840, q: 3.1, w: 1.35 },
            f3: { hz: 1680, q: 2.4, w: 0.52 },
            lpf: 2650,
            hpf: 80,
            targetPeak: 0.54,
          };

  const dur = p.dur * durScale;
  const totalSamples = Math.max(256, Math.round(dur * WAV_SAMPLE_RATE));
  const raw = new Float32Array(totalSamples);

  const bp1 = createBiquad('bandpass', p.f1.hz * freqScale * micro, p.f1.q);
  const bp2 = createBiquad('bandpass', p.f2.hz * freqScale * micro, p.f2.q);
  const bp3 = createBiquad('bandpass', p.f3.hz * freqScale * micro, p.f3.q);
  const lpf = createBiquad('lowpass', p.lpf * (kind === 'space' ? 0.86 : 1), 0.707);
  const hpf = createBiquad('highpass', p.hpf, 0.707);

  let maxAbs = 0;
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / WAV_SAMPLE_RATE;
    const pulse = t < p.impactMs ? Math.sin((Math.PI * t) / p.impactMs) : 0;
    const contactBurst = rand() * Math.exp(-t / p.burstDecay) * p.noiseMix;
    const excite = pulse + contactBurst;

    const sum = bp1(excite) * p.f1.w + bp2(excite) * p.f2.w + bp3(excite) * p.f3.w;
    let y = hpf(lpf(sum));

    const tail = dur - t;
    if (tail < 0.005) {
      y *= 0.5 * (1 - Math.cos((Math.PI * Math.max(0, tail)) / 0.005));
    }
    raw[i] = y;
    const a = Math.abs(y);
    if (a > maxAbs) maxAbs = a;
  }

  const gain = maxAbs > 1e-6 ? (p.targetPeak * levelVar) / maxAbs : 1;
  for (let i = 0; i < totalSamples; i += 1) {
    raw[i] = Math.tanh(raw[i] * gain * 1.05);
  }

  return encodeMono16BitWav(raw);
}

/**
 * 合成答对 / 确认通过的温润清脆音（约 250ms）：
 * 柔和马林巴 / 水晶轻拨和弦（G5 -> D6，带自然指数衰减与泛音，清脆悦耳不刺耳）
 */
export function synthesizeCorrectChimeWav(): Uint8Array {
  const durationSec = 0.26;
  const totalSamples = Math.round(durationSec * WAV_SAMPLE_RATE);
  const samples = new Float32Array(totalSamples);

  const notes = [
    { start: 0.0, freq: 783.99, amp: 0.42, decay: 0.072 }, // G5
    { start: 0.068, freq: 1174.66, amp: 0.44, decay: 0.095 }, // D6
  ];

  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / WAV_SAMPLE_RATE;
    let v = 0;
    for (const n of notes) {
      const dt = t - n.start;
      if (dt < 0) continue;
      const attack = Math.min(1, dt / 0.0035);
      const env = Math.exp(-dt / n.decay) * attack;
      const fundamental = Math.sin(2 * Math.PI * n.freq * dt);
      const harmonic2 = Math.sin(2 * Math.PI * n.freq * 2 * dt) * 0.18 * Math.exp(-dt / 0.032);
      const harmonic3 = Math.sin(2 * Math.PI * n.freq * 3 * dt) * 0.06 * Math.exp(-dt / 0.018);
      v += (fundamental + harmonic2 + harmonic3) * n.amp * env;
    }
    const tail = durationSec - t;
    const fadeOut = tail < 0.015 ? Math.max(0, tail / 0.015) : 1;
    samples[i] = v * fadeOut;
  }

  return encodeMono16BitWav(samples);
}

/**
 * 合成拼错 / 需注意的轻柔木质双轻叩音（约 200ms）：
 * 柔和短促的「咚-咕」轻提示（E4 -> C4 阻尼木琴叩击，清晰提醒但不刺耳、不烦躁）
 */
export function synthesizeWrongChimeWav(): Uint8Array {
  const durationSec = 0.21;
  const totalSamples = Math.round(durationSec * WAV_SAMPLE_RATE);
  const samples = new Float32Array(totalSamples);

  const knocks = [
    { start: 0.0, freq: 329.63, amp: 0.44, decay: 0.038 }, // E4
    { start: 0.072, freq: 261.63, amp: 0.46, decay: 0.052 }, // C4
  ];

  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / WAV_SAMPLE_RATE;
    let v = 0;
    for (const k of knocks) {
      const dt = t - k.start;
      if (dt < 0) continue;
      const attack = Math.min(1, dt / 0.0025);
      const env = Math.exp(-dt / k.decay) * attack;
      const body = Math.sin(2 * Math.PI * k.freq * dt);
      const warmHarm = Math.sin(2 * Math.PI * k.freq * 2 * dt) * 0.12 * Math.exp(-dt / 0.015);
      v += (body + warmHarm) * k.amp * env;
    }
    const tail = durationSec - t;
    const fadeOut = tail < 0.015 ? Math.max(0, tail / 0.015) : 1;
    samples[i] = v * fadeOut;
  }

  return encodeMono16BitWav(samples);
}

// ==========================================================
// AudioService 本体
// ==========================================================

class AudioService {
  private initPromise: Promise<void> | null = null;
  private pronDir: Directory | null = null;
  private sfxDir: Directory | null = null;
  private wordPlayer: AudioPlayer | null = null;
  private wordPlayerUri: string | null = null;
  private wordPlayerSub: { remove: () => void } | null = null;
  private wordPlayerRate = 1.0;
  private wordPlayerRateApplied = false;
  private activeWordContext: {
    word: string;
    accent: PronunciationAccent;
    rate: number;
    token: number;
    retriedCorrupt: boolean;
  } | null = null;
  private webAudio: HTMLAudioElement | null = null;
  private webSfxCtx: AudioContext | null = null;
  private webSfxBuffers = new Map<string, AudioBuffer>();
  private ttsActive = false;
  private wordPlayerToken = 0;
  private keyClickCursor = 0;
  private keyTapStyle: KeyTapStyle = 'mahjong';
  private sfxPlayers = new Map<string, AudioPlayer>();
  private sfxFiles = new Map<string, File>();
  private inFlightDownloads = new Map<string, Promise<boolean>>();
  private verifiedPronFiles = new Set<string>();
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
          const style = this.keyTapStyle;
          await Promise.all([
            this.ensureSfxFile(`correct_${SFX_VERSION}`, synthesizeCorrectChimeWav),
            this.ensureSfxFile(`wrong_${SFX_VERSION}`, synthesizeWrongChimeWav),
            this.ensureSfxFile(`click_${SFX_VERSION}_${style}_0`, () =>
              synthesizeMechanicalClickWav('letter', 0, style)
            ),
            this.ensureSfxFile(`click_${SFX_VERSION}_${style}_1`, () =>
              synthesizeMechanicalClickWav('letter', 1, style)
            ),
            this.ensureSfxFile(`click_${SFX_VERSION}_${style}_2`, () =>
              synthesizeMechanicalClickWav('letter', 2, style)
            ),
            this.ensureSfxFile(`click_${SFX_VERSION}_${style}_3`, () =>
              synthesizeMechanicalClickWav('letter', 3, style)
            ),
            this.ensureSfxFile(`click_${SFX_VERSION}_${style}_space`, () =>
              synthesizeMechanicalClickWav('space', 0, style)
            ),
            this.ensureSfxFile(`click_${SFX_VERSION}_${style}_backspace`, () =>
              synthesizeMechanicalClickWav('backspace', 0, style)
            ),
          ]);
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

  private async ensureSfxFile(name: string, buildWav: () => Uint8Array): Promise<File> {
    this.ensureDirectories();
    const cached = this.sfxFiles.get(name);
    if (cached !== undefined && cached.exists) return cached;
    const dir = this.sfxDir;
    if (dir === null) {
      throw new Error('[AudioService] 音效目录未就绪。');
    }
    const file = new File(dir, name + '.wav');
    if (!file.exists || file.size === 0) {
      file.write(buildWav());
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

  private playWebWavBytes(cacheKey: string, buildWav: () => Uint8Array): void {
    try {
      const AudioCtx =
        typeof window !== 'undefined'
          ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined;
      if (!AudioCtx) return;
      if (!this.webSfxCtx) {
        this.webSfxCtx = new AudioCtx();
      }
      const ctx = this.webSfxCtx;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => undefined);
      }
      const cachedBuf = this.webSfxBuffers.get(cacheKey);
      if (cachedBuf) {
        const src = ctx.createBufferSource();
        src.buffer = cachedBuf;
        src.connect(ctx.destination);
        src.start(0);
        return;
      }
      const wav = buildWav();
      const copy = new ArrayBuffer(wav.byteLength);
      new Uint8Array(copy).set(wav);
      void ctx.decodeAudioData(copy).then((audioBuf) => {
        this.webSfxBuffers.set(cacheKey, audioBuf);
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(ctx.destination);
        src.start(0);
      }).catch(() => undefined);
    } catch {
      // 忽略 Web 音效限制
    }
  }

  private async playSfx(name: string, buildWav: () => Uint8Array): Promise<void> {
    if (Platform.OS === 'web') {
      this.playWebWavBytes(name, buildWav);
      return;
    }
    try {
      await this.init();
      const file = await this.ensureSfxFile(name, buildWav);
      const player = this.getSfxPlayer(name, file);
      player.pause();
      await player.seekTo(0);
      player.play();
    } catch (error: unknown) {
      console.warn('[AudioService] 音效播放失败：', name, error);
    }
  }

  /** 设置当前按键手感音色（mahjong 润轴麻将音 / creamy 醇厚静音闷轴 / crisp_ios 清脆轻敲） */
  public setKeyTapStyle(style: KeyTapStyle): void {
    this.keyTapStyle = style;
  }

  public getKeyTapStyle(): KeyTapStyle {
    return this.keyTapStyle;
  }

  /** 在设置页切换手感时播放 4 连击快速试听（哒哒哒哒） */
  public playKeyTapPreview(style?: KeyTapStyle): void {
    const target = style ?? this.keyTapStyle;
    const delays = [0, 92, 180, 272];
    delays.forEach((ms, idx) => {
      setTimeout(() => {
        void this.playKeyTap('a', idx === 3 ? 'space' : 'letter', target);
      }, ms);
    });
  }

  /** 答对温润清脆提示音（柔和马林巴水晶双音） */
  public async playCorrect(): Promise<void> {
    await this.playSfx(`correct_${SFX_VERSION}`, synthesizeCorrectChimeWav);
  }

  /** 答错轻柔木质双轻叩提示音（温和提醒不刺耳） */
  public async playWrong(): Promise<void> {
    await this.playSfx(`wrong_${SFX_VERSION}`, synthesizeWrongChimeWav);
  }

  /**
   * 物理腔体机械键盘「哒哒哒」敲击音（轮转 4 组独立声道与微妙键位差异，连打丝滑不截断）
   */
  public async playKeyTap(
    letterOrKind: string,
    kindOverride?: KeyTapKind,
    styleOverride?: KeyTapStyle
  ): Promise<void> {
    const style = styleOverride ?? this.keyTapStyle;
    const kind: KeyTapKind =
      kindOverride ??
      (letterOrKind === ' ' || letterOrKind === 'space'
        ? 'space'
        : letterOrKind === 'backspace' || letterOrKind === '⌫'
          ? 'backspace'
          : letterOrKind === 'enter' || letterOrKind === 'submit'
            ? 'enter'
            : 'letter');

    if (kind === 'letter') {
      const slot = this.keyClickCursor % 4;
      this.keyClickCursor = (this.keyClickCursor + 1) % 4;
      await this.playSfx(`click_${SFX_VERSION}_${style}_${slot}`, () =>
        synthesizeMechanicalClickWav('letter', slot, style)
      );
      return;
    }
    await this.playSfx(`click_${SFX_VERSION}_${style}_${kind}`, () =>
      synthesizeMechanicalClickWav(kind, 0, style)
    );
  }

  private stopTtsIfActive(): void {
    if (!this.ttsActive) return;
    this.ttsActive = false;
    try {
      Speech.stop();
    } catch {
      // 忽略
    }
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
    const sub = this.wordPlayerSub;
    this.wordPlayerSub = null;
    if (sub !== null) {
      try {
        sub.remove();
      } catch {
        // 忽略
      }
    }
    const player = this.wordPlayer;
    this.wordPlayer = null;
    this.wordPlayerUri = null;
    this.wordPlayerRateApplied = false;
    if (player === null) return;
    try {
      player.pause();
      player.remove();
    } catch {
      // 播放器可能已被native侧回收，忽略
    }
  }

  /** 为持久复用的单一 native AudioPlayer 挂载监听（捕获解码异常自动自愈，不再每次播完销毁重建） */
  private attachWordPlayerListener(player: AudioPlayer): void {
    if (this.wordPlayerSub !== null) {
      try {
        this.wordPlayerSub.remove();
      } catch {
        // ignore
      }
      this.wordPlayerSub = null;
    }
    this.wordPlayerSub = player.addListener('playbackStatusUpdate', (status) => {
      if (this.wordPlayer !== player) return;
      if (!this.wordPlayerRateApplied && status.isLoaded) {
        this.wordPlayerRateApplied = true;
        this.applyPlayerRateAndVolume(player, this.wordPlayerRate);
      }
      const errMsg = (status as { error?: string | null }).error;
      if (typeof errMsg === 'string' && errMsg.trim().length > 0) {
        console.warn('[AudioService] 原生播放器解码错误，尝试自愈重拉有道音频：', errMsg);
        const ctx = this.activeWordContext;
        this.releaseWordPlayer();
        if (ctx && ctx.token === this.wordPlayerToken) {
          void this.recoverFromCorruptOrBrokenPlayback(ctx);
        }
      }
    });
  }

  /** 播放器报解码错或缓存损坏时的单次自愈：删脏文件 → 重新下载有道 MP3 → 重播；仅彻底失败才降级 TTS */
  private async recoverFromCorruptOrBrokenPlayback(ctx: {
    word: string;
    accent: PronunciationAccent;
    rate: number;
    token: number;
    retriedCorrupt: boolean;
  }): Promise<void> {
    if (ctx.retriedCorrupt || ctx.token !== this.wordPlayerToken) return;
    ctx.retriedCorrupt = true;
    const file = await this.ensureYoudaoAudioFile(ctx.word, ctx.accent, true);
    if (ctx.token !== this.wordPlayerToken) return;
    if (file !== null) {
      const ok = await this.playWordUri(file.uri, ctx.rate, ctx.token, ctx);
      if (ok || ctx.token !== this.wordPlayerToken) return;
    }
    if (ctx.token === this.wordPlayerToken) {
      this.speakViaTts(ctx.word, ctx.accent, ctx.rate);
    }
  }

  /**
   * 跨端播放本地或 HTTP 音频 URI：
   *   - 原生端持久复用同一个 ExoPlayer 实例（同词直接 pause + seekTo(0) + play，换词用 replace），
   *     彻底杜绝连续点击 4~5 次反复新建/销毁 ExoPlayer 与 MediaSession 引发的播放器报错降级本地 TTS。
   *   - 若复用实例偶发失效，先重建一次播放器重播同一份有道 MP3，绝不草率回退系统 TTS。
   */
  private async playWordUri(
    uri: string,
    safeRate: number,
    token: number,
    ctx?: {
      word: string;
      accent: PronunciationAccent;
      rate: number;
      token: number;
      retriedCorrupt: boolean;
    }
  ): Promise<boolean> {
    if (token !== this.wordPlayerToken) return true;
    try {
      this.stopTtsIfActive();

      if (Platform.OS === 'web' && typeof Audio !== 'undefined') {
        const prevWeb = this.webAudio;
        this.webAudio = null;
        if (prevWeb !== null) {
          try {
            prevWeb.pause();
            prevWeb.src = '';
          } catch {
            // ignore
          }
        }
        const audio = new Audio(uri);
        audio.playbackRate = safeRate;
        audio.volume = 1.0;
        this.webAudio = audio;
        audio.onended = () => {
          if (this.webAudio === audio) this.webAudio = null;
        };
        try {
          await audio.play();
        } catch (playErr: unknown) {
          // 被用户下一次更快点击打断不属于播放失败，绝不触发本地 TTS
          if (token !== this.wordPlayerToken) return true;
          if (playErr instanceof Error && playErr.name === 'AbortError') return true;
          throw playErr;
        }
        return true;
      }

      this.wordPlayerRate = safeRate;
      this.activeWordContext = ctx ?? null;

      // 优先复用已有单一播放器：同词零开销重播，换词平滑 replace
      if (this.wordPlayer !== null) {
        const reused = this.wordPlayer;
        try {
          if (this.wordPlayerUri === uri) {
            reused.pause();
            await reused.seekTo(0);
            if (token !== this.wordPlayerToken) return true;
            this.applyPlayerRateAndVolume(reused, safeRate);
            reused.play();
            return true;
          }
          reused.pause();
          this.wordPlayerRateApplied = false;
          reused.replace({ uri });
          this.wordPlayerUri = uri;
          this.applyPlayerRateAndVolume(reused, safeRate);
          reused.play();
          return true;
        } catch (reuseErr: unknown) {
          console.warn('[AudioService] 复用播放器异常，重建一次播放器重播有道音频：', reuseErr);
          this.releaseWordPlayer();
          if (token !== this.wordPlayerToken) return true;
        }
      }

      // 首次播放或异常自愈重建：创建一个新的持久播放器
      const player = createAudioPlayer({ uri });
      this.wordPlayer = player;
      this.wordPlayerUri = uri;
      this.wordPlayerRateApplied = false;
      this.attachWordPlayerListener(player);
      this.applyPlayerRateAndVolume(player, safeRate);
      player.play();
      return true;
    } catch (error: unknown) {
      if (token !== this.wordPlayerToken) return true;
      console.warn('[AudioService] 音频 URI 播放失败：', error);
      this.releaseWordPlayer();
      return false;
    }
  }

  private speakViaTts(word: string, accent: PronunciationAccent, rate = 1.0): void {
    const safeRate = Math.min(1.6, Math.max(0.45, Number.isFinite(rate) ? rate : 1.0));
    try {
      if (this.ttsActive) {
        Speech.stop();
      }
      this.ttsActive = true;
      Speech.speak(word, {
        language: ttsLanguageOf(accent),
        rate: safeRate,
        pitch: 1.0,
        volume: 1.0,
        onDone: () => {
          this.ttsActive = false;
        },
        onStopped: () => {
          this.ttsActive = false;
        },
        onError: () => {
          this.ttsActive = false;
        },
      });
    } catch (error: unknown) {
      this.ttsActive = false;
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
    this.wordPlayerRate = Math.min(2.0, Math.max(0.45, Number.isFinite(rate) ? rate : 1.0));
    if (this.wordPlayer !== null) {
      this.applyPlayerRateAndVolume(this.wordPlayer, this.wordPlayerRate);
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

  /** 校验本地已缓存的有道发音文件是否完整有效（首验后进内存集合，后续 0 I/O 秒判） */
  private async isCachedFileValid(file: File, fileName: string): Promise<boolean> {
    try {
      if (!file.exists || file.size < MIN_VALID_AUDIO_BYTES) return false;
      if (this.verifiedPronFiles.has(fileName)) return true;
      if (typeof file.bytes === 'function') {
        const bytes = await file.bytes();
        if (!isValidAudioBytes(bytes)) {
          try {
            file.delete();
          } catch {
            // ignore
          }
          return false;
        }
      }
      this.verifiedPronFiles.add(fileName);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 原子下载并校验有道发音 MP3（同一单词+口音全 App 并发去重、先落临时文件再校验提交、失败自动重试 1 次）：
   * 彻底杜绝「后台预加载与连续点击同时写同一文件路径」或「下到半截/HTML 错误页」导致的误降级本地 TTS。
   */
  private async ensureYoudaoAudioFile(
    word: string,
    accent: PronunciationAccent,
    forceRedownload = false
  ): Promise<File | null> {
    let file: File;
    try {
      file = this.pronunciationFile(word, accent);
    } catch {
      return null;
    }
    const fileName = this.pronFileName(word, accent);
    if (!forceRedownload && (await this.isCachedFileValid(file, fileName))) {
      return file;
    }
    if (forceRedownload) {
      this.verifiedPronFiles.delete(fileName);
    }

    let task = this.inFlightDownloads.get(fileName);
    if (!task) {
      const url =
        YOUDAO_DICTVOICE_URL +
        '?audio=' +
        encodeURIComponent(word) +
        '&type=' +
        String(youdaoTypeOf(accent));
      const dir = this.pronDir;
      task = (async (): Promise<boolean> => {
        if (!dir) return false;
        const probeTmp = new File(dir, `${fileName}.probe.tmp`);
        const supportsStaging = typeof probeTmp.move === 'function' || typeof probeTmp.bytes === 'function';
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const targetFile = supportsStaging
            ? new File(
                dir,
                `${fileName}.${Date.now()}_${Math.random().toString(36).slice(2, 7)}.tmp`
              )
            : file;
          try {
            await withTimeout(
              File.downloadFileAsync(url, targetFile, { idempotent: true }),
              DOWNLOAD_TIMEOUT_MS,
              '有道发音下载'
            );
            if (!targetFile.exists || targetFile.size < MIN_VALID_AUDIO_BYTES) {
              throw new Error('有道返回文件过小或为空');
            }
            let validBytes: Uint8Array | null = null;
            if (typeof targetFile.bytes === 'function') {
              validBytes = await targetFile.bytes();
              if (!isValidAudioBytes(validBytes)) {
                throw new Error('有道返回非合法音频数据');
              }
            }
            if (supportsStaging) {
              if (file.exists) {
                try {
                  file.delete();
                } catch {
                  // ignore
                }
              }
              if (typeof targetFile.move === 'function') {
                try {
                  await targetFile.move(file);
                } catch {
                  if (validBytes !== null) {
                    file.write(validBytes);
                  } else {
                    throw new Error('有道临时音频提交失败');
                  }
                }
              } else if (validBytes !== null) {
                file.write(validBytes);
              }
            }
            if (file.exists && file.size >= MIN_VALID_AUDIO_BYTES) {
              this.verifiedPronFiles.add(fileName);
              return true;
            }
          } catch (error: unknown) {
            if (!supportsStaging && file.exists) {
              try {
                file.delete();
              } catch {
                // ignore
              }
            }
            if (attempt === 1) {
              console.warn('[AudioService] 有道发音不可用，降级离线 TTS：', word, error);
            } else {
              await new Promise((r) => setTimeout(r, 220));
            }
          } finally {
            if (supportsStaging) {
              try {
                if (targetFile.exists) targetFile.delete();
              } catch {
                // ignore temp cleanup failure
              }
            }
          }
        }
        return false;
      })().finally(() => {
        if (this.inFlightDownloads.get(fileName) === task) {
          this.inFlightDownloads.delete(fileName);
        }
      });
      this.inFlightDownloads.set(fileName, task);
    }

    const ok = await task;
    if (ok && file.exists && file.size >= MIN_VALID_AUDIO_BYTES) {
      return file;
    }
    return null;
  }

  /**
   * 单词发音主入口（统一使用有道真人发音 + 永久本地离线缓存 -> 断网兜底 expo-speech）：
   *   1. 优先复用本地已缓存的有道 MP3（Paths.document/parro_pron，0 延迟离线可播）
   *   2. 未缓存时原子并发去重拉取有道美音/英音并校验落盘
   *   3. 持久复用单一播放器播放，离线且未缓存时才无感降级 expo-speech，绝不哑火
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

    // 2. 原生端：永久本地有道缓存 -> 并发去重原子下载有道 -> 失败才降级离线 TTS
    const file = await this.ensureYoudaoAudioFile(trimmed, accent, false);
    if (token !== this.wordPlayerToken) return;
    if (file === null) {
      this.speakViaTts(trimmed, accent, safeRate);
      return;
    }

    const ctx = {
      word: trimmed,
      accent,
      rate: safeRate,
      token,
      retriedCorrupt: false,
    };
    const ok = await this.playWordUri(file.uri, safeRate, token, ctx);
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
            const cachedFile = await this.ensureYoudaoAudioFile(word, accent, false);
            if (cachedFile !== null) {
              cachedCount += 1;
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
    this.activeWordContext = null;
    this.ttsActive = false;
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