/**
 * app/(tabs)/index.tsx
 * --------------------------------------------------------
 * 图1 + 图2 + 图9 + 图10 首界面（启动直达列表背词主屏）：
 *   - 顶栏：☰ (图3) | < (上一天) | Day X ▼ (图2半屏面板) | > (下一天) | 🔍 (图8查词)
 *   - 列表：20+级跨词书红色不熟悉度竖条 + 3秒/+3会话冷却 + 左右滑操作 + 底部 [List 打卡]
 *   - 底部悬浮栏：左下 [List1] 单元切换 | 右下三圆钮（汉→英闪卡 / Miraa / 学习计划）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import Animated, {
  FadeIn,
  FadeOut,
  LinearTransition,
} from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { StudyList, Word, WordStudyProgress } from '@core/contracts/types';
import {
  adjustWordUnfamiliarCount,
  getOrCreateWordProgress,
  getWordsByIds,
  listAllStudyLists,
  listExtraWordsWithWordByDate,
  listProgressByWordIds,
  listStudyListsByBook,
  listWordBooks,
  markReviewStageCompleted,
  upsertWordProgress,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import {
  addDaysToDateKey,
  todayDateKey,
} from '@core/scheduler/EbbinghausScheduler';

const EBBINGHAUS_INTERVALS_DAYS = [1, 2, 3, 4] as const;

function formatShortListLabel(list: StudyList, idx: number): string {
  const m = list.title.match(/\d+/);
  return m ? `List${Number.parseInt(m[0], 10)}` : `List${idx + 1}`;
}
import { useAppStore, useAppTheme } from '@core/state/appStore';
import {
  resetUnfamiliarSessionCooldowns,
  tryConsumeUnfamiliarIncrement,
  useUserContentStore,
} from '@core/state/userContentStore';
import { fontSize, radius, scaleFont, spacing } from '@core/theme/theme';
import {
  TantanWordRow,
  type RowDisplayMode,
} from '@features/core-study/components/TantanWordRow';

type SortMode = 'original' | 'alpha' | 'random' | 'marked';

interface DayUnit {
  id: string;
  label: string;
  tag: '新学' | '复习' | '加餐';
  list?: StudyList;
  wordIds: string[];
  reviewStageIndex?: number;
}

export default function MainWordListScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const routeParams = useLocalSearchParams<{ dayOffset?: string }>();
  const settings = useAppStore((s) => s.settings);
  const refreshToday = useAppStore((s) => s.refreshToday);
  const customMeanings = useUserContentStore((s) => s.customMeanings);
  const setCustomMeaning = useUserContentStore((s) => s.setCustomMeaning);

  const [dayOffset, setDayOffset] = useState(0);
  const [units, setUnits] = useState<DayUnit[]>([]);
  const [activeUnitId, setActiveUnitId] = useState<string | null>(null);
  const [words, setWords] = useState<Word[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, WordStudyProgress>>({});
  const [loading, setLoading] = useState(true);

  const [displayMode, setDisplayMode] = useState<RowDisplayMode>('mask_zh');
  const [sortMode, setSortMode] = useState<SortMode>('original');
  const [randomSeed, setRandomSeed] = useState(1);
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});

  // 图2 半屏控制面板状态
  const [controlSheetOpen, setControlSheetOpen] = useState(false);
  const [showQuizSubMenu, setShowQuizSubMenu] = useState(false);

  // 左下 [List1] + [»] 双独立胶囊展开状态
  const [unitCapsuleExpanded, setUnitCapsuleExpanded] = useState(false);

  // 单行互斥侧滑控制器：同一时刻全列表最多仅允许一个单词行处于左滑或右滑状态
  const activeSwipeRef = useRef<{ wordId: string; close: () => void } | null>(null);

  const closeActiveSwipe = useCallback(() => {
    if (activeSwipeRef.current) {
      activeSwipeRef.current.close();
      activeSwipeRef.current = null;
    }
  }, []);

  const handleSwipeActive = useCallback((wordId: string, closeSelf: () => void) => {
    if (activeSwipeRef.current && activeSwipeRef.current.wordId !== wordId) {
      activeSwipeRef.current.close();
    }
    activeSwipeRef.current = { wordId, close: closeSelf };
  }, []);

  useEffect(() => {
    if (typeof routeParams.dayOffset === 'string') {
      const parsed = Number.parseInt(routeParams.dayOffset, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        setDayOffset(parsed);
      }
    }
  }, [routeParams.dayOffset]);

  // 图9 [编辑] 自定义释义弹窗
  const [editingWord, setEditingWord] = useState<Word | null>(null);
  const [editDraft, setEditDraft] = useState('');

  // 顶部轻提示（如打卡成功 / 冷却提示）
  const [toastText, setToastText] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastText(msg);
    setTimeout(() => {
      setToastText((curr) => (curr === msg ? null : curr));
    }, 1800);
  }, []);

  const targetDateKey = useMemo(
    () => addDaysToDateKey(todayDateKey(), dayOffset),
    [dayOffset]
  );

  // 计算当前是第几天（Day 1 起）
  const dayNumber = Math.max(1, dayOffset + 1);

  /** 加载当前 Day 对应的单元列表 */
  const loadDayUnits = useCallback(async () => {
    setLoading(true);
    try {
      const books = await listWordBooks();
      const activeBook =
        books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null;

      const allLists = activeBook
        ? await listStudyListsByBook(activeBook.id)
        : await listAllStudyLists();

      const nextUnits: DayUnit[] = [];
      const currentDayIdx = Math.max(0, dayOffset);

      // 1. 与学习计划表完全同步：每天新学 1 个 List（Day1 -> List1, Day2 -> List2...）
      if (currentDayIdx < allLists.length) {
        const list = allLists[currentDayIdx];
        nextUnits.push({
          id: `new_${list.id}`,
          label: formatShortListLabel(list, currentDayIdx),
          tag: '新学',
          list,
          wordIds: list.wordIds,
        });
      }

      // 2. 与学习计划表完全同步：1天后 / 2天后 / 3天后 / 4天后 复习单元
      for (let stage = 0; stage < EBBINGHAUS_INTERVALS_DAYS.length; stage += 1) {
        const offset = EBBINGHAUS_INTERVALS_DAYS[stage];
        const sourceIdx = currentDayIdx - offset;
        if (sourceIdx >= 0 && sourceIdx < allLists.length) {
          const list = allLists[sourceIdx];
          nextUnits.push({
            id: `rev_${list.id}_s${stage}`,
            label: `${formatShortListLabel(list, sourceIdx)}`,
            tag: '复习',
            list,
            wordIds: list.wordIds,
            reviewStageIndex: stage,
          });
        }
      }

      // 3. 额外加餐词
      const extras = await listExtraWordsWithWordByDate(targetDateKey);
      const extraIds = extras
        .map((e) => e.word?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      if (extraIds.length > 0) {
        nextUnits.push({
          id: `extra_${targetDateKey}`,
          label: `加餐 (${extraIds.length})`,
          tag: '加餐',
          wordIds: extraIds,
        });
      }

      // 兜底：若当前 Day 溢出词书范围，展示最后一组 List
      if (nextUnits.length === 0 && allLists.length > 0) {
        const fallback = allLists[allLists.length - 1];
        nextUnits.push({
          id: `fallback_${fallback.id}`,
          label: fallback.title.replace(/\s+/g, ''),
          tag: '新学',
          list: fallback,
          wordIds: fallback.wordIds,
        });
      }

      setUnits(nextUnits);
      setActiveUnitId((prev) =>
        prev && nextUnits.some((u) => u.id === prev)
          ? prev
          : nextUnits[0]?.id ?? null
      );
    } catch (error: unknown) {
      console.warn('[MainWordListScreen] 加载学习单元失败:', error);
    } finally {
      setLoading(false);
    }
  }, [dayOffset, settings.activeBookId, settings.dailyNewListQuota, targetDateKey]);

  const activeUnit = useMemo(
    () => units.find((u) => u.id === activeUnitId) ?? units[0] ?? null,
    [units, activeUnitId]
  );

  /** 加载当前单元的所有单词 + 跨词书全局进度（unfamiliarCount） */
  const loadUnitWords = useCallback(async () => {
    if (!activeUnit || activeUnit.wordIds.length === 0) {
      setWords([]);
      setProgressMap({});
      return;
    }
    const [loadedWords, progMap] = await Promise.all([
      getWordsByIds(activeUnit.wordIds),
      listProgressByWordIds(activeUnit.wordIds),
    ]);
    // 按 wordIds 原始顺序排列
    const byId = new Map(loadedWords.map((w) => [w.id, w]));
    const ordered: Word[] = [];
    for (const id of activeUnit.wordIds) {
      const w = byId.get(id);
      if (w) ordered.push(w);
    }
    setWords(ordered);
    setProgressMap(progMap);
    setRevealedIds({});
  }, [activeUnit]);

  useFocusEffect(
    useCallback(() => {
      resetUnfamiliarSessionCooldowns();
      void loadDayUnits();
    }, [loadDayUnits])
  );

  useEffect(() => {
    void loadUnitWords();
  }, [loadUnitWords]);

  /** 按图2排序规则输出展示列表 */
  const sortedWords = useMemo(() => {
    const list = [...words];
    if (sortMode === 'alpha') {
      return list.sort((a, b) => a.spelling.localeCompare(b.spelling));
    }
    if (sortMode === 'marked') {
      return list.sort((a, b) => {
        const ca = progressMap[a.id]?.unfamiliarCount ?? 0;
        const cb = progressMap[b.id]?.unfamiliarCount ?? 0;
        return cb - ca;
      });
    }
    if (sortMode === 'random') {
      // 确定性伪随机洗牌（随点击随机乱序刷新 randomSeed）
      let seed = randomSeed;
      for (let i = list.length - 1; i > 0; i -= 1) {
        seed = (seed * 9301 + 49297) % 233280;
        const j = Math.floor((seed / 233280) * (i + 1));
        const tmp = list[i];
        list[i] = list[j];
        list[j] = tmp;
      }
      return list;
    }
    return list;
  }, [words, sortMode, progressMap, randomSeed]);

  /** 点击右侧「点击显示」遮罩：只揭开释义，不加红 */
  const handleRevealOnly = useCallback((wordId: string) => {
    setRevealedIds((prev) => ({ ...prev, [wordId]: true }));
  }, []);

  /** 点击左侧单词（或揭开后再点整行）：发音 + 受冷却保护的红度+1 */
  const handleWordTap = useCallback(
    (word: Word) => {
      void audioService.speakWord(word.spelling, settings.accent);
      const check = tryConsumeUnfamiliarIncrement(word.id);
      if (!check.allowed) {
        if (check.reason === 'session_cap') {
          showToast('本轮会话该词已达 +3 上限（仍可反复听音）');
        }
        return;
      }
      void adjustWordUnfamiliarCount(word.id, 1).then((updated) => {
        setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      });
    },
    [settings.accent, showToast]
  );

  /** 图9：右滑「标记-1」 */
  const handleDecrementUnfamiliar = useCallback((word: Word) => {
    void adjustWordUnfamiliarCount(word.id, -1).then((updated) => {
      setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
    });
  }, []);

  /** 图9：右滑「编辑」自定义释义 */
  const handleEditMeaning = useCallback(
    (word: Word) => {
      const existing =
        customMeanings[word.id] ??
        word.meanings.map((m) => (m.pos ? `${m.pos}${m.zh}` : m.zh)).join('；');
      setEditingWord(word);
      setEditDraft(existing);
    },
    [customMeanings]
  );

  /** 图9：右滑「生词」 */
  const handleToggleNotebook = useCallback(
    (word: Word) => {
      void getOrCreateWordProgress(word.id).then(async (curr) => {
        const next = await upsertWordProgress({
          ...curr,
          inVocabNotebook: !curr.inVocabNotebook,
        });
        setProgressMap((prev) => ({ ...prev, [word.id]: next }));
        showToast(next.inVocabNotebook ? `已加入生词本：${word.spelling}` : `已移出生词本`);
      });
    },
    [showToast]
  );

  /** 图10：左滑「熟知」 */
  const handleToggleMastered = useCallback(
    (word: Word) => {
      void getOrCreateWordProgress(word.id).then(async (curr) => {
        const becomingMastered = curr.colorTag !== 'mastered_green';
        const next = await upsertWordProgress({
          ...curr,
          colorTag: becomingMastered ? 'mastered_green' : 'known_blue',
          nextReviewDate: becomingMastered ? null : addDaysToDateKey(todayDateKey(), 1),
        });
        setProgressMap((prev) => ({ ...prev, [word.id]: next }));
        showToast(becomingMastered ? `已标为熟知词：${word.spelling}` : `已取消熟知标记`);
      });
    },
    [showToast]
  );

  /** 长按单词行 -> 直达图8查词页 */
  const handleLongPress = useCallback(
    (word: Word) => {
      router.push({
        pathname: '/plugin/[route]',
        params: { route: 'dictionary', word: word.spelling },
      });
    },
    [router]
  );

  /** 图9 列表底部 [List 打卡] */
  const handleCheckInList = useCallback(async () => {
    if (!activeUnit) return;
    try {
      if (activeUnit.list) {
        const stage = activeUnit.reviewStageIndex ?? 0;
        await markReviewStageCompleted(activeUnit.list.id, stage, targetDateKey);
      }
      void audioService.playCorrect();
      void eventBus.emit('session:finished', {
        studiedCount: words.length,
        date: targetDateKey,
      });
      await refreshToday();
      showToast(`${activeUnit.label} 打卡完成，复习计划已更新`);
    } catch (error: unknown) {
      Alert.alert('打卡失败', String(error));
    }
  }, [activeUnit, refreshToday, showToast, targetDateKey, words.length]);

  const openTrainingRoute = useCallback(
    (route: string, extraParams?: Record<string, string>) => {
      setControlSheetOpen(false);
      setShowQuizSubMenu(false);
      router.push({
        pathname: '/plugin/[route]',
        params: {
          route,
          listId: activeUnit?.list?.id ?? '',
          ...extraParams,
        },
      });
    },
    [activeUnit?.list?.id, router]
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* ================= 顶栏（极简线条图标） ================= */}
      <View style={styles.topBar}>
        <Pressable
          style={styles.topIconBtn}
          hitSlop={8}
          onPress={() => {
            closeActiveSwipe();
            router.push('/(tabs)/profile');
          }}
        >
          <LineIcon name="menu" size={21} color={theme.textPrimary} />
        </Pressable>

        <View style={styles.dayNavGroup}>
          <Pressable
            style={styles.dayArrowBtn}
            hitSlop={8}
            onPress={() => {
              closeActiveSwipe();
              setDayOffset((d) => Math.max(0, d - 1));
            }}
          >
            <LineIcon
              name="chevron-left"
              size={20}
              color={dayOffset === 0 ? theme.textTertiary : theme.textPrimary}
            />
          </Pressable>

          <Pressable
            style={styles.dayTitleBtn}
            onPress={() => {
              closeActiveSwipe();
              setShowQuizSubMenu(false);
              setControlSheetOpen(true);
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Text
                style={[
                  styles.dayTitleText,
                  { color: theme.textPrimary, fontSize: scaleFont(17, settings.fontScale) },
                ]}
              >
                Day {dayNumber}
              </Text>
              <LineIcon
                name={controlSheetOpen ? 'chevron-up' : 'chevron-down'}
                size={15}
                color={theme.textSecondary}
              />
            </View>
          </Pressable>

          <Pressable
            style={styles.dayArrowBtn}
            hitSlop={8}
            onPress={() => {
              closeActiveSwipe();
              setDayOffset((d) => d + 1);
            }}
          >
            <LineIcon name="chevron-right" size={20} color={theme.textPrimary} />
          </Pressable>
        </View>

        <Pressable
          style={styles.topIconBtn}
          hitSlop={8}
          onPress={() => {
            closeActiveSwipe();
            router.push({
              pathname: '/plugin/[route]',
              params: { route: 'dictionary' },
            });
          }}
        >
          <LineIcon name="search" size={20} color={theme.textPrimary} />
        </Pressable>
      </View>

      {/* 轻提示条 */}
      {toastText && (
        <View style={[styles.toastBar, { backgroundColor: theme.accentSoft, borderColor: theme.accent }]}>
          <Text style={[styles.toastText, { color: theme.accent }]}>{toastText}</Text>
        </View>
      )}

      {/* ================= 单词主列表（单行互斥侧滑 + 连续无缺口 R 角） ================= */}
      {loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : (
        <FlatList
          data={sortedWords}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          onScrollBeginDrag={closeActiveSwipe}
          renderItem={({ item, index }) => (
            <TantanWordRow
              index={index}
              word={item}
              progress={progressMap[item.id]}
              displayMode={displayMode}
              isRevealed={Boolean(revealedIds[item.id])}
              accent={settings.accent}
              customMeaning={customMeanings[item.id]}
              theme={theme}
              fontScale={settings.fontScale}
              onRevealOnly={handleRevealOnly}
              onWordTap={handleWordTap}
              onLongPress={handleLongPress}
              onDecrementUnfamiliar={handleDecrementUnfamiliar}
              onEditMeaning={handleEditMeaning}
              onToggleNotebook={handleToggleNotebook}
              onToggleMastered={handleToggleMastered}
              onSwipeActive={handleSwipeActive}
            />
          )}
          ListEmptyComponent={
            <View style={styles.centerBox}>
              <Text style={{ color: theme.textSecondary, fontSize: fontSize.body }}>
                当前单元暂无单词，点击右下角日历切换词书计划
              </Text>
            </View>
          }
          ListFooterComponent={
            sortedWords.length > 0 ? (
              <Pressable
                style={[styles.checkInBtn, { backgroundColor: theme.accent }]}
                onPress={() => void handleCheckInList()}
              >
                <Text style={[styles.checkInText, { color: theme.onAccent }]}>
                  List 打卡
                </Text>
              </Pressable>
            ) : undefined
          }
        />
      )}

      {/* ================= 底部悬浮栏（图1 · 双独立胶囊 + Liquid Glass 大一圈异材质展开弹窗） ================= */}
      <View style={[styles.bottomBar, { backgroundColor: theme.bg, borderTopColor: theme.divider }]}>
        <View style={styles.unitCapsuleHost}>
          {/* 胶囊 ①：独立的当前 List 胶囊（尺寸恒定 36px 高） */}
          <Pressable
            style={({ pressed }) => [
              styles.standaloneListCapsule,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
            onPress={() => setUnitCapsuleExpanded((v) => !v)}
          >
            <Text style={[styles.unitPillText, { color: theme.textPrimary }]} numberOfLines={1}>
              {activeUnit?.label ?? 'List1'}
            </Text>
          </Pressable>

          {/* 胶囊 ②：独立的展开符号胶囊（本身 36x36 与符号大小始终不变；点击向右展开为大一圈 48px 异材质弹窗托盘） */}
          {!unitCapsuleExpanded ? (
            <Pressable
              accessibilityLabel="展开单元列表"
              style={({ pressed }) => [
                styles.expandSymbolCapsule,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                  transform: [{ scale: pressed ? 0.94 : 1 }],
                },
              ]}
              hitSlop={6}
              onPress={() => setUnitCapsuleExpanded(true)}
            >
              <LineIcon name="chevrons-right" size={16} color={theme.accent} />
            </Pressable>
          ) : (
            <Animated.View
              entering={FadeIn.duration(170)}
              exiting={FadeOut.duration(130)}
              layout={LinearTransition.springify().damping(19).stiffness(220)}
              style={[
                styles.expandedGlassPopup,
                {
                  backgroundColor: theme.glassBg,
                  borderColor: theme.glassBorder,
                },
              ]}
            >
              {/* 展开符号本身及其 36x36 胶囊尺寸保持完全不变 */}
              <Pressable
                accessibilityLabel="收起单元列表"
                style={({ pressed }) => [
                  styles.expandSymbolCapsule,
                  {
                    backgroundColor: theme.glassInnerPill,
                    borderColor: theme.cardBorder,
                    transform: [{ scale: pressed ? 0.94 : 1 }],
                  },
                ]}
                hitSlop={6}
                onPress={() => setUnitCapsuleExpanded(false)}
              >
                <LineIcon name="chevrons-left" size={16} color={theme.accent} />
              </Pressable>

              {/* 内部每一个 List 都独立作为一个完整外壳胶囊 */}
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.unitScrollContent}
              >
                {units.map((u) => {
                  const selected = u.id === activeUnit?.id;
                  return (
                    <Pressable
                      key={u.id}
                      style={({ pressed }) => [
                        styles.innerIndependentListCapsule,
                        {
                          backgroundColor: selected ? theme.accent : theme.glassInnerPill,
                          borderColor: selected ? theme.accent : theme.cardBorder,
                          transform: [{ scale: pressed ? 0.95 : 1 }],
                        },
                      ]}
                      onPress={() => {
                        setActiveUnitId(u.id);
                        setUnitCapsuleExpanded(false);
                      }}
                    >
                      <Text
                        style={[
                          styles.unitChipText,
                          { color: selected ? theme.onAccent : theme.textPrimary },
                        ]}
                        numberOfLines={1}
                      >
                        {u.label}
                      </Text>
                      {u.tag !== '新学' && (
                        <Text
                          style={{
                            fontSize: 10,
                            fontWeight: '700',
                            marginLeft: 4,
                            color: selected ? theme.onAccent : theme.accent,
                            opacity: 0.9,
                          }}
                        >
                          {u.tag}
                        </Text>
                      )}
                    </Pressable>
                  );
                })}
              </ScrollView>
            </Animated.View>
          )}
        </View>

        {/* 右下：3 个线条图标圆形按钮（闪卡 / Miraa / 学习计划） */}
        {!unitCapsuleExpanded && (
          <Animated.View
            entering={FadeIn.duration(150)}
            style={styles.bottomActions}
          >
            <Pressable
              accessibilityLabel="闪卡背词"
              style={({ pressed }) => [
                styles.circleActionBtn,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                  transform: [{ scale: pressed ? 0.93 : 1 }],
                },
              ]}
              onPress={() => {
                closeActiveSwipe();
                router.push({
                  pathname: '/study/session',
                  params: {
                    mode: 'zh_to_en_flashcard',
                    listId: activeUnit?.list?.id ?? '',
                  },
                });
              }}
            >
              <LineIcon name="layers" size={18} color={theme.accent} />
            </Pressable>

            <Pressable
              accessibilityLabel="Miraa 精听"
              style={({ pressed }) => [
                styles.circleActionBtn,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                  transform: [{ scale: pressed ? 0.93 : 1 }],
                },
              ]}
              onPress={() => {
                closeActiveSwipe();
                router.push({
                  pathname: '/plugin/[route]',
                  params: { route: 'miraa' },
                });
              }}
            >
              <LineIcon name="headphones" size={18} color={theme.accent} />
            </Pressable>

            <Pressable
              accessibilityLabel="学习计划"
              style={({ pressed }) => [
                styles.circleActionBtn,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                  transform: [{ scale: pressed ? 0.93 : 1 }],
                },
              ]}
              onPress={() => {
                closeActiveSwipe();
                router.push('/(tabs)/books');
              }}
            >
              <LineIcon name="calendar" size={18} color={theme.textPrimary} />
            </Pressable>
          </Animated.View>
        )}
      </View>

      {/* ================= 图2：点击 Day X ▼ 弹出半屏控制面板 ================= */}
      <Modal
        visible={controlSheetOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setControlSheetOpen(false)}
      >
        <Pressable style={styles.modalOverlay} onPress={() => setControlSheetOpen(false)}>
          <Pressable
            style={[styles.sheetCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
            onPress={() => undefined}
          >
            <Text style={[styles.sheetSectionTitle, { color: theme.textSecondary }]}>单词显示</Text>
            <View style={[styles.segmentRow, { backgroundColor: theme.sunken }]}>
              {(
                [
                  { key: 'show_all', label: '中英显示' },
                  { key: 'mask_zh', label: '遮罩中文' },
                  { key: 'mask_en', label: '遮罩英文' },
                ] as const
              ).map((opt) => {
                const active = displayMode === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    style={[
                      styles.segmentItem,
                      active && { backgroundColor: theme.maskBlock },
                    ]}
                    onPress={() => {
                      setDisplayMode(opt.key);
                      setRevealedIds({});
                    }}
                  >
                    <Text
                      style={[
                        styles.segmentText,
                        { color: active ? theme.textPrimary : theme.textSecondary },
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.sheetSectionTitle, { color: theme.textSecondary, marginTop: 16 }]}>
              单词排序
            </Text>
            <View style={[styles.segmentRow, { backgroundColor: theme.sunken }]}>
              {(
                [
                  { key: 'original', label: '原始排序' },
                  { key: 'alpha', label: '字母正序' },
                  { key: 'random', label: '随机乱序' },
                  { key: 'marked', label: '标记排序' },
                ] as const
              ).map((opt) => {
                const active = sortMode === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    style={[
                      styles.segmentItem,
                      active && { backgroundColor: theme.maskBlock },
                    ]}
                    onPress={() => {
                      setSortMode(opt.key);
                      if (opt.key === 'random') {
                        setRandomSeed((s) => s + 1);
                      }
                    }}
                  >
                    <Text
                      style={[
                        styles.segmentText,
                        { color: active ? theme.textPrimary : theme.textSecondary },
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.trainingHeaderRow}>
              <Text style={[styles.sheetSectionTitle, { color: theme.textSecondary, marginTop: 18 }]}>
                {showQuizSubMenu ? '选择题测试 · 选择模式' : '单词训练'}
              </Text>
              {showQuizSubMenu && (
                <Pressable onPress={() => setShowQuizSubMenu(false)}>
                  <Text style={{ color: theme.accent, fontSize: 13, marginTop: 18 }}>‹ 返回训练</Text>
                </Pressable>
              )}
            </View>

            <View style={[styles.trainingBox, { backgroundColor: theme.sunken }]}>
              {!showQuizSubMenu ? (
                <>
                  <Pressable
                    style={[styles.trainingRow, { borderBottomColor: theme.divider }]}
                    onPress={() => openTrainingRoute('walkman')}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <LineIcon name="headphones" size={17} color={theme.accent} />
                      <Text style={[styles.trainingRowLabel, { color: theme.textPrimary }]}>
                        随身听
                      </Text>
                    </View>
                    <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
                  </Pressable>
                  <Pressable
                    style={[styles.trainingRow, { borderBottomColor: theme.divider }]}
                    onPress={() => openTrainingRoute('spelling-dictation')}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <LineIcon name="edit-2" size={17} color={theme.accent} />
                      <Text style={[styles.trainingRowLabel, { color: theme.textPrimary }]}>
                        单词拼写
                      </Text>
                    </View>
                    <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
                  </Pressable>
                  <Pressable
                    style={[styles.trainingRow, { borderBottomWidth: 0 }]}
                    onPress={() => setShowQuizSubMenu(true)}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <LineIcon name="check-square" size={17} color={theme.accent} />
                      <Text style={[styles.trainingRowLabel, { color: theme.textPrimary }]}>
                        选择题测试
                      </Text>
                    </View>
                    <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
                  </Pressable>
                </>
              ) : (
                <>
                  <Pressable
                    style={[styles.trainingRow, { borderBottomColor: theme.divider }]}
                    onPress={() => openTrainingRoute('choice-quiz', { direction: 'en_to_zh' })}
                  >
                    <Text style={[styles.trainingRowLabel, { color: theme.textPrimary }]}>
                      英选汉（4个选项）
                    </Text>
                    <Text style={{ color: theme.accent, fontWeight: '600' }}>开始</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.trainingRow, { borderBottomWidth: 0 }]}
                    onPress={() => openTrainingRoute('choice-quiz', { direction: 'zh_to_en' })}
                  >
                    <Text style={[styles.trainingRowLabel, { color: theme.textPrimary }]}>
                      汉选英（4个选项）
                    </Text>
                    <Text style={{ color: theme.accent, fontWeight: '600' }}>开始</Text>
                  </Pressable>
                </>
              )}
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* ================= 图9 右滑「编辑」自定义释义弹窗 ================= */}
      <Modal
        visible={editingWord !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setEditingWord(null)}
      >
        <Pressable style={styles.centerOverlay} onPress={() => setEditingWord(null)}>
          <Pressable
            style={[styles.dialogCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
            onPress={() => undefined}
          >
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
              编辑释义 · {editingWord?.spelling}
            </Text>
            <TextInput
              value={editDraft}
              onChangeText={setEditDraft}
              multiline
              placeholder="输入你的专属释义，留空则恢复词书原释义"
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.editInput,
                {
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />
            <View style={styles.dialogActions}>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.sunken }]}
                onPress={() => setEditingWord(null)}
              >
                <Text style={{ color: theme.textSecondary }}>取消</Text>
              </Pressable>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.accent }]}
                onPress={() => {
                  if (editingWord) {
                    void setCustomMeaning(editingWord.id, editDraft);
                  }
                  setEditingWord(null);
                  showToast('自定义释义已保存');
                }}
              >
                <Text style={{ color: theme.onAccent, fontWeight: '600' }}>保存</Text>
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
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: 10,
  },
  topIconBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topIconText: {
    fontSize: 20,
    fontWeight: '500',
  },
  dayNavGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 18,
  },
  dayArrowBtn: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  dayArrowText: {
    fontSize: 24,
    lineHeight: 26,
    fontWeight: '400',
  },
  dayTitleBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  dayTitleText: {
    fontWeight: '600',
  },
  toastBar: {
    marginHorizontal: spacing.md,
    marginBottom: 6,
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  toastText: {
    fontSize: 12,
    fontWeight: '600',
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  listContent: {
    paddingTop: 4,
    paddingBottom: 24,
  },
  checkInBtn: {
    marginHorizontal: spacing.md,
    marginTop: 14,
    marginBottom: 10,
    height: 48,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkInText: {
    fontSize: 16,
    fontWeight: '700',
  },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  unitCapsuleHost: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  standaloneListCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    height: 36,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexShrink: 0,
  },
  expandSymbolCapsule: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  expandedGlassPopup: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    height: 48,
    paddingHorizontal: 6,
    borderRadius: 24,
    borderWidth: 1,
    gap: 6,
  },
  unitScrollContent: {
    alignItems: 'center',
    paddingRight: 4,
    gap: 6,
  },
  innerIndependentListCapsule: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 36,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  unitChipText: {
    fontSize: 13,
    fontWeight: '600',
  },
  unitChevron: {
    fontSize: 15,
    fontWeight: '700',
    includeFontPadding: false,
  },
  unitPillText: {
    fontSize: 14,
    fontWeight: '600',
  },
  bottomActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flexShrink: 0,
  },
  circleActionBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleIcon: {
    fontSize: 17,
    fontWeight: '600',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.48)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 20,
    paddingBottom: 30,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 14,
  },
  sheetSectionTitle: {
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 8,
  },
  segmentRow: {
    flexDirection: 'row',
    borderRadius: radius.md,
    padding: 3,
    gap: 4,
  },
  segmentItem: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentText: {
    fontSize: 13,
    fontWeight: '600',
  },
  trainingHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  trainingBox: {
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  trainingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  trainingRowLabel: {
    fontSize: 15,
    fontWeight: '500',
  },
  unitOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: radius.md,
    borderWidth: 1,
    marginBottom: 8,
  },
  centerOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  dialogCard: {
    width: '100%',
    maxWidth: 400,
    borderRadius: radius.lg,
    padding: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  editInput: {
    minHeight: 88,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 14,
    textAlignVertical: 'top',
  },
  dialogActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 14,
  },
  dialogBtn: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: radius.md,
  },
});
