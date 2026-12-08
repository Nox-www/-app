/**
 * 插件 · ext-walkman · 文件 ③ —— src/features/ext-walkman/engine.ts
 * --------------------------------------------------------
 * 随身听播放引擎：自动循环播报「英文发音(1~3遍) → 停顿思考 1.5s → 中文 TTS 释义」。
 *
 * 为什么英文也走 expo-speech（而不是 AudioService.speakWord）：
 *   AudioService.speakWord 在「开始播放」时即 resolve，没有播放完成回调，
 *   无法可靠地做「播完 → 停顿 → 中文」的时序编排；expo-speech 提供
 *   onDone / onStopped / onError，可精确串起整条播报链。
 *   另外这里统一用 expo-speech 才能真正实现「倍速」（rate）。
 *   离开播放器时仍会调用 audioService.stopAll() 兜底，杜绝残留发声。
 */

import * as Speech from 'expo-speech';

import { audioService } from '@core/audio/AudioService';
import { PluginKVStore } from '@core/database/PluginKVStore';

import {
  DEFAULT_WALKMAN_PREFS,
  type EnglishRepeat,
  type SleepMinutes,
  type WalkmanPhase,
  type WalkmanPrefs,
  type WalkmanRate,
  type WalkmanSnapshot,
  type WalkmanTrack,
} from './types';

export const WALKMAN_PLUGIN_ID = 'ext-walkman';
const PREFS_KEY = 'prefs';
const SPEECH_GUARD_MS = 4000;
/** 中文释义语速固定略慢于英文，保证听得清 */
const ZH_RATE_FACTOR = 0.92;

// ==========================================================
// 偏好持久化（plugin_kv，插件私有数据一律走这里）
// ==========================================================

function sanitizePrefs(raw: unknown): WalkmanPrefs {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_WALKMAN_PREFS };
  const record = raw as Record<string, unknown>;

  const repeat = record.englishRepeat;
  const englishRepeat: EnglishRepeat = repeat === 1 || repeat === 2 || repeat === 3 ? repeat : 1;

  const rate = record.rate;
  const walkmanRate: WalkmanRate =
    rate === 0.75 || rate === 1 || rate === 1.25 || rate === 1.5 ? rate : 1;

  const pause = record.thinkPauseMs;
  const thinkPauseMs =
    typeof pause === 'number' && Number.isFinite(pause) && pause >= 300 && pause <= 6000
      ? Math.round(pause)
      : DEFAULT_WALKMAN_PREFS.thinkPauseMs;

  const sleep = record.sleepMinutes;
  const sleepMinutes: SleepMinutes =
    sleep === 15 || sleep === 30 || sleep === 60 ? sleep : 0;

  return {
    englishRepeat,
    rate: walkmanRate,
    thinkPauseMs,
    accent: record.accent === 'uk' ? 'uk' : 'us',
    loop: record.loop !== false,
    sleepMinutes,
  };
}

export async function loadWalkmanPrefs(): Promise<WalkmanPrefs> {
  try {
    const raw = await PluginKVStore.get<unknown>(WALKMAN_PLUGIN_ID, PREFS_KEY);
    return sanitizePrefs(raw);
  } catch (error: unknown) {
    console.warn('[ext-walkman] 读取偏好失败，使用默认值：', error);
    return { ...DEFAULT_WALKMAN_PREFS };
  }
}

export async function saveWalkmanPrefs(prefs: WalkmanPrefs): Promise<void> {
  try {
    await PluginKVStore.set(WALKMAN_PLUGIN_ID, PREFS_KEY, prefs);
  } catch (error: unknown) {
    console.warn('[ext-walkman] 保存偏好失败：', error);
  }
}

// ==========================================================
// 引擎
// ==========================================================

type Listener = (snapshot: WalkmanSnapshot) => void;

interface Waiter {
  timer: ReturnType<typeof setTimeout>;
  resolve: (ok: boolean) => void;
}

export class WalkmanEngine {
  private tracks: WalkmanTrack[] = [];
  private prefs: WalkmanPrefs;
  private snapshot: WalkmanSnapshot;
  private listeners = new Set<Listener>();
  private sessionToken = 0;
  private waiters = new Set<Waiter>();
  private sleepDeadline: number | null = null;
  private sleepTicker: ReturnType<typeof setInterval> | null = null;

  constructor(prefs: WalkmanPrefs = DEFAULT_WALKMAN_PREFS) {
    this.prefs = { ...prefs };
    this.snapshot = {
      status: 'idle',
      phase: 'idle',
      index: 0,
      total: 0,
      title: '',
      current: null,
      sleepRemainingMs: null,
      error: null,
    };
  }

  // ---------- 订阅 ----------

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getSnapshot(): WalkmanSnapshot {
    return this.snapshot;
  }

  public getPrefs(): WalkmanPrefs {
    return this.prefs;
  }

  private emit(patch: Partial<WalkmanSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }

  // ---------- 装载 ----------

  public load(tracks: readonly WalkmanTrack[], title: string): void {
    this.cancelSession();
    this.tracks = tracks.slice();
    this.emit({
      status: 'idle',
      phase: 'idle',
      index: 0,
      total: this.tracks.length,
      title,
      current: this.tracks.length > 0 ? this.tracks[0] : null,
      error: null,
    });
  }

  public setError(message: string): void {
    this.cancelSession();
    this.emit({ status: 'error', phase: 'idle', error: message });
  }

  // ---------- 播放控制 ----------

  public play(): void {
    if (this.tracks.length === 0) {
      this.emit({ status: 'error', error: '当前没有可播报的单词' });
      return;
    }
    this.cancelSession();
    const token = ++this.sessionToken;
    this.emit({ status: 'playing', phase: 'en', error: null });
    void this.run(token);
  }

  public pause(): void {
    if (this.snapshot.status !== 'playing') return;
    this.cancelSession();
    this.emit({ status: 'paused', phase: 'idle' });
  }

  public stop(): void {
    this.cancelSession();
    this.emit({
      status: 'idle',
      phase: 'idle',
      index: 0,
      current: this.tracks.length > 0 ? this.tracks[0] : null,
    });
  }

  public next(): void {
    if (this.tracks.length === 0) return;
    const index = (this.snapshot.index + 1) % this.tracks.length;
    this.jumpTo(index);
  }

  public prev(): void {
    if (this.tracks.length === 0) return;
    const index = (this.snapshot.index - 1 + this.tracks.length) % this.tracks.length;
    this.jumpTo(index);
  }

  public jumpTo(index: number): void {
    const wasPlaying = this.snapshot.status === 'playing';
    this.cancelSession();
    this.emit({ index, current: this.tracks[index], phase: 'idle' });
    if (wasPlaying) this.play();
  }

  // ---------- 偏好 ----------

  public updatePrefs(patch: Partial<WalkmanPrefs>): void {
    this.prefs = { ...this.prefs, ...patch };
    if (patch.sleepMinutes !== undefined) {
      this.armSleepTimer(patch.sleepMinutes);
    }
  }

  // ---------- 定时关闭 ----------

  public armSleepTimer(minutes: SleepMinutes): void {
    this.clearSleepTimer();
    if (minutes === 0) {
      this.emit({ sleepRemainingMs: null });
      return;
    }
    this.sleepDeadline = Date.now() + minutes * 60 * 1000;
    this.emit({ sleepRemainingMs: minutes * 60 * 1000 });
    this.sleepTicker = setInterval(() => {
      if (this.sleepDeadline === null) return;
      const remaining = this.sleepDeadline - Date.now();
      if (remaining <= 0) {
        this.clearSleepTimer();
        this.cancelSession();
        this.emit({ status: 'finished', phase: 'idle', sleepRemainingMs: null });
        return;
      }
      this.emit({ sleepRemainingMs: remaining });
    }, 1000);
  }

  private clearSleepTimer(): void {
    if (this.sleepTicker !== null) {
      clearInterval(this.sleepTicker);
      this.sleepTicker = null;
    }
    this.sleepDeadline = null;
  }

  // ---------- 生命周期 ----------

  public dispose(): void {
    this.cancelSession();
    this.clearSleepTimer();
    this.listeners.clear();
  }

  private cancelSession(): void {
    this.sessionToken += 1;
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.waiters.clear();
    try {
      void Speech.stop();
    } catch {
      // 未启动过 TTS
    }
    audioService.stopAll();
  }

  // ---------- 播报链 ----------

  private wait(ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = {
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          resolve(true);
        }, ms),
        resolve,
      };
      this.waiters.add(waiter);
    });
  }

  /** 朗读一段文本并等待真正播完；被中断返回 false */
  private speak(text: string, language: string, rate: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let guard: ReturnType<typeof setTimeout> | null = null;

      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (guard !== null) clearTimeout(guard);
        resolve(ok);
      };

      // 兜底：某些机型不触发 onDone，按文本长度估一个上限，避免卡死整条链
      guard = setTimeout(() => {
        finish(true);
      }, SPEECH_GUARD_MS + text.length * 320);

      try {
        Speech.speak(text, {
          language,
          rate,
          pitch: 1,
          onDone: () => finish(true),
          onStopped: () => finish(false),
          onError: () => finish(true),
        });
      } catch (error: unknown) {
        console.warn('[ext-walkman] TTS 启动失败：', error);
        finish(true);
      }
    });
  }

  private setPhase(phase: WalkmanPhase, index: number): void {
    this.emit({ phase, index, current: this.tracks[index] ?? null });
  }

  private async run(token: number): Promise<void> {
    let index = this.snapshot.index;
    const englishLanguage = this.prefs.accent === 'uk' ? 'en-GB' : 'en-US';

    while (token === this.sessionToken) {
      if (index >= this.tracks.length) {
        if (this.prefs.loop) {
          index = 0;
        } else {
          this.emit({ status: 'finished', phase: 'idle', index: 0, current: this.tracks[0] ?? null });
          return;
        }
      }

      const track = this.tracks[index];

      // ① 英文发音（1~3 遍）
      this.setPhase('en', index);
      for (let round = 0; round < this.prefs.englishRepeat; round += 1) {
        if (token !== this.sessionToken) return;
        const ok = await this.speak(track.word.spelling, englishLanguage, this.prefs.rate);
        if (!ok || token !== this.sessionToken) return;
      }

      // ② 停顿思考（默认 1.5s）
      this.setPhase('pause', index);
      const waited = await this.wait(this.prefs.thinkPauseMs);
      if (!waited || token !== this.sessionToken) return;

      // ③ 中文 TTS 释义
      this.setPhase('zh', index);
      const zhOk = await this.speak(track.zhText, 'zh-CN', this.prefs.rate * ZH_RATE_FACTOR);
      if (!zhOk || token !== this.sessionToken) return;

      if (this.sleepDeadline !== null && Date.now() >= this.sleepDeadline) {
        this.clearSleepTimer();
        this.emit({ status: 'finished', phase: 'idle', sleepRemainingMs: null });
        return;
      }

      index += 1;
    }
  }
}
