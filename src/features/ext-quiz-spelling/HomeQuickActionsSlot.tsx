/**
 * 工单 #08 · 文件 ⑫  ——  src/features/ext-quiz-spelling/HomeQuickActionsSlot.tsx
 * --------------------------------------------------------
 * 挂载点：home.quickActions（首页快捷功能入口区）
 *
 * 只做两件事：
 *   1. 用今日任务包（DailyTaskBundle）算出「今天有多少词可以考」，让用户一眼知道值不值得点；
 *   2. 两个入口按钮，分别跳 /plugin/spelling-dictation 与 /plugin/choice-quiz（source = today）。
 *
 * 不写库、不改进度，纯只读展示 + 路由跳转，首页代码零改动。
 */

import React, { useCallback, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';

import { LineIcon } from '@core/components/LineIcon';
import type { DailyTaskBundle } from '@core/contracts/types';
import { summarizeBundle } from '@core/scheduler/DailyTaskService';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

export interface HomeQuickActionsSlotProps {
  todayBundle: DailyTaskBundle | null;
}

export function HomeQuickActionsSlot({ todayBundle }: HomeQuickActionsSlotProps) {
  const theme = useAppTheme();
  const router = useRouter();

  const stats = useMemo(
    () => (todayBundle !== null ? summarizeBundle(todayBundle) : null),
    [todayBundle]
  );
  const wordCount = stats !== null ? stats.totalWordCount : 0;

  const goSpelling = useCallback(() => {
    router.push({ pathname: '/study/quiz', params: { source: 'today', tab: 'spelling' } });
  }, [router]);

  const goChoice = useCallback(() => {
    router.push({ pathname: '/study/quiz', params: { source: 'today', tab: 'choice' } });
  }, [router]);

  const subtitle =
    wordCount > 0
      ? '今日可考 ' +
        String(wordCount) +
        ' 词（复习 ' +
        String(stats !== null ? stats.dueReviewWordCount : 0) +
        ' · 新学 ' +
        String(stats !== null ? stats.newWordCount : 0) +
        ' · 加餐 ' +
        String(stats !== null ? stats.extraWordCount : 0) +
        '）'
      : '今日任务为空，将自动从词库随机抽词开练';

  return (
    <View style={[styles.card, { width: '100%', backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
      <View style={styles.header}>
        <Text style={[styles.title, { color: theme.textPrimary }]}>拼写默写 & 英汉互选</Text>
        {wordCount > 0 ? (
          <View style={[styles.badge, { backgroundColor: theme.accentSoft }]}>
            <Text style={[styles.badgeText, { color: theme.accent }]}>{String(wordCount)}</Text>
          </View>
        ) : null}
      </View>
      <Text style={[styles.subtitle, { color: theme.textSecondary }]}>{subtitle}</Text>

      <View style={styles.row}>
        <Pressable
          style={({ pressed }) => [
            styles.entry,
            { backgroundColor: theme.accent, borderColor: theme.accent },
            pressed ? styles.pressed : null,
          ]}
          onPress={goSpelling}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
            <LineIcon name="edit-3" size={14} color={theme.onAccent} />
            <Text style={[styles.entryTitle, { color: theme.onAccent }]}>拼写默写</Text>
          </View>
          <Text style={[styles.entryHintOnAccent, { color: theme.onAccent }]}>
            音节拆分 · 错词重拼 · 手写笔
          </Text>
        </Pressable>

        <Pressable
          style={({ pressed }) => [
            styles.entry,
            { backgroundColor: theme.accentSoft, borderColor: theme.accent },
            pressed ? styles.pressed : null,
          ]}
          onPress={goChoice}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
            <LineIcon name="check-circle" size={14} color={theme.accent} />
            <Text style={[styles.entryTitle, { color: theme.accent }]}>英汉互选</Text>
          </View>
          <Text style={[styles.entryHint, { color: theme.textSecondary }]}>
            英译汉 · 汉译英 · 听音选义
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: spacing.lg,
    marginBottom: spacing.md,
  },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { fontSize: fontSize.subhead, fontWeight: '700' },
  badge: {
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 2,
    minWidth: 34,
    alignItems: 'center',
  },
  badgeText: { fontSize: fontSize.small, fontWeight: '700' },
  subtitle: { fontSize: fontSize.caption, lineHeight: 17, marginTop: spacing.xs + 2 },
  row: { flexDirection: 'row', marginTop: spacing.md },
  entry: {
    flex: 1,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    marginHorizontal: spacing.xs,
    minHeight: 68,
    justifyContent: 'center',
  },
  entryTitle: { fontSize: fontSize.body, fontWeight: '700' },
  entryHint: { fontSize: 10, marginTop: spacing.xs, lineHeight: 14 },
  entryHintOnAccent: { fontSize: 10, marginTop: spacing.xs, lineHeight: 14, opacity: 0.85 },
  pressed: { opacity: 0.8, transform: [{ scale: 0.99 }] },
});

export default HomeQuickActionsSlot;
