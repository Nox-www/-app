/**
 * 插件 · ext-miraa-studio · 文件 ⑨ —— src/features/ext-miraa-studio/useMiraaStudio.ts
 * --------------------------------------------------------
 * Miraa 工作室总控 hook（上半场核心：多源导入 + 听读/回声底层引擎的统一门面）：
 *   - 多源导入：音视频+字幕 / PDF / docx / TXT / 图片OCR / 粘贴正文
 *   - 播放器生命周期：expo-audio createAudioPlayer / expo-video createVideoPlayer
 *     适配成 MediaClock 交给引擎（严禁 expo-av）
 *   - 双模式切换：📖 阅读（可开关双语）/ 🎧 听读联动（原声对齐 or 流式 TTS）
 *   - Echo 回声法四步：听原声 -> 看解析 -> 模仿录音(expo-audio AudioRecorder) -> 对比回放
 *   - 点词查词（内置词典插件）+ 一键塞入明日必背（repositories + eventBus + oplog）
 * 所有私有数据走 PluginKVStore；学习数据写操作自动 updatedAt + sync_oplog 双机同步。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createAudioPlayer,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
  type AudioPlayer,
} from 'expo-audio';
import { File } from 'expo-file-system';
import { createVideoPlayer, type VideoPlayer } from 'expo-video';

import { audioService } from '@core/audio/AudioService';
import type { EchoPracticeRecord, MediaEpisode, SubtitleCue } from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import { eventBus } from '@core/event-bus/EventBus';
import { addExtraWordForDate, tomorrowKey } from '@core/database/repositories';
import { useAppStore } from '@core/state/appStore';
import { parroAlert } from '@core/ui';
import {
  loadAiCoachSettings,
  useAiCoachSettingsStore,
} from '@features/ext-ai-coach/aiSettings';
import {
  entryToWordObject,
  lookupDictionaryEntry,
  type DictEntry,
} from '@features/ext-dictionary';

import { getRemoteTtsCapability } from './aiApi';
import { hasNativeOfflineTtsSynthesizer } from '../../../modules/parro-walkman';
import {
  MiraaStudioEngine,
  loadStudioPrefs,
  saveStudioPrefs,
  type StudioLoopMode,
} from './engine';
import {
  attachTextToEpisode,
  defaultTitleFromAssetName,
  deleteEpisode as deleteEpisodeData,
  echoRecordingFile,
  finalizeDocumentImport,
  finalizeMediaImport,
  importImageOcrFlow,
  importPastedText,
  listEpisodeSummaries,
  loadEchoRecords,
  loadEpisode,
  isMissingStudioMedia,
  probeDurationMs,
  getMediaDir,
  pickDocumentAsset,
  pickMediaAsset,
  renameEpisodeData,
  saveEpisode,
  upsertEchoRecord,
  type MediaSubtitleImportMode,
  type PickedAsset,
} from './importer';
import { generateAiSubtitlesWithLocalVad } from './vadSubtitlePipeline';
import {
  DEFAULT_STUDIO_PREFS,
  INITIAL_ECHO_STATE,
  INITIAL_SNAPSHOT,
  MIRAA_PLUGIN_ID,
  type AiApiConfig,
  type EchoState,
  type EchoStep,
  type EpisodeSummary,
  type MediaClock,
  type StudioMode,
  type StudioPrefs,
  type StudioSnapshot,
} from './types';

const PLAYBACK_PROGRESS_KV_KEY = 'playback_progress_v1';

export type SavedCaptionMode = 'en' | 'bilingual' | 'blind';

export interface SavedEpisodeUiState {
  activeCueIndex: number;
  positionMs: number;
  /** 离开时字幕流最顶部可见句索引（再次进入直接还原当时画面） */
  topVisibleCueIndex?: number;
  /** 离开时字幕流精确滚动偏移 */
  scrollOffsetY?: number;
  /** 离开时视频画面是否折叠 */
  videoCollapsed?: boolean;
  /** 离开时字幕模式 */
  captionMode?: SavedCaptionMode;
  /** 离开时循环模式 */
  loopMode?: StudioLoopMode;
  updatedAt: number;
}

/** 进程级内存缓存：消除反复点开大篇幅视频/文章时的 SQLite 二次读取与解析延迟 */
let progressMapMemCache: Record<string, SavedEpisodeUiState> | null = null;
const episodeMemCache = new Map<string, MediaEpisode>();

function rememberEpisodeInCache(ep: MediaEpisode): void {
  episodeMemCache.delete(ep.id);
  episodeMemCache.set(ep.id, ep);
  if (episodeMemCache.size > 8) {
    const oldest = episodeMemCache.keys().next().value;
    if (oldest !== undefined) episodeMemCache.delete(oldest);
  }
}

async function ensureProgressMapLoaded(): Promise<Record<string, SavedEpisodeUiState>> {
  if (progressMapMemCache !== null) return progressMapMemCache;
  try {
    const map = await PluginKVStore.get<Record<string, SavedEpisodeUiState>>(
      MIRAA_PLUGIN_ID,
      PLAYBACK_PROGRESS_KV_KEY
    );
    progressMapMemCache = map && typeof map === 'object' ? { ...map } : {};
  } catch {
    progressMapMemCache = {};
  }
  return progressMapMemCache;
}

async function loadSavedEpisodePosition(episodeId: string): Promise<SavedEpisodeUiState | null> {
  const map = await ensureProgressMapLoaded();
  const entry = map[episodeId];
  if (!entry || typeof entry !== 'object') return null;
  return entry;
}

function saveEpisodeUiState(
  episodeId: string,
  patch: Omit<SavedEpisodeUiState, 'updatedAt'>
): void {
  const prevMap = progressMapMemCache ?? {};
  const existing = prevMap[episodeId];
  const merged: SavedEpisodeUiState = {
    ...(existing ?? { activeCueIndex: 0, positionMs: 0 }),
    ...patch,
    activeCueIndex: Math.max(0, Math.trunc(patch.activeCueIndex)),
    positionMs: Math.max(0, Math.round(patch.positionMs)),
    updatedAt: Date.now(),
  };
  const next: Record<string, SavedEpisodeUiState> = {
    ...prevMap,
    [episodeId]: merged,
  };
  const keys = Object.keys(next);
  if (keys.length > 40) {
    keys
      .sort((a, b) => (next[a]?.updatedAt ?? 0) - (next[b]?.updatedAt ?? 0))
      .slice(0, keys.length - 40)
      .forEach((k) => delete next[k]);
  }
  progressMapMemCache = next;
  void PluginKVStore.set(MIRAA_PLUGIN_ID, PLAYBACK_PROGRESS_KV_KEY, next).catch(() => undefined);
}

// ==========================================================
// 查词半屏面板状态
// ==========================================================

export interface WordSheetState {
  word: string;
  cueEn: string;
  cueZh: string | null;
  entry: DictEntry | null;
  loading: boolean;
}

export interface PendingStudioImport {
  kind: 'media' | 'doc';
  asset: PickedAsset;
  defaultTitle: string;
}

function audioClockOf(player: AudioPlayer): MediaClock {
  return {
    getTimeMs: () => player.currentTime * 1000,
    getDurationMs: () => player.duration * 1000,
    seek: (ms) => {
      void player.seekTo(ms / 1000).catch(() => undefined);
    },
    play: () => player.play(),
    pause: () => player.pause(),
    setRate: (rate) => {
      try {
        player.shouldCorrectPitch = true;
        player.setPlaybackRate(rate, 'high');
      } catch {
        // 未就绪
      }
    },
  };
}

function videoClockOf(player: VideoPlayer): MediaClock {
  return {
    getTimeMs: () => player.currentTime * 1000,
    getDurationMs: () => player.duration * 1000,
    seek: (ms) => {
      player.currentTime = ms / 1000;
    },
    play: () => player.play(),
    pause: () => player.pause(),
    setRate: (rate) => {
      try {
        player.playbackRate = rate;
      } catch {
        // 未就绪
      }
    },
  };
}

// ==========================================================
// Hook 本体
// ==========================================================

export function useMiraaStudio() {
  const [episodes, setEpisodes] = useState<EpisodeSummary[]>([]);
  const [episode, setEpisode] = useState<MediaEpisode | null>(null);
  const [prefs, setPrefs] = useState<StudioPrefs>(DEFAULT_STUDIO_PREFS);
  const [snapshot, setSnapshot] = useState<StudioSnapshot>(INITIAL_SNAPSHOT);
  const [echo, setEcho] = useState<EchoState>(INITIAL_ECHO_STATE);
  const [allEchoRecords, setAllEchoRecords] = useState<EchoPracticeRecord[]>([]);
  const [importing, setImporting] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<PendingStudioImport | null>(null);
  const [generatingSubtitles, setGeneratingSubtitles] = useState<string | null>(null);
  const subtitleSignalRef = useRef<{ cancelled: boolean; episodeId: string } | null>(null);
  const [task, setTask] = useState<(NonNullable<MediaEpisode['subtitleProgress']> & {
    episodeId: string; active: boolean;
  }) | null>(null);
  const subtitleProgress = episode && task?.episodeId === episode.id
    ? task : episode?.subtitleProgress ? { ...episode.subtitleProgress, active: false } : null;
  const [preparingTrack, setPreparingTrack] = useState<string | null>(null);
  const preparingTrackRef = useRef<string | null>(null);
  preparingTrackRef.current = preparingTrack;
  const [trackTask, setTrackTask] = useState<{
    episodeId: string;
    active: boolean;
    done: number;
    total: number;
    failed: number;
    message: string;
  } | null>(null);
  const trackProgress = episode && trackTask?.episodeId === episode.id ? trackTask : null;
  const [toast, setToast] = useState<string | null>(null);
  const [wordSheet, setWordSheet] = useState<WordSheetState | null>(null);
  const [videoPlayer, setVideoPlayer] = useState<VideoPlayer | null>(null);
  const [restoredUiState, setRestoredUiState] = useState<SavedEpisodeUiState | null>(null);

  const engineRef = useRef<MiraaStudioEngine | null>(null);
  if (engineRef.current === null) engineRef.current = new MiraaStudioEngine();
  const engine = engineRef.current;

  const audioPlayerRef = useRef<AudioPlayer | null>(null);
  const videoPlayerRef = useRef<VideoPlayer | null>(null);
  const openSeqRef = useRef(0);
  const deferredMediaTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readerUiSnapshotGetterRef = useRef<(() => Partial<SavedEpisodeUiState>) | null>(null);
  const prefsRef = useRef<StudioPrefs>(prefs);
  const prefsLoadedRef = useRef(false);
  const episodeRef = useRef<MediaEpisode | null>(null);
  const episodesRef = useRef<EpisodeSummary[]>([]);
  episodesRef.current = episodes;
  const [localTrackReady, setLocalTrackReady] = useState(false);
  useEffect(() => {
    let current = true;
    setLocalTrackReady(false);
    if (episode && !episode.localUriOrUrl && !preparingTrack) {
      void engine.hasLocalTrack(episode).then(ok => { if (current) setLocalTrackReady(ok); })
        .catch(() => { if (current) setLocalTrackReady(false); });
    }
    return () => { current = false; };
  }, [episode, engine, preparingTrack, prefs.ai.ttsModel, prefs.ai.ttsVoice, prefs.ai.ttsStyle]);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const recorderState = useAudioRecorderState(recorder, 250);

  // ---------- 基础 ----------

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3600);
  }, []);

  const refreshEpisodes = useCallback(async () => {
    setEpisodes(await listEpisodeSummaries());
  }, []);

  const releasePlayers = useCallback(() => {
    if (deferredMediaTimerRef.current !== null) {
      clearTimeout(deferredMediaTimerRef.current);
      deferredMediaTimerRef.current = null;
    }
    engine.detachMediaClock();
    const audio = audioPlayerRef.current;
    audioPlayerRef.current = null;
    if (audio !== null) {
      try {
        audio.pause();
        audio.remove();
      } catch {
        // 已回收
      }
    }
    const video = videoPlayerRef.current;
    videoPlayerRef.current = null;
    if (video !== null) {
      try {
        video.pause();
        video.release();
      } catch {
        // 已回收
      }
    }
    setVideoPlayer(null);
  }, [engine]);

  const registerReaderUiSnapshotGetter = useCallback(
    (getter: (() => Partial<SavedEpisodeUiState>) | null) => {
      readerUiSnapshotGetterRef.current = getter;
    },
    []
  );

  const offerRelink = useCallback((ep: MediaEpisode, reopen: () => Promise<boolean>) => {
    parroAlert('本机缺少音视频文件',
      '字幕已保存。可选择本机的同一份原文件，或在两端开启「同步精听音视频」，先从原设备同步，再在本机同步。',
      [
        { text: '先看字幕', style: 'cancel' },
        { text: '关联本机文件', onPress: () => {
          void (async () => {
            try {
              const asset = await pickMediaAsset();
              if (!asset) return;
              const name = ep.localUriOrUrl.split('/').pop() ?? '';
              if (!/^media_[a-z0-9_-]+\.[a-z0-9]+$/i.test(name)) throw new Error('无法定位原文件，请重新导入');
              const dest = new File(getMediaDir(), name);
              if (!dest.exists) {
                const duration = await probeDurationMs(asset.uri, ep.mediaType);
                if (!duration || (ep.durationMs && Math.abs(duration - ep.durationMs) > 1500)) {
                  throw new Error('无法确认时长一致，请选择生成这些字幕时的原文件');
                }
                await new File(asset.uri).copy(dest);
              }
              if (episodeRef.current?.id === ep.id) await reopen();
              showToast('已重新关联本机文件');
            } catch (error) {
              showToast(error instanceof Error ? error.message : '关联失败');
            }
          })();
        } },
      ]);
  }, [showToast]);

  const openEpisode = useCallback(
    async function open(id: string): Promise<boolean> {
      const seq = ++openSeqRef.current;
      const summary = episodesRef.current.find((item) => item.id === id);
      const cachedEp = episodeMemCache.get(id);
      let ep: MediaEpisode | null = null;
      if (cachedEp && (!summary || cachedEp.updatedAt === summary.updatedAt)) {
        ep = cachedEp;
      } else {
        ep = await loadEpisode(id);
        if (ep) rememberEpisodeInCache(ep);
      }
      if (seq !== openSeqRef.current) return false;
      if (ep === null) {
        showToast('文章数据不存在或已损坏');
        await refreshEpisodes();
        return false;
      }
      releasePlayers();
      const restoredPos = await loadSavedEpisodePosition(ep.id);
      if (seq !== openSeqRef.current) return false;

      engine.loadEpisode(ep, prefsRef.current, restoredPos ?? undefined);
      engine.setLoopMode(restoredPos?.loopMode ?? 'off');
      episodeRef.current = ep;
      setRestoredUiState(restoredPos);
      setEpisode(ep);
      setEcho(INITIAL_ECHO_STATE);
      setWordSheet(null);

      // 延迟读取跟读历史，避免阻塞进场首帧与卡片放大动画
      void loadEchoRecords(ep.id)
        .then((recs) => {
          if (seq === openSeqRef.current && episodeRef.current?.id === ep.id) {
            setAllEchoRecords(recs);
          }
        })
        .catch(() => undefined);

      if (ep.localUriOrUrl.length > 0) {
        if (isMissingStudioMedia(ep.localUriOrUrl)) {
          offerRelink(ep, () => open(ep.id));
          return true;
        }
        // 延后约 1 帧再初始化原生视频/音频播放器，让卡片放大过渡与虚拟化首屏零卡顿先出画面
        const attachMedia = () => {
          if (seq !== openSeqRef.current || episodeRef.current?.id !== ep.id) return;
          if (ep.mediaType === 'video') {
            const player = createVideoPlayer(ep.localUriOrUrl);
            player.loop = false;
            videoPlayerRef.current = player;
            setVideoPlayer(player);
            const clock = videoClockOf(player);
            engine.attachMediaClock(clock);
            if (restoredPos && restoredPos.positionMs > 0) {
              clock.seek(restoredPos.positionMs);
            }
          } else {
            const player = createAudioPlayer({ uri: ep.localUriOrUrl }, { updateInterval: 60 });
            audioPlayerRef.current = player;
            const clock = audioClockOf(player);
            engine.attachMediaClock(clock);
            if (restoredPos && restoredPos.positionMs > 0) {
              clock.seek(restoredPos.positionMs);
            }
          }
        };
        deferredMediaTimerRef.current = setTimeout(() => {
          deferredMediaTimerRef.current = null;
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(attachMedia);
          } else {
            attachMedia();
          }
        }, 70);
      }
      return true;
    },
    [engine, refreshEpisodes, releasePlayers, showToast, offerRelink]
  );

  const persistCurrentEpisodePosition = useCallback(() => {
    const ep = episodeRef.current;
    if (!ep) return;
    const snap = engine.getSnapshot();
    const uiExtra = readerUiSnapshotGetterRef.current?.() ?? {};
    const isFinished = snap.status === 'finished';
    saveEpisodeUiState(ep.id, {
      ...uiExtra,
      activeCueIndex: isFinished ? 0 : snap.activeCueIndex,
      positionMs: isFinished ? 0 : snap.positionMs,
      topVisibleCueIndex: isFinished ? 0 : uiExtra.topVisibleCueIndex,
      scrollOffsetY: isFinished ? 0 : uiExtra.scrollOffsetY,
    });
  }, [engine]);

  const closeEpisode = useCallback(() => {
    openSeqRef.current += 1;
    // 加载中途返回时只取消本次读取，不刷新列表或重置正在显示的封面。
    if (!episodeRef.current) return;
    persistCurrentEpisodePosition();
    engine.stopAllSound();
    releasePlayers();
    episodeRef.current = null;
    setRestoredUiState(null);
    setEpisode(null);
    setEcho(INITIAL_ECHO_STATE);
    setWordSheet(null);
    void refreshEpisodes();
  }, [engine, persistCurrentEpisodePosition, refreshEpisodes, releasePlayers]);

  const unifiedAiSettings = useAiCoachSettingsStore((s) => s.settings);

  // ---------- 生命周期 ----------

  useEffect(() => {
    const unsubscribe = engine.subscribe((snap) => {
      setSnapshot(snap);
      if (snap.status === 'paused' || snap.status === 'finished') {
        const ep = episodeRef.current;
        if (ep) {
          const uiExtra = readerUiSnapshotGetterRef.current?.() ?? {};
          const isFinished = snap.status === 'finished';
          saveEpisodeUiState(ep.id, {
            ...uiExtra,
            activeCueIndex: isFinished ? 0 : snap.activeCueIndex,
            positionMs: isFinished ? 0 : snap.positionMs,
            topVisibleCueIndex: isFinished ? 0 : uiExtra.topVisibleCueIndex,
            scrollOffsetY: isFinished ? 0 : uiExtra.scrollOffsetY,
          });
        }
      }
    });
    const unsubBg = eventBus.on('app:will-background', () => {
      persistCurrentEpisodePosition();
    });
    void (async () => {
      const [stored, globalAi] = await Promise.all([
        loadStudioPrefs(),
        loadAiCoachSettings(),
        ensureProgressMapLoaded(),
      ]);
      const merged: StudioPrefs = {
        ...stored,
        ai: {
          baseUrl: globalAi.baseUrl.trim() || stored.ai.baseUrl,
          apiKey: globalAi.apiKey.trim() || stored.ai.apiKey,
          ocrModel: globalAi.visionModel.trim() || globalAi.model.trim() || stored.ai.ocrModel,
          ttsModel: globalAi.ttsModel.trim() || stored.ai.ttsModel,
          ttsVoice: globalAi.ttsVoice.trim() || stored.ai.ttsVoice,
          ttsStyle: globalAi.ttsStyle ?? stored.ai.ttsStyle ?? 'natural',
          remoteTtsEnabled: globalAi.remoteTtsEnabled,
        },
      };
      prefsRef.current = merged;
      prefsLoadedRef.current = true;
      setPrefs(merged);
      engine.setPrefs(merged);
      await refreshEpisodes();
    })();
    return () => {
      openSeqRef.current += 1;
      persistCurrentEpisodePosition();
      unsubscribe();
      unsubBg();
      if (subtitleSignalRef.current) subtitleSignalRef.current.cancelled = true;
      engine.stopAllSound();
      engine.dispose();
      releasePlayers();
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 全局统一 AI 设置变更时，实时同步至 Miraa 引擎（无需第二处重复填 Key）
  useEffect(() => {
    if (!prefsLoadedRef.current) return;
    const syncedAi: AiApiConfig = {
      baseUrl: unifiedAiSettings.baseUrl.trim(),
      apiKey: unifiedAiSettings.apiKey.trim(),
      ocrModel: unifiedAiSettings.visionModel.trim() || unifiedAiSettings.model.trim(),
      ttsModel: unifiedAiSettings.ttsModel.trim(),
      ttsVoice: unifiedAiSettings.ttsVoice.trim(),
      ttsStyle: unifiedAiSettings.ttsStyle ?? 'natural',
      remoteTtsEnabled: unifiedAiSettings.remoteTtsEnabled,
    };
    setPrefs((previous) => {
      const next: StudioPrefs = { ...previous, ai: syncedAi };
      prefsRef.current = next;
      engine.setPrefs(next);
      return next;
    });
  }, [engine, unifiedAiSettings]);

  const updatePrefs = useCallback(
    (patch: Partial<StudioPrefs>) => {
      setPrefs((previous) => {
        const next: StudioPrefs = { ...previous, ...patch };
        prefsRef.current = next;
        engine.setPrefs(next);
        if (prefsLoadedRef.current) void saveStudioPrefs(next);
        return next;
      });
    },
    [engine]
  );

  const setMode = useCallback(
    (mode: StudioMode) => {
      if (mode === 'read') engine.pause();
      updatePrefs({ mode });
    },
    [engine, updatePrefs]
  );

  const toggleTranslation = useCallback(() => {
    updatePrefs({ showTranslation: !prefsRef.current.showTranslation });
  }, [updatePrefs]);

  const setRate = useCallback(
    (rate: number) => {
      updatePrefs({ rate });
    },
    [updatePrefs]
  );

  const updateAiConfig = useCallback(
    (patch: Partial<AiApiConfig>) => {
      updatePrefs({ ai: { ...prefsRef.current.ai, ...patch } });
    },
    [updatePrefs]
  );

  // ---------- 导入 ----------

  const runImport = useCallback(
    async (
      flow: (onProgress: (message: string) => void) => Promise<{ episode: MediaEpisode; warning: string | null } | null>
    ) => {
      try {
        setImporting('选择文件…');
        const outcome = await flow((message) => setImporting(message));
        if (outcome !== null) {
          await refreshEpisodes();
          await openEpisode(outcome.episode.id);
          if (outcome.warning !== null) showToast(outcome.warning);
          else showToast('导入完成：' + outcome.episode.cues.length + ' 句');
        }
      } catch (error: unknown) {
        showToast(error instanceof Error ? error.message : String(error));
      } finally {
        setImporting(null);
      }
    },
    [openEpisode, refreshEpisodes, showToast]
  );

  const generateAiSubtitlesForEpisode = useCallback(
    async (targetEpisode?: MediaEpisode) => {
      const ep = targetEpisode ?? episodeRef.current;
      if (ep === null || ep.localUriOrUrl.length === 0) {
        showToast('当前素材没有本地音视频文件');
        return;
      }
      if (subtitleSignalRef.current) {
        showToast('已有字幕任务正在进行，请稍后再试');
        return;
      }
      if (isMissingStudioMedia(ep.localUriOrUrl)) {
        offerRelink(ep, () => openEpisode(ep.id));
        return;
      }
      const signal = { cancelled: false, episodeId: ep.id };
      subtitleSignalRef.current = signal;
      let progress = { done: ep.cues.length, total: ep.subtitleProgress?.total ?? 0,
        failed: 0, message: '准备提取音轨…' };
      const publish = (message: string, active = true) => {
        if (signal.cancelled) return;
        progress = { ...progress, message };
        setGeneratingSubtitles(active ? message : null);
        setTask({ ...progress, episodeId: ep.id, active });
      };
      publish(progress.message);

      try {
        let incomplete = '';
        const finalCues = await generateAiSubtitlesWithLocalVad({
          onIncomplete: (count, reason) => {
            incomplete = `有 ${count} 段未完成。\n${reason}`;
          },
          mediaUri: ep.localUriOrUrl,
          previousCues: ep.cues,
          onCount: (done, total, failed) => { progress = { ...progress, done, total, failed }; },
          fallbackAiConfig: prefsRef.current.ai,
          signal,
          onProgress: publish,
          onPartialCues: async (partialCues) => {
            if (signal.cancelled) return;
            const latestBase = episodeRef.current?.id === ep.id ? episodeRef.current : await loadEpisode(ep.id);
            if (!latestBase || signal.cancelled) return;
            const saved = await saveEpisode({ ...latestBase, cues: partialCues, subtitleProgress: progress });
            if (!signal.cancelled && episodeRef.current?.id === ep.id) {
              episodeRef.current = saved;
              setEpisode(saved);
              engine.updateEpisode(saved);
            }
          },
        });
        if (!signal.cancelled && finalCues.length > 0) {
          await refreshEpisodes();
          const missingZh = finalCues.filter(cue => !cue.zhText).length;
          const summary = `已生成 ${finalCues.length} 句字幕`;
          if (incomplete) parroAlert(summary, incomplete);
          else if (missingZh) showToast(`${summary}，其中 ${missingZh} 句暂无中文翻译`);
          else showToast(`已生成 ${finalCues.length} 句双语字幕`);
        }
      } catch (error: unknown) {
        if (!signal.cancelled) {
          const reason = error instanceof Error ? error.message : String(error);
          progress.failed = Math.max(1, progress.total - progress.done);
          publish(reason, false);
          parroAlert('生成字幕失败', reason);
        }
      } finally {
        if (subtitleSignalRef.current === signal) {
          subtitleSignalRef.current = null;
          publish(progress.message, false);
        }
      }
    },
    [engine, refreshEpisodes, showToast, offerRelink, openEpisode]
  );

  const importMedia = useCallback(() => {
    void (async () => {
      try {
        const asset = await pickMediaAsset();
        if (!asset) return;
        setPendingImport({
          kind: 'media',
          asset,
          defaultTitle: defaultTitleFromAssetName(asset.name),
        });
      } catch (error: unknown) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    })();
  }, [showToast]);

  const importDocument = useCallback(() => {
    void (async () => {
      try {
        const asset = await pickDocumentAsset();
        if (!asset) return;
        setPendingImport({
          kind: 'doc',
          asset,
          defaultTitle: defaultTitleFromAssetName(asset.name),
        });
      } catch (error: unknown) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    })();
  }, [showToast]);

  const cancelPendingImport = useCallback(() => {
    setPendingImport(null);
  }, []);

  const confirmPendingImport = useCallback(
    async (params: { title: string; subtitleMode?: MediaSubtitleImportMode }) => {
      const pending = pendingImport;
      if (!pending) return;
      setPendingImport(null);

      let importedEp: MediaEpisode | null = null;
      const wantAiVad = pending.kind === 'media' && params.subtitleMode === 'ai_vad';

      await runImport(async (onProgress) => {
        if (pending.kind === 'media') {
          const out = await finalizeMediaImport(pending.asset, {
            customTitle: params.title,
            subtitleMode: params.subtitleMode ?? 'ai_vad',
            onProgress,
          });
          importedEp = out.episode;
          return out;
        }
        const out = await finalizeDocumentImport(pending.asset, {
          customTitle: params.title,
          onProgress,
          aiCfg: prefsRef.current.ai,
        });
        importedEp = out.episode;
        return out;
      });

      if (wantAiVad && importedEp !== null) {
        void generateAiSubtitlesForEpisode(importedEp);
      }
    },
    [generateAiSubtitlesForEpisode, pendingImport, runImport]
  );

  const renameEpisode = useCallback(
    async (id: string, newTitle: string) => {
      const trimmed = newTitle.trim();
      if (!trimmed) {
        showToast('请输入有效的素材名称');
        return;
      }
      const updated = await renameEpisodeData(id, trimmed);
      if (updated) {
        rememberEpisodeInCache(updated);
        await refreshEpisodes();
        if (episodeRef.current?.id === id) {
          episodeRef.current = updated;
          setEpisode(updated);
        }
        showToast('名称已修改');
      }
    },
    [refreshEpisodes, showToast]
  );

  const importImageOcr = useCallback(() => {
    void runImport((onProgress) => importImageOcrFlow(prefsRef.current.ai, onProgress));
  }, [runImport]);

  const importText = useCallback(
    (title: string, rawText: string) => {
      void runImport(async () => importPastedText(title, rawText));
    },
    [runImport]
  );

  const attachText = useCallback(
    async (rawText: string) => {
      const ep = episodeRef.current;
      if (ep === null) return;
      try {
        if (subtitleSignalRef.current?.episodeId === ep.id) {
          showToast('请等待字幕任务结束后再更换正文');
          return;
        }
        const updated = await attachTextToEpisode(ep, rawText);
        rememberEpisodeInCache(updated);
        episodeRef.current = updated;
        setEpisode(updated);
        engine.updateEpisode(updated);
        showToast('正文已挂载：' + updated.cues.length + ' 句');
      } catch (error: unknown) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    },
    [engine, showToast]
  );

  const updateEpisodeCues = useCallback(
    async (nextCues: SubtitleCue[]) => {
      const ep = episodeRef.current;
      if (ep === null) return;
      const updated = await saveEpisode({ ...ep, cues: nextCues });
      rememberEpisodeInCache(updated);
      episodeRef.current = updated;
      setEpisode(updated);
      engine.updateEpisode(updated);
    },
    [engine]
  );

  /** 一次性生成并永久保存本篇全部本地音轨 + 词级时间戳校准（保存后不再重复生成；云端不可用时 Android 支持一键本机离线合成） */
  const runPrepareLocalAudioTrack = useCallback(async (preferredSource: 'cloud' | 'local_offline' = 'cloud') => {
    const ep = episodeRef.current;
    if (ep === null || ep.cues.length === 0 || preparingTrackRef.current !== null) return;
    // 每次点击「生成」前拉取最新统一 AI 配置，避免刚改完 API Key/TTS 音色未生效
    const latestAi = await loadAiCoachSettings();
    const candidateAi: AiApiConfig = {
      ...prefsRef.current.ai,
      baseUrl: latestAi.baseUrl.trim() || prefsRef.current.ai.baseUrl,
      apiKey: latestAi.apiKey.trim() || prefsRef.current.ai.apiKey,
      ocrModel: latestAi.visionModel.trim() || latestAi.model.trim() || prefsRef.current.ai.ocrModel,
      ttsModel: latestAi.ttsModel.trim() || prefsRef.current.ai.ttsModel,
      ttsVoice: latestAi.ttsVoice.trim() || prefsRef.current.ai.ttsVoice,
      ttsStyle: latestAi.ttsStyle ?? prefsRef.current.ai.ttsStyle ?? 'natural',
      remoteTtsEnabled: prefsRef.current.ai.remoteTtsEnabled,
    };

    const useOfflineNative = preferredSource === 'local_offline';
    const canOfferOfflineNative = hasNativeOfflineTtsSynthesizer();

    if (!useOfflineNative) {
      // 能力预检：若当前服务商不支持云端 TTS 或未配置 Key，不再强行发 404 请求；Android 端提供一键本机离线合成
      const ttsCap = getRemoteTtsCapability(candidateAi);
      if (!ttsCap.supported) {
        const reason = ttsCap.reason ?? '当前 AI 服务商不支持云端音轨合成，请更换支持云端 TTS 的服务商。';
        setTrackTask({
          episodeId: ep.id,
          active: false,
          done: 0,
          total: ep.cues.length,
          failed: ep.cues.length,
          message: reason,
        });
        if (canOfferOfflineNative) {
          parroAlert('当前接口不支持云端 TTS', reason, [
            { text: '取消', style: 'cancel' },
            {
              text: '使用本机离线合成',
              onPress: () => {
                void runPrepareLocalAudioTrack('local_offline');
              },
            },
          ]);
        } else {
          parroAlert('无法生成云端音轨', reason);
        }
        return;
      }
    }

    const freshPrefs: StudioPrefs = {
      ...prefsRef.current,
      ai: {
        ...candidateAi,
        remoteTtsEnabled: true,
      },
    };
    prefsRef.current = freshPrefs;
    setPrefs(freshPrefs);
    engine.setPrefs(freshPrefs);

    const total = ep.cues.length;
    const initMsg = `${useOfflineNative ? '正在本机离线合成音轨' : '正在生成本地音轨'} 0/${total} 句…`;
    preparingTrackRef.current = initMsg;
    setPreparingTrack(initMsg);
    setTrackTask({
      episodeId: ep.id,
      active: true,
      done: 0,
      total,
      failed: 0,
      message: `${useOfflineNative ? '正在本机离线合成音轨' : '正在生成本地音轨'} 0 / ${total} 句…`,
    });
    try {
      const accent = useAppStore.getState().settings.accent;
      const res = await engine.prepareAndAlignAllCues(
        (info) => {
          preparingTrackRef.current = info.message;
          setPreparingTrack(info.message);
          setTrackTask({
            episodeId: ep.id,
            active: true,
            done: info.done,
            total: info.total,
            failed: info.failed,
            message: info.message,
          });
        },
        {
          source: useOfflineNative ? 'local_offline' : 'cloud',
          accent,
        }
      );
      if (res && res.cues.length > 0) {
        const latest = episodeRef.current;
        if (!latest || latest.id !== ep.id || latest.cues.length !== ep.cues.length ||
            latest.cues.some((c,i) => c.id !== ep.cues[i].id)) return;
        const updated = await saveEpisode({ ...latest, cues: latest.cues.map((c,i) =>
          ({ ...c, wordTokens: res.cues[i].wordTokens })) });
        rememberEpisodeInCache(updated);
        if (episodeRef.current?.id !== ep.id) return;
        episodeRef.current = updated;
        setEpisode(updated);
        engine.updateEpisode(updated);
        const doneMsg =
          res.failed === 0
            ? useOfflineNative
              ? '本机离线音轨已永久保存并完成同步校准！'
              : '本地音轨已永久保存并完成同步校准！'
            : `已保存 ${res.done}/${total} 句，${res.failed} 句失败（点右上圆环可重试）`;
        setTrackTask({
          episodeId: ep.id,
          active: false,
          done: res.done,
          total,
          failed: res.failed,
          message:
            res.failed === 0
              ? '本地音轨已永久缓存，词级时间轴已对齐。'
              : `已成功 ${res.done} / ${total} 句，失败 ${res.failed} 句：${res.lastError ?? '请检查网络或 TTS 模型'}`,
        });
        showToast(doneMsg);
      }
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      setTrackTask({
        episodeId: ep.id,
        active: false,
        done: 0,
        total,
        failed: total,
        message: `生成失败：${errMsg}`,
      });
      preparingTrackRef.current = null;
      setPreparingTrack(null);
      if (episodeRef.current?.id === ep.id) {
        if (!useOfflineNative && canOfferOfflineNative) {
          parroAlert('云端音轨生成失败', errMsg, [
            { text: '知道了', style: 'cancel' },
            {
              text: '改用本机离线合成',
              onPress: () => {
                void runPrepareLocalAudioTrack('local_offline');
              },
            },
          ]);
        } else {
          parroAlert('音轨生成失败', errMsg);
        }
      }
      return;
    } finally {
      preparingTrackRef.current = null;
      setPreparingTrack(null);
    }
  }, [engine, showToast]);

  const prepareLocalAudioTrack = useCallback(
    () => runPrepareLocalAudioTrack('cloud'),
    [runPrepareLocalAudioTrack]
  );

  const prepareOfflineLocalAudioTrack = useCallback(
    () => runPrepareLocalAudioTrack('local_offline'),
    [runPrepareLocalAudioTrack]
  );

  const removeEpisode = useCallback(
    (id: string) => {
      parroAlert('删除该素材？', '媒体文件、双语字幕与跟读记录都会移除（不影响已加入词本的生词）。', [
        { text: '取消', style: 'cancel' },
        {
          text: '删除素材',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              if (subtitleSignalRef.current?.episodeId === id) {
                subtitleSignalRef.current.cancelled = true;
                subtitleSignalRef.current = null;
                setGeneratingSubtitles(null);
                setTask(null);
              }
              if (episodeRef.current?.id === id) closeEpisode();
              episodeMemCache.delete(id);
              await deleteEpisodeData(id);
              await refreshEpisodes();
              showToast('已删除');
            })();
          },
        },
      ]);
    },
    [closeEpisode, refreshEpisodes, showToast]
  );

  // ---------- 播放门面 ----------

  const togglePlay = useCallback(() => {
    if (engine.getSnapshot().status === 'playing') engine.pause();
    else engine.play();
  }, [engine]);

  const seekToTime = useCallback((ms: number) => engine.seekToTime(ms), [engine]);
  const syncVideoPlayer = useCallback((playing: boolean) => engine.syncVideoPlayer(playing), [engine]);
  const seekToCue = useCallback((index: number) => engine.seekToCue(index), [engine]);
  const seekToWord = useCallback(
    (cueIndex: number, tokenIndex: number, autoPlay?: boolean) =>
      engine.seekToWord(cueIndex, tokenIndex, autoPlay),
    [engine]
  );
  const setLoopMode = useCallback((mode: StudioLoopMode) => engine.setLoopMode(mode), [engine]);
  const nextCue = useCallback(() => engine.nextCue(), [engine]);
  const prevCue = useCallback(() => engine.prevCue(), [engine]);

  // ---------- 查词 + 明日必背 ----------

  const lookupWord = useCallback(
    (word: string, cue: SubtitleCue) => {
      setWordSheet({
        word,
        cueEn: cue.enText,
        cueZh: cue.zhText ?? null,
        entry: null,
        loading: true,
      });
      void (async () => {
        try {
          const result = await lookupDictionaryEntry(word);
          setWordSheet((previous) =>
            previous !== null && previous.word === word
              ? { ...previous, entry: result.entry, loading: false }
              : previous
          );
        } catch (error: unknown) {
          setWordSheet((previous) =>
            previous !== null && previous.word === word ? { ...previous, loading: false } : previous
          );
          showToast('查词失败：' + (error instanceof Error ? error.message : String(error)));
        }
      })();
    },
    [showToast]
  );

  const closeWordSheet = useCallback(() => setWordSheet(null), []);

  const speakSheetWord = useCallback(() => {
    if (wordSheet !== null) void audioService.speakWord(wordSheet.word, prefsRef.current.accent);
  }, [wordSheet]);

  const addSheetWordToTomorrow = useCallback(() => {
    if (wordSheet === null) return;
    const sheet = wordSheet;
    void (async () => {
      try {
        const targetDate = tomorrowKey();
        const wordInput = sheet.entry !== null ? entryToWordObject(sheet.entry) : sheet.word;
        const added = await addExtraWordForDate(
          wordInput,
          targetDate,
          'miraa_subtitle',
          sheet.cueEn,
          sheet.cueZh ?? undefined
        );
        await eventBus.emit('word:addedToExtraTomorrow', {
          wordId: added.wordId,
          targetDate,
          source: 'miraa_subtitle',
        });
        void useAppStore.getState().refreshTomorrowExtraCount();
        showToast('「' + sheet.word + '」已加入明日额外单词');
        setWordSheet(null);
      } catch (error: unknown) {
        showToast('加入失败：' + (error instanceof Error ? error.message : String(error)));
      }
    })();
  }, [wordSheet, showToast]);

  // ---------- Echo 回声法四步 ----------

  const openEcho = useCallback(
    async (cueIndex: number) => {
      const ep = episodeRef.current;
      if (ep === null) return;
      const cue = ep.cues[cueIndex];
      if (cue === undefined) return;
      engine.pause();
      const records = await loadEchoRecords(ep.id);
      setAllEchoRecords(records);
      const cueRecords = records.filter((record) => record.cueId === cue.id);
      setEcho({
        cueId: cue.id,
        cueIndex,
        step: 0,
        isRecording: false,
        recordingUri: cueRecords.length > 0 ? cueRecords[0].userRecordingUri : null,
        isComparing: false,
        records: cueRecords,
      });
    },
    [engine]
  );

  const closeEcho = useCallback(() => {
    engine.stopAllSound();
    setEcho(INITIAL_ECHO_STATE);
  }, [engine]);

  const echoListen = useCallback(() => {
    if (echo.cueIndex < 0) return;
    void engine.playCueOnce(echo.cueIndex);
  }, [engine, echo.cueIndex]);

  const echoGotoStep = useCallback((step: EchoStep) => {
    setEcho((previous) => ({ ...previous, step }));
  }, []);

  const echoStartRecording = useCallback(() => {
    void (async () => {
      const ep = episodeRef.current;
      if (ep === null || echo.cueId === null) return;
      try {
        engine.stopAllSound();
        const permission = await requestRecordingPermissionsAsync();
        if (!permission.granted) {
          showToast('需要麦克风权限才能跟读录音');
          return;
        }
        await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
        await recorder.prepareToRecordAsync(RecordingPresets.HIGH_QUALITY);
        recorder.record();
        setEcho((previous) => ({ ...previous, isRecording: true, step: 2 }));
      } catch (error: unknown) {
        showToast('录音启动失败：' + (error instanceof Error ? error.message : String(error)));
      }
    })();
  }, [engine, echo.cueId, recorder, showToast]);

  const echoStopRecording = useCallback(() => {
    void (async () => {
      const ep = episodeRef.current;
      if (ep === null || echo.cueId === null) return;
      try {
        await recorder.stop();
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
          interruptionMode: 'duckOthers',
        });
        const sourceUri = recorder.uri;
        if (sourceUri === null) {
          showToast('录音文件为空，请重试');
          setEcho((previous) => ({ ...previous, isRecording: false }));
          return;
        }
        const dest = echoRecordingFile(ep.id, echo.cueId);
        if (dest.exists) dest.delete();
        await new File(sourceUri).copy(dest);
        const record: EchoPracticeRecord = {
          cueId: echo.cueId,
          userRecordingUri: dest.uri,
          practicedAt: Date.now(),
        };
        const records = await upsertEchoRecord(ep.id, record);
        setAllEchoRecords(records);
        setEcho((previous) => ({
          ...previous,
          isRecording: false,
          recordingUri: dest.uri,
          step: 3,
          records: records.filter((item) => item.cueId === echo.cueId),
        }));
      } catch (error: unknown) {
        showToast('录音保存失败：' + (error instanceof Error ? error.message : String(error)));
        setEcho((previous) => ({ ...previous, isRecording: false }));
      }
    })();
  }, [echo.cueId, recorder, showToast]);

  const echoCompare = useCallback(() => {
    if (echo.cueIndex < 0) return;
    void (async () => {
      setEcho((previous) => ({ ...previous, isComparing: true }));
      try {
        const ok = await engine.playCueOnce(echo.cueIndex);
        if (ok && echo.recordingUri !== null) {
          await engine.playRecordingFile(echo.recordingUri);
        }
      } finally {
        setEcho((previous) => ({ ...previous, isComparing: false }));
      }
    })();
  }, [engine, echo.cueIndex, echo.recordingUri]);

  const echoPlayMine = useCallback(() => {
    if (echo.recordingUri !== null) void engine.playRecordingFile(echo.recordingUri);
  }, [engine, echo.recordingUri]);

  /** 自评打分：<80 播加油音，>=80 播炭炭奖励音（契约 EchoPracticeRecord.selfScore） */
  const echoScore = useCallback(
    (score: number) => {
      const ep = episodeRef.current;
      if (ep === null || echo.cueId === null || echo.recordingUri === null) return;
      void (async () => {
        const record: EchoPracticeRecord = {
          cueId: echo.cueId as string,
          userRecordingUri: echo.recordingUri as string,
          selfScore: score,
          practicedAt: Date.now(),
        };
        const records = await upsertEchoRecord(ep.id, record);
        setAllEchoRecords(records);
        setEcho((previous) => ({
          ...previous,
          records: records.filter((item) => item.cueId === echo.cueId),
        }));
        if (score >= 80) void audioService.playCorrect();
        else void audioService.playWrong();
        showToast(score >= 80 ? '很棒！继续保持' : '再听一遍原声，注意连读和节奏');
      })();
    },
    [echo.cueId, echo.recordingUri, showToast]
  );

  return {
    // 数据
    episodes,
    episode,
    prefs,
    snapshot,
    echo,
    allEchoRecords,
    importing,
    pendingImport,
    generatingSubtitles,
    subtitleProgress,
    trackProgress,
    localTrackReady,
    seekToTime,
    syncVideoPlayer,
    preparingTrack,
    toast,
    wordSheet,
    videoPlayer,
    restoredUiState,
    registerReaderUiSnapshotGetter,
    persistCurrentEpisodePosition,
    recorderState,
    // 偏好
    setMode,
    toggleTranslation,
    setRate,
    updateAiConfig,
    updatePrefs,
    // 导入 / 书库
    importMedia,
    importDocument,
    cancelPendingImport,
    confirmPendingImport,
    renameEpisode,
    generateAiSubtitlesForEpisode,
    importImageOcr,
    importText,
    attachText,
    updateEpisodeCues,
    prepareLocalAudioTrack,
    prepareOfflineLocalAudioTrack,
    openEpisode,
    closeEpisode,
    removeEpisode,
    refreshEpisodes,
    // 播放
    togglePlay,
    seekToCue,
    seekToWord,
    setLoopMode,
    nextCue,
    prevCue,
    // 查词
    lookupWord,
    closeWordSheet,
    speakSheetWord,
    addSheetWordToTomorrow,
    // Echo
    openEcho,
    closeEcho,
    echoListen,
    echoGotoStep,
    echoStartRecording,
    echoStopRecording,
    echoCompare,
    echoPlayMine,
    echoScore,
    showToast,
  };
}

export type MiraaStudioController = ReturnType<typeof useMiraaStudio>;
