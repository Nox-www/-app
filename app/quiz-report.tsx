/**
 * app/quiz-report.tsx
 * --------------------------------------------------------
 * 单次历史测验分析报告详情页（从「历史测验」或曲线图节点进入）
 */

import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { EmptyState, hapticSelection, parroAlert } from '@core/ui';
import {
  QuizAnalysisReportView,
  buildRecommendedQuizDeck,
  deleteQuizHistoryRecord,
  getQuizHistoryRecordById,
  rankFocusWords,
  type QuizSessionRecord,
} from '@features/ext-quiz-center';

export default function QuizReportScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string }>();
  const activeBookId = useAppStore((s) => s.settings.activeBookId);

  const [record, setRecord] = useState<QuizSessionRecord | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    if (!id) {
      setLoading(false);
      return;
    }
    void getQuizHistoryRecordById(id, true)
      .then((found) => {
        if (alive) setRecord(found);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [params.id]);

  const handleDelete = () => {
    if (!record) return;
    hapticSelection();
    parroAlert('删除这份测验报告？', '删除后将从历史测验与错误率曲线中移除。', [
      { text: '取消', style: 'cancel' },
      {
        text: '确认删除',
        style: 'destructive',
        onPress: () => {
          void deleteQuizHistoryRecord(record.id).then(() => {
            if (router.canGoBack()) router.back();
            else router.replace('/quiz-history');
          });
        },
      },
    ]);
  };

  const handleRetryWrong = () => {
    if (!record) return;
    const latestRound = record.rounds.length > 0 ? record.rounds[record.rounds.length - 1].roundNumber : 1;
    const wrongWords = rankFocusWords(record.wordOutcomes, latestRound);
    if (wrongWords.length === 0) return;
    router.push({
      pathname: '/study/quiz',
      params: {
        tab: record.mode,
        source: 'custom',
        originKind: record.sourceKind,
        sourceLabel: `${record.sourceLabel} · 错词重测`,
        wordIds: wrongWords.map((w) => w.wordId).join(','),
        includeMastered: '1',
      },
    });
  };

  const handleRetestAll = () => {
    if (!record || record.initialWordIds.length === 0) return;
    router.push({
      pathname: '/study/quiz',
      params: {
        tab: record.mode,
        quizKind: record.quizKind,
        source: 'custom',
        originKind: record.sourceKind,
        sourceLabel: record.sourceLabel,
        wordIds: record.initialWordIds.join(','),
        includeMastered: '1',
      },
    });
  };

  const handleAiRecommendNext = async () => {
    if (!record) return;
    const deck = await buildRecommendedQuizDeck({
      purpose: 'next_after_report',
      bookId: activeBookId,
      targetCount: Math.max(20, Math.min(50, record.metrics.totalWords || 30)),
      latestRecord: record,
    });
    if (deck.wordIds.length === 0) return;
    router.push({
      pathname: '/study/quiz',
      params: {
        tab: record.mode,
        source: 'custom',
        originKind: 'ai_recommend',
        sourceLabel: 'AI 推荐下一测',
        wordIds: deck.wordIds.join(','),
        includeMastered: '1',
      },
    });
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Pressable
          hitSlop={8}
          style={styles.iconBtn}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/quiz-history');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>
        <Text style={[styles.title, { color: theme.textPrimary }]}>测验分析报告</Text>
        {record ? (
          <Pressable hitSlop={8} style={styles.iconBtn} onPress={handleDelete}>
            <LineIcon name="trash-2" size={18} color={theme.textSecondary} />
          </Pressable>
        ) : (
          <View style={styles.iconBtn} />
        )}
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : !record ? (
        <View style={[styles.center, { paddingHorizontal: 24 }]}>
          <EmptyState
            icon="file-text"
            title="未找到该测验报告"
            description="该记录可能已被删除或尚未同步。"
            actionLabel="返回历史列表"
            onAction={() => router.replace('/quiz-history')}
          />
        </View>
      ) : (
        <QuizAnalysisReportView
          record={record}
          presentation="history"
          onRetryWrong={handleRetryWrong}
          onRetestAll={handleRetestAll}
          onAiRecommendNext={handleAiRecommendNext}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 46,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  iconBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 16.5,
    fontWeight: '800',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
