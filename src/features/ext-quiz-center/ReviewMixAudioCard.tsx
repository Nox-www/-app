/**
 * src/features/ext-quiz-center/ReviewMixAudioCard.tsx
 * --------------------------------------------------------
 * 定稿协议 v1.1 唯一精讲 / 错词串联音频播放器（review_mix.mp3）：
 *   - 按需从坚果云 `/VocabSync/audio/{quiz_id}/review_mix.mp3` 下载并永久缓存到本地
 *   - 播放走 expo-audio createAudioPlayer（原生） / HTMLAudioElement（Web），严禁 expo-av
 *   - 支持播放/暂停、重播、倍速切换（0.85x / 1.0x / 1.25x）与实时进度条
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { radius } from '@core/theme/theme';
import { hapticSelection } from '@core/ui';

import { loadGrokBotConfig } from './botWebhookSettings';
import {
  downloadAndCacheReviewMixAudio,
  getCachedReviewMixAudioUri,
} from './vocabSyncWebDav';

export interface ReviewMixAudioCardProps {
  quizId: string;
  audioPath: string;
}

const SPEED_STEPS = [1.0, 1.25, 0.85] as const;

function formatTimeSec(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function ReviewMixAudioCard({ quizId, audioPath }: ReviewMixAudioCardProps) {
  const theme = useAppTheme();

  const [localUri, setLocalUri] = useState<string | null>(() =>
    getCachedReviewMixAudioUri(quizId, audioPath)
  );
  const [downloading, setDownloading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [positionSec, setPositionSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [speedIdx, setSpeedIdx] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const playerRef = useRef<AudioPlayer | null>(null);
  const subRef = useRef<{ remove: () => void } | null>(null);
  const webAudioRef = useRef<HTMLAudioElement | null>(null);

  const releasePlayer = useCallback(() => {
    try {
      subRef.current?.remove();
    } catch {
      // ignore
    }
    subRef.current = null;
    if (playerRef.current) {
      try {
        playerRef.current.pause();
        playerRef.current.remove();
      } catch {
        // ignore
      }
      playerRef.current = null;
    }
    if (webAudioRef.current) {
      try {
        webAudioRef.current.pause();
        webAudioRef.current.src = '';
      } catch {
        // ignore
      }
      webAudioRef.current = null;
    }
  }, []);

  useEffect(() => {
    setLocalUri(getCachedReviewMixAudioUri(quizId, audioPath));
    setPlaying(false);
    setPositionSec(0);
    setDurationSec(0);
    setErrorMsg(null);
    releasePlayer();
    return () => {
      releasePlayer();
    };
  }, [audioPath, quizId, releasePlayer]);

  const applyRate = useCallback((rate: number) => {
    if (Platform.OS === 'web') {
      if (webAudioRef.current) webAudioRef.current.playbackRate = rate;
      return;
    }
    const p = playerRef.current;
    if (!p) return;
    try {
      p.shouldCorrectPitch = true;
      p.setPlaybackRate(rate, 'high');
    } catch {
      try {
        p.playbackRate = rate;
      } catch {
        // ignore
      }
    }
  }, []);

  const ensureLoadedPlayer = useCallback(
    async (uri: string): Promise<boolean> => {
      const rate = SPEED_STEPS[speedIdx];
      if (Platform.OS === 'web') {
        if (!webAudioRef.current) {
          const el = new Audio(uri);
          el.playbackRate = rate;
          el.ontimeupdate = () => {
            setPositionSec(el.currentTime || 0);
            if (Number.isFinite(el.duration) && el.duration > 0) {
              setDurationSec(el.duration);
            }
          };
          el.onloadedmetadata = () => {
            if (Number.isFinite(el.duration) && el.duration > 0) {
              setDurationSec(el.duration);
            }
          };
          el.onended = () => {
            setPlaying(false);
            setPositionSec(0);
          };
          el.onerror = () => {
            setPlaying(false);
            setErrorMsg('串讲音频播放失败，请稍后重试。');
          };
          webAudioRef.current = el;
        }
        return true;
      }

      if (!playerRef.current) {
        try {
          await setAudioModeAsync({
            playsInSilentMode: true,
            interruptionMode: 'duckOthers',
            shouldPlayInBackground: false,
          });
        } catch {
          // ignore
        }
        const player = createAudioPlayer({ uri });
        playerRef.current = player;
        subRef.current = player.addListener('playbackStatusUpdate', (st) => {
          setPlaying(Boolean(st.playing));
          if (typeof st.currentTime === 'number' && Number.isFinite(st.currentTime)) {
            setPositionSec(st.currentTime);
          }
          if (typeof st.duration === 'number' && Number.isFinite(st.duration) && st.duration > 0) {
            setDurationSec(st.duration);
          }
          if (st.didJustFinish) {
            setPlaying(false);
          }
        });
        applyRate(rate);
      }
      return true;
    },
    [applyRate, speedIdx]
  );

  const handleTogglePlay = useCallback(async () => {
    hapticSelection();
    setErrorMsg(null);

    if (playing) {
      if (Platform.OS === 'web') {
        webAudioRef.current?.pause();
        setPlaying(false);
      } else {
        playerRef.current?.pause();
        setPlaying(false);
      }
      return;
    }

    let uri = localUri;
    if (!uri) {
      setDownloading(true);
      try {
        const botCfg = await loadGrokBotConfig();
        uri = await downloadAndCacheReviewMixAudio(quizId, audioPath, {
          vocabSyncDir: botCfg.vocabSyncDir,
        });
        setLocalUri(uri);
      } catch (err: unknown) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        return;
      } finally {
        setDownloading(false);
      }
    }

    try {
      await ensureLoadedPlayer(uri);
      if (Platform.OS === 'web') {
        const el = webAudioRef.current;
        if (el) {
          if (durationSec > 0 && el.currentTime >= durationSec - 0.2) {
            el.currentTime = 0;
          }
          await el.play();
          setPlaying(true);
        }
      } else {
        const p = playerRef.current;
        if (p) {
          if (durationSec > 0 && positionSec >= durationSec - 0.25) {
            await p.seekTo(0);
          }
          applyRate(SPEED_STEPS[speedIdx]);
          p.play();
          setPlaying(true);
        }
      }
    } catch (err: unknown) {
      setPlaying(false);
      setErrorMsg(`播放失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [
    applyRate,
    audioPath,
    durationSec,
    ensureLoadedPlayer,
    localUri,
    playing,
    positionSec,
    quizId,
    speedIdx,
  ]);

  const handleReplay = useCallback(async () => {
    hapticSelection();
    if (!localUri) {
      await handleTogglePlay();
      return;
    }
    try {
      await ensureLoadedPlayer(localUri);
      if (Platform.OS === 'web' && webAudioRef.current) {
        webAudioRef.current.currentTime = 0;
        await webAudioRef.current.play();
        setPlaying(true);
      } else if (playerRef.current) {
        await playerRef.current.seekTo(0);
        applyRate(SPEED_STEPS[speedIdx]);
        playerRef.current.play();
        setPlaying(true);
      }
    } catch {
      // ignore
    }
  }, [applyRate, ensureLoadedPlayer, handleTogglePlay, localUri, speedIdx]);

  const handleCycleSpeed = useCallback(() => {
    hapticSelection();
    const nextIdx = (speedIdx + 1) % SPEED_STEPS.length;
    setSpeedIdx(nextIdx);
    applyRate(SPEED_STEPS[nextIdx]);
  }, [applyRate, speedIdx]);

  const progressRatio = durationSec > 0 ? Math.min(1, Math.max(0, positionSec / durationSec)) : 0;
  const rateLabel = `${SPEED_STEPS[speedIdx]}x`;

  return (
    <View
      style={[
        styles.wrap,
        { backgroundColor: theme.sunken, borderColor: theme.cardBorder },
      ]}
    >
      <View style={styles.topRow}>
        <Pressable
          disabled={downloading}
          onPress={() => void handleTogglePlay()}
          style={[
            styles.playBtn,
            { backgroundColor: theme.accent, opacity: downloading ? 0.7 : 1 },
          ]}
        >
          {downloading ? (
            <ActivityIndicator size="small" color={theme.onAccent} />
          ) : (
            <LineIcon
              name={playing ? 'pause' : 'play'}
              size={16}
              color={theme.onAccent}
              filled={!playing}
            />
          )}
        </Pressable>

        <View style={{ flex: 1, gap: 4 }}>
          <View style={styles.labelRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
              <LineIcon name="headphones" size={13} color={theme.accent} />
              <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '700' }}>
                错词精讲 / 串联音频
              </Text>
            </View>
            <Text style={{ color: theme.textTertiary, fontSize: 11, fontWeight: '600' }}>
              {downloading
                ? '拉取缓存中…'
                : durationSec > 0
                  ? `${formatTimeSec(positionSec)} / ${formatTimeSec(durationSec)}`
                  : localUri
                    ? '已缓存本地'
                    : '点击拉取播放'}
            </Text>
          </View>
          <View style={[styles.track, { backgroundColor: theme.card }]}>
            <View
              style={[
                styles.fill,
                { backgroundColor: theme.accent, width: `${Math.round(progressRatio * 100)}%` },
              ]}
            />
          </View>
        </View>

        <Pressable
          hitSlop={6}
          onPress={handleCycleSpeed}
          style={[styles.miniBtn, { backgroundColor: theme.card }]}
        >
          <Text style={{ color: theme.accent, fontSize: 11, fontWeight: '800' }}>{rateLabel}</Text>
        </Pressable>

        <Pressable
          hitSlop={6}
          onPress={() => void handleReplay()}
          style={[styles.miniBtn, { backgroundColor: theme.card }]}
        >
          <LineIcon name="rotate-ccw" size={13} color={theme.textSecondary} />
        </Pressable>
      </View>

      {errorMsg ? (
        <Text style={{ color: theme.danger, fontSize: 11.5, lineHeight: 16 }}>{errorMsg}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 11,
    gap: 8,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  playBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  track: {
    height: 5,
    borderRadius: 999,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
    borderRadius: 999,
  },
  miniBtn: {
    height: 28,
    minWidth: 34,
    paddingHorizontal: 7,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
