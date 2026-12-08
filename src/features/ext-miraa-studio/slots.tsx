/**
 * 插件 · ext-miraa-studio · 文件 ⑪ —— src/features/ext-miraa-studio/slots.tsx
 * --------------------------------------------------------
 * 零侵入插槽入口：
 *   home.quickActions -> 「🎬 Miraa精听」（全媒介导入 + 听读联动 + 回声跟读）
 */

import React, { useCallback, useMemo } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useRouter } from 'expo-router';

import type { DailyTaskBundle } from '@core/contracts/types';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

const MIRAA_ROUTE = '/plugin/miraa';

export function MiraaQuickAction(_props: { todayBundle: DailyTaskBundle | null }) {
  const theme = useAppTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const open = useCallback(() => {
    router.push(MIRAA_ROUTE);
  }, [router]);

  return (
    <Pressable onPress={open} style={styles.chip} accessibilityRole="button">
      <Text style={styles.chipIcon}>🎬</Text>
      <Text style={styles.chipText}>Miraa精听</Text>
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