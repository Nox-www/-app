/**
 * app/quiz-history.tsx
 * --------------------------------------------------------
 * 「历史测验」完整列表页（从测验中心点击「历史测验」大框进入）：
 *   - 支持按时间 倒序 / 正序 切换
 *   - 支持按全部 / 综合诊断考 / 拼写 / 选择轻量筛选
 *   - 点击任意单次历史测验进入分析报告页；长按可二次确认删除
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { radius } from '@core/theme/theme';
import { EmptyState, hapticSelection, parroAlert } from '@core/ui';
import {
  deleteQuizHistoryRecord,
  formatDurationShort,
  formatQuizSessionTitle,
  listQuizHistoryRecords,
  subscribeQuizHistory,
  type QuizSessionRecord,
} from '@features/ext-quiz-center';

type FilterTab = 'all' | 'diagnostic' | 'spelling' | 'choice';

export default function QuizHistoryScreen() {
  const theme = useAppTheme();
  const router = useRouter();

  const [order, setOrder] = useState<'desc' | 'asc'>('desc');
  const [filter, setFilter] = useState<FilterTab>('all');
  const [records, setRecords] = useState<QuizSessionRecord[]>([]);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    return subscribeQuizHistory(() => setTick((t) => t + 1));
  }, []);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      void listQuizHistoryRecords(order, true).then((list) => {
        if (alive) setRecords(list);
      });
      return () => {
        alive = false;
      };
    }, [order, tick])
  );

  const filtered = useMemo(() => {
    if (filter === 'all') return records;
    if (filter === 'diagnostic') return records.filter((r) => r.quizKind === 'diagnostic');
    return records.filter((r) => r.mode === filter);
  }, [filter, records]);

  const handleDelete = (rec: QuizSessionRecord) => {
    hapticSelection();
    parroAlert(
      '删除这条测验记录？',
      `将删除「${formatQuizSessionTitle(rec)}」，删除后不再计入错误率趋势图。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '确认删除',
          style: 'destructive',
          onPress: () => {
            void deleteQuizHistoryRecord(rec.id);
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Pressable
          hitSlop={8}
          style={styles.backBtn}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/quiz-center');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>
        <Text style={[styles.pageTitle, { color: theme.textPrimary }]}>
          历史测验 ({filtered.length})
        </Text>
        <Pressable
          accessibilityLabel="切换时间排序"
          hitSlop={6}
          onPress={() => {
            hapticSelection();
            setOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'));
          }}
          style={[
            styles.sortPill,
            { backgroundColor: theme.card, borderColor: theme.cardBorder },
          ]}
        >
          <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>
            {order === 'desc' ? '时间倒序 ↓' : '时间正序 ↑'}
          </Text>
        </Pressable>
      </View>

      <View style={styles.filterRow}>
        {(
          [
            { key: 'all', label: '全部' },
            { key: 'diagnostic', label: '综合诊断考' },
            { key: 'spelling', label: '拼写' },
            { key: 'choice', label: '选择' },
          ] as const
        ).map((tab) => {
          const active = filter === tab.key;
          return (
            <Pressable
              key={tab.key}
              onPress={() => {
                hapticSelection();
                setFilter(tab.key);
              }}
              style={[
                styles.filterChip,
                {
                  backgroundColor: active ? theme.mint : theme.card,
                  borderColor: active ? theme.accent : theme.cardBorder,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.onMint : theme.textSecondary,
                  fontSize: 12,
                  fontWeight: active ? '700' : '600',
                }}
              >
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {filtered.length === 0 ? (
        <View style={{ flex: 1, justifyContent: 'center', paddingHorizontal: 24 }}>
          <EmptyState
            icon="clock"
            title="暂无对应测验历史"
            description="完成任意测验后，系统会自动计算多轮综合错误率并生成可回看的分析报告。"
            actionLabel="去测验中心"
            onAction={() => router.replace('/quiz-center')}
          />
        </View>
      ) : (
        <FlatList<QuizSessionRecord>
          data={filtered}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          renderItem={({ item }) => {
            const err = item.metrics.weightedErrorPct;
            const errColor =
              err <= 15 ? theme.success : err <= 40 ? theme.warning : theme.danger;
            return (
              <Pressable
                onPress={() => {
                  hapticSelection();
                  router.push({ pathname: '/quiz-report', params: { id: item.id } });
                }}
                onLongPress={() => handleDelete(item)}
                style={({ pressed }) => [
                  styles.rowCard,
                  {
                    backgroundColor: theme.card,
                    borderColor: theme.cardBorder,
                    opacity: pressed ? 0.82 : 1,
                  },
                ]}
              >
                <View style={{ flex: 1, gap: 4 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <Text style={{ color: theme.textPrimary, fontSize: 14.5, fontWeight: '700' }}>
                      {formatQuizSessionTitle(item)}
                    </Text>
                    {item.quizKind === 'diagnostic' ? (
                      <View
                        style={[
                          styles.tag,
                          { backgroundColor: theme.semantic.lemon.bg },
                        ]}
                      >
                        <Text style={{ color: theme.semantic.lemon.fg, fontSize: 10.5, fontWeight: '700' }}>
                          综合诊断考
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text style={{ color: theme.textSecondary, fontSize: 12 }}>
                    {item.sourceLabel} · {item.mode === 'spelling' ? '拼写测验' : '选择测验'} ·{' '}
                    {item.metrics.totalWords}词（首轮错 {item.metrics.firstRoundWrong}）·{' '}
                    {item.metrics.roundCount}轮 · {formatDurationShort(item.metrics.totalDurationMs)}
                  </Text>
                </View>

                <View style={{ alignItems: 'flex-end', gap: 1 }}>
                  <Text style={{ color: errColor, fontSize: 17, fontWeight: '800' }}>{err}%</Text>
                  <Text style={{ color: theme.textTertiary, fontSize: 10 }}>综合错误率</Text>
                </View>
                <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
              </Pressable>
            );
          }}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 48,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  backBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pageTitle: {
    fontSize: 16.5,
    fontWeight: '800',
    flex: 1,
    textAlign: 'center',
  },
  sortPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterRow: {
    flexDirection: 'row',
    paddingHorizontal: 18,
    paddingBottom: 10,
    gap: 8,
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  listContent: {
    paddingHorizontal: 18,
    paddingBottom: 28,
    gap: 10,
  },
  rowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 14,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tag: {
    paddingHorizontal: 7,
    paddingVertical: 1.5,
    borderRadius: radius.pill,
  },
});
