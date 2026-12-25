/**
 * src/features/ext-quiz-spelling/ChoiceQuizScreen.tsx
 * --------------------------------------------------------
 * 图7「选择题测试」极简重构页（100% 跟随双主题）：
 *   - 接收图2 传入的 ?direction=en_to_zh（英选汉 4个）或 ?direction=zh_to_en（汉选英 4个）
 *   - 顶栏：< 1/N | [熟] ☆ ⚙
 *   - 顶部可关闭提示条：💡 答题后，可点击其他选项查看答案及长按查词 ✕
 *   - 中间题干 + 4 个圆角大选项框（答题后可点其他选项看对应单词/释义，长按直达图8查词）
 *   - 底栏：左 ( 不熟悉度数字  - ) | 右 [看答案 / 下一题]
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { Word, WordStudyProgress } from '@core/contracts/types';
import {
  adjustWordUnfamiliarCount,
  getOrCreateWordProgress,
  listProgressByWordIds,
  upsertWordProgress,
} from '@core/database/repositories';
import { addDaysToDateKey, todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { getUnfamiliarStripColors, radius, spacing } from '@core/theme/theme';
import {
  hapticError,
  hapticKeyAction,
  hapticSelection,
  hapticSuccess,
  useWordSheetStore,
} from '@core/ui';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';
import {
  QuizAnalysisReportView,
  QuizSessionTelemetryTracker,
  buildRecommendedQuizDeck,
  createQuizSessionId,
  upsertQuizHistoryRecord,
  type QuizOriginKind,
  type QuizRoundRecord,
  type QuizSessionRecord,
} from '@features/ext-quiz-center';

import { buildAllChoiceOptions, loadQuizData, shuffleCopy } from './quizData';
import { useQuizPrefsStore } from './quizPrefs';
import { commitChoiceAnswer, finishQuizSession } from './progressOps';
import type { ChoiceQuizKind, QuizChoiceOption, QuizWordItem } from './types';

export function ChoiceQuizScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{
    listId?: string;
    direction?: string;
    source?: string;
    wordIds?: string;
    includeMastered?: string;
    quizKind?: string;
    originKind?: string;
    sourceLabel?: string;
    limit?: string;
    keepOrder?: string;
  }>();
  const settings = useAppStore((s) => s.settings);
  const planRevision = useAppStore((s) => s.planRevision);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);
  const accent = settings.accent;
  const hapticFeedback = useQuizPrefsStore((s) => s.hapticFeedback);
  const hydratePrefs = useQuizPrefsStore((s) => s.hydrate);

  const initialKind: ChoiceQuizKind =
    params.direction === 'zh_to_en'
      ? 'zh_to_en'
      : params.direction === 'audio_to_zh'
        ? 'audio_to_zh'
        : 'en_to_zh';

  const [kind, setKind] = useState<ChoiceQuizKind>(initialKind);
  const [items, setItems] = useState<QuizWordItem[]>([]);
  const [pool, setPool] = useState<Word[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, WordStudyProgress>>({});
  const [index, setIndex] = useState(0);
  const [roundNumber, setRoundNumber] = useState(1);
  const [loading, setLoading] = useState(true);

  const [showTip, setShowTip] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectedOptionIds, setInspectedOptionIds] = useState<Record<string, boolean>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reportState, setReportState] = useState<{
    record: QuizSessionRecord;
    pendingWrongItems: QuizWordItem[];
  } | null>(null);

  // 每轮错词集合 + 单轮同一词最多累计 1 次不熟度防抖 + 每题已答选项快照（供「上一题」回看）
  const penalizedInRoundRef = useRef<Set<string>>(new Set());
  const roundWrongItemsRef = useRef<QuizWordItem[]>([]);
  const answeredChoiceByIndexRef = useRef<Record<number, string>>({});
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 整场测验会话遥测（支撑方案 A 多轮加权错误率、逐词全量小动作轨迹、历史报告、错误率趋势曲线）
  const sessionIdRef = useRef<string>(createQuizSessionId());
  const sessionStartedAtRef = useRef<number>(Date.now());
  const roundStartedAtRef = useRef<number>(Date.now());
  const initialWordIdsRef = useRef<string[]>([]);
  const completedRoundsRef = useRef<QuizRoundRecord[]>([]);
  const telemetryRef = useRef<QuizSessionTelemetryTracker>(new QuizSessionTelemetryTracker());
  const resolvedSourceLabelRef = useRef<string>('选择测验');
  const resolvedOriginKindRef = useRef<QuizOriginKind>('notebook');
  const finishingRoundRef = useRef<boolean>(false);

  const clearAdvanceTimer = useCallback(() => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearAdvanceTimer();
    };
  }, [clearAdvanceTimer]);

  useEffect(() => {
    setKind(initialKind);
  }, [initialKind]);

  useEffect(() => {
    void hydratePrefs();
    let alive = true;
    (async () => {
      setLoading(true);
      clearAdvanceTimer();
      penalizedInRoundRef.current.clear();
      roundWrongItemsRef.current = [];
      answeredChoiceByIndexRef.current = {};
      sessionIdRef.current = createQuizSessionId();
      sessionStartedAtRef.current = Date.now();
      roundStartedAtRef.current = Date.now();
      initialWordIdsRef.current = [];
      completedRoundsRef.current = [];
      telemetryRef.current.reset();
      finishingRoundRef.current = false;
      setReportState(null);
      setRoundNumber(1);
      setIndex(0);
      setSelectedId(null);
      setInspectedOptionIds({});
      try {
        const customIds =
          typeof params.wordIds === 'string' && params.wordIds.trim().length > 0
            ? params.wordIds
                .split(',')
                .map((s) => s.trim())
                .filter((s) => s.length > 0)
            : null;
        const parsedLimit =
          typeof params.limit === 'string' && params.limit.trim().length > 0
            ? Number.parseInt(params.limit, 10)
            : null;
        const validLimit = parsedLimit !== null && Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : null;
        const resolvedSource =
          customIds && customIds.length > 0
            ? 'custom'
            : params.source === 'notebook' ||
                params.source === 'mastered' ||
                params.source === 'starred' ||
                params.source === 'learned' ||
                params.source === 'unfamiliar_rank'
              ? params.source
              : params.listId
                ? 'list'
                : 'today';
        const shouldShuffle = !(resolvedSource === 'unfamiliar_rank' && params.keepOrder === '1');
        const res = await loadQuizData(
          {
            source: resolvedSource,
            listId: params.listId || null,
            wordIds: customIds,
            includeMastered: params.includeMastered === '1',
            limit: validLimit,
          },
          {
            dateKey: todayDateKey(),
            bookId: settings.activeBookId,
            dailyNewListQuota: settings.dailyNewListQuota,
            shuffle: shouldShuffle,
          }
        );
        if (!alive) return;
        const orderedItems = shouldShuffle ? shuffleCopy(res.items) : res.items.slice();
        const loadedWords = orderedItems.map((item) => item.word);
        initialWordIdsRef.current = loadedWords.map((w) => w.id);
        resolvedSourceLabelRef.current =
          typeof params.sourceLabel === 'string' && params.sourceLabel.trim().length > 0
            ? params.sourceLabel.trim()
            : params.quizKind === 'diagnostic'
              ? '综合诊断考'
              : res.title || '选择测验';
        resolvedOriginKindRef.current =
          (typeof params.originKind === 'string' && params.originKind.trim().length > 0
            ? (params.originKind.trim() as QuizOriginKind)
            : params.quizKind === 'diagnostic'
              ? 'diagnostic'
              : resolvedSource === 'learned'
                ? 'notebook'
                : (resolvedSource as QuizOriginKind));
        setItems(orderedItems);
        setPool(res.distractorPool.length >= 4 ? res.distractorPool : loadedWords);
        roundStartedAtRef.current = Date.now();
        const prog = await listProgressByWordIds(loadedWords.map((w) => w.id));
        if (alive) setProgressMap(prog);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
      clearAdvanceTimer();
    };
  }, [
    clearAdvanceTimer,
    params.includeMastered,
    params.keepOrder,
    params.limit,
    params.listId,
    params.originKind,
    params.quizKind,
    params.source,
    params.sourceLabel,
    params.wordIds,
    planRevision,
    settings.activeBookId,
    settings.dailyNewListQuota,
  ]);

  const words = useMemo(() => items.map((item) => item.word), [items]);
  const poolById = useMemo(() => {
    const map = new Map<string, Word>();
    for (const w of pool) map.set(w.id, w);
    for (const w of words) map.set(w.id, w);
    return map;
  }, [pool, words]);

  const allOptions = useMemo(() => {
    if (items.length === 0) return [] as QuizChoiceOption[][];
    return buildAllChoiceOptions(items, pool, kind);
  }, [items, pool, kind]);

  const currentItem = items[index] ?? null;
  const currentWord = currentItem?.word ?? null;
  const currentOptions = allOptions[index] ?? [];
  const currentProgress = currentWord ? progressMap[currentWord.id] : undefined;
  const unfamiliarCount = currentProgress?.unfamiliarCount ?? 0;
  const isMastered = currentProgress?.colorTag === 'mastered_green';
  const favorites = useUserContentStore((s) => s.favorites);
  const addFavorite = useUserContentStore((s) => s.addFavorite);
  const removeFavorite = useUserContentStore((s) => s.removeFavorite);
  const savedWordFav = useMemo(
    () =>
      currentWord
        ? favorites.find((f) => f.wordId === currentWord.id && f.title === '收藏单词') ?? null
        : null,
    [currentWord, favorites]
  );
  const inNotebook = savedWordFav !== null;
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  const answered = selectedId !== null;
  const selectedOpt = useMemo(
    () => (selectedId ? currentOptions.find((o) => o.id === selectedId) ?? null : null),
    [currentOptions, selectedId]
  );
  const choiceVerdict: 'idle' | 'correct' | 'wrong' | 'revealed' = !answered
    ? 'idle'
    : selectedId === '__revealed__'
      ? 'revealed'
      : selectedOpt?.isCorrect
        ? 'correct'
        : 'wrong';

  useEffect(() => {
    if (!currentWord || reportState !== null) return;
    telemetryRef.current.beginWord(
      {
        id: currentWord.id,
        spelling: currentWord.spelling,
        meaning: formatConciseMeaningLine(currentWord.meanings),
        unfamiliarSnapshot: progressMap[currentWord.id]?.unfamiliarCount ?? 0,
      },
      roundNumber
    );
  }, [currentWord?.id, index, reportState, roundNumber]);

  useEffect(() => {
    if (currentWord && (kind === 'en_to_zh' || kind === 'audio_to_zh')) {
      void audioService.speakWord(currentWord.spelling, accent);
    }
  }, [currentWord, kind, accent]);

  const goExit = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const startRetryWrongRound = useCallback(
    (wrongItems: QuizWordItem[]) => {
      clearAdvanceTimer();
      const nextDeck = shuffleCopy(wrongItems);
      penalizedInRoundRef.current.clear();
      roundWrongItemsRef.current = [];
      answeredChoiceByIndexRef.current = {};
      finishingRoundRef.current = false;
      roundStartedAtRef.current = Date.now();
      setReportState(null);
      setItems(nextDeck);
      setRoundNumber((r) => r + 1);
      setIndex(0);
      setSelectedId(null);
      setInspectedOptionIds({});
    },
    [clearAdvanceTimer]
  );

  /** 返回上一题：恢复上一题的作答状态，支持回看干扰项、听发音或长按查词典 */
  const handleGoPrevious = useCallback(() => {
    if (index <= 0) return;
    clearAdvanceTimer();
    if (hapticFeedback) hapticKeyAction();
    telemetryRef.current.recordGoPrevious();
    const prevIdx = index - 1;
    setIndex(prevIdx);
    setSelectedId(answeredChoiceByIndexRef.current[prevIdx] ?? null);
    setInspectedOptionIds({});
  }, [clearAdvanceTimer, hapticFeedback, index]);

  const advanceNext = useCallback(() => {
    clearAdvanceTimer();
    if (index + 1 < items.length) {
      const nextIdx = index + 1;
      setIndex(nextIdx);
      setSelectedId(answeredChoiceByIndexRef.current[nextIdx] ?? null);
      setInspectedOptionIds({});
    } else {
      if (finishingRoundRef.current) return;
      finishingRoundRef.current = true;
      const now = Date.now();
      const wrongList = roundWrongItemsRef.current.slice();
      const roundTotal = Math.max(1, items.length);
      const roundRec: QuizRoundRecord = {
        roundNumber,
        totalCount: roundTotal,
        wrongCount: wrongList.length,
        errorPct: Math.round((wrongList.length / roundTotal) * 1000) / 10,
        durationMs: Math.max(1000, now - roundStartedAtRef.current),
      };
      const nextRounds = completedRoundsRef.current
        .filter((r) => r.roundNumber !== roundNumber)
        .concat(roundRec);
      completedRoundsRef.current = nextRounds;

      // 完整保留本场每一个词的小动作轨迹
      const fullOutcomes = telemetryRef.current.exportOutcomes();

      void finishQuizSession(items.length, todayDateKey());
      void upsertQuizHistoryRecord({
        id: sessionIdRef.current,
        startedAt: sessionStartedAtRef.current,
        finishedAt: now,
        dateKey: todayDateKey(),
        quizKind: params.quizKind === 'diagnostic' ? 'diagnostic' : 'normal',
        mode: 'choice',
        sourceKind: resolvedOriginKindRef.current,
        sourceLabel: resolvedSourceLabelRef.current,
        listId: params.listId || null,
        initialWordIds: initialWordIdsRef.current.slice(),
        rounds: nextRounds,
        wordOutcomes: fullOutcomes,
      }).then((savedRecord) => {
        setReportState({
          record: savedRecord,
          pendingWrongItems: wrongList,
        });
      });
    }
  }, [clearAdvanceTimer, index, items.length, params.listId, params.quizKind, roundNumber]);

  const recordRoundWrong = useCallback(
    async (
      item: QuizWordItem,
      modeKind: 'wrong_option' | 'reveal_answer',
      confusedSpelling?: string,
      optionLabel?: string
    ) => {
      if (penalizedInRoundRef.current.has(item.word.id)) return;
      penalizedInRoundRef.current.add(item.word.id);
      roundWrongItemsRef.current.push(item);
      const updated = await adjustWordUnfamiliarCount(item.word.id, 1);
      setProgressMap((prev) => ({ ...prev, [item.word.id]: updated }));
      if (modeKind === 'reveal_answer') {
        telemetryRef.current.recordChoiceRevealAnswer(updated.unfamiliarCount);
      } else {
        telemetryRef.current.recordChoiceWrong(
          confusedSpelling,
          optionLabel,
          updated.unfamiliarCount
        );
      }
    },
    []
  );

  const handleDecrementUnfamiliar = useCallback(() => {
    if (!currentWord) return;
    void adjustWordUnfamiliarCount(currentWord.id, -1).then((updated) => {
      telemetryRef.current.recordDecrementUnfamiliar(updated.unfamiliarCount ?? 0);
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
    });
  }, [currentWord]);

  const handleToggleMastered = useCallback(() => {
    if (!currentWord) return;
    void getOrCreateWordProgress(currentWord.id).then(async (curr) => {
      const becomingMastered = curr.colorTag !== 'mastered_green';
      telemetryRef.current.recordToggleMastered(becomingMastered);
      const next = await upsertWordProgress({
        ...curr,
        colorTag: becomingMastered ? 'mastered_green' : 'known_blue',
        nextReviewDate: becomingMastered ? null : addDaysToDateKey(todayDateKey(), 1),
      });
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: next }));
    });
  }, [currentWord]);

  const handleToggleNotebook = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
    if (savedWordFav) {
      telemetryRef.current.recordToggleBookmark(false);
      void removeFavorite(savedWordFav.id);
      return;
    }
    telemetryRef.current.recordToggleBookmark(true);
    const concise = formatConciseMeaningLine(currentWord.meanings);
    void addFavorite({
      wordId: currentWord.id,
      spelling: currentWord.spelling,
      kind: 'ai_note',
      title: '收藏单词',
      content: concise || currentWord.spelling,
    });
  }, [addFavorite, currentWord, removeFavorite, savedWordFav]);

  const handleOptionPress = async (opt: QuizChoiceOption) => {
    if (!currentWord || !currentItem) return;
    const optWord = poolById.get(opt.wordId) ?? (opt.isCorrect ? currentWord : undefined);
    if (answered) {
      // 用户主动点击其他选项查看对应词义时，取消自动跳题定时器，交给用户点「下一题」
      clearAdvanceTimer();
      setInspectedOptionIds((prev) => ({ ...prev, [opt.id]: !prev[opt.id] }));
      telemetryRef.current.recordInspectOption(optWord?.spelling ?? opt.label);
      if (optWord) void audioService.speakWord(optWord.spelling, accent);
      return;
    }

    if (hapticFeedback) hapticSelection();
    setSelectedId(opt.id);
    answeredChoiceByIndexRef.current[index] = opt.id;
    // 答题判分时播报目标单词发音，强化听觉记忆
    void audioService.speakWord(currentWord.spelling, accent);

    if (opt.isCorrect) {
      if (hapticFeedback) hapticSuccess();
      void audioService.playCorrect();
      telemetryRef.current.recordChoiceCorrect();
      const saved = await commitChoiceAnswer(currentWord.id, true);
      if (saved) {
        setProgressMap((prev) => ({ ...prev, [currentWord.id]: saved }));
      }
      clearAdvanceTimer();
      advanceTimerRef.current = setTimeout(() => {
        advanceNext();
      }, 680);
    } else {
      if (hapticFeedback) hapticError();
      void audioService.playWrong();
      await recordRoundWrong(currentItem, 'wrong_option', optWord?.spelling, opt.label);
      await commitChoiceAnswer(currentWord.id, false);
    }
  };

  const handleRevealOrNext = async () => {
    if (!currentWord || !currentItem) return;
    if (hapticFeedback) hapticKeyAction();
    if (!answered) {
      setSelectedId('__revealed__');
      answeredChoiceByIndexRef.current[index] = '__revealed__';
      void audioService.speakWord(currentWord.spelling, accent);
      if (hapticFeedback) hapticError();
      void audioService.playWrong();
      await recordRoundWrong(currentItem, 'reveal_answer');
      await commitChoiceAnswer(currentWord.id, false);
      return;
    }
    telemetryRef.current.recordManualNext('after_choice');
    advanceNext();
  };

  const handleAiRecommendNextFromReport = useCallback(async () => {
    const rec = reportState?.record ?? null;
    const deck = await buildRecommendedQuizDeck({
      purpose: 'next_after_report',
      bookId: settings.activeBookId,
      targetCount: Math.max(20, Math.min(50, rec?.metrics.totalWords || 30)),
      latestRecord: rec,
    });
    if (deck.wordIds.length === 0) {
      goExit();
      return;
    }
    router.replace({
      pathname: '/study/quiz',
      params: {
        tab: 'choice',
        source: 'custom',
        originKind: 'ai_recommend',
        sourceLabel: 'AI 推荐下一测',
        wordIds: deck.wordIds.join(','),
        includeMastered: '1',
      },
    });
  }, [goExit, reportState?.record, router, settings.activeBookId]);

  if (reportState) {
    return (
      <QuizAnalysisReportView
        record={reportState.record}
        presentation="post_round"
        lastRoundWrongCount={reportState.pendingWrongItems.length}
        onRetryWrong={
          reportState.pendingWrongItems.length > 0
            ? () => startRetryWrongRound(reportState.pendingWrongItems)
            : undefined
        }
        onAiRecommendNext={handleAiRecommendNextFromReport}
        onExit={goExit}
      />
    );
  }

  const phonetic =
    accent === 'uk'
      ? currentWord?.phoneticUk ?? currentWord?.phoneticUs ?? ''
      : currentWord?.phoneticUs ?? currentWord?.phoneticUk ?? '';

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      {/* 子顶栏（已去除重复返回键）：1/N | [熟] 书签 ⚙ */}
      <View style={styles.topBar}>
        <View style={styles.topLeft}>
          <Text style={[styles.counter, { color: theme.textSecondary }]}>
            <Text style={{ color: theme.textPrimary, fontWeight: '700' }}>
              {words.length > 0 ? index + 1 : 0}
            </Text>
            /{words.length}
          </Text>
          {roundNumber > 1 ? (
            <View style={[styles.roundBadge, { backgroundColor: theme.semantic.peach.bg }]}>
              <Text style={{ color: theme.semantic.peach.fg, fontSize: 11, fontWeight: '700' }}>
                第 {roundNumber} 轮错词
              </Text>
            </View>
          ) : null}
        </View>

        <View style={styles.topRight}>
          <Pressable
            style={[
              styles.smallBadgeBtn,
              {
                borderColor: isMastered ? theme.accent : theme.textSecondary,
                backgroundColor: isMastered ? theme.accentSoft : 'transparent',
              },
            ]}
            onPress={handleToggleMastered}
          >
            <Text style={{ color: isMastered ? theme.accent : theme.textPrimary, fontSize: 12, fontWeight: '600' }}>
              熟
            </Text>
          </Pressable>

          <Pressable style={styles.iconBtn} onPress={handleToggleNotebook}>
            <LineIcon
              name="bookmark"
              size={18}
              filled={inNotebook}
              color={inNotebook ? theme.accent : theme.textPrimary}
            />
          </Pressable>

          <Pressable style={styles.iconBtn} onPress={() => setSettingsOpen(true)}>
            <LineIcon name="sliders" size={18} color={theme.textPrimary} />
          </Pressable>
        </View>
      </View>

      {/* 顶部判分结果提示 / 操作提示条 */}
      {choiceVerdict !== 'idle' ? (
        <View
          style={[
            styles.tipBar,
            {
              backgroundColor:
                choiceVerdict === 'correct'
                  ? 'rgba(46, 184, 138, 0.14)'
                  : 'rgba(229, 115, 115, 0.15)',
            },
          ]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
            <LineIcon
              name={choiceVerdict === 'correct' ? 'check-circle' : 'alert-circle'}
              size={15}
              color={choiceVerdict === 'correct' ? theme.success : theme.danger}
            />
            <Text
              style={[
                styles.tipText,
                {
                  color: choiceVerdict === 'correct' ? theme.success : theme.danger,
                  fontWeight: '700',
                },
              ]}
              numberOfLines={1}
            >
              {choiceVerdict === 'correct'
                ? '答对了 · 精准掌握'
                : choiceVerdict === 'revealed'
                  ? '已显示答案 · 点选项可听音对比'
                  : '再记一遍 · 点其他选项可对比词义'}
            </Text>
          </View>
        </View>
      ) : showTip ? (
        <View style={[styles.tipBar, { backgroundColor: theme.card }]}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
            <LineIcon name="info" size={14} color={theme.accent} />
            <Text style={[styles.tipText, { color: theme.textSecondary }]} numberOfLines={1}>
              点选即刻判分；答题后可点击其他选项看对应词义，长按打开词典卡
            </Text>
          </View>
          <Pressable hitSlop={8} onPress={() => setShowTip(false)}>
            <LineIcon name="x" size={14} color={theme.textTertiary} />
          </Pressable>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : currentWord ? (
        <View style={styles.body}>
          {/* 题干区 */}
          <Pressable
            style={styles.stemBox}
            onPress={() => {
              telemetryRef.current.recordAudioPlay(answered ? 'after_answer' : 'before_submit');
              void audioService.speakWord(currentWord.spelling, accent);
            }}
          >
            {kind === 'en_to_zh' ? (
              <>
                <Text style={[styles.stemWord, { color: theme.textPrimary }]}>
                  {currentWord.spelling}
                </Text>
                <View style={styles.phoneticRow}>
                  <View style={[styles.accentTag, { backgroundColor: theme.sunken }]}>
                    <Text style={{ color: theme.textSecondary, fontSize: 11 }}>
                      {accent === 'uk' ? '英' : '美'}
                    </Text>
                  </View>
                  {phonetic.length > 0 ? (
                    <Text style={{ color: theme.textSecondary, fontSize: 13 }}>{phonetic}</Text>
                  ) : null}
                  <LineIcon name="volume-2" size={15} color={theme.accent} />
                </View>
              </>
            ) : kind === 'audio_to_zh' ? (
              <View style={{ alignItems: 'center', gap: 10 }}>
                <View
                  style={[
                    styles.audioStemCircle,
                    { backgroundColor: theme.card, borderColor: theme.cardBorder },
                  ]}
                >
                  <LineIcon name="volume-2" size={26} color={theme.accent} />
                </View>
                <Text style={{ color: answered ? theme.textPrimary : theme.textSecondary, fontSize: answered ? 24 : 13, fontWeight: answered ? '700' : '500' }}>
                  {answered ? currentWord.spelling : '点击重播发音，选择对应中文释义'}
                </Text>
              </View>
            ) : (
              <Text style={[styles.stemZh, { color: theme.textPrimary }]}>
                {currentWord.meanings.map((m) => `${m.pos}${m.zh}`).join('；') || '暂无释义'}
              </Text>
            )}
          </Pressable>

          {/* 4 个大圆角选项框：明确绿 ✓ / 红 ✕ 对错检测 */}
          <View style={styles.optionsWrap}>
            {currentOptions.map((opt: QuizChoiceOption) => {
              const isSelected = selectedId === opt.id;
              const showRight = answered && opt.isCorrect;
              const showWrong = answered && isSelected && !opt.isCorrect;
              const inspected = Boolean(inspectedOptionIds[opt.id]);
              const optWord = poolById.get(opt.wordId) ?? (opt.isCorrect ? currentWord : undefined);

              const borderColor = showRight
                ? theme.success
                : showWrong
                  ? theme.danger
                  : theme.cardBorder;
              const bgColor = showRight
                ? 'rgba(46, 184, 138, 0.14)'
                : showWrong
                  ? 'rgba(229, 115, 115, 0.15)'
                  : theme.card;

              return (
                <Pressable
                  key={opt.id}
                  style={[
                    styles.optionCard,
                    {
                      backgroundColor: bgColor,
                      borderColor,
                      borderWidth: showRight || showWrong ? 1.5 : 1,
                    },
                  ]}
                  onPress={() => void handleOptionPress(opt)}
                  onLongPress={() => {
                    clearAdvanceTimer();
                    const targetObj = optWord ?? currentWord;
                    telemetryRef.current.recordOpenDictionary(targetObj.spelling);
                    openWordSheet({
                      word: targetObj.spelling,
                      wordObj: targetObj,
                      source: 'manual',
                    });
                  }}
                >
                  <View style={styles.optionHeaderRow}>
                    <Text
                      style={[
                        styles.optionLabel,
                        {
                          flex: 1,
                          fontWeight: showRight || showWrong ? '700' : '500',
                          color: showRight
                            ? theme.success
                            : showWrong
                              ? theme.danger
                              : theme.textPrimary,
                        },
                      ]}
                    >
                      {opt.label}
                    </Text>

                    {showRight ? (
                      <View style={[styles.verdictBadge, { backgroundColor: theme.success }]}>
                        <LineIcon name="check" size={13} color="#FFFFFF" />
                      </View>
                    ) : showWrong ? (
                      <View style={[styles.verdictBadge, { backgroundColor: theme.danger }]}>
                        <LineIcon name="x" size={13} color="#FFFFFF" />
                      </View>
                    ) : null}
                  </View>

                  {answered && (inspected || showRight || showWrong) && optWord && (
                    <Text style={{ color: theme.textSecondary, fontSize: 12.5, marginTop: 5 }}>
                      {kind === 'zh_to_en'
                        ? optWord.meanings.map((m) => `${m.pos}${m.zh}`).join('；')
                        : optWord.spelling}
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : (
        <View style={styles.center}>
          <Text style={{ color: theme.textSecondary }}>暂无可测试的单词</Text>
        </View>
      )}

      {/* 底栏：左下 [‹ 上一题] + (不熟度 -) | 右 [看答案 / 下一题 ›] */}
      <View style={styles.bottomBar}>
        <View style={styles.bottomLeftGroup}>
          {index > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="返回上一题"
              hitSlop={6}
              onPress={handleGoPrevious}
              style={({ pressed }) => [
                styles.prevWordPill,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              <LineIcon name="chevron-left" size={14} color={theme.accent} />
              <Text
                numberOfLines={1}
                style={{ color: theme.accent, fontSize: 13, fontWeight: '700' }}
              >
                上一题
              </Text>
            </Pressable>
          ) : null}

          <View style={[styles.unfamiliarPill, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
            <View style={[styles.unfamiliarCircle, { backgroundColor: stripColors.bg }]}>
              <Text style={{ color: stripColors.text, fontSize: 12, fontWeight: '700' }}>
                {unfamiliarCount}
              </Text>
            </View>
            <Pressable style={styles.minusBtn} hitSlop={8} onPress={handleDecrementUnfamiliar}>
              <LineIcon name="minus" size={16} color={theme.textPrimary} />
            </Pressable>
          </View>
        </View>

        <Pressable
          style={[
            styles.answerBtn,
            { backgroundColor: answered ? theme.accent : theme.card, borderColor: theme.cardBorder },
          ]}
          onPress={() => void handleRevealOrNext()}
        >
          <Text
            style={{
              color: answered ? theme.onAccent : theme.accent,
              fontSize: 14,
              fontWeight: '700',
            }}
          >
            {answered ? '下一题' : '看答案'}
          </Text>
          {answered ? (
            <LineIcon name="chevron-right" size={15} color={theme.onAccent} />
          ) : null}
        </Pressable>
      </View>

      {/* 模式切换弹窗 */}
      <Modal visible={settingsOpen} transparent animationType="fade" onRequestClose={() => setSettingsOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setSettingsOpen(false)}>
          <Pressable style={[styles.sheetCard, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>选择题模式</Text>
            <View style={styles.pillRow}>
              {(
                [
                  { key: 'en_to_zh', label: '英选汉（4选1）' },
                  { key: 'zh_to_en', label: '汉选英（4选1）' },
                  { key: 'audio_to_zh', label: '听音选义（4选1）' },
                ] as const
              ).map((opt) => {
                const active = kind === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                    onPress={() => {
                      clearAdvanceTimer();
                      setKind(opt.key);
                      setSelectedId(null);
                      setInspectedOptionIds({});
                      setSettingsOpen(false);
                    }}
                  >
                    <Text style={{ color: active ? theme.onAccent : theme.textPrimary, fontWeight: '600' }}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
  },
  topLeft: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  topRight: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  iconBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backGlyph: { fontSize: 30, lineHeight: 32 },
  counter: { fontSize: 15 },
  smallBadgeBtn: {
    width: 26,
    height: 26,
    borderRadius: 6,
    borderWidth: 1.2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tipBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: spacing.lg,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radius.md,
  },
  tipText: { fontSize: 12, flex: 1, marginRight: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  body: {
    flex: 1,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: 18,
  },
  stemBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 30,
  },
  stemWord: {
    fontSize: 32,
    fontWeight: '700',
    letterSpacing: 0.3,
  },
  stemZh: {
    fontSize: 22,
    fontWeight: '600',
    textAlign: 'center',
    lineHeight: 32,
  },
  phoneticRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 10,
  },
  accentTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  optionsWrap: {
    gap: 12,
  },
  optionCard: {
    borderRadius: radius.lg,
    borderWidth: 1,
    paddingHorizontal: 18,
    paddingVertical: 18,
  },
  optionLabel: {
    fontSize: 15,
    fontWeight: '500',
    lineHeight: 22,
  },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingBottom: 22,
    paddingTop: 10,
  },
  bottomLeftGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  unfamiliarPill: {
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 4,
    gap: 10,
    paddingRight: 14,
  },
  unfamiliarCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  minusBtn: { paddingHorizontal: 4 },
  answerBtn: {
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  roundBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: radius.pill,
  },
  prevWordPill: {
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  optionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  verdictBadge: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  audioStemCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 20,
    paddingBottom: 32,
  },
  sheetTitle: { fontSize: 16, fontWeight: '700', marginBottom: 14 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  pill: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: radius.pill },
});
