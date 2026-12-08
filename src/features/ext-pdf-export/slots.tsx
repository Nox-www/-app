/**
 * 插件 · ext-pdf-export · 文件 ④ —— src/features/ext-pdf-export/slots.tsx
 * --------------------------------------------------------
 * 插槽入口（零侵入挂载）：
 *   studyList.headerToolbar -> 「🖨 导出 PDF」（预选当前 List）
 */

import React, { useCallback, useMemo } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { useRouter } from 'expo-router';

import type { StudyList, Word } from '@core/contracts/types';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

const PDF_EXPORT_ROUTE = '/plugin/pdf-export';

export function PdfExportListToolbarItem({
  list,
}: {
  list: StudyList;
  words: Word[];
}) {
  const theme = useAppTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const open = useCallback(() => {
    router.push({ pathname: PDF_EXPORT_ROUTE, params: { source: 'list', listId: list.id } });
  }, [router, list.id]);

  return (
    <Pressable onPress={open} style={styles.chip} accessibilityRole="button">
      <Text style={styles.chipIcon}>🖨</Text>
      <Text style={styles.chipText}>导出 PDF</Text>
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
