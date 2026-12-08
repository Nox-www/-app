/**
 * 插件 · ext-walkman · 文件 ⑤ —— src/features/ext-walkman/slots.tsx
 * --------------------------------------------------------
 * 两个插槽入口（零侵入挂载）：
 *   home.quickActions       -> 「🎧 单词随身听」（播今日任务）
 *   studyList.headerToolbar -> 「🎧 本组随身听」（播当前 List）
 */

import React, { useCallback, useMemo } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useRouter } from 'expo-router';

import type { DailyTaskBundle, StudyList, Word } from '@core/contracts/types';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

const WALKMAN_ROUTE = '/plugin/walkman';

export function WalkmanQuickAction(_props: { todayBundle: DailyTaskBundle | null }) {
  const theme = useAppTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const open = useCallback(() => {
    router.push({ pathname: WALKMAN_ROUTE, params: { source: 'today' } });
  }, [router]);

  return (
    <Pressable onPress={open} style={styles.chip} accessibilityRole="button">
      <Text style={styles.chipIcon}>🎧</Text>
      <Text style={styles.chipText}>单词随身听</Text>
    </Pressable>
  );
}

export function WalkmanListToolbarItem({
  list,
}: {
  list: StudyList;
  words: Word[];
}) {
  const theme = useAppTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const open = useCallback(() => {
    router.push({ pathname: WALKMAN_ROUTE, params: { source: 'list', listId: list.id } });
  }, [router, list.id]);

  return (
    <Pressable onPress={open} style={styles.chip} accessibilityRole="button">
      <Text style={styles.chipIcon}>🎧</Text>
      <Text style={styles.chipText}>本组随身听</Text>
    </Pressable>
  );
}

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: theme.accentSoft,
      marginRight: spacing.sm,
      marginBottom: spacing.sm,
    },
    chipIcon: {
      fontSize: fontSize.body,
      marginRight: spacing.xs,
    },
    chipText: {
      color: theme.accent,
      fontSize: fontSize.small,
      fontWeight: '600',
    },
  });
}
