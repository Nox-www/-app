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
} from '@core/database/repositories';
import { CORE_PLUGIN_ID } from '@core/database/schema';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { hapticSelection, hapticSuccess } from '@core/ui';

type ActivePlanId = 'sprint_4' | 'ebbinghaus_5' | string;

interface SavedCustomPlan {
  id: string;
  label: string;
  offsets: number[];
}

interface StoredScheduleConfig {
  activePlanId: ActivePlanId;
  customPlans: SavedCustomPlan[];
  // 兼容旧版字段
  preset?: 'sprint_4' | 'ebbinghaus_5' | 'custom';
  customOffsets?: number[];
}

const SCHEDULE_KV_KEY = 'study_plan_schedule_v1';
const FAVORITE_BOOKS_KV_KEY = 'favorite_wordbook_ids_v1';

const PRESET_OFFSETS: Record<'sprint_4' | 'ebbinghaus_5', readonly number[]> = {
  sprint_4: [1, 2, 3, 4],
  ebbinghaus_5: [1, 2, 4, 7, 15],
};

const QUICK_ADD_DAYS = [1, 2, 3, 4, 7, 15, 30];

/** 固定显示 4 本词书的高度常量：4 × 62 + 3 × 8 = 272 */
const BOOK_OPTION_HEIGHT = 62;
const BOOK_OPTION_GAP = 8;
const BOOK_LIST_FIXED_HEIGHT = BOOK_OPTION_HEIGHT * 4 + BOOK_OPTION_GAP * 3;
const BOOK_SWIPE_REVEAL_WIDTH = 112;

interface PlanRow {
  day: number;
  newLabel: string;
  reviews: string[];
}

function formatListShortLabel(list: StudyList, idx: number): string {
  const numMatch = list.title.match(/\d+/);
  if (numMatch) {
    return `List${Number.parseInt(numMatch[0], 10)}`;
  }
  return `List${idx + 1}`;
}

function normalizeOffsets(raw: readonly number[]): number[] {
  const uniq = new Set<number>();
  for (const n of raw) {
    if (typeof n === 'number' && Number.isFinite(n)) {
      const v = Math.round(n);
      if (v >= 1 && v <= 180) uniq.add(v);
    }
  }
  return Array.from(uniq).sort((a, b) => a - b);
}

function parseOffsetsFromInput(raw: string): number[] {
  const tokens = raw
    .split(/[^0-9]+/)
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= 180);
  return normalizeOffsets(tokens);
}

function formatOffsetsLabel(offsets: readonly number[]): string {
  return offsets.join('/');
}

/** 根据某词书的各 List 词数与复习间隔，精确推算「最高单词日」与「完成计划所需天数」 */
function computePlanMetrics(
  bookLists: readonly StudyList[],
  offsets: readonly number[]
): { peakDailyWords: number; totalDays: number } {
  const totalLists = bookLists.length;
  if (totalLists === 0) {
    return { peakDailyWords: 0, totalDays: 0 };
  }
  const maxOffset = offsets.length > 0 ? offsets[offsets.length - 1] : 0;
  const totalDays = totalLists + maxOffset;
  let peakDailyWords = 0;

  for (let day = 1; day <= totalDays; day += 1) {
    let wordsToday = 0;
    if (day <= totalLists) {
      wordsToday += bookLists[day - 1].wordIds.length;
    }
    for (const offset of offsets) {
      const srcDay = day - offset;
      if (srcDay >= 1 && srcDay <= totalLists) {
        wordsToday += bookLists[srcDay - 1].wordIds.length;
      }
    }
    if (wordsToday > peakDailyWords) {
      peakDailyWords = wordsToday;
    }
  }

  return { peakDailyWords, totalDays };
}

/** 词书卡片左滑行：左滑露出「收藏图标 + 删除图标（删除位于屏幕最右侧）」 */
function SwipeableBookRow({
  book,
  selected,
  favorited,
  theme,
  onSelect,
  onToggleFavorite,
  onDelete,
  onSwipeActive,
}: {
  book: WordBook;
  selected: boolean;
  favorited: boolean;
  theme: AppTheme;
  onSelect: () => void;
  onToggleFavorite: () => void;
  onDelete: () => void;
  onSwipeActive: (closeSelf: () => void) => void;
}) {
  const translateX = useSharedValue(0);
  const offsetRef = useRef(0);
  const startRef = useRef(0);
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
          const next = Math.max(-BOOK_SWIPE_REVEAL_WIDTH - 16, Math.min(0, startRef.current + gs.dx));
          offsetRef.current = next;
          translateX.value = next;
          setSwiping(next < -2);
        },
        onPanResponderRelease: () => {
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
        onPanResponderTerminate: () => closeSelf(),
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
            if (swiping) {
              closeSelf();
              return;
            }
            onSelect();
          }}
        >
          <View style={{ flex: 1, marginRight: 8 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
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
            </View>
            <Text
              style={{ color: theme.textSecondary, fontSize: 12, marginTop: 2 }}
              numberOfLines={1}
            >
              共 {book.totalWords} 词 · 每单元 {book.wordsPerList} 词
            </Text>
          </View>
          {selected && (
            <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 12 }}>当前</Text>
          )}
        </Pressable>
      </Animated.View>
    </View>
  );
}

export default function StudyPlanScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const settings = useAppStore((s) => s.settings);
  const setActiveBookId = useAppStore((s) => s.setActiveBookId);
  const refreshToday = useAppStore((s) => s.refreshToday);

  const [books, setBooks] = useState<WordBook[]>([]);
  const [favoriteBookIds, setFavoriteBookIds] = useState<string[]>([]);
  const [lists, setLists] = useState<StudyList[]>([]);
  const [learnedInBook, setLearnedInBook] = useState(0);

  const [activePlanId, setActivePlanId] = useState<ActivePlanId>('sprint_4');
  const [customPlans, setCustomPlans] = useState<SavedCustomPlan[]>([]);
  const [customEditorOpen, setCustomEditorOpen] = useState(false);
  const [customPlanInput, setCustomPlanInput] = useState('');

  const [switcherOpen, setSwitcherOpen] = useState(false);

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
      PluginKVStore.get<StoredScheduleConfig>(CORE_PLUGIN_ID, SCHEDULE_KV_KEY),
      PluginKVStore.get<string[]>(CORE_PLUGIN_ID, FAVORITE_BOOKS_KV_KEY),
    ]).then(([saved, favIds]) => {
      if (Array.isArray(favIds)) {
        setFavoriteBookIds(favIds.filter((id): id is string => typeof id === 'string'));
      }
      if (!saved || typeof saved !== 'object') return;
      let loadedPlans: SavedCustomPlan[] = Array.isArray(saved.customPlans)
        ? saved.customPlans.filter(
            (p): p is SavedCustomPlan =>
              Boolean(p) && typeof p.id === 'string' && Array.isArray(p.offsets) && p.offsets.length > 0
          )
        : [];
      // 兼容旧版 customOffsets -> 自动转成一个胶囊
      if (loadedPlans.length === 0 && Array.isArray(saved.customOffsets) && saved.customOffsets.length > 0) {
        const cleaned = normalizeOffsets(saved.customOffsets);
        if (cleaned.length > 0) {
          loadedPlans = [
            { id: 'custom_legacy', label: formatOffsetsLabel(cleaned), offsets: cleaned },
          ];
        }
      }
      setCustomPlans(loadedPlans);
      if (typeof saved.activePlanId === 'string' && saved.activePlanId.length > 0) {
        setActivePlanId(saved.activePlanId);
      } else if (saved.preset === 'ebbinghaus_5') {
        setActivePlanId('ebbinghaus_5');
      } else if (saved.preset === 'custom' && loadedPlans[0]) {
        setActivePlanId(loadedPlans[0].id);
      }
    });
  }, []);

  const persistSchedule = useCallback((nextActiveId: ActivePlanId, nextPlans: SavedCustomPlan[]) => {
    void PluginKVStore.set<StoredScheduleConfig>(CORE_PLUGIN_ID, SCHEDULE_KV_KEY, {
      activePlanId: nextActiveId,
      customPlans: nextPlans,
    }).catch((err: unknown) => {
      console.warn('[books] 保存复习节奏失败：', err);
    });
  }, []);

  const loadPlan = useCallback(async () => {
    const [allBooks, allProg] = await Promise.all([
      listWordBooks(),
      listAllWordProgress(),
    ]);
    setBooks(allBooks);
    const active =
      allBooks.find((b) => b.id === settings.activeBookId) ?? allBooks[0] ?? null;
    if (!active) {
      setLists([]);
      setLearnedInBook(0);
      return;
    }
    const bookLists = await listStudyListsByBook(active.id);
    setLists(bookLists);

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
  }, [settings.activeBookId]);

  useFocusEffect(
    useCallback(() => {
      void loadPlan();
    }, [loadPlan])
  );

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

  const { matrixRows, totalDays, peakDailyWords } = useMemo(() => {
    const totalLists = lists.length;
    if (totalLists === 0) {
      return { matrixRows: [] as PlanRow[], totalDays: 0, peakDailyWords: 0 };
    }
    const metrics = computePlanMetrics(lists, reviewOffsets);
    const renderDays = Math.min(metrics.totalDays, 60);

    const labelForNewDay = (d: number): string => {
      if (d < 1 || d > totalLists) return '';
      return formatListShortLabel(lists[d - 1], d - 1);
    };

    const rows: PlanRow[] = [];
    for (let day = 1; day <= renderDays; day += 1) {
      rows.push({
        day,
        newLabel: labelForNewDay(day),
        reviews: reviewOffsets.map((offset) => labelForNewDay(day - offset)),
      });
    }
    return {
      matrixRows: rows,
      totalDays: metrics.totalDays,
      peakDailyWords: metrics.peakDailyWords,
    };
  }, [lists, reviewOffsets]);

  const handleSelectPlan = (planId: ActivePlanId) => {
    hapticSelection();
    setActivePlanId(planId);
    persistSchedule(planId, customPlans);
  };

  /** 解析输入的「1/2/3/4」并直接在同一行新增小胶囊 */
  const handleSaveCustomPlan = () => {
    const offsets = parseOffsetsFromInput(customPlanInput);
    if (offsets.length === 0) {
      Alert.alert('格式提示', '请输入 1~180 的间隔天数，例如：1/2/3/4 或 1/3/7/14');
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
    persistSchedule(newPlan.id, nextPlans);
  };

  const handleDeleteCustomPlan = (planId: string) => {
    hapticSelection();
    const nextPlans = customPlans.filter((p) => p.id !== planId);
    const nextActive = activePlanId === planId ? 'sprint_4' : activePlanId;
    setCustomPlans(nextPlans);
    setActivePlanId(nextActive);
    persistSchedule(nextActive, nextPlans);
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
      Alert.alert('无法删除', '至少需要保留 1 本在学词书。');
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
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      if (window.confirm(msg)) void performDelete();
      return;
    }
    Alert.alert('删除词书', msg, [
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive', onPress: () => void performDelete() },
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
      Alert.alert(
        'Excel 导入成功',
        `已创建《${outcome.result.book.title}》，共 ${outcome.result.book.totalWords} 词${fillNote}${missNote}`
      );
    } catch (error: unknown) {
      Alert.alert('导入失败', error instanceof Error ? error.message : String(error));
    } finally {
      setImportingExcel(false);
    }
  };

  const handleImportText = async () => {
    if (!importBody.trim()) {
      Alert.alert('请输入词表内容', '每行一个单词，例如：abandon v. 放弃（不填释义则自动匹配内置词库）');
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
      Alert.alert('导入成功', `已创建《${res.book.title}》，共 ${res.book.totalWords} 词`);
    } catch (error: unknown) {
      Alert.alert('导入失败', error instanceof Error ? error.message : String(error));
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

  const sheetMetrics = useMemo(
    () => computePlanMetrics(lists, previewOffsets),
    [lists, previewOffsets]
  );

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

        {/* 在学书籍卡片 */}
        <View style={styles.bookSection}>
          <Text style={[styles.bookLabel, { color: theme.textTertiary }]}>在学书籍</Text>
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
        </View>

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
                const isCurrent = row.day === 1;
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
                    </View>
                    <Text
                      style={[
                        styles.colCell,
                        styles.cellText,
                        { color: row.newLabel ? theme.textSecondary : 'transparent' },
                      ]}
                      numberOfLines={1}
                    >
                      {row.newLabel || '-'}
                    </Text>
                    {row.reviews.map((rev, idx) => (
                      <Text
                        key={idx}
                        style={[
                          styles.colCell,
                          styles.cellText,
                          { color: rev ? theme.textSecondary : 'transparent' },
                        ]}
                        numberOfLines={1}
                      >
                        {rev || '-'}
                      </Text>
                    ))}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </ScrollView>
      </View>

      {/* 修改/切换在学词书 & 自定义复习节奏弹窗 */}
      <Modal
        visible={switcherOpen}
        transparent
        animationType="slide"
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
              <View>
                <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
                  切换在学词书 ({books.length})
                </Text>
                <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                  左滑任意词书可收藏或删除
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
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

            {/* 固定高度词书切换区：严格仅展示 4 本，超出上下滑动，支持左滑收藏/删除 */}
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
    width: 62,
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
