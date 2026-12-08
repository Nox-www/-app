/**
 * app/(tabs)/index.tsx
 * --------------------------------------------------------
 * Parro V3.2 背词首页（严格遵循 design_system.md §3.2、§4.2、§5.1）：
 *   - 紧凑顶栏（固定高 44px）：左侧轻量进度 `Today · 38/60`，右侧 `[12月9日 ⌄]` 向左浮层弹出近 7 天等高胶囊
 *   - 细进度条（4px）+ peach 连续打卡标记（纯展示）
 *   - 高密度单词列表（60px/行，首屏 8~10 行；单行互斥侧滑：左滑不熟+1 / 右滑掌握；长按开全 App 唯一统一查词卡）
 *   - 底部单元控制栏（严格锁死高 52px，零高度跳动）：
 *       · [List 1] 向右浮层弹出 3 颗独立 36px 胶囊：(闪卡) (测验) (遮单词)
 *       · [»] 向右浮层弹出今日其余单元独立 36px 胶囊：(1天后 L6) (2天后 L5) (加餐)
 *       · 右侧 `完成打卡` 按钮（浮层展开时平滑淡出避让，收起后淡入）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { StudyList, Word, WordStudyProgress } from '@core/contracts/types';
import {
  adjustWordUnfamiliarCount,
  getOrCreateWordProgress,
  getWordsByIds,
  listAllStudyLists,
  listAllWordProgress,
  listExtraWordsWithWordByDate,
  listProgressByWordIds,
  listStudyListsByBook,
  listWordBooks,
  markReviewStageCompleted,
  upsertWordProgress,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import { addDaysToDateKey, todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import {
  resetUnfamiliarSessionCooldowns,
  useUserContentStore,
} from '@core/state/userContentStore';
import { radius, spacing } from '@core/theme/theme';
import {
  CapsuleExpand,
  EmptyState,
  Skeleton,
  ToastBanner,
  hapticSelection,
  hapticSuccess,
  usePortal,
  useWordSheetStore,
  type CapsuleExpandOption,
} from '@core/ui';
import {
  TantanWordRow,
  type RowDisplayMode,
} from '@features/core-study/components/TantanWordRow';

const EBBINGHAUS_INTERVALS_DAYS = [1, 2, 3, 4] as const;

interface DayUnit {
  id: string;
  label: string;
  shortLabel: string;
  tag: '新学' | '复习' | '加餐';
  list?: StudyList;
  wordIds: string[];
  reviewStageIndex?: number;
}

function formatShortListLabel(list: StudyList, idx: number): string {
  const m = list.title.match(/\d+/);
  return m ? `List ${Number.parseInt(m[0], 10)}` : `List ${idx + 1}`;
}

function formatDatePill(dateKey: string): string {
  const parts = dateKey.split('-');
  if (parts.length !== 3) return dateKey;
  return `${Number.parseInt(parts[1], 10)}月${Number.parseInt(parts[2], 10)}日`;
}

function formatDayShort(dateKey: string): string {
  const parts = dateKey.split('-');
  if (parts.length !== 3) return dateKey;
  return `${Number.parseInt(parts[2], 10)}日`;
}

export default function MainWordListScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const portal = usePortal();
  const routeParams = useLocalSearchParams<{ dayOffset?: string }>();
  const settings = useAppStore((s) => s.settings);
  const refreshToday = useAppStore((s) => s.refreshToday);
  const customMeanings = useUserContentStore((s) => s.customMeanings);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const [dayOffset, setDayOffset] = useState(0);
  const [units, setUnits] = useState<DayUnit[]>([]);
  const [activeUnitId, setActiveUnitId] = useState<string | null>(null);
  const [words, setWords] = useState<Word[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, WordStudyProgress>>({});
  const [loading, setLoading] = useState(true);
  const [streakDays, setStreakDays] = useState(1);

  const [displayMode, setDisplayMode] = useState<RowDisplayMode>('mask_zh');
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [checkedUnitIds, setCheckedUnitIds] = useState<Record<string, boolean>>({});
  const [bottomExpandOpen, setBottomExpandOpen] = useState(false);
  const [toastText, setToastText] = useState<string | null>(null);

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

  const showToast = useCallback((msg: string) => {
    setToastText(msg);
    setTimeout(() => {
      setToastText((curr) => (curr === msg ? null : curr));
    }, 1800);
  }, []);

  useEffect(() => {
    if (typeof routeParams.dayOffset === 'string') {
      const parsed = Number.parseInt(routeParams.dayOffset, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        setDayOffset(parsed);
      }
    }
  }, [routeParams.dayOffset]);

  const targetDateKey = useMemo(
    () => addDaysToDateKey(todayDateKey(), dayOffset),
    [dayOffset]
  );

  const loadDayUnits = useCallback(async () => {
    setLoading(true);
    try {
      const [books, allProg] = await Promise.all([listWordBooks(), listAllWordProgress()]);
      const activeBook =
        books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null;

      // 估算连续学习天数（按有打卡/复习记录的日期数）
      const activeDays = new Set<string>();
      for (const p of allProg) {
        if (p.lastStudiedAt > 0) {
          const d = new Date(p.lastStudiedAt);
          activeDays.add(`${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`);
        }
      }
      setStreakDays(Math.max(1, activeDays.size));

      const allLists = activeBook
        ? await listStudyListsByBook(activeBook.id)
        : await listAllStudyLists();

      const nextUnits: DayUnit[] = [];
      const currentDayIdx = Math.max(0, dayOffset);

      if (currentDayIdx < allLists.length) {
        const list = allLists[currentDayIdx];
        const short = formatShortListLabel(list, currentDayIdx);
        nextUnits.push({
          id: `new_${list.id}`,
          label: short,
          shortLabel: short,
          tag: '新学',
          list,
          wordIds: list.wordIds,
        });
      }

      for (let stage = 0; stage < EBBINGHAUS_INTERVALS_DAYS.length; stage += 1) {
        const offset = EBBINGHAUS_INTERVALS_DAYS[stage];
        const sourceIdx = currentDayIdx - offset;
        if (sourceIdx >= 0 && sourceIdx < allLists.length) {
          const list = allLists[sourceIdx];
          const short = formatShortListLabel(list, sourceIdx);
          nextUnits.push({
            id: `rev_${list.id}_s${stage}`,
            label: `${offset}天后 ${short.replace(' ', '')}`,
            shortLabel: short,
            tag: '复习',
            list,
            wordIds: list.wordIds,
            reviewStageIndex: stage,
          });
        }
      }

      const extras = await listExtraWordsWithWordByDate(targetDateKey);
      const extraIds = extras
        .map((e) => e.word?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      if (extraIds.length > 0) {
        nextUnits.push({
          id: `extra_${targetDateKey}`,
          label: `加餐 (${extraIds.length})`,
          shortLabel: '加餐',
          tag: '加餐',
          wordIds: extraIds,
        });
      }

      if (nextUnits.length === 0 && allLists.length > 0) {
        const fallback = allLists[allLists.length - 1];
        const short = formatShortListLabel(fallback, allLists.length - 1);
        nextUnits.push({
          id: `fallback_${fallback.id}`,
          label: short,
          shortLabel: short,
          tag: '新学',
          list: fallback,
          wordIds: fallback.wordIds,
        });
      }

      setUnits(nextUnits);
      setActiveUnitId((prev) =>
        prev && nextUnits.some((u) => u.id === prev) ? prev : nextUnits[0]?.id ?? null
      );
    } catch (error: unknown) {
      console.warn('[ParroHome] 加载单元失败:', error);
    } finally {
      setLoading(false);
    }
  }, [dayOffset, settings.activeBookId, targetDateKey]);

  const activeUnit = useMemo(
    () => units.find((u) => u.id === activeUnitId) ?? units[0] ?? null,
    [units, activeUnitId]
  );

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

  const revealedCount = useMemo(() => {
    let n = 0;
    for (const w of words) {
      if (revealedIds[w.id] || progressMap[w.id]?.colorTag === 'mastered_green') {
        n += 1;
      }
    }
    return n;
  }, [progressMap, revealedIds, words]);

  const totalCount = words.length;
  const remainingCount = Math.max(0, totalCount - revealedCount);
  const progressPct = totalCount > 0 ? Math.min(100, Math.round((revealedCount / totalCount) * 100)) : 0;
  const isCurrentChecked = activeUnit ? Boolean(checkedUnitIds[activeUnit.id]) : false;

  // ---------- 单词行唯一交互（§5.2） ----------

  const handleRevealOnly = useCallback(
    (wordId: string) => {
      closeActiveSwipe();
      setRevealedIds((prev) => ({ ...prev, [wordId]: true }));
      const target = words.find((w) => w.id === wordId);
      if (target) {
        void audioService.speakWord(target.spelling, settings.accent, 1.0);
      }
    },
    [closeActiveSwipe, settings.accent, words]
  );

  const handleWordTap = useCallback(
    (word: Word) => {
      closeActiveSwipe();
      setRevealedIds((prev) => ({ ...prev, [word.id]: true }));
      void audioService.speakWord(word.spelling, settings.accent, 1.0);
    },
    [closeActiveSwipe, settings.accent]
  );

  const handleLongPress = useCallback(
    (word: Word) => {
      closeActiveSwipe();
      hapticSelection();
      openWordSheet({ word: word.spelling, wordObj: word, source: 'manual' });
    },
    [closeActiveSwipe, openWordSheet]
  );

  const handleIncrementUnfamiliar = useCallback(
    async (word: Word) => {
      const updated = await adjustWordUnfamiliarCount(word.id, 1);
      setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      showToast(`${word.spelling} 不熟 +1`);
    },
    [showToast]
  );

  const handleToggleMastered = useCallback(
    async (word: Word) => {
      const curr = await getOrCreateWordProgress(word.id);
      const nextIsMastered = curr.colorTag !== 'mastered_green';
      const updated = await upsertWordProgress({
        ...curr,
        colorTag: nextIsMastered ? 'mastered_green' : 'known_blue',
        nextReviewDate: nextIsMastered ? null : addDaysToDateKey(todayDateKey(), 1),
      });
      setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      if (nextIsMastered) {
        setRevealedIds((prev) => ({ ...prev, [word.id]: true }));
      }
      showToast(nextIsMastered ? `已掌握 ${word.spelling}` : `已恢复 ${word.spelling}`);
    },
    [showToast]
  );

  // ---------- 打卡主按钮（§5.1） ----------

  const handleCheckIn = useCallback(async () => {
    if (!activeUnit) return;
    if (remainingCount > 0 && !isCurrentChecked) {
      // 轻触未揭完提示：快速揭开或告知剩余词数
      showToast(`还有 ${remainingCount} 个词未揭开，点右侧遮罩即可揭开`);
      return;
    }

    hapticSuccess();
    setCheckedUnitIds((prev) => ({ ...prev, [activeUnit.id]: true }));

    if (activeUnit.list && typeof activeUnit.reviewStageIndex === 'number') {
      await markReviewStageCompleted(activeUnit.list.id, activeUnit.reviewStageIndex);
    }

    await eventBus.emit('session:finished', {
      studiedCount: words.length,
      date: todayDateKey(),
    });
    void refreshToday();

    // 自动切入下一个未打卡单元
    const nextUnchecked = units.find(
      (u) => u.id !== activeUnit.id && !checkedUnitIds[u.id]
    );
    if (nextUnchecked) {
      showToast(`${activeUnit.shortLabel} 打卡完成，已切入 ${nextUnchecked.label}`);
      setActiveUnitId(nextUnchecked.id);
    } else {
      showToast(`今日 ${activeUnit.shortLabel} 打卡完成`);
    }
  }, [
    activeUnit,
    checkedUnitIds,
    isCurrentChecked,
    progressMap,
    refreshToday,
    remainingCount,
    showToast,
    units,
    words,
  ]);

  // ---------- 三个等高 CapsuleExpand 选项 ----------

  // 1. 顶栏日期胶囊（向左浮层弹出近 7 天，高 32px）
  const dateOptions = useMemo<CapsuleExpandOption[]>(() => {
    const offsets = [-2, -1, 0, 1, 2, 3, 4];
    return offsets.map((off) => {
      const dk = addDaysToDateKey(todayDateKey(), off);
      return {
        id: `day_${off}`,
        label: off === 0 ? '今天' : formatDayShort(dk),
        active: off === dayOffset,
        dot: off >= 0,
        onPress: () => setDayOffset(Math.max(0, off)),
      };
    });
  }, [dayOffset]);

  // 2. 左下 [List 1] 胶囊（向右浮层弹出 3 颗独立 36px 胶囊：闪卡 / 测验 / 遮单词）
  const listActionOptions = useMemo<CapsuleExpandOption[]>(
    () => [
      {
        id: 'flashcard',
        label: '闪卡',
        icon: 'layers',
        onPress: () =>
          router.push({
            pathname: '/study/session',
            params: {
              mode: 'zh_to_en_flashcard',
              listId: activeUnit?.list?.id ?? '',
            },
          }),
      },
      {
        id: 'quiz',
        label: '测验',
        icon: 'edit-3',
        onPress: () =>
          router.push({
            pathname: '/study/quiz',
            params: {
              listId: activeUnit?.list?.id ?? '',
            },
          }),
      },
      {
        id: 'mask_en',
        label: '遮单词',
        icon: displayMode === 'mask_en' ? 'eye-off' : 'eye',
        active: displayMode === 'mask_en',
        onPress: () => {
          setRevealedIds({});
          setDisplayMode((prev) => (prev === 'mask_en' ? 'mask_zh' : 'mask_en'));
        },
      },
    ],
    [activeUnit?.list?.id, displayMode, router]
  );

  // 3. 左下 [»] 胶囊（向右浮层弹出今日其余单元独立 36px 胶囊）
  const unitSwitchOptions = useMemo<CapsuleExpandOption[]>(() => {
    const others = units.filter((u) => u.id !== activeUnit?.id);
    const listToShow = others.length > 0 ? others : units;
    return listToShow.map((u) => ({
      id: u.id,
      label: u.label,
      active: u.id === activeUnit?.id,
      tone: u.tag === '加餐' ? 'peach' : 'default',
      onPress: () => setActiveUnitId(u.id),
    }));
  }, [activeUnit?.id, units]);

  const checkInReady = remainingCount === 0 && totalCount > 0;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      {/* ================= 紧凑顶栏（锁死高 44px，零高度跳动） ================= */}
      <View style={styles.topBar}>
        <Text style={[styles.progressHeadline, { color: theme.textPrimary }]}>
          {dayOffset === 0 ? 'Today' : `Day ${dayOffset + 1}`} ·{' '}
          <Text style={{ color: theme.accent }}>
            {revealedCount}/{totalCount}
          </Text>
        </Text>

        <CapsuleExpand
          direction="left"
          capsuleHeight={32}
          options={dateOptions}
          renderTrigger={({ open, toggle }) => (
            <Pressable
              hitSlop={4}
              onPress={toggle}
              style={[
                styles.dateTrigger,
                {
                  backgroundColor: open ? theme.mint : theme.sunken,
                  borderColor: open ? theme.accent : 'transparent',
                },
              ]}
            >
              <Text
                style={[
                  styles.dateTriggerText,
                  { color: open ? theme.onMint : theme.textSecondary },
                ]}
              >
                {formatDatePill(targetDateKey)}
              </Text>
              <LineIcon
                name={open ? 'chevron-up' : 'chevron-down'}
                size={14}
                color={open ? theme.onMint : theme.textSecondary}
              />
            </Pressable>
          )}
        />
      </View>

      {/* ================= 4px 细进度条 + peach 连续打卡标记（纯展示） ================= */}
      <View style={styles.metaRow}>
        <View style={[styles.progressTrack, { backgroundColor: theme.sunken }]}>
          <View
            style={[
              styles.progressFill,
              {
                backgroundColor: theme.accent,
                width: `${progressPct}%`,
              },
            ]}
          />
        </View>
        <View
          style={[
            styles.streakBadge,
            {
              backgroundColor: theme.semantic.peach.bg,
              borderColor: theme.semantic.peach.border,
            },
          ]}
        >
          <Text style={[styles.streakText, { color: theme.semantic.peach.fg }]}>
            连续 {streakDays} 天
          </Text>
        </View>
      </View>

      {/* ================= 高密度单词列表（首屏 8~10 行） ================= */}
      {loading ? (
        <View style={styles.skeletonWrap}>
          {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
            <Skeleton key={i} height={60} borderRadius={radius.md} />
          ))}
        </View>
      ) : words.length === 0 ? (
        <View style={styles.emptyWrap}>
          <EmptyState
            icon="book-open"
            title="当前单元暂无待背单词"
            description="可在「我的 → 词书计划」切换词书，或导入自定义词表。"
            actionLabel="查看词书计划"
            onAction={() => router.push('/(tabs)/books')}
          />
        </View>
      ) : (
        <FlatList<Word>
          data={words}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          onScrollBeginDrag={() => {
            closeActiveSwipe();
            portal.closeAllExpands();
          }}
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
              onIncrementUnfamiliar={(w) => void handleIncrementUnfamiliar(w)}
              onToggleMastered={(w) => void handleToggleMastered(w)}
              onSwipeActive={handleSwipeActive}
            />
          )}
        />
      )}

      {/* ================= 底部单元控制栏（严格锁死高 52px，零高度跳动！） ================= */}
      <View style={[styles.unitControlBar, { backgroundColor: theme.bg }]}>
        <View style={styles.leftCapsules}>
          {/* 胶囊 ①：[List 1] -> 向右同轴浮层弹出 (闪卡) (测验) (遮单词) */}
          <CapsuleExpand
            direction="right"
            capsuleHeight={36}
            options={listActionOptions}
            onOpenChange={setBottomExpandOpen}
            renderTrigger={({ open, toggle }) => (
              <Pressable
                hitSlop={4}
                onPress={toggle}
                style={[
                  styles.listPill,
                  {
                    backgroundColor: open ? theme.mint : theme.card,
                    borderColor: open ? theme.accent : theme.cardBorder,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.listPillText,
                    { color: open ? theme.onMint : theme.textPrimary },
                  ]}
                  numberOfLines={1}
                >
                  {activeUnit?.shortLabel ?? 'List 1'}
                </Text>
                {open ? <LineIcon name="x" size={14} color={theme.onMint} /> : null}
              </Pressable>
            )}
          />

          {/* 胶囊 ②：[»] -> 向右同轴浮层弹出今日其余单元 */}
          <CapsuleExpand
            direction="right"
            capsuleHeight={36}
            options={unitSwitchOptions}
            onOpenChange={setBottomExpandOpen}
            renderTrigger={({ open, toggle }) => (
              <Pressable
                hitSlop={4}
                onPress={toggle}
                accessibilityLabel="切换今日学习单元"
                style={[
                  styles.chevronPill,
                  {
                    backgroundColor: open ? theme.mint : theme.card,
                    borderColor: open ? theme.accent : theme.cardBorder,
                  },
                ]}
              >
                <LineIcon
                  name={open ? 'chevrons-left' : 'chevrons-right'}
                  size={16}
                  color={open ? theme.onMint : theme.textSecondary}
                />
              </Pressable>
            )}
          />
        </View>

        {/* 右侧打卡按钮：浮层展开时原地淡出避让（opacity: 0），收起后恢复，栏高 0 变化 */}
        <View
          pointerEvents={bottomExpandOpen ? 'none' : 'auto'}
          style={{ opacity: bottomExpandOpen ? 0 : 1 }}
        >
          <Pressable
            hitSlop={4}
            onPress={() => void handleCheckIn()}
            style={({ pressed }) => [
              styles.checkInBtn,
              {
                backgroundColor: isCurrentChecked
                  ? theme.semantic.mintGreen.bg
                  : checkInReady
                    ? theme.mint
                    : theme.sunken,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
          >
            {isCurrentChecked ? (
              <LineIcon name="check" size={15} color={theme.semantic.mintGreen.fg} />
            ) : null}
            <Text
              style={[
                styles.checkInText,
                {
                  color: isCurrentChecked
                    ? theme.semantic.mintGreen.fg
                    : checkInReady
                      ? theme.onMint
                      : theme.textSecondary,
                },
              ]}
            >
              {isCurrentChecked
                ? '已打卡'
                : checkInReady
                  ? '完成打卡'
                  : `还剩 ${remainingCount} 词`}
            </Text>
          </Pressable>
        </View>
      </View>

      <ToastBanner message={toastText} />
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
    justifyContent: 'space-between',
  },
  progressHeadline: {
    fontSize: 18,
    fontWeight: '800',
    letterSpacing: -0.2,
  },
  dateTrigger: {
    height: 32,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  dateTriggerText: {
    fontSize: 13,
    fontWeight: '600',
  },
  metaRow: {
    paddingHorizontal: 20,
    paddingBottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  progressTrack: {
    flex: 1,
    height: 4,
    borderRadius: 2,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 2,
  },
  streakBadge: {
    height: 22,
    paddingHorizontal: 9,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  streakText: {
    fontSize: 11,
    fontWeight: '700',
  },
  skeletonWrap: {
    flex: 1,
    paddingHorizontal: 20,
    gap: 8,
  },
  emptyWrap: {
    flex: 1,
    padding: 20,
    justifyContent: 'center',
  },
  listContent: {
    paddingTop: 2,
    paddingBottom: 12,
  },
  /** 红线 ①：写死高度 52px，严禁 minHeight 或自适应撑高 */
  unitControlBar: {
    height: 52,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  leftCapsules: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  listPill: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  listPillText: {
    fontSize: 13,
    fontWeight: '700',
  },
  chevronPill: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkInBtn: {
    height: 36,
    paddingHorizontal: 16,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  checkInText: {
    fontSize: 13,
    fontWeight: '700',
  },
});
