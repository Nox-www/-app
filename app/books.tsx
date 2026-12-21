/**
 * app/books.tsx
 * --------------------------------------------------------
 * Parro v3.03 词书计划页：
 *   - 每天固定安排 1 个新学 List，日期连续排列（Day1..DayN），绝不跳日
 *   - 切换在学词书弹窗：
 *       · 列表区固定高度，严格仅显示 4 本词书，超出上下滑动
 *       · 任意词书卡片支持向左滑动，露出「收藏图标」与「删除图标」（删除图标位于屏幕最右侧）
 *   - 复习节奏支持预设与自定义：
 *       · 添加自定义计划（如输入 1/2/3/4）后，在复习节奏同一行直接新增对应小胶囊「1/2/3/4」
 *       · 调整界面实时推算并展示「最高单词日 xxx 个」与「完成计划所需 xxx 日」
 *   - 导入自定义词书支持 Excel (.xlsx) / CSV / TXT 文件导入（第 2 列留空自动匹配内置 10,963 词库简易释义）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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

import { LineIcon } from '@core/components/LineIcon';
import type { StudyList, WordBook } from '@core/contracts/types';
import { pickAndImportExcelWordBook } from '@core/database/excelWordbookImporter';
import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  importWordBookFromText,
  listAllWordProgress,
  listStudyListsByBook,
  listWordBooks,
  removeWordBook,
  reorganizeWordBookLists,
} from '@core/database/repositories';
import { CORE_PLUGIN_ID } from '@core/database/schema';
import { eventBus } from '@core/event-bus/EventBus';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import {
  createEmptyBookPlanState,
  projectFutureDays,
  type BookPlanState,
  type ProjectedPlanRow,
} from '@core/scheduler/flexiblePlan';
import { loadOrMigrateBookPlan } from '@core/scheduler/flexiblePlanRepository';
import {
  PRESET_MASTERED_RETURN_DAYS,
  PRESET_REVIEW_OFFSETS,
  formatReviewOffsetsLabel,
  loadScheduleBundle,
  normalizeReviewOffsets,
  saveMasteredReturnDays,
  saveScheduleBundle,
  type ActivePlanId,
  type SavedCustomPlan,
} from '@core/scheduler/reviewScheduleConfig';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { ToastBanner, hapticImpactMedium, hapticSelection, hapticSuccess, parroAlert } from '@core/ui';

const FAVORITE_BOOKS_KV_KEY = 'favorite_wordbook_ids_v1';
const PRESET_OFFSETS = PRESET_REVIEW_OFFSETS;

const QUICK_ADD_DAYS = [1, 2, 3, 4, 7, 15, 30];

/** 固定显示 4 本词书的高度常量：4 × 62 + 3 × 8 = 272 */
const BOOK_OPTION_HEIGHT = 62;
const BOOK_OPTION_GAP = 8;
const BOOK_LIST_FIXED_HEIGHT = BOOK_OPTION_HEIGHT * 4 + BOOK_OPTION_GAP * 3;
const BOOK_SWIPE_REVEAL_WIDTH = 112;

type PlanRow = ProjectedPlanRow;

function normalizeOffsets(raw: readonly number[]): number[] {
  return normalizeReviewOffsets(raw);
}

function parseOffsetsFromInput(raw: string): number[] {
  const tokens = raw
    .split(/[^0-9]+/)
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= 180);
  return normalizeReviewOffsets(tokens);
}

function formatOffsetsLabel(offsets: readonly number[]): string {
  return formatReviewOffsetsLabel(offsets);
}

/** 词书卡片左滑行：左滑露出「收藏图标 + 删除图标（删除位于屏幕最右侧）」 */
function SwipeableBookRow({
  book,
  selected,
  favorited,
  theme,
  onSelect,
  onLongPress,
  onToggleFavorite,
  onDelete,
  onSwipeActive,
}: {
  book: WordBook;
  selected: boolean;
  favorited: boolean;
  theme: AppTheme;
  onSelect: () => void;
  onLongPress: () => void;
  onToggleFavorite: () => void;
  onDelete: () => void;
  onSwipeActive: (closeSelf: () => void) => void;
}) {
  const translateX = useSharedValue(0);
  const offsetRef = useRef(0);
  const startRef = useRef(0);
  const lastSwipeAtRef = useRef(0);
  const [swiping, setSwiping] = useState(false);

  const closeSelf = useCallback(() => {
    offsetRef.current = 0;
    translateX.value = withTiming(0, { duration: 170, easing: Easing.out(Easing.cubic) });
    setSwiping(false);
  }, [translateX]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_evt, gs) =>
          Math.abs(gs.dx) > 7 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.25,
        onPanResponderGrant: () => {
          startRef.current = offsetRef.current;
          onSwipeActive(closeSelf);
        },
        onPanResponderMove: (_evt, gs) => {
          if (Math.abs(gs.dx) > 6) lastSwipeAtRef.current = Date.now();
          const next = Math.max(-BOOK_SWIPE_REVEAL_WIDTH - 16, Math.min(0, startRef.current + gs.dx));
          offsetRef.current = next;
          translateX.value = next;
          setSwiping(next < -2);
        },
        onPanResponderRelease: (_evt, gs) => {
          if (Math.abs(gs.dx) > 6) lastSwipeAtRef.current = Date.now();
          if (offsetRef.current < -42) {
            offsetRef.current = -BOOK_SWIPE_REVEAL_WIDTH;
            translateX.value = withTiming(-BOOK_SWIPE_REVEAL_WIDTH, {
              duration: 165,
              easing: Easing.out(Easing.cubic),
            });
            setSwiping(true);
          } else {
            closeSelf();
          }
        },
        onPanResponderTerminate: () => {
          lastSwipeAtRef.current = Date.now();
          closeSelf();
        },
      }),
    [closeSelf, onSwipeActive, translateX]
  );

  const cardAnimStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const webDrag =
    Platform.OS === 'web' ? ({ userSelect: 'none', touchAction: 'pan-y' } as any) : undefined;

  return (
    <View style={styles.bookSwipeContainer}>
      {/* 右侧底层操作区：收藏图标（内侧） + 删除图标（屏幕最右侧） */}
      {swiping && (
        <View style={styles.bookSwipeActions}>
          <Pressable
            accessibilityLabel="收藏词书"
            style={[
              styles.bookSwipeActionBtn,
              { backgroundColor: theme.semantic.lemon.bg },
            ]}
            onPress={() => {
              closeSelf();
              onToggleFavorite();
            }}
          >
            <LineIcon
              name="star"
              size={18}
              filled={favorited}
              color={favorited ? theme.accent : theme.semantic.lemon.fg}
            />
          </Pressable>
          <Pressable
            accessibilityLabel="删除词书"
            style={[
              styles.bookSwipeActionBtn,
              { backgroundColor: theme.semantic.pink.bg },
            ]}
            onPress={() => {
              closeSelf();
              onDelete();
            }}
          >
            <LineIcon name="trash-2" size={18} color={theme.semantic.pink.fg} />
          </Pressable>
        </View>
      )}

      <Animated.View {...panResponder.panHandlers} style={[cardAnimStyle, webDrag]}>
        <Pressable
          style={[
            styles.bookOption,
            {
              backgroundColor: selected ? theme.accentSoft : theme.sunken,
              borderColor: selected ? theme.accent : 'transparent',
            },
          ]}
          onPress={() => {
            if (Date.now() - lastSwipeAtRef.current < 320) return;
            if (swiping) {
              closeSelf();
              return;
            }
            onSelect();
          }}
          onLongPress={() => {
            if (Date.now() - lastSwipeAtRef.current < 320) return;
            if (swiping) closeSelf();
            onLongPress();
          }}
          delayLongPress={280}
        >
          <View style={{ flex: 1, minWidth: 0, marginRight: 8 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              {favorited && <LineIcon name="star" size={13} filled color={theme.semantic.lemon.fg} />}
              <Text
                style={{
                  color: selected ? theme.accent : theme.textPrimary,
                  fontWeight: '600',
                  fontSize: 14,
                  flexShrink: 1,
                }}
                numberOfLines={1}
              >
                {book.title}
              </Text>
              {selected && (
                <View
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 1.5,
                    borderRadius: 999,
                    backgroundColor: theme.mint,
                    flexShrink: 0,
                  }}
                >
                  <Text style={{ color: theme.onMint, fontWeight: '700', fontSize: 10.5 }}>当前</Text>
                </View>
              )}
            </View>
            <Text
              style={{ color: theme.textSecondary, fontSize: 12, marginTop: 2 }}
              numberOfLines={1}
            >
              共 {book.totalWords} 词 · 每单元 {book.wordsPerList} 词 · {book.isShuffle ? '随机序' : '原书序'}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', flexShrink: 0 }}>
            <Pressable
              hitSlop={6}
              onPress={(e) => {
                e?.stopPropagation?.();
                onLongPress();
              }}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 999,
                backgroundColor: theme.card,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.cardBorder,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 3,
              }}
            >
              <LineIcon name="sliders" size={11} color={theme.accent} />
              <Text style={{ color: theme.accent, fontSize: 11, fontWeight: '700' }}>排版</Text>
            </Pressable>
          </View>
        </Pressable>
      </Animated.View>
    </View>
  );
}

export default function StudyPlanScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const settings = useAppStore((s) => s.settings);
  const planRevision = useAppStore((s) => s.planRevision);
  const setActiveBookId = useAppStore((s) => s.setActiveBookId);
  const setDailyNewListQuota = useAppStore((s) => s.setDailyNewListQuota);
  const refreshToday = useAppStore((s) => s.refreshToday);
  const bumpPlanRevision = useAppStore((s) => s.bumpPlanRevision);

  const [books, setBooks] = useState<WordBook[]>([]);
  const [favoriteBookIds, setFavoriteBookIds] = useState<string[]>([]);
  const [lists, setLists] = useState<StudyList[]>([]);
  const [learnedInBook, setLearnedInBook] = useState(0);
  const [bookPlanState, setBookPlanState] = useState<BookPlanState | null>(null);
  const [activePlanDay, setActivePlanDay] = useState(1);
  const [completedDayDates, setCompletedDayDates] = useState<Record<string, string>>({});

  const [activePlanId, setActivePlanId] = useState<ActivePlanId>('sprint_4');
  const [customPlans, setCustomPlans] = useState<SavedCustomPlan[]>([]);
  const [masteredReturnDays, setMasteredReturnDays] = useState<number[]>([]);
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const [customPlanInput, setCustomPlanInput] = useState('');

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [layoutBook, setLayoutBook] = useState<WordBook | null>(null);
  const [layoutWordsInput, setLayoutWordsInput] = useState('50');
  const [layoutShuffle, setLayoutShuffle] = useState(false);
  const [layoutSaving, setLayoutSaving] = useState(false);
  const [toastText, setToastText] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastText(msg);
    setTimeout(() => {
      setToastText((curr) => (curr === msg ? null : curr));
    }, 2400);
  }, []);

  const openBookLayoutModal = useCallback((book: WordBook) => {
    hapticImpactMedium();
    setLayoutBook(book);
    setLayoutWordsInput(String(book.wordsPerList || 50));
    setLayoutShuffle(Boolean(book.isShuffle));
  }, []);

  const [importOpen, setImportOpen] = useState(false);
  const [importTitle, setImportTitle] = useState('');
  const [importBody, setImportBody] = useState('');
  const [importingExcel, setImportingExcel] = useState(false);

  const activeBookSwipeCloseRef = useRef<(() => void) | null>(null);
  const handleBookSwipeActive = useCallback((closeFn: () => void) => {
    if (activeBookSwipeCloseRef.current && activeBookSwipeCloseRef.current !== closeFn) {
      activeBookSwipeCloseRef.current();
    }
    activeBookSwipeCloseRef.current = closeFn;
  }, []);

  useEffect(() => {
    void Promise.all([
      loadScheduleBundle(),
      PluginKVStore.get<string[]>(CORE_PLUGIN_ID, FAVORITE_BOOKS_KV_KEY),
    ]).then(([bundle, favIds]) => {
      if (Array.isArray(favIds)) {
        setFavoriteBookIds(favIds.filter((id): id is string => typeof id === 'string'));
      }
      setCustomPlans(bundle.customPlans);
      setActivePlanId(bundle.activePlanId);
      setMasteredReturnDays(bundle.masteredReturnDays);
    });
  }, []);

  const persistSchedule = useCallback(
    async (
      nextActiveId: ActivePlanId,
      nextPlans: SavedCustomPlan[],
      nextReturnDays?: readonly number[]
    ) => {
      try {
        const saved = await saveScheduleBundle(nextActiveId, nextPlans, nextReturnDays);
        setActivePlanId(saved.activePlanId);
        setCustomPlans(saved.customPlans);
        setMasteredReturnDays(saved.masteredReturnDays);
        bumpPlanRevision();
        void refreshToday();
        showToast(`已切换复习节奏：${formatOffsetsLabel(saved.offsets)} 天`);
      } catch (err: unknown) {
        console.warn('[books] 保存复习节奏失败：', err);
      }
    },
    [bumpPlanRevision, refreshToday, showToast]
  );

  const handleToggleMasteredReturnDay = useCallback(
    async (day: number) => {
      hapticSelection();
      const exists = masteredReturnDays.includes(day);
      const next = exists
        ? masteredReturnDays.filter((d) => d !== day)
        : normalizeReviewOffsets([...masteredReturnDays, day]);
      setMasteredReturnDays(next);
      const saved = await saveMasteredReturnDays(next);
      setMasteredReturnDays(saved.masteredReturnDays);
      bumpPlanRevision();
      void refreshToday();
      showToast(
        saved.masteredReturnDays.length === 0
          ? '已关闭熟词归位回顾'
          : `熟词将在第 ${saved.masteredReturnDays.join(' / ')} 天复习时自动归位回顾`
      );
    },
    [bumpPlanRevision, masteredReturnDays, refreshToday, showToast]
  );

  const handleClearMasteredReturnDays = useCallback(async () => {
    hapticSelection();
    setMasteredReturnDays([]);
    await saveMasteredReturnDays([]);
    bumpPlanRevision();
    void refreshToday();
    showToast('已关闭熟词归位回顾');
  }, [bumpPlanRevision, refreshToday, showToast]);

  const handleMergeReturnDaysIntoSchedule = useCallback(
    async (baseOffsets: readonly number[], daysToAdd: readonly number[]) => {
      const merged = normalizeReviewOffsets([...baseOffsets, ...daysToAdd]);
      const label = formatOffsetsLabel(merged);
      const existing = customPlans.find((p) => p.label === label);
      if (existing) {
        await persistSchedule(existing.id, customPlans, masteredReturnDays);
        return;
      }
      const newPlan: SavedCustomPlan = {
        id: 'custom_' + Date.now().toString(36),
        label,
        offsets: merged,
      };
      const nextPlans = [...customPlans, newPlan];
      hapticSuccess();
      setCustomPlans(nextPlans);
      setActivePlanId(newPlan.id);
      await persistSchedule(newPlan.id, nextPlans, masteredReturnDays);
    },
    [customPlans, masteredReturnDays, persistSchedule]
  );

  const loadPlan = useCallback(async () => {
    const [allBooks, allProg, scheduleBundle] = await Promise.all([
      listWordBooks(),
      listAllWordProgress(),
      loadScheduleBundle(),
    ]);
    setBooks(allBooks);
    setMasteredReturnDays(scheduleBundle.masteredReturnDays);
    const active =
      allBooks.find((b) => b.id === settings.activeBookId) ?? allBooks[0] ?? null;
    if (!active) {
      setLists([]);
      setLearnedInBook(0);
      setBookPlanState(null);
      setActivePlanDay(1);
      setCompletedDayDates({});
      return;
    }
    const bookLists = await listStudyListsByBook(active.id);
    setLists(bookLists);

    const today = todayDateKey();
    const loaded = await loadOrMigrateBookPlan({
      bookId: active.id,
      lists: bookLists,
      reviewIntervals: scheduleBundle.offsets,
      dailyNewListQuota: settings.dailyNewListQuota,
      todayKey: today,
      activateTodayIfNeeded: false,
    });
    setBookPlanState(loaded.state);
    setActivePlanDay(loaded.activeDay);
    setCompletedDayDates(loaded.completedDayDates);

    const progMap = new Map(allProg.map((p) => [p.wordId, p]));
    const wordSet = new Set<string>();
    let learned = 0;
    for (const l of bookLists) {
      for (const wid of l.wordIds) {
        if (wordSet.has(wid)) continue;
        wordSet.add(wid);
        const p = progMap.get(wid);
        if (
          p &&
          (p.colorTag !== 'unlearned' ||
            p.totalReviewCount > 0 ||
            (p.unfamiliarCount ?? 0) > 0)
        ) {
          learned += 1;
        }
      }
    }
    setLearnedInBook(learned);
  }, [settings.activeBookId, settings.dailyNewListQuota]);

  useFocusEffect(
    useCallback(() => {
      void loadPlan();
    }, [loadPlan, planRevision])
  );

  useEffect(() => {
    return eventBus.on('sync:completed', () => {
      void loadPlan();
    });
  }, [loadPlan]);

  // 收藏的词书置顶排列
  const orderedBooks = useMemo(() => {
    const favSet = new Set(favoriteBookIds);
    return books.slice().sort((a, b) => {
      const af = favSet.has(a.id) ? 0 : 1;
      const bf = favSet.has(b.id) ? 0 : 1;
      return af - bf;
    });
  }, [books, favoriteBookIds]);

  const activeBook = useMemo(
    () => books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null,
    [books, settings.activeBookId]
  );

  const totalWords = activeBook?.totalWords ?? 0;
  const pct =
    totalWords > 0
      ? Math.min(100, Math.round((learnedInBook / totalWords) * 100))
      : 0;

  const reviewOffsets = useMemo<readonly number[]>(() => {
    if (activePlanId === 'sprint_4') return PRESET_OFFSETS.sprint_4;
    if (activePlanId === 'ebbinghaus_5') return PRESET_OFFSETS.ebbinghaus_5;
    const found = customPlans.find((p) => p.id === activePlanId);
    return found ? found.offsets : PRESET_OFFSETS.sprint_4;
  }, [activePlanId, customPlans]);

  const { matrixRows, totalDays, peakDailyWords, projectedActiveDay } = useMemo(() => {
    if (lists.length === 0) {
      return {
        matrixRows: [] as PlanRow[],
        totalDays: 0,
        peakDailyWords: 0,
        projectedActiveDay: 1,
      };
    }
    const effectiveState =
      bookPlanState ?? createEmptyBookPlanState(activeBook?.id ?? 'default');
    const projection = projectFutureDays({
      state: effectiveState,
      lists,
      activeReviewIntervals: reviewOffsets,
      dailyNewListQuota: settings.dailyNewListQuota,
      todayKey: todayDateKey(),
    });
    return {
      // 渲染上限仅限制 UI 列表截断，绝不限制真实排期、totalDays 与 peakDailyWords
      matrixRows: projection.rows.slice(0, 400),
      totalDays: projection.totalDays,
      peakDailyWords: projection.peakDailyWords,
      projectedActiveDay: projection.activeDay,
    };
  }, [activeBook?.id, bookPlanState, lists, reviewOffsets, settings.dailyNewListQuota]);

  const handleSelectPlan = (planId: ActivePlanId) => {
    hapticSelection();
    setActivePlanId(planId);
    void persistSchedule(planId, customPlans);
  };

  /** 解析输入的「1/2/3/4」并直接在同一行新增小胶囊 */
  const handleSaveCustomPlan = () => {
    const offsets = parseOffsetsFromInput(customPlanInput);
    if (offsets.length === 0) {
      showToast('请输入 1~180 的间隔天数，如 1/2/3/4 或 1/3/7/14');
      return;
    }
    const label = formatOffsetsLabel(offsets);
    const existing = customPlans.find((p) => p.label === label);
    if (existing) {
      handleSelectPlan(existing.id);
      setCustomPlanInput('');
      setCustomEditorOpen(false);
      return;
    }
    const newPlan: SavedCustomPlan = {
      id: 'custom_' + Date.now().toString(36),
      label,
      offsets,
    };
    const nextPlans = [...customPlans, newPlan];
    hapticSuccess();
    setCustomPlans(nextPlans);
    setActivePlanId(newPlan.id);
    setCustomPlanInput('');
    setCustomEditorOpen(false);
    void persistSchedule(newPlan.id, nextPlans);
  };

  const handleDeleteCustomPlan = (planId: string) => {
    hapticSelection();
    const nextPlans = customPlans.filter((p) => p.id !== planId);
    const nextActive = activePlanId === planId ? 'sprint_4' : activePlanId;
    setCustomPlans(nextPlans);
    setActivePlanId(nextActive);
    void persistSchedule(nextActive, nextPlans);
  };

  const handleToggleFavoriteBook = (bookId: string) => {
    hapticSelection();
    setFavoriteBookIds((prev) => {
      const exists = prev.includes(bookId);
      const next = exists ? prev.filter((id) => id !== bookId) : [bookId, ...prev];
      void PluginKVStore.set(CORE_PLUGIN_ID, FAVORITE_BOOKS_KV_KEY, next);
      return next;
    });
  };

  const handleDeleteBook = (book: WordBook) => {
    if (books.length <= 1) {
      parroAlert('无法删除', '至少需要保留 1 本在学词书。');
      return;
    }
    const performDelete = async () => {
      await removeWordBook(book.id);
      const remaining = books.filter((b) => b.id !== book.id);
      if (activeBook?.id === book.id && remaining[0]) {
        setActiveBookId(remaining[0].id);
      }
      setFavoriteBookIds((prev) => {
        const next = prev.filter((id) => id !== book.id);
        void PluginKVStore.set(CORE_PLUGIN_ID, FAVORITE_BOOKS_KV_KEY, next);
        return next;
      });
      await loadPlan();
      void refreshToday();
      hapticSuccess();
    };

    const msg = `确定删除词书《${book.title}》吗？删除后该词书及其单元分组将被移除（已学单词进度会保留）。`;
    parroAlert('删除词书', msg, [
      { text: '取消', style: 'cancel' },
      { text: '删除词书', style: 'destructive', onPress: () => void performDelete() },
    ]);
  };

  const handleImportExcel = async () => {
    if (importingExcel) return;
    setImportingExcel(true);
    try {
      const outcome = await pickAndImportExcelWordBook({
        title: importTitle.trim() || undefined,
        wordsPerList: 30,
      });
      if (outcome.cancelled) return;
      setActiveBookId(outcome.result.book.id);
      setImportTitle('');
      setImportBody('');
      setImportOpen(false);
      setSwitcherOpen(false);
      await loadPlan();
      void refreshToday();
      const fillNote =
        outcome.autoFilledCount > 0
          ? `\n其中 ${outcome.autoFilledCount} 词自动补全了内置词库简易释义`
          : '';
      const missNote =
        outcome.unmatchedCount > 0
          ? `\n另有 ${outcome.unmatchedCount} 词未填写释义且词库暂无匹配`
          : '';
      parroAlert(
        'Excel 导入成功',
        `已创建《${outcome.result.book.title}》，共 ${outcome.result.book.totalWords} 词${fillNote}${missNote}`
      );
    } catch (error: unknown) {
      parroAlert('导入失败', error instanceof Error ? error.message : String(error));
    } finally {
      setImportingExcel(false);
    }
  };

  const handleImportText = async () => {
    if (!importBody.trim()) {
      parroAlert('请输入词表内容', '每行一个单词，例如：abandon v. 放弃（不填释义则自动匹配内置词库）');
      return;
    }
    try {
      const res = await importWordBookFromText(importBody, {
        title: importTitle.trim() || `自定义词书 ${new Date().toLocaleDateString()}`,
        category: 'custom',
        wordsPerList: 30,
      });
      setActiveBookId(res.book.id);
      setImportTitle('');
      setImportBody('');
      setImportOpen(false);
      setSwitcherOpen(false);
      await loadPlan();
      void refreshToday();
      parroAlert('导入成功', `已创建《${res.book.title}》，共 ${res.book.totalWords} 词`);
    } catch (error: unknown) {
      parroAlert('导入失败', error instanceof Error ? error.message : String(error));
    }
  };

  const handleSaveBookLayout = async () => {
    if (!layoutBook || layoutSaving) return;
    const parsed = Number.parseInt(layoutWordsInput.replace(/[^\d]/g, ''), 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 500) {
      showToast('请输入 1 ~ 500 之间的每单元单词数');
      return;
    }
    setLayoutSaving(true);
    try {
      const res = await reorganizeWordBookLists(layoutBook.id, {
        wordsPerList: parsed,
        isShuffle: layoutShuffle,
      });
      hapticSuccess();
      setLayoutBook(null);
      if (settings.activeBookId !== res.book.id) {
        setActiveBookId(res.book.id);
      } else {
        bumpPlanRevision();
      }
      await loadPlan();
      void refreshToday();
      showToast(
        `已重排《${res.book.title}》：${res.book.isShuffle ? '随机序' : '原书序'} · 每单元 ${res.book.wordsPerList} 词（共 ${res.lists.length} 单元）`
      );
    } catch (error: unknown) {
      showToast(`排版保存失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setLayoutSaving(false);
    }
  };

  // 若正在编辑自定义节奏，推算预览实时显示输入框里的新计划（若合法）或当前计划
  const previewOffsets = useMemo(() => {
    if (customEditorOpen && customPlanInput.trim().length > 0) {
      const parsed = parseOffsetsFromInput(customPlanInput);
      if (parsed.length > 0) return parsed;
    }
    return reviewOffsets;
  }, [customEditorOpen, customPlanInput, reviewOffsets]);

  const sheetMetrics = useMemo(() => {
    const effectiveState =
      bookPlanState ?? createEmptyBookPlanState(activeBook?.id ?? 'default');
    const proj = projectFutureDays({
      state: effectiveState,
      lists,
      activeReviewIntervals: previewOffsets,
      dailyNewListQuota: settings.dailyNewListQuota,
      todayKey: todayDateKey(),
    });
    return { peakDailyWords: proj.peakDailyWords, totalDays: proj.totalDays };
  }, [activeBook?.id, bookPlanState, lists, previewOffsets, settings.dailyNewListQuota]);

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.pageFrame}>
        {/* 顶栏 */}
        <View style={styles.header}>
          <Pressable
            style={styles.iconBtn}
            hitSlop={8}
            onPress={() => {
              if (router.canGoBack()) router.back();
              else router.replace('/');
            }}
          >
            <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
          </Pressable>

          <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>词书计划</Text>

          <View style={styles.iconBtn} />
        </View>

        {/* 在学书籍卡片（长按可直接调整每单元词量与原书序/随机序） */}
        <Pressable
          style={styles.bookSection}
          onLongPress={() => {
            if (activeBook) openBookLayoutModal(activeBook);
          }}
          delayLongPress={280}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <Text style={[styles.bookLabel, { color: theme.textTertiary, marginBottom: 0 }]}>
              在学书籍 · {activeBook ? `每单元 ${activeBook.wordsPerList} 词 · ${activeBook.isShuffle ? '随机序' : '原书序'}` : ''}
            </Text>
            {activeBook && (
              <Pressable
                hitSlop={8}
                onPress={() => openBookLayoutModal(activeBook)}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}
              >
                <LineIcon name="sliders" size={12} color={theme.accent} />
                <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>排版</Text>
              </Pressable>
            )}
          </View>
          <View style={styles.bookTitleRow}>
            <Text style={[styles.bookTitle, { color: theme.textPrimary }]} numberOfLines={1}>
              {activeBook?.title ?? '暂无词书'}
            </Text>
            <Pressable
              onPress={() => {
                hapticSelection();
                setSwitcherOpen(true);
              }}
              hitSlop={8}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}
            >
              <Text style={[styles.modifyText, { color: theme.textSecondary }]}>修改</Text>
              <LineIcon name="chevron-right" size={16} color={theme.textSecondary} />
            </Pressable>
          </View>

          <View style={[styles.progressTrack, { backgroundColor: theme.sunken }]}>
            <View
              style={[
                styles.progressFill,
                { backgroundColor: theme.accent, width: `${pct}%` },
              ]}
            />
          </View>

          <View style={styles.progressMetaRow}>
            <Text style={[styles.progressMeta, { color: theme.textSecondary }]}>
              {learnedInBook}/{totalWords} · 最高 {peakDailyWords} 词/日
            </Text>
            <Text style={[styles.progressMeta, { color: theme.textSecondary }]}>
              完成需 {totalDays} 日
            </Text>
          </View>
        </Pressable>

        {/* 计划矩阵表头 */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tableOuterScroll}
        >
          <View style={styles.tableInner}>
            <View
              style={[
                styles.tableHeader,
                {
                  borderTopColor: theme.divider,
                  borderBottomColor: theme.divider,
                  backgroundColor: theme.bg,
                },
              ]}
            >
              <Text style={[styles.colDate, styles.thText, { color: theme.textSecondary }]}>
                日期
              </Text>
              <Text style={[styles.colCell, styles.thText, { color: theme.textSecondary }]}>
                新学
              </Text>
              {reviewOffsets.map((d) => (
                <Text
                  key={d}
                  style={[styles.colCell, styles.thText, { color: theme.textSecondary }]}
                >
                  {d}天后
                </Text>
              ))}
            </View>

            {/* 计划矩阵主体 */}
            <ScrollView contentContainerStyle={styles.tableBody}>
              {matrixRows.map((row) => {
                const currentPlanDay = projectedActiveDay || activePlanDay;
                const isCurrent = row.day === currentPlanDay;
                const completedDateKey = row.completedDate ?? completedDayDates[String(row.day)];
                const dateParts = completedDateKey ? completedDateKey.split('-') : [];
                const completedDateLabel =
                  dateParts.length === 3
                    ? `${Number.parseInt(dateParts[1], 10)}月${Number.parseInt(dateParts[2], 10)}日`
                    : '';
                const newCellText = row.newLabels.join(' + ');
                return (
                  <Pressable
                    key={row.day}
                    style={[
                      styles.tableRow,
                      isCurrent && { backgroundColor: theme.card },
                    ]}
                    onPress={() =>
                      router.replace({
                        pathname: '/',
                        params: { dayOffset: String(row.day - 1) },
                      })
                    }
                  >
                    <View style={styles.colDate}>
                      <Text
                        style={[
                          styles.dayCellText,
                          { color: isCurrent ? theme.accent : theme.textPrimary },
                          isCurrent && {
                            borderBottomWidth: 2,
                            borderBottomColor: theme.accent,
                          },
                        ]}
                      >
                        Day{row.day}
                      </Text>
                      {completedDateLabel ? (
                        <Text
                          style={{
                            fontSize: 10,
                            marginTop: 2,
                            color: isCurrent ? theme.accent : theme.textTertiary,
                            fontWeight: isCurrent ? '700' : '500',
                          }}
                        >
                          {completedDateLabel}
                        </Text>
                      ) : row.isProjected ? (
                        <Text
                          style={{
                            fontSize: 9.5,
                            marginTop: 2,
                            color: theme.textTertiary,
                            fontWeight: '400',
                          }}
                        >
                          预计
                        </Text>
                      ) : null}
                    </View>
                    <Text
                      style={[
                        styles.colCell,
                        styles.cellText,
                        {
                          color: newCellText
                            ? row.appendedNewLabels.length > 0
                              ? theme.accent
                              : theme.textSecondary
                            : 'transparent',
                        },
                      ]}
                      numberOfLines={2}
                    >
                      {newCellText || '-'}
                    </Text>
                    {row.reviewCellsByOffset.map((revList, idx) => {
                      const revText = revList.join('·');
                      return (
                        <Text
                          key={idx}
                          style={[
                            styles.colCell,
                            styles.cellText,
                            { color: revText ? theme.textSecondary : 'transparent' },
                          ]}
                          numberOfLines={2}
                        >
                          {revText || '-'}
                        </Text>
                      );
                    })}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </ScrollView>
      </View>

      {/* 修改/切换在学词书 & 自定义复习节奏弹窗（背景原地渐暗，避免整块黑底从下方上抬） */}
      <Modal
        visible={switcherOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setSwitcherOpen(false)}
      >
        <Pressable style={styles.sheetOverlay} onPress={() => setSwitcherOpen(false)}>
          <Pressable
            style={[
              styles.sheetCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => undefined}
          >
            <View style={styles.sheetHeaderRow}>
              <View style={{ flex: 1, minWidth: 0, marginRight: 10 }}>
                <Text style={[styles.sheetTitle, { color: theme.textPrimary }]} numberOfLines={1}>
                  切换在学词书 ({books.length})
                </Text>
                <Text
                  style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}
                  numberOfLines={2}
                >
                  左滑收藏/删除 · 长按修改每单元词量与排序
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, flexShrink: 0 }}>
                <Pressable
                  onPress={() => {
                    hapticSelection();
                    setImportOpen(true);
                  }}
                >
                  <Text style={{ color: theme.accent, fontWeight: '600', fontSize: 13 }}>
                    + 导入词书
                  </Text>
                </Pressable>
                <Pressable onPress={() => setSwitcherOpen(false)}>
                  <Text style={{ color: theme.textSecondary, fontWeight: '600', fontSize: 13 }}>
                    完成
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* 固定高度词书切换区：严格仅展示 4 本，超出上下滑动，支持左滑收藏/删除、长按改每单元词量与排序 */}
            <View style={styles.bookListViewport}>
              <ScrollView
                style={{ height: BOOK_LIST_FIXED_HEIGHT }}
                contentContainerStyle={styles.bookListContent}
                showsVerticalScrollIndicator
                nestedScrollEnabled
              >
                {orderedBooks.map((book) => (
                  <SwipeableBookRow
                    key={book.id}
                    book={book}
                    selected={book.id === activeBook?.id}
                    favorited={favoriteBookIds.includes(book.id)}
                    theme={theme}
                    onSelect={() => {
                      hapticSelection();
                      setActiveBookId(book.id);
                    }}
                    onLongPress={() => openBookLayoutModal(book)}
                    onToggleFavorite={() => handleToggleFavoriteBook(book.id)}
                    onDelete={() => handleDeleteBook(book)}
                    onSwipeActive={handleBookSwipeActive}
                  />
                ))}
              </ScrollView>
            </View>

            {/* 实时推算卡片：最高单词日 & 完成计划所需天数 */}
            <View
              style={[
                styles.forecastCard,
                {
                  backgroundColor: theme.accentSoft,
                  borderColor: theme.cardBorder,
                },
              ]}
            >
              <View style={styles.forecastCol}>
                <Text style={[styles.forecastLabel, { color: theme.textSecondary }]}>
                  最高单词日
                </Text>
                <Text style={[styles.forecastValue, { color: theme.accent }]}>
                  {sheetMetrics.peakDailyWords}
                  <Text style={styles.forecastUnit}> 个</Text>
                </Text>
              </View>
              <View style={[styles.forecastDivider, { backgroundColor: theme.cardBorder }]} />
              <View style={styles.forecastCol}>
                <Text style={[styles.forecastLabel, { color: theme.textSecondary }]}>
                  完成计划所需
                </Text>
                <Text style={[styles.forecastValue, { color: theme.accent }]}>
                  {sheetMetrics.totalDays}
                  <Text style={styles.forecastUnit}> 日</Text>
                </Text>
              </View>
            </View>

            {/* 每日新学配额（0~3 组，修改后从下一个新计划日生效，不影响今日已锁定必做任务） */}
            <View style={[styles.quotaRow, { marginBottom: 8 }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '600' }}>
                  每日新学组数：
                </Text>
                <Text style={{ color: theme.textTertiary, fontSize: 11 }}>
                  下个新计划日起生效
                </Text>
              </View>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.quotaPillsScroll}
              >
                {[0, 1, 2, 3].map((q) => {
                  const active = settings.dailyNewListQuota === q;
                  return (
                    <Pressable
                      key={q}
                      style={[
                        styles.quotaPill,
                        { backgroundColor: active ? theme.accent : theme.sunken },
                      ]}
                      onPress={() => {
                        hapticSelection();
                        setDailyNewListQuota(q);
                        showToast(
                          q === 0
                            ? '已设为每日 0 组新学（仅复习，可手动追加），下个新计划日生效'
                            : `已设为每日 ${q} 组新学，下个新计划日生效`
                        );
                      }}
                    >
                      <Text
                        style={{
                          color: active ? theme.onAccent : theme.textPrimary,
                          fontWeight: '600',
                          fontSize: 12,
                        }}
                      >
                        {q === 0 ? '仅复习 (0组)' : `${q} 组 / 日`}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>

            {/* 复习节奏行：预设 + 已保存自定义小胶囊（如 1/2/3/4）+ 添加自定义按钮 */}
            <View style={styles.quotaRow}>
              <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '600' }}>
                复习节奏：
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.quotaPillsScroll}
              >
                {(
                  [
                    { key: 'sprint_4', label: '冲刺 (1/2/3/4天)' },
                    { key: 'ebbinghaus_5', label: '艾宾浩斯 (1/2/4/7/15天)' },
                  ] as const
                ).map((item) => {
                  const active = activePlanId === item.key;
                  return (
                    <Pressable
                      key={item.key}
                      style={[
                        styles.quotaPill,
                        { backgroundColor: active ? theme.accent : theme.sunken },
                      ]}
                      onPress={() => handleSelectPlan(item.key)}
                    >
                      <Text
                        style={{
                          color: active ? theme.onAccent : theme.textPrimary,
                          fontWeight: '600',
                          fontSize: 12,
                        }}
                      >
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}

                {/* 自定义保存的小胶囊，直接展示例如 1/2/3/4 */}
                {customPlans.map((plan) => {
                  const active = activePlanId === plan.id;
                  return (
                    <Pressable
                      key={plan.id}
                      style={[
                        styles.quotaPill,
                        styles.customPlanCapsule,
                        { backgroundColor: active ? theme.accent : theme.sunken },
                      ]}
                      onPress={() => handleSelectPlan(plan.id)}
                    >
                      <Text
                        style={{
                          color: active ? theme.onAccent : theme.textPrimary,
                          fontWeight: '700',
                          fontSize: 12,
                        }}
                      >
                        {plan.label}
                      </Text>
                      <Pressable
                        hitSlop={6}
                        onPress={(e) => {
                          e.stopPropagation();
                          handleDeleteCustomPlan(plan.id);
                        }}
                      >
                        <LineIcon
                          name="x"
                          size={11}
                          color={active ? theme.onAccent : theme.textTertiary}
                        />
                      </Pressable>
                    </Pressable>
                  );
                })}

                <Pressable
                  style={[
                    styles.quotaPill,
                    {
                      backgroundColor: customEditorOpen ? theme.mint : theme.sunken,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: theme.cardBorder,
                    },
                  ]}
                  onPress={() => {
                    hapticSelection();
                    setCustomEditorOpen((v) => !v);
                  }}
                >
                  <Text
                    style={{
                      color: customEditorOpen ? theme.onMint : theme.accent,
                      fontWeight: '700',
                      fontSize: 12,
                    }}
                  >
                    + 自定义节奏
                  </Text>
                </Pressable>
              </ScrollView>

              {customEditorOpen && (
                <View style={styles.customScheduleBox}>
                  <View style={styles.customAddRow}>
                    <TextInput
                      value={customPlanInput}
                      onChangeText={setCustomPlanInput}
                      placeholder="输入复习天数，如 1/2/3/4 或 1/3/7/14"
                      placeholderTextColor={theme.textTertiary}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[
                        styles.customDayInput,
                        {
                          backgroundColor: theme.sunken,
                          color: theme.textPrimary,
                          borderColor: theme.cardBorder,
                        },
                      ]}
                    />
                    <Pressable
                      style={[styles.customAddBtn, { backgroundColor: theme.accent }]}
                      onPress={handleSaveCustomPlan}
                    >
                      <Text style={{ color: theme.onAccent, fontSize: 12, fontWeight: '700' }}>
                        添加胶囊
                      </Text>
                    </Pressable>
                  </View>

                  <View style={styles.quickDaysRow}>
                    {QUICK_ADD_DAYS.map((d) => {
                      const currentTokens = parseOffsetsFromInput(customPlanInput);
                      const added = currentTokens.includes(d);
                      return (
                        <Pressable
                          key={d}
                          onPress={() => {
                            hapticSelection();
                            const next = added
                              ? currentTokens.filter((v) => v !== d)
                              : normalizeOffsets([...currentTokens, d]);
                            setCustomPlanInput(formatOffsetsLabel(next));
                          }}
                          style={[
                            styles.quickDayChip,
                            {
                              backgroundColor: added ? theme.accentSoft : theme.sunken,
                              borderColor: added ? theme.accent : 'transparent',
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: added ? theme.accent : theme.textSecondary,
                              fontSize: 11,
                              fontWeight: '600',
                            }}
                          >
                            {added ? `${d}天` : `+${d}天`}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              )}
            </View>

            {/* 熟词定期归位回顾（第 7 / 15 / 30 天自动归位回顾一遍） */}
            <View style={[styles.quotaRow, { marginTop: 10 }]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '600' }}>
                  熟词归位回顾：
                </Text>
                <Text style={{ color: theme.textTertiary, fontSize: 11 }}>
                  {masteredReturnDays.length > 0
                    ? `第 ${masteredReturnDays.join('/')} 天复习自动回归`
                    : '已标熟词永久隐藏'}
                </Text>
              </View>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.quotaPillsScroll}
              >
                <Pressable
                  style={[
                    styles.quotaPill,
                    { backgroundColor: masteredReturnDays.length === 0 ? theme.accent : theme.sunken },
                  ]}
                  onPress={() => void handleClearMasteredReturnDays()}
                >
                  <Text
                    style={{
                      color: masteredReturnDays.length === 0 ? theme.onAccent : theme.textPrimary,
                      fontWeight: '600',
                      fontSize: 12,
                    }}
                  >
                    关闭
                  </Text>
                </Pressable>
                {PRESET_MASTERED_RETURN_DAYS.map((day) => {
                  const active = masteredReturnDays.includes(day);
                  return (
                    <Pressable
                      key={day}
                      style={[
                        styles.quotaPill,
                        { backgroundColor: active ? theme.accent : theme.sunken },
                      ]}
                      onPress={() => void handleToggleMasteredReturnDay(day)}
                    >
                      <Text
                        style={{
                          color: active ? theme.onAccent : theme.textPrimary,
                          fontWeight: '600',
                          fontSize: 12,
                        }}
                      >
                        第 {day} 天
                      </Text>
                    </Pressable>
                  );
                })}
                {(() => {
                  const missing = masteredReturnDays.filter((d) => !reviewOffsets.includes(d));
                  if (missing.length === 0) return null;
                  return (
                    <Pressable
                      style={[
                        styles.quotaPill,
                        {
                          backgroundColor: theme.mint,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: theme.accent,
                        },
                      ]}
                      onPress={() => void handleMergeReturnDaysIntoSchedule(reviewOffsets, missing)}
                    >
                      <Text style={{ color: theme.onMint, fontWeight: '700', fontSize: 12 }}>
                        + 将 {missing.join('/')} 天加入复习节奏
                      </Text>
                    </Pressable>
                  );
                })()}
              </ScrollView>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 导入自定义词书弹窗 */}
      <Modal
        visible={importOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setImportOpen(false)}
      >
        <Pressable style={styles.centerOverlay} onPress={() => setImportOpen(false)}>
          <Pressable
            style={[
              styles.dialog,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => undefined}
          >
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>导入自定义词书</Text>

            <TextInput
              value={importTitle}
              onChangeText={setImportTitle}
              placeholder="词书名称（可选，留空自动使用文件名）"
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.textInput,
                {
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />

            <Pressable
              style={[
                styles.excelImportBtn,
                {
                  backgroundColor: theme.accentSoft,
                  borderColor: theme.cardBorder,
                },
              ]}
              disabled={importingExcel}
              onPress={() => void handleImportExcel()}
            >
              <View style={styles.excelImportHeader}>
                {importingExcel ? (
                  <ActivityIndicator size="small" color={theme.accent} />
                ) : (
                  <LineIcon name="upload" size={16} color={theme.accent} />
                )}
                <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 14 }}>
                  {importingExcel ? '正在解析表格并匹配词库…' : '从 Excel / CSV 文件导入'}
                </Text>
              </View>
              <Text style={{ color: theme.textSecondary, fontSize: 11, lineHeight: 16 }}>
                支持 .xlsx / .csv / .txt · 每行一词，第一列单词，第二列释义（可不填，自动采用内置词库简易释义）
              </Text>
            </Pressable>

            <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 12 }}>
              或直接粘贴文本词表：
            </Text>
            <TextInput
              value={importBody}
              onChangeText={setImportBody}
              multiline
              placeholder={'每行一个词，释义可填可不填：\nabandon v. 放弃\nabstract\nephemeral adj. 短暂的'}
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.textInput,
                {
                  height: 108,
                  marginTop: 6,
                  textAlignVertical: 'top',
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />
            <View style={styles.dialogActions}>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.sunken }]}
                onPress={() => setImportOpen(false)}
              >
                <Text style={{ color: theme.textSecondary }}>取消</Text>
              </Pressable>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.accent }]}
                onPress={() => void handleImportText()}
              >
                <Text style={{ color: theme.onAccent, fontWeight: '600' }}>导入粘贴文本</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 长按词书弹出的「每单元词量 & 排序（原书序 / 随机序）」自定义排版弹窗 */}
      <Modal
        visible={layoutBook !== null}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!layoutSaving) setLayoutBook(null);
        }}
      >
        <Pressable
          style={styles.centerOverlay}
          onPress={() => {
            if (!layoutSaving) setLayoutBook(null);
          }}
        >
          <Pressable
            style={[
              styles.dialog,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => undefined}
          >
            {layoutBook !== null && (() => {
              const parsedCount = Number.parseInt(layoutWordsInput.replace(/[^\d]/g, ''), 10);
              const validCount =
                Number.isFinite(parsedCount) && parsedCount >= 1 && parsedCount <= 500
                  ? parsedCount
                  : null;
              const estLists =
                validCount !== null
                  ? Math.max(1, Math.ceil(layoutBook.totalWords / validCount))
                  : null;

              return (
                <>
                  <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
                    词书排版设置
                  </Text>
                  <Text style={{ color: theme.textSecondary, fontSize: 13, marginTop: 2, marginBottom: 14 }}>
                    《{layoutBook.title}》 · 共 {layoutBook.totalWords} 词
                  </Text>

                  {/* 1. 每单元单词量（支持直接数字输入 + 快捷胶囊） */}
                  <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '700', marginBottom: 6 }}>
                    每单元单词量（1 ~ 500）
                  </Text>
                  <TextInput
                    value={layoutWordsInput}
                    onChangeText={(txt) => setLayoutWordsInput(txt.replace(/[^\d]/g, '').slice(0, 3))}
                    keyboardType="number-pad"
                    placeholder="例如 30、50、80"
                    placeholderTextColor={theme.textTertiary}
                    style={[
                      styles.textInput,
                      {
                        backgroundColor: theme.sunken,
                        color: theme.textPrimary,
                        borderColor: theme.cardBorder,
                        fontSize: 16,
                        fontWeight: '700',
                      },
                    ]}
                  />

                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                    {[20, 30, 50, 80, 100].map((num) => {
                      const active = validCount === num;
                      return (
                        <Pressable
                          key={num}
                          onPress={() => {
                            hapticSelection();
                            setLayoutWordsInput(String(num));
                          }}
                          style={{
                            paddingHorizontal: 11,
                            paddingVertical: 5,
                            borderRadius: 999,
                            backgroundColor: active ? theme.mint : theme.sunken,
                            borderWidth: 1,
                            borderColor: active ? theme.accent : 'transparent',
                          }}
                        >
                          <Text
                            style={{
                              color: active ? theme.onMint : theme.textSecondary,
                              fontSize: 12,
                              fontWeight: '700',
                            }}
                          >
                            {num} 词
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 6 }}>
                    {estLists !== null
                      ? `预计切分为 ${estLists} 个单元（List 01 ~ List ${String(estLists).padStart(2, '0')}）`
                      : '请输入 1 ~ 500 之间的整数'}
                  </Text>

                  {/* 2. 词书排序：原书序 / 随机序 */}
                  <Text
                    style={{
                      color: theme.textPrimary,
                      fontSize: 13,
                      fontWeight: '700',
                      marginTop: 16,
                      marginBottom: 8,
                    }}
                  >
                    词书顺序
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 10 }}>
                    <Pressable
                      onPress={() => {
                        hapticSelection();
                        setLayoutShuffle(false);
                      }}
                      style={{
                        flex: 1,
                        paddingVertical: 10,
                        paddingHorizontal: 10,
                        borderRadius: radius.md,
                        backgroundColor: !layoutShuffle ? theme.accentSoft : theme.sunken,
                        borderWidth: 1,
                        borderColor: !layoutShuffle ? theme.accent : 'transparent',
                      }}
                    >
                      <Text
                        style={{
                          color: !layoutShuffle ? theme.accent : theme.textPrimary,
                          fontSize: 14,
                          fontWeight: '700',
                        }}
                      >
                        原书序
                      </Text>
                      <Text style={{ color: theme.textSecondary, fontSize: 11, marginTop: 3, lineHeight: 15 }}>
                        保持原书原始顺序，再按每单元词量切分
                      </Text>
                    </Pressable>

                    <Pressable
                      onPress={() => {
                        hapticSelection();
                        setLayoutShuffle(true);
                      }}
                      style={{
                        flex: 1,
                        paddingVertical: 10,
                        paddingHorizontal: 10,
                        borderRadius: radius.md,
                        backgroundColor: layoutShuffle ? theme.accentSoft : theme.sunken,
                        borderWidth: 1,
                        borderColor: layoutShuffle ? theme.accent : 'transparent',
                      }}
                    >
                      <Text
                        style={{
                          color: layoutShuffle ? theme.accent : theme.textPrimary,
                          fontSize: 14,
                          fontWeight: '700',
                        }}
                      >
                        随机序
                      </Text>
                      <Text style={{ color: theme.textSecondary, fontSize: 11, marginTop: 3, lineHeight: 15 }}>
                        先随机打乱整本原书顺序，再按每单元词量切分
                      </Text>
                    </Pressable>
                  </View>

                  {/* 3. 熟词定期归位回顾（与复习计划页共用同一配置） */}
                  <Text
                    style={{
                      color: theme.textPrimary,
                      fontSize: 13,
                      fontWeight: '700',
                      marginTop: 16,
                      marginBottom: 6,
                    }}
                  >
                    熟词归位回顾（复习对应天数时自动回来回顾）
                  </Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    <Pressable
                      onPress={() => void handleClearMasteredReturnDays()}
                      style={{
                        paddingHorizontal: 11,
                        paddingVertical: 5,
                        borderRadius: 999,
                        backgroundColor: masteredReturnDays.length === 0 ? theme.mint : theme.sunken,
                        borderWidth: 1,
                        borderColor: masteredReturnDays.length === 0 ? theme.accent : 'transparent',
                      }}
                    >
                      <Text
                        style={{
                          color: masteredReturnDays.length === 0 ? theme.onMint : theme.textSecondary,
                          fontSize: 12,
                          fontWeight: '700',
                        }}
                      >
                        关闭
                      </Text>
                    </Pressable>
                    {PRESET_MASTERED_RETURN_DAYS.map((day) => {
                      const active = masteredReturnDays.includes(day);
                      return (
                        <Pressable
                          key={day}
                          onPress={() => void handleToggleMasteredReturnDay(day)}
                          style={{
                            paddingHorizontal: 11,
                            paddingVertical: 5,
                            borderRadius: 999,
                            backgroundColor: active ? theme.mint : theme.sunken,
                            borderWidth: 1,
                            borderColor: active ? theme.accent : 'transparent',
                          }}
                        >
                          <Text
                            style={{
                              color: active ? theme.onMint : theme.textSecondary,
                              fontSize: 12,
                              fontWeight: '700',
                            }}
                          >
                            第 {day} 天
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  <View style={styles.dialogActions}>
                    <Pressable
                      disabled={layoutSaving}
                      style={[styles.dialogBtn, { backgroundColor: theme.sunken }]}
                      onPress={() => setLayoutBook(null)}
                    >
                      <Text style={{ color: theme.textSecondary }}>取消</Text>
                    </Pressable>
                    <Pressable
                      disabled={layoutSaving || validCount === null}
                      style={[
                        styles.dialogBtn,
                        {
                          backgroundColor: theme.accent,
                          opacity: layoutSaving || validCount === null ? 0.5 : 1,
                        },
                      ]}
                      onPress={() => void handleSaveBookLayout()}
                    >
                      {layoutSaving ? (
                        <ActivityIndicator size="small" color={theme.onAccent} />
                      ) : (
                        <Text style={{ color: theme.onAccent, fontWeight: '700' }}>
                          {layoutShuffle ? '打乱并重排' : '确认重排'}
                        </Text>
                      )}
                    </Pressable>
                  </View>
                </>
              );
            })()}
          </Pressable>
        </Pressable>
      </Modal>
      <ToastBanner message={toastText} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  pageFrame: {
    flex: 1,
    width: '100%',
    maxWidth: 560,
    alignSelf: 'center',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
  },
  iconBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: fontSize.title,
    fontWeight: '600',
  },
  bookSection: {
    paddingHorizontal: spacing.lg,
    paddingTop: 10,
    paddingBottom: 18,
  },
  bookLabel: {
    fontSize: 13,
    marginBottom: 8,
  },
  bookTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  bookTitle: {
    fontSize: 19,
    fontWeight: '600',
    flex: 1,
    marginRight: 10,
  },
  modifyText: {
    fontSize: 15,
  },
  progressTrack: {
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  progressMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 10,
  },
  progressMeta: {
    fontSize: 13,
  },
  tableOuterScroll: {
    flexGrow: 1,
  },
  tableInner: {
    flex: 1,
    minWidth: '100%',
  },
  tableHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  thText: {
    fontSize: 14,
    fontWeight: '500',
  },
  tableBody: {
    paddingBottom: 32,
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: 15,
  },
  colDate: {
    width: 68,
    alignItems: 'flex-start',
  },
  colCell: {
    width: 64,
    textAlign: 'center',
  },
  dayCellText: {
    fontSize: 15,
    fontWeight: '600',
    paddingBottom: 2,
  },
  cellText: {
    fontSize: 14,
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
    paddingBottom: 26,
    borderTopWidth: StyleSheet.hairlineWidth,
    maxWidth: 560,
    width: '100%',
    alignSelf: 'center',
  },
  sheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  bookListViewport: {
    height: BOOK_LIST_FIXED_HEIGHT,
    overflow: 'hidden',
  },
  bookListContent: {
    gap: BOOK_OPTION_GAP,
  },
  bookSwipeContainer: {
    height: BOOK_OPTION_HEIGHT,
    borderRadius: radius.md,
    overflow: 'hidden',
    position: 'relative',
  },
  bookSwipeActions: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    width: BOOK_SWIPE_REVEAL_WIDTH,
    flexDirection: 'row',
  },
  bookSwipeActionBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bookOption: {
    height: BOOK_OPTION_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  forecastCard: {
    marginTop: 12,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 10,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
  },
  forecastCol: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
  },
  forecastDivider: {
    width: StyleSheet.hairlineWidth,
    height: 30,
  },
  forecastLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  forecastValue: {
    fontSize: 19,
    fontWeight: '800',
  },
  forecastUnit: {
    fontSize: 12,
    fontWeight: '600',
  },
  quotaRow: {
    marginTop: 12,
    gap: 8,
  },
  quotaPillsScroll: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingRight: 8,
  },
  quotaPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.pill,
  },
  customPlanCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  customScheduleBox: {
    marginTop: 4,
    gap: 8,
  },
  customAddRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  customDayInput: {
    flex: 1,
    height: 36,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 13,
  },
  customAddBtn: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickDaysRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  quickDayChip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  centerOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  dialog: {
    width: '100%',
    maxWidth: 410,
    borderRadius: radius.lg,
    padding: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  excelImportBtn: {
    marginTop: 12,
    borderRadius: radius.md,
    borderWidth: 1,
    padding: 12,
    gap: 6,
  },
  excelImportHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  textInput: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 11,
    fontSize: 14,
    marginTop: 10,
  },
  dialogActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 14,
  },
  dialogBtn: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radius.md,
  },
});
