/**
 * app/study/session.tsx
 * --------------------------------------------------------
 * Parro v3.01 随机闪卡页：
 *   - 顶栏：细进度条 + 关闭 ×
 *   - 进度条下方功能栏：
 *       · 左下方：单元选择胶囊（初始显示主界面当前 `List X`），点击向右展开可横滑胶囊列表：
 *         目前已选/可用单元（倒序排列）+ 最右侧「全部已学」
 *       · 右下方：带卡牌图标的「洗牌」按钮，点击立即重新随机排列当前词表
 *   - 闪卡默认随机模式；做完一组后支持「下一组」、「再来一遍」、「错词交给 AI 教练」与「完成」
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { StudyList, UserProficiencyProfile, Word } from '@core/contracts/types';
import {
  getOrCreateWordProgress,
  getWordsByIds,
  listAllStudyLists,
  listAllWordProgress,
  listStudyListsByBook,
  listWordBooks,
  upsertWordProgress,
} from '@core/database/repositories';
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
  useStudyPrefsStore,
  type FeedbackMap,
  type SessionWordItem,
  type StudyFeedback,
} from '@features/core-study';

const ALL_LEARNED_ID = '__all_learned__';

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
  const params = useLocalSearchParams<{ listId?: string; unitLabel?: string }>();
  const settings = useAppStore((state) => state.settings);
  const hydratePrefs = useStudyPrefsStore((state) => state.hydrate);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const initialListId =
    typeof params.listId === 'string' && params.listId.trim().length > 0
      ? params.listId.trim()
      : null;

  const [bookLists, setBookLists] = useState<StudyList[]>([]);
  const [selectedUnitId, setSelectedUnitId] = useState<string>(initialListId ?? '');
  const [deckItems, setDeckItems] = useState<SessionWordItem[]>([]);
  const [feedbackById, setFeedbackById] = useState<FeedbackMap>({});
  const [loading, setLoading] = useState(true);
  const [finished, setFinished] = useState(false);
  const [profile, setProfile] = useState<UserProficiencyProfile>(DEFAULT_USER_PROFILE);
  const [toast, setToast] = useState<string | null>(null);
  const [deckKey, setDeckKey] = useState(0);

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
      audioService.stopAll();
    };
  }, [hydratePrefs]);

  // 加载当前词书全部 List（供单元倒序选择 + 下一组切换）
  useEffect(() => {
    let alive = true;
    void (async () => {
      const books = await listWordBooks();
      const activeBook = books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null;
      const lists = activeBook
        ? await listStudyListsByBook(activeBook.id)
        : await listAllStudyLists();
      if (!alive) return;
      setBookLists(lists);
      setSelectedUnitId((prev) => {
        if (prev === ALL_LEARNED_ID) return prev;
        if (prev && lists.some((l) => l.id === prev)) return prev;
        return lists[0]?.id ?? ALL_LEARNED_ID;
      });
    })();
    return () => {
      alive = false;
    };
  }, [settings.activeBookId]);

  // 加载所选单元词表并自动随机洗牌
  const loadSelectedDeck = useCallback(async (unitId: string, lists: StudyList[]) => {
    if (!unitId) return;
    setLoading(true);
    setFinished(false);
    setFeedbackById({});
    try {
      let words: Word[] = [];
      let source: SessionWordItem['source'] = 'new_list';
      let resolvedListId: string | null = null;

      if (unitId === ALL_LEARNED_ID) {
        source = 'review_word';
        const allProg = await listAllWordProgress();
        const learnedIds = allProg
          .filter(
            (p) =>
              p.colorTag !== 'unlearned' ||
              p.totalReviewCount > 0 ||
              (p.unfamiliarCount ?? 0) > 0
          )
          .map((p) => p.wordId);
        if (learnedIds.length > 0) {
          words = await getWordsByIds(learnedIds);
        } else if (lists[0]) {
          resolvedListId = lists[0].id;
          words = await getWordsByIds(lists[0].wordIds);
        }
      } else {
        const target = lists.find((l) => l.id === unitId) ?? lists[0];
        if (target) {
          resolvedListId = target.id;
          words = await getWordsByIds(target.wordIds);
        }
      }

      const items: SessionWordItem[] = fisherYatesShuffle(words).map((word) => ({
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
  }, []);

  useEffect(() => {
    if (selectedUnitId && (bookLists.length > 0 || selectedUnitId === ALL_LEARNED_ID)) {
      void loadSelectedDeck(selectedUnitId, bookLists);
    }
  }, [bookLists, loadSelectedDeck, selectedUnitId]);

  const currentListIndex = useMemo(
    () => bookLists.findIndex((l) => l.id === selectedUnitId),
    [bookLists, selectedUnitId]
  );

  const selectedUnitLabel = useMemo(() => {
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

  // 单元选择弹窗项：已选/可用单元倒序排列，最右侧固定为「全部已学」
  const unitPickerOptions = useMemo<CapsuleExpandOption[]>(() => {
    const uptoIdx = Math.max(
      currentListIndex >= 0 ? currentListIndex : 0,
      Math.min(bookLists.length - 1, 7)
    );
    const slice = bookLists.slice(0, uptoIdx + 1);
    const reversedOpts: CapsuleExpandOption[] = slice
      .map((list, idx) => ({
        id: list.id,
        label: formatShortListLabel(list, idx),
        active: list.id === selectedUnitId,
        onPress: () => setSelectedUnitId(list.id),
      }))
      .reverse();

    reversedOpts.push({
      id: ALL_LEARNED_ID,
      label: '全部已学',
      active: selectedUnitId === ALL_LEARNED_ID,
      tone: 'peach',
      onPress: () => setSelectedUnitId(ALL_LEARNED_ID),
    });

    return reversedOpts;
  }, [bookLists, currentListIndex, selectedUnitId]);

  // 手动洗牌按钮：重新随机排列当前词表并从头开始
  const handleReshuffle = useCallback(() => {
    if (deckItems.length === 0) return;
    hapticSelection();
    setDeckItems((prev) => fisherYatesShuffle(prev));
    setFeedbackById({});
    setFinished(false);
    setDeckKey((k) => k + 1);
    showToast('已重新随机洗牌');
  }, [deckItems.length, showToast]);

  const handleRetryCurrent = useCallback(() => {
    hapticSelection();
    setDeckItems((prev) => fisherYatesShuffle(prev));
    setFeedbackById({});
    setFinished(false);
    setDeckKey((k) => k + 1);
  }, []);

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
    async (item: SessionWordItem, feedback: StudyFeedback) => {
      const nextMap: FeedbackMap = { ...feedbackById, [item.word.id]: feedback };
      setFeedbackById(nextMap);

      const curr = await getOrCreateWordProgress(item.word.id);
      const resultKind =
        feedback === 'mastered'
          ? 'mastered'
          : feedback === 'know'
            ? 'know'
            : feedback === 'fuzzy'
              ? 'fuzzy'
              : 'unfamiliar';
      const patch = ebbinghausScheduler.calculateNextReview(curr, resultKind, todayDateKey());
      await upsertWordProgress({
        ...curr,
        ...patch,
        lastStudiedAt: Date.now(),
        lastPracticeMode: 'zh_to_en_flashcard',
      });

      const studiedCount = Object.keys(nextMap).length;
      if (deckItems.length > 0 && studiedCount >= deckItems.length) {
        hapticSuccess();
        setFinished(true);
        void eventBus.emit('session:finished', {
          studiedCount,
          date: todayDateKey(),
        });
      }
    },
    [deckItems.length, feedbackById]
  );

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

      {/* 进度条下方操作行：左下单元选择（倒序 + 最右全部已学，支持横向滚动） | 右下洗牌钮（带卡牌图标） */}
      <View style={styles.subControlBar}>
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
            title="当前单元暂无可复习单词"
            description="请切换其他 List 单元，或先在首页背诵一组新词。"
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

            <Button
              label="错词交给 AI 教练"
              icon="message-circle"
              variant={nextList ? 'secondary' : 'primary'}
              onPress={() => router.replace('/(tabs)/coach')}
              style={{ alignSelf: 'stretch', marginTop: 10 }}
            />
            <Pressable hitSlop={8} style={styles.doneLink} onPress={handleClose}>
              <Text style={{ color: theme.accent, fontSize: 15, fontWeight: '600' }}>完成</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <ZhToEnFlashcardView
          key={deckKey}
          theme={theme}
          items={deckItems}
          feedbackById={feedbackById}
          profile={profile}
          onSpeak={handleSpeak}
          onFeedback={(item, fb) => void handleFeedback(item, fb)}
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
