/**
 * app/study/session.tsx
 * --------------------------------------------------------
 * Parro v3.02 双向 3D 旋转随机闪卡页：
 *   - 顶栏：细进度条 + 计数 + 关闭 ×（已移除 List 下方重复进度条）
 *   - 功能控制栏：
 *       · 左：单元选择胶囊（初始显示主界面当前 `List X`），展开后仅包含「已学习的 List」（倒序）与最右侧「全部已学」
 *       · 紧邻 List 右侧：「中文 | 英文」切换按钮（中文=看中文想英文；英文=看英文想中文；切换时卡片顺时针 180° 旋转）
 *       · 右：带卡牌图标的「洗牌」按钮（点击后卡片顺时针 360° 旋转一圈，翻转后直接显示洗牌后第一个单词的中文）
 *   - 卡片交互：点击右侧始终顺时针翻转，点击左侧始终逆时针翻转
 *   - 做完一组支持「再来一遍」、「下一组」、「错词交给 AI 教练」与「完成」
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { StudyList, UserProficiencyProfile, Word, WordStudyProgress } from '@core/contracts/types';
import {
  getOrCreateWordProgress,
  getWordsByIds,
  listAllStudyLists,
  listAllWordProgress,
  listStudyListsByBook,
  listWordBooks,
  upsertWordProgress,
} from '@core/database/repositories';
import { listStarredWordIds } from '@core/database/starredWords';
import { eventBus } from '@core/event-bus/EventBus';
import { ebbinghausScheduler, todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { radius, spacing } from '@core/theme/theme';
import {
  Button,
  CapsuleExpand,
  EmptyState,
  Skeleton,
  ToastBanner,
  hapticSelection,
  hapticSuccess,
  useWordSheetStore,
  type CapsuleExpandOption,
} from '@core/ui';

import {
  DEFAULT_USER_PROFILE,
  ZhToEnFlashcardView,
  buildUserProficiencyProfile,
  exitDirectionForFeedback,
  useStudyPrefsStore,
  type FeedbackMap,
  type FlashcardFrontMode,
  type FlashcardUndoRequest,
  type SessionWordItem,
  type StudyFeedback,
} from '@features/core-study';

interface FlashcardUndoEntry {
  item: SessionWordItem;
  index: number;
  feedback: StudyFeedback;
  prevFeedback: StudyFeedback | undefined;
  prevProgressPromise: Promise<WordStudyProgress>;
}

const ALL_LEARNED_ID = '__all_learned__';
const NOTEBOOK_UNIT_ID = '__notebook__';
const MASTERED_UNIT_ID = '__mastered__';
const STARRED_UNIT_ID = '__starred__';
const BOOK_LEARNED_UNIT_ID = '__book_learned__';
const UNFAMILIAR_RANK_UNIT_ID = '__unfamiliar_rank__';
const CUSTOM_WORDS_UNIT_ID = '__custom_words__';

function formatShortListLabel(list: StudyList, idx: number): string {
  const m = list.title.match(/\d+/);
  return m ? `List ${Number.parseInt(m[0], 10)}` : `List ${idx + 1}`;
}

function fisherYatesShuffle<T>(arr: readonly T[]): T[] {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

export default function StudySessionScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{
    listId?: string;
    unitLabel?: string;
    source?: string;
    wordIds?: string;
    includeMastered?: string;
    limit?: string;
  }>();
  const includeMastered = params.includeMastered === '1';
  const parsedLimit = useMemo(() => {
    if (typeof params.limit !== 'string' || !params.limit.trim()) return null;
    const n = Number.parseInt(params.limit, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [params.limit]);
  const settings = useAppStore((state) => state.settings);
  const planRevision = useAppStore((state) => state.planRevision);
  const hydratePrefs = useStudyPrefsStore((state) => state.hydrate);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const customWordIds = useMemo(
    () =>
      typeof params.wordIds === 'string' && params.wordIds.trim().length > 0
        ? params.wordIds
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : [],
    [params.wordIds]
  );

  const initialUnitId =
    customWordIds.length > 0
      ? CUSTOM_WORDS_UNIT_ID
      : params.source === 'unfamiliar_rank'
        ? UNFAMILIAR_RANK_UNIT_ID
        : params.source === 'notebook'
          ? NOTEBOOK_UNIT_ID
          : params.source === 'mastered'
            ? MASTERED_UNIT_ID
            : params.source === 'starred'
              ? STARRED_UNIT_ID
              : params.source === 'learned'
                ? BOOK_LEARNED_UNIT_ID
                : typeof params.listId === 'string' && params.listId.trim().length > 0
                  ? params.listId.trim()
                  : '';

  const [bookLists, setBookLists] = useState<StudyList[]>([]);
  const [learnedListIds, setLearnedListIds] = useState<Set<string>>(() => new Set());
  const [selectedUnitId, setSelectedUnitId] = useState<string>(initialUnitId);
  const [deckItems, setDeckItems] = useState<SessionWordItem[]>([]);
  const [feedbackById, setFeedbackById] = useState<FeedbackMap>({});
  const [loading, setLoading] = useState(true);
  const [finished, setFinished] = useState(false);
  const [profile, setProfile] = useState<UserProficiencyProfile>(DEFAULT_USER_PROFILE);
  const [toast, setToast] = useState<string | null>(null);

  // 仅在切换单元时变更 deckKey；洗牌与模式切换通过独立序号驱动原卡片 3D 连续旋转动画
  const [deckKey, setDeckKey] = useState(0);
  const [cardMode, setCardMode] = useState<FlashcardFrontMode>('zh');
  const [modeSwitchSeq, setModeSwitchSeq] = useState(0);
  const [shuffleSeq, setShuffleSeq] = useState(0);
  const [canGoPrevious, setCanGoPrevious] = useState(false);
  const [undoRequest, setUndoRequest] = useState<FlashcardUndoRequest | null>(null);

  const undoStackRef = useRef<FlashcardUndoEntry[]>([]);
  const feedbackByIdRef = useRef<FeedbackMap>({});
  feedbackByIdRef.current = feedbackById;
  const progressOpChainRef = useRef<Promise<void>>(Promise.resolve());
  const finishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetUndoHistory = useCallback(() => {
    if (finishTimerRef.current) {
      clearTimeout(finishTimerRef.current);
      finishTimerRef.current = null;
    }
    undoStackRef.current = [];
    setCanGoPrevious(false);
    setUndoRequest(null);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 1600);
  }, []);

  useEffect(() => {
    void hydratePrefs();
    let alive = true;
    void buildUserProficiencyProfile()
      .then((built) => {
        if (alive) setProfile(built);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (finishTimerRef.current) {
        clearTimeout(finishTimerRef.current);
        finishTimerRef.current = null;
      }
      audioService.stopAll();
    };
  }, [hydratePrefs]);

  // 加载当前词书全部 List 以及已学习的 List 集合
  useEffect(() => {
    let alive = true;
    void (async () => {
      const [books, allProg] = await Promise.all([listWordBooks(), listAllWordProgress()]);
      const activeBook = books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null;
      const lists = activeBook
        ? await listStudyListsByBook(activeBook.id)
        : await listAllStudyLists();
      if (!alive) return;

      const learnedWordIdSet = new Set<string>();
      for (const p of allProg) {
        if (
          p.colorTag !== 'unlearned' ||
          p.totalReviewCount > 0 ||
          (p.unfamiliarCount ?? 0) > 0
        ) {
          learnedWordIdSet.add(p.wordId);
        }
      }

      const studiedIds = new Set<string>();
      for (const list of lists) {
        if (
          Boolean(list.firstStudiedDate) ||
          list.completedReviewStages.length > 0 ||
          list.wordIds.some((wid) => learnedWordIdSet.has(wid))
        ) {
          studiedIds.add(list.id);
        }
      }

      setBookLists(lists);
      setLearnedListIds(studiedIds);
      setSelectedUnitId((prev) => {
        if (
          prev === ALL_LEARNED_ID ||
          prev === NOTEBOOK_UNIT_ID ||
          prev === MASTERED_UNIT_ID ||
          prev === STARRED_UNIT_ID ||
          prev === BOOK_LEARNED_UNIT_ID ||
          prev === UNFAMILIAR_RANK_UNIT_ID ||
          prev === CUSTOM_WORDS_UNIT_ID
        ) {
          return prev;
        }
        if (prev && lists.some((l) => l.id === prev)) return prev;
        return lists[0]?.id ?? ALL_LEARNED_ID;
      });
    })();
    return () => {
      alive = false;
    };
  }, [planRevision, settings.activeBookId]);

  // 加载所选单元词表并自动随机洗牌
  const loadSelectedDeck = useCallback(async (unitId: string, lists: StudyList[]) => {
    if (!unitId) return;
    setLoading(true);
    setFinished(false);
    setFeedbackById({});
    resetUndoHistory();
    try {
      let words: Word[] = [];
      let source: SessionWordItem['source'] = 'new_list';
      let resolvedListId: string | null = null;

      if (unitId === CUSTOM_WORDS_UNIT_ID) {
        source = 'extra_word';
        if (customWordIds.length > 0) {
          words = await getWordsByIds(customWordIds);
        }
      } else if (unitId === UNFAMILIAR_RANK_UNIT_ID) {
        source = 'review_word';
        const allProg = await listAllWordProgress();
        const rankedIds = allProg
          .filter((p) => p.colorTag !== 'mastered_green' && (p.unfamiliarCount ?? 0) > 0)
          .slice()
          .sort((a, b) => (b.unfamiliarCount ?? 0) - (a.unfamiliarCount ?? 0))
          .map((p) => p.wordId);
        const slicedIds = parsedLimit ? rankedIds.slice(0, parsedLimit) : rankedIds;
        if (slicedIds.length > 0) {
          const loaded = await getWordsByIds(slicedIds);
          const byId = new Map(loaded.map((w) => [w.id, w]));
          words = slicedIds.map((id) => byId.get(id)).filter((w): w is Word => w !== undefined);
        }
      } else if (unitId === STARRED_UNIT_ID) {
        source = 'review_word';
        const starredIds = await listStarredWordIds(true);
        if (starredIds.length > 0) {
          words = await getWordsByIds(starredIds);
        }
      } else if (unitId === BOOK_LEARNED_UNIT_ID) {
        source = 'review_word';
        const [allProg, starredIds] = await Promise.all([
          listAllWordProgress(),
          listStarredWordIds(true),
        ]);
        const bookWordSet = new Set<string>();
        for (const l of lists) {
          for (const wid of l.wordIds) bookWordSet.add(wid);
        }
        const idSet = new Set<string>();
        for (const p of allProg) {
          if (
            (bookWordSet.size === 0 || bookWordSet.has(p.wordId)) &&
            (p.colorTag !== 'unlearned' ||
              p.totalReviewCount > 0 ||
              (p.unfamiliarCount ?? 0) > 0)
          ) {
            idSet.add(p.wordId);
          }
        }
        for (const wid of starredIds) {
          if (bookWordSet.size === 0 || bookWordSet.has(wid)) idSet.add(wid);
        }
        const ids = Array.from(idSet);
        if (ids.length > 0) {
          words = await getWordsByIds(ids);
        }
      } else if (unitId === NOTEBOOK_UNIT_ID || unitId === MASTERED_UNIT_ID) {
        source = 'review_word';
        const [allProg, starredIds] = await Promise.all([
          listAllWordProgress(),
          listStarredWordIds(true),
        ]);
        let ids: string[];
        if (unitId === MASTERED_UNIT_ID) {
          ids = allProg.filter((p) => p.colorTag === 'mastered_green').map((p) => p.wordId);
        } else {
          // 已学单词统一包含熟知词、星标词及其他所有已学单词
          const idSet = new Set<string>();
          for (const p of allProg) {
            if (
              p.colorTag !== 'unlearned' ||
              p.totalReviewCount > 0 ||
              (p.unfamiliarCount ?? 0) > 0
            ) {
              idSet.add(p.wordId);
            }
          }
          for (const wid of starredIds) idSet.add(wid);
          ids = Array.from(idSet);
        }
        if (ids.length > 0) {
          words = await getWordsByIds(ids);
        }
      } else if (unitId === ALL_LEARNED_ID) {
        source = 'review_word';
        const [allProg, starredIds] = await Promise.all([
          listAllWordProgress(),
          listStarredWordIds(true),
        ]);
        const idSet = new Set<string>();
        for (const p of allProg) {
          if (
            p.colorTag !== 'unlearned' ||
            p.totalReviewCount > 0 ||
            (p.unfamiliarCount ?? 0) > 0
          ) {
            idSet.add(p.wordId);
          }
        }
        for (const wid of starredIds) idSet.add(wid);
        const learnedIds = Array.from(idSet);
        if (learnedIds.length > 0) {
          words = await getWordsByIds(learnedIds);
        }
      } else {
        const target = lists.find((l) => l.id === unitId) ?? lists[0];
        if (target) {
          resolvedListId = target.id;
          const [loaded, allProg] = await Promise.all([
            getWordsByIds(target.wordIds),
            listAllWordProgress(),
          ]);
          if (includeMastered) {
            words = loaded;
          } else {
            const masteredSet = new Set(
              allProg.filter((p) => p.colorTag === 'mastered_green').map((p) => p.wordId)
            );
            words = loaded.filter((w) => !masteredSet.has(w.id));
          }
        }
      }

      const orderedWords =
        unitId === UNFAMILIAR_RANK_UNIT_ID ? words : fisherYatesShuffle(words);
      const items: SessionWordItem[] = orderedWords.map((word) => ({
        key: `${source}_${word.id}`,
        word,
        source,
        listId: resolvedListId,
        extra: null,
      }));
      setDeckItems(items);
      setDeckKey((k) => k + 1);
    } finally {
      setLoading(false);
    }
  }, [customWordIds, includeMastered, parsedLimit, resetUndoHistory]);

  useEffect(() => {
    const isSpecialUnit =
      selectedUnitId === ALL_LEARNED_ID ||
      selectedUnitId === NOTEBOOK_UNIT_ID ||
      selectedUnitId === MASTERED_UNIT_ID ||
      selectedUnitId === STARRED_UNIT_ID ||
      selectedUnitId === BOOK_LEARNED_UNIT_ID ||
      selectedUnitId === UNFAMILIAR_RANK_UNIT_ID ||
      selectedUnitId === CUSTOM_WORDS_UNIT_ID;
    if (selectedUnitId && (bookLists.length > 0 || isSpecialUnit)) {
      void loadSelectedDeck(selectedUnitId, bookLists);
    }
  }, [bookLists, loadSelectedDeck, selectedUnitId]);

  const currentListIndex = useMemo(
    () => bookLists.findIndex((l) => l.id === selectedUnitId),
    [bookLists, selectedUnitId]
  );

  const selectedUnitLabel = useMemo(() => {
    if (selectedUnitId === CUSTOM_WORDS_UNIT_ID) return params.unitLabel || '加餐';
    if (selectedUnitId === UNFAMILIAR_RANK_UNIT_ID) return '不熟度排行';
    if (selectedUnitId === BOOK_LEARNED_UNIT_ID) return '本书已学';
    if (selectedUnitId === NOTEBOOK_UNIT_ID) return '已学单词';
    if (selectedUnitId === MASTERED_UNIT_ID) return '熟知词';
    if (selectedUnitId === STARRED_UNIT_ID) return '星标单词';
    if (selectedUnitId === ALL_LEARNED_ID) return '全部已学';
    if (currentListIndex >= 0) {
      return formatShortListLabel(bookLists[currentListIndex], currentListIndex);
    }
    if (typeof params.unitLabel === 'string' && params.unitLabel.trim()) {
      return params.unitLabel.trim();
    }
    return 'List 1';
  }, [bookLists, currentListIndex, params.unitLabel, selectedUnitId]);

  const nextList = useMemo(() => {
    if (selectedUnitId === ALL_LEARNED_ID || currentListIndex < 0) return null;
    return currentListIndex + 1 < bookLists.length ? bookLists[currentListIndex + 1] : null;
  }, [bookLists, currentListIndex, selectedUnitId]);

  // 展开后仅显示「已学习的 List」（倒序排列）+ 最右侧「全部已学」
  const unitPickerOptions = useMemo<CapsuleExpandOption[]>(() => {
    const studiedOpts: CapsuleExpandOption[] = bookLists
      .map((list, idx) => ({ list, idx }))
      .filter(({ list }) => learnedListIds.has(list.id))
      .reverse()
      .map(({ list, idx }) => ({
        id: list.id,
        label: formatShortListLabel(list, idx),
        active: list.id === selectedUnitId,
        onPress: () => setSelectedUnitId(list.id),
      }));

    studiedOpts.push({
      id: ALL_LEARNED_ID,
      label: '全部已学',
      active: selectedUnitId === ALL_LEARNED_ID,
      tone: 'peach',
      onPress: () => setSelectedUnitId(ALL_LEARNED_ID),
    });

    return studiedOpts;
  }, [bookLists, learnedListIds, selectedUnitId]);

  // 切换「中文 / 英文」模式：卡片顺时针 180° 旋转
  const handleSelectCardMode = useCallback(
    (nextMode: FlashcardFrontMode) => {
      if (nextMode === cardMode) return;
      hapticSelection();
      setCardMode(nextMode);
      setModeSwitchSeq((n) => n + 1);
    },
    [cardMode]
  );

  // 洗牌按钮：保持当前「中文 / 英文」方向不变，清空本轮撤回栈
  const handleReshuffle = useCallback(() => {
    if (deckItems.length === 0) return;
    hapticSelection();
    resetUndoHistory();
    setDeckItems((prev) => fisherYatesShuffle(prev));
    setFeedbackById({});
    setFinished(false);
    setShuffleSeq((n) => n + 1);
    showToast('已重新洗牌');
  }, [deckItems.length, resetUndoHistory, showToast]);

  const handleRetryCurrent = useCallback(() => {
    hapticSelection();
    resetUndoHistory();
    setDeckItems((prev) => fisherYatesShuffle(prev));
    setFeedbackById({});
    setFinished(false);
    setDeckKey((k) => k + 1);
  }, [resetUndoHistory]);

  const handleNextGroup = useCallback(() => {
    if (!nextList) return;
    hapticSelection();
    setSelectedUnitId(nextList.id);
  }, [nextList]);

  const handleSpeak = useCallback(
    (word: Word) => {
      void audioService.speakWord(word.spelling, settings.accent, 1.0);
    },
    [settings.accent]
  );

  const handleFeedback = useCallback(
    async (item: SessionWordItem, feedback: StudyFeedback, itemIndex: number) => {
      const prevFeedback = feedbackByIdRef.current[item.word.id];
      const nextMap: FeedbackMap = { ...feedbackByIdRef.current, [item.word.id]: feedback };
      feedbackByIdRef.current = nextMap;
      setFeedbackById(nextMap);

      if (item.listId) {
        setLearnedListIds((prev) => {
          if (prev.has(item.listId!)) return prev;
          const next = new Set(prev);
          next.add(item.listId!);
          return next;
        });
      }

      // 串行记录旧进度并落库新进度，确保点击「上一张」可以 100% 无损回滚（含熟词移除）
      let resolvePrevProgress!: (p: WordStudyProgress) => void;
      const prevProgressPromise = new Promise<WordStudyProgress>((resolve) => {
        resolvePrevProgress = resolve;
      });
      undoStackRef.current.push({
        item,
        index: itemIndex,
        feedback,
        prevFeedback,
        prevProgressPromise,
      });
      setCanGoPrevious(true);

      const writeTask = progressOpChainRef.current.then(async () => {
        const curr = await getOrCreateWordProgress(item.word.id);
        resolvePrevProgress({ ...curr });
        const resultKind =
          feedback === 'mastered'
            ? 'mastered'
            : feedback === 'know'
              ? 'know'
              : feedback === 'fuzzy'
                ? 'fuzzy'
                : 'unfamiliar';
        const patch = ebbinghausScheduler.calculateNextReview(curr, resultKind, todayDateKey());
        const { unfamiliarCount: _skipUnfam, unfamiliarUpdatedAt: _skipUnfamTs, ...currRest } = curr;
        await upsertWordProgress({
          ...(patch.colorTag === 'mastered_green' ? curr : currRest),
          ...patch,
          lastStudiedAt: Date.now(),
          lastPracticeMode: 'zh_to_en_flashcard',
        });
        void eventBus.emit('word:reviewed', {
          wordId: item.word.id,
          isCorrect: feedback === 'know' || feedback === 'mastered',
          mode: 'zh_to_en_flashcard',
        });
      });
      progressOpChainRef.current = writeTask.catch(() => undefined);

      const studiedCount = Object.keys(nextMap).length;
      if (deckItems.length > 0 && itemIndex + 1 >= deckItems.length) {
        if (finishTimerRef.current) clearTimeout(finishTimerRef.current);
        finishTimerRef.current = setTimeout(() => {
          finishTimerRef.current = null;
          hapticSuccess();
          setFinished(true);
          void eventBus.emit('session:finished', {
            studiedCount,
            date: todayDateKey(),
          });
        }, 270);
      }

      await writeTask;
    },
    [deckItems.length]
  );

  // 返回上一张卡片（完整回滚 SQLite 学习进度与不熟度，支持撤回「熟词移除」）
  const handleUndoPrevious = useCallback(() => {
    const entry = undoStackRef.current.pop();
    if (!entry) return;
    if (finishTimerRef.current) {
      clearTimeout(finishTimerRef.current);
      finishTimerRef.current = null;
    }
    setCanGoPrevious(undoStackRef.current.length > 0);
    setFinished(false);

    const nextMap: FeedbackMap = { ...feedbackByIdRef.current };
    if (entry.prevFeedback === undefined) {
      delete nextMap[entry.item.word.id];
    } else {
      nextMap[entry.item.word.id] = entry.prevFeedback;
    }
    feedbackByIdRef.current = nextMap;
    setFeedbackById(nextMap);

    setUndoRequest((prev) => ({
      seq: (prev?.seq ?? 0) + 1,
      targetIndex: entry.index,
      fromDirection: exitDirectionForFeedback(entry.feedback),
    }));

    showToast(
      entry.feedback === 'mastered'
        ? `已撤回「${entry.item.word.spelling}」的熟词移除`
        : `已返回上一张：${entry.item.word.spelling}`
    );

    const rollbackTask = progressOpChainRef.current.then(async () => {
      const prevProg = await entry.prevProgressPromise;
      await upsertWordProgress({
        ...prevProg,
        updatedAt: Date.now(),
      });
      void eventBus.emit('word:reviewed', {
        wordId: entry.item.word.id,
        isCorrect: prevProg.colorTag === 'known_blue' || prevProg.colorTag === 'mastered_green',
        mode: 'zh_to_en_flashcard_undo',
      });
    });
    progressOpChainRef.current = rollbackTask.catch(() => undefined);
  }, [showToast]);

  const handleOpenDetail = useCallback(
    (item: SessionWordItem) => {
      openWordSheet({ word: item.word.spelling, wordObj: item.word, source: 'manual' });
    },
    [openWordSheet]
  );

  const handleClose = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const summary = useMemo(() => {
    let know = 0;
    let fuzzy = 0;
    let unfamiliar = 0;
    let mastered = 0;
    for (const fb of Object.values(feedbackById)) {
      if (fb === 'know') know += 1;
      else if (fb === 'fuzzy') fuzzy += 1;
      else if (fb === 'unfamiliar') unfamiliar += 1;
      else if (fb === 'mastered') mastered += 1;
    }
    return {
      total: deckItems.length,
      studied: Object.keys(feedbackById).length,
      know,
      fuzzy,
      unfamiliar,
      mastered,
    };
  }, [deckItems.length, feedbackById]);

  const progressPct =
    summary.total > 0 ? Math.min(100, Math.round((summary.studied / summary.total) * 100)) : 0;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* 极简顶栏：细进度条 + 计数 + 关闭 × */}
      <View style={styles.topBar}>
        <View style={[styles.progressTrack, { backgroundColor: theme.sunken }]}>
          <View
            style={[
              styles.progressFill,
              { backgroundColor: theme.accent, width: `${progressPct}%` },
            ]}
          />
        </View>
        <Text style={[styles.countText, { color: theme.textSecondary }]}>
          {summary.studied}/{summary.total}
        </Text>
        <Pressable hitSlop={8} style={styles.closeBtn} onPress={handleClose}>
          <LineIcon name="x" size={20} color={theme.textSecondary} />
        </Pressable>
      </View>

      {/* 操作行：左 [List X ›] + [中文 | 英文]  |  右 [洗牌] */}
      <View style={styles.subControlBar}>
        <View style={styles.leftControlGroup}>
          <CapsuleExpand
            direction="right"
            capsuleHeight={34}
            options={unitPickerOptions}
            renderTrigger={({ open, toggle }) => (
              <Pressable
                hitSlop={4}
                onPress={toggle}
                style={[
                  styles.unitPill,
                  {
                    backgroundColor: open ? theme.mint : theme.card,
                    borderColor: open ? theme.accent : theme.cardBorder,
                  },
                ]}
              >
                <Text
                  style={{
                    color: open ? theme.onMint : theme.textPrimary,
                    fontSize: 13,
                    fontWeight: '700',
                  }}
                >
                  {selectedUnitLabel}
                </Text>
                <LineIcon
                  name={open ? 'chevron-left' : 'chevron-right'}
                  size={14}
                  color={open ? theme.onMint : theme.textSecondary}
                />
              </Pressable>
            )}
          />

          {/* 紧邻 List 旁：「中文 / 英文」切换双胶囊 */}
          <View
            style={[
              styles.langSegment,
              { backgroundColor: theme.sunken, borderColor: theme.cardBorder },
            ]}
          >
            <Pressable
              hitSlop={4}
              onPress={() => handleSelectCardMode('zh')}
              style={[
                styles.langSegBtn,
                cardMode === 'zh' && { backgroundColor: theme.mint },
              ]}
            >
              <Text
                style={{
                  color: cardMode === 'zh' ? theme.onMint : theme.textSecondary,
                  fontSize: 12,
                  fontWeight: cardMode === 'zh' ? '700' : '500',
                }}
              >
                中文
              </Text>
            </Pressable>
            <Pressable
              hitSlop={4}
              onPress={() => handleSelectCardMode('en')}
              style={[
                styles.langSegBtn,
                cardMode === 'en' && { backgroundColor: theme.mint },
              ]}
            >
              <Text
                style={{
                  color: cardMode === 'en' ? theme.onMint : theme.textSecondary,
                  fontSize: 12,
                  fontWeight: cardMode === 'en' ? '700' : '500',
                }}
              >
                英文
              </Text>
            </Pressable>
          </View>
        </View>

        <Pressable
          hitSlop={4}
          onPress={handleReshuffle}
          style={({ pressed }) => [
            styles.shufflePill,
            {
              backgroundColor: theme.sunken,
              borderColor: theme.cardBorder,
              transform: [{ scale: pressed ? 0.96 : 1 }],
            },
          ]}
        >
          <LineIcon name="layers" size={14} color={theme.accent} />
          <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '600' }}>洗牌</Text>
        </Pressable>
      </View>

      {loading ? (
        <View style={styles.loadingWrap}>
          <Skeleton height={340} borderRadius={radius.lg} />
        </View>
      ) : deckItems.length === 0 ? (
        <View style={styles.loadingWrap}>
          <EmptyState
            icon="layers"
            title={selectedUnitId === ALL_LEARNED_ID ? '暂无已学单词' : '当前单元暂无可复习单词'}
            description="请先在首页背诵并标记单词，已学单元会自动出现在上方列表。"
            actionLabel="返回首页"
            onAction={handleClose}
          />
        </View>
      ) : finished ? (
        <View style={styles.finishWrap}>
          <View
            style={[
              styles.finishCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <View style={[styles.finishBadge, { backgroundColor: theme.semantic.mintGreen.bg }]}>
              <LineIcon name="check" size={24} color={theme.semantic.mintGreen.fg} />
            </View>
            <Text style={[styles.finishTitle, { color: theme.textPrimary }]}>
              {selectedUnitLabel} 闪卡完成
            </Text>
            <Text style={[styles.finishSub, { color: theme.textSecondary }]}>
              认识 {summary.know + summary.mastered} · 模糊 {summary.fuzzy} · 不认识{' '}
              {summary.unfamiliar}
            </Text>

            <View style={styles.finishActionRow}>
              <Button
                label="再来一遍"
                icon="rotate-ccw"
                variant="secondary"
                onPress={handleRetryCurrent}
                style={{ flex: 1 }}
              />
              {nextList ? (
                <Button
                  label="下一组"
                  icon="arrow-right"
                  variant="primary"
                  onPress={handleNextGroup}
                  style={{ flex: 1 }}
                />
              ) : null}
            </View>

            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 22, marginTop: 14 }}>
              {canGoPrevious ? (
                <Pressable hitSlop={8} style={styles.doneLink} onPress={handleUndoPrevious}>
                  <Text style={{ color: theme.textSecondary, fontSize: 14.5, fontWeight: '600' }}>
                    ‹ 返回上一张
                  </Text>
                </Pressable>
              ) : null}
              <Pressable hitSlop={8} style={styles.doneLink} onPress={handleClose}>
                <Text style={{ color: theme.accent, fontSize: 15, fontWeight: '600' }}>完成</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : (
        <ZhToEnFlashcardView
          key={deckKey}
          theme={theme}
          items={deckItems}
          feedbackById={feedbackById}
          profile={profile}
          cardMode={cardMode}
          modeSwitchSeq={modeSwitchSeq}
          shuffleSeq={shuffleSeq}
          hideProgressBar
          canGoPrevious={canGoPrevious}
          undoRequest={undoRequest}
          onSpeak={handleSpeak}
          onFeedback={(item, fb, idx) => void handleFeedback(item, fb, idx)}
          onUndoPrevious={handleUndoPrevious}
          onOpenDetail={handleOpenDetail}
        />
      )}

      <ToastBanner message={toast} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 44,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  progressTrack: {
    flex: 1,
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  countText: {
    fontSize: 12,
    fontWeight: '600',
  },
  closeBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  subControlBar: {
    height: 44,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  leftControlGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 1,
  },
  unitPill: {
    height: 34,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  langSegment: {
    height: 34,
    padding: 3,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  langSegBtn: {
    height: 28,
    paddingHorizontal: 11,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shufflePill: {
    height: 34,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  loadingWrap: {
    flex: 1,
    padding: 20,
    justifyContent: 'center',
  },
  finishWrap: {
    flex: 1,
    padding: 24,
    justifyContent: 'center',
  },
  finishCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.xl,
    alignItems: 'center',
  },
  finishBadge: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  finishTitle: {
    fontSize: 22,
    fontWeight: '800',
  },
  finishSub: {
    fontSize: 14,
    marginTop: 8,
  },
  finishActionRow: {
    flexDirection: 'row',
    alignSelf: 'stretch',
    gap: 10,
    marginTop: 22,
  },
  doneLink: {
    marginTop: 14,
    paddingVertical: 8,
    paddingHorizontal: 16,
  },
});
