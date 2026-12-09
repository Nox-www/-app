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
import { Alert } from 'react-native';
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
import { eventBus } from '@core/event-bus/EventBus';
import { addExtraWordForDate, tomorrowKey } from '@core/database/repositories';
import { useAppStore } from '@core/state/appStore';
import {
  loadAiCoachSettings,
  useAiCoachSettingsStore,
} from '@features/ext-ai-coach/aiSettings';
import {
  entryToWordObject,
  lookupDictionaryEntry,
  type DictEntry,
} from '@features/ext-dictionary';

import {
  MiraaStudioEngine,
  loadStudioPrefs,
  saveStudioPrefs,
  type StudioLoopMode,
} from './engine';
import {
  attachTextToEpisode,
  deleteEpisode as deleteEpisodeData,
  echoRecordingFile,
  importDocumentFlow,
  importImageOcrFlow,
  importMediaFlow,
  importPastedText,
  listEpisodeSummaries,
  loadEchoRecords,
  loadEpisode,
  saveEpisode,
  upsertEchoRecord,
} from './importer';
import {
  DEFAULT_STUDIO_PREFS,
  INITIAL_ECHO_STATE,
  INITIAL_SNAPSHOT,
  type AiApiConfig,
  type EchoState,
  type EchoStep,
  type EpisodeSummary,
  type MediaClock,
  type StudioMode,
  type StudioPrefs,
  type StudioSnapshot,
} from './types';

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

function confirmSubtitleDialog(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    Alert.alert('挂载字幕？', '是否为这段音视频选择 SRT / VTT 字幕文件？（也可稍后粘贴正文）', [
      { text: '暂不', style: 'cancel', onPress: () => resolve(false) },
      { text: '选择字幕', onPress: () => resolve(true) },
    ]);
  });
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
        player.playbackRate = rate;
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
  const [preparingTrack, setPreparingTrack] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [wordSheet, setWordSheet] = useState<WordSheetState | null>(null);
  const [videoPlayer, setVideoPlayer] = useState<VideoPlayer | null>(null);

  const engineRef = useRef<MiraaStudioEngine | null>(null);
  if (engineRef.current === null) engineRef.current = new MiraaStudioEngine();
  const engine = engineRef.current;

  const audioPlayerRef = useRef<AudioPlayer | null>(null);
  const videoPlayerRef = useRef<VideoPlayer | null>(null);
  const prefsRef = useRef<StudioPrefs>(prefs);
  const prefsLoadedRef = useRef(false);
  const episodeRef = useRef<MediaEpisode | null>(null);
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
      } catch {
        // 已回收
      }
    }
    setVideoPlayer(null);
  }, [engine]);

  const openEpisode = useCallback(
    async (id: string) => {
      const ep = await loadEpisode(id);
      if (ep === null) {
        showToast('文章数据不存在或已损坏');
        await refreshEpisodes();
        return;
      }
      releasePlayers();
      engine.loadEpisode(ep, prefsRef.current);
      episodeRef.current = ep;
      setEpisode(ep);
      setEcho(INITIAL_ECHO_STATE);
      setWordSheet(null);
      setAllEchoRecords(await loadEchoRecords(ep.id));

      if (ep.localUriOrUrl.length > 0) {
        if (ep.mediaType === 'video') {
          const player = createVideoPlayer(ep.localUriOrUrl);
          player.loop = false;
          videoPlayerRef.current = player;
          setVideoPlayer(player);
          engine.attachMediaClock(videoClockOf(player));
        } else {
          const player = createAudioPlayer({ uri: ep.localUriOrUrl }, { updateInterval: 100 });
          audioPlayerRef.current = player;
          engine.attachMediaClock(audioClockOf(player));
        }
      }
    },
    [engine, refreshEpisodes, releasePlayers, showToast]
  );

  const closeEpisode = useCallback(() => {
    engine.stopAllSound();
    releasePlayers();
    episodeRef.current = null;
    setEpisode(null);
    setEcho(INITIAL_ECHO_STATE);
    setWordSheet(null);
    void refreshEpisodes();
  }, [engine, refreshEpisodes, releasePlayers]);

  const unifiedAiSettings = useAiCoachSettingsStore((s) => s.settings);

  // ---------- 生命周期 ----------

  useEffect(() => {
    const unsubscribe = engine.subscribe(setSnapshot);
    void (async () => {
      const [stored, globalAi] = await Promise.all([
        loadStudioPrefs(),
        loadAiCoachSettings(),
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
      unsubscribe();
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

  const importMedia = useCallback(() => {
    void runImport((onProgress) =>
      importMediaFlow({ confirmSubtitle: confirmSubtitleDialog, onProgress })
    );
  }, [runImport]);

  const importDocument = useCallback(() => {
    void runImport((onProgress) => importDocumentFlow(onProgress, prefsRef.current.ai));
  }, [runImport]);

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
        const updated = await attachTextToEpisode(ep, rawText);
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
      episodeRef.current = updated;
      setEpisode(updated);
      engine.updateEpisode(updated);
    },
    [engine]
  );

  /** 一次性生成并永久保存本篇全部本地音轨 + 波形/ASR 词级校准（保存后不再重复生成） */
  const prepareLocalAudioTrack = useCallback(async () => {
    const ep = episodeRef.current;
    if (ep === null || ep.cues.length === 0 || preparingTrack !== null) return;
    setPreparingTrack('正在生成本地音轨并校准词级时间轴…');
    try {
      const alignedCues = await engine.prepareAndAlignAllCues((cur, total) => {
        setPreparingTrack(`生成并校准本地音轨 ${cur}/${total} 句…`);
      });
      if (alignedCues && alignedCues.length > 0) {
        const updated = await saveEpisode({ ...ep, cues: alignedCues });
        episodeRef.current = updated;
        setEpisode(updated);
        engine.updateEpisode(updated);
        showToast('本地音轨已永久保存并完成同步校准！');
      }
    } catch (error: unknown) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setPreparingTrack(null);
    }
  }, [engine, preparingTrack, showToast]);

  const removeEpisode = useCallback(
    (id: string) => {
      Alert.alert('删除本篇？', '媒体文件、正文与跟读记录都会移除（不影响已加入的生词）。', [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              if (episodeRef.current?.id === id) closeEpisode();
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
    preparingTrack,
    toast,
    wordSheet,
    videoPlayer,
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
    importImageOcr,
    importText,
    attachText,
    updateEpisodeCues,
    prepareLocalAudioTrack,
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