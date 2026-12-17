/**
 * 插件 · ext-walkman · 文件 ④ —— src/features/ext-walkman/WalkmanService.ts
 * --------------------------------------------------------
 * 应用级唯一随身听后台服务单例（独立于 WalkmanScreen 生命周期）：
 *   1. 页面只负责订阅快照、发命令、卸载时取消订阅，绝不在离开页面时销毁正在后台播放的队列；
 *   2. Android 端优先托管至原生 Media3 MediaSessionService + 离线 TextToSpeech.synthesizeToFile
 *      （锁屏、切其他应用、通知栏切词与蓝牙耳机按键均稳定续播）；Web/非原生环境回退前台 JS 引擎；
 *   3. backgroundEnabled === false 时，离开随身听页面或应用转入后台自动暂停并保留当前词与步骤位置；
 *   4. 与精听（MiraaStudioEngine）、背词点读（AudioService）严格互斥，互不叠加发声，
 *      离开随身听绝不无条件调用全局停止误杀其他模块刚启动的音频；
 *   5. 监听 sync:completed，同步后按稳定 word.id 热刷新队列，不重置到第 1 词重播；
 *   6. 将上次来源 / List / 当前词 ID / 步骤位置持久化到本机（已排除 WebDAV 同步），
 *      重启后恢复位置但不自行出声。
 */

import { AppState, Platform, type AppStateStatus } from 'react-native';

import { audioService } from '@core/audio/AudioService';
import { eventBus } from '@core/event-bus/EventBus';

import {
  getNativeWalkmanModule,
  type NativeWalkmanStateEvent,
  type NativeWalkmanWordPayload,
} from '../../../modules/parro-walkman';
import {
  WalkmanEngine,
  loadLocalWalkmanPlaybackState,
  loadWalkmanPrefs,
  saveLocalWalkmanPlaybackState,
  saveWalkmanPrefs,
} from './engine';
import {
  buildWordSteps,
  extractSpellWordGroups,
  sanitizeWalkmanPrefs,
} from './steps';
import { loadWalkmanTracks } from './tracks';
import {
  DEFAULT_WALKMAN_PREFS,
  type WalkmanPrefs,
  type WalkmanSnapshot,
  type WalkmanSource,
  type WalkmanTrack,
} from './types';

type SnapshotListener = (snapshot: WalkmanSnapshot) => void;
type PrefsListener = (prefs: WalkmanPrefs) => void;
type TracksListener = (tracks: readonly WalkmanTrack[]) => void;

const INITIAL_SNAPSHOT: WalkmanSnapshot = {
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

function serializeWordsForNative(
  tracks: readonly WalkmanTrack[],
  prefs: WalkmanPrefs
): NativeWalkmanWordPayload[] {
  return tracks.map((t) => {
    const steps = buildWordSteps(t, prefs).map((s) => {
      if (s.kind === 'pause') {
        return {
          kind: 'pause' as const,
          durationMs: s.durationMs,
          reason: s.reason,
        };
      }
      if (s.kind === 'spell_letter') {
        return {
          kind: 'spell_letter' as const,
          text: s.speakText,
          language: s.language,
          rate: s.rate,
          letterIndex: s.letterIndex,
        };
      }
      if (s.kind === 'en') {
        return {
          kind: 'en' as const,
          text: s.text,
          language: s.language,
          rate: s.rate,
        };
      }
      return {
        kind: 'zh' as const,
        text: s.text,
        language: s.language,
        rate: s.rate,
      };
    });
    return {
      wordId: t.word.id,
      spelling: t.word.spelling,
      zhText: t.zhText,
      steps,
    };
  });
}

class WalkmanService {
  private prefs: WalkmanPrefs = { ...DEFAULT_WALKMAN_PREFS };
  private prefsLoaded = false;
  private tracks: WalkmanTrack[] = [];
  private snapshot: WalkmanSnapshot = { ...INITIAL_SNAPSHOT };

  private snapshotListeners = new Set<SnapshotListener>();
  private prefsListeners = new Set<PrefsListener>();
  private tracksListeners = new Set<TracksListener>();

  private activeSource: WalkmanSource = 'today';
  private activeListId: string | null = null;
  private activeTitle = '';
  private screenMountedCount = 0;

  private readonly nativeMod = Platform.OS === 'android' ? getNativeWalkmanModule() : null;
  private jsEngine: WalkmanEngine | null = null;
  private initializedListeners = false;
  private loadSeq = 0;
  private persistStateTimer: ReturnType<typeof setTimeout> | null = null;

  private get useNative(): boolean {
    return this.nativeMod !== null;
  }

  private ensureGlobalBindings(): void {
    if (this.initializedListeners) return;
    this.initializedListeners = true;

    // 1. 若有 Android 原生模块，监听 Media3 MediaSessionService 状态回传
    if (this.nativeMod) {
      this.nativeMod.addListener('onStateChange', (ev) => {
        this.applyNativeEvent(ev);
      });
    } else {
      this.jsEngine = new WalkmanEngine(this.prefs, {
        onBeforeStartPlayback: () => {
          void eventBus.emit('audio:focus-claim', { owner: 'walkman' });
          audioService.stopAll();
        },
      });
      this.jsEngine.subscribe((snap) => {
        this.snapshot = snap;
        this.emitSnapshot();
        this.schedulePersistLocalPosition();
      });
    }

    // 2. 与精听 / 背词点读严格互斥：当其他模块抢占发声时，仅暂停随身听并保留词与步骤位置
    eventBus.on('audio:focus-claim', ({ owner }) => {
      if (owner !== 'walkman' && this.snapshot.status === 'playing') {
        this.pause();
      }
    });

    // 3. 同步完成后热刷新当前队列：按稳定 wordId 定位，绝不打断正在朗读的词
    eventBus.on('sync:completed', () => {
      if (this.tracks.length === 0 && this.screenMountedCount === 0) return;
      void this.refreshQueuePreservingCurrent();
    });

    // 4. AppState 监听：当用户关闭「后台播放」且应用进入后台时暂停并保留位置
    AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (
        (nextState === 'background' || nextState === 'inactive') &&
        !this.prefs.backgroundEnabled &&
        this.snapshot.status === 'playing'
      ) {
        this.pause();
      }
    });
  }

  private applyNativeEvent(ev: NativeWalkmanStateEvent): void {
    const idx =
      this.tracks.length > 0 ? Math.max(0, Math.min(ev.index, this.tracks.length - 1)) : 0;
    const cur = this.tracks[idx] ?? null;
    this.snapshot = {
      status: ev.status,
      phase: ev.phase,
      index: idx,
      total: this.tracks.length,
      title: this.activeTitle,
      source: this.activeSource,
      listId: this.activeListId,
      wordId: cur?.word.id ?? ev.wordId,
      current: cur,
      spellLetters: cur ? extractSpellWordGroups(cur.word.spelling).flat() : [],
      spellLetterIndex: ev.spellLetterIndex ?? -1,
      stepIndex: ev.stepIndex ?? 0,
      sleepRemainingMs:
        typeof ev.sleepRemainingMs === 'number' && Number.isFinite(ev.sleepRemainingMs)
          ? Math.max(0, Math.round(ev.sleepRemainingMs))
          : null,
      error: ev.error ?? null,
    };
    this.emitSnapshot();
    this.schedulePersistLocalPosition();
  }

  private emitSnapshot(): void {
    for (const l of this.snapshotListeners) {
      l(this.snapshot);
    }
  }

  private emitPrefs(): void {
    for (const l of this.prefsListeners) {
      l(this.prefs);
    }
  }

  private emitTracks(): void {
    for (const l of this.tracksListeners) {
      l(this.tracks);
    }
  }

  private schedulePersistLocalPosition(): void {
    if (this.persistStateTimer !== null) {
      clearTimeout(this.persistStateTimer);
    }
    this.persistStateTimer = setTimeout(() => {
      this.persistStateTimer = null;
      void saveLocalWalkmanPlaybackState({
        source: this.activeSource,
        listId: this.activeListId,
        wordId: this.snapshot.wordId,
        stepIndex: this.snapshot.stepIndex,
        updatedAt: Date.now(),
      });
    }, 350);
  }

  // ---------- 订阅与页面挂载计数 ----------

  public subscribeSnapshot(listener: SnapshotListener): () => void {
    this.ensureGlobalBindings();
    this.snapshotListeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  public subscribePrefs(listener: PrefsListener): () => void {
    this.ensureGlobalBindings();
    this.prefsListeners.add(listener);
    listener(this.prefs);
    return () => {
      this.prefsListeners.delete(listener);
    };
  }

  public subscribeTracks(listener: TracksListener): () => void {
    this.ensureGlobalBindings();
    this.tracksListeners.add(listener);
    listener(this.tracks);
    return () => {
      this.tracksListeners.delete(listener);
    };
  }

  public getSnapshot(): WalkmanSnapshot {
    return this.snapshot;
  }

  public getPrefs(): WalkmanPrefs {
    return this.prefs;
  }

  public getTracks(): readonly WalkmanTrack[] {
    return this.tracks;
  }

  public isUsingNativeBackgroundEngine(): boolean {
    return this.useNative;
  }

  public onScreenMount(): void {
    this.ensureGlobalBindings();
    this.screenMountedCount += 1;
  }

  /**
   * 离开随身听页面时调用：
   * - 后台播放开启 -> 保持队列和后台播放继续运行，绝不 dispose 或 stopAll；
   * - 后台播放关闭 -> 仅暂停随身听自身并保留词与步骤位置，绝不调用 audioService.stopAll() 误杀其他发音。
   */
  public onScreenUnmount(): void {
    this.screenMountedCount = Math.max(0, this.screenMountedCount - 1);
    if (
      this.screenMountedCount === 0 &&
      !this.prefs.backgroundEnabled &&
      this.snapshot.status === 'playing'
    ) {
      this.pause();
    }
  }

  // ---------- 装载来源（绝不自行出声） ----------

  public async openSource(source: WalkmanSource, listId: string | null): Promise<void> {
    this.ensureGlobalBindings();
    const seq = ++this.loadSeq;

    if (!this.prefsLoaded) {
      const loadedPrefs = await loadWalkmanPrefs();
      if (seq !== this.loadSeq) return;
      this.prefs = loadedPrefs;
      this.prefsLoaded = true;
      this.emitPrefs();
      this.syncOptionsToBackend();
    }

    const normalizedListId = source === 'list' && listId ? listId.trim() : null;

    // 若后台正在播放同一来源，直接复用当前运行中队列，绝不中断播放或跳回第 1 词！
    const sameActiveSource =
      this.tracks.length > 0 &&
      this.activeSource === source &&
      this.activeListId === normalizedListId &&
      (this.snapshot.status === 'playing' || this.snapshot.status === 'paused');

    if (sameActiveSource) {
      await this.refreshQueuePreservingCurrent();
      return;
    }

    const [loaded, savedLocal] = await Promise.all([
      loadWalkmanTracks(source, normalizedListId),
      loadLocalWalkmanPlaybackState(),
    ]);
    if (seq !== this.loadSeq) return;

    this.activeSource = source;
    this.activeListId = normalizedListId;
    this.activeTitle = loaded.title;
    this.tracks = loaded.tracks;
    this.emitTracks();

    const canRestorePos =
      savedLocal !== null &&
      savedLocal.source === source &&
      savedLocal.listId === normalizedListId;
    const restoreWordId = canRestorePos ? savedLocal.wordId : null;
    const restoreStepIndex = canRestorePos ? savedLocal.stepIndex : 0;

    if (this.nativeMod) {
      if (loaded.sourceMissing) {
        this.nativeMod.stop();
        this.snapshot = {
          ...INITIAL_SNAPSHOT,
          status: 'error',
          title: loaded.title,
          source,
          listId: normalizedListId,
          error: '原播放列表已删除或不存在，请重新选择听读来源',
        };
        this.emitSnapshot();
        return;
      }
      let initialIndex = 0;
      let initialStep = 0;
      if (restoreWordId && loaded.tracks.length > 0) {
        const found = loaded.tracks.findIndex((t) => t.word.id === restoreWordId);
        if (found >= 0) {
          initialIndex = found;
          initialStep = restoreStepIndex;
        }
      }
      this.nativeMod.updateOptions({
        autoAdvance: this.prefs.autoAdvance,
        loop: this.prefs.loop,
        backgroundEnabled: this.prefs.backgroundEnabled,
      });
      this.nativeMod.setQueue({
        title: loaded.title,
        words: serializeWordsForNative(loaded.tracks, this.prefs),
        initialIndex,
        initialStepIndex: initialStep,
        preservePlaying: false,
      });
      this.applyNativeEvent(this.nativeMod.getState());
    } else if (this.jsEngine) {
      this.jsEngine.updatePrefs(this.prefs);
      this.jsEngine.load(loaded.tracks, loaded.title, {
        source,
        listId: normalizedListId,
        restoreWordId,
        restoreStepIndex,
        sourceMissing: loaded.sourceMissing,
      });
    }
  }

  /** 同步后或后台重进时热刷新队列，按稳定 word.id 保留正在读的词 */
  public async refreshQueuePreservingCurrent(): Promise<void> {
    this.ensureGlobalBindings();
    const seq = ++this.loadSeq;
    const loaded = await loadWalkmanTracks(this.activeSource, this.activeListId);
    if (seq !== this.loadSeq) return;

    this.activeTitle = loaded.title;
    this.tracks = loaded.tracks;
    this.emitTracks();

    if (this.nativeMod) {
      if (loaded.sourceMissing) {
        this.nativeMod.stop();
        this.snapshot = {
          ...this.snapshot,
          status: 'error',
          phase: 'idle',
          total: 0,
          current: null,
          wordId: null,
          error: '当前播放来源已被删除，已自动停止',
        };
        this.emitSnapshot();
        return;
      }
      const curWordId = this.snapshot.wordId;
      const foundIdx = curWordId
        ? loaded.tracks.findIndex((t) => t.word.id === curWordId)
        : -1;
      const targetIdx =
        foundIdx >= 0 ? foundIdx : Math.min(this.snapshot.index, Math.max(0, loaded.tracks.length - 1));
      this.nativeMod.setQueue({
        title: loaded.title,
        words: serializeWordsForNative(loaded.tracks, this.prefs),
        initialIndex: targetIdx,
        initialStepIndex: foundIdx >= 0 ? this.snapshot.stepIndex : 0,
        preservePlaying: true,
      });
      this.applyNativeEvent(this.nativeMod.getState());
    } else if (this.jsEngine) {
      this.jsEngine.reloadPreservingCurrent(loaded.tracks, loaded.title, Boolean(loaded.sourceMissing));
    }
  }

  // ---------- 偏好更新 ----------

  private syncOptionsToBackend(): void {
    if (this.nativeMod) {
      this.nativeMod.updateOptions({
        autoAdvance: this.prefs.autoAdvance,
        loop: this.prefs.loop,
        backgroundEnabled: this.prefs.backgroundEnabled,
      });
    } else if (this.jsEngine) {
      this.jsEngine.updatePrefs(this.prefs);
    }
  }

  public updatePrefs(patch: Partial<WalkmanPrefs>): void {
    this.ensureGlobalBindings();
    const prev = this.prefs;
    const next = sanitizeWalkmanPrefs({ ...prev, ...patch });
    this.prefs = next;
    this.prefsLoaded = true;
    this.emitPrefs();
    void saveWalkmanPrefs(next);

    if (this.nativeMod) {
      this.nativeMod.updateOptions({
        autoAdvance: next.autoAdvance,
        loop: next.loop,
        backgroundEnabled: next.backgroundEnabled,
      });
      if (patch.sleepMinutes !== undefined) {
        this.nativeMod.setSleepTimer(next.sleepMinutes);
      }
      // 语言 / 拼写 / 遍数 / 停顿 / 口音 / 倍速变更：下一次读词生效，不中断当前词
      const stepsAffected =
        prev.languageMode !== next.languageMode ||
        prev.spellEnabled !== next.spellEnabled ||
        prev.englishRepeat !== next.englishRepeat ||
        prev.rate !== next.rate ||
        prev.accent !== next.accent ||
        prev.thinkPauseMs !== next.thinkPauseMs;
      if (stepsAffected && this.tracks.length > 0) {
        this.nativeMod.setQueue({
          title: this.activeTitle,
          words: serializeWordsForNative(this.tracks, next),
          initialIndex: this.snapshot.index,
          initialStepIndex: this.snapshot.status === 'playing' ? this.snapshot.stepIndex : 0,
          preservePlaying: this.snapshot.status === 'playing',
        });
      }
    } else if (this.jsEngine) {
      this.jsEngine.updatePrefs(next);
    }
  }

  // ---------- 播放控制 ----------

  public play(): void {
    this.ensureGlobalBindings();
    void eventBus.emit('audio:focus-claim', { owner: 'walkman' });
    audioService.stopAll();
    if (this.nativeMod) {
      this.nativeMod.play();
    } else {
      this.jsEngine?.play();
    }
  }

  public pause(): void {
    this.ensureGlobalBindings();
    if (this.nativeMod) {
      this.nativeMod.pause();
    } else {
      this.jsEngine?.pause();
    }
  }

  public stop(): void {
    this.ensureGlobalBindings();
    if (this.nativeMod) {
      this.nativeMod.stop();
      this.applyNativeEvent(this.nativeMod.getState());
    } else {
      this.jsEngine?.stop();
    }
  }

  public next(): void {
    this.ensureGlobalBindings();
    if (this.nativeMod) {
      this.nativeMod.next();
    } else {
      this.jsEngine?.next();
    }
  }

  public prev(): void {
    this.ensureGlobalBindings();
    if (this.nativeMod) {
      this.nativeMod.prev();
    } else {
      this.jsEngine?.prev();
    }
  }

  public jumpTo(index: number): void {
    this.ensureGlobalBindings();
    if (this.nativeMod) {
      this.nativeMod.jumpTo(index);
    } else {
      this.jsEngine?.jumpTo(index);
    }
  }
}

/** 全局唯一应用级随身听服务单例 */
export const walkmanService = new WalkmanService();
export default walkmanService;
