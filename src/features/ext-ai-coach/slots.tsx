/**
 * 插件 · ext-ai-coach · slots.tsx
 * --------------------------------------------------------
 * 三个零侵入插槽：
 *   wordDetail.bottomSection -> AI 深度查词卡片（四个查词场景自动生效）
 *   home.quickActions        -> 「🎙️ AI 口语陪练」快捷入口
 *   settings.section         -> AI 模型配置 + 外部 Skill 导出 + 缓存管理
 */

import React from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useRouter } from 'expo-router';

import type { DailyTaskBundle, UserProficiencyProfile, Word } from '@core/contracts/types';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

import { AiCoachSettingsSection } from './AiCoachSettingsSection';
import { UniversalAiWordCard } from './UniversalAiWordCard';

export const AI_TUTOR_ROUTE = '/plugin/ai-tutor';

export interface AiWordDetailSectionProps {
  word: Word;
  profile: UserProficiencyProfile;
}

/**
 * 挂到 wordDetail.bottomSection。
 * 核心已把该插槽埋进：汉翻英闪卡背面 / 列表长按详情 / 内置词典面板 / Miraa 查词抽屉，
 * 所以这一个组件即可覆盖全 App 所有查词场景。
 */
export function AiWordDetailSection({ word, profile }: AiWordDetailSectionProps) {
  return <UniversalAiWordCard word={word} profile={profile} />;
}

/** 首页快捷入口（与随身听 / 随手查词典并排） */
export function AiTutorQuickAction(_props: { todayBundle: DailyTaskBundle | null }) {
  const theme = useAppTheme();
  const router = useRouter();

  return (
    <Pressable
      accessibilityRole="button"
      style={[styles.quickChip, { backgroundColor: theme.accentSoft }]}
      onPress={() => {
        router.push(AI_TUTOR_ROUTE);
      }}
    >
      <Text style={styles.quickIcon}>🎙️</Text>
      <Text style={[styles.quickText, { color: theme.accent }]}>AI 口语陪练</Text>
    </Pressable>
  );
}

/** 设置页扩展区 */
export function AiCoachSettingsSlot(_props: Record<string, never>) {
  return <AiCoachSettingsSection />;
}

const styles = StyleSheet.create({
  quickChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.pill,
    marginRight: spacing.sm,
    marginBottom: spacing.sm,
  },
  quickIcon: {
    fontSize: fontSize.body,
    marginRight: spacing.xs,
  },
  quickText: {
    fontSize: fontSize.small,
    fontWeight: '600',
  },
});
