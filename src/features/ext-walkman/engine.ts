/**
 * 插件 · ext-walkman · 文件 ③ —— src/features/ext-walkman/engine.ts
 * --------------------------------------------------------
 * 随身听核心播放引擎（前台 JS 驱动 & 可注入假语音/时钟驱动供自动化测试）：
 *   - 复用纯步骤构建器 buildWordSteps(track, prefs)，支持：
 *       只听英文 / 英文＋中文 × 拼写开/关 四种组合、1~3 遍英文、自动播放下一词、循环、定时关闭
 *   - 严格等待真实语音完成回调，动态计算超时保护并先停旧音防重叠
 *   - 每次 play / next / prev / jumpTo / stop / load 递增 sessionToken，彻底令过期回调失效
 *   - 暂停保留步骤位置（拼写中途暂停后继续，最多重读当前字母，绝不从头重播）
 *   - 队列热刷新按稳定 word.id 定位，同步更新不打断当前正在朗读的词
 *   - 绝不在 load / 挂载 / 聚焦 / 耳机重连时自行出声
 */

import * as Speech from 'expo-speech';

import { PluginKVStore } from '@core/database/PluginKVStore';

import {
  NEXT_WORD_GAP_MS,
  buildWordSteps,
  computeSpeechGuardMs,
  extractSpellWordGroups,
  sanitizeWalkmanPrefs,
} from './steps';
import {
  DEFAULT_WALKMAN_PREFS,
  type LocalWalkmanPlaybackState,
  type SleepMinutes,
  type WalkmanPhase,
  type WalkmanPrefs,
  type WalkmanSnapshot,
  type WalkmanSource,
  type WalkmanStep,
  type WalkmanTrack,
} from './types';

export const WALKMAN_PLUGIN_ID = 'ext-walkman';
const PREFS_KEY = 'prefs';
export const WALKMAN_LOCAL_STATE_KEY = 'local_playback_state_v1';

// ==========================================================
// 偏好与本机播放位置持久化
// ==========================================================

export { sanitizeWalkmanPrefs, buildWordSteps, extractSpellWordGroups, computeSpeechGuardMs };

export async function loadWalkmanPrefs(): Promise<WalkmanPrefs> {
  try {
    const raw = await PluginKVStore.get<unknown>(WALKMAN_PLUGIN_ID, PREFS_KEY);
    return sanitizeWalkmanPrefs(raw);
  } catch (error: unknown) {
    console.warn('[ext-walkman] 读取偏好失败，使用默认值：', error);
    return { ...DEFAULT_WALKMAN_PREFS };
  }
}

export async function saveWalkmanPrefs(prefs: WalkmanPrefs): Promise<void> {
  try {
    await PluginKVStore.set(WALKMAN_PLUGIN_ID, PREFS_KEY, sanitizeWalkmanPrefs(prefs));
  } catch (error: unknown) {
    console.warn('[ext-walkman] 保存偏好失败：', error);
  }
}

export async function loadLocalWalkmanPlaybackState(): Promise<LocalWalkmanPlaybackState | null> {
  try {
    const raw = await PluginKVStore.get<Partial<LocalWalkmanPlaybackState>>(
      WALKMAN_PLUGIN_ID,
      WALKMAN_LOCAL_STATE_KEY
    );
    if (!raw || typeof raw !== 'object') return null;
    const source: WalkmanSource =
      raw.source === 'list' || raw.source === 'notebook' ? raw.source : 'today';
    return {
      source,
      listId: typeof raw.listId === 'string' && raw.listId.trim() ? raw.listId.trim() : null,
      wordId: typeof raw.wordId === 'string' && raw.wordId.trim() ? raw.wordId.trim() : null,
      stepIndex:
        typeof raw.stepIndex === 'number' && Number.isFinite(raw.stepIndex) && raw.stepIndex >= 0
          ? Math.floor(raw.stepIndex)
          : 0,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function saveLocalWalkmanPlaybackState(
  state: LocalWalkmanPlaybackState
): Promise<void> {
  try {
    await PluginKVStore.set(WALKMAN_PLUGIN_ID, WALKMAN_LOCAL_STATE_KEY, state);
  } catch (error: unknown) {
    console.warn('[ext-walkman] 保存本机播放进度失败：', error);
  }
}

// ==========================================================
// 可注入语音 / 时钟驱动（便于单元测试与真机实现完全一致）
// ==========================================================

export interface WalkmanSpeakCallbacks {
  language: string;
  rate: number;
  pitch: number;
  onDone: () => void;
  onStopped: () => void;
  onError: (err?: unknown) => void;
}

export interface WalkmanDrivers {
  speak: (text: string, opts: WalkmanSpeakCallbacks) => void;
  stopSpeech: () => void;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
  /** 仅在真正开始播放随身听时调用，用于暂停精听/点读；离开随身听绝不无条件停全局音频 */
  onBeforeStartPlayback?: () => void;
}

function createDefaultDrivers(): WalkmanDrivers {
  return {
    speak: (text, opts) => {
      Speech.speak(text, {
        language: opts.language,
        rate: opts.rate,
        pitch: opts.pitch,
        onDone: opts.onDone,
        onStopped: opts.onStopped,
        onError: opts.onError,
      });
    },
    stopSpeech: () => {
      try {
        void Speech.stop();
      } catch {
        // 忽略未启动过 TTS
      }
    },
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h),
  };
}

// ==========================================================
// 引擎本体
// ==========================================================

type Listener = (snapshot: WalkmanSnapshot) => void;

interface Waiter {
  timer: ReturnType<typeof setTimeout>;
  resolve: (ok: boolean) => void;
}

type SpeakOutcome = 'done' | 'stopped' | 'error' | 'timeout';

export class WalkmanEngine {
  private tracks: WalkmanTrack[] = [];
  private prefs: WalkmanPrefs;
  private drivers: WalkmanDrivers;
  private snapshot: WalkmanSnapshot;
  private listeners = new Set<Listener>();
  private sessionToken = 0;
  private waiters = new Set<Waiter>();
  private sleepDeadline: number | null = null;
  private sleepTicker: ReturnType<typeof setInterval> | null = null;

  /** 暂停时的词内步骤断点（恢复播放时从此处续播，最多重读当前字母） */
  private resumeWordId: string | null = null;
  private resumeStepIndex = 0;
  private resumeSteps: WalkmanStep[] | null = null;

  constructor(prefs: WalkmanPrefs = DEFAULT_WALKMAN_PREFS, drivers?: Partial<WalkmanDrivers>) {
    this.prefs = sanitizeWalkmanPrefs(prefs);
    this.drivers = { ...createDefaultDrivers(), ...(drivers ?? {}) };
    this.snapshot = {
      status: 'idle',
      phase: 'idle',
      index: 0,
      total: 0,
      title: '',
      source: 'today',
      listId: null,
      wordId: null,
      current: null,
      spellLetters: [],
      spellLetterIndex: -1,
      stepIndex: 0,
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

  public getTracks(): readonly WalkmanTrack[] {
    return this.tracks;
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

  private resetStepResume(): void {
    this.resumeWordId = null;
    this.resumeStepIndex = 0;
    this.resumeSteps = null;
  }

  // ---------- 装载（绝不自行出声） ----------

  public load(
    tracks: readonly WalkmanTrack[],
    title: string,
    meta?: {
      source?: WalkmanSource;
      listId?: string | null;
      restoreWordId?: string | null;
      restoreStepIndex?: number;
      sourceMissing?: boolean;
    }
  ): void {
    this.cancelSession();
    this.resetStepResume();
    this.tracks = tracks.slice();
    const source = meta?.source ?? this.snapshot.source;
    const listId = meta?.listId !== undefined ? meta.listId : this.snapshot.listId;

    if (meta?.sourceMissing) {
      this.emit({
        status: 'error',
        phase: 'idle',
        index: 0,
        total: 0,
        title,
        source,
        listId,
        wordId: null,
        current: null,
        spellLetters: [],
        spellLetterIndex: -1,
        stepIndex: 0,
        error: '原播放列表已删除或不存在，请重新选择听读来源',
      });
      return;
    }

    let initialIndex = 0;
    if (meta?.restoreWordId && this.tracks.length > 0) {
      const found = this.tracks.findIndex((t) => t.word.id === meta.restoreWordId);
      if (found >= 0) {
        initialIndex = found;
        if (meta.restoreStepIndex && meta.restoreStepIndex > 0) {
          this.resumeWordId = meta.restoreWordId;
          this.resumeStepIndex = meta.restoreStepIndex;
          this.resumeSteps = null;
        }
      }
    }
    const cur = this.tracks[initialIndex] ?? null;

    this.emit({
      status: 'idle',
      phase: 'idle',
      index: initialIndex,
      total: this.tracks.length,
      title,
      source,
      listId,
      wordId: cur?.word.id ?? null,
      current: cur,
      spellLetters: cur ? extractSpellWordGroups(cur.word.spelling).flat() : [],
      spellLetterIndex: -1,
      stepIndex: this.resumeStepIndex,
      error: null,
    });
  }

  /**
   * 同步更新后热刷新队列：
   * 按稳定 word.id 保留正在读的词与播放状态，不重置到第 1 词重播；若来源已删则停止并提示。
   */
  public reloadPreservingCurrent(
    tracks: readonly WalkmanTrack[],
    title: string,
    sourceMissing = false
  ): void {
    if (sourceMissing) {
      this.cancelSession();
      this.resetStepResume();
      this.tracks = [];
      this.emit({
        status: 'error',
        phase: 'idle',
        index: 0,
        total: 0,
        title,
        wordId: null,
        current: null,
        spellLetters: [],
        spellLetterIndex: -1,
        stepIndex: 0,
        error: '当前播放来源已被删除，已自动停止',
      });
      return;
    }

    const currentWordId = this.snapshot.current?.word.id ?? this.snapshot.wordId;
    const nextTracks = tracks.slice();
    if (nextTracks.length === 0) {
      this.cancelSession();
      this.resetStepResume();
      this.tracks = [];
      this.emit({
        status: 'idle',
        phase: 'idle',
        index: 0,
        total: 0,
        title,
        wordId: null,
        current: null,
        spellLetters: [],
        spellLetterIndex: -1,
        stepIndex: 0,
        error: null,
      });
      return;
    }

    const foundIdx = currentWordId
      ? nextTracks.findIndex((t) => t.word.id === currentWordId)
      : -1;
    this.tracks = nextTracks;
    if (foundIdx >= 0) {
      this.emit({
        index: foundIdx,
        total: nextTracks.length,
        title,
        wordId: nextTracks[foundIdx].word.id,
        current: nextTracks[foundIdx],
      });
      return;
    }

    // 当前词已不在新队列中：安全回退到合法下标，不越界
    const safeIdx = Math.min(this.snapshot.index, nextTracks.length - 1);
    const wasPlaying = this.snapshot.status === 'playing';
    this.cancelSession();
    this.resetStepResume();
    const cur = nextTracks[safeIdx];
    this.emit({
      status: wasPlaying ? 'playing' : this.snapshot.status === 'finished' ? 'idle' : this.snapshot.status,
      phase: 'idle',
      index: safeIdx,
      total: nextTracks.length,
      title,
      wordId: cur.word.id,
      current: cur,
      spellLetters: extractSpellWordGroups(cur.word.spelling).flat(),
      spellLetterIndex: -1,
      stepIndex: 0,
    });
    if (wasPlaying) {
      const token = ++this.sessionToken;
      void this.run(token);
    }
  }

  public setError(message: string): void {
    this.cancelSession();
    this.emit({ status: 'error', phase: 'idle', error: message });
  }

  // ---------- 播放控制 ----------

  public play(): void {
    if (this.tracks.length === 0) {
      this.emit({ status: 'error', phase: 'idle', error: '当前没有可播报的单词' });
      return;
    }
    this.drivers.onBeforeStartPlayback?.();
    this.cancelSession();
    const token = ++this.sessionToken;
    const safeIndex = Math.max(0, Math.min(this.snapshot.index, this.tracks.length - 1));
    const cur = this.tracks[safeIndex];
    this.emit({
      status: 'playing',
      phase: 'en',
      index: safeIndex,
      wordId: cur.word.id,
      current: cur,
      error: null,
    });
    void this.run(token);
  }

  public pause(): void {
    if (this.snapshot.status !== 'playing') return;
    // 保留当前 wordId 与 stepIndex，继续播放时最多重读当前字母
    this.cancelSession();
    this.emit({ status: 'paused', phase: 'idle' });
  }

  public stop(): void {
    this.cancelSession();
    this.clearSleepTimer();
    this.resetStepResume();
    const first = this.tracks[0] ?? null;
    this.emit({
      status: 'idle',
      phase: 'idle',
      index: 0,
      wordId: first?.word.id ?? null,
      current: first,
      spellLetters: first ? extractSpellWordGroups(first.word.spelling).flat() : [],
      spellLetterIndex: -1,
      stepIndex: 0,
      sleepRemainingMs: null,
      error: null,
    });
  }

  public next(): void {
    if (this.tracks.length === 0) return;
    const nextIdx =
      this.snapshot.index + 1 < this.tracks.length
        ? this.snapshot.index + 1
        : this.prefs.loop
          ? 0
          : this.tracks.length - 1;
    this.jumpTo(nextIdx);
  }

  public prev(): void {
    if (this.tracks.length === 0) return;
    const prevIdx =
      this.snapshot.index - 1 >= 0
        ? this.snapshot.index - 1
        : this.prefs.loop
          ? this.tracks.length - 1
          : 0;
    this.jumpTo(prevIdx);
  }

  /** 手动选词时维持之前的播放或暂停状态（D1 规则） */
  public jumpTo(index: number): void {
    if (this.tracks.length === 0) return;
    const clamped = Math.max(0, Math.min(index, this.tracks.length - 1));
    const wasPlaying = this.snapshot.status === 'playing';
    this.cancelSession();
    this.resetStepResume();
    const target = this.tracks[clamped];
    this.emit({
      index: clamped,
      wordId: target.word.id,
      current: target,
      phase: 'idle',
      spellLetters: extractSpellWordGroups(target.word.spelling).flat(),
      spellLetterIndex: -1,
      stepIndex: 0,
      error: null,
    });
    if (wasPlaying) {
      this.play();
    }
  }

  // ---------- 偏好 ----------

  public updatePrefs(patch: Partial<WalkmanPrefs>): void {
    const next = sanitizeWalkmanPrefs({ ...this.prefs, ...patch });
    this.prefs = next;
    // 若暂停中修改了语言/拼写/英文遍数，使旧冻结步骤失效，下次播放按新参数生效
    if (
      patch.languageMode !== undefined ||
      patch.spellEnabled !== undefined ||
      patch.englishRepeat !== undefined ||
      patch.accent !== undefined ||
      patch.rate !== undefined
    ) {
      if (this.snapshot.status !== 'playing') {
        this.resumeSteps = null;
        this.resumeStepIndex = 0;
      }
    }
    if (patch.sleepMinutes !== undefined) {
      this.armSleepTimer(next.sleepMinutes);
    }
  }

  // ---------- 定时关闭（最高优先级） ----------

  public armSleepTimer(minutes: SleepMinutes): void {
    this.clearSleepTimer();
    if (minutes === 0) {
      this.emit({ sleepRemainingMs: null });
      return;
    }
    const durationMs = minutes * 60 * 1000;
    this.sleepDeadline = this.drivers.now() + durationMs;
    this.emit({ sleepRemainingMs: durationMs });
    this.sleepTicker = this.drivers.setInterval(() => {
      if (this.sleepDeadline === null) return;
      const remaining = this.sleepDeadline - this.drivers.now();
      if (remaining <= 0) {
        this.triggerSleepExpiry();
        return;
      }
      this.emit({ sleepRemainingMs: remaining });
    }, 1000);
  }

  private triggerSleepExpiry(): void {
    this.clearSleepTimer();
    this.cancelSession();
    this.resetStepResume();
    this.emit({
      status: 'finished',
      phase: 'idle',
      spellLetterIndex: -1,
      stepIndex: 0,
      sleepRemainingMs: null,
    });
  }

  private clearSleepTimer(): void {
    if (this.sleepTicker !== null) {
      this.drivers.clearInterval(this.sleepTicker);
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
      this.drivers.clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.waiters.clear();
    this.drivers.stopSpeech();
  }

  // ---------- 播报链 ----------

  private wait(ms: number, token: number): Promise<boolean> {
    if (ms <= 0) return Promise.resolve(token === this.sessionToken);
    return new Promise<boolean>((resolve) => {
      if (token !== this.sessionToken) {
        resolve(false);
        return;
      }
      const waiter: Waiter = {
        timer: this.drivers.setTimeout(() => {
          this.waiters.delete(waiter);
          resolve(token === this.sessionToken);
        }, ms),
        resolve,
      };
      this.waiters.add(waiter);
    });
  }

  /** 朗读一段文本并严格等待真实完成回调；过期回调被 sessionToken 彻底忽略 */
  private speakOnce(
    text: string,
    language: string,
    rate: number,
    token: number
  ): Promise<SpeakOutcome> {
    return new Promise<SpeakOutcome>((resolve) => {
      if (token !== this.sessionToken) {
        resolve('stopped');
        return;
      }
      let settled = false;
      let guard: ReturnType<typeof setTimeout> | null = null;

      const finish = (outcome: SpeakOutcome): void => {
        if (settled) return;
        settled = true;
        if (guard !== null) {
          this.drivers.clearTimeout(guard);
          guard = null;
        }
        resolve(outcome);
      };

      const guardMs = computeSpeechGuardMs(text, rate);
      guard = this.drivers.setTimeout(() => {
        if (token !== this.sessionToken) {
          finish('stopped');
          return;
        }
        // 超时必须先停止旧朗读，严禁两个声音重叠
        this.drivers.stopSpeech();
        finish('timeout');
      }, guardMs);

      try {
        this.drivers.speak(text, {
          language,
          rate,
          pitch: 1,
          onDone: () => {
            if (token !== this.sessionToken) {
              finish('stopped');
              return;
            }
            finish('done');
          },
          onStopped: () => finish('stopped'),
          onError: () => {
            if (token !== this.sessionToken) {
              finish('stopped');
              return;
            }
            finish('error');
          },
        });
      } catch {
        finish('error');
      }
    });
  }

  /** 带有限重试（最多 1 次）的语音播放，彻底失败时返回可读错误并暂停，不静默跳完整个列表 */
  private async speakWithRetry(
    text: string,
    language: string,
    rate: number,
    token: number
  ): Promise<{ ok: boolean; errorMessage?: string }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (token !== this.sessionToken) return { ok: false };
      const outcome = await this.speakOnce(text, language, rate, token);
      if (outcome === 'done') return { ok: true };
      if (outcome === 'stopped' || token !== this.sessionToken) return { ok: false };
      // timeout 或 error：先停旧语音，短停顿后重试一次
      this.drivers.stopSpeech();
      if (attempt === 0) {
        const waited = await this.wait(200, token);
        if (!waited) return { ok: false };
      }
    }
    const langName = language.startsWith('zh') ? '中文' : '英文';
    return {
      ok: false,
      errorMessage: `${langName}语音朗读暂不可用（缺少系统语音包或引擎无响应），请检查系统文字转语音设置${language.startsWith('zh') ? '，或切换为「只听英文」模式' : ''}`,
    };
  }

  private async run(token: number): Promise<void> {
    while (token === this.sessionToken) {
      if (this.sleepDeadline !== null && this.drivers.now() >= this.sleepDeadline) {
        this.triggerSleepExpiry();
        return;
      }

      const index = this.snapshot.index;
      if (index < 0 || index >= this.tracks.length) {
        this.emit({ status: 'finished', phase: 'idle', spellLetterIndex: -1, stepIndex: 0 });
        return;
      }

      const track = this.tracks[index];
      const spellLetters = extractSpellWordGroups(track.word.spelling).flat();

      // 判断是否从暂停断点续播当前词（同一 wordId 且有有效 stepIndex）
      let steps: WalkmanStep[];
      let startStep = 0;
      if (this.resumeWordId === track.word.id && this.resumeStepIndex > 0) {
        steps = this.resumeSteps ?? buildWordSteps(track, this.prefs);
        startStep = Math.min(this.resumeStepIndex, Math.max(0, steps.length - 1));
      } else {
        steps = buildWordSteps(track, this.prefs);
        startStep = 0;
      }
      this.resumeWordId = track.word.id;
      this.resumeSteps = steps;

      for (let sIdx = startStep; sIdx < steps.length; sIdx += 1) {
        if (token !== this.sessionToken) return;
        if (this.sleepDeadline !== null && this.drivers.now() >= this.sleepDeadline) {
          this.triggerSleepExpiry();
          return;
        }

        const step = steps[sIdx];
        this.resumeStepIndex = sIdx;

        if (step.kind === 'pause') {
          const phase: WalkmanPhase =
            step.reason === 'think_pause'
              ? 'pause'
              : step.reason === 'spell_gap' ||
                  step.reason === 'spell_word_gap' ||
                  step.reason === 'spell_intro'
                ? 'spell'
                : this.snapshot.phase;
          this.emit({
            phase,
            index: this.snapshot.index,
            wordId: track.word.id,
            current: track,
            spellLetters,
            stepIndex: sIdx,
          });
          const ok = await this.wait(step.durationMs, token);
          if (!ok || token !== this.sessionToken) return;
          continue;
        }

        if (step.kind === 'en') {
          this.emit({
            phase: 'en',
            index: this.snapshot.index,
            wordId: track.word.id,
            current: track,
            spellLetters,
            spellLetterIndex: -1,
            stepIndex: sIdx,
          });
          const res = await this.speakWithRetry(step.text, step.language, step.rate, token);
          if (!res.ok) {
            if (res.errorMessage && token === this.sessionToken) {
              this.emit({ status: 'error', phase: 'idle', error: res.errorMessage });
            }
            return;
          }
          continue;
        }

        if (step.kind === 'spell_letter') {
          this.emit({
            phase: 'spell',
            index: this.snapshot.index,
            wordId: track.word.id,
            current: track,
            spellLetters,
            spellLetterIndex: step.letterIndex,
            stepIndex: sIdx,
          });
          const res = await this.speakWithRetry(step.speakText, step.language, step.rate, token);
          if (!res.ok) {
            if (res.errorMessage && token === this.sessionToken) {
              this.emit({ status: 'error', phase: 'idle', error: res.errorMessage });
            }
            return;
          }
          continue;
        }

        if (step.kind === 'zh') {
          this.emit({
            phase: 'zh',
            index: this.snapshot.index,
            wordId: track.word.id,
            current: track,
            spellLetters,
            spellLetterIndex: -1,
            stepIndex: sIdx,
          });
          const res = await this.speakWithRetry(step.text, step.language, step.rate, token);
          if (!res.ok) {
            if (res.errorMessage && token === this.sessionToken) {
              this.emit({ status: 'error', phase: 'idle', error: res.errorMessage });
            }
            return;
          }
          continue;
        }
      }

      if (token !== this.sessionToken) return;

      // 当前词全部步骤播放完毕：清掉词内断点
      this.resetStepResume();

      // 优先级 ①：定时关闭最高优先
      if (this.sleepDeadline !== null && this.drivers.now() >= this.sleepDeadline) {
        this.triggerSleepExpiry();
        return;
      }

      // 优先级 ②：自动播放下一词在词尾读取最新值；关闭时停在当前词（即使 loop 为 true 也不续播）
      if (!this.prefs.autoAdvance) {
        this.emit({
          status: 'paused',
          phase: 'idle',
          spellLetterIndex: -1,
          stepIndex: 0,
        });
        return;
      }

      // 优先级 ③：判断下一词下标（末词按 loop 最新值决定回第一词或结束）
      const curIdx = this.snapshot.index;
      let nextIndex = curIdx + 1;
      if (nextIndex >= this.tracks.length) {
        if (this.prefs.loop) {
          nextIndex = 0;
        } else {
          this.emit({
            status: 'finished',
            phase: 'idle',
            spellLetterIndex: -1,
            stepIndex: 0,
          });
          return;
        }
      }

      // 切词前留自然间隔，防止仅英文或上一词尾音与下词粘连
      const gapOk = await this.wait(NEXT_WORD_GAP_MS, token);
      if (!gapOk || token !== this.sessionToken) return;
      if (this.sleepDeadline !== null && this.drivers.now() >= this.sleepDeadline) {
        this.triggerSleepExpiry();
        return;
      }

      const nextTrack = this.tracks[nextIndex];
      if (!nextTrack) {
        this.emit({ status: 'finished', phase: 'idle', spellLetterIndex: -1, stepIndex: 0 });
        return;
      }
      this.emit({
        index: nextIndex,
        wordId: nextTrack.word.id,
        current: nextTrack,
        spellLetters: extractSpellWordGroups(nextTrack.word.spelling).flat(),
        spellLetterIndex: -1,
        stepIndex: 0,
      });
    }
  }
}
