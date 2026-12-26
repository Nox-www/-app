/**
 * 插件 · ext-miraa-studio · 文件 ⑧ —— src/features/ext-miraa-studio/engine.ts
 * --------------------------------------------------------
 * Miraa 听读 / 回声底层引擎（订阅式快照，UI 零轮询）：
 *   🎧 原声对齐：外部 MediaClock（expo-audio / expo-video）+ 100ms ticker，
 *      句级二分定位 + 词级高亮，seekToCue / seekToWord 精确跳播。
 *   🔊 无原声 TTS 双驱动：
 *      - system：expo-speech 逐句朗读，onBoundary 词级实时高亮，
 *        机型不支持 boundary 时自动降级「按词长估时」高亮，永不卡死。
 *      - remote：OpenAI 兼容 /audio/speech 句级流水线（播当前句时预取下一句），
 *        playbackStatusUpdate 驱动词级卡拉OK高亮。
 *   🎙️ Echo 回声法：playCueOnce 单句原声/TTS 回放 + playRecordingFile 跟读对比。
 * 偏好经 PluginKVStore 持久化；严禁 expo-av。
 */

import { Platform } from 'react-native';
import { createAudioPlayer, type AudioPlayer } from 'expo-audio';
import { File } from 'expo-file-system';
import * as Speech from 'expo-speech';

import { audioService } from '@core/audio/AudioService';
import type { MediaEpisode, SubtitleCue } from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import { shortHash } from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';

import {
  hasNativeOfflineTtsSynthesizer,
  synthesizeNativeOfflineWav,
} from '../../../modules/parro-walkman';
import {
  getRemoteTtsCapability,
  isRemoteTtsReady,
  sanitizeAiConfig,
  shapeTextForTtsStyle,
  synthesizeSentenceAudioBuffer,
} from './aiApi';
import {
  calibrateWordTimingsForBuffer,
  decodeWavPcmSpeechBounds,
  getPersistedAudioUri,
  isTimelineSaneForDuration,
  persistAudioBuffer,
} from './audioTrackStore';
import {
  estimateWordTimings,
  resolveWordStartMs,
  tokenCharRatio,
  tokenizeWithSpans,
  tokenIndexAtChar,
  type TokenSpan,
} from './textUtils';
import {
  DEFAULT_STUDIO_PREFS,
  INITIAL_SNAPSHOT,
  MIRAA_PLUGIN_ID,
  type MediaClock,
  type StudioPrefs,
  type StudioSnapshot,
  type TtsDriverKind,
} from './types';

const PREFS_KEY = 'prefs';
const TICK_MS = 40;
const SPEECH_GUARD_MS = 5000;
const ALLOWED_RATES = [0.75, 1, 1.25, 1.5] as const;

export type StudioLoopMode = 'off' | 'single' | 'all';

// ==========================================================
// 偏好持久化
// ==========================================================

export function sanitizeStudioPrefs(raw: unknown): StudioPrefs {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_STUDIO_PREFS, ai: { ...DEFAULT_STUDIO_PREFS.ai } };
  const record = raw as Record<string, unknown>;
  const rate = record.rate;
  return {
    mode: record.mode === 'read' ? 'read' : 'listen',
    showTranslation: record.showTranslation !== false,
    rate:
      typeof rate === 'number' && (ALLOWED_RATES as readonly number[]).includes(rate)
        ? rate
        : 1,
    accent: record.accent === 'uk' ? 'uk' : 'us',
    autoScroll: record.autoScroll !== false,
    ai: sanitizeAiConfig(record.ai),
  };
}

export async function loadStudioPrefs(): Promise<StudioPrefs> {
  try {
    return sanitizeStudioPrefs(await PluginKVStore.get<unknown>(MIRAA_PLUGIN_ID, PREFS_KEY));
  } catch (error: unknown) {
    console.warn('[ext-miraa-studio] 读取偏好失败，使用默认值：', error);
    return { ...DEFAULT_STUDIO_PREFS, ai: { ...DEFAULT_STUDIO_PREFS.ai } };
  }
}

export async function saveStudioPrefs(prefs: StudioPrefs): Promise<void> {
  try {
    await PluginKVStore.set(MIRAA_PLUGIN_ID, PREFS_KEY, prefs);
  } catch (error: unknown) {
    console.warn('[ext-miraa-studio] 保存偏好失败：', error);
  }
}

// ==========================================================
// 引擎
// ==========================================================

type Listener = (snapshot: StudioSnapshot) => void;

interface SpeakResult {
  ok: boolean;
}

export class MiraaStudioEngine {
  private episode: MediaEpisode | null = null;
  private prefs: StudioPrefs = { ...DEFAULT_STUDIO_PREFS, ai: { ...DEFAULT_STUDIO_PREFS.ai } };
  private snapshot: StudioSnapshot = { ...INITIAL_SNAPSHOT };
  private listeners = new Set<Listener>();
  private sessionToken = 0;

  private mediaClock: MediaClock | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private lastPositionEmit = 0;

  private ttsDriver: TtsDriverKind = 'system';
  private ttsPlayer: AudioPlayer | null = null;
  private webAudioEl: HTMLAudioElement | null = null;
  private ttsInflight = new Map<string, Promise<string>>();
  private calibratedTimelines = new Map<string, Array<{ startMs: number; endMs: number }>>();

  /** Web 端在用户点击手势内同步解锁 HTML5 Audio，避免异步 fetch 云端 TTS 后被浏览器 Autoplay 静默拦截 */
  private unlockWebAudio(): void {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || typeof window.Audio === 'undefined') {
      return;
    }
    if (this.webAudioEl === null) {
      this.webAudioEl = new window.Audio();
      this.webAudioEl.preload = 'auto';
    }
    try {
      this.webAudioEl.muted = true;
      const p = this.webAudioEl.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (this.webAudioEl && this.webAudioEl.muted) {
            this.webAudioEl.pause();
            this.webAudioEl.muted = false;
          }
        }).catch(() => {
          if (this.webAudioEl) this.webAudioEl.muted = false;
        });
      }
    } catch {
      // ignore
    }
  }

  private estimateTimer: ReturnType<typeof setInterval> | null = null;
  private boundaryReceived = false;
  private loopMode: StudioLoopMode = 'off';
  private unsubAudioFocus: (() => void) | null = null;
  /** 暂停时记录当前句内精确进度（0..1）与词索引，点击继续时原地续播绝不重头开始 */
  private pausedCueIndex = -1;
  private pausedWithinCueRatio = 0;
  private pausedTokenIndex = 0;

  constructor() {
    this.unsubAudioFocus = eventBus.on('audio:focus-claim', ({ owner }) => {
      if (owner === 'walkman' && this.snapshot.status === 'playing') {
        this.pause();
      }
    });
  }

  public setLoopMode(mode: StudioLoopMode): void {
    this.loopMode = mode;
  }

  public getLoopMode(): StudioLoopMode {
    return this.loopMode;
  }

  // ---------- 订阅 ----------

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): StudioSnapshot {
    return this.snapshot;
  }

  public getEpisode(): MediaEpisode | null {
    return this.episode;
  }

  private emit(patch: Partial<StudioSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener(this.snapshot);
  }

  // ---------- 装载 ----------

  public loadEpisode(
    ep: MediaEpisode,
    prefs: StudioPrefs,
    restored?: { activeCueIndex?: number; positionMs?: number }
  ): void {
    this.cancelSession();
    this.cachedEpisodeId = null;
    this.pausedCueIndex = -1;
    this.pausedWithinCueRatio = 0;
    this.pausedTokenIndex = 0;
    this.episode = ep;
    this.prefs = prefs;
    this.ttsDriver = isRemoteTtsReady(prefs.ai) ? 'remote' : 'system';
    const maxCueIdx = Math.max(0, ep.cues.length - 1);
    const initialCue =
      typeof restored?.activeCueIndex === 'number' && Number.isFinite(restored.activeCueIndex)
        ? Math.max(0, Math.min(Math.trunc(restored.activeCueIndex), maxCueIdx))
        : 0;
    const initialPos =
      typeof restored?.positionMs === 'number' && Number.isFinite(restored.positionMs) && restored.positionMs > 0
        ? restored.positionMs
        : ep.cues[initialCue]?.startMs ?? 0;
    this.emit({
      status: initialCue > 0 || initialPos > 0 ? 'paused' : 'idle',
      sourceKind: ep.localUriOrUrl.length > 0 ? 'media' : 'tts',
      activeCueIndex: initialCue,
      activeTokenIndex: -1,
      positionMs: initialPos,
      durationMs: ep.durationMs,
      rate: prefs.rate,
      ttsPreparing: false,
      error: null,
    });
  }

  /** 补挂正文后原地刷新（保留媒体时钟与播放位置） */
  public updateEpisode(ep: MediaEpisode): void {
    this.episode = ep;
    const maxIndex = Math.max(0, ep.cues.length - 1);
    this.emit({
      activeCueIndex: Math.min(this.snapshot.activeCueIndex, maxIndex),
      durationMs: ep.durationMs > 0 ? ep.durationMs : this.snapshot.durationMs,
    });
  }

  public attachMediaClock(clock: MediaClock): void {
    this.mediaClock = clock;
    clock.setRate(this.prefs.rate);
    this.emit({ sourceKind: 'media' });
  }

  public detachMediaClock(): void {
    this.mediaClock = null;
  }

  public setPrefs(prefs: StudioPrefs): void {
    const rateChanged = prefs.rate !== this.prefs.rate;
    this.prefs = prefs;
    this.ttsDriver = (this.cachedEpisodeId && this.cachedEpisodeId === this.episode?.id) || isRemoteTtsReady(prefs.ai) ? 'remote' : 'system';
    if (rateChanged) this.setRate(prefs.rate);
  }

  public setRate(rate: number): void {
    const normalized = (ALLOWED_RATES as readonly number[]).includes(rate) ? rate : 1;
    this.prefs = { ...this.prefs, rate: normalized };
    if (this.mediaClock !== null) this.mediaClock.setRate(normalized);
    if (this.ttsPlayer !== null) {
      try {
        this.ttsPlayer.setPlaybackRate(normalized, 'high');
      } catch {
        // 播放器未就绪
      }
    }
    if (this.webAudioEl !== null) {
      try {
        this.webAudioEl.playbackRate = normalized;
      } catch {
        // ignore
      }
    }
    this.emit({ rate: normalized });
  }

  // ---------- 播放控制 ----------

  public play(): void {
    const ep = this.episode;
    if (ep === null) return;
    void eventBus.emit('audio:focus-claim', { owner: 'miraa' });
    if (this.snapshot.sourceKind === 'media') {
      if (this.mediaClock === null) {
        this.emit({ status: 'error', error: '原声播放器未就绪，请重新打开本篇' });
        return;
      }
      this.cancelSession();
      if (this.snapshot.status === 'finished') this.seekToTime(0);
      this.mediaClock.play();
      this.emit({ status: 'playing', error: null });
      this.startTicker();
      return;
    }
    if (ep.cues.length === 0) {
      this.emit({ status: 'error', error: '本篇还没有正文，请先粘贴英文正文' });
      return;
    }
    const isRestartingFromEnd = this.snapshot.status === 'finished';
    const startCue = isRestartingFromEnd ? 0 : this.snapshot.activeCueIndex;
    const resumeRatio =
      !isRestartingFromEnd && this.pausedCueIndex === startCue && this.pausedWithinCueRatio > 0.01 && this.pausedWithinCueRatio < 0.96
        ? this.pausedWithinCueRatio
        : 0;
    const resumeToken =
      !isRestartingFromEnd && this.pausedCueIndex === startCue && this.pausedTokenIndex > 0
        ? this.pausedTokenIndex
        : 0;
    this.pausedCueIndex = -1;
    this.pausedWithinCueRatio = 0;
    this.pausedTokenIndex = 0;

    this.unlockWebAudio();
    this.cancelSession();
    const token = ++this.sessionToken;
    this.emit({ status: 'playing', activeCueIndex: startCue, error: null });
    void (async () => {
      // 若本句已有本地永久缓存音频，即使未开云端 TTS 开关或 hasLocalTrack 仍在扫描，也直接用本地缓存无缝续播
      if (this.ttsDriver !== 'remote') {
        const curCue = ep.cues[startCue];
        if (curCue) {
          const cached = await getPersistedAudioUri(
            this.ttsCacheKey(curCue.enText),
            this.ttsTextFallbackKey(curCue.enText)
          );
          if (token !== this.sessionToken) return;
          if (cached !== null) {
            this.ttsDriver = 'remote';
          }
        }
      }
      if (this.ttsDriver === 'remote') {
        await this.runRemoteTts(token, startCue, resumeRatio);
      } else {
        await this.runSystemTts(token, startCue, resumeToken);
      }
    })();
  }

  public pause(): void {
    if (this.snapshot.status !== 'playing') return;
    // 在 cancelSession 暂停底层播放器前，先捕获当前句内播放比例与词位置，供点击继续时原地续播
    if (this.snapshot.sourceKind === 'tts') {
      this.pausedCueIndex = this.snapshot.activeCueIndex;
      this.pausedTokenIndex = Math.max(0, this.snapshot.activeTokenIndex);
      let ratio = 0;
      if (Platform.OS === 'web' && this.webAudioEl !== null) {
        const dur = this.webAudioEl.duration;
        const cur = this.webAudioEl.currentTime;
        if (Number.isFinite(dur) && dur > 0.1 && Number.isFinite(cur) && cur > 0) {
          ratio = Math.max(0, Math.min(0.95, cur / dur));
        }
      } else if (this.ttsPlayer !== null) {
        const dur = this.ttsPlayer.duration;
        const cur = this.ttsPlayer.currentTime;
        if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0.1 && typeof cur === 'number' && Number.isFinite(cur) && cur > 0) {
          ratio = Math.max(0, Math.min(0.95, cur / dur));
        }
      }
      if (ratio <= 0 && this.snapshot.activeTokenIndex > 0) {
        const curCue = this.episode?.cues[this.snapshot.activeCueIndex];
        if (curCue) {
          ratio = tokenCharRatio(curCue, this.snapshot.activeTokenIndex);
        }
      }
      this.pausedWithinCueRatio = ratio;
    }
    this.cancelSession();
    if (this.mediaClock !== null && this.snapshot.sourceKind === 'media') {
      this.mediaClock.pause();
    }
    this.emit({ status: 'paused' });
  }

  public stop(): void {
    this.pausedCueIndex = -1;
    this.pausedWithinCueRatio = 0;
    this.pausedTokenIndex = 0;
    this.cancelSession();
    if (this.mediaClock !== null) {
      this.mediaClock.pause();
      this.mediaClock.seek(0);
    }
    this.emit({ status: 'idle', activeCueIndex: 0, activeTokenIndex: -1, positionMs: 0 });
  }

  /** The scrubber represents the full recording, even when only a few cues exist. */
  public seekToTime(ms: number): void {
    const clock = this.mediaClock;
    if (!clock || this.snapshot.sourceKind !== 'media' || !Number.isFinite(ms)) return;
    const duration = this.snapshot.durationMs;
    if (!(duration > 0)) return;
    const position = Math.min(duration, Math.max(0, ms));
    clock.seek(position);
    this.updateMediaPosition(position, duration, this.snapshot.status === 'playing');
  }

  /** Native controls (including fullscreen) bypass the dock's play/pause callbacks. */
  public syncVideoPlayer(playing: boolean): void {
    const clock = this.mediaClock;
    if (!clock || this.episode?.mediaType !== 'video') return;
    const position = clock.getTimeMs();
    const duration = clock.getDurationMs();
    if (!Number.isFinite(position)) return;
    if (playing && this.ticker === null) this.startTicker();
    if (!playing) this.stopTicker();
    this.updateMediaPosition(
      position,
      Number.isFinite(duration) && duration > 0 ? duration : this.snapshot.durationMs,
      playing
    );
  }

  private updateMediaPosition(positionMs: number, durationMs: number, playing: boolean): void {
    const cues = this.episode?.cues ?? [];
    const activeCueIndex = this.findCueIndex(cues, positionMs);
    const cue = cues[activeCueIndex];
    const status = playing
      ? 'playing'
      : durationMs > 0 && positionMs >= durationMs - 120
        ? 'finished'
        : positionMs === 0 && this.snapshot.status === 'idle' ? 'idle' : 'paused';
    if (this.snapshot.status === status && this.snapshot.positionMs === positionMs &&
        this.snapshot.durationMs === durationMs && this.snapshot.activeCueIndex === activeCueIndex) return;
    this.emit({
      status, positionMs, durationMs, activeCueIndex,
      activeTokenIndex: cue ? this.findTokenIndex(cue, positionMs) : -1,
    });
  }

  public seekToCue(index: number): void {
    const ep = this.episode;
    if (ep === null || ep.cues.length === 0) return;
    const clamped = Math.max(0, Math.min(index, ep.cues.length - 1));
    const cue = ep.cues[clamped];
    const wasPlaying = this.snapshot.status === 'playing';

    if (this.snapshot.sourceKind === 'media' && this.mediaClock !== null) {
      this.mediaClock.seek(cue.startMs);
      this.emit({
        activeCueIndex: clamped, activeTokenIndex: -1, positionMs: cue.startMs,
        status: wasPlaying ? 'playing' : 'paused',
      });
      return;
    }
    this.pausedCueIndex = -1;
    this.pausedWithinCueRatio = 0;
    this.pausedTokenIndex = 0;
    this.cancelSession();
    this.emit({ activeCueIndex: clamped, activeTokenIndex: -1, positionMs: cue.startMs });
    if (wasPlaying) this.play();
  }

  /**
   * 词级跳播 / 暂停仅高亮：
   *   - autoPlay = true（播放中）：跳转音频到该词并立即从该词续播
   *   - autoPlay = false（暂停中）：定位到该词并高亮，不自动启动播放
   */
  public seekToWord(cueIndex: number, tokenIndex: number, autoPlay?: boolean): void {
    const ep = this.episode;
    if (ep === null) return;
    const cue = ep.cues[cueIndex];
    if (cue === undefined) return;

    const shouldPlay = autoPlay ?? this.snapshot.status === 'playing';

    if (this.snapshot.sourceKind === 'media' && this.mediaClock !== null) {
      const targetMs = resolveWordStartMs(cue, tokenIndex);
      this.mediaClock.seek(targetMs);
      this.emit({
        activeCueIndex: cueIndex, activeTokenIndex: tokenIndex, positionMs: targetMs,
        status: this.snapshot.status === 'playing' ? 'playing' : 'paused',
      });
      if (shouldPlay && this.snapshot.status !== 'playing') {
        this.mediaClock.play();
        this.emit({ status: 'playing' });
        this.startTicker();
      }
      return;
    }

    this.cancelSession();
    if (!shouldPlay) {
      this.pausedCueIndex = cueIndex;
      this.pausedTokenIndex = tokenIndex;
      this.pausedWithinCueRatio = tokenCharRatio(cue, tokenIndex);
      const targetMs = resolveWordStartMs(cue, tokenIndex);
      this.emit({
        activeCueIndex: cueIndex,
        activeTokenIndex: tokenIndex,
        positionMs: targetMs,
        status: this.snapshot.status === 'idle' ? 'paused' : this.snapshot.status,
      });
      return;
    }

    this.pausedCueIndex = -1;
    this.pausedWithinCueRatio = 0;
    this.pausedTokenIndex = 0;

    this.unlockWebAudio();
    const session = ++this.sessionToken;
    this.emit({ activeCueIndex: cueIndex, activeTokenIndex: tokenIndex, status: 'playing', error: null });
    if (this.ttsDriver === 'remote') {
      const key = this.ttsCacheKey(cue.enText);
      const tl = this.calibratedTimelines.get(key);
      let startRatio = tokenCharRatio(cue, tokenIndex);
      if (tl && tl.length > tokenIndex && tl[tl.length - 1].endMs > 0) {
        startRatio = Math.max(0, Math.min(0.96, tl[tokenIndex].startMs / tl[tl.length - 1].endMs));
      }
      void this.runRemoteTts(session, cueIndex, startRatio);
    } else {
      void this.runSystemTts(session, cueIndex, tokenIndex);
    }
  }

  public nextCue(): void {
    this.seekToCue(this.snapshot.activeCueIndex + 1);
  }

  public prevCue(): void {
    this.seekToCue(this.snapshot.activeCueIndex - 1);
  }

  // ---------- 原声 ticker：句级二分 + 词级高亮 ----------

  private startTicker(): void {
    this.stopTicker();
    this.ticker = setInterval(() => this.tick(), TICK_MS);
  }

  private stopTicker(): void {
    if (this.ticker !== null) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private findCueIndex(cues: readonly SubtitleCue[], positionMs: number): number {
    let low = 0;
    let high = cues.length - 1;
    let answer = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (cues[mid].startMs <= positionMs) {
        answer = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return answer;
  }

  private findTokenIndex(cue: SubtitleCue, positionMs: number): number {
    const tokens = cue.wordTokens ?? [];
    for (let i = 0; i < tokens.length; i += 1) {
      const start = tokens[i].startMs;
      const end = tokens[i].endMs;
      if (start !== undefined && end !== undefined && positionMs >= start && positionMs < end) {
        return i;
      }
    }
    return -1;
  }

  private tick(): void {
    const ep = this.episode;
    if (ep === null || this.mediaClock === null || this.snapshot.status !== 'playing') return;
    const positionMs = this.mediaClock.getTimeMs();
    const liveDuration = this.mediaClock.getDurationMs();
    const durationMs = liveDuration > 0 ? liveDuration : ep.durationMs;

    // 单句循环：原声播放到当前句结尾时无缝回跳句首
    if (this.loopMode === 'single' && ep.cues.length > 0) {
      const currCue = ep.cues[this.snapshot.activeCueIndex];
      if (currCue !== undefined && currCue.endMs > currCue.startMs && positionMs >= currCue.endMs - 40) {
        this.mediaClock.seek(currCue.startMs);
        this.emit({
          activeCueIndex: this.snapshot.activeCueIndex,
          activeTokenIndex: 0,
          positionMs: currCue.startMs,
          durationMs,
        });
        return;
      }
    }

    if (durationMs > 0 && positionMs >= durationMs - 120) {
      if (this.loopMode === 'all') {
        this.mediaClock.seek(0);
        this.emit({ activeCueIndex: 0, activeTokenIndex: 0, positionMs: 0, durationMs });
        return;
      }
      this.mediaClock.pause();
      this.stopTicker();
      this.emit({ status: 'finished', positionMs: durationMs, durationMs, activeTokenIndex: -1 });
      return;
    }

    const cueIndex = ep.cues.length > 0 ? this.findCueIndex(ep.cues, positionMs) : 0;
    const cue = ep.cues[cueIndex];
    const rawTokenIdx = cue !== undefined ? this.findTokenIndex(cue, positionMs) : -1;
    // 防高倍速跳过短词：同一句内若一次跳跃超过 1 个词，逐步平滑递进
    let tokenIndex = rawTokenIdx;
    if (
      cueIndex === this.snapshot.activeCueIndex &&
      rawTokenIdx > this.snapshot.activeTokenIndex + 1 &&
      this.snapshot.activeTokenIndex >= 0
    ) {
      tokenIndex = this.snapshot.activeTokenIndex + 1;
    }
    const now = Date.now();
    const cueChanged =
      cueIndex !== this.snapshot.activeCueIndex || tokenIndex !== this.snapshot.activeTokenIndex;
    if (cueChanged || now - this.lastPositionEmit >= 250) {
      this.lastPositionEmit = now;
      this.emit({ activeCueIndex: cueIndex, activeTokenIndex: tokenIndex, positionMs, durationMs });
    }
  }

  // ---------- Echo 单句回放 / 跟读录音对比 ----------

  /** 单句回放（原声 seek 到句尾自动停 / TTS 单句朗读）。被中断返回 false。 */
  public async playCueOnce(cueIndex: number): Promise<boolean> {
    const ep = this.episode;
    if (ep === null) return false;
    const cue = ep.cues[cueIndex];
    if (cue === undefined) return false;

    this.cancelSession();
    const token = ++this.sessionToken;
    this.emit({ activeCueIndex: cueIndex, activeTokenIndex: -1, status: 'playing', error: null });

    if (this.snapshot.sourceKind === 'media' && this.mediaClock !== null) {
      const clock = this.mediaClock;
      clock.seek(cue.startMs);
      clock.play();
      this.startTicker();
      const budgetMs = Math.max(cue.endMs - cue.startMs, 500) / this.prefs.rate + 4000;
      const deadline = Date.now() + budgetMs;
      while (token === this.sessionToken && Date.now() < deadline) {
        await sleep(80);
        if (clock.getTimeMs() >= cue.endMs - 40) break;
      }
      if (token !== this.sessionToken) return false;
      clock.pause();
      this.stopTicker();
      this.emit({ status: 'paused' });
      return true;
    }

    if (this.ttsDriver === 'remote') {
      const ok = await this.playRemoteCue(token, cueIndex);
      if (token === this.sessionToken) this.emit({ status: 'paused' });
      return ok && token === this.sessionToken;
    }
    const spans = tokenizeWithSpans(cue.enText);
    const result = await this.speakSystem(cue.enText, spans, 0, token);
    if (token === this.sessionToken) this.emit({ status: 'paused' });
    return result.ok && token === this.sessionToken;
  }

  /** 播放用户跟读录音（对比回放第二步），播完自动释放播放器 */
  public async playRecordingFile(uri: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let player: AudioPlayer | null = null;
      let settled = false;
      let guard: ReturnType<typeof setTimeout> | null = null;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (guard !== null) clearTimeout(guard);
        try {
          player?.remove();
        } catch {
          // 已回收
        }
        resolve(ok);
      };
      try {
        player = createAudioPlayer({ uri });
        guard = setTimeout(() => finish(true), 120000);
        const subscription = player.addListener('playbackStatusUpdate', (status) => {
          if (status.didJustFinish) {
            subscription.remove();
            finish(true);
          }
        });
        player.play();
      } catch (error: unknown) {
        console.warn('[ext-miraa-studio] 跟读录音播放失败：', error);
        finish(false);
      }
    });
  }

  // ---------- 系统 TTS 驱动 ----------

  private clearEstimateTimer(): void {
    if (this.estimateTimer !== null) {
      clearInterval(this.estimateTimer);
      this.estimateTimer = null;
    }
  }

  /**
   * expo-speech 朗读一段文本：
   * onBoundary 精确词级高亮；无 boundary 的机型按词长估时兜底高亮。
   */
  private speakSystem(
    text: string,
    spans: readonly TokenSpan[],
    charOffset: number,
    token: number
  ): Promise<SpeakResult> {
    return new Promise<SpeakResult>((resolve) => {
      let settled = false;
      this.boundaryReceived = false;
      const startedAt = Date.now();
      const language = this.prefs.accent === 'uk' ? 'en-GB' : 'en-US';
      const rate = this.prefs.rate;

      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        this.clearEstimateTimer();
        clearTimeout(guard);
        resolve({ ok });
      };

      const guard = setTimeout(() => finish(true), SPEECH_GUARD_MS + text.length * 320);

      // 估时兜底：120ms 内无原生 boundary 即以 40ms 高频 + 词长加权步进高亮，彻底消除滞后与跳词
      const startSpanIdx = Math.max(0, tokenIndexAtChar(spans, charOffset));
      const wordSpans = spans.slice(startSpanIdx);
      const weights = wordSpans.map((sp) => {
        const len = Math.max(1, sp.token.text.replace(/[^A-Za-z0-9]/g, '').length);
        const punctBonus = /[,;:]/.test(sp.token.text) ? 2.4 : /[.!?]/.test(sp.token.text) ? 3.2 : 0;
        return Math.max(2.6, len + 1.4) + punctBonus;
      });
      const totalWeight = Math.max(1, weights.reduce((a, b) => a + b, 0));
      const estimatedTotalMs = Math.max(450, (totalWeight * 66) / Math.max(0.5, rate));
      const cumulativeEndMs: number[] = [];
      let accW = 0;
      for (const w of weights) {
        accW += w;
        cumulativeEndMs.push((accW / totalWeight) * estimatedTotalMs);
      }

      const estimateKick = setTimeout(() => {
        if (this.boundaryReceived || settled || token !== this.sessionToken) return;
        let lastEmittedIdx = startSpanIdx;
        this.estimateTimer = setInterval(() => {
          if (settled || token !== this.sessionToken) {
            this.clearEstimateTimer();
            return;
          }
          // 轻微提前 35ms 补偿 UI 渲染帧延迟
          const elapsed = Date.now() - startedAt + 35;
          let relIdx = 0;
          while (relIdx < cumulativeEndMs.length - 1 && elapsed >= cumulativeEndMs[relIdx]) {
            relIdx += 1;
          }
          let targetIdx = startSpanIdx + relIdx;
          // 顺序逐词推进，避免短词在高倍速下直接被跳过
          if (targetIdx > lastEmittedIdx + 1) {
            targetIdx = lastEmittedIdx + 1;
          }
          if (targetIdx !== this.snapshot.activeTokenIndex) {
            lastEmittedIdx = targetIdx;
            this.emit({ activeTokenIndex: targetIdx });
          }
        }, 40);
      }, 120);

      const originalFinish = finish;
      const wrappedFinish = (ok: boolean): void => {
        clearTimeout(estimateKick);
        originalFinish(ok);
      };

      try {
        Speech.speak(text, {
          language,
          rate,
          pitch: 1,
          onStart: () => {
            // 起点高亮起始词
            if (token === this.sessionToken) {
              this.emit({ activeTokenIndex: Math.max(0, tokenIndexAtChar(spans, charOffset)) });
            }
          },
          onBoundary: (ev: { charIndex: number; charLength: number }) => {
            this.boundaryReceived = true;
            this.clearEstimateTimer();
            if (token !== this.sessionToken) return;
            const index = tokenIndexAtChar(spans, ev.charIndex + charOffset);
            if (index >= 0) this.emit({ activeTokenIndex: index });
          },
          onDone: () => wrappedFinish(true),
          onStopped: () => wrappedFinish(false),
          onError: () => wrappedFinish(true),
        });
      } catch (error: unknown) {
        console.warn('[ext-miraa-studio] 系统 TTS 启动失败：', error);
        wrappedFinish(true);
      }
    });
  }

  private async runSystemTts(token: number, startCue: number, startToken: number): Promise<void> {
    const ep = this.episode;
    if (ep === null || ep.cues.length === 0) return;
    let i = Math.max(0, Math.min(startCue, ep.cues.length - 1));
    let nextStartToken = startToken;
    while (token === this.sessionToken && i < ep.cues.length) {
      const cue = ep.cues[i];
      const spans = tokenizeWithSpans(cue.enText);
      const fromToken = Math.max(0, Math.min(nextStartToken, Math.max(0, spans.length - 1)));
      nextStartToken = 0;
      const charOffset = fromToken > 0 && spans[fromToken] !== undefined ? spans[fromToken].start : 0;
      const text = charOffset > 0 ? cue.enText.slice(charOffset) : cue.enText;
      this.emit({
        activeCueIndex: i,
        activeTokenIndex: fromToken,
        positionMs: cue.startMs,
        ttsPreparing: false,
      });
      const result =
        this.prefs.ai.ttsStyle === 'word_by_word'
          ? { ok: await this.playCueWordByWord(token, i, spans, fromToken, false) }
          : await this.speakSystem(
              shapeTextForTtsStyle(text, this.prefs.ai.ttsStyle),
              spans,
              charOffset,
              token
            );
      if (!result.ok || token !== this.sessionToken) return;

      if (this.loopMode === 'single') {
        continue;
      }
      if (i + 1 >= ep.cues.length) {
        if (this.loopMode === 'all') {
          i = 0;
          continue;
        }
        break;
      }
      i += 1;
    }
    if (token === this.sessionToken) {
      this.emit({ status: 'finished', activeTokenIndex: -1 });
    }
  }

  // ---------- 远程 TTS 驱动（句级流水线） ----------

  private cachedEpisodeId: string | null = null;

  public async hasLocalTrack(ep: MediaEpisode): Promise<boolean> {
    if (ep.localUriOrUrl || !ep.cues.length) return false;
    for (const cue of ep.cues) {
      const hit = await getPersistedAudioUri(
        this.ttsCacheKey(cue.enText),
        this.ttsTextFallbackKey(cue.enText)
      );
      if (this.episode?.id !== ep.id || !hit) return false;
    }
    if (this.episode?.id !== ep.id) return false;
    this.cachedEpisodeId = ep.id;
    this.ttsDriver = 'remote';
    return true;
  }

  private ttsCacheKey(text: string): string {
    const style = this.prefs.ai.ttsStyle ?? 'natural';
    return shortHash(this.prefs.ai.ttsModel + '|' + this.prefs.ai.ttsVoice + '|' + style + '|' + text);
  }

  /** 稳定跨版本文本缓存键：即使版本升级更改了默认 TTS 模型或音色，仍可命中本地已保存音频 */
  private ttsTextFallbackKey(text: string): string {
    return shortHash(text.trim().replace(/\s+/g, ' ').toLowerCase());
  }

  private ensureSentenceAudioUri(text: string): Promise<string> {
    const key = this.ttsCacheKey(text);
    const fallbackKey = this.ttsTextFallbackKey(text);
    const inflight = this.ttsInflight.get(key);
    if (inflight !== undefined) return inflight;

    const task = (async () => {
      // 1. 优先命中本地永久音轨（含跨版本稳定文本索引兜底），零重复生成！
      const persistedUri = await getPersistedAudioUri(key, fallbackKey);
      if (persistedUri !== null) return persistedUri;

      // 2. 首次生成：请求云端自然 TTS -> 永久保存到本地 -> 波形 VAD 校准（最多等 450ms，不阻塞起播）
      const buf = await synthesizeSentenceAudioBuffer(text, this.prefs.ai);
      const uri = await persistAudioBuffer(key, buf, fallbackKey);
      const spans = tokenizeWithSpans(text);
      const calibTask = calibrateWordTimingsForBuffer(buf, spans, this.prefs.ai)
        .then((calibrated) => {
          if (calibrated && calibrated.wordTokens.length === spans.length) {
            this.calibratedTimelines.set(
              key,
              calibrated.wordTokens.map((t) => ({
                startMs: t.startMs ?? 0,
                endMs: t.endMs ?? 0,
              }))
            );
          }
        })
        .catch(() => undefined);
      await Promise.race([calibTask, sleep(450)]);
      return uri;
    })().finally(() => {
      this.ttsInflight.delete(key);
    });

    this.ttsInflight.set(key, task);
    return task;
  }

  /**
   * 为整篇文章一次性生成并永久保存本地音轨，同时完成每句词级时间戳校准。
   * 支持：
   *   - source = 'cloud'（默认）：云端自然 TTS，首句若遇鉴权/404/模型不存在等硬错误立即中止（不再白等 14 句重复报错）
   *   - source = 'local_offline'：Android 本机离线 TextToSpeech 合成真实 WAV + PCM 波形 VAD 词级对齐，零费用零 404
   */
  public async prepareAndAlignAllCues(
    onProgress?: (info: { done: number; total: number; failed: number; message: string }) => void,
    options?: { source?: 'cloud' | 'local_offline'; accent?: 'us' | 'uk' }
  ): Promise<{ cues: SubtitleCue[]; done: number; failed: number; lastError: string | null } | null> {
    const ep = this.episode;
    if (ep === null || ep.cues.length === 0) return null;
    const useOfflineNative = options?.source === 'local_offline';
    if (useOfflineNative) {
      if (!hasNativeOfflineTtsSynthesizer()) {
        throw new Error('当前运行环境暂不支持本机离线音轨合成，请使用 Android 正式版客户端。');
      }
    } else {
      const capability = getRemoteTtsCapability(this.prefs.ai);
      if (!capability.supported) {
        throw new Error(
          capability.reason ?? '当前 AI 服务商暂不支持云端 TTS 音轨合成，请先在设置中检查接口配置。'
        );
      }
    }
    const total = ep.cues.length;
    const nextCues: SubtitleCue[] = [];
    let done = 0;
    let failed = 0;
    let lastError: string | null = null;
    const offlineLang = options?.accent === 'uk' ? 'en-GB' : 'en-US';

    for (let i = 0; i < total; i += 1) {
      if (this.episode?.id !== ep.id) throw new Error('已暂停，重新打开原文可续传音轨');
      const cue = ep.cues[i];
      onProgress?.({
        done,
        total,
        failed,
        message: `${useOfflineNative ? '正在本机离线合成音轨' : '正在生成本地音轨'} ${i + 1} / ${total} 句…`,
      });
      const key = this.ttsCacheKey(cue.enText);
      const fallbackKey = this.ttsTextFallbackKey(cue.enText);
      const spans = tokenizeWithSpans(cue.enText);

      let persisted = await getPersistedAudioUri(key, fallbackKey);
      let calibratedTokens = cue.wordTokens;
      let alreadyAligned =
        persisted !== null &&
        Array.isArray(cue.wordTokens) &&
        cue.wordTokens.length === spans.length &&
        cue.wordTokens.some((t) => typeof t.endMs === 'number' && t.endMs > (t.startMs ?? 0));

      // 对本地已存在的 WAV 音轨，二次校验已存词级时间戳是否与真实 WAV 时长吻合（自动修复旧版 4× 错位缓存）
      let existingWavBuf: ArrayBuffer | null = null;
      if (alreadyAligned && persisted !== null && Platform.OS !== 'web' && persisted.toLowerCase().endsWith('.wav')) {
        try {
          const f = new File(persisted);
          if (f.exists) {
            const u8 = await f.bytes();
            existingWavBuf = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
            const wavBounds = decodeWavPcmSpeechBounds(existingWavBuf);
            if (wavBounds && !isTimelineSaneForDuration(cue.wordTokens, spans.length, wavBounds.durationMs)) {
              alreadyAligned = false;
            }
          }
        } catch {
          // ignore
        }
      }

      if (!alreadyAligned) {
        try {
          let buf: ArrayBuffer | null = existingWavBuf;
          if (persisted === null) {
            if (useOfflineNative) {
              const wavUri = await synthesizeNativeOfflineWav(cue.enText, offlineLang, 1.0);
              const wavFile = new File(wavUri);
              const u8 = await wavFile.bytes();
              buf = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
            } else {
              buf = await synthesizeSentenceAudioBuffer(cue.enText, this.prefs.ai);
            }
            persisted = await persistAudioBuffer(key, buf, fallbackKey);
          } else if (buf === null && Platform.OS === 'web') {
            try {
              const resp = await fetch(persisted);
              buf = await resp.arrayBuffer();
            } catch {
              buf = null;
            }
          } else if (buf === null) {
            try {
              const f = new File(persisted);
              if (f.exists) {
                const u8 = await f.bytes();
                buf = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
              }
            } catch {
              buf = null;
            }
          }
          const calibrated = await calibrateWordTimingsForBuffer(buf, spans, this.prefs.ai);
          if (calibrated && calibrated.wordTokens.length === spans.length) {
            calibratedTokens = calibrated.wordTokens;
            this.calibratedTimelines.set(
              key,
              calibrated.wordTokens.map((t) => ({
                startMs: t.startMs ?? 0,
                endMs: t.endMs ?? 0,
              }))
            );
          }
          done += 1;
        } catch (err: unknown) {
          failed += 1;
          lastError = err instanceof Error ? err.message : String(err);
          console.warn(`[ext-miraa-studio] 第 ${i + 1} 句本地音轨生成失败：`, lastError);
          // 首句即遇到硬性配置/鉴权/404/模型不存在错误时快速失败，避免白跑剩余 N 句重复请求
          if (
            !useOfflineNative &&
            done === 0 &&
            /HTTP 401|HTTP 403|HTTP 404|Model not exist|InvalidApiKey|Arrearage|Quota|不支持|Coding Plan/i.test(
              lastError
            )
          ) {
            throw new Error(lastError);
          }
        }
      } else {
        if (Array.isArray(cue.wordTokens)) {
          this.calibratedTimelines.set(
            key,
            cue.wordTokens.map((t) => ({
              startMs: t.startMs ?? 0,
              endMs: t.endMs ?? 0,
            }))
          );
        }
        done += 1;
      }

      nextCues.push({
        ...cue,
        wordTokens: calibratedTokens,
      });
    }

    onProgress?.({
      done,
      total,
      failed,
      message:
        failed === 0
          ? '本地音轨已全部生成并校准完成。'
          : `已完成 ${done} / ${total} 句，${failed} 句失败：${lastError ?? '请检查网络或 TTS 模型'}`,
    });

    if (done === 0 && failed > 0) {
      throw new Error(lastError ?? '本地音轨生成失败，请检查 AI 接口与 TTS 模型配置');
    }

    if (!failed && this.episode?.id === ep.id) this.cachedEpisodeId = ep.id;
    return { cues: nextCues, done, failed, lastError };
  }

  /** 基于音节数 + 标点停顿构建高精度词级时间轴，并扣除 MP3 首尾静音 */
  private buildWeightedWordTimeline(
    spans: readonly TokenSpan[],
    durationMs: number
  ): Array<{ startMs: number; endMs: number }> {
    if (spans.length === 0 || durationMs <= 0) return [];
    const leadMs = Math.min(130, durationMs * 0.045);
    const tailMs = Math.min(240, durationMs * 0.085);
    const activeMs = Math.max(120, durationMs - leadMs - tailMs);
    const isClear = this.prefs.ai.ttsStyle === 'clear_no_liaison';

    const weights = spans.map((sp) => {
      const clean = sp.token.text.replace(/[^A-Za-z0-9]/g, '');
      const vowelGroups = (clean.toLowerCase().match(/[aeiouy]+/g) ?? []).length;
      const syllableWeight = Math.max(1, vowelGroups) * 1.65 + clean.length * 0.35;
      const punctPause = /[,;:]/.test(sp.token.text)
        ? 2.2
        : /[.!?]/.test(sp.token.text)
          ? 2.8
          : isClear
            ? 1.15
            : 0;
      return Math.max(2.0, syllableWeight) + punctPause;
    });
    const totalW = Math.max(1, weights.reduce((a, b) => a + b, 0));

    const timeline: Array<{ startMs: number; endMs: number }> = [];
    let cursor = leadMs;
    for (let i = 0; i < spans.length; i += 1) {
      const spanMs = (weights[i] / totalW) * activeMs;
      timeline.push({ startMs: cursor, endMs: cursor + spanMs });
      cursor += spanMs;
    }
    if (timeline.length > 0) {
      timeline[timeline.length - 1].endMs = durationMs;
    }
    return timeline;
  }

  /** 逐词精听（不连读、100% 绝对精准同步高亮）：每个单词独立播完再亮下一个词 */
  private async playCueWordByWord(
    token: number,
    cueIndex: number,
    spans: readonly TokenSpan[],
    startTokenIdx = 0,
    useRemote = false
  ): Promise<boolean> {
    const rate = Math.max(0.5, this.prefs.rate * 0.94);
    for (let idx = startTokenIdx; idx < spans.length; idx += 1) {
      if (token !== this.sessionToken) return false;
      const wordRaw = spans[idx].token.text.replace(/^[^\w']+|[^\w']+$/g, '').trim();
      if (!wordRaw) continue;
      this.emit({ activeCueIndex: cueIndex, activeTokenIndex: idx, ttsPreparing: false });
      if (useRemote) {
        try {
          const audioUri = await this.ensureSentenceAudioUri(wordRaw);
          if (token !== this.sessionToken) return false;
          const ok = await this.playRemoteSingleAudio(token, audioUri, rate);
          if (!ok || token !== this.sessionToken) return false;
        } catch {
          await this.speakSingleWordSystem(wordRaw, rate, token);
        }
      } else {
        await this.speakSingleWordSystem(wordRaw, rate, token);
      }
      if (token !== this.sessionToken) return false;
      await sleep(75);
    }
    return token === this.sessionToken;
  }

  private speakSingleWordSystem(word: string, rate: number, token: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        resolve();
      };
      const guard = setTimeout(finish, 3500);
      try {
        Speech.speak(word, {
          language: this.prefs.accent === 'uk' ? 'en-GB' : 'en-US',
          rate,
          pitch: 1,
          onDone: finish,
          onStopped: finish,
          onError: finish,
        });
      } catch {
        finish();
      }
      if (token !== this.sessionToken) finish();
    });
  }

  private playRemoteSingleAudio(token: number, audioUri: string, rate: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let subscription: { remove: () => void } | null = null;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        if (subscription !== null) subscription.remove();
        resolve(ok);
      };
      const guard = setTimeout(() => finish(true), 12000);
      try {
        if (this.ttsPlayer === null) {
          this.ttsPlayer = createAudioPlayer({ uri: audioUri });
        } else {
          this.ttsPlayer.pause();
          this.ttsPlayer.replace({ uri: audioUri });
        }
        const player = this.ttsPlayer;
        player.setPlaybackRate(rate, 'high');
        subscription = player.addListener('playbackStatusUpdate', (status) => {
          if (token !== this.sessionToken) {
            finish(false);
            return;
          }
          if (status.didJustFinish) finish(true);
        });
        player.play();
      } catch {
        finish(false);
      }
    });
  }

  /** 播放一句远程 TTS 音频并做 35ms 高频时钟插值词级高亮；播完 resolve(true)，中断 false */
  private playRemoteSentence(
    token: number,
    cueIndex: number,
    text: string,
    audioUri: string,
    startRatio = 0
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const spans = tokenizeWithSpans(text);
      let settled = false;
      let subscription: { remove: () => void } | null = null;
      let syncTicker: ReturnType<typeof setInterval> | null = null;
      let seekDone = startRatio <= 0;

      const effectiveRate =
        this.prefs.ai.ttsStyle === 'clear_no_liaison'
          ? Math.max(0.6, this.prefs.rate * 0.92)
          : this.prefs.rate;

      const key = this.ttsCacheKey(text);
      const cueObj = this.episode?.cues[cueIndex];
      const persistedAligned =
        Array.isArray(cueObj?.wordTokens) &&
        cueObj.wordTokens.length === spans.length &&
        cueObj.wordTokens.some((t) => typeof t.endMs === 'number' && t.endMs > (t.startMs ?? 0))
          ? cueObj.wordTokens.map((t) => ({ startMs: t.startMs ?? 0, endMs: t.endMs ?? 0 }))
          : null;
      let preCalibrated = this.calibratedTimelines.get(key) ?? persistedAligned;
      let wavSelfHealed = false;

      let durationMs = 0;
      let timeline: Array<{ startMs: number; endMs: number }> = [];
      let anchorAudioMs = 0;
      let anchorWallMs = Date.now();
      let lastEmittedToken = -1;

      /**
       * 根据播放器上报的真实 durationMs 校准时间轴：
       *   - 若缓存/持久化时间轴与真实音频时长匹配，直接采用精确波形发声岛；
       *   - 若发现旧版错位时间轴（如流式 WAV 被按 96kbps MP3 错估为 4 倍时长），立刻按真实 durationMs
       *     重算高精度音节时间轴，并在后台异步从本地 WAV 波形校准发声岛，首播零延迟自愈！
       */
      const syncTimelineWithRealDuration = (realDurMs: number) => {
        if (realDurMs <= 120) return;
        durationMs = realDurMs;
        if (preCalibrated && isTimelineSaneForDuration(preCalibrated, spans.length, realDurMs)) {
          timeline = preCalibrated;
          return;
        }
        timeline = this.buildWeightedWordTimeline(spans, realDurMs);
        this.calibratedTimelines.set(key, timeline);
        if (!wavSelfHealed && Platform.OS !== 'web' && audioUri.toLowerCase().endsWith('.wav')) {
          wavSelfHealed = true;
          void (async () => {
            try {
              const f = new File(audioUri);
              if (!f.exists) return;
              const u8 = await f.bytes();
              const buf = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
              const cal = await calibrateWordTimingsForBuffer(buf, spans, this.prefs.ai);
              if (
                cal &&
                isTimelineSaneForDuration(cal.wordTokens, spans.length, realDurMs)
              ) {
                const fixed = cal.wordTokens.map((t) => ({
                  startMs: t.startMs ?? 0,
                  endMs: t.endMs ?? 0,
                }));
                preCalibrated = fixed;
                this.calibratedTimelines.set(key, fixed);
                if (!settled && token === this.sessionToken) {
                  timeline = fixed;
                }
              }
            } catch {
              // ignore self-heal read failure
            }
          })();
        }
      };

      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        if (syncTicker !== null) {
          clearInterval(syncTicker);
          syncTicker = null;
        }
        if (subscription !== null) subscription.remove();
        resolve(ok);
      };

      const guard = setTimeout(() => finish(true), 90000);

      const updateHighlightAt = (posMs: number) => {
        if (timeline.length === 0 || token !== this.sessionToken) return;
        // 轻微 +35ms 渲染补偿，避免视觉滞后于声音
        const probeMs = posMs + 35;
        let idx = timeline.length - 1;
        for (let i = 0; i < timeline.length; i += 1) {
          if (probeMs < timeline[i].endMs) {
            idx = i;
            break;
          }
        }
        // 仅平滑抑制极端跳变，避免短词连续快速读过时被卡慢
        if (lastEmittedToken >= 0 && idx > lastEmittedToken + 2) {
          idx = lastEmittedToken + 2;
        }
        if (idx !== lastEmittedToken || this.snapshot.activeCueIndex !== cueIndex) {
          lastEmittedToken = idx;
          this.emit({ activeCueIndex: cueIndex, activeTokenIndex: idx });
        }
      };

      // Web 端使用原生 HTML5 Audio 播放 Blob MP3，彻底解决异步云端拉取后 expo-audio 静默不发声/不触发 didJustFinish 问题
      if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.Audio !== 'undefined') {
        const audio = this.webAudioEl ?? new window.Audio();
        this.webAudioEl = audio;
        let started = false;
        const startWatchdog = setTimeout(() => {
          if (!started && !settled) {
            cleanupWeb();
            finish(false);
          }
        }, 5000);

        const cleanupWeb = () => {
          clearTimeout(startWatchdog);
          audio.onloadedmetadata = null;
          audio.onended = null;
          audio.onerror = null;
          audio.ontimeupdate = null;
          if (syncTicker !== null) {
            clearInterval(syncTicker);
            syncTicker = null;
          }
        };

        const originalFinishWeb = finish;
        const finishWeb = (ok: boolean) => {
          cleanupWeb();
          originalFinishWeb(ok);
        };

        audio.pause();
        audio.muted = false;
        audio.src = audioUri;
        audio.playbackRate = effectiveRate;

        audio.onloadedmetadata = () => {
          if (settled || token !== this.sessionToken) return;
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            syncTimelineWithRealDuration(audio.duration * 1000);
            if (!seekDone) {
              seekDone = true;
              const targetSec = Math.min(Math.max(0, audio.duration - 0.08), startRatio * audio.duration);
              try {
                audio.currentTime = targetSec;
              } catch {
                // ignore
              }
            }
          }
        };

        audio.ontimeupdate = () => {
          if (settled || token !== this.sessionToken) return;
          if (audio.currentTime > 0) started = true;
          anchorAudioMs = audio.currentTime * 1000;
          anchorWallMs = Date.now();
          if (durationMs <= 0 && Number.isFinite(audio.duration) && audio.duration > 0) {
            syncTimelineWithRealDuration(audio.duration * 1000);
          }
          if (durationMs > 0) {
            updateHighlightAt(anchorAudioMs);
          }
        };

        audio.onended = () => finishWeb(true);
        audio.onerror = () => finishWeb(false);

        syncTicker = setInterval(() => {
          if (settled || token !== this.sessionToken) {
            cleanupWeb();
            return;
          }
          if (audio.currentTime > 0) started = true;
          if (durationMs > 0 && !audio.paused) {
            const liveMs = audio.currentTime * 1000;
            if (Math.abs(liveMs - anchorAudioMs) > 25) {
              anchorAudioMs = liveMs;
              anchorWallMs = Date.now();
            }
            const interpolatedMs =
              anchorAudioMs + Math.min(200, (Date.now() - anchorWallMs) * effectiveRate);
            updateHighlightAt(Math.min(durationMs, interpolatedMs));
          }
        }, 35);

        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === 'function') {
          playPromise
            .then(() => {
              started = true;
            })
            .catch(() => {
              finishWeb(false);
            });
        } else {
          started = true;
        }
        return;
      }

      try {
        const reusedPlayer = this.ttsPlayer !== null;
        if (this.ttsPlayer === null) {
          this.ttsPlayer = createAudioPlayer({ uri: audioUri }, { updateInterval: 50 });
        } else {
          this.ttsPlayer.pause();
          this.ttsPlayer.replace({ uri: audioUri });
        }
        const player = this.ttsPlayer;
        player.setPlaybackRate(effectiveRate, 'high');
        const replaceIssuedAt = Date.now();
        // 复用播放器 replace 新音轨时，等待新音轨开始播放（currentTime 归零或加载完成），绝不误读上一句残余 duration/didJustFinish
        let trackLoaded = !reusedPlayer;
        let sawPlaybackStart = false;

        // 35ms 高频插值定时器：紧贴 50ms 原生状态回调，实现毫秒级词级卡拉 OK 同步
        syncTicker = setInterval(() => {
          if (settled || token !== this.sessionToken) {
            if (syncTicker !== null) {
              clearInterval(syncTicker);
              syncTicker = null;
            }
            return;
          }
          if (!trackLoaded && Date.now() - replaceIssuedAt > 260) {
            trackLoaded = true;
          }
          if (!trackLoaded) return;
          const rawDur = typeof player.duration === 'number' && player.duration > 0 ? player.duration * 1000 : 0;
          if (rawDur > 0 && Math.abs(rawDur - durationMs) > 20) {
            syncTimelineWithRealDuration(rawDur);
            if (!seekDone) {
              seekDone = true;
              const target = Math.min(Math.max(0, durationMs - 80), startRatio * durationMs);
              anchorAudioMs = target;
              anchorWallMs = Date.now();
              void player.seekTo(target / 1000).catch(() => undefined);
              return;
            }
          }
          const liveMs =
            typeof player.currentTime === 'number' && Number.isFinite(player.currentTime)
              ? player.currentTime * 1000
              : 0;
          if (Math.abs(liveMs - anchorAudioMs) > 15) {
            anchorAudioMs = liveMs;
            anchorWallMs = Date.now();
            sawPlaybackStart = true;
          }
          const interpolatedMs = sawPlaybackStart
            ? anchorAudioMs + Math.min(500, (Date.now() - anchorWallMs) * effectiveRate)
            : anchorAudioMs;
          if (durationMs > 0 && timeline.length > 0) {
            updateHighlightAt(Math.min(durationMs, interpolatedMs));
          }
        }, 35);

        subscription = player.addListener('playbackStatusUpdate', (status) => {
          if (token !== this.sessionToken) {
            finish(false);
            return;
          }
          if (status.isLoaded) {
            trackLoaded = true;
          }
          if (status.didJustFinish) {
            if (reusedPlayer && Date.now() - replaceIssuedAt < 150) {
              return;
            }
            if (timeline.length > 0) {
              this.emit({ activeCueIndex: cueIndex, activeTokenIndex: timeline.length - 1 });
            }
            finish(true);
            return;
          }
          const nextDur = status.duration > 0 ? status.duration * 1000 : 0;
          if (nextDur > 0 && Math.abs(nextDur - durationMs) > 20) {
            syncTimelineWithRealDuration(nextDur);
          }
          if (!seekDone && durationMs > 0) {
            seekDone = true;
            const target = Math.min(Math.max(0, durationMs - 80), startRatio * durationMs);
            anchorAudioMs = target;
            anchorWallMs = Date.now();
            void player.seekTo(target / 1000).catch(() => undefined);
            return;
          }
          if (status.playing || status.currentTime > 0) {
            trackLoaded = true;
            sawPlaybackStart = true;
          }
          anchorAudioMs = status.currentTime * 1000;
          anchorWallMs = Date.now();
          if (durationMs > 0 && timeline.length > 0) {
            updateHighlightAt(anchorAudioMs);
          }
        });
        player.play();
      } catch (error: unknown) {
        console.warn('[ext-miraa-studio] 远程 TTS 播放失败：', error);
        finish(false);
      }
    });
  }

  private async playRemoteCue(token: number, cueIndex: number, startRatio = 0): Promise<boolean> {
    const ep = this.episode;
    if (ep === null) return false;
    const cue = ep.cues[cueIndex];
    if (cue === undefined) return false;
    if (this.prefs.ai.ttsStyle === 'word_by_word' && this.cachedEpisodeId !== ep.id) {
      const spans = tokenizeWithSpans(cue.enText);
      const startIdx = Math.max(0, Math.min(spans.length - 1, Math.floor(startRatio * spans.length)));
      return this.playCueWordByWord(token, cueIndex, spans, startIdx, true);
    }
    try {
      this.emit({ ttsPreparing: true, activeCueIndex: cueIndex, activeTokenIndex: -1 });
      const audioUri = await this.ensureSentenceAudioUri(cue.enText);
      if (token !== this.sessionToken) return false;
      this.emit({ ttsPreparing: false });
      return await this.playRemoteSentence(token, cueIndex, cue.enText, audioUri, startRatio);
    } catch (error: unknown) {
      console.warn('[ext-miraa-studio] 远程 TTS 不可用，自动无感降级本地免费 TTS：', error);
      if (token === this.sessionToken) {
        this.ttsDriver = 'system';
        this.emit({ ttsPreparing: false, error: null });
      }
      return false;
    }
  }

  private async runRemoteTts(token: number, startCue: number, startRatio = 0): Promise<void> {
    const ep = this.episode;
    if (ep === null || ep.cues.length === 0) return;
    let i = Math.max(0, Math.min(startCue, ep.cues.length - 1));
    let nextRatio = startRatio;
    while (token === this.sessionToken && i < ep.cues.length) {
      const cue = ep.cues[i];
      // 流水线：播当前句的同时并发预取后 2 句，句间零等待
      if (this.ttsDriver === 'remote' && this.loopMode !== 'single') {
        for (const offset of [1, 2]) {
          const upcoming = ep.cues[i + offset];
          if (upcoming !== undefined) {
            void this.ensureSentenceAudioUri(upcoming.enText).catch(() => undefined);
          }
        }
      }
      const ok = await this.playRemoteCue(token, i, nextRatio);
      nextRatio = 0;
      if (token !== this.sessionToken) return;
      if (!ok) {
        // 若云端 TTS 不支持或网络失败，无缝切换到系统离线 TTS 继续播放，绝不报错中断
        if (this.ttsDriver === 'system') {
          await this.runSystemTts(token, i, 0);
        }
        return;
      }
      if (this.loopMode === 'single') {
        continue;
      }
      if (i + 1 >= ep.cues.length) {
        if (this.loopMode === 'all') {
          i = 0;
          continue;
        }
        break;
      }
      i += 1;
    }
    if (token === this.sessionToken) {
      this.emit({ status: 'finished', activeTokenIndex: -1 });
    }
  }

  // ---------- 生命周期 ----------

  private cancelSession(): void {
    this.sessionToken += 1;
    this.stopTicker();
    this.clearEstimateTimer();
    try {
      void Speech.stop();
    } catch {
      // 未启动过
    }
    if (this.ttsPlayer !== null) {
      try {
        this.ttsPlayer.pause();
      } catch {
        // 已回收
      }
    }
    if (this.webAudioEl !== null) {
      try {
        this.webAudioEl.pause();
        this.webAudioEl.onended = null;
        this.webAudioEl.onerror = null;
        this.webAudioEl.ontimeupdate = null;
      } catch {
        // ignore
      }
    }
    this.emit({ ttsPreparing: false });
  }

  /** 停止一切发声（含核心 AudioService 的残留发音） */
  public stopAllSound(): void {
    this.cancelSession();
    if (this.mediaClock !== null) this.mediaClock.pause();
    audioService.stopAll();
    if (this.snapshot.status === 'playing') this.emit({ status: 'paused' });
  }

  public dispose(): void {
    this.cancelSession();
    if (this.ttsPlayer !== null) {
      try {
        this.ttsPlayer.remove();
      } catch {
        // 已回收
      }
      this.ttsPlayer = null;
    }
    this.mediaClock = null;
    this.unsubAudioFocus?.();
    this.unsubAudioFocus = null;
    this.listeners.clear();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
