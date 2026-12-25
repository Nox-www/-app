/**
 * src/features/ext-quiz-spelling/SpellingDictationScreen.tsx
 * --------------------------------------------------------
 * 图6「单词拼写」极简重构页（100% 跟随双主题）：
 *   - 顶栏：< 1/N | 右侧 [熟] ☆ ⚙
 *   - 中部：青色光标横线输入 + 下方词性释义 + 可选音节格提示
 *   - 底栏：左 ( 不熟悉度数字  - ) | 正中圆形音频播放键（按一下播发音） | 右 ✓ 校验提交
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { audioService, KEY_TAP_STYLE_OPTIONS } from '@core/audio/AudioService';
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
  hapticConfirm,
  hapticError,
  hapticKeyAction,
  hapticKeyTap,
  hapticSelection,
  hapticSuccess,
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

import { LetterKeyboard } from './LetterKeyboard';
import { loadQuizData, shuffleCopy } from './quizData';
import { useQuizPrefsStore } from './quizPrefs';
import { commitSpellingResult, finishQuizSession, recordSpellingError } from './progressOps';
import {
  compareSpelling,
  normalizeSpellingInput,
  resolveSyllables,
} from './spellingUtils';

export function SpellingDictationScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{
    listId?: string;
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
  const accent = settings.accent;

  const inputMode = useQuizPrefsStore((s) => s.inputMode);
  const setInputMode = useQuizPrefsStore((s) => s.setInputMode);
  const keyTapSound = useQuizPrefsStore((s) => s.keyTapSound);
  const setKeyTapSound = useQuizPrefsStore((s) => s.setKeyTapSound);
  const keyTapStyle = useQuizPrefsStore((s) => s.keyTapStyle);
  const setKeyTapStyle = useQuizPrefsStore((s) => s.setKeyTapStyle);
  const hapticFeedback = useQuizPrefsStore((s) => s.hapticFeedback);
  const setHapticFeedback = useQuizPrefsStore((s) => s.setHapticFeedback);
  const hydratePrefs = useQuizPrefsStore((s) => s.hydrate);

  const [words, setWords] = useState<Word[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, WordStudyProgress>>({});
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(true);

  const [input, setInput] = useState('');
  const [lastCheckedInput, setLastCheckedInput] = useState('');
  const [verdict, setVerdict] = useState<'idle' | 'correct' | 'wrong'>('idle');
  const [hadErrorOnWord, setHadErrorOnWord] = useState(false);
  const [roundNumber, setRoundNumber] = useState(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reportState, setReportState] = useState<{
    record: QuizSessionRecord;
    pendingWrongWords: Word[];
  } | null>(null);

  const favorites = useUserContentStore((s) => s.favorites);
  const addFavorite = useUserContentStore((s) => s.addFavorite);
  const removeFavorite = useUserContentStore((s) => s.removeFavorite);

  // 每轮错词集合 + 本轮已扣过不熟度的词集合（确保单轮测验内同一词最多只累计 1 次不熟悉度）
  const penalizedInRoundRef = useRef<Set<string>>(new Set());
  const roundWrongWordsRef = useRef<Word[]>([]);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);

  // 整场测验会话遥测（支撑方案 A 多轮加权错误率、逐词全量小动作轨迹、历史报告、错误率趋势曲线）
  const sessionIdRef = useRef<string>(createQuizSessionId());
  const sessionStartedAtRef = useRef<number>(Date.now());
  const roundStartedAtRef = useRef<number>(Date.now());
  const initialWordIdsRef = useRef<string[]>([]);
  const completedRoundsRef = useRef<QuizRoundRecord[]>([]);
  const telemetryRef = useRef<QuizSessionTelemetryTracker>(new QuizSessionTelemetryTracker());
  const resolvedSourceLabelRef = useRef<string>('拼写测验');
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
    void hydratePrefs();
    let alive = true;
    (async () => {
      setLoading(true);
      penalizedInRoundRef.current.clear();
      roundWrongWordsRef.current = [];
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
      setInput('');
      setLastCheckedInput('');
      setVerdict('idle');
      setHadErrorOnWord(false);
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
        const loadedWords = shouldShuffle
          ? shuffleCopy(res.items.map((item) => item.word))
          : res.items.map((item) => item.word);
        initialWordIdsRef.current = loadedWords.map((w) => w.id);
        resolvedSourceLabelRef.current =
          typeof params.sourceLabel === 'string' && params.sourceLabel.trim().length > 0
            ? params.sourceLabel.trim()
            : params.quizKind === 'diagnostic'
              ? '综合诊断考'
              : res.title || '拼写测验';
        resolvedOriginKindRef.current =
          (typeof params.originKind === 'string' && params.originKind.trim().length > 0
            ? (params.originKind.trim() as QuizOriginKind)
            : params.quizKind === 'diagnostic'
              ? 'diagnostic'
              : resolvedSource === 'learned'
                ? 'notebook'
                : (resolvedSource as QuizOriginKind));
        setWords(loadedWords);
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
    hydratePrefs,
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

  const currentWord = words[index] ?? null;
  const currentProgress = currentWord ? progressMap[currentWord.id] : undefined;
  const unfamiliarCount = currentProgress?.unfamiliarCount ?? 0;
  const isMastered = currentProgress?.colorTag === 'mastered_green';
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  const savedWordFav = useMemo(
    () =>
      currentWord
        ? favorites.find((f) => f.wordId === currentWord.id && f.title === '收藏单词') ?? null
        : null,
    [currentWord, favorites]
  );
  const isBookmarked = savedWordFav !== null;

  const currentSyllables = useMemo(() => {
    if (!currentWord) return [] as string[];
    const syl = resolveSyllables(currentWord);
    return syl.length > 0 ? syl : [currentWord.spelling];
  }, [currentWord]);

  // 每次切换到新单词或进入新轮次，初始化本题小动作光标与起手计时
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

  // 首次拼写时不自动播放音频，仅在用户主动点击下方音频提示按钮时才播放（并记录本次听音微动作）
  const playCurrentAudio = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
    const phase =
      verdict === 'wrong'
        ? 'after_wrong'
        : verdict === 'correct'
          ? 'after_answer'
          : 'before_submit';
    telemetryRef.current.recordAudioPlay(phase, input);
    void audioService.speakWord(currentWord.spelling, accent);
  }, [accent, currentWord, input, verdict]);

  const handleDecrementUnfamiliar = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
    void adjustWordUnfamiliarCount(currentWord.id, -1).then((updated) => {
      telemetryRef.current.recordDecrementUnfamiliar(updated.unfamiliarCount ?? 0);
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
    });
  }, [currentWord]);

  const handleToggleMastered = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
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

  const handleToggleBookmark = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
    if (savedWordFav) {
      telemetryRef.current.recordToggleBookmark(false);
      void removeFavorite(savedWordFav.id);
      return;
    }
    telemetryRef.current.recordToggleBookmark(true);
    const meaningSummary = formatConciseMeaningLine(currentWord.meanings);
    void addFavorite({
      wordId: currentWord.id,
      spelling: currentWord.spelling,
      kind: 'ai_note',
      title: '收藏单词',
      content: meaningSummary || currentWord.spelling,
    });
  }, [addFavorite, currentWord, removeFavorite, savedWordFav]);

  const goExit = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  /** 返回上一题（取消自动跳题定时器，回退到上一个单词重新拼写或复核） */
  const handleGoPrevious = useCallback(() => {
    if (index <= 0) return;
    clearAdvanceTimer();
    if (hapticFeedback) hapticKeyAction();
    if (keyTapSound) void audioService.playKeyTap('backspace', 'backspace');
    telemetryRef.current.recordGoPrevious();
    setIndex((i) => Math.max(0, i - 1));
    setInput('');
    setLastCheckedInput('');
    setVerdict('idle');
    setHadErrorOnWord(false);
    setTimeout(() => {
      if (inputMode === 'system') inputRef.current?.focus();
    }, 60);
  }, [clearAdvanceTimer, hapticFeedback, index, inputMode, keyTapSound]);

  const startRetryWrongRound = useCallback((wrongWords: Word[]) => {
    const nextDeck = shuffleCopy(wrongWords);
    penalizedInRoundRef.current.clear();
    roundWrongWordsRef.current = [];
    finishingRoundRef.current = false;
    roundStartedAtRef.current = Date.now();
    setReportState(null);
    setWords(nextDeck);
    setRoundNumber((r) => r + 1);
    setIndex(0);
    setInput('');
    setLastCheckedInput('');
    setVerdict('idle');
    setHadErrorOnWord(false);
  }, []);

  const advanceNext = useCallback(() => {
    clearAdvanceTimer();
    if (index + 1 < words.length) {
      setIndex((i) => i + 1);
      setInput('');
      setLastCheckedInput('');
      setVerdict('idle');
      setHadErrorOnWord(false);
      setTimeout(() => {
        if (inputMode === 'system') inputRef.current?.focus();
      }, 60);
    } else {
      if (finishingRoundRef.current) return;
      finishingRoundRef.current = true;
      const now = Date.now();
      const wrongList = roundWrongWordsRef.current.slice();
      const roundTotal = Math.max(1, words.length);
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

      // 完整保留本场每一个词的小动作轨迹（含听音后写对、错拼原样、看答案重拼等）
      const fullOutcomes = telemetryRef.current.exportOutcomes();

      void finishQuizSession(words.length, todayDateKey());
      void upsertQuizHistoryRecord({
        id: sessionIdRef.current,
        startedAt: sessionStartedAtRef.current,
        finishedAt: now,
        dateKey: todayDateKey(),
        quizKind: params.quizKind === 'diagnostic' ? 'diagnostic' : 'normal',
        mode: 'spelling',
        sourceKind: resolvedOriginKindRef.current,
        sourceLabel: resolvedSourceLabelRef.current,
        listId: params.listId || null,
        initialWordIds: initialWordIdsRef.current.slice(),
        rounds: nextRounds,
        wordOutcomes: fullOutcomes,
      }).then((savedRecord) => {
        setReportState({
          record: savedRecord,
          pendingWrongWords: wrongList,
        });
      });
    }
  }, [clearAdvanceTimer, index, inputMode, params.listId, params.quizKind, roundNumber, words.length]);

  const handleSubmit = useCallback(async () => {
    if (!currentWord) return;
    if (verdict === 'correct') {
      if (hapticFeedback) hapticKeyAction();
      telemetryRef.current.recordManualNext('after_correct');
      advanceNext();
      return;
    }
    if (hapticFeedback) hapticConfirm();
    const cleaned = normalizeSpellingInput(input);
    // compareSpelling(标准答案, 用户输入) 返回对象，必须取 .isCorrect 才是真正的判分结果
    const isOk = compareSpelling(currentWord.spelling, cleaned).isCorrect;

    // 每次检查无论正确与否，都会播报该单词标准发音
    void audioService.speakWord(currentWord.spelling, accent);

    if (isOk) {
      clearAdvanceTimer();
      setVerdict('correct');
      setLastCheckedInput(input);
      if (hapticFeedback) hapticSuccess();
      void audioService.playCorrect();
      telemetryRef.current.recordSpellingCorrect(cleaned);
      const saved = await commitSpellingResult(currentWord.id, 'correct', hadErrorOnWord ? 1 : 0);
      if (saved) {
        setProgressMap((prev) => ({ ...prev, [currentWord.id]: saved }));
      }
      advanceTimerRef.current = setTimeout(() => {
        advanceNext();
      }, 750);
    } else {
      // 检查到拼写错误：标红对比并强制重新拼写，不自动跳转
      setVerdict('wrong');
      setLastCheckedInput(input);
      setInput('');
      setHadErrorOnWord(true);
      if (hapticFeedback) hapticError();
      void audioService.playWrong();
      // 同步占位，确保一轮测验内同一词无论连错几次都只精确累计 +1，杜绝异步竞态漏记或重记
      const shouldPenalize = !penalizedInRoundRef.current.has(currentWord.id);
      let nextUnfam: number | undefined;
      if (shouldPenalize) {
        penalizedInRoundRef.current.add(currentWord.id);
        roundWrongWordsRef.current.push(currentWord);
        const updated = await adjustWordUnfamiliarCount(currentWord.id, 1);
        nextUnfam = updated.unfamiliarCount;
        setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
      }
      telemetryRef.current.recordSpellingWrong(cleaned, nextUnfam);
      await recordSpellingError(currentWord.id, cleaned);
      setTimeout(() => {
        if (inputMode === 'system') inputRef.current?.focus();
      }, 40);
    }
  }, [accent, advanceNext, clearAdvanceTimer, currentWord, hadErrorOnWord, hapticFeedback, input, inputMode, verdict]);

  /** 手动点击「下一个」：跳转前先做检查并播报音频，随后跳转下一词 */
  const handleManualNext = useCallback(async () => {
    if (!currentWord) return;
    if (hapticFeedback) hapticKeyAction();
    if (verdict === 'correct') {
      telemetryRef.current.recordManualNext('after_correct');
      advanceNext();
      return;
    }

    const cleaned = normalizeSpellingInput(input);
    const isOk = compareSpelling(currentWord.spelling, cleaned).isCorrect;

    // 跳转前统一执行检查，无论正确与否都播放标准发音
    void audioService.speakWord(currentWord.spelling, accent);
    if (isOk) {
      if (hapticFeedback) hapticSuccess();
      telemetryRef.current.recordSpellingCorrect(cleaned);
      const saved = await commitSpellingResult(currentWord.id, 'correct', hadErrorOnWord ? 1 : 0);
      if (saved) {
        setProgressMap((prev) => ({ ...prev, [currentWord.id]: saved }));
      }
    } else {
      const shouldPenalize = !penalizedInRoundRef.current.has(currentWord.id);
      let nextUnfam: number | undefined;
      if (shouldPenalize) {
        penalizedInRoundRef.current.add(currentWord.id);
        roundWrongWordsRef.current.push(currentWord);
        const updated = await adjustWordUnfamiliarCount(currentWord.id, 1);
        nextUnfam = updated.unfamiliarCount;
        setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
      }
      if (verdict === 'idle' || cleaned.length > 0) {
        telemetryRef.current.recordSpellingWrong(cleaned, nextUnfam);
        await recordSpellingError(currentWord.id, cleaned);
      }
      telemetryRef.current.recordManualNext(
        verdict === 'wrong' || hadErrorOnWord ? 'skipped_after_wrong' : 'skipped_unanswered'
      );
    }
    advanceNext();
  }, [accent, advanceNext, currentWord, hadErrorOnWord, hapticFeedback, input, verdict]);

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
        tab: 'spelling',
        source: 'custom',
        originKind: 'ai_recommend',
        sourceLabel: 'AI 推荐下一测',
        wordIds: deck.wordIds.join(','),
        includeMastered: '1',
      },
    });
  }, [goExit, reportState?.record, router, settings.activeBookId]);

  // 图4样式：逐音节比对用户输入与目标单词（对字深色、错字珊瑚红、缺失珊瑚红下划线、音节间青蓝圆点 ·）
  const renderSyllableDiffRow = () => {
    const typedChars = Array.from(normalizeSpellingInput(lastCheckedInput).replace(/\s+/g, ''));
    let cursor = 0;
    const nodes: React.ReactNode[] = [];
    const dotColor = '#26B5C8';
    const errColor = '#E6536C';

    currentSyllables.forEach((syl, sIdx) => {
      if (sIdx > 0) {
        nodes.push(
          <Text key={`dot_${sIdx}`} style={[styles.syllableDot, { color: dotColor }]}>
            ·
          </Text>
        );
      }
      const sylChars = Array.from(syl);
      const renderedChars: React.ReactNode[] = [];
      let missingCount = 0;

      for (let cIdx = 0; cIdx < sylChars.length; cIdx += 1) {
        const expected = sylChars[cIdx].toLowerCase();
        const actual = typedChars[cursor];
        cursor += 1;
        if (actual === undefined) {
          missingCount += 1;
        } else {
          if (missingCount > 0) {
            renderedChars.push(
              <View
                key={`miss_${sIdx}_${cIdx}`}
                style={[styles.missingSlot, { width: Math.max(14, missingCount * 14), borderBottomColor: errColor }]}
              />
            );
            missingCount = 0;
          }
          const matched = actual.toLowerCase() === expected;
          renderedChars.push(
            <Text
              key={`ch_${sIdx}_${cIdx}`}
              style={[styles.diffChar, { color: matched ? theme.textPrimary : errColor }]}
            >
              {actual}
            </Text>
          );
        }
      }
      if (missingCount > 0) {
        renderedChars.push(
          <View
            key={`miss_tail_${sIdx}`}
            style={[styles.missingSlot, { width: Math.max(16, missingCount * 15), borderBottomColor: errColor }]}
          />
        );
      }
      nodes.push(
        <View key={`syl_${sIdx}`} style={styles.diffSyllableGroup}>
          {renderedChars}
        </View>
      );
    });

    if (cursor < typedChars.length) {
      nodes.push(
        <Text key="extra_tail" style={[styles.diffChar, { color: errColor }]}>
          {typedChars.slice(cursor).join('')}
        </Text>
      );
    }

    return <View style={styles.diffRow}>{nodes}</View>;
  };

  if (reportState) {
    return (
      <QuizAnalysisReportView
        record={reportState.record}
        presentation="post_round"
        lastRoundWrongCount={reportState.pendingWrongWords.length}
        onRetryWrong={
          reportState.pendingWrongWords.length > 0
            ? () => startRetryWrongRound(reportState.pendingWrongWords)
            : undefined
        }
        onAiRecommendNext={handleAiRecommendNextFromReport}
        onExit={goExit}
      />
    );
  }

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: theme.bg }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* 子顶栏（已去除重复返回键）：1/N | 右侧 [熟] 书签 ⚙ */}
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

          <Pressable style={styles.iconBtn} onPress={handleToggleBookmark}>
            <LineIcon
              name="bookmark"
              size={18}
              filled={isBookmarked}
              color={isBookmarked ? theme.accent : theme.textPrimary}
            />
          </Pressable>

          <Pressable style={styles.iconBtn} onPress={() => setSettingsOpen(true)}>
            <LineIcon name="sliders" size={18} color={theme.textPrimary} />
          </Pressable>
        </View>
      </View>

      {/* 中部：单行原位拼写输入；拼错时原行展示红字音节比对 + 下方音节答案，开始重拼即恢复原单行输入 */}
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : currentWord ? (
        <Pressable
          style={styles.center}
          onPress={() => {
            if (inputMode === 'system') inputRef.current?.focus();
          }}
        >
          <View
            style={[
              styles.inputUnderlineWrap,
              {
                borderBottomColor:
                  verdict === 'correct' ? theme.success : theme.divider,
              },
            ]}
          >
            {verdict === 'wrong' && input.length === 0 ? (
              <View pointerEvents="none" style={styles.diffOverlay}>
                {renderSyllableDiffRow()}
              </View>
            ) : verdict === 'correct' ? (
              <View pointerEvents="none" style={styles.diffOverlay}>
                <Text style={[styles.syllableAnswer, { color: theme.success }]}>
                  {currentSyllables.join('·')}
                </Text>
              </View>
            ) : null}

            <TextInput
              ref={inputRef}
              value={verdict === 'correct' ? '' : input}
              onChangeText={(txt) => {
                if (txt.length > input.length) {
                  if (hapticFeedback) hapticKeyTap();
                  if (keyTapSound) {
                    const lastCh = txt.charAt(txt.length - 1);
                    void audioService.playKeyTap(lastCh === ' ' ? 'space' : lastCh);
                  }
                } else if (txt.length < input.length) {
                  if (hapticFeedback) hapticKeyAction();
                  if (keyTapSound) void audioService.playKeyTap('backspace', 'backspace');
                }
                telemetryRef.current.onSpellingInputChange(txt);
                setInput(txt);
                if (verdict !== 'idle' && txt.length > 0) {
                  setVerdict('idle');
                }
              }}
              caretHidden={verdict !== 'idle' && input.length === 0}
              showSoftInputOnFocus={inputMode === 'system'}
              autoFocus={inputMode === 'system'}
              autoCapitalize="none"
              autoCorrect={false}
              selectionColor={theme.accent}
              placeholder=" "
              placeholderTextColor="transparent"
              returnKeyType="done"
              onSubmitEditing={() => void handleSubmit()}
              style={[
                styles.spellingInput,
                Platform.OS === 'web' ? ({ outlineStyle: 'none' } as object) : null,
                {
                  color:
                    verdict !== 'idle' && input.length === 0
                      ? 'transparent'
                      : theme.textPrimary,
                },
              ]}
            />
          </View>

          {verdict === 'wrong' && input.length === 0 ? (
            <>
              <Text style={[styles.syllableAnswerBelow, { color: theme.textPrimary }]}>
                {currentSyllables.join('·')}
              </Text>
              <Text style={[styles.gentleStatusHint, { color: theme.textTertiary }]}>
                对照音节再拼一遍，或点右下角跳过
              </Text>
            </>
          ) : verdict === 'correct' ? (
            <Text style={[styles.gentleStatusHint, { color: theme.success }]}>
              拼对了 · 记得很牢
            </Text>
          ) : null}

          <Text style={[styles.meaningText, { color: theme.textPrimary }]}>
            {currentWord.meanings.map((m) => `${m.pos}${m.zh}`).join('；') || '暂无释义'}
          </Text>
        </Pressable>
      ) : (
        <View style={styles.center}>
          <Text style={{ color: theme.textSecondary }}>暂无拼写词表</Text>
        </View>
      )}

      {/* 底栏：左下 [‹ 上一题] + (不熟悉度 -) | 正中圆形音频提示键（仅点击才播音） | 右单键合并（检查 ✓ / 错后未重拼时变为 下一个 ›） */}
      <View style={styles.bottomRow}>
        <View style={styles.bottomSideLeft}>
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
                style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}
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
              <LineIcon name="minus" size={15} color={theme.textPrimary} />
            </Pressable>
          </View>
        </View>

        <Pressable
          style={[styles.audioCircleBtn, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
          onPress={playCurrentAudio}
        >
          <LineIcon name="volume-2" size={20} color={theme.accent} />
        </Pressable>

        <View style={styles.bottomSideRight}>
          {verdict === 'wrong' && input.length === 0 ? (
            <Pressable
              style={[
                styles.mergedNextBtn,
                { backgroundColor: theme.card, borderColor: theme.cardBorder },
              ]}
              onPress={() => void handleManualNext()}
            >
              <Text style={{ color: theme.accent, fontSize: 13.5, fontWeight: '700' }}>
                下一个
              </Text>
              <LineIcon name="chevron-right" size={15} color={theme.accent} />
            </Pressable>
          ) : (
            <Pressable
              style={[
                styles.checkCircleBtn,
                {
                  backgroundColor:
                    verdict === 'correct' ? 'rgba(46,184,138,0.14)' : theme.card,
                  borderColor:
                    verdict === 'correct' ? theme.success : theme.cardBorder,
                },
              ]}
              onPress={() => void handleSubmit()}
            >
              <LineIcon
                name="check"
                size={20}
                color={verdict === 'correct' ? theme.success : theme.accent}
              />
            </Pressable>
          )}
        </View>
      </View>

      {/* 若选择内置机械键盘则在底部渲染 */}
      {inputMode === 'builtin' && currentWord && (
        <View style={styles.keyboardWrap}>
          <LetterKeyboard
            theme={theme}
            disabled={verdict === 'correct'}
            canSubmit
            submitLabel={verdict === 'wrong' && input.length === 0 ? '下一个 ›' : '检查'}
            onPressLetter={(ch) => {
              if (hapticFeedback) hapticKeyTap();
              if (keyTapSound) void audioService.playKeyTap(ch, 'letter');
              if (verdict !== 'idle') setVerdict('idle');
              setInput((prev) => {
                const next = prev + ch;
                telemetryRef.current.onSpellingInputChange(next);
                return next;
              });
            }}
            onPressSpace={() => {
              if (hapticFeedback) hapticKeyAction();
              if (keyTapSound) void audioService.playKeyTap(' ', 'space');
              if (verdict !== 'idle') setVerdict('idle');
              setInput((prev) => {
                const next = prev + ' ';
                telemetryRef.current.onSpellingInputChange(next);
                return next;
              });
            }}
            onPressBackspace={() => {
              if (hapticFeedback) hapticKeyAction();
              if (keyTapSound) void audioService.playKeyTap('backspace', 'backspace');
              setInput((prev) => {
                const next = prev.slice(0, -1);
                telemetryRef.current.onSpellingInputChange(next);
                return next;
              });
            }}
            onPressClear={() => {
              if (hapticFeedback) hapticKeyAction();
              if (keyTapSound) void audioService.playKeyTap('backspace', 'backspace');
              setInput('');
              telemetryRef.current.onSpellingInputChange('');
            }}
            onSubmit={() => {
              if (verdict === 'wrong' && input.length === 0) {
                void handleManualNext();
              } else {
                void handleSubmit();
              }
            }}
          />
        </View>
      )}

      {/* 设置弹窗：键盘模式 + 机械按键音 + 清脆震动反馈 */}
      <Modal visible={settingsOpen} transparent animationType="fade" onRequestClose={() => setSettingsOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setSettingsOpen(false)}>
          <Pressable style={[styles.sheetCard, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>拼写键盘与手感</Text>
            <View style={styles.pillRow}>
              {(
                [
                  { key: 'system', label: '系统键盘 / 手写笔' },
                  { key: 'builtin', label: '内置防误触机械键盘' },
                ] as const
              ).map((opt) => {
                const active = inputMode === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                    onPress={() => {
                      if (hapticFeedback) hapticKeyAction();
                      setInputMode(opt.key);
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

            <View style={styles.toggleRow}>
              <Pressable
                style={[
                  styles.pill,
                  { backgroundColor: keyTapSound ? theme.mint : theme.sunken },
                ]}
                onPress={() => {
                  const next = !keyTapSound;
                  setKeyTapSound(next);
                  if (next) void audioService.playKeyTap('a', 'letter');
                }}
              >
                <Text
                  style={{
                    color: keyTapSound ? theme.onMint : theme.textSecondary,
                    fontWeight: '700',
                    fontSize: 13,
                  }}
                >
                  哒哒哒按键音：{keyTapSound ? '开' : '关'}
                </Text>
              </Pressable>

              <Pressable
                style={[
                  styles.pill,
                  { backgroundColor: hapticFeedback ? theme.mint : theme.sunken },
                ]}
                onPress={() => {
                  const next = !hapticFeedback;
                  setHapticFeedback(next);
                  if (next) hapticKeyTap();
                }}
              >
                <Text
                  style={{
                    color: hapticFeedback ? theme.onMint : theme.textSecondary,
                    fontWeight: '700',
                    fontSize: 13,
                  }}
                >
                  清脆震动反馈：{hapticFeedback ? '开' : '关'}
                </Text>
              </Pressable>
            </View>

            <Text style={[styles.subSheetLabel, { color: theme.textSecondary }]}>
              按键手感音色（点选即试听连打）
            </Text>
            <View style={styles.pillRow}>
              {KEY_TAP_STYLE_OPTIONS.map((opt) => {
                const active = keyTapStyle === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    style={[
                      styles.pill,
                      {
                        backgroundColor: active ? theme.accent : theme.sunken,
                      },
                    ]}
                    onPress={() => {
                      if (hapticFeedback) hapticKeyTap();
                      if (!keyTapSound) setKeyTapSound(true);
                      setKeyTapStyle(opt.key);
                      audioService.playKeyTapPreview(opt.key);
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.onAccent : theme.textPrimary,
                        fontWeight: '700',
                        fontSize: 13,
                      }}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </KeyboardAvoidingView>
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
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  inputUnderlineWrap: {
    width: '100%',
    minHeight: 50,
    justifyContent: 'center',
    borderBottomWidth: 1.5,
    paddingBottom: 6,
    alignItems: 'center',
    position: 'relative',
  },
  diffOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spellingInput: {
    width: '100%',
    fontSize: 30,
    fontWeight: '600',
    textAlign: 'center',
    paddingVertical: 6,
  },
  answerHint: {
    marginTop: 10,
    fontSize: 15,
    fontWeight: '600',
  },
  meaningText: {
    marginTop: 22,
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
  },
  bottomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingBottom: 20,
    paddingTop: 10,
  },
  bottomSideLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: 6,
  },
  bottomSideRight: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  unfamiliarPill: {
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 4,
    gap: 6,
    paddingRight: 10,
  },
  unfamiliarCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  minusBtn: { paddingHorizontal: 3 },
  audioCircleBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    marginHorizontal: 4,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkCircleBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mergedNextBtn: {
    height: 44,
    paddingHorizontal: 14,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  keyboardWrap: {
    paddingHorizontal: 0,
    paddingBottom: 2,
  },
  prevWordPill: {
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    paddingHorizontal: 9,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  gentleStatusHint: {
    marginTop: 8,
    fontSize: 12.5,
    fontWeight: '600',
    textAlign: 'center',
  },
  toggleRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 12,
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
  subSheetLabel: { fontSize: 12.5, fontWeight: '600', marginTop: 14, marginBottom: 8 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  pill: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: radius.pill },
  roundBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: radius.pill,
  },
  diffBlock: {
    width: '100%',
    alignItems: 'center',
    marginBottom: 14,
    gap: 12,
  },
  diffRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    justifyContent: 'center',
    gap: 3,
  },
  diffSyllableGroup: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  diffChar: {
    fontSize: 30,
    fontWeight: '600',
    letterSpacing: 0.5,
    lineHeight: 36,
  },
  syllableDot: {
    fontSize: 28,
    fontWeight: '800',
    marginHorizontal: 3,
    lineHeight: 36,
  },
  missingSlot: {
    height: 30,
    borderBottomWidth: 2.5,
    marginHorizontal: 2,
    marginBottom: 4,
  },
  diffDivider: {
    width: '82%',
    height: StyleSheet.hairlineWidth,
  },
  syllableAnswer: {
    fontSize: 30,
    fontWeight: '700',
    letterSpacing: 0.6,
    textAlign: 'center',
  },
  syllableAnswerBelow: {
    marginTop: 14,
    fontSize: 30,
    fontWeight: '700',
    letterSpacing: 0.6,
    textAlign: 'center',
  },
});
