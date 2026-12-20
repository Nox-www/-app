/**
 * app/my-content.tsx
 * --------------------------------------------------------
 * 图12「我的内容」页（100% 跟随双主题，彻底杜绝深色点进去变白！）：
 *   - 顶栏下方：进度条卡片「完成度：XX%」
 *   - 第一组（三行合一）：本书已学 / 本书待学 / 明日额外单词（支持直接查看、删除与批量添加）
 *   - 组间统计：「总共学习 ___ 单词」（跨词书全局去重累计）
 *   - 第二组：⭐ 生词 / ✓ 熟知词
 *   - 第三组：我的收藏（记录收藏的 AI 妙记、例句卡等）
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useFocusEffect, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { ExtraScheduledWord, FavoriteSnippet, Word } from '@core/contracts/types';
import {
  getOrCreateWordProgress,
  getWordsByIds,
  listAllWordProgress,
  listExtraWordsWithWordByDate,
  listStudyListsByBook,
  listWordBooks,
  removeExtraWord,
  tomorrowKey,
  upsertWordProgress,
} from '@core/database/repositories';
import {
  extractStarredWordIds,
  extractStarredWordMap,
  loadStarredWordsSnapshot,
  setWordStarred,
  subscribeStarredWords,
} from '@core/database/starredWords';
import { eventBus } from '@core/event-bus/EventBus';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { hapticSelection, hapticSuccess, parroAlert } from '@core/ui';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';

type DrawerKind =
  | 'learned'
  | 'pending'
  | 'extra_tomorrow'
  | 'notebook'
  | 'mastered'
  | 'starred'
  | 'favorites'
  | null;

interface ExtraWordItem {
  extra: ExtraScheduledWord;
  word: Word | null;
}

/** 「熟知词」与「星标单词」专用的左滑移出行 */
function SwipeableVocabWordRow({
  word,
  theme,
  unfamiliarCount = 0,
  isMastered = false,
  isStarred = false,
  removeLabel = '移出',
  canSwipeRemove,
  onPress,
  onLongPress,
  onRemove,
  onSwipeActive,
}: {
  word: Word;
  theme: AppTheme;
  unfamiliarCount?: number;
  isMastered?: boolean;
  isStarred?: boolean;
  removeLabel?: string;
  canSwipeRemove: boolean;
  onPress: () => void;
  onLongPress: () => void;
  onRemove: () => void;
  onSwipeActive?: (closeSelf: () => void) => void;
}) {
  const translateX = useSharedValue(0);
  const offsetRef = useRef(0);
  const startRef = useRef(0);
  const [swipingLeft, setSwipingLeft] = useState(false);

  const closeSelf = useCallback(() => {
    offsetRef.current = 0;
    translateX.value = withTiming(0, { duration: 170, easing: Easing.out(Easing.cubic) });
    setSwipingLeft(false);
  }, [translateX]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_evt, gs) =>
          canSwipeRemove && Math.abs(gs.dx) > 7 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.25,
        onPanResponderGrant: () => {
          startRef.current = offsetRef.current;
          onSwipeActive?.(closeSelf);
        },
        onPanResponderMove: (_evt, gs) => {
          const next = Math.max(-114, Math.min(0, startRef.current + gs.dx));
          offsetRef.current = next;
          translateX.value = next;
          setSwipingLeft(next < -2);
        },
        onPanResponderRelease: () => {
          if (offsetRef.current < -38) {
            offsetRef.current = -98;
            translateX.value = withTiming(-98, { duration: 160, easing: Easing.out(Easing.cubic) });
            setSwipingLeft(true);
          } else {
            closeSelf();
          }
        },
        onPanResponderTerminate: () => closeSelf(),
      }),
    [canSwipeRemove, closeSelf, onSwipeActive, translateX]
  );

  const cardStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const webDrag =
    Platform.OS === 'web' && canSwipeRemove
      ? ({ userSelect: 'none', touchAction: 'pan-y' } as any)
      : undefined;

  return (
    <View
      style={[
        styles.swipeWrap,
        {
          backgroundColor: swipingLeft ? theme.semantic.pink.bg : 'transparent',
        },
      ]}
    >
      {canSwipeRemove && swipingLeft && (
        <Pressable
          style={[styles.swipeRemoveBtn, { backgroundColor: theme.semantic.pink.bg }]}
          onPress={() => {
            closeSelf();
            onRemove();
          }}
        >
          <LineIcon name="log-out" size={15} color={theme.semantic.pink.fg} />
          <Text style={{ color: theme.semantic.pink.fg, fontSize: 12, fontWeight: '700' }}>
            {removeLabel}
          </Text>
        </Pressable>
      )}
      <Animated.View {...(canSwipeRemove ? panResponder.panHandlers : {})} style={[cardStyle, webDrag]}>
        <Pressable
          style={[
            styles.wordItem,
            { backgroundColor: theme.card, borderColor: theme.cardBorder, marginBottom: 0 },
          ]}
          onPress={() => {
            if (swipingLeft) {
              closeSelf();
              return;
            }
            onPress();
          }}
          onLongPress={onLongPress}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 }}>
              <Text style={{ color: theme.textPrimary, fontSize: 16, fontWeight: '600' }}>
                {word.spelling}
              </Text>
              {isStarred ? (
                <LineIcon name="star" size={13} color={theme.swipeStar} filled />
              ) : null}
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              {isMastered ? (
                <View
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 999,
                    backgroundColor: theme.semantic.mintGreen.bg,
                  }}
                >
                  <Text style={{ color: theme.semantic.mintGreen.fg, fontSize: 11, fontWeight: '700' }}>
                    熟知
                  </Text>
                </View>
              ) : null}
              {unfamiliarCount > 0 ? (
                <View
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: 2,
                    borderRadius: 999,
                    backgroundColor: theme.semantic.pink.bg,
                  }}
                >
                  <Text style={{ color: theme.semantic.pink.fg, fontSize: 11, fontWeight: '700' }}>
                    不熟 {unfamiliarCount}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
          <Text style={{ color: theme.textSecondary, fontSize: 13, marginTop: 4 }}>
            {formatConciseMeaningLine(word.meanings)}
          </Text>
        </Pressable>
      </Animated.View>
    </View>
  );
}

export default function MyContentScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const settings = useAppStore((s) => s.settings);
  const addExtraWordsForTomorrow = useAppStore((s) => s.addExtraWordsForTomorrow);
  const refreshTomorrowExtraCount = useAppStore((s) => s.refreshTomorrowExtraCount);
  const favorites = useUserContentStore((s) => s.favorites);
  const removeFavorite = useUserContentStore((s) => s.removeFavorite);

  const [bookTitle, setBookTitle] = useState('当前词书');
  const [bookLearnedIds, setBookLearnedIds] = useState<string[]>([]);
  const [bookPendingIds, setBookPendingIds] = useState<string[]>([]);
  const [tomorrowExtras, setTomorrowExtras] = useState<ExtraWordItem[]>([]);
  const [extraDraft, setExtraDraft] = useState('');
  const [totalLearnedAllBooks, setTotalLearnedAllBooks] = useState(0);
  const [notebookIds, setNotebookIds] = useState<string[]>([]);
  const [masteredIds, setMasteredIds] = useState<string[]>([]);
  const [starredIds, setStarredIds] = useState<string[]>([]);
  const [starredMap, setStarredMap] = useState<Record<string, boolean>>({});
  const [starredOrderIndex, setStarredOrderIndex] = useState<Record<string, number>>({});
  const [masteredMap, setMasteredMap] = useState<Record<string, boolean>>({});
  const [unfamiliarByWordId, setUnfamiliarByWordId] = useState<Record<string, number>>({});
  const [learnedSortMode, setLearnedSortMode] = useState<'unfamiliar' | 'az'>('unfamiliar');
  const [starredSortMode, setStarredSortMode] = useState<'recent' | 'unfamiliar' | 'az'>('recent');

  const [drawerKind, setDrawerKind] = useState<DrawerKind>(null);
  const [drawerWords, setDrawerWords] = useState<Word[]>([]);
  const activeDrawerSwipeCloseRef = useRef<(() => void) | null>(null);

  const handleDrawerSwipeActive = useCallback((closeFn: () => void) => {
    if (activeDrawerSwipeCloseRef.current && activeDrawerSwipeCloseRef.current !== closeFn) {
      activeDrawerSwipeCloseRef.current();
    }
    activeDrawerSwipeCloseRef.current = closeFn;
  }, []);

  const loadTomorrowExtras = useCallback(async () => {
    const items = await listExtraWordsWithWordByDate(tomorrowKey());
    setTomorrowExtras(items);
  }, []);

  const loadStats = useCallback(async () => {
    const [books, allProgress, starredSnapshot] = await Promise.all([
      listWordBooks(),
      listAllWordProgress(),
      loadStarredWordsSnapshot(true),
      loadTomorrowExtras(),
    ]);
    const activeBook =
      books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null;
    if (activeBook) setBookTitle(activeBook.title);

    const progMap = new Map(allProgress.map((p) => [p.wordId, p]));
    const nextStarredIds = extractStarredWordIds(starredSnapshot);
    const nextStarredMap = extractStarredWordMap(starredSnapshot);
    const nextStarredOrder: Record<string, number> = {};
    nextStarredIds.forEach((wid, idx) => {
      nextStarredOrder[wid] = idx;
    });
    setStarredIds(nextStarredIds);
    setStarredMap(nextStarredMap);
    setStarredOrderIndex(nextStarredOrder);

    const unfamMap: Record<string, number> = {};
    const nextMasteredIds: string[] = [];
    const nextMasteredMap: Record<string, boolean> = {};
    const learnedIdSet = new Set<string>();

    for (const p of allProgress) {
      unfamMap[p.wordId] = p.unfamiliarCount ?? 0;
      if (p.colorTag === 'mastered_green') {
        nextMasteredIds.push(p.wordId);
        nextMasteredMap[p.wordId] = true;
        learnedIdSet.add(p.wordId);
      } else if (
        p.colorTag !== 'unlearned' ||
        p.totalReviewCount > 0 ||
        (p.unfamiliarCount ?? 0) > 0
      ) {
        learnedIdSet.add(p.wordId);
      }
    }
    // 已学单词统一包含熟知词、星标词和其他所有已学单词
    for (const wid of nextStarredIds) {
      learnedIdSet.add(wid);
    }

    const allLearnedIds = Array.from(learnedIdSet);
    setUnfamiliarByWordId(unfamMap);
    setMasteredIds(nextMasteredIds);
    setMasteredMap(nextMasteredMap);
    setNotebookIds(allLearnedIds);
    setTotalLearnedAllBooks(allLearnedIds.length);

    if (activeBook) {
      const lists = await listStudyListsByBook(activeBook.id);
      const bookWordSet = new Set<string>();
      for (const l of lists) {
        for (const wid of l.wordIds) bookWordSet.add(wid);
      }
      const learned: string[] = [];
      const pending: string[] = [];
      for (const wid of bookWordSet) {
        const p = progMap.get(wid);
        const isLearned =
          nextStarredMap[wid] === true ||
          (p !== undefined &&
            (p.colorTag !== 'unlearned' ||
              p.totalReviewCount > 0 ||
              (p.unfamiliarCount ?? 0) > 0));
        if (isLearned) learned.push(wid);
        else pending.push(wid);
      }
      setBookLearnedIds(learned);
      setBookPendingIds(pending);
    }
  }, [loadTomorrowExtras, settings.activeBookId]);

  /** 从「熟知词」移出恢复为学习中，或从「星标单词」取消星标 */
  const handleRemoveFromDrawer = useCallback(
    async (word: Word) => {
      if (drawerKind !== 'mastered' && drawerKind !== 'starred') return;
      hapticSuccess();
      if (drawerKind === 'starred') {
        await setWordStarred(word.id, false);
      } else {
        const curr = await getOrCreateWordProgress(word.id);
        await upsertWordProgress({
          ...curr,
          colorTag: 'unlearned',
          unfamiliarCount: curr.unfamiliarCount,
        });
      }
      setDrawerWords((prev) => prev.filter((w) => w.id !== word.id));
      await loadStats();
    },
    [drawerKind, loadStats]
  );

  useFocusEffect(
    useCallback(() => {
      void loadStats();
      const unsubStarred = subscribeStarredWords(() => {
        void loadStats();
      });
      const unsubSync = eventBus.on('sync:completed', () => {
        void loadStats();
      });
      return () => {
        unsubStarred();
        unsubSync();
      };
    }, [loadStats])
  );

  const totalInBook = bookLearnedIds.length + bookPendingIds.length;
  const completionPct =
    totalInBook > 0 ? Math.round((bookLearnedIds.length / totalInBook) * 100) : 0;

  const openWordDrawer = async (
    kind: Exclude<DrawerKind, null | 'favorites' | 'extra_tomorrow'>,
    ids: string[]
  ) => {
    setDrawerKind(kind);
    const loaded = ids.length > 0 ? await getWordsByIds(ids.slice(0, 500)) : [];
    setDrawerWords(loaded);
  };

  const handleAddTomorrowWords = async () => {
    const count = await addExtraWordsForTomorrow(extraDraft);
    if (count <= 0) {
      parroAlert('请输入英文单词', '支持单个单词或空格、换行、逗号批量粘贴。');
      return;
    }
    setExtraDraft('');
    await loadTomorrowExtras();
  };

  const handleRemoveTomorrowExtra = async (extraId: string) => {
    await removeExtraWord(extraId);
    await refreshTomorrowExtraCount();
    await loadTomorrowExtras();
  };

  const drawerTitleMap: Record<Exclude<DrawerKind, null>, string> = {
    learned: `本书已学 (${bookLearnedIds.length} 词)`,
    pending: `本书待学 (${bookPendingIds.length} 词)`,
    extra_tomorrow: `明日额外单词 (${tomorrowExtras.length} 词)`,
    notebook: `已学单词 (${notebookIds.length} 词)`,
    mastered: `熟知词 (${masteredIds.length} 词)`,
    starred: `星标单词 (${starredIds.length} 词)`,
    favorites: `我的收藏 (${favorites.length} 条)`,
  };

  const sortedDrawerWords = useMemo(() => {
    if (drawerKind === 'starred') {
      const copy = drawerWords.slice();
      if (starredSortMode === 'az') {
        copy.sort((a, b) => a.spelling.localeCompare(b.spelling, 'en', { sensitivity: 'base' }));
      } else if (starredSortMode === 'unfamiliar') {
        copy.sort((a, b) => {
          const diff = (unfamiliarByWordId[b.id] ?? 0) - (unfamiliarByWordId[a.id] ?? 0);
          if (diff !== 0) return diff;
          return a.spelling.localeCompare(b.spelling, 'en', { sensitivity: 'base' });
        });
      } else {
        copy.sort(
          (a, b) =>
            (starredOrderIndex[a.id] ?? Number.MAX_SAFE_INTEGER) -
            (starredOrderIndex[b.id] ?? Number.MAX_SAFE_INTEGER)
        );
      }
      return copy;
    }
    if (drawerKind !== 'notebook') return drawerWords;
    const copy = drawerWords.slice();
    if (learnedSortMode === 'az') {
      copy.sort((a, b) => a.spelling.localeCompare(b.spelling, 'en', { sensitivity: 'base' }));
    } else {
      copy.sort((a, b) => {
        const diff = (unfamiliarByWordId[b.id] ?? 0) - (unfamiliarByWordId[a.id] ?? 0);
        if (diff !== 0) return diff;
        return a.spelling.localeCompare(b.spelling, 'en', { sensitivity: 'base' });
      });
    }
    return copy;
  }, [
    drawerKind,
    drawerWords,
    learnedSortMode,
    starredOrderIndex,
    starredSortMode,
    unfamiliarByWordId,
  ]);

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* 顶栏 */}
      <View style={[styles.header, { borderBottomColor: theme.divider }]}>
        <Pressable
          style={styles.backBtn}
          hitSlop={8}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/(tabs)/profile');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>词本</Text>
        <Pressable
          hitSlop={8}
          style={{
            height: 32,
            paddingHorizontal: 10,
            borderRadius: radius.pill,
            backgroundColor: theme.sunken,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
          }}
          onPress={() =>
            router.push({ pathname: '/plugin/[route]', params: { route: 'pdf-export' } })
          }
        >
          <LineIcon name="printer" size={14} color={theme.accent} />
          <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>PDF</Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {/* 第一组（三项合一）：本书已学 / 本书待学 / 明日额外单词 */}
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => void openWordDrawer('learned', bookLearnedIds)}
          >
            <View style={styles.rowLeft}>
              <LineIcon name="check-circle" size={18} color={theme.accent} />
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>本书已学</Text>
            </View>
            <View style={styles.rowRight}>
              <Text style={[styles.rowCount, { color: theme.textSecondary }]}>
                {bookLearnedIds.length} 词
              </Text>
              <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
            </View>
          </Pressable>

          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => void openWordDrawer('pending', bookPendingIds)}
          >
            <View style={styles.rowLeft}>
              <LineIcon name="clock" size={18} color={theme.danger} />
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>本书待学</Text>
            </View>
            <View style={styles.rowRight}>
              <Text style={[styles.rowCount, { color: theme.textSecondary }]}>
                {bookPendingIds.length} 词
              </Text>
              <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
            </View>
          </Pressable>

          <Pressable
            style={[styles.row, { borderBottomWidth: 0 }]}
            onPress={() => setDrawerKind('extra_tomorrow')}
          >
            <View style={styles.rowLeft}>
              <LineIcon name="plus-circle" size={18} color={theme.fire} />
              <View>
                <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>明日额外单词</Text>
                <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                  不受每日固定配额限制 · 查词/阅读加餐自动同步
                </Text>
              </View>
            </View>
            <View style={styles.rowRight}>
              <Text style={[styles.rowCount, { color: tomorrowExtras.length > 0 ? theme.fire : theme.textSecondary }]}>
                {tomorrowExtras.length > 0 ? `${tomorrowExtras.length} 词` : '添加'}
              </Text>
              <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
            </View>
          </Pressable>
        </View>

        {/* 第一组与第二组之间统计「总共学习 ___ 单词」 */}
        <View style={[styles.totalBanner, { backgroundColor: theme.sunken }]}>
          <Text style={[styles.totalText, { color: theme.textSecondary }]}>
            总共学习{' '}
            <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 16 }}>
              {totalLearnedAllBooks}
            </Text>{' '}
            单词
          </Text>
        </View>

        {/* 第二组：已学单词（含熟知词、星标词与全部已学） / 熟知词 / 星标单词 */}
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => void openWordDrawer('notebook', notebookIds)}
          >
            <View style={styles.rowLeft}>
              <LineIcon name="layers" size={18} color={theme.accent} />
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>已学单词</Text>
            </View>
            <View style={styles.rowRight}>
              <Text style={[styles.rowCount, { color: theme.textSecondary }]}>
                {notebookIds.length} 词
              </Text>
              <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
            </View>
          </Pressable>

          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => void openWordDrawer('mastered', masteredIds)}
          >
            <View style={styles.rowLeft}>
              <LineIcon name="award" size={18} color={theme.accent} />
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>熟知词</Text>
            </View>
            <View style={styles.rowRight}>
              <Text style={[styles.rowCount, { color: theme.textSecondary }]}>
                {masteredIds.length} 词
              </Text>
              <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
            </View>
          </Pressable>

          <Pressable
            style={[styles.row, { borderBottomWidth: 0 }]}
            onPress={() => void openWordDrawer('starred', starredIds)}
          >
            <View style={styles.rowLeft}>
              <LineIcon name="star" size={18} color={theme.swipeStar} filled />
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>星标单词</Text>
            </View>
            <View style={styles.rowRight}>
              <Text style={[styles.rowCount, { color: theme.textSecondary }]}>
                {starredIds.length} 词
              </Text>
              <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
            </View>
          </Pressable>
        </View>

        {/* 第三组：我的收藏 */}
        <View
          style={[
            styles.groupCard,
            { backgroundColor: theme.card, borderColor: theme.cardBorder, marginTop: 14 },
          ]}
        >
          <Pressable
            style={[styles.row, { borderBottomWidth: 0 }]}
            onPress={() => setDrawerKind('favorites')}
          >
            <View style={styles.rowLeft}>
              <LineIcon name="bookmark" size={18} color={theme.success} />
              <View>
                <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>我的收藏</Text>
                <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                  收藏的 AI 妙记、例句卡与词典笔记
                </Text>
              </View>
            </View>
            <View style={styles.rowRight}>
              <Text style={[styles.rowCount, { color: theme.textSecondary }]}>
                {favorites.length} 条
              </Text>
              <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
            </View>
          </Pressable>
        </View>
      </ScrollView>

      {/* 二级词表 / 明日额外单词 / 收藏抽屉 */}
      <Modal
        visible={drawerKind !== null}
        animationType="slide"
        onRequestClose={() => setDrawerKind(null)}
      >
        <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
          <View style={[styles.header, { borderBottomColor: theme.divider }]}>
            <Pressable style={styles.backBtn} onPress={() => setDrawerKind(null)}>
              <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
            </Pressable>
            <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>
              {drawerKind ? drawerTitleMap[drawerKind] : ''}
            </Text>
            <View style={styles.backBtn} />
          </View>

          {drawerKind === 'extra_tomorrow' ? (
            <FlatList<ExtraWordItem>
              data={tomorrowExtras}
              keyExtractor={(item) => item.extra.id}
              contentContainerStyle={styles.drawerList}
              ListHeaderComponent={
                <View
                  style={[
                    styles.extraInputCard,
                    { backgroundColor: theme.card, borderColor: theme.cardBorder },
                  ]}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <LineIcon name="plus-circle" size={16} color={theme.accent} />
                    <Text style={{ color: theme.textPrimary, fontSize: 14, fontWeight: '700' }}>
                      批量添加明日额外单词
                    </Text>
                  </View>
                  <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4, lineHeight: 18 }}>
                    直接输入或粘贴英文单词（空格、逗号或换行分隔），明日会在首页自动生成「加餐」单元。
                  </Text>
                  <TextInput
                    value={extraDraft}
                    onChangeText={setExtraDraft}
                    multiline
                    placeholder="例如：problem, ephemeral, pragmatic"
                    placeholderTextColor={theme.textTertiary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.extraInput,
                      {
                        backgroundColor: theme.sunken,
                        color: theme.textPrimary,
                        borderColor: theme.cardBorder,
                      },
                    ]}
                  />
                  <Pressable
                    style={[styles.extraSubmitBtn, { backgroundColor: theme.accent }]}
                    onPress={() => void handleAddTomorrowWords()}
                  >
                    <Text style={{ color: theme.onAccent, fontWeight: '700', fontSize: 14 }}>
                      + 加入明日计划
                    </Text>
                  </Pressable>
                </View>
              }
              renderItem={({ item }) => {
                const spelling = item.word?.spelling ?? item.extra.wordId;
                const meaningLine = item.word
                  ? formatConciseMeaningLine(item.word.meanings)
                  : '点击长按查看词典释义';
                return (
                  <Pressable
                    style={[
                      styles.wordItem,
                      { backgroundColor: theme.card, borderColor: theme.cardBorder },
                    ]}
                    onPress={() => void audioService.speakWord(spelling, settings.accent)}
                    onLongPress={() => {
                      setDrawerKind(null);
                      router.push({
                        pathname: '/plugin/[route]',
                        params: { route: 'dictionary', word: spelling },
                      });
                    }}
                  >
                    <View style={styles.favHeader}>
                      <Text style={{ color: theme.textPrimary, fontSize: 16, fontWeight: '600' }}>
                        {spelling}
                      </Text>
                      <Pressable
                        hitSlop={8}
                        onPress={() => void handleRemoveTomorrowExtra(item.extra.id)}
                      >
                        <Text style={{ color: theme.danger, fontSize: 12, fontWeight: '600' }}>
                          移除
                        </Text>
                      </Pressable>
                    </View>
                    <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                      {meaningLine}
                    </Text>
                    {item.extra.contextSentence ? (
                      <Text
                        style={{
                          color: theme.textTertiary,
                          fontSize: 12,
                          marginTop: 6,
                          fontStyle: 'italic',
                        }}
                      >
                        “{item.extra.contextSentence}”
                      </Text>
                    ) : null}
                  </Pressable>
                );
              }}
              ListEmptyComponent={
                <Text style={[styles.emptyHint, { color: theme.textSecondary }]}>
                  明日还没有额外单词，可在上方直接输入，或在 Miraa 阅读精听时点词一键加入。
                </Text>
              }
            />
          ) : drawerKind === 'favorites' ? (
            <FlatList<FavoriteSnippet>
              data={favorites}
              keyExtractor={(item) => item.id}
              contentContainerStyle={styles.drawerList}
              renderItem={({ item }) => (
                <View
                  style={[
                    styles.favCard,
                    { backgroundColor: theme.card, borderColor: theme.cardBorder },
                  ]}
                >
                  <View style={styles.favHeader}>
                    <Pressable
                      onPress={() => void audioService.speakWord(item.spelling, settings.accent)}
                    >
                      <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 15 }}>
                        {item.spelling} · {item.title}
                      </Text>
                    </Pressable>
                    <Pressable onPress={() => void removeFavorite(item.id)}>
                      <Text style={{ color: theme.danger, fontSize: 12 }}>删除</Text>
                    </Pressable>
                  </View>
                  <Text style={{ color: theme.textPrimary, fontSize: 14, lineHeight: 20 }}>
                    {item.content}
                  </Text>
                  {item.translation && (
                    <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4 }}>
                      {item.translation}
                    </Text>
                  )}
                </View>
              )}
              ListEmptyComponent={
                <Text style={[styles.emptyHint, { color: theme.textSecondary }]}>
                  还没有收藏内容，在查词页 AI 妙记或例句旁点击星标即可一键收藏。
                </Text>
              }
            />
          ) : (
            <FlatList<Word>
              data={sortedDrawerWords}
              keyExtractor={(item) => item.id}
              contentContainerStyle={styles.drawerList}
              ListHeaderComponent={
                drawerKind === 'notebook' ||
                drawerKind === 'mastered' ||
                drawerKind === 'starred' ||
                drawerKind === 'learned' ? (
                  <View style={{ marginBottom: 12, gap: 10 }}>
                    {sortedDrawerWords.length > 0 && (
                      <View style={{ flexDirection: 'row', gap: 10 }}>
                        <Pressable
                          style={({ pressed }) => [
                            {
                              flex: 1,
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 6,
                              height: 40,
                              borderRadius: radius.pill,
                              backgroundColor: theme.card,
                              borderWidth: 1,
                              borderColor: theme.cardBorder,
                              opacity: pressed ? 0.85 : 1,
                            },
                          ]}
                          onPress={() => {
                            hapticSelection();
                            const src = drawerKind;
                            setDrawerKind(null);
                            router.push({
                              pathname: '/study/session',
                              params: {
                                mode: 'zh_to_en_flashcard',
                                source: src,
                                unitLabel:
                                  src === 'notebook'
                                    ? '已学单词'
                                    : src === 'starred'
                                      ? '星标单词'
                                      : src === 'learned'
                                        ? '本书已学'
                                        : '熟知词',
                              },
                            });
                          }}
                        >
                          <LineIcon name="layers" size={16} color={theme.accent} />
                          <Text style={{ color: theme.textPrimary, fontSize: 14, fontWeight: '700' }}>
                            闪卡复习 ({sortedDrawerWords.length})
                          </Text>
                        </Pressable>

                        <Pressable
                          style={({ pressed }) => [
                            {
                              flex: 1,
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 6,
                              height: 40,
                              borderRadius: radius.pill,
                              backgroundColor: theme.card,
                              borderWidth: 1,
                              borderColor: theme.cardBorder,
                              opacity: pressed ? 0.85 : 1,
                            },
                          ]}
                          onPress={() => {
                            hapticSelection();
                            const src = drawerKind;
                            setDrawerKind(null);
                            router.push({
                              pathname: '/study/quiz',
                              params: {
                                source: src,
                              },
                            });
                          }}
                        >
                          <LineIcon name="edit-3" size={16} color={theme.accent} />
                          <Text style={{ color: theme.textPrimary, fontSize: 14, fontWeight: '700' }}>
                            拼写 / 选择测试
                          </Text>
                        </Pressable>
                      </View>
                    )}

                    {drawerKind === 'notebook' && (
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                        <Text style={{ color: theme.textTertiary, fontSize: 12 }}>
                          含熟知词、星标词及全部已学
                        </Text>
                        <View style={{ flexDirection: 'row', gap: 6 }}>
                          {(
                            [
                              { key: 'unfamiliar', label: '不熟度↓' },
                              { key: 'az', label: 'A → Z' },
                            ] as const
                          ).map((opt) => {
                            const active = learnedSortMode === opt.key;
                            return (
                              <Pressable
                                key={opt.key}
                                onPress={() => {
                                  hapticSelection();
                                  setLearnedSortMode(opt.key);
                                }}
                                style={{
                                  paddingHorizontal: 10,
                                  paddingVertical: 4,
                                  borderRadius: radius.pill,
                                  backgroundColor: active ? theme.mint : theme.sunken,
                                }}
                              >
                                <Text
                                  style={{
                                    color: active ? theme.onMint : theme.textSecondary,
                                    fontSize: 11.5,
                                    fontWeight: active ? '700' : '600',
                                  }}
                                >
                                  {opt.label}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                    )}

                    {drawerKind === 'starred' && (
                      <View style={{ gap: 6 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                          <Text style={{ color: theme.textTertiary, fontSize: 12 }}>
                            向左滑动单词可取消星标
                          </Text>
                          <View style={{ flexDirection: 'row', gap: 6 }}>
                            {(
                              [
                                { key: 'recent', label: '最近' },
                                { key: 'unfamiliar', label: '不熟度↓' },
                                { key: 'az', label: 'A → Z' },
                              ] as const
                            ).map((opt) => {
                              const active = starredSortMode === opt.key;
                              return (
                                <Pressable
                                  key={opt.key}
                                  onPress={() => {
                                    hapticSelection();
                                    setStarredSortMode(opt.key);
                                  }}
                                  style={{
                                    paddingHorizontal: 9,
                                    paddingVertical: 4,
                                    borderRadius: radius.pill,
                                    backgroundColor: active ? theme.mint : theme.sunken,
                                  }}
                                >
                                  <Text
                                    style={{
                                      color: active ? theme.onMint : theme.textSecondary,
                                      fontSize: 11.5,
                                      fontWeight: active ? '700' : '600',
                                    }}
                                  >
                                    {opt.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        </View>
                      </View>
                    )}

                    {drawerKind === 'mastered' && (
                      <Text style={{ color: theme.textTertiary, fontSize: 12 }}>
                        向左滑动单词可移出熟知词并恢复为学习中
                      </Text>
                    )}
                  </View>
                ) : undefined
              }
              renderItem={({ item }) => (
                <SwipeableVocabWordRow
                  word={item}
                  theme={theme}
                  unfamiliarCount={
                    drawerKind === 'notebook' || drawerKind === 'starred'
                      ? (unfamiliarByWordId[item.id] ?? 0)
                      : 0
                  }
                  isMastered={drawerKind === 'notebook' && Boolean(masteredMap[item.id])}
                  isStarred={
                    (drawerKind === 'notebook' || drawerKind === 'starred') &&
                    Boolean(starredMap[item.id])
                  }
                  removeLabel={drawerKind === 'starred' ? '取消星标' : '移出'}
                  canSwipeRemove={drawerKind === 'mastered' || drawerKind === 'starred'}
                  onPress={() => {
                    hapticSelection();
                    void audioService.speakWord(item.spelling, settings.accent);
                  }}
                  onLongPress={() => {
                    setDrawerKind(null);
                    router.push({
                      pathname: '/plugin/[route]',
                      params: { route: 'dictionary', word: item.spelling },
                    });
                  }}
                  onRemove={() => void handleRemoveFromDrawer(item)}
                  onSwipeActive={handleDrawerSwipeActive}
                />
              )}
              ListEmptyComponent={
                <Text style={[styles.emptyHint, { color: theme.textSecondary }]}>暂无单词记录</Text>
              }
            />
          )}
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backGlyph: {
    fontSize: 30,
    lineHeight: 32,
  },
  headerTitle: {
    fontSize: fontSize.title,
    fontWeight: '600',
  },
  body: {
    padding: spacing.lg,
    paddingBottom: 40,
  },
  progressCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    marginBottom: 14,
  },
  progressHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  progressBook: {
    fontSize: 13,
    flex: 1,
    marginRight: 8,
  },
  progressPct: {
    fontSize: 14,
    fontWeight: '700',
  },
  progressTrack: {
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 4,
  },
  groupCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
    paddingRight: 8,
  },
  rowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  rowIcon: {
    fontSize: 18,
    width: 24,
    textAlign: 'center',
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '500',
  },
  rowCount: {
    fontSize: 13,
    fontWeight: '500',
  },
  totalBanner: {
    marginVertical: 14,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: radius.md,
    alignItems: 'center',
  },
  totalText: {
    fontSize: 14,
    fontWeight: '500',
  },
  drawerList: {
    padding: spacing.md,
    gap: 10,
    paddingBottom: 36,
  },
  extraInputCard: {
    padding: 16,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 8,
  },
  extraInput: {
    minHeight: 74,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 14,
    marginTop: 10,
    textAlignVertical: 'top',
  },
  extraSubmitBtn: {
    marginTop: 12,
    height: 42,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swipeWrap: {
    borderRadius: radius.md,
    overflow: 'hidden',
    position: 'relative',
  },
  swipeRemoveBtn: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    width: 98,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  wordItem: {
    padding: 14,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  favCard: {
    padding: 14,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  favHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  emptyHint: {
    textAlign: 'center',
    marginTop: 40,
    fontSize: 14,
    lineHeight: 22,
    paddingHorizontal: 20,
  },
});
