import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle } from 'react-native-svg';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';
import { Button, hapticSelection } from '@core/ui';
import { hasNativeOfflineTtsSynthesizer } from '../../../modules/parro-walkman';
import type { MiraaStudioController } from './useMiraaStudio';

const circumference = 2 * Math.PI * 15;

/** Opening or closing the status panel never starts or interrupts a job. */
export function ReaderProgress({
  studio,
  aligned,
  translating,
}: {
  studio: MiraaStudioController;
  aligned: boolean;
  translating: boolean;
}) {
  const theme = useAppTheme();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const { episode, preparingTrack, subtitleProgress, trackProgress } = studio;
  const canGenerate = useMemo(
    () => episode?.cues.every(cue => cue.id.startsWith('vad_')), [episode?.cues]
  );
  const missingZh = useMemo(
    () => episode?.cues.filter(cue => !cue.zhText?.trim()).length ?? 0, [episode?.cues]
  );
  if (!episode) return null;
  const media = !!episode.localUriOrUrl;
  const cues = episode.cues;
  if (media ? !canGenerate : !cues.length) return null;

  const progress = media ? subtitleProgress : trackProgress;
  const track = media ? null : preparingTrack?.match(/(\d+)\s*\/\s*(\d+)/);
  const done = progress?.done ?? Number(track?.[1] || 0);
  const total = progress?.total ?? Number(track?.[2] || 0);
  const failed = progress?.failed ?? 0;
  const active = media ? !!progress?.active : Boolean(preparingTrack || trackProgress?.active);
  const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const needsRetry =
    failed > 0 ||
    (media
      ? !active && total > 0 && (done < total || missingZh > 0)
      : !active && total > 0 && done < total);
  const finished = !active && (media ? total > 0 && done >= total && !needsRetry : aligned && !needsRetry);
  const color = needsRetry ? theme.warning : finished ? theme.success : theme.accent;
  const title = media ? 'AI 双语字幕' : '本地音轨';
  const message = media
    ? progress?.message || (cues.length ? '可检查并补齐缺少的字幕。' : '从音视频中识别语音，生成双语字幕。')
    : progress?.message || preparingTrack || (aligned ? '本地音轨已缓存，词级时间已对齐。' : '生成本地音轨，并校准逐词播放时间。');
  const action = !media
    ? failed > 0
      ? '重试生成音轨'
      : aligned ? '检查并补齐本地音轨' : '生成并校准音轨'
    : !cues.length
      ? '生成双语字幕'
      : failed
        ? '重试未完成片段'
        : missingZh
          ? '补齐字幕和翻译'
          : '检查并补齐字幕';

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title + '进度'}
        accessibilityValue={{ text: total ? `已处理 ${done} / ${total}，失败 ${failed}` : message }}
        hitSlop={4}
        onPress={() => { hapticSelection(); setOpen(true); }}
        style={({ pressed }) => [styles.ring, { opacity: pressed ? 0.65 : 1 }]}
      >
        <Svg width={36} height={36} style={StyleSheet.absoluteFill}>
          <Circle cx={18} cy={18} r={15} stroke={theme.cardBorder} strokeWidth={3} fill="none" />
          {(ratio > 0 || finished) && (
            <Circle
              cx={18} cy={18} r={15} stroke={color} strokeWidth={3} fill="none"
              strokeDasharray={[circumference, circumference]}
              strokeDashoffset={circumference * (1 - (finished ? 1 : ratio))}
              strokeLinecap="round" transform="rotate(-90 18 18)"
            />
          )}
        </Svg>
        {active && !total ? <ActivityIndicator size="small" color={color} />
          : active ? <Text maxFontSizeMultiplier={1.1} style={[styles.percent, { color }]}>{Math.floor(ratio * 100)}%</Text>
          : <LineIcon name={needsRetry ? 'alert-triangle' : finished ? 'check' : media ? 'zap' : 'headphones'} size={15} color={color} />}
      </Pressable>
      <Modal transparent statusBarTranslucent visible={open} onRequestClose={() => setOpen(false)} animationType="fade">
        <View style={[styles.overlay, { paddingTop: insets.top + 50, paddingBottom: insets.bottom + 12 }]}>
          <Pressable accessibilityLabel="关闭" style={StyleSheet.absoluteFill} onPress={() => setOpen(false)} />
          <ScrollView
            style={[styles.panel, floatingShadow(theme), { borderColor: theme.cardBorder, backgroundColor: theme.card }]}
            contentContainerStyle={styles.body}
          >
            <View style={styles.heading}>
              <Text style={[styles.title, { color: theme.textPrimary }]}>{title}</Text>
              {total > 0 && <Text style={{ color, fontWeight: '600' }}>{done} / {total}</Text>}
              <Pressable accessibilityRole="button" accessibilityLabel="关闭进度" hitSlop={8} onPress={() => setOpen(false)}>
                <LineIcon name="x" size={20} color={theme.textSecondary} />
              </Pressable>
            </View>
            {total > 0 && (
              <View style={[styles.track, { backgroundColor: theme.sunken }]}>
                <View style={[styles.track, { width: `${ratio * 100}%`, backgroundColor: color }]} />
              </View>
            )}
            <Text style={[styles.message, { color: theme.textPrimary }]}>{message}</Text>
            {media && !!cues.length && (
              <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                已保存 {cues.length} 句 · 已翻译 {cues.length - missingZh} 句
              </Text>
            )}
            {!active && (
              <View style={{ gap: 8 }}>
                <Button
                  size="sm" label={action} disabled={translating || (media && studio.generatingSubtitles !== null)}
                  onPress={() => {
                    if (media) setOpen(false);
                    if (media) void studio.generateAiSubtitlesForEpisode();
                    else void studio.prepareLocalAudioTrack();
                  }}
                />
                {!media && hasNativeOfflineTtsSynthesizer() ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    label="本机离线合成音轨（免费零报错）"
                    disabled={translating}
                    onPress={() => {
                      void studio.prepareOfflineLocalAudioTrack();
                    }}
                  />
                ) : null}
              </View>
            )}
          </ScrollView>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  ring: { height: 36, width: 36, alignItems: 'center', justifyContent: 'center' },
  percent: { fontSize: 9, fontWeight: '700', fontVariant: ['tabular-nums'] },
  overlay: { flex: 1, paddingHorizontal: 16, alignItems: 'flex-end', backgroundColor: 'rgba(12,24,36,0.18)' },
  panel: { width: '100%', maxWidth: 348, flexGrow: 0, borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth },
  body: { padding: 18, gap: 12 },
  heading: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { fontSize: 16, fontWeight: '700', flex: 1 },
  track: { height: 5, borderRadius: radius.pill },
  message: { fontSize: 14, lineHeight: 22 },
});
