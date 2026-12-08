/**
 * 工单 #08 · 文件 ⑬  ——  src/features/ext-quiz-spelling/StudyListToolbarSlot.tsx
 * --------------------------------------------------------
 * 挂载点：studyList.headerToolbar（List 顶部工具栏）
 *
 * 在核心背词页顶部塞两颗胶囊按钮：「本组默写」「本组互选」，
 * 带上 listId 跳到本插件的两个路由页 —— 核心背词页代码零改动。
 * 本组词数为 0 时不渲染（避免点了报错）。
 */

import React, { useCallback } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';

import type { StudyList, Word } from '@core/contracts/types';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

import { CHOICE_ROUTE_PATH, SPELLING_ROUTE_PATH } from './types';

export interface StudyListToolbarSlotProps {
  list: StudyList;
  words: Word[];
}

export function StudyListToolbarSlot({ list, words }: StudyListToolbarSlotProps) {
  const theme = useAppTheme();
  const router = useRouter();

  const count = words.length > 0 ? words.length : list.wordIds.length;

  const goSpelling = useCallback(() => {
    router.push({ pathname: '/plugin/' + SPELLING_ROUTE_PATH, params: { listId: list.id } });
  }, [router, list.id]);

  const goChoice = useCallback(() => {
    router.push({ pathname: '/plugin/' + CHOICE_ROUTE_PATH, params: { listId: list.id } });
  }, [router, list.id]);

  if (count <= 0) return null;

  return (
    <View style={styles.row}>
      <Pressable
        style={({ pressed }) => [
          styles.pill,
          { backgroundColor: theme.accentSoft, borderColor: theme.accent },
          pressed ? styles.pressed : null,
        ]}
        onPress={goSpelling}
      >
        <Text style={[styles.pillText, { color: theme.accent }]}>
          ✍ 本组默写 · {String(count)}
        </Text>
      </Pressable>

      <Pressable
        style={({ pressed }) => [
          styles.pill,
          { backgroundColor: theme.sunken, borderColor: theme.cardBorder },
          pressed ? styles.pressed : null,
        ]}
        onPress={goChoice}
      >
        <Text style={[styles.pillText, { color: theme.textSecondary }]}>
          ⚡ 本组互选 · {String(count)}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    paddingBottom: spacing.sm,
  },
  pill: {
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    marginRight: spacing.sm,
    marginBottom: spacing.xs,
  },
  pillText: { fontSize: fontSize.small, fontWeight: '700' },
  pressed: { opacity: 0.75, transform: [{ scale: 0.98 }] },
});

export default StudyListToolbarSlot;
