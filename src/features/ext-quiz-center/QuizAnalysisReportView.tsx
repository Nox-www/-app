/**
 * src/features/ext-quiz-center/QuizAnalysisReportView.tsx
 * --------------------------------------------------------
 * 单次测验分析报告共用组件（实时测验结束后 + 历史测验点开查看 100% 共用）：
 *   1. 整体错误率卡片（方案 A 综合加权错误率 + 首轮冷测错误率 + 轮次收敛轨迹 + 4 格统计）
 *   2. 自动触发 AI 诊断总结框（当前接入可插拔外部 AI 预留框架，0ms 展示压缩数据包状态，接外部接口后自动流式呈现）
 *   3. 重点关注单词（顽固错词排行、错轮标签、典型错拼/误选对照、发音/查词、一键全加星标、重点词闪卡、加入明日加餐）
 *   4. 错因画像（拼写错误类型分布 / 选择题易混词对）+ 答题节奏与「隐性卡壳词」
 *   5. 底部操作栏：主按钮 + 次按钮（有错词时主按钮「重测本轮错词」+ 次按钮「AI 推荐下一测」）
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import { addExtraWordForDate, tomorrowKey } from '@core/database/repositories';
import {
  loadStarredWordMap,
  setWordStarred,
  toggleWordStarred,
} from '@core/database/starredWords';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { radius } from '@core/theme/theme';
import { ToastBanner, hapticSelection, hapticSuccess, useWordSheetStore } from '@core/ui';

import {
  buildCompactAiReportPayload,
  extractSlowWords,
  formatDurationShort,
  formatQuizSessionTitle,
  formatWordActionTimeline,
  rankFocusWords,
  summarizeErrorBreakdown,
  summarizeQuizBehaviors,
  type CompactAiReportPayload,
  type QuizAiReportResult,
  type QuizAiWordDetail,
  type QuizSessionRecord,
  type QuizWordOutcome,
} from './quizAnalytics';
import { GROK_POLL_CHECKPOINTS_SEC } from './grokBotProtocol';
import {
  getExternalQuizAiStatus,
  refreshPendingGrokReport,
  runQuizReportAiAnalysis,
  type ExternalQuizAiStatusSummary,
} from './quizAiAdapter';
import { ReviewMixAudioCard } from './ReviewMixAudioCard';

export interface QuizAnalysisReportViewProps {
  record: QuizSessionRecord;
  /** post_round = 刚测完一轮原地展示；history = 从历史测验列表点开 */
  presentation: 'post_round' | 'history';
  /** post_round 时本轮待重测的错词数 */
  lastRoundWrongCount?: number;
  /** 主按钮：重测本轮/本场错词 */
  onRetryWrong?: () => void;
  /** 次按钮（无错词时升为主按钮）：AI 推荐下一测 */
  onAiRecommendNext: () => void | Promise<void>;
  /** 历史页无错词时的「再测一次」 */
  onRetestAll?: () => void;
  /** 完成并返回 */
  onExit?: () => void;
}

export function QuizAnalysisReportView({
  record,
  presentation,
  lastRoundWrongCount = 0,
  onRetryWrong,
  onAiRecommendNext,
  onRetestAll,
  onExit,
}: QuizAnalysisReportViewProps) {
  const theme = useAppTheme();
  const router = useRouter();
  const accent = useAppStore((s) => s.settings.accent);
  const activeBookId = useAppStore((s) => s.settings.activeBookId);
  const refreshTomorrowExtraCount = useAppStore((s) => s.refreshTomorrowExtraCount);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const [starredMap, setStarredMap] = useState<Record<string, boolean>>({});
  const [aiResult, setAiResult] = useState<QuizAiReportResult | null>(record.aiReport ?? null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiRefreshing, setAiRefreshing] = useState(false);
  const [pollHint, setPollHint] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<ExternalQuizAiStatusSummary>({
    ready: false,
    mode: 'unconfigured',
    displayName: '外部 AI 助教',
  });
  const [showStoryZh, setShowStoryZh] = useState(true);
  const [expandedTraceIds, setExpandedTraceIds] = useState<Record<string, boolean>>({});
  const [aiBusyNext, setAiBusyNext] = useState(false);
  const [compactPayload, setCompactPayload] = useState<CompactAiReportPayload>(() =>
    buildCompactAiReportPayload(record)
  );
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 2000);
  }, []);

  useEffect(() => {
    let alive = true;
    void Promise.all([loadStarredWordMap(true), getExternalQuizAiStatus()])
      .then(([m, st]) => {
        if (!alive) return;
        setStarredMap(m);
        setAiStatus(st);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [record.id, record.updatedAt]);

  // 自动触发 AI 总结框架（0ms 本地数据先出；已配置 Grok Bot Webhook 则按 v1.1 协议异步提交并 10/18/30/48/70s 轮询）
  useEffect(() => {
    let alive = true;
    const ctrl = new AbortController();
    setCompactPayload(buildCompactAiReportPayload(record));
    setPollHint(null);
    if (record.aiReport && record.aiReport.status === 'ready') {
      setAiResult(record.aiReport);
      setAiLoading(false);
      return () => {
        alive = false;
        ctrl.abort();
      };
    }

    setAiLoading(true);
    void runQuizReportAiAnalysis(record, {
      bookId: activeBookId,
      accent,
      allowAutoSubmit: presentation === 'post_round',
      signal: ctrl.signal,
      onPartial: (partial) => {
        if (!alive) return;
        setAiResult((prev) => ({
          status: partial.status ?? prev?.status ?? 'ready',
          providerName: partial.providerName ?? prev?.providerName ?? 'AI 总结',
          generatedAt: partial.generatedAt ?? Date.now(),
          summary: partial.summary ?? prev?.summary ?? '',
          weaknessPatterns: partial.weaknessPatterns ?? prev?.weaknessPatterns ?? [],
          focusNotes: partial.focusNotes ?? prev?.focusNotes ?? [],
          nextActionTip: partial.nextActionTip ?? prev?.nextActionTip ?? '',
          recommendedWordIds: partial.recommendedWordIds ?? prev?.recommendedWordIds ?? [],
          remoteQuizId: partial.remoteQuizId ?? prev?.remoteQuizId,
          submittedAt: partial.submittedAt ?? prev?.submittedAt,
          submittedRoundCount: partial.submittedRoundCount ?? prev?.submittedRoundCount,
          pollExhausted: partial.pollExhausted ?? prev?.pollExhausted,
          wordDetails: partial.wordDetails ?? prev?.wordDetails,
          shortStory: partial.shortStory ?? prev?.shortStory,
          reviewMixAudioPath: partial.reviewMixAudioPath ?? prev?.reviewMixAudioPath,
          recommendedNextWords: partial.recommendedNextWords ?? prev?.recommendedNextWords,
          errorMessage: partial.errorMessage ?? prev?.errorMessage,
        }));
      },
      onPollProgress: ({ attempt, totalAttempts, checkpointSec }) => {
        if (!alive) return;
        setPollHint(`第 ${attempt}/${totalAttempts} 次检查坚果云报告（${checkpointSec}s）…`);
      },
    })
      .then(({ result, payload }) => {
        if (!alive) return;
        setAiResult(result);
        setCompactPayload(payload);
        setPollHint(null);
      })
      .finally(() => {
        if (alive) setAiLoading(false);
      });

    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [accent, activeBookId, presentation, record]);

  const handleManualRefreshReport = useCallback(async () => {
    if (aiRefreshing) return;
    hapticSelection();
    setAiRefreshing(true);
    setPollHint('正在从坚果云拉取最新报告…');
    try {
      const latest = await refreshPendingGrokReport({
        ...record,
        aiReport: aiResult ?? record.aiReport,
      });
      setAiResult(latest);
      if (latest.status === 'ready') {
        hapticSuccess();
        showToast('AI 深度分析报告已就绪');
      } else if (latest.status === 'failed') {
        showToast('Bot 报告生成失败，请查看原因');
      } else {
        showToast('报告仍在后台生成中，请稍后再试');
      }
    } catch (err: unknown) {
      showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAiRefreshing(false);
      setPollHint(null);
    }
  }, [aiRefreshing, aiResult, record, showToast]);

  const handleResendWebhook = useCallback(async () => {
    if (aiLoading || aiRefreshing) return;
    hapticSelection();
    setAiLoading(true);
    setPollHint(
      aiStatus.mode === 'direct_openai'
        ? `正在调用 ${aiStatus.displayName} 生成深度报告…`
        : `正在发送测验数据到 ${aiStatus.displayName}…`
    );
    try {
      const { result, payload } = await runQuizReportAiAnalysis(
        { ...record, aiReport: aiResult ?? record.aiReport },
        {
          bookId: activeBookId,
          accent,
          force: true,
          allowAutoSubmit: true,
          onPartial: (partial) => {
            setAiResult((prev) => ({
              status: partial.status ?? prev?.status ?? 'pending',
              providerName: partial.providerName ?? prev?.providerName ?? aiStatus.displayName,
              generatedAt: partial.generatedAt ?? Date.now(),
              summary: partial.summary ?? '',
              weaknessPatterns: partial.weaknessPatterns ?? [],
              focusNotes: partial.focusNotes ?? [],
              nextActionTip: partial.nextActionTip ?? '',
              recommendedWordIds: partial.recommendedWordIds ?? [],
              remoteQuizId: partial.remoteQuizId,
              submittedAt: partial.submittedAt,
              submittedRoundCount: partial.submittedRoundCount,
              pollExhausted: partial.pollExhausted,
            }));
          },
          onPollProgress: ({ attempt, totalAttempts, checkpointSec }) => {
            setPollHint(`第 ${attempt}/${totalAttempts} 次检查网盘报告（${checkpointSec}s）…`);
          },
        }
      );
      setAiResult(result);
      setCompactPayload(payload);
    } finally {
      setAiLoading(false);
      setPollHint(null);
    }
  }, [accent, activeBookId, aiLoading, aiRefreshing, aiResult, aiStatus.displayName, aiStatus.mode, record]);

  const latestRoundNumber =
    record.rounds.length > 0 ? record.rounds[record.rounds.length - 1].roundNumber : 1;

  const focusWords = useMemo(
    () => rankFocusWords(record.wordOutcomes, latestRoundNumber, undefined, starredMap),
    [latestRoundNumber, record.wordOutcomes, starredMap]
  );

  const slowWords = useMemo(() => extractSlowWords(record.wordOutcomes), [record.wordOutcomes]);
  const behaviorSummary = useMemo(
    () => summarizeQuizBehaviors(record.wordOutcomes),
    [record.wordOutcomes]
  );
  const microNoteworthyCorrectWords = useMemo(() => {
    const seen = new Set<string>();
    const list: QuizWordOutcome[] = [];
    for (const item of behaviorSummary.audioHintCorrectWords) {
      if (!seen.has(item.wordId)) {
        seen.add(item.wordId);
        list.push(item);
      }
    }
    for (const item of behaviorSummary.hesitantRevisedWords) {
      if (!seen.has(item.wordId)) {
        seen.add(item.wordId);
        list.push(item);
      }
    }
    return list.slice(0, 20);
  }, [behaviorSummary]);

  const toggleWordTrace = useCallback((wordId: string) => {
    hapticSelection();
    setExpandedTraceIds((prev) => ({ ...prev, [wordId]: !prev[wordId] }));
  }, []);

  const errorBreakdown = useMemo(
    () => (record.mode === 'spelling' ? summarizeErrorBreakdown(record.wordOutcomes) : []),
    [record.mode, record.wordOutcomes]
  );
  const confusedPairs = useMemo(
    () =>
      record.mode === 'choice'
        ? focusWords
            .filter((w) => typeof w.confusedWithSpelling === 'string' && w.confusedWithSpelling.trim().length > 0)
            .slice(0, 6)
        : [],
    [focusWords, record.mode]
  );

  const aiFocusNoteByWordId = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of aiResult?.focusNotes ?? []) {
      if (n.wordId && n.tip) map.set(n.wordId, n.tip);
    }
    return map;
  }, [aiResult]);

  const aiWordDetailBySpelling = useMemo(() => {
    const map = new Map<string, QuizAiWordDetail>();
    for (const d of aiResult?.wordDetails ?? []) {
      if (d.word) map.set(d.word.trim().toLowerCase(), d);
    }
    return map;
  }, [aiResult]);

  const extraAiWordDetails = useMemo(() => {
    const focusSpellings = new Set(focusWords.map((w) => w.spelling.trim().toLowerCase()));
    return (aiResult?.wordDetails ?? []).filter(
      (d) => d.word && !focusSpellings.has(d.word.trim().toLowerCase())
    );
  }, [aiResult?.wordDetails, focusWords]);

  const hasNewerRoundsForAi =
    aiResult?.status === 'ready' &&
    typeof aiResult.submittedRoundCount === 'number' &&
    record.rounds.length > aiResult.submittedRoundCount;

  const handleToggleStar = async (wordId: string) => {
    hapticSelection();
    const res = await toggleWordStarred(wordId);
    setStarredMap((prev) => ({ ...prev, [wordId]: res.starred }));
  };

  const handleStarAllFocus = async () => {
    if (focusWords.length === 0) return;
    hapticSuccess();
    const targets = focusWords.slice(0, 30);
    for (const item of targets) {
      await setWordStarred(item.wordId, true);
    }
    setStarredMap((prev) => {
      const next = { ...prev };
      for (const item of targets) next[item.wordId] = true;
      return next;
    });
    showToast(`已将 ${targets.length} 个重点词加入星标`);
  };

  const handleAddTomorrowExtra = async (wordId: string, spelling: string) => {
    hapticSelection();
    await addExtraWordForDate(wordId, tomorrowKey(), 'manual');
    await refreshTomorrowExtraCount();
    showToast(`已将「${spelling}」加入明日加餐`);
  };

  const handleOpenFocusFlashcards = () => {
    if (focusWords.length === 0) return;
    hapticSelection();
    router.push({
      pathname: '/study/session',
      params: {
        mode: 'zh_to_en_flashcard',
        wordIds: focusWords.map((w) => w.wordId).join(','),
        unitLabel: '重点关注词',
      },
    });
  };

  const handleAiNextPress = async () => {
    if (aiBusyNext) return;
    hapticSelection();
    setAiBusyNext(true);
    try {
      await onAiRecommendNext();
    } finally {
      setAiBusyNext(false);
    }
  };

  const errPct = record.metrics.weightedErrorPct;
  const errColor =
    errPct <= 15 ? theme.success : errPct <= 40 ? theme.warning : theme.danger;

  const isAllCleared =
    presentation === 'post_round' && lastRoundWrongCount === 0 && record.metrics.finalRoundWrong === 0;

  return (
    <View style={[styles.wrap, { backgroundColor: theme.bg }]}>
      <ScrollView contentContainerStyle={styles.scrollBody} showsVerticalScrollIndicator={false}>
        {/* 顶栏场次摘要 */}
        <View style={styles.titleBlock}>
          <View style={styles.badgeRow}>
            <View
              style={[
                styles.kindBadge,
                {
                  backgroundColor:
                    record.quizKind === 'diagnostic'
                      ? theme.semantic.lemon.bg
                      : theme.mint,
                },
              ]}
            >
              <Text
                style={{
                  color:
                    record.quizKind === 'diagnostic'
                      ? theme.semantic.lemon.fg
                      : theme.onMint,
                  fontSize: 11,
                  fontWeight: '700',
                }}
              >
                {record.quizKind === 'diagnostic' ? '综合诊断考' : record.mode === 'spelling' ? '拼写测验' : '选择测验'}
              </Text>
            </View>
            <Text style={{ color: theme.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
              {record.sourceLabel}
            </Text>
          </View>
          <Text style={[styles.sessionHeadline, { color: theme.textPrimary }]}>
            {formatQuizSessionTitle(record)}
          </Text>
        </View>

        {isAllCleared ? (
          <View
            style={[
              styles.clearedBanner,
              {
                backgroundColor: theme.semantic.mintGreen.bg,
                borderColor: theme.semantic.mintGreen.border,
              },
            ]}
          >
            <LineIcon name="check-circle" size={18} color={theme.semantic.mintGreen.fg} />
            <Text style={{ color: theme.semantic.mintGreen.fg, fontSize: 13.5, fontWeight: '700', flex: 1 }}>
              恭喜全部完成！本轮所有单词已全部答对。
            </Text>
          </View>
        ) : null}

        {/* 1. 整体错误率主卡片（方案 A 综合加权错误率 + 轮次收敛轨迹） */}
        <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <View style={styles.heroErrRow}>
            <View>
              <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                整体综合错误率（方案 A 加权）
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, marginTop: 4 }}>
                <Text style={[styles.bigPct, { color: errColor }]}>{errPct}%</Text>
                <Text style={{ color: theme.textTertiary, fontSize: 12 }}>
                  首轮冷测 {record.metrics.firstRoundErrorPct}%
                </Text>
              </View>
            </View>
            <View style={[styles.accuracyPill, { backgroundColor: theme.sunken }]}>
              <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '600' }}>
                正确率 {Math.max(0, Math.round((100 - errPct) * 10) / 10)}%
              </Text>
            </View>
          </View>

          <View style={[styles.errTrack, { backgroundColor: theme.sunken }]}>
            <View
              style={[
                styles.errFill,
                { backgroundColor: errColor, width: `${Math.min(100, Math.max(0, errPct))}%` },
              ]}
            />
          </View>

          <View style={styles.kpiRow}>
            <View style={[styles.kpiBox, { backgroundColor: theme.sunken }]}>
              <Text style={[styles.kpiVal, { color: theme.textPrimary }]}>
                {record.metrics.totalWords}
              </Text>
              <Text style={[styles.kpiLbl, { color: theme.textSecondary }]}>总词数</Text>
            </View>
            <View style={[styles.kpiBox, { backgroundColor: theme.semantic.pink.bg }]}>
              <Text style={[styles.kpiVal, { color: theme.semantic.pink.fg }]}>
                {record.metrics.firstRoundWrong}
              </Text>
              <Text style={[styles.kpiLbl, { color: theme.semantic.pink.fg }]}>首轮错词</Text>
            </View>
            <View style={[styles.kpiBox, { backgroundColor: theme.sunken }]}>
              <Text style={[styles.kpiVal, { color: theme.textPrimary }]}>
                {record.metrics.roundCount} 轮
              </Text>
              <Text style={[styles.kpiLbl, { color: theme.textSecondary }]}>完成轮次</Text>
            </View>
            <View style={[styles.kpiBox, { backgroundColor: theme.sunken }]}>
              <Text style={[styles.kpiVal, { color: theme.textPrimary }]}>
                {formatDurationShort(record.metrics.totalDurationMs)}
              </Text>
              <Text style={[styles.kpiLbl, { color: theme.textSecondary }]}>总耗时</Text>
            </View>
          </View>

          {/* 轮次收敛明细 */}
          {record.rounds.length > 0 ? (
            <View style={[styles.roundsBox, { borderTopColor: theme.divider }]}>
              <Text style={[styles.subSectionLabel, { color: theme.textSecondary }]}>
                轮次收敛轨迹（权重衰减 r = 0.4）
              </Text>
              {record.rounds.map((r, idx) => {
                const effW = Math.round((record.metrics.effectiveRoundWeights[idx] ?? 0) * 100);
                return (
                  <View key={r.roundNumber} style={styles.roundRow}>
                    <Text style={[styles.roundName, { color: theme.textPrimary }]}>
                      第 {r.roundNumber} 轮
                    </Text>
                    <View style={[styles.roundBarTrack, { backgroundColor: theme.sunken }]}>
                      <View
                        style={[
                          styles.roundBarFill,
                          {
                            backgroundColor:
                              r.wrongCount === 0 ? theme.success : theme.danger,
                            width: `${Math.min(100, Math.max(r.wrongCount > 0 ? 4 : 0, r.errorPct))}%`,
                          },
                        ]}
                      />
                    </View>
                    <Text style={[styles.roundStat, { color: theme.textSecondary }]}>
                      错 {r.wrongCount}/{r.totalCount} ({r.errorPct}%) · 权{effW}%
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>

        {/* 2. AI 诊断总结框（自动触发 · Grok Bot × 坚果云 v1.1 协议 / 自定义接口预留框架） */}
        <View
          style={[
            styles.card,
            {
              backgroundColor: theme.card,
              borderColor:
                aiResult?.status === 'ready'
                  ? theme.accent
                  : aiResult?.status === 'failed' || aiResult?.status === 'error'
                    ? theme.danger
                    : theme.cardBorder,
              borderStyle: aiResult?.status === 'awaiting_adapter' ? 'dashed' : 'solid',
            },
          ]}
        >
          <View style={styles.sectionHeaderRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <LineIcon name="cpu" size={16} color={theme.accent} />
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                AI 总结与薄弱诊断
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              {hasNewerRoundsForAi ? (
                <Pressable
                  disabled={aiLoading}
                  onPress={() => void handleResendWebhook()}
                  style={[styles.miniPill, { backgroundColor: theme.sunken }]}
                >
                  <Text style={{ color: theme.accent, fontSize: 10.5, fontWeight: '700' }}>
                    用最新 {record.rounds.length} 轮重算
                  </Text>
                </Pressable>
              ) : null}
              <View
                style={[
                  styles.statusChip,
                  {
                    backgroundColor:
                      aiResult?.status === 'ready'
                        ? theme.mint
                        : aiResult?.status === 'pending'
                          ? theme.semantic.lemon.bg
                          : aiResult?.status === 'failed' || aiResult?.status === 'error'
                            ? theme.semantic.pink.bg
                            : theme.sunken,
                  },
                ]}
              >
                <Text
                  style={{
                    color:
                      aiResult?.status === 'ready'
                        ? theme.onMint
                        : aiResult?.status === 'pending'
                          ? theme.semantic.lemon.fg
                          : aiResult?.status === 'failed' || aiResult?.status === 'error'
                            ? theme.semantic.pink.fg
                            : theme.textSecondary,
                    fontSize: 10.5,
                    fontWeight: '700',
                  }}
                >
                  {aiResult?.status === 'ready'
                    ? aiResult.providerName
                    : aiResult?.status === 'pending'
                      ? aiResult.pollExhausted
                        ? '等待手动刷新'
                        : '后台生成中'
                      : aiResult?.status === 'failed' || aiResult?.status === 'error'
                        ? '生成失败'
                        : aiLoading
                          ? '分析中…'
                          : '未接入 AI'}
                </Text>
              </View>
            </View>
          </View>

          {aiResult?.status === 'pending' ? (
            <View style={[styles.placeholderBox, { backgroundColor: theme.sunken }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                {!aiResult.pollExhausted || aiRefreshing ? (
                  <ActivityIndicator size="small" color={theme.accent} />
                ) : (
                  <LineIcon name="clock" size={15} color={theme.accent} />
                )}
                <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '700', flex: 1 }}>
                  {aiResult.pollExhausted
                    ? `自动轮询已结束（70s），${aiResult.providerName} 可能仍在处理`
                    : `${aiResult.providerName} 已接单，正在后台生成深度报告与串讲音频…`}
                </Text>
              </View>
              <Text style={{ color: theme.textSecondary, fontSize: 12, lineHeight: 18 }}>
                {pollHint
                  ? pollHint
                  : aiResult.pollExhausted
                    ? '你可以随时点下方「立即刷新报告」，或稍后重新打开本报告页自动拉取。'
                    : `系统将按 ${GROK_POLL_CHECKPOINTS_SEC.join('s / ')}s 自动从网盘拉取结果，期间可先浏览下方错词与小动作轨迹。`}
              </Text>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                <Pressable
                  disabled={aiRefreshing}
                  onPress={() => void handleManualRefreshReport()}
                  style={[
                    styles.miniActionBtn,
                    { backgroundColor: theme.mint, opacity: aiRefreshing ? 0.7 : 1 },
                  ]}
                >
                  <LineIcon name="refresh-cw" size={12.5} color={theme.onMint} />
                  <Text style={{ color: theme.onMint, fontSize: 12, fontWeight: '700' }}>
                    {aiRefreshing ? '拉取中…' : '立即刷新报告'}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={aiLoading || aiRefreshing}
                  onPress={() => void handleResendWebhook()}
                  style={[styles.miniActionBtn, { backgroundColor: theme.card }]}
                >
                  <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                    重新发送
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : aiLoading && !aiResult?.summary ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 }}>
              <ActivityIndicator size="small" color={theme.accent} />
              <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                {pollHint ?? '正在自动触发 AI 报告框架…'}
              </Text>
            </View>
          ) : aiResult?.status === 'ready' ? (
            <View style={{ gap: 10 }}>
              {aiResult.summary ? (
                <Text style={{ color: theme.textPrimary, fontSize: 13.5, lineHeight: 21 }}>
                  {aiResult.summary}
                </Text>
              ) : null}

              {aiResult.weaknessPatterns.length > 0 ? (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {aiResult.weaknessPatterns.map((tag, i) => (
                    <View key={i} style={[styles.weakChip, { backgroundColor: theme.sunken }]}>
                      <Text style={{ color: theme.textSecondary, fontSize: 11.5 }}>{tag}</Text>
                    </View>
                  ))}
                </View>
              ) : null}

              {aiResult.reviewMixAudioPath ? (
                <ReviewMixAudioCard
                  quizId={aiResult.remoteQuizId || record.id}
                  audioPath={aiResult.reviewMixAudioPath}
                />
              ) : null}

              {aiResult.nextActionTip ? (
                <View style={[styles.planBanner, { backgroundColor: theme.accentSoft }]}>
                  <LineIcon name="zap" size={13.5} color={theme.accent} />
                  <Text
                    style={{
                      color: theme.textPrimary,
                      fontSize: 12.5,
                      fontWeight: '600',
                      lineHeight: 19,
                      flex: 1,
                    }}
                  >
                    {aiResult.nextActionTip}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : aiResult?.status === 'failed' || aiResult?.status === 'error' ? (
            <View style={[styles.placeholderBox, { backgroundColor: theme.semantic.pink.bg }]}>
              <Text style={{ color: theme.semantic.pink.fg, fontSize: 12.5, fontWeight: '700', lineHeight: 19 }}>
                {aiResult.errorMessage ?? '报告生成失败，请检查 Webhook 与坚果云配置。'}
              </Text>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                <Pressable
                  disabled={aiLoading}
                  onPress={() => void handleResendWebhook()}
                  style={[styles.miniActionBtn, { backgroundColor: theme.card }]}
                >
                  <LineIcon name="refresh-cw" size={12.5} color={theme.accent} />
                  <Text style={{ color: theme.textPrimary, fontSize: 12, fontWeight: '700' }}>
                    重新发送
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => router.push({ pathname: '/settings', params: { expand: 'bot' } })}
                  style={[styles.miniActionBtn, { backgroundColor: theme.card }]}
                >
                  <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                    检查配置
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View style={[styles.placeholderBox, { backgroundColor: theme.sunken }]}>
              <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '700' }}>
                {aiStatus.ready
                  ? `该历史测验尚未由「${aiStatus.displayName}」生成深度报告`
                  : '开放外部 AI 测验诊断入口（支持任意 AI 接入）'}
              </Text>
              <Text style={{ color: theme.textSecondary, fontSize: 12, lineHeight: 18 }}>
                {aiStatus.ready
                  ? `已打包本场 ${compactPayload.topFocusWords.length} 个重点错词、${behaviorSummary.totalRecordedActions} 条微动作轨迹与 ${compactPayload.roundCount} 轮收敛指标，点击下方按钮立即生成深度诊断报告。`
                  : `在设置中接入任意 Webhook Bot（Grok / Coze / Dify / n8n / 自建 Agent）或任意 OpenAI 兼容大模型（DeepSeek / 千问 / ChatGPT / Gemini 等）后，测验结束会自动发送本场错拼与微动作轨迹，生成深度诊断、词根助记与串联短文。`}
              </Text>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                {aiStatus.ready ? (
                  <Pressable
                    disabled={aiLoading}
                    onPress={() => void handleResendWebhook()}
                    style={[styles.miniActionBtn, { backgroundColor: theme.mint }]}
                  >
                    <LineIcon name="send" size={12.5} color={theme.onMint} />
                    <Text style={{ color: theme.onMint, fontSize: 12, fontWeight: '700' }}>
                      发送给 {aiStatus.displayName} 分析
                    </Text>
                  </Pressable>
                ) : (
                  <Pressable
                    onPress={() => router.push({ pathname: '/settings', params: { expand: 'bot' } })}
                    style={[styles.miniActionBtn, { backgroundColor: theme.mint }]}
                  >
                    <LineIcon name="settings" size={12.5} color={theme.onMint} />
                    <Text style={{ color: theme.onMint, fontSize: 12, fontWeight: '700' }}>
                      去设置接入外部 AI
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>
          )}
        </View>

        {/* 2.5 错词串联短文卡片（Bot 返回 short_story 时展示） */}
        {aiResult?.status === 'ready' && aiResult.shortStory ? (
          <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
            <View style={styles.sectionHeaderRow}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <LineIcon name="book-open" size={15} color={theme.accent} />
                <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                  {aiResult.shortStory.title || '错词串联短文'}
                </Text>
              </View>
              {aiResult.shortStory.contentZh ? (
                <Pressable
                  onPress={() => {
                    hapticSelection();
                    setShowStoryZh((v) => !v);
                  }}
                  style={[styles.miniPill, { backgroundColor: theme.sunken }]}
                >
                  <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '700' }}>
                    {showStoryZh ? '隐藏译文' : '显示译文'}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {aiResult.shortStory.contentEn ? (
              <Text style={{ color: theme.textPrimary, fontSize: 14, lineHeight: 22 }}>
                {aiResult.shortStory.contentEn}
              </Text>
            ) : null}
            {showStoryZh && aiResult.shortStory.contentZh ? (
              <View style={[styles.storyZhBox, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textSecondary, fontSize: 13, lineHeight: 20 }}>
                  {aiResult.shortStory.contentZh}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* 3. 重点关注单词 */}
        <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <View style={styles.sectionHeaderRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <LineIcon name="star" size={15} color={theme.swipeStar} filled />
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                重点关注单词 ({focusWords.length})
              </Text>
            </View>
            {focusWords.length > 0 ? (
              <View style={{ flexDirection: 'row', gap: 6 }}>
                <Pressable
                  onPress={() => void handleStarAllFocus()}
                  style={[styles.miniPill, { backgroundColor: theme.sunken }]}
                >
                  <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '700' }}>
                    全部加星
                  </Text>
                </Pressable>
                <Pressable
                  onPress={handleOpenFocusFlashcards}
                  style={[styles.miniPill, { backgroundColor: theme.mint }]}
                >
                  <Text style={{ color: theme.onMint, fontSize: 11, fontWeight: '700' }}>
                    开闪卡
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>

          {focusWords.length === 0 ? (
            <Text style={{ color: theme.textSecondary, fontSize: 13, paddingVertical: 6 }}>
              本场零错词，记忆非常稳固！
            </Text>
          ) : (
            <View style={{ gap: 8 }}>
              {focusWords.map((item) => {
                const isStarred = Boolean(starredMap[item.wordId]);
                const detail = aiWordDetailBySpelling.get(item.spelling.trim().toLowerCase());
                const aiTip = aiFocusNoteByWordId.get(item.wordId);
                const timeline = formatWordActionTimeline(item);
                const traceOpen = Boolean(expandedTraceIds[item.wordId]);
                const attemptsList =
                  item.wrongAttempts && item.wrongAttempts.length > 0
                    ? item.wrongAttempts
                    : item.lastWrongInput !== undefined
                      ? [item.lastWrongInput]
                      : [];
                return (
                  <Pressable
                    key={item.wordId}
                    onPress={() => {
                      hapticSelection();
                      void audioService.speakWord(item.spelling, accent);
                    }}
                    onLongPress={() => {
                      hapticSelection();
                      openWordSheet({ word: item.spelling, source: 'manual' });
                    }}
                    style={[
                      styles.focusRow,
                      { backgroundColor: theme.sunken, borderColor: theme.divider },
                    ]}
                  >
                    <View style={{ flex: 1, gap: 4 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <Text style={{ color: theme.textPrimary, fontSize: 15, fontWeight: '700' }}>
                          {item.spelling}
                        </Text>
                        <View
                          style={[
                            styles.errRoundTag,
                            { backgroundColor: theme.semantic.pink.bg },
                          ]}
                        >
                          <Text style={{ color: theme.semantic.pink.fg, fontSize: 10.5, fontWeight: '700' }}>
                            错 {item.wrongRounds.length} 轮
                          </Text>
                        </View>
                        {attemptsList.length > 0 ? (
                          <Text style={{ color: theme.danger, fontSize: 11.5 }}>
                            误拼：{attemptsList.map((a) => (a ? a : '空白')).join(' → ')}
                          </Text>
                        ) : item.confusedWithSpelling ? (
                          <Text style={{ color: theme.danger, fontSize: 11.5 }}>
                            误选：{item.confusedWithSpelling}
                          </Text>
                        ) : null}
                      </View>
                      <Text
                        style={{ color: theme.textSecondary, fontSize: 12.5 }}
                        numberOfLines={1}
                      >
                        {item.meaning || '长按查看词典释义'}
                      </Text>

                      {/* 逐词微动作摘要标签 + 展开小动作轨迹开关 */}
                      {(timeline.length > 0 ||
                        (item.audioPlayCount ?? 0) > 0 ||
                        item.retypedCorrectlyAfterWrong ||
                        (item.backspaceCount ?? 0) > 0) ? (
                        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5, marginTop: 2 }}>
                          {(item.audioPlayCount ?? 0) > 0 ? (
                            <View style={[styles.microTag, { backgroundColor: theme.card }]}>
                              <Text style={{ color: theme.accent, fontSize: 10.5, fontWeight: '700' }}>
                                听音×{item.audioPlayCount}
                              </Text>
                            </View>
                          ) : null}
                          {item.retypedCorrectlyAfterWrong ? (
                            <View style={[styles.microTag, { backgroundColor: theme.semantic.mintGreen.bg }]}>
                              <Text style={{ color: theme.semantic.mintGreen.fg, fontSize: 10.5, fontWeight: '700' }}>
                                {item.answerStudyMs
                                  ? `看答案${(item.answerStudyMs / 1000).toFixed(1)}s重拼对`
                                  : '看答案重拼对'}
                              </Text>
                            </View>
                          ) : (item.skippedAfterWrongCount ?? 0) > 0 ? (
                            <View style={[styles.microTag, { backgroundColor: theme.semantic.peach.bg }]}>
                              <Text style={{ color: theme.semantic.peach.fg, fontSize: 10.5, fontWeight: '700' }}>
                                跳过未重拼
                              </Text>
                            </View>
                          ) : null}
                          {(item.backspaceCount ?? 0) > 0 ? (
                            <View style={[styles.microTag, { backgroundColor: theme.card }]}>
                              <Text style={{ color: theme.textSecondary, fontSize: 10.5, fontWeight: '600' }}>
                                删改{item.backspaceCount}次
                              </Text>
                            </View>
                          ) : null}
                          {timeline.length > 0 ? (
                            <Pressable
                              hitSlop={4}
                              onPress={() => toggleWordTrace(item.wordId)}
                              style={[styles.microTag, { backgroundColor: theme.accentSoft }]}
                            >
                              <Text style={{ color: theme.accent, fontSize: 10.5, fontWeight: '700' }}>
                                {traceOpen ? '收起轨迹 ⌃' : `小动作轨迹 (${timeline.length}) ⌄`}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      ) : null}

                      {traceOpen && timeline.length > 0 ? (
                        <View style={[styles.traceBox, { backgroundColor: theme.card }]}>
                          {timeline.map((step, sIdx) => (
                            <Text
                              key={sIdx}
                              style={{ color: theme.textSecondary, fontSize: 11.5, lineHeight: 17 }}
                            >
                              {sIdx + 1}. {step}
                            </Text>
                          ))}
                        </View>
                      ) : null}

                      {detail ? (
                        <View style={[styles.aiDetailBox, { backgroundColor: theme.card }]}>
                          {detail.mnemonic ? (
                            <Text style={{ color: theme.accent, fontSize: 11.5, lineHeight: 17 }}>
                              助记：{detail.mnemonic}
                            </Text>
                          ) : null}
                          {detail.confusable ? (
                            <Text style={{ color: theme.warning, fontSize: 11.5, lineHeight: 17 }}>
                              辨析：{detail.confusable}
                            </Text>
                          ) : null}
                          {detail.exampleEn ? (
                            <Text style={{ color: theme.textPrimary, fontSize: 11.5, lineHeight: 17 }}>
                              例句：{detail.exampleEn}
                            </Text>
                          ) : null}
                          {detail.exampleZh ? (
                            <Text style={{ color: theme.textSecondary, fontSize: 11.5, lineHeight: 16 }}>
                              {detail.exampleZh}
                            </Text>
                          ) : null}
                        </View>
                      ) : aiTip ? (
                        <Text style={{ color: theme.accent, fontSize: 11.5, marginTop: 1 }}>
                          AI 提示：{aiTip}
                        </Text>
                      ) : null}
                    </View>

                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Pressable
                        hitSlop={6}
                        onPress={() => void handleAddTomorrowExtra(item.wordId, item.spelling)}
                        style={[styles.iconCircle, { backgroundColor: theme.card }]}
                      >
                        <LineIcon name="plus" size={13} color={theme.accent} />
                      </Pressable>
                      <Pressable
                        hitSlop={6}
                        onPress={() => void handleToggleStar(item.wordId)}
                        style={[styles.iconCircle, { backgroundColor: theme.card }]}
                      >
                        <LineIcon
                          name="star"
                          size={13}
                          color={isStarred ? theme.swipeStar : theme.textTertiary}
                          filled={isStarred}
                        />
                      </Pressable>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}

          {extraAiWordDetails.length > 0 ? (
            <View style={{ gap: 8, marginTop: 6 }}>
              <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '700' }}>
                AI 补充词条精讲（卡壳词 / 延伸辨析）
              </Text>
              {extraAiWordDetails.map((d, idx) => (
                <Pressable
                  key={`${d.word}_${idx}`}
                  onPress={() => {
                    hapticSelection();
                    void audioService.speakWord(d.word, accent);
                  }}
                  onLongPress={() => {
                    hapticSelection();
                    openWordSheet({ word: d.word, source: 'manual' });
                  }}
                  style={[
                    styles.focusRow,
                    { backgroundColor: theme.sunken, borderColor: theme.divider },
                  ]}
                >
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={{ color: theme.textPrimary, fontSize: 14.5, fontWeight: '700' }}>
                      {d.word}
                    </Text>
                    {d.mnemonic ? (
                      <Text style={{ color: theme.accent, fontSize: 11.5, lineHeight: 17 }}>
                        助记：{d.mnemonic}
                      </Text>
                    ) : null}
                    {d.confusable ? (
                      <Text style={{ color: theme.warning, fontSize: 11.5, lineHeight: 17 }}>
                        辨析：{d.confusable}
                      </Text>
                    ) : null}
                    {d.exampleEn ? (
                      <Text style={{ color: theme.textPrimary, fontSize: 11.5, lineHeight: 17 }}>
                        例句：{d.exampleEn}
                      </Text>
                    ) : null}
                    {d.exampleZh ? (
                      <Text style={{ color: theme.textSecondary, fontSize: 11.5, lineHeight: 16 }}>
                        {d.exampleZh}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>

        {/* 4. 错因画像 & 答题节奏（其他高价值分析栏目） */}
        <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <View style={styles.sectionHeaderRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <LineIcon name="clock" size={15} color={theme.accent} />
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                错因画像与答题微动作
              </Text>
            </View>
            <Text style={{ color: theme.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
              均速 {(record.metrics.avgMsPerWord / 1000).toFixed(1)}s/词
            </Text>
          </View>

          {behaviorSummary.totalRecordedActions > 0 ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              <View style={[styles.weakChip, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textPrimary, fontSize: 11.5, fontWeight: '700' }}>
                  已记录 {behaviorSummary.totalRecordedActions} 个小动作
                </Text>
              </View>
              {behaviorSummary.wordsUsingAudioHint > 0 ? (
                <View style={[styles.weakChip, { backgroundColor: theme.accentSoft }]}>
                  <Text style={{ color: theme.accent, fontSize: 11.5, fontWeight: '700' }}>
                    听音提示 {behaviorSummary.wordsUsingAudioHint} 词（共 {behaviorSummary.totalAudioClicks} 次）
                  </Text>
                </View>
              ) : null}
              {behaviorSummary.wordsRetypedAfterWrong > 0 ? (
                <View style={[styles.weakChip, { backgroundColor: theme.semantic.mintGreen.bg }]}>
                  <Text style={{ color: theme.semantic.mintGreen.fg, fontSize: 11.5, fontWeight: '700' }}>
                    看答案重拼对 {behaviorSummary.wordsRetypedAfterWrong} 词
                  </Text>
                </View>
              ) : null}
              {behaviorSummary.totalBackspaces > 0 ? (
                <View style={[styles.weakChip, { backgroundColor: theme.sunken }]}>
                  <Text style={{ color: theme.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
                    中途删改 {behaviorSummary.totalBackspaces} 次
                  </Text>
                </View>
              ) : null}
              {behaviorSummary.avgThinkBeforeTypeMs > 0 ? (
                <View style={[styles.weakChip, { backgroundColor: theme.sunken }]}>
                  <Text style={{ color: theme.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
                    盯题起手均 {(behaviorSummary.avgThinkBeforeTypeMs / 1000).toFixed(1)}s
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {microNoteworthyCorrectWords.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                答对但借助听音 / 犹豫删改词（点开看完整小动作）
              </Text>
              <View style={{ gap: 6 }}>
                {microNoteworthyCorrectWords.map((item) => {
                  const timeline = formatWordActionTimeline(item);
                  const open = Boolean(expandedTraceIds[`ok_${item.wordId}`]);
                  return (
                    <Pressable
                      key={`ok_${item.wordId}`}
                      onPress={() => {
                        if (timeline.length > 0) toggleWordTrace(`ok_${item.wordId}`);
                        else void audioService.speakWord(item.spelling, accent);
                      }}
                      style={[
                        styles.microWordCard,
                        { backgroundColor: theme.sunken, borderColor: theme.divider },
                      ]}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 1 }}>
                          <Text style={{ color: theme.textPrimary, fontSize: 13.5, fontWeight: '700' }}>
                            {item.spelling}
                          </Text>
                          {item.audioPlayedBeforeSubmit ? (
                            <View style={[styles.microTag, { backgroundColor: theme.accentSoft }]}>
                              <Text style={{ color: theme.accent, fontSize: 10, fontWeight: '700' }}>
                                听音×{item.audioPlayCount ?? 1}后写出
                              </Text>
                            </View>
                          ) : null}
                          {(item.backspaceCount ?? 0) >= 2 ? (
                            <View style={[styles.microTag, { backgroundColor: theme.card }]}>
                              <Text style={{ color: theme.textSecondary, fontSize: 10, fontWeight: '600' }}>
                                删改{item.backspaceCount}次
                              </Text>
                            </View>
                          ) : null}
                          {(item.thinkBeforeTypeMs ?? 0) >= 4000 ? (
                            <View style={[styles.microTag, { backgroundColor: theme.semantic.peach.bg }]}>
                              <Text style={{ color: theme.semantic.peach.fg, fontSize: 10, fontWeight: '700' }}>
                                盯题{((item.thinkBeforeTypeMs ?? 0) / 1000).toFixed(1)}s
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        {timeline.length > 0 ? (
                          <LineIcon
                            name={open ? 'chevron-up' : 'chevron-down'}
                            size={14}
                            color={theme.textTertiary}
                          />
                        ) : null}
                      </View>
                      {open && timeline.length > 0 ? (
                        <View style={[styles.traceBox, { backgroundColor: theme.card, marginTop: 6 }]}>
                          {timeline.map((step, idx) => (
                            <Text
                              key={idx}
                              style={{ color: theme.textSecondary, fontSize: 11.5, lineHeight: 17 }}
                            >
                              {idx + 1}. {step}
                            </Text>
                          ))}
                        </View>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {errorBreakdown.length > 0 ? (
            <View style={{ gap: 7 }}>
              <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                拼写错误类型分布
              </Text>
              {errorBreakdown.map((b) => (
                <View key={b.category} style={styles.roundRow}>
                  <Text style={{ color: theme.textPrimary, fontSize: 12, width: 88 }} numberOfLines={1}>
                    {b.label}
                  </Text>
                  <View style={[styles.roundBarTrack, { backgroundColor: theme.sunken }]}>
                    <View
                      style={[
                        styles.roundBarFill,
                        { backgroundColor: theme.accent, width: `${Math.max(5, b.pct)}%` },
                      ]}
                    />
                  </View>
                  <Text style={{ color: theme.textSecondary, fontSize: 11.5, width: 64, textAlign: 'right' }}>
                    {b.count} 词 ({b.pct}%)
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {confusedPairs.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                高频混淆词对
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {confusedPairs.map((pair) => (
                  <View
                    key={pair.wordId}
                    style={[styles.weakChip, { backgroundColor: theme.sunken }]}
                  >
                    <Text style={{ color: theme.textPrimary, fontSize: 12, fontWeight: '600' }}>
                      {pair.spelling}{' '}
                      <Text style={{ color: theme.danger }}>≠ {pair.confusedWithSpelling}</Text>
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          ) : null}

          {slowWords.length > 0 ? (
            <View style={{ gap: 6, marginTop: errorBreakdown.length > 0 || confusedPairs.length > 0 ? 6 : 0 }}>
              <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                隐性卡壳词（虽答对但思考较久，建议巩固）
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {slowWords.map((sw) => (
                  <Pressable
                    key={sw.wordId}
                    onPress={() => {
                      hapticSelection();
                      void audioService.speakWord(sw.spelling, accent);
                    }}
                    style={[styles.slowChip, { backgroundColor: theme.semantic.peach.bg }]}
                  >
                    <Text style={{ color: theme.semantic.peach.fg, fontSize: 12, fontWeight: '700' }}>
                      {sw.spelling}
                    </Text>
                    <Text style={{ color: theme.semantic.peach.fg, fontSize: 11 }}>
                      {(sw.maxElapsedMs / 1000).toFixed(1)}s
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : errorBreakdown.length === 0 && confusedPairs.length === 0 ? (
            <Text style={{ color: theme.textSecondary, fontSize: 12.5 }}>
              节奏流畅，无明显卡壳单词。
            </Text>
          ) : null}
        </View>
      </ScrollView>

      {/* 底部操作区：主按钮 + 次按钮 */}
      <View
        style={[
          styles.footerBar,
          { backgroundColor: theme.bg, borderTopColor: theme.divider },
        ]}
      >
        {presentation === 'post_round' ? (
          lastRoundWrongCount > 0 && onRetryWrong ? (
            <>
              <View style={styles.footerRow}>
                <Pressable
                  onPress={() => {
                    hapticSelection();
                    onRetryWrong();
                  }}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    { backgroundColor: theme.accent, opacity: pressed ? 0.85 : 1 },
                  ]}
                >
                  <LineIcon name="rotate-ccw" size={15} color={theme.onAccent} />
                  <Text style={[styles.primaryBtnText, { color: theme.onAccent }]}>
                    重测本轮错词 ({lastRoundWrongCount})
                  </Text>
                </Pressable>

                <Pressable
                  disabled={aiBusyNext}
                  onPress={() => void handleAiNextPress()}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: theme.card,
                      borderColor: theme.cardBorder,
                      opacity: pressed || aiBusyNext ? 0.78 : 1,
                    },
                  ]}
                >
                  <LineIcon name="cpu" size={15} color={theme.accent} />
                  <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
                    {aiBusyNext ? '组卷中…' : 'AI 推荐下一测'}
                  </Text>
                </Pressable>
              </View>
              {onExit ? (
                <Pressable onPress={onExit} style={styles.exitTextBtn} hitSlop={8}>
                  <Text style={{ color: theme.textTertiary, fontSize: 12.5, fontWeight: '600' }}>
                    结束并返回
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : (
            <View style={styles.footerRow}>
              <Pressable
                disabled={aiBusyNext}
                onPress={() => void handleAiNextPress()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  { backgroundColor: theme.accent, opacity: pressed || aiBusyNext ? 0.85 : 1 },
                ]}
              >
                <LineIcon name="cpu" size={15} color={theme.onAccent} />
                <Text style={[styles.primaryBtnText, { color: theme.onAccent }]}>
                  {aiBusyNext ? '组卷中…' : 'AI 推荐下一测'}
                </Text>
              </Pressable>
              {onExit ? (
                <Pressable
                  onPress={onExit}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: theme.card,
                      borderColor: theme.cardBorder,
                      opacity: pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
                    完成并返回
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )
        ) : (
          <View style={styles.footerRow}>
            {focusWords.length > 0 && onRetryWrong ? (
              <Pressable
                onPress={() => {
                  hapticSelection();
                  onRetryWrong();
                }}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  { backgroundColor: theme.accent, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                <LineIcon name="rotate-ccw" size={15} color={theme.onAccent} />
                <Text style={[styles.primaryBtnText, { color: theme.onAccent }]}>
                  重测本场错词 ({focusWords.length})
                </Text>
              </Pressable>
            ) : onRetestAll ? (
              <Pressable
                onPress={() => {
                  hapticSelection();
                  onRetestAll();
                }}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  { backgroundColor: theme.accent, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                <LineIcon name="rotate-ccw" size={15} color={theme.onAccent} />
                <Text style={[styles.primaryBtnText, { color: theme.onAccent }]}>再测一次</Text>
              </Pressable>
            ) : null}

            <Pressable
              disabled={aiBusyNext}
              onPress={() => void handleAiNextPress()}
              style={({ pressed }) => [
                styles.secondaryBtn,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                  opacity: pressed || aiBusyNext ? 0.78 : 1,
                },
              ]}
            >
              <LineIcon name="cpu" size={15} color={theme.accent} />
              <Text style={[styles.secondaryBtnText, { color: theme.textPrimary }]}>
                {aiBusyNext ? '组卷中…' : 'AI 推荐下一测'}
              </Text>
            </Pressable>
          </View>
        )}
      </View>

      <ToastBanner message={toast} />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1 },
  scrollBody: {
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 24,
    gap: 12,
  },
  titleBlock: {
    gap: 5,
    paddingHorizontal: 2,
  },
  badgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  kindBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: radius.pill,
  },
  sessionHeadline: {
    fontSize: 19,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  clearedBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  card: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 12,
  },
  heroErrRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  bigPct: {
    fontSize: 34,
    fontWeight: '800',
    letterSpacing: -1,
  },
  accuracyPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  errTrack: {
    height: 6,
    borderRadius: 999,
    overflow: 'hidden',
  },
  errFill: {
    height: '100%',
    borderRadius: 999,
  },
  kpiRow: {
    flexDirection: 'row',
    gap: 8,
  },
  kpiBox: {
    flex: 1,
    borderRadius: radius.md,
    paddingVertical: 10,
    alignItems: 'center',
  },
  kpiVal: {
    fontSize: 15,
    fontWeight: '800',
  },
  kpiLbl: {
    fontSize: 10.5,
    fontWeight: '600',
    marginTop: 2,
  },
  roundsBox: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    gap: 7,
  },
  subSectionLabel: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  roundRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  roundName: {
    fontSize: 12,
    fontWeight: '700',
    width: 44,
  },
  roundBarTrack: {
    flex: 1,
    height: 6,
    borderRadius: 999,
    overflow: 'hidden',
  },
  roundBarFill: {
    height: '100%',
    borderRadius: 999,
  },
  roundStat: {
    fontSize: 11,
    fontWeight: '600',
    minWidth: 118,
    textAlign: 'right',
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 14.5,
    fontWeight: '800',
  },
  statusChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
  },
  placeholderBox: {
    borderRadius: radius.md,
    padding: 12,
    gap: 6,
  },
  miniActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: radius.pill,
  },
  planBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 7,
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: radius.md,
  },
  storyZhBox: {
    borderRadius: radius.md,
    paddingHorizontal: 11,
    paddingVertical: 9,
  },
  aiDetailBox: {
    borderRadius: radius.sm,
    paddingHorizontal: 9,
    paddingVertical: 7,
    gap: 3,
    marginTop: 2,
  },
  microTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  traceBox: {
    borderRadius: radius.sm,
    paddingHorizontal: 9,
    paddingVertical: 7,
    gap: 2.5,
    marginTop: 2,
  },
  microWordCard: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  weakChip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  slowChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  miniPill: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  focusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  errRoundTag: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: radius.pill,
  },
  iconCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 14,
    gap: 6,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
  },
  primaryBtn: {
    flex: 1.25,
    height: 44,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 12,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: '800',
  },
  secondaryBtn: {
    flex: 1,
    height: 44,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 10,
  },
  secondaryBtnText: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  exitTextBtn: {
    alignItems: 'center',
    paddingVertical: 4,
  },
});
