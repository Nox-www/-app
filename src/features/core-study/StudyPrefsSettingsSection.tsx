/**
 * 工单 #05 · 文件 ⑩  ——  src/features/core-study/StudyPrefsSettingsSection.tsx
 * --------------------------------------------------------
 * 背词手感设置区（供「我的 / 设置」页直接挂载）：
 *   - 点击单词文本：仅播放发音（默认，防误触） / 揭开遮挡
 *   - 汉→英闪卡翻到背面自动发音：开 / 关
 *
 * 状态全部落在 useStudyPrefsStore（plugin_kv 持久化 + 双机同步），
 * 设置页只需 <StudyPrefsSettingsSection /> 一行即可接入。
 */

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

import { useStudyPrefsStore } from './studyPrefs';

export interface StudyPrefsSettingsSectionProps {
  theme: AppTheme;
}

export function StudyPrefsSettingsSection({ theme }: StudyPrefsSettingsSectionProps) {
  const tapWordAction = useStudyPrefsStore((state) => state.tapWordAction);
  const setTapWordAction = useStudyPrefsStore((state) => state.setTapWordAction);
  const autoSpeakOnFlip = useStudyPrefsStore((state) => state.autoSpeakOnFlip);
  const setAutoSpeakOnFlip = useStudyPrefsStore((state) => state.setAutoSpeakOnFlip);

  return (
    <View style={styles.container}>
      <Text style={[styles.title, { color: theme.textPrimary }]}>背词手感</Text>

      <View style={styles.row}>
        <View style={styles.rowText}>
          <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>点击单词文本</Text>
          <Text style={[styles.rowHint, { color: theme.textTertiary }]}>
            默认只播放发音，绝不误改熟练度；小喇叭永远只发音。
          </Text>
        </View>
        <View style={[styles.segment, { backgroundColor: theme.sunken }]}>
          <Pressable
            style={[
              styles.segmentItem,
              tapWordAction === 'speak_only'
                ? { backgroundColor: theme.card, borderColor: theme.cardBorder }
                : styles.segmentItemIdle,
            ]}
            onPress={() => {
              setTapWordAction('speak_only');
            }}
          >
            <Text
              style={[
                styles.segmentText,
                { color: tapWordAction === 'speak_only' ? theme.textPrimary : theme.textSecondary },
              ]}
            >
              仅发音
            </Text>
          </Pressable>
          <Pressable
            style={[
              styles.segmentItem,
              tapWordAction === 'toggle_reveal'
                ? { backgroundColor: theme.card, borderColor: theme.cardBorder }
                : styles.segmentItemIdle,
            ]}
            onPress={() => {
              setTapWordAction('toggle_reveal');
            }}
          >
            <Text
              style={[
                styles.segmentText,
                {
                  color:
                    tapWordAction === 'toggle_reveal' ? theme.textPrimary : theme.textSecondary,
                },
              ]}
            >
              揭开遮挡
            </Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.row}>
        <View style={styles.rowText}>
          <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>闪卡翻面自动发音</Text>
          <Text style={[styles.rowHint, { color: theme.textTertiary }]}>
            汉→英卡片翻到背面时自动朗读英文。
          </Text>
        </View>
        <View style={[styles.segment, { backgroundColor: theme.sunken }]}>
          <Pressable
            style={[
              styles.segmentItem,
              autoSpeakOnFlip
                ? { backgroundColor: theme.card, borderColor: theme.cardBorder }
                : styles.segmentItemIdle,
            ]}
            onPress={() => {
              setAutoSpeakOnFlip(true);
            }}
          >
            <Text
              style={[
                styles.segmentText,
                { color: autoSpeakOnFlip ? theme.textPrimary : theme.textSecondary },
              ]}
            >
              开
            </Text>
          </Pressable>
          <Pressable
            style={[
              styles.segmentItem,
              !autoSpeakOnFlip
                ? { backgroundColor: theme.card, borderColor: theme.cardBorder }
                : styles.segmentItemIdle,
            ]}
            onPress={() => {
              setAutoSpeakOnFlip(false);
            }}
          >
            <Text
              style={[
                styles.segmentText,
                { color: !autoSpeakOnFlip ? theme.textPrimary : theme.textSecondary },
              ]}
            >
              关
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginTop: spacing.md },
  title: { fontSize: fontSize.subhead, fontWeight: '700', marginBottom: spacing.sm },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.sm,
  },
  rowText: { flexShrink: 1, marginRight: spacing.md, flex: 1 },
  rowTitle: { fontSize: fontSize.body },
  rowHint: { fontSize: fontSize.caption, marginTop: 2, lineHeight: 16 },
  segment: { flexDirection: 'row', borderRadius: radius.sm, padding: 3 },
  segmentItem: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.sm - 2,
    borderWidth: 1,
  },
  segmentItemIdle: { borderColor: 'transparent' },
  segmentText: { fontSize: fontSize.small },
});
