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

import { createAudioPlayer, type AudioPlayer } from 'expo-audio';
import * as Speech from 'expo-speech';

import { audioService } from '@core/audio/AudioService';
import type { MediaEpisode, SubtitleCue } from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import { shortHash } from '@core/database/repositories';

import { isRemoteTtsReady, sanitizeAiConfig, synthesizeSentenceAudio } from './aiApi';
import { ttsCacheFileFor } from './importer';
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
const TICK_MS = 100;
const SPEECH_GUARD_MS = 5000;
const ALLOWED_RATES = [0.75, 1, 1.25, 1.5] as const;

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
  private ttsInflight = new Map<string, Promise<void>>();

  private estimateTimer: ReturnType<typeof setInterval> | null = null;
  private boundaryReceived = false;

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

  public loadEpisode(ep: MediaEpisode, prefs: StudioPrefs): void {
    this.cancelSession();
    this.episode = ep;
    this.prefs = prefs;
    this.ttsDriver = isRemoteTtsReady(prefs.ai) ? 'remote' : 'system';
    this.emit({
      status: 'idle',
      sourceKind: ep.localUriOrUrl.length > 0 ? 'media' : 'tts',
      activeCueIndex: 0,
      activeTokenIndex: -1,
      positionMs: 0,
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
    this.ttsDriver = isRemoteTtsReady(prefs.ai) ? 'remote' : 'system';
    if (rateChanged) this.setRate(prefs.rate);
  }

  public setRate(rate: number): void {
    const normalized = (ALLOWED_RATES as readonly number[]).includes(rate) ? rate : 1;
    this.prefs = { ...this.prefs, rate: normalized };
    if (this.mediaClock !== null) this.mediaClock.setRate(normalized);
    if (this.ttsPlayer !== null) {
      try {
        this.ttsPlayer.playbackRate = normalized;
      } catch {
        // 播放器未就绪
      }
    }
    this.emit({ rate: normalized });
  }

  // ---------- 播放控制 ----------

  public play(): void {
    const ep = this.episode;
    if (ep === null) return;
    if (this.snapshot.sourceKind === 'media') {
      if (this.mediaClock === null) {
        this.emit({ status: 'error', error: '原声播放器未就绪，请重新打开本篇' });
        return;
      }
      this.cancelSession();
      this.mediaClock.play();
      this.emit({ status: 'playing', error: null });
      this.startTicker();
      return;
    }
    if (ep.cues.length === 0) {
      this.emit({ status: 'error', error: '本篇还没有正文，请先粘贴英文正文' });
      return;
    }
    this.cancelSession();
    const token = ++this.sessionToken;
    this.emit({ status: 'playing', error: null });
    if (this.ttsDriver === 'remote') {
      void this.runRemoteTts(token, this.snapshot.activeCueIndex);
    } else {
      void this.runSystemTts(token, this.snapshot.activeCueIndex, 0);
    }
  }

  public pause(): void {
    if (this.snapshot.status !== 'playing') return;
    this.cancelSession();
    if (this.mediaClock !== null && this.snapshot.sourceKind === 'media') {
      this.mediaClock.pause();
    }
    this.emit({ status: 'paused' });
  }

  public stop(): void {
    this.cancelSession();
    if (this.mediaClock !== null) {
      this.mediaClock.pause();
      this.mediaClock.seek(0);
    }
    this.emit({ status: 'idle', activeCueIndex: 0, activeTokenIndex: -1, positionMs: 0 });
  }

  public seekToCue(index: number): void {
    const ep = this.episode;
    if (ep === null || ep.cues.length === 0) return;
    const clamped = Math.max(0, Math.min(index, ep.cues.length - 1));
    const cue = ep.cues[clamped];
    const wasPlaying = this.snapshot.status === 'playing';

    if (this.snapshot.sourceKind === 'media' && this.mediaClock !== null) {
      this.mediaClock.seek(cue.startMs);
      this.emit({ activeCueIndex: clamped, activeTokenIndex: -1, positionMs: cue.startMs });
      return;
    }
    this.cancelSession();
    this.emit({ activeCueIndex: clamped, activeTokenIndex: -1, positionMs: cue.startMs });
    if (wasPlaying) this.play();
  }

  /**
   * 词级跳播：短按选中 -> 再短按直接跳到该单词音频位置继续播放。
   * 定位口径：优先 token.startMs；无词级精确时间戳时按 cue.startMs + 词在句中字符比例偏移。
   */
  public seekToWord(cueIndex: number, tokenIndex: number): void {
    const ep = this.episode;
    if (ep === null) return;
    const cue = ep.cues[cueIndex];
    if (cue === undefined) return;

    if (this.snapshot.sourceKind === 'media' && this.mediaClock !== null) {
      const targetMs = resolveWordStartMs(cue, tokenIndex);
      this.mediaClock.seek(targetMs);
      this.emit({ activeCueIndex: cueIndex, activeTokenIndex: tokenIndex, positionMs: targetMs });
      if (this.snapshot.status !== 'playing') {
        this.mediaClock.play();
        this.emit({ status: 'playing' });
        this.startTicker();
      }
      return;
    }

    // TTS：从句内该词起朗读（system 驱动从句内该词开始；remote 驱动整句合成后按字符比例 seek 进去）
    this.cancelSession();
    const session = ++this.sessionToken;
    this.emit({ activeCueIndex: cueIndex, activeTokenIndex: tokenIndex, status: 'playing', error: null });
    if (this.ttsDriver === 'remote') {
      void this.runRemoteTts(session, cueIndex, tokenCharRatio(cue, tokenIndex));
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

    if (durationMs > 0 && positionMs >= durationMs - 120) {
      this.mediaClock.pause();
      this.stopTicker();
      this.emit({ status: 'finished', positionMs: durationMs, durationMs, activeTokenIndex: -1 });
      return;
    }

    const cueIndex = ep.cues.length > 0 ? this.findCueIndex(ep.cues, positionMs) : 0;
    const cue = ep.cues[cueIndex];
    const tokenIndex = cue !== undefined ? this.findTokenIndex(cue, positionMs) : -1;
    const now = Date.now();
    const cueChanged =
      cueIndex !== this.snapshot.activeCueIndex || tokenIndex !== this.snapshot.activeTokenIndex;
    if (cueChanged || now - this.lastPositionEmit >= 500) {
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

      // 估时兜底：700ms 内没收到任何 boundary 事件就按词长估算推进高亮
      const estimateKick = setTimeout(() => {
        if (this.boundaryReceived || settled || token !== this.sessionToken) return;
        const msPerChar = 1000 / (14.5 * rate);
        this.estimateTimer = setInterval(() => {
          if (settled || token !== this.sessionToken) {
            this.clearEstimateTimer();
            return;
          }
          const charPos = (Date.now() - startedAt) / msPerChar + charOffset;
          const index = tokenIndexAtChar(spans, Math.min(charPos, text.length + charOffset - 1));
          if (index >= 0 && index !== this.snapshot.activeTokenIndex) {
            this.emit({ activeTokenIndex: index });
          }
        }, 120);
      }, 700);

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
            // 起点高亮第一个词
            if (token === this.sessionToken) this.emit({ activeTokenIndex: 0 });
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
    if (ep === null) return;
    for (let i = startCue; i < ep.cues.length; i += 1) {
      if (token !== this.sessionToken) return;
      const cue = ep.cues[i];
      const spans = tokenizeWithSpans(cue.enText);
      const fromToken = i === startCue ? Math.max(0, Math.min(startToken, spans.length - 1)) : 0;
      const charOffset = fromToken > 0 && spans[fromToken] !== undefined ? spans[fromToken].start : 0;
      const text = charOffset > 0 ? cue.enText.slice(charOffset) : cue.enText;
      this.emit({
        activeCueIndex: i,
        activeTokenIndex: fromToken,
        positionMs: cue.startMs,
        ttsPreparing: false,
      });
      const result = await this.speakSystem(text, spans, charOffset, token);
      if (!result.ok || token !== this.sessionToken) return;
    }
    if (token === this.sessionToken) {
      this.emit({ status: 'finished', activeTokenIndex: -1 });
    }
  }

  // ---------- 远程 TTS 驱动（句级流水线） ----------

  private ttsCacheKey(text: string): string {
    return shortHash(this.prefs.ai.ttsModel + '|' + this.prefs.ai.ttsVoice + '|' + text);
  }

  private ensureSentenceFile(text: string): Promise<void> {
    const key = this.ttsCacheKey(text);
    const file = ttsCacheFileFor(key);
    if (file.exists && file.size > 0) return Promise.resolve();
    const inflight = this.ttsInflight.get(key);
    if (inflight !== undefined) return inflight;
    const task = synthesizeSentenceAudio(text, this.prefs.ai, file)
      .then(() => undefined)
      .finally(() => {
        this.ttsInflight.delete(key);
      });
    this.ttsInflight.set(key, task);
    return task;
  }

  /** 播放一句远程 TTS 音频并做词级高亮；播完 resolve(true)，中断 false */
  private playRemoteSentence(
    token: number,
    cueIndex: number,
    text: string,
    startRatio = 0
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const key = this.ttsCacheKey(text);
      const file = ttsCacheFileFor(key);
      const spans = tokenizeWithSpans(text);
      let settled = false;
      let subscription: { remove: () => void } | null = null;
      // 句内定位：首帧拿到 duration 后按字符比例 seek 一次
      let seekDone = startRatio <= 0;

      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        if (subscription !== null) subscription.remove();
        resolve(ok);
      };

      const guard = setTimeout(() => finish(true), 90000);

      try {
        if (this.ttsPlayer === null) {
          this.ttsPlayer = createAudioPlayer({ uri: file.uri });
        } else {
          this.ttsPlayer.pause();
          this.ttsPlayer.replace({ uri: file.uri });
        }
        const player = this.ttsPlayer;
        player.playbackRate = this.prefs.rate;
        subscription = player.addListener('playbackStatusUpdate', (status) => {
          if (token !== this.sessionToken) {
            finish(false);
            return;
          }
          if (status.didJustFinish) {
            finish(true);
            return;
          }
          const durationMs = status.duration > 0 ? status.duration * 1000 : 0;
          const positionMs = status.currentTime * 1000;
          if (!seekDone && durationMs > 0) {
            seekDone = true;
            const target = Math.min(Math.max(0, durationMs - 80), startRatio * durationMs);
            void player.seekTo(target / 1000).catch(() => undefined);
            return; // 等下一次 status 再做高亮
          }
          if (durationMs > 0) {
            const timed = estimateWordTimings(spans, 0, durationMs);
            let tokenIndex = -1;
            for (let i = 0; i < timed.length; i += 1) {
              const start = timed[i].startMs ?? 0;
              const end = timed[i].endMs ?? 0;
              if (positionMs >= start && positionMs < end) {
                tokenIndex = i;
                break;
              }
            }
            if (tokenIndex !== this.snapshot.activeTokenIndex || this.snapshot.activeCueIndex !== cueIndex) {
              this.emit({ activeCueIndex: cueIndex, activeTokenIndex: tokenIndex });
            }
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
    try {
      this.emit({ ttsPreparing: true, activeCueIndex: cueIndex, activeTokenIndex: -1 });
      await this.ensureSentenceFile(cue.enText);
      if (token !== this.sessionToken) return false;
      this.emit({ ttsPreparing: false });
      return await this.playRemoteSentence(token, cueIndex, cue.enText, startRatio);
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
    if (ep === null) return;
    for (let i = startCue; i < ep.cues.length; i += 1) {
      if (token !== this.sessionToken) return;
      const cue = ep.cues[i];
      // 流水线：播当前句的同时预取下一句，句间零等待
      const next = ep.cues[i + 1];
      if (next !== undefined && this.ttsDriver === 'remote') {
        void this.ensureSentenceFile(next.enText).catch(() => undefined);
      }
      const ok = await this.playRemoteCue(token, i, i === startCue ? startRatio : 0);
      if (token !== this.sessionToken) return;
      if (!ok) {
        // 若云端 TTS 不支持或网络失败，无缝切换到 Expo Go 原生系统离线 TTS 继续播放，绝不报错中断！
        if (this.ttsDriver === 'system') {
          await this.runSystemTts(token, i, 0);
        }
        return;
      }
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
    this.listeners.clear();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}