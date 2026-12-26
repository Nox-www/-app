/**
 * src/features/ext-quiz-center/QuizAnalysisReportView.tsx
 * --------------------------------------------------------
 * 单次测验分析报告共用组件（实时测验结束后 + 历史测验点开查看 100% 共用）：
 *   - 顶部紧凑成绩与微动作总览卡（方案 A 综合加权错误率 + 4 项关键指标 + 微动作速览）
 *   - 3 栏分 tab 轻量布局（AI 诊断 / 重点词 / 串联短文），彻底告别 5 屏超长文字堆砌：
 *       1) AI 诊断：自动清洗技术字段名、默认精简摘要（可展开全文）、编号折叠手风琴薄弱模式、分条行动建议与错因分布
 *       2) 重点词：支持 全部 / 错词 / 听音辅助 / 卡壳删改 筛选，单行紧凑展示，按需展开 AI 助记/辨析/例句与完整小动作轨迹
 *       3) 串联短文：错词高亮可点读/长按查词，译文默认收起按需展开
 *   - 底部固定操作栏：主按钮「重测本场/本轮错词」+ 次按钮「AI 推荐下一测」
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

type ReportTabKey = 'diagnosis' | 'words' | 'story';
type WordFilterKey = 'all' | 'wrong' | 'audio_hint' | 'slow';

/** 展示层文本润色：将外部 Bot 偶发带出的协议字段名转为易读中文，并剔除无用技术说明句（绝不改写原始存储） */
export function cleanAiProseForDisplay(raw: string): string {
  if (!raw) return '';
  let text = raw
    .replace(/batch_lookup_words\s*为空[。；;，,\s]*/gi, '')
    .replace(/本次请求的\s*options\.generate_audio[^。]*review_mix_audio_path[^。]*[。]?/gi, '')
    .replace(/本次不生成复习音频[。]?/g, '')
    .replace(/\(quiz_kind\s*=\s*normal[,，\s]*/gi, '（')
    .replace(/\(quiz_kind\s*=\s*diagnostic[,，\s]*/gi, '（综合诊断，')
    .replace(/quiz_kind\s*=\s*normal/gi, '普通测验')
    .replace(/quiz_kind\s*=\s*diagnostic/gi, '综合诊断考')
    .replace(/\bword_traces\b/gi, '答题轨迹')
    .replace(/\bwrong_words\b/gi, '错词列表')
    .replace(/\baudio_hint_correct\b/gi, '听音后拼对')
    .replace(/\bclean_correct\b/gi, '独立拼对')
    .replace(/\bslow_words\b/gi, '卡壳词')
    .replace(/\baudio_hint_words\b/gi, '听音提示词')
    .replace(/\bhistory_wrong_count\b/gi, '历史错次')
    .replace(/\breview_mix_audio_path\b/gi, '复习音频')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // 清理残余空括号
  text = text.replace(/[（(]\s*[）)]/g, '').trim();
  return text;
}

/** 将长段薄弱模式拆为「1 行精炼标题 + 可折叠详情」，避免大段灰块刷屏 */
export function splitWeakPatternItem(raw: string): { title: string; detail: string } {
  const cleaned = cleanAiProseForDisplay(raw);
  if (!cleaned) return { title: '', detail: '' };
  const periodIdx = cleaned.search(/[。！？；]/);
  if (periodIdx > 0 && periodIdx <= 34) {
    const title = cleaned.slice(0, periodIdx).trim();
    const detail = cleaned.slice(periodIdx + 1).trim();
    return { title, detail };
  }
  const colonIdx = cleaned.search(/[：:]/);
  if (colonIdx > 0 && colonIdx <= 28) {
    const title = cleaned.slice(0, colonIdx).trim();
    const detail = cleaned.slice(colonIdx + 1).trim();
    return { title, detail };
  }
  if (cleaned.length <= 34) {
    return { title: cleaned, detail: '' };
  }
  return {
    title: cleaned.slice(0, 30).trim() + '…',
    detail: cleaned,
  };
}

/** 将长段下步计划切分为简洁可读的行动条目 */
export function splitPlanBullets(raw: string): string[] {
  const cleaned = cleanAiProseForDisplay(raw);
  if (!cleaned) return [];
  const pieces = cleaned
    .split(/(?<=[。！？；])\s*|\n+/)
    .map((s) => s.replace(/^[\d一二三四五六七八九十]+[.、)\s]+/, '').trim())
    .filter((s) => s.length >= 4);
  return pieces.length > 0 ? pieces : [cleaned];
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

  // 紧凑分栏与折叠状态
  const [activeTab, setActiveTab] = useState<ReportTabKey>('diagnosis');
  const [wordFilter, setWordFilter] = useState<WordFilterKey>('all');
  const [roundsExpanded, setRoundsExpanded] = useState(record.rounds.length > 1);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [planExpanded, setPlanExpanded] = useState(false);
  const [expandedWeakIdx, setExpandedWeakIdx] = useState<Record<number, boolean>>({});
  const [expandedWordIds, setExpandedWordIds] = useState<Record<string, boolean>>({});
  const [showStoryZh, setShowStoryZh] = useState(false);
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

  // 自动触发 AI 总结框架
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

  // 全部需要关注的词（错词 + 听音提示答对词 + 犹豫删改/卡壳词），统一在「重点词」Tab 分类筛选
  const unifiedWatchWords = useMemo(() => {
    const map = new Map<string, QuizWordOutcome>();
    for (const w of focusWords) map.set(w.wordId, w);
    for (const w of behaviorSummary.audioHintCorrectWords) {
      if (!map.has(w.wordId)) map.set(w.wordId, w);
    }
    for (const w of behaviorSummary.hesitantRevisedWords) {
      if (!map.has(w.wordId)) map.set(w.wordId, w);
    }
    for (const w of slowWords) {
      if (!map.has(w.wordId)) map.set(w.wordId, w);
    }
    return Array.from(map.values());
  }, [behaviorSummary.audioHintCorrectWords, behaviorSummary.hesitantRevisedWords, focusWords, slowWords]);

  const audioHintWatchWords = useMemo(
    () =>
      unifiedWatchWords.filter(
        (w) => w.audioPlayedBeforeSubmit || (w.audioPlayCount ?? 0) > 0
      ),
    [unifiedWatchWords]
  );

  const slowOrHesitantWatchWords = useMemo(() => {
    const slowIdSet = new Set(slowWords.map((w) => w.wordId));
    return unifiedWatchWords.filter(
      (w) =>
        slowIdSet.has(w.wordId) ||
        (w.backspaceCount ?? 0) >= 2 ||
        (w.thinkBeforeTypeMs ?? 0) >= 4000
    );
  }, [slowWords, unifiedWatchWords]);

  const displayedWords = useMemo(() => {
    if (wordFilter === 'wrong') return focusWords;
    if (wordFilter === 'audio_hint') return audioHintWatchWords;
    if (wordFilter === 'slow') return slowOrHesitantWatchWords;
    return unifiedWatchWords;
  }, [audioHintWatchWords, focusWords, slowOrHesitantWatchWords, unifiedWatchWords, wordFilter]);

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
    const watchSpellings = new Set(unifiedWatchWords.map((w) => w.spelling.trim().toLowerCase()));
    return (aiResult?.wordDetails ?? []).filter(
      (d) => d.word && !watchSpellings.has(d.word.trim().toLowerCase())
    );
  }, [aiResult?.wordDetails, unifiedWatchWords]);

  const cleanedSummary = useMemo(
    () => cleanAiProseForDisplay(aiResult?.summary ?? ''),
    [aiResult?.summary]
  );

  const parsedWeakItems = useMemo(
    () => (aiResult?.weaknessPatterns ?? []).map(splitWeakPatternItem).filter((w) => w.title.length > 0),
    [aiResult?.weaknessPatterns]
  );

  const parsedPlanBullets = useMemo(
    () => splitPlanBullets(aiResult?.nextActionTip ?? ''),
    [aiResult?.nextActionTip]
  );

  const hasStory = Boolean(aiResult?.status === 'ready' && aiResult.shortStory?.contentEn);
  const highlightWordSet = useMemo(() => {
    const set = new Set<string>();
    for (const w of focusWords) set.add(w.spelling.trim().toLowerCase());
    for (const d of aiResult?.wordDetails ?? []) {
      if (d.word) set.add(d.word.trim().toLowerCase());
    }
    return set;
  }, [aiResult?.wordDetails, focusWords]);

  // 若切换记录后没有短文且当前停在 story，自动切回 diagnosis
  useEffect(() => {
    if (activeTab === 'story' && !hasStory) {
      setActiveTab('diagnosis');
    }
  }, [activeTab, hasStory]);

  const hasNewerRoundsForAi =
    aiResult?.status === 'ready' &&
    typeof aiResult.submittedRoundCount === 'number' &&
    record.rounds.length > aiResult.submittedRoundCount;

  const toggleWordExpand = useCallback((wordId: string) => {
    hapticSelection();
    setExpandedWordIds((prev) => ({ ...prev, [wordId]: !prev[wordId] }));
  }, []);

  const toggleWeakExpand = useCallback((idx: number) => {
    hapticSelection();
    setExpandedWeakIdx((prev) => ({ ...prev, [idx]: !prev[idx] }));
  }, []);

  const allWeakExpanded =
    parsedWeakItems.length > 0 &&
    parsedWeakItems.every((item, idx) => !item.detail || Boolean(expandedWeakIdx[idx]));

  const handleToggleAllWeak = () => {
    hapticSelection();
    if (allWeakExpanded) {
      setExpandedWeakIdx({});
    } else {
      const next: Record<number, boolean> = {};
      parsedWeakItems.forEach((item, idx) => {
        if (item.detail) next[idx] = true;
      });
      setExpandedWeakIdx(next);
    }
  };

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
    showToast(`已将 ${targets.length} 个错词加入星标`);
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
  const accuracyPct = Math.max(0, Math.round((100 - errPct) * 10) / 10);
  const errColor =
    errPct <= 15 ? theme.success : errPct <= 40 ? theme.warning : theme.danger;

  const isAllCleared =
    presentation === 'post_round' && lastRoundWrongCount === 0 && record.metrics.finalRoundWrong === 0;

  const cleanCorrectCount = Math.max(
    0,
    record.metrics.totalWords -
      record.metrics.firstRoundWrong -
      behaviorSummary.audioHintCorrectWords.length
  );

  // 渲染英文串联短文：把本场错词高亮为可点击跟读 / 长按查词的柔和胶囊
  const renderInteractiveStory = (enText: string) => {
    const tokens = enText.split(/(\s+)/);
    return (
      <View style={styles.storyFlow}>
        {tokens.map((part, idx) => {
          if (/^\s+$/.test(part) || part.length === 0) return null;
          const clean = part.replace(/^[^A-Za-z]+|[^A-Za-z'-]+$/g, '').toLowerCase();
          const isTarget = clean.length >= 2 && highlightWordSet.has(clean);
          return (
            <Pressable
              key={idx}
              hitSlop={2}
              onPress={() => {
                if (!clean) return;
                hapticSelection();
                void audioService.speakWord(clean, accent);
              }}
              onLongPress={() => {
                if (!clean) return;
                hapticSelection();
                openWordSheet({ word: clean, source: 'manual' });
              }}
              style={[
                styles.storyToken,
                isTarget && {
                  backgroundColor: theme.semantic.lemon.bg,
                  paddingHorizontal: 5,
                  borderRadius: 6,
                },
              ]}
            >
              <Text
                style={{
                  color: isTarget ? theme.semantic.lemon.fg : theme.textPrimary,
                  fontSize: 14.5,
                  lineHeight: 24,
                  fontWeight: isTarget ? '700' : '400',
                }}
              >
                {part}
              </Text>
            </Pressable>
          );
        })}
      </View>
    );
  };

  return (
    <View style={[styles.wrap, { backgroundColor: theme.bg }]}>
      <ScrollView contentContainerStyle={styles.scrollBody} showsVerticalScrollIndicator={false}>
        {/* 1. 紧凑成绩总览主卡（首屏一图读懂：错率 + 4 KPI + 微动作速览） */}
        <View style={[styles.heroCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <View style={styles.heroHeaderRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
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
                    fontSize: 10.5,
                    fontWeight: '700',
                  }}
                >
                  {record.quizKind === 'diagnostic' ? '综合诊断考' : record.mode === 'spelling' ? '拼写' : '选择'}
                </Text>
              </View>
              <Text
                style={{ color: theme.textPrimary, fontSize: 14, fontWeight: '800', flex: 1 }}
                numberOfLines={1}
              >
                {formatQuizSessionTitle(record)}
              </Text>
            </View>
            <Text style={{ color: theme.textTertiary, fontSize: 11.5, fontWeight: '600' }} numberOfLines={1}>
              {record.sourceLabel}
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
              <LineIcon name="check-circle" size={16} color={theme.semantic.mintGreen.fg} />
              <Text style={{ color: theme.semantic.mintGreen.fg, fontSize: 12.5, fontWeight: '700', flex: 1 }}>
                恭喜全部完成！本轮单词已全部掌握。
              </Text>
            </View>
          ) : null}

          <View style={styles.heroMetricRow}>
            <View style={{ gap: 2 }}>
              <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '600' }}>
                综合错误率（方案 A）
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
                <Text style={[styles.bigPct, { color: errColor }]}>{errPct}%</Text>
                <Text style={{ color: theme.textTertiary, fontSize: 11.5 }}>
                  正确 {accuracyPct}%
                </Text>
              </View>
            </View>

            <View style={styles.compactKpiGrid}>
              <View style={[styles.compactKpi, { backgroundColor: theme.sunken }]}>
                <Text style={[styles.compactKpiVal, { color: theme.textPrimary }]}>
                  {record.metrics.totalWords}
                </Text>
                <Text style={[styles.compactKpiLbl, { color: theme.textTertiary }]}>总词</Text>
              </View>
              <View style={[styles.compactKpi, { backgroundColor: theme.semantic.pink.bg }]}>
                <Text style={[styles.compactKpiVal, { color: theme.semantic.pink.fg }]}>
                  {record.metrics.firstRoundWrong}
                </Text>
                <Text style={[styles.compactKpiLbl, { color: theme.semantic.pink.fg }]}>错词</Text>
              </View>
              <View style={[styles.compactKpi, { backgroundColor: theme.sunken }]}>
                <Text style={[styles.compactKpiVal, { color: theme.textPrimary }]}>
                  {formatDurationShort(record.metrics.totalDurationMs)}
                </Text>
                <Text style={[styles.compactKpiLbl, { color: theme.textTertiary }]}>用时</Text>
              </View>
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

          {/* 精炼微动作速览行（一行胶囊替代旧版大块） */}
          <View style={styles.heroChipRow}>
            <View style={[styles.heroMiniChip, { backgroundColor: theme.semantic.mintGreen.bg }]}>
              <Text style={{ color: theme.semantic.mintGreen.fg, fontSize: 11, fontWeight: '700' }}>
                独立对 {cleanCorrectCount}
              </Text>
            </View>
            {behaviorSummary.wordsUsingAudioHint > 0 ? (
              <View style={[styles.heroMiniChip, { backgroundColor: theme.accentSoft }]}>
                <Text style={{ color: theme.accent, fontSize: 11, fontWeight: '700' }}>
                  听音 {behaviorSummary.wordsUsingAudioHint} 词({behaviorSummary.totalAudioClicks}次)
                </Text>
              </View>
            ) : null}
            {behaviorSummary.wordsRetypedAfterWrong > 0 ? (
              <View style={[styles.heroMiniChip, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '600' }}>
                  重拼对 {behaviorSummary.wordsRetypedAfterWrong}
                </Text>
              </View>
            ) : null}
            {behaviorSummary.totalBackspaces > 0 ? (
              <View style={[styles.heroMiniChip, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '600' }}>
                  删改 {behaviorSummary.totalBackspaces}
                </Text>
              </View>
            ) : null}
            <View style={[styles.heroMiniChip, { backgroundColor: theme.sunken }]}>
              <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '600' }}>
                均 {(record.metrics.avgMsPerWord / 1000).toFixed(1)}s/词
              </Text>
            </View>
          </View>

          {/* 多轮收敛轨迹（单轮时折叠，多轮时默认展开） */}
          {record.rounds.length > 0 ? (
            <View style={[styles.roundsWrap, { borderTopColor: theme.divider }]}>
              <Pressable
                hitSlop={4}
                onPress={() => {
                  hapticSelection();
                  setRoundsExpanded((v) => !v);
                }}
                style={styles.roundsToggleRow}
              >
                <Text style={{ color: theme.textSecondary, fontSize: 11.5, fontWeight: '700' }}>
                  轮次收敛（共 {record.rounds.length} 轮 · 首轮错 {record.metrics.firstRoundErrorPct}%）
                </Text>
                <LineIcon
                  name={roundsExpanded ? 'chevron-up' : 'chevron-down'}
                  size={14}
                  color={theme.textTertiary}
                />
              </Pressable>
              {roundsExpanded ? (
                <View style={{ gap: 6, marginTop: 6 }}>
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
                                backgroundColor: r.wrongCount === 0 ? theme.success : theme.danger,
                                width: `${Math.min(100, Math.max(r.wrongCount > 0 ? 4 : 0, r.errorPct))}%`,
                              },
                            ]}
                          />
                        </View>
                        <Text style={[styles.roundStat, { color: theme.textSecondary }]}>
                          错 {r.wrongCount}/{r.totalCount} · 权{effW}%
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* 2. 分栏导航胶囊（一屏直达：AI 诊断 / 重点词 / 串联短文） */}
        <View style={[styles.segmentBar, { backgroundColor: theme.sunken, borderColor: theme.cardBorder }]}>
          {(
            [
              { key: 'diagnosis' as const, label: 'AI 诊断' },
              { key: 'words' as const, label: `重点词 (${unifiedWatchWords.length})` },
              ...(hasStory ? [{ key: 'story' as const, label: '串联短文' }] : []),
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.key;
            return (
              <Pressable
                key={tab.key}
                onPress={() => {
                  hapticSelection();
                  setActiveTab(tab.key);
                }}
                style={[
                  styles.segmentTab,
                  active && {
                    backgroundColor: theme.card,
                    borderColor: theme.cardBorder,
                  },
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.accent : theme.textSecondary,
                    fontSize: 13,
                    fontWeight: active ? '800' : '600',
                  }}
                >
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* ================= TAB 1：AI 诊断（精简结论 + 折叠手风琴薄弱点 + 分条计划） ================= */}
        {activeTab === 'diagnosis' ? (
          <View style={{ gap: 10 }}>
            {/* AI 结论与状态卡 */}
            <View
              style={[
                styles.card,
                {
                  backgroundColor: theme.card,
                  borderColor:
                    aiResult?.status === 'failed' || aiResult?.status === 'error'
                      ? theme.danger
                      : theme.cardBorder,
                },
              ]}
            >
              <View style={styles.sectionHeaderRow}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <LineIcon name="cpu" size={15} color={theme.accent} />
                  <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                    核心结论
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
                            ? '待刷新'
                            : '生成中'
                          : aiResult?.status === 'failed' || aiResult?.status === 'error'
                            ? '失败'
                            : aiLoading
                              ? '分析中…'
                              : '未接入'}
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
                        : `${aiResult.providerName} 已接单，正在后台生成深度报告…`}
                    </Text>
                  </View>
                  <Text style={{ color: theme.textSecondary, fontSize: 12, lineHeight: 18 }}>
                    {pollHint
                      ? pollHint
                      : aiResult.pollExhausted
                        ? '点下方「立即刷新」获取报告，期间可先切到「重点词」复习错词。'
                        : `系统将按 ${GROK_POLL_CHECKPOINTS_SEC.join('s / ')}s 自动拉取，期间可先看「重点词」。`}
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
                        {aiRefreshing ? '拉取中…' : '立即刷新'}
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
              ) : aiLoading && !cleanedSummary ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 }}>
                  <ActivityIndicator size="small" color={theme.accent} />
                  <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                    {pollHint ?? '正在自动触发 AI 诊断…'}
                  </Text>
                </View>
              ) : aiResult?.status === 'ready' ? (
                <View style={{ gap: 8 }}>
                  {cleanedSummary ? (
                    <>
                      <Text
                        numberOfLines={summaryExpanded ? undefined : 4}
                        style={{ color: theme.textPrimary, fontSize: 13.5, lineHeight: 21 }}
                      >
                        {cleanedSummary}
                      </Text>
                      {cleanedSummary.length > 110 ? (
                        <Pressable
                          hitSlop={6}
                          onPress={() => {
                            hapticSelection();
                            setSummaryExpanded((v) => !v);
                          }}
                          style={{ alignSelf: 'flex-start' }}
                        >
                          <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>
                            {summaryExpanded ? '收起摘要 ⌃' : '展开完整诊断 ⌄'}
                          </Text>
                        </Pressable>
                      ) : null}
                    </>
                  ) : null}

                  {aiResult.reviewMixAudioPath ? (
                    <ReviewMixAudioCard
                      quizId={aiResult.remoteQuizId || record.id}
                      audioPath={aiResult.reviewMixAudioPath}
                    />
                  ) : null}
                </View>
              ) : aiResult?.status === 'failed' || aiResult?.status === 'error' ? (
                <View style={[styles.placeholderBox, { backgroundColor: theme.semantic.pink.bg }]}>
                  <Text style={{ color: theme.semantic.pink.fg, fontSize: 12.5, fontWeight: '700', lineHeight: 19 }}>
                    {aiResult.errorMessage ?? '报告生成失败，请检查外部 AI 配置。'}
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
                      ? `尚未由「${aiStatus.displayName}」生成本场深度诊断`
                      : '可接入任意外部 AI 生成深度诊断'}
                  </Text>
                  <Text style={{ color: theme.textSecondary, fontSize: 12, lineHeight: 18 }}>
                    {aiStatus.ready
                      ? `已打包 ${compactPayload.topFocusWords.length} 个错词与 ${behaviorSummary.totalRecordedActions} 条微动作轨迹。`
                      : '支持 Grok / Coze / Dify / OpenAI 兼容模型，测验后自动输出薄弱点拆解、词根助记与串联短文。'}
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
                          发送给 {aiStatus.displayName}
                        </Text>
                      </Pressable>
                    ) : (
                      <Pressable
                        onPress={() => router.push({ pathname: '/settings', params: { expand: 'bot' } })}
                        style={[styles.miniActionBtn, { backgroundColor: theme.mint }]}
                      >
                        <LineIcon name="settings" size={12.5} color={theme.onMint} />
                        <Text style={{ color: theme.onMint, fontSize: 12, fontWeight: '700' }}>
                          去设置接入
                        </Text>
                      </Pressable>
                    )}
                  </View>
                </View>
              )}
            </View>

            {/* 薄弱模式手风琴列表（编号 1 行标题，点击展开详细例词，彻底消除大段文字墙） */}
            {aiResult?.status === 'ready' && parsedWeakItems.length > 0 ? (
              <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                <View style={styles.sectionHeaderRow}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <LineIcon name="alert-circle" size={15} color={theme.warning} />
                    <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                      主要失分点 ({parsedWeakItems.length})
                    </Text>
                  </View>
                  {parsedWeakItems.some((item) => item.detail.length > 0) ? (
                    <Pressable hitSlop={6} onPress={handleToggleAllWeak}>
                      <Text style={{ color: theme.accent, fontSize: 11.5, fontWeight: '700' }}>
                        {allWeakExpanded ? '全部收起' : '全部展开'}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                <View style={{ gap: 7 }}>
                  {parsedWeakItems.map((item, idx) => {
                    const isOpen = Boolean(expandedWeakIdx[idx]);
                    const hasDetail = item.detail.length > 0;
                    return (
                      <Pressable
                        key={idx}
                        disabled={!hasDetail}
                        onPress={() => toggleWeakExpand(idx)}
                        style={[
                          styles.accordionItem,
                          { backgroundColor: theme.sunken, borderColor: theme.divider },
                        ]}
                      >
                        <View style={styles.accordionHead}>
                          <View style={[styles.indexBadge, { backgroundColor: theme.accentSoft }]}>
                            <Text style={{ color: theme.accent, fontSize: 10.5, fontWeight: '800' }}>
                              0{idx + 1}
                            </Text>
                          </View>
                          <Text
                            style={{
                              color: theme.textPrimary,
                              fontSize: 13,
                              fontWeight: '700',
                              flex: 1,
                              lineHeight: 19,
                            }}
                            numberOfLines={isOpen ? undefined : 2}
                          >
                            {item.title}
                          </Text>
                          {hasDetail ? (
                            <LineIcon
                              name={isOpen ? 'chevron-up' : 'chevron-down'}
                              size={15}
                              color={theme.textTertiary}
                            />
                          ) : null}
                        </View>
                        {isOpen && hasDetail ? (
                          <Text
                            style={{
                              color: theme.textSecondary,
                              fontSize: 12.5,
                              lineHeight: 19.5,
                              marginTop: 7,
                              paddingTop: 7,
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: theme.divider,
                            }}
                          >
                            {item.detail}
                          </Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {/* 下步复习行动建议（拆成清晰要点清单，默认展示前 3 条） */}
            {aiResult?.status === 'ready' && parsedPlanBullets.length > 0 ? (
              <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                <View style={styles.sectionHeaderRow}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <LineIcon name="zap" size={15} color={theme.accent} />
                    <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                      下步复习行动
                    </Text>
                  </View>
                  {parsedPlanBullets.length > 3 ? (
                    <Pressable
                      hitSlop={6}
                      onPress={() => {
                        hapticSelection();
                        setPlanExpanded((v) => !v);
                      }}
                    >
                      <Text style={{ color: theme.accent, fontSize: 11.5, fontWeight: '700' }}>
                        {planExpanded ? '收起' : `查看全部 ${parsedPlanBullets.length} 条`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                <View style={{ gap: 7 }}>
                  {(planExpanded ? parsedPlanBullets : parsedPlanBullets.slice(0, 3)).map((line, i) => (
                    <View
                      key={i}
                      style={[styles.planBulletRow, { backgroundColor: theme.accentSoft }]}
                    >
                      <View style={[styles.planDot, { backgroundColor: theme.accent }]} />
                      <Text
                        style={{
                          color: theme.textPrimary,
                          fontSize: 12.5,
                          lineHeight: 19,
                          flex: 1,
                        }}
                      >
                        {line}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {/* 错因分布 / 易混词对（简洁收尾，无数据时不占位） */}
            {errorBreakdown.length > 0 || confusedPairs.length > 0 ? (
              <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                <View style={styles.sectionHeaderRow}>
                  <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                    {errorBreakdown.length > 0 ? '拼写错因分布' : '高频混淆词对'}
                  </Text>
                </View>
                {errorBreakdown.length > 0 ? (
                  <View style={{ gap: 7 }}>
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
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {confusedPairs.map((pair) => (
                      <View key={pair.wordId} style={[styles.heroMiniChip, { backgroundColor: theme.sunken }]}>
                        <Text style={{ color: theme.textPrimary, fontSize: 12, fontWeight: '600' }}>
                          {pair.spelling}{' '}
                          <Text style={{ color: theme.danger }}>≠ {pair.confusedWithSpelling}</Text>
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* ================= TAB 2：重点关注单词（分类筛选 + 紧凑卡片 + 按需展开精讲与小动作轨迹） ================= */}
        {activeTab === 'words' ? (
          <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionTitle, { color: theme.textPrimary }]}>
                重点关注单词 ({displayedWords.length})
              </Text>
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

            {/* 筛选胶囊行 */}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 6, paddingBottom: 2 }}
            >
              {(
                [
                  { key: 'all' as const, label: `全部 ${unifiedWatchWords.length}` },
                  { key: 'wrong' as const, label: `错词 ${focusWords.length}` },
                  { key: 'audio_hint' as const, label: `听音辅助 ${audioHintWatchWords.length}` },
                  { key: 'slow' as const, label: `卡壳/删改 ${slowOrHesitantWatchWords.length}` },
                ] as const
              ).map((f) => {
                const active = wordFilter === f.key;
                return (
                  <Pressable
                    key={f.key}
                    onPress={() => {
                      hapticSelection();
                      setWordFilter(f.key);
                    }}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: active ? theme.mint : theme.sunken,
                        borderColor: active ? theme.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.onMint : theme.textSecondary,
                        fontSize: 11.5,
                        fontWeight: active ? '700' : '600',
                      }}
                    >
                      {f.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            {displayedWords.length === 0 ? (
              <Text style={{ color: theme.textSecondary, fontSize: 13, paddingVertical: 10 }}>
                该分类下暂无重点单词。
              </Text>
            ) : (
              <View style={{ gap: 7 }}>
                {displayedWords.map((item) => {
                  const isStarred = Boolean(starredMap[item.wordId]);
                  const detail = aiWordDetailBySpelling.get(item.spelling.trim().toLowerCase());
                  const aiTip = aiFocusNoteByWordId.get(item.wordId);
                  const timeline = formatWordActionTimeline(item);
                  const expanded = Boolean(expandedWordIds[item.wordId]);
                  const hasExpandable = Boolean(detail || aiTip || timeline.length > 0);
                  const attemptsList =
                    item.wrongAttempts && item.wrongAttempts.length > 0
                      ? item.wrongAttempts
                      : item.lastWrongInput !== undefined
                        ? [item.lastWrongInput]
                        : [];

                  return (
                    <View
                      key={item.wordId}
                      style={[
                        styles.focusRowCard,
                        { backgroundColor: theme.sunken, borderColor: theme.divider },
                      ]}
                    >
                      <Pressable
                        onPress={() => {
                          hapticSelection();
                          void audioService.speakWord(item.spelling, accent);
                        }}
                        onLongPress={() => {
                          hapticSelection();
                          openWordSheet({ word: item.spelling, source: 'manual' });
                        }}
                        style={styles.focusRowMain}
                      >
                        <View style={{ flex: 1, gap: 3 }}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <Text style={{ color: theme.textPrimary, fontSize: 15, fontWeight: '700' }}>
                              {item.spelling}
                            </Text>
                            {item.wrongRounds.length > 0 ? (
                              <View style={[styles.errRoundTag, { backgroundColor: theme.semantic.pink.bg }]}>
                                <Text style={{ color: theme.semantic.pink.fg, fontSize: 10, fontWeight: '700' }}>
                                  错{item.wrongRounds.length}轮
                                </Text>
                              </View>
                            ) : item.audioPlayedBeforeSubmit ? (
                              <View style={[styles.errRoundTag, { backgroundColor: theme.accentSoft }]}>
                                <Text style={{ color: theme.accent, fontSize: 10, fontWeight: '700' }}>
                                  听音写出
                                </Text>
                              </View>
                            ) : (
                              <View style={[styles.errRoundTag, { backgroundColor: theme.semantic.peach.bg }]}>
                                <Text style={{ color: theme.semantic.peach.fg, fontSize: 10, fontWeight: '700' }}>
                                  {(item.maxElapsedMs / 1000).toFixed(1)}s
                                </Text>
                              </View>
                            )}
                            {attemptsList.length > 0 ? (
                              <Text style={{ color: theme.danger, fontSize: 11.5 }} numberOfLines={1}>
                                误：{attemptsList.slice(0, 2).map((a) => (a ? a : '空')).join(' → ')}
                              </Text>
                            ) : item.confusedWithSpelling ? (
                              <Text style={{ color: theme.danger, fontSize: 11.5 }} numberOfLines={1}>
                                误选：{item.confusedWithSpelling}
                              </Text>
                            ) : null}
                          </View>

                          <Text style={{ color: theme.textSecondary, fontSize: 12 }} numberOfLines={1}>
                            {item.meaning || '长按查词典'}
                          </Text>

                          {/* 紧凑单行小动作标签 + 展开详情入口 */}
                          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 5, marginTop: 2 }}>
                            {(item.audioPlayCount ?? 0) > 0 ? (
                              <Text style={{ color: theme.accent, fontSize: 10.5, fontWeight: '600' }}>
                                听×{item.audioPlayCount}
                              </Text>
                            ) : null}
                            {(item.backspaceCount ?? 0) > 0 ? (
                              <Text style={{ color: theme.textTertiary, fontSize: 10.5 }}>
                                删改{item.backspaceCount}
                              </Text>
                            ) : null}
                            {item.retypedCorrectlyAfterWrong ? (
                              <Text style={{ color: theme.success, fontSize: 10.5, fontWeight: '600' }}>
                                重拼对
                              </Text>
                            ) : null}
                            {hasExpandable ? (
                              <Pressable
                                hitSlop={6}
                                onPress={() => toggleWordExpand(item.wordId)}
                                style={[styles.microTag, { backgroundColor: theme.card }]}
                              >
                                <Text style={{ color: theme.accent, fontSize: 10.5, fontWeight: '700' }}>
                                  {expanded
                                    ? '收起 ⌃'
                                    : detail
                                      ? '助记与轨迹 ⌄'
                                      : `轨迹(${timeline.length}) ⌄`}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                        </View>

                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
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

                      {/* 展开后的 AI 助记/辨析/例句 + 小动作时间线 */}
                      {expanded ? (
                        <View style={[styles.expandedPanel, { backgroundColor: theme.card, borderTopColor: theme.divider }]}>
                          {detail ? (
                            <View style={{ gap: 3 }}>
                              {detail.mnemonic ? (
                                <Text style={{ color: theme.accent, fontSize: 12, lineHeight: 18 }}>
                                  助记：{detail.mnemonic}
                                </Text>
                              ) : null}
                              {detail.confusable ? (
                                <Text style={{ color: theme.warning, fontSize: 12, lineHeight: 18 }}>
                                  辨析：{detail.confusable}
                                </Text>
                              ) : null}
                              {detail.exampleEn ? (
                                <Text style={{ color: theme.textPrimary, fontSize: 12, lineHeight: 18 }}>
                                  例句：{detail.exampleEn}
                                </Text>
                              ) : null}
                              {detail.exampleZh ? (
                                <Text style={{ color: theme.textSecondary, fontSize: 11.5, lineHeight: 17 }}>
                                  {detail.exampleZh}
                                </Text>
                              ) : null}
                            </View>
                          ) : aiTip ? (
                            <Text style={{ color: theme.accent, fontSize: 12, lineHeight: 18 }}>
                              AI 提示：{aiTip}
                            </Text>
                          ) : null}

                          {timeline.length > 0 ? (
                            <View style={{ gap: 2.5, marginTop: detail || aiTip ? 6 : 0 }}>
                              <Text style={{ color: theme.textTertiary, fontSize: 10.5, fontWeight: '700' }}>
                                答题小动作轨迹
                              </Text>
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
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            )}

            {extraAiWordDetails.length > 0 ? (
              <View style={{ gap: 7, marginTop: 8 }}>
                <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '700' }}>
                  AI 补充精讲词 ({extraAiWordDetails.length})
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
                      styles.focusRowCard,
                      { backgroundColor: theme.sunken, borderColor: theme.divider, padding: 11, gap: 3 },
                    ]}
                  >
                    <Text style={{ color: theme.textPrimary, fontSize: 14, fontWeight: '700' }}>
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
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* ================= TAB 3：错词串联短文（错词高亮可点读/查词，译文默认收起） ================= */}
        {activeTab === 'story' && hasStory && aiResult?.shortStory ? (
          <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
            <View style={styles.sectionHeaderRow}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                <LineIcon name="book-open" size={15} color={theme.accent} />
                <Text style={[styles.sectionTitle, { color: theme.textPrimary }]} numberOfLines={1}>
                  {aiResult.shortStory.title || '错词串联短文'}
                </Text>
              </View>
              {aiResult.shortStory.contentZh ? (
                <Pressable
                  onPress={() => {
                    hapticSelection();
                    setShowStoryZh((v) => !v);
                  }}
                  style={[styles.miniPill, { backgroundColor: showStoryZh ? theme.mint : theme.sunken }]}
                >
                  <Text
                    style={{
                      color: showStoryZh ? theme.onMint : theme.textSecondary,
                      fontSize: 11,
                      fontWeight: '700',
                    }}
                  >
                    {showStoryZh ? '隐藏译文' : '查看译文'}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            <Text style={{ color: theme.textTertiary, fontSize: 11.5 }}>
              已高亮本场错词 · 轻点任意单词发音，长按打开词典卡
            </Text>

            {renderInteractiveStory(aiResult.shortStory.contentEn)}

            {showStoryZh && aiResult.shortStory.contentZh ? (
              <View style={[styles.storyZhBox, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textSecondary, fontSize: 13.5, lineHeight: 21 }}>
                  {aiResult.shortStory.contentZh}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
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
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 20,
    gap: 10,
  },
  heroCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  heroHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  kindBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  clearedBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  heroMetricRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  bigPct: {
    fontSize: 30,
    fontWeight: '800',
    letterSpacing: -0.8,
  },
  compactKpiGrid: {
    flexDirection: 'row',
    gap: 6,
  },
  compactKpi: {
    minWidth: 52,
    borderRadius: radius.md,
    paddingHorizontal: 8,
    paddingVertical: 6,
    alignItems: 'center',
  },
  compactKpiVal: {
    fontSize: 13.5,
    fontWeight: '800',
  },
  compactKpiLbl: {
    fontSize: 10,
    fontWeight: '600',
    marginTop: 1,
  },
  errTrack: {
    height: 5,
    borderRadius: 999,
    overflow: 'hidden',
  },
  errFill: {
    height: '100%',
    borderRadius: 999,
  },
  heroChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
  },
  heroMiniChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
  },
  roundsWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
  },
  roundsToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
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
    height: 5,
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
    minWidth: 96,
    textAlign: 'right',
  },
  segmentBar: {
    flexDirection: 'row',
    padding: 3.5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  segmentTab: {
    flex: 1,
    height: 34,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  card: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 10,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '800',
  },
  statusChip: {
    paddingHorizontal: 8,
    paddingVertical: 2.5,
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
  accordionItem: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    paddingVertical: 10,
  },
  accordionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  indexBadge: {
    width: 24,
    height: 22,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  planBulletRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: radius.md,
  },
  planDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
    marginTop: 7,
  },
  filterChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  focusRowCard: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  focusRowMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 9,
  },
  expandedPanel: {
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  errRoundTag: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: radius.pill,
  },
  microTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  miniPill: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  iconCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  storyFlow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 4,
    rowGap: 3,
  },
  storyToken: {
    paddingVertical: 1,
  },
  storyZhBox: {
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  footerBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 9,
    paddingBottom: 13,
    gap: 5,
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
    paddingVertical: 3,
  },
});
