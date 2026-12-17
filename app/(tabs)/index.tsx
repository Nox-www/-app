/**
 * app/(tabs)/index.tsx
 * --------------------------------------------------------
 * Parro V3.2 背词首页：
 *   - 右上角日期胶囊 [12月9日 ⌄]：箭头朝下 -> 向下平滑展开可滚动日期选择弹窗
 *   - 左下角 [List 1] + [»]：
 *       · [List 1] 从左向右平滑滑出 (闪卡) (测验) (遮单词)
 *       · [»] 从左向右平滑滑出，仅展示当天的单词列表（今日新学 + 今日待复习 + 今日加餐）
 *   - 单词行左右滑交互：
 *       · 向左滑过 1/3 标「熟」直接滑出列表并重新排列
 *       · 向右轻滑露出原有「标记-1 | 编辑 | 生词」，右滑超过 1/3 自动标「不熟 +1」
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { StudyList, Word, WordStudyProgress } from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  adjustWordUnfamiliarCount,
  getOrCreateWordProgress,
  getWordsByIds,
  listAllStudyLists,
  listExtraWordsWithWordByDate,
  listProgressByWordIds,
  listStudyListsByBook,
  listWordBooks,
  upsertWordProgress,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import {
  HOME_PROGRESS_KEY,
  HOME_PROGRESS_PLUGIN_ID,
  mergeHomeRevealedProgressSnapshot,
  type HomeRevealedProgressSnapshot,
} from '@core/sync/WebDavSyncEngine';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import {
  collectFullDayCheckInDates,
  collectRevealedForUnit,
  computeConsecutiveStreakDays,
  formatDayPillLabel,
  formatMonthDayLabel,
  resolveDateKeyForDayIndex,
} from '@core/scheduler/bookPlanCalendar';
import {
  buildDayPlan,
  projectFutureDays,
  type AppendPreview,
  type BookPlanState,
  type PlanUnit,
} from '@core/scheduler/flexiblePlan';
import {
  appendNextList,
  collectAllBooksDayCheckInDates,
  completeStudyUnit,
  loadOrMigrateBookPlan,
  saveUnitRevealProgress,
  withdrawUnstartedAppend,
} from '@core/scheduler/flexiblePlanRepository';
import { loadActiveReviewOffsets } from '@core/scheduler/reviewScheduleConfig';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import {
  resetUnfamiliarSessionCooldowns,
  tryConsumeUnfamiliarIncrement,
  useUserContentStore,
} from '@core/state/userContentStore';
import { radius } from '@core/theme/theme';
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

type DayUnit = PlanUnit;

/** 跨 Tab 切换与跨设备同步的单元已学进度缓存（由 plugin_kv 持久化并同步，切换遮挡模式永不清零） */
const persistedRevealedByUnitKey: Record<string, Record<string, boolean>> = {};
/** 当前遮挡模式下的临时揭开缓存（与已学进度解耦：切换遮单词/遮中文时清空重遮，打卡后仍可随时反复遮挡复习） */
const persistedUnmaskedByUnitKey: Record<
  string,
  { mode: RowDisplayMode; ids: Record<string, boolean>; overrideActive: boolean }
> = {};
const prefetchedUnitAudioKeys = new Set<string>();
const persistedScrollOffsetByUnitKey: Record<string, number> = {};

export default function MainWordListScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const portal = usePortal();
  const routeParams = useLocalSearchParams<{ dayOffset?: string }>();
  const settings = useAppStore((s) => s.settings);
  const planRevision = useAppStore((s) => s.planRevision);
  const refreshToday = useAppStore((s) => s.refreshToday);
  const customMeanings = useUserContentStore((s) => s.customMeanings);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const [todayKey, setTodayKey] = useState<string>(() => todayDateKey());
  const todayKeyRef = useRef<string>(todayKey);
  todayKeyRef.current = todayKey;
  const [completedDayDates, setCompletedDayDates] = useState<Record<string, string>>({});
  const completedDayDatesByBookIdRef = useRef<Record<string, Record<string, string>>>({});
  const activeBookIdKeyRef = useRef<string>('default');
  const bookListsRef = useRef<StudyList[]>([]);
  const reviewIntervalsRef = useRef<readonly number[]>([]);
  const bookPlanStateRef = useRef<BookPlanState | null>(null);
  const autoAnchoredBookKeyRef = useRef<string>('');
  const manualDaySelectedForTodayRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const appendingRef = useRef(false);
  const checkingInRef = useRef(false);

  const [todayDayIdx, setTodayDayIdx] = useState(0);
  const [dayOffset, setDayOffset] = useState(0);
  const [units, setUnits] = useState<DayUnit[]>([]);
  const [nextAppendCandidate, setNextAppendCandidate] = useState<AppendPreview | null>(null);
  const [activeUnitId, setActiveUnitId] = useState<string | null>(null);
  const [words, setWords] = useState<Word[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, WordStudyProgress>>({});
  const [loading, setLoading] = useState(true);
  const [streakDays, setStreakDays] = useState(0);
  const [totalPlanDays, setTotalPlanDays] = useState(18);
  const prevPlanRevisionRef = useRef(planRevision);

  useEffect(() => {
    if (prevPlanRevisionRef.current !== planRevision) {
      prevPlanRevisionRef.current = planRevision;
      // 词书词量 / 原书序或随机序 / 复习节奏变更时，清理旧揭开快照避免串组
      for (const k of Object.keys(persistedRevealedByUnitKey)) {
        delete persistedRevealedByUnitKey[k];
      }
      for (const k of Object.keys(persistedUnmaskedByUnitKey)) {
        delete persistedUnmaskedByUnitKey[k];
      }
      setRevealedIds({});
      setUnmaskedIds({});
    }
  }, [planRevision]);

  const [displayMode, setDisplayMode] = useState<RowDisplayMode>('mask_zh');
  const displayModeRef = useRef<RowDisplayMode>('mask_zh');
  displayModeRef.current = displayMode;
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [unmaskedIds, setUnmaskedIds] = useState<Record<string, boolean>>({});
  const [checkedUnitIds, setCheckedUnitIds] = useState<Record<string, boolean>>({});
  const checkedUnitIdsRef = useRef<Record<string, boolean>>({});
  const checkedDatesRef = useRef<Record<string, boolean>>({});
  const [unitExpandOpen, setUnitExpandOpen] = useState(false);
  const [toolExpandOpen, setToolExpandOpen] = useState(false);
  const bottomExpandOpen = unitExpandOpen || toolExpandOpen;
  const [toastText, setToastText] = useState<string | null>(null);

  const flatListRef = useRef<FlatList<Word> | null>(null);
  const scrollOffsetRef = useRef(0);
  const unitsSignatureRef = useRef('');
  const loadedUnitKeyRef = useRef('');
  const persistProgressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSwipeRef = useRef<{ wordId: string; close: () => void } | null>(null);

  const focused = useRef(false);
  const persistHomeProgressNow = useCallback(async () => {
    if (persistProgressTimerRef.current !== null) {
      clearTimeout(persistProgressTimerRef.current);
      persistProgressTimerRef.current = null;
    }
    const snapshot = mergeHomeRevealedProgressSnapshot(null, {
      revealedByUnitKey: persistedRevealedByUnitKey,
      checkedUnitIds: checkedUnitIdsRef.current,
      checkedDates: checkedDatesRef.current,
      dayCheckInDatesByBookId: completedDayDatesByBookIdRef.current,
      updatedAt: Date.now(),
    });
    await PluginKVStore.set(HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY, snapshot);
    // 同步持久化当前单元的独立 plan_v2 揭词进度，不受 45 键裁剪限制，跨天结转 0 丢失
    const curUnit = activeUnitRef.current;
    const curRevKey = unitRevealKeyRef.current;
    const curBookId = activeBookIdKeyRef.current;
    if (curUnit && curRevKey && curBookId && curBookId !== 'default' && curUnit.kind !== 'extra') {
      const curRevealed = persistedRevealedByUnitKey[curRevKey];
      if (curRevealed && Object.keys(curRevealed).length > 0) {
        const fact = await saveUnitRevealProgress({
          bookId: curBookId,
          unitId: curUnit.id,
          revealedWordIds: curRevealed,
        });
        if (bookPlanStateRef.current && bookPlanStateRef.current.bookId === curBookId) {
          bookPlanStateRef.current.unitProgress[curUnit.id] = fact;
        }
      }
    }
  }, []);

  const persistHomeProgressSoon = useCallback(
    (flush = false) => {
      if (persistProgressTimerRef.current !== null) {
        clearTimeout(persistProgressTimerRef.current);
      }
      if (flush) {
        void persistHomeProgressNow();
      } else {
        persistProgressTimerRef.current = setTimeout(() => {
          void persistHomeProgressNow();
        }, 180);
      }
    },
    [persistHomeProgressNow]
  );

  useEffect(() => {
    return () => {
      if (persistProgressTimerRef.current !== null) {
        clearTimeout(persistProgressTimerRef.current);
      }
    };
  }, []);

  const hydrateSyncedHomeProgress = useCallback(async (currentUnitRevealKey?: string) => {
    const stored = await PluginKVStore.get<HomeRevealedProgressSnapshot>(
      HOME_PROGRESS_PLUGIN_ID,
      HOME_PROGRESS_KEY
    );
    if (!stored) return;
    const merged = mergeHomeRevealedProgressSnapshot(
      {
        revealedByUnitKey: persistedRevealedByUnitKey,
        checkedUnitIds: checkedUnitIdsRef.current,
        checkedDates: checkedDatesRef.current,
        dayCheckInDatesByBookId: completedDayDatesByBookIdRef.current,
        updatedAt: 0,
      },
      stored
    );
    for (const [k, map] of Object.entries(merged.revealedByUnitKey)) {
      persistedRevealedByUnitKey[k] = {
        ...(persistedRevealedByUnitKey[k] ?? {}),
        ...map,
      };
    }
    checkedUnitIdsRef.current = { ...checkedUnitIdsRef.current, ...merged.checkedUnitIds };
    checkedDatesRef.current = { ...checkedDatesRef.current, ...(merged.checkedDates ?? {}) };
    completedDayDatesByBookIdRef.current = {
      ...completedDayDatesByBookIdRef.current,
      ...(merged.dayCheckInDatesByBookId ?? {}),
    };
    const syncedBookDays = completedDayDatesByBookIdRef.current[activeBookIdKeyRef.current];
    setCompletedDayDates(syncedBookDays ? { ...syncedBookDays } : {});
    setCheckedUnitIds((prev) => {
      const next = { ...prev, ...merged.checkedUnitIds };
      if (Object.keys(next).length === Object.keys(prev).length) {
        let same = true;
        for (const k of Object.keys(next)) {
          if (next[k] !== prev[k]) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return next;
    });
    if (currentUnitRevealKey && unitRevealKeyRef.current === currentUnitRevealKey) {
      const saved = collectRevealedForUnit(
        persistedRevealedByUnitKey,
        currentUnitRevealKey,
        activeUnitRef.current?.id ?? ''
      );
      if (Object.keys(saved).length > 0) {
        persistedRevealedByUnitKey[currentUnitRevealKey] = saved;
        setRevealedIds((prev) => {
          let changed = false;
          for (const k of Object.keys(saved)) {
            if (!prev[k]) {
              changed = true;
              break;
            }
          }
          return changed ? { ...prev, ...saved } : prev;
        });
        const maskEntry = persistedUnmaskedByUnitKey[currentUnitRevealKey];
        // 仅在默认 mask_zh 且未手动开启重遮自测时，将同步拉取到的已学词一并展开
        if (displayModeRef.current === 'mask_zh' && (!maskEntry || !maskEntry.overrideActive)) {
          setUnmaskedIds((prev) => {
            let changed = false;
            for (const k of Object.keys(saved)) {
              if (!prev[k]) {
                changed = true;
                break;
              }
            }
            return changed ? { ...prev, ...saved } : prev;
          });
        }
      }
    }
  }, []);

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

  const checkDateRollover = useCallback(() => {
    const fresh = todayDateKey();
    if (fresh !== todayKeyRef.current) {
      todayKeyRef.current = fresh;
      manualDaySelectedForTodayRef.current = null;
      autoAnchoredBookKeyRef.current = '';
      setTodayKey(fresh);
    }
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') checkDateRollover();
    });
    const timer = setInterval(checkDateRollover, 60_000);
    return () => {
      sub.remove();
      clearInterval(timer);
    };
  }, [checkDateRollover]);

  const prevBookIdRef = useRef<string | undefined>(settings.activeBookId);
  useEffect(() => {
    if (prevBookIdRef.current !== settings.activeBookId) {
      prevBookIdRef.current = settings.activeBookId;
      manualDaySelectedForTodayRef.current = null;
      autoAnchoredBookKeyRef.current = '';
      unitsSignatureRef.current = '';
      setCompletedDayDates({});
    }
  }, [settings.activeBookId]);

  useEffect(() => {
    if (typeof routeParams.dayOffset === 'string') {
      const parsed = Number.parseInt(routeParams.dayOffset, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        manualDaySelectedForTodayRef.current = todayKeyRef.current;
        setDayOffset(parsed);
      }
    }
  }, [routeParams.dayOffset]);

  const targetDateKey = useMemo(
    () => resolveDateKeyForDayIndex(dayOffset, todayDayIdx, completedDayDates, todayKey),
    [completedDayDates, dayOffset, todayDayIdx, todayKey]
  );

  const loadDayUnits = useCallback(async () => {
    const reqSeq = (loadSeqRef.current += 1);
    // Keep the mounted list and its native scroll position during background refresh.
    try {
      const [books, reviewIntervals, storedHome] = await Promise.all([
        listWordBooks(),
        loadActiveReviewOffsets(),
        PluginKVStore.get<HomeRevealedProgressSnapshot>(HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY),
      ]);
      if (reqSeq !== loadSeqRef.current) return;

      const activeBook =
        books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null;

      const allLists = activeBook
        ? await listStudyListsByBook(activeBook.id)
        : await listAllStudyLists();
      if (reqSeq !== loadSeqRef.current) return;

      bookListsRef.current = allLists;
      reviewIntervalsRef.current = reviewIntervals;

      if (storedHome) {
        const merged = mergeHomeRevealedProgressSnapshot(
          {
            revealedByUnitKey: persistedRevealedByUnitKey,
            checkedUnitIds: checkedUnitIdsRef.current,
            checkedDates: checkedDatesRef.current,
            dayCheckInDatesByBookId: completedDayDatesByBookIdRef.current,
            updatedAt: 0,
          },
          storedHome
        );
        for (const [k, map] of Object.entries(merged.revealedByUnitKey)) {
          persistedRevealedByUnitKey[k] = {
            ...(persistedRevealedByUnitKey[k] ?? {}),
            ...map,
          };
        }
        checkedUnitIdsRef.current = { ...checkedUnitIdsRef.current, ...merged.checkedUnitIds };
        checkedDatesRef.current = { ...checkedDatesRef.current, ...(merged.checkedDates ?? {}) };
        completedDayDatesByBookIdRef.current = {
          ...completedDayDatesByBookIdRef.current,
          ...(merged.dayCheckInDatesByBookId ?? {}),
        };
      }

      const bookIdKey = activeBook?.id ?? 'default';
      activeBookIdKeyRef.current = bookIdKey;

      // 通过弹性计划仓库加载（并在首次自动幂等迁移）本词书事实
      const loaded = await loadOrMigrateBookPlan({
        bookId: bookIdKey,
        lists: allLists,
        reviewIntervals,
        dailyNewListQuota: settings.dailyNewListQuota,
        todayKey,
        activateTodayIfNeeded: true,
      });
      if (reqSeq !== loadSeqRef.current) return;

      bookPlanStateRef.current = loaded.state;
      const projection = projectFutureDays({
        state: loaded.state,
        lists: allLists,
        activeReviewIntervals: reviewIntervals,
        dailyNewListQuota: settings.dailyNewListQuota,
        todayKey,
      });

      const computedTotalDays = Math.max(1, projection.totalDays, loaded.activeDay);
      setTotalPlanDays(computedTotalDays);

      const resolvedDayDates = loaded.completedDayDates;
      completedDayDatesByBookIdRef.current = {
        ...completedDayDatesByBookIdRef.current,
        [bookIdKey]: resolvedDayDates,
      };
      setCompletedDayDates(resolvedDayDates);

      const allBooksDayDates = await collectAllBooksDayCheckInDates();
      if (reqSeq !== loadSeqRef.current) return;
      allBooksDayDates[bookIdKey] = { ...(allBooksDayDates[bookIdKey] ?? {}), ...resolvedDayDates };
      completedDayDatesByBookIdRef.current = {
        ...completedDayDatesByBookIdRef.current,
        ...allBooksDayDates,
      };
      const fullDayDates = collectFullDayCheckInDates(allBooksDayDates, todayKey);
      setStreakDays(computeConsecutiveStreakDays(fullDayDates, todayKey));

      // 按弹性计划计算的真实活动 Day 自动落位（跨午夜自动推进，未完成不跳过，尾期空档不伪造打卡）
      const resolvedTodayIdx = Math.max(0, loaded.activeDay - 1);
      setTodayDayIdx(resolvedTodayIdx);

      const completedSig = Object.entries(resolvedDayDates)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([k, v]) => `${k}:${v}`)
        .join(',');
      const anchorIdentity = `${bookIdKey}|${todayKey}|${completedSig}|${loaded.activeDay}`;
      let effectiveDayIdx = Math.min(Math.max(0, dayOffset), computedTotalDays - 1);
      if (
        manualDaySelectedForTodayRef.current !== todayKey &&
        autoAnchoredBookKeyRef.current !== anchorIdentity
      ) {
        autoAnchoredBookKeyRef.current = anchorIdentity;
        effectiveDayIdx = resolvedTodayIdx;
      }
      if (effectiveDayIdx !== dayOffset) {
        setDayOffset(effectiveDayIdx);
      }

      const effectiveTargetDateKey = resolveDateKeyForDayIndex(
        effectiveDayIdx,
        resolvedTodayIdx,
        resolvedDayDates,
        todayKey
      );

      const extras = await listExtraWordsWithWordByDate(effectiveTargetDateKey);
      if (reqSeq !== loadSeqRef.current) return;
      const extraIds = extras
        .map((e) => e.word?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);

      const builtPlan = buildDayPlan({
        state: loaded.state,
        lists: allLists,
        day: effectiveDayIdx + 1,
        activeDay: loaded.activeDay,
        activeReviewIntervals: reviewIntervals,
        dailyNewListQuota: settings.dailyNewListQuota,
        extraWordIds: extraIds,
        extraDateKey: effectiveTargetDateKey,
      });

      // 把弹性计划中已确认完成的单元同步到 checkedUnitIds，保证按钮态与事实 100% 一致
      const syncedCheckedPatch: Record<string, boolean> = {};
      for (const u of builtPlan.units) {
        if (u.completed) syncedCheckedPatch[u.id] = true;
      }
      if (Object.keys(syncedCheckedPatch).length > 0) {
        checkedUnitIdsRef.current = { ...checkedUnitIdsRef.current, ...syncedCheckedPatch };
        setCheckedUnitIds((prev) => ({ ...prev, ...syncedCheckedPatch }));
      }

      setNextAppendCandidate(builtPlan.nextAppendCandidate);

      const nextUnits = builtPlan.units;
      const nextSig =
        `${effectiveTargetDateKey}|${effectiveDayIdx}|${planRevision}|${settings.activeBookId ?? ''}|${settings.dailyNewListQuota}|` +
        nextUnits
          .map((u) => `${u.id}:${u.completed ? '1' : '0'}:${u.canWithdraw ? 'w' : ''}:${u.wordIds.join(',')}`)
          .join('|');

      if (nextSig !== unitsSignatureRef.current) {
        unitsSignatureRef.current = nextSig;
        setUnits(nextUnits);
        setActiveUnitId((prev) =>
          prev && nextUnits.some((u) => u.id === prev) ? prev : nextUnits[0]?.id ?? null
        );
      }
    } catch (error: unknown) {
      console.warn('[ParroHome] 加载单元失败:', error);
    } finally {
      if (reqSeq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [dayOffset, planRevision, settings.activeBookId, settings.dailyNewListQuota, todayKey]);

  const activeUnit = useMemo(
    () => units.find((u) => u.id === activeUnitId) ?? units[0] ?? null,
    [units, activeUnitId]
  );

  const unitRevealKey = activeUnit ? `${targetDateKey}:${activeUnit.id}` : '';
  const activeUnitRef = useRef<DayUnit | null>(null);
  activeUnitRef.current = activeUnit;
  const unitRevealKeyRef = useRef<string>('');
  unitRevealKeyRef.current = unitRevealKey;

  /** 原地刷新当前单元进度与不熟度（不重置 FlatList 滚动位置，也不破坏用户手动随机排序） */
  const refreshCurrentUnitProgressInPlace = useCallback(async () => {
    const unit = activeUnitRef.current;
    const revKey = unitRevealKeyRef.current;
    await hydrateSyncedHomeProgress(revKey);
    if (!unit || unit.wordIds.length === 0) return;
    const [progMap, candidates] = await Promise.all([
      listProgressByWordIds(unit.wordIds), getWordsByIds(unit.wordIds),
    ]);
    if (unitRevealKeyRef.current !== revKey) return;
    setProgressMap(progMap);
    // 仅剔除已在其他端/闪卡/测验中被标「熟」的词，其余词保持原顺序与数组引用
    setWords((prev) => {
      const next = prev.filter(w => progMap[w.id]?.colorTag !== 'mastered_green');
      const retained = new Set(next.map(w => w.id));
      const missing = candidates.filter(w => !retained.has(w.id) && progMap[w.id]?.colorTag !== 'mastered_green');
      return missing.length ? next.concat(missing) : next.length === prev.length ? prev : next;
    });
  }, [hydrateSyncedHomeProgress]);

  const loadUnitWords = useCallback(async () => {
    if (!activeUnit || activeUnit.wordIds.length === 0) {
      loadedUnitKeyRef.current = '';
      setWords([]);
      setProgressMap({});
      setRevealedIds({});
      setUnmaskedIds({});
      return;
    }
    const unitLoadIdentity = `${unitRevealKey}:${planRevision}:${activeUnit.wordIds.join(',')}`;
    const isSameLoadedUnit = loadedUnitKeyRef.current === unitLoadIdentity;

    await hydrateSyncedHomeProgress(unitRevealKey);
    const [loadedWords, progMap] = await Promise.all([
      getWordsByIds(activeUnit.wordIds),
      listProgressByWordIds(activeUnit.wordIds),
    ]);
    if (activeUnitRef.current !== activeUnit || unitRevealKeyRef.current !== unitRevealKey) return;
    const byId = new Map(loadedWords.map((w) => [w.id, w]));
    // 过滤已标记为「熟」的单词，保持待背列表清爽重排
    const ordered: Word[] = [];
    for (const id of activeUnit.wordIds) {
      const w = byId.get(id);
      if (w && progMap[id]?.colorTag !== 'mastered_green') {
        ordered.push(w);
      }
    }

    if (isSameLoadedUnit) {
      // 同单元刷新时原地保留已有排序与滚动位置
      setWords((prev) => {
        const prevMap = new Map(prev.map((w) => [w.id, w]));
        const surviving = prev
          .filter((w) => progMap[w.id]?.colorTag !== 'mastered_green')
          .map((w) => byId.get(w.id) ?? w);
        const existingIds = new Set(surviving.map((w) => w.id));
        const additions = ordered.filter((w) => !existingIds.has(w.id));
        if (additions.length === 0 && surviving.length === prev.length) {
          let allSameRef = true;
          for (let i = 0; i < surviving.length; i += 1) {
            if (surviving[i] !== prevMap.get(surviving[i].id)) {
              allSameRef = false;
              break;
            }
          }
          if (allSameRef) return prev;
        }
        return additions.length > 0 ? surviving.concat(additions) : surviving;
      });
    } else {
      loadedUnitKeyRef.current = unitLoadIdentity;
      setWords(ordered);
      const savedOffset = unitRevealKey ? persistedScrollOffsetByUnitKey[unitRevealKey] ?? 0 : 0;
      scrollOffsetRef.current = savedOffset;
      if (savedOffset > 0) {
        requestAnimationFrame(() => {
          flatListRef.current?.scrollToOffset({ offset: savedOffset, animated: false });
        });
      }
    }

    setProgressMap(progMap);
    // 合并 plan_v2 独立单元进度与历史揭开进度（跨天结转 0 丢失、不受 45 键裁剪影响）
    const legacyRevealed = unitRevealKey
      ? collectRevealedForUnit(persistedRevealedByUnitKey, unitRevealKey, activeUnit.id)
      : {};
    const v2Revealed = bookPlanStateRef.current?.unitProgress[activeUnit.id]?.revealedWordIds ?? {};
    const savedRevealed: Record<string, boolean> = { ...legacyRevealed, ...v2Revealed };
    if (unitRevealKey && Object.keys(savedRevealed).length > 0) {
      persistedRevealedByUnitKey[unitRevealKey] = savedRevealed;
    }
    setRevealedIds({ ...savedRevealed });
    // 恢复当前遮挡模式下的视觉揭开状态：
    // - 若该单元在当前模式下有自测缓存，则恢复其临时揭开进度；
    // - 处于「遮单词」模式且无该模式缓存时，整组重新盖上英文遮罩；
    // - 处于默认「遮中文」模式且未主动重遮时，已学过的词保持展开不重新盖上。
    const savedMask = unitRevealKey ? persistedUnmaskedByUnitKey[unitRevealKey] : undefined;
    if (savedMask && savedMask.overrideActive && savedMask.mode === displayModeRef.current) {
      setUnmaskedIds({ ...savedMask.ids });
    } else if (displayModeRef.current === 'mask_en') {
      setUnmaskedIds({});
    } else {
      setUnmaskedIds(savedRevealed ? { ...savedRevealed } : {});
    }

    // 静默后台预缓存当天当前 List 的有道发音，点击即播、断网可用
    const prefetchKey = `${unitRevealKey}:${planRevision}:${settings.accent}`;
    if (ordered.length > 0 && !prefetchedUnitAudioKeys.has(prefetchKey)) {
      prefetchedUnitAudioKeys.add(prefetchKey);
      void audioService.prefetchWords(
        ordered.map((w) => w.spelling),
        settings.accent
      );
    }
  }, [activeUnit, hydrateSyncedHomeProgress, planRevision, settings.accent, unitRevealKey]);

  // 响应词书排版（词量/随机或原书序）、复习节奏、在学词书或日期变化，立即重装当日单元
  useEffect(() => {
    void loadDayUnits();
  }, [loadDayUnits]);

  // 监听 WebDAV 同步完成或离线包导入：立即刷新首页不熟度、熟词过滤与当日揭开进度
  useEffect(() => {
    return eventBus.on('sync:completed', () => {
      void loadDayUnits().then(() => refreshCurrentUnitProgressInPlace());
    });
  }, [loadDayUnits, refreshCurrentUnitProgressInPlace]);

  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      checkDateRollover();
      resetUnfamiliarSessionCooldowns();
      void loadDayUnits().then(() => refreshCurrentUnitProgressInPlace());
      // 切回背词 Tab 时防御性恢复此前滚动位置，绝不跳回第一个单词
      const targetOffset =
        (unitRevealKeyRef.current
          ? persistedScrollOffsetByUnitKey[unitRevealKeyRef.current]
          : undefined) ?? scrollOffsetRef.current;
      const raf = requestAnimationFrame(() => {
        if (targetOffset > 0) flatListRef.current?.scrollToOffset({ offset: targetOffset, animated: false });
      });
      return () => {
        focused.current = false;
        cancelAnimationFrame(raf);
        if (persistProgressTimerRef.current) persistHomeProgressSoon(true);
      };
    }, [checkDateRollover, loadDayUnits, refreshCurrentUnitProgressInPlace])
  );

  useEffect(() => {
    void loadUnitWords();
  }, [loadUnitWords]);

  const revealedCount = useMemo(() => {
    let n = 0;
    for (const w of words) {
      if (revealedIds[w.id]) n += 1;
    }
    return n;
  }, [revealedIds, words]);

  const totalCount = words.length;
  const remainingCount = Math.max(0, totalCount - revealedCount);
  const progressPct =
    totalCount > 0 ? Math.min(100, Math.round((revealedCount / totalCount) * 100)) : 100;
  const isCurrentChecked = activeUnit ? Boolean(checkedUnitIds[activeUnit.id]) : false;

  // ---------- 单词行交互 ----------

  const markUnmasked = useCallback((wordId: string) => {
    if (!unitRevealKey || unitRevealKeyRef.current !== unitRevealKey) return;
    const existing = persistedUnmaskedByUnitKey[unitRevealKey];
    if (existing && existing.overrideActive && existing.mode === displayModeRef.current) {
      if (!existing.ids[wordId]) {
        persistedUnmaskedByUnitKey[unitRevealKey] = {
          ...existing,
          ids: { ...existing.ids, [wordId]: true },
        };
      }
    } else if (displayModeRef.current === 'mask_en') {
      persistedUnmaskedByUnitKey[unitRevealKey] = {
        mode: 'mask_en',
        ids: { [wordId]: true },
        overrideActive: true,
      };
    }
    setUnmaskedIds((prev) => (prev[wordId] ? prev : { ...prev, [wordId]: true }));
  }, [unitRevealKey]);

  const recordStudied = useCallback((wordId: string) => {
    if (!unitRevealKey || unitRevealKeyRef.current !== unitRevealKey) return;
    const prior = persistedRevealedByUnitKey[unitRevealKey] ?? {};
    if (!prior[wordId]) {
      persistedRevealedByUnitKey[unitRevealKey] = { ...prior, [wordId]: true };
      persistHomeProgressSoon();
    }
    setRevealedIds(prev => prev[wordId] ? prev : { ...prev, [wordId]: true });
    markUnmasked(wordId);
  }, [unitRevealKey, persistHomeProgressSoon, markUnmasked]);

  const handleRevealOnly = useCallback(
    (wordId: string) => {
      closeActiveSwipe();
      recordStudied(wordId);
      const target = words.find((w) => w.id === wordId);
      if (target) {
        void audioService.speakWord(target.spelling, settings.accent, 1.0);
      }
    },
    [closeActiveSwipe, recordStudied, settings.accent, words]
  );

  /** 点击单词本体（或遮挡状态下点非遮罩区）：仅播放发音，不揭开遮罩、不增加不熟悉度 */
  const handlePlayOnly = useCallback(
    (word: Word) => {
      closeActiveSwipe();
      void audioService.speakWord(word.spelling, settings.accent, 1.0);
    },
    [closeActiveSwipe, settings.accent]
  );

  /** 英文与中文同时显现后，点击卡片空白/释义区：播放一遍音频并增加不熟悉度（带防误连点保护） */
  const handleWordTap = useCallback(
    async (word: Word) => {
      closeActiveSwipe();
      void audioService.speakWord(word.spelling, settings.accent, 1.0);
      recordStudied(word.id);
      const gate = tryConsumeUnfamiliarIncrement(word.id);
      if (gate.allowed) {
        hapticSelection();
        const updated = await adjustWordUnfamiliarCount(word.id, 1);
        setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      }
    },
    [closeActiveSwipe, settings.accent, recordStudied]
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
      recordStudied(word.id);
      setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      showToast(`${word.spelling} 不熟 +1`);
    },
    [recordStudied, showToast]
  );

  const handleDecrementUnfamiliar = useCallback(
    async (word: Word) => {
      const updated = await adjustWordUnfamiliarCount(word.id, -1);
      setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      showToast(`${word.spelling} 不熟 -1`);
    },
    [showToast]
  );

  const handleEditMeaning = useCallback(
    (word: Word) => {
      openWordSheet({ word: word.spelling, wordObj: word, source: 'manual' });
    },
    [openWordSheet]
  );

  const handleToggleNotebook = useCallback(
    async (word: Word) => {
      const curr = await getOrCreateWordProgress(word.id);
      const updated = await upsertWordProgress({
        ...curr,
        inVocabNotebook: !curr.inVocabNotebook,
      });
      setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      showToast(updated.inVocabNotebook ? `已加入词本：${word.spelling}` : `已移出词本：${word.spelling}`);
    },
    [showToast]
  );

  /** 向左滑动标「熟」：落库为 mastered_green 并直接从当前列表移出重排 */
  const handleMasterAndDismiss = useCallback(
    async (word: Word) => {
      setWords((prev) => prev.filter((w) => w.id !== word.id));
      const curr = await getOrCreateWordProgress(word.id);
      const updated = await upsertWordProgress({
        ...curr,
        colorTag: 'mastered_green',
        nextReviewDate: null,
      });
      setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      showToast(`已标熟并移出：${word.spelling}`);
    },
    [showToast]
  );

  const handleCheckIn = useCallback(async () => {
    if (!activeUnit || checkingInRef.current) return;
    if (remainingCount > 0 && !isCurrentChecked) {
      showToast(`还有 ${remainingCount} 个词未揭开`);
      return;
    }
    if (dayOffset > todayDayIdx) {
      showToast('未来计划日仅支持预览，不可提前打卡');
      return;
    }

    checkingInRef.current = true;
    try {
      const todayKeyNow = todayDateKey();
      const bookIdKey = activeBookIdKeyRef.current;
      const currentRevealed = unitRevealKeyRef.current
        ? persistedRevealedByUnitKey[unitRevealKeyRef.current] ?? revealedIds
        : revealedIds;

      // 通过与 StudySession 共用的单一事务写入口落盘：计划事实 + study_lists + 打卡 + sync_oplog 原子提交
      const res = await completeStudyUnit({
        bookId: bookIdKey,
        day: dayOffset + 1,
        unit: activeUnit,
        lists: bookListsRef.current,
        reviewIntervals: reviewIntervalsRef.current,
        dailyNewListQuota: settings.dailyNewListQuota,
        todayKey: todayKeyNow,
        source: 'home',
        revealedWordIds: currentRevealed,
        unitRevealSnapshotKey: unitRevealKeyRef.current || undefined,
      });

      hapticSuccess();
      bookPlanStateRef.current = res.state;
      const nextChecked = { ...checkedUnitIdsRef.current, [activeUnit.id]: true };
      checkedUnitIdsRef.current = nextChecked;
      setCheckedUnitIds(nextChecked);

      if (res.dayCheckedInNow) {
        checkedDatesRef.current = { ...checkedDatesRef.current, [todayKeyNow]: true };
      }

      completedDayDatesByBookIdRef.current = {
        ...completedDayDatesByBookIdRef.current,
        [bookIdKey]: res.completedDayDates,
      };
      setCompletedDayDates(res.completedDayDates);

      const allBooksDayDates = await collectAllBooksDayCheckInDates();
      allBooksDayDates[bookIdKey] = {
        ...(allBooksDayDates[bookIdKey] ?? {}),
        ...res.completedDayDates,
      };
      const fullDayDatesNow = collectFullDayCheckInDates(allBooksDayDates, todayKeyNow);
      setStreakDays(computeConsecutiveStreakDays(fullDayDatesNow, todayKeyNow));

      // 事务提交成功后再广播 session:finished、刷新首页与触发同步
      await eventBus.emit('session:finished', {
        studiedCount: words.length,
        date: todayKeyNow,
      });
      await loadDayUnits();
      void refreshToday();

      const nextUnchecked = res.plan.units.find(
        (u) => u.id !== activeUnit.id && !u.completed && !nextChecked[u.id]
      );
      if (nextUnchecked) {
        showToast(`${activeUnit.shortLabel} 打卡完成，切入 ${nextUnchecked.shortLabel}`);
        setActiveUnitId(nextUnchecked.id);
      } else if (res.dayCheckedInNow) {
        showToast(`Day ${dayOffset + 1} 全部必做已打卡完成`);
      } else {
        showToast(`${activeUnit.shortLabel} 已完成`);
      }
    } catch (error: unknown) {
      console.warn('[ParroHome] 打卡落盘失败：', error);
      showToast('保存打卡失败，请重试');
    } finally {
      checkingInRef.current = false;
    }
  }, [
    activeUnit,
    dayOffset,
    isCurrentChecked,
    loadDayUnits,
    refreshToday,
    remainingCount,
    revealedIds,
    settings.dailyNewListQuota,
    showToast,
    todayDayIdx,
    words.length,
  ]);

  const handleAppendNextList = useCallback(async () => {
    if (appendingRef.current) return;
    if (!nextAppendCandidate || !nextAppendCandidate.canAppend || !nextAppendCandidate.candidateList) {
      showToast(nextAppendCandidate?.message ?? '本书新词已学完');
      return;
    }
    appendingRef.current = true;
    try {
      // 先把当前组的进度刷盘，确保切换后原组进度完全保留
      await persistHomeProgressNow();
      const expected = nextAppendCandidate.candidateList;
      const previewMsg = nextAppendCandidate.message;
      const res = await appendNextList({
        bookId: activeBookIdKeyRef.current,
        day: dayOffset + 1,
        expectedListId: expected.id,
        lists: bookListsRef.current,
        reviewIntervals: reviewIntervalsRef.current,
        dailyNewListQuota: settings.dailyNewListQuota,
        todayKey: todayDateKey(),
      });

      bookPlanStateRef.current = res.state;
      setNextAppendCandidate(res.preview);

      if (res.status === 'appended' && res.unitId) {
        hapticSuccess();
        unitsSignatureRef.current = '';
        await loadDayUnits();
        setActiveUnitId(res.unitId);
        void refreshToday();
        showToast(`已${previewMsg}`);
      } else if (res.status === 'already_appended' && res.unitId) {
        unitsSignatureRef.current = '';
        await loadDayUnits();
        setActiveUnitId(res.unitId);
      } else if (res.status === 'stale_candidate') {
        await loadDayUnits();
        showToast(`候选组已更新：${res.preview.message}`);
      } else {
        showToast(res.preview.message || '本书新词已学完');
      }
    } catch (error: unknown) {
      console.warn('[ParroHome] 追加新组失败：', error);
      showToast('追加失败，请重试');
    } finally {
      appendingRef.current = false;
    }
  }, [
    dayOffset,
    loadDayUnits,
    nextAppendCandidate,
    persistHomeProgressNow,
    refreshToday,
    settings.dailyNewListQuota,
    showToast,
  ]);

  const handleWithdrawAppend = useCallback(
    async (unit: DayUnit) => {
      if (!unit.listId || typeof unit.appendOriginDay !== 'number') return;
      try {
        const res = await withdrawUnstartedAppend({
          bookId: activeBookIdKeyRef.current,
          originDay: unit.appendOriginDay,
          listId: unit.listId,
          lists: bookListsRef.current,
          reviewIntervals: reviewIntervalsRef.current,
          dailyNewListQuota: settings.dailyNewListQuota,
          todayKey: todayDateKey(),
        });
        if (!res.withdrawn) {
          showToast(res.reason ?? '该组已有学习进度，无法撤回');
          return;
        }
        hapticSelection();
        bookPlanStateRef.current = res.state;
        unitsSignatureRef.current = '';
        await loadDayUnits();
        const fallback = res.plan.units[0]?.id ?? null;
        setActiveUnitId(fallback);
        void refreshToday();
        showToast(`已撤回未开始的追加：${unit.shortLabel}`);
      } catch (error: unknown) {
        console.warn('[ParroHome] 撤回追加失败：', error);
        showToast('撤回失败，请重试');
      }
    },
    [loadDayUnits, refreshToday, settings.dailyNewListQuota, showToast]
  );

  // ---------- 1. 右上角日历下拉列表（Day X 在前，仅完成全部单元打卡后在 Day X 后显示打卡日期） ----------
  const dateOptions = useMemo<CapsuleExpandOption[]>(() => {
    const items: CapsuleExpandOption[] = [];
    const daysCount = Math.min(365, Math.max(1, totalPlanDays));
    for (let off = 0; off < daysCount; off += 1) {
      const completedDate = completedDayDates[String(off + 1)];
      const isAutoToday = off === todayDayIdx;
      items.push({
        id: `day_${off}`,
        label: `Day ${off + 1}`,
        subLabel: completedDate ? formatMonthDayLabel(completedDate) : undefined,
        active: off === dayOffset,
        dot: isAutoToday,
        onPress: () => {
          manualDaySelectedForTodayRef.current = off === todayDayIdx ? null : todayKeyRef.current;
          setDayOffset(off);
        },
      });
    }
    return items;
  }, [completedDayDates, dayOffset, todayDayIdx, totalPlanDays]);

  const currentDayCompletedDate = completedDayDates[String(dayOffset + 1)];
  const currentDayPillText = formatDayPillLabel(dayOffset + 1, currentDayCompletedDate);

  // ---------- 2. 底部右侧 [»] 弹出功能胶囊：(闪卡) (测验) (三态遮挡循环胶囊) ----------
  // 规则：初始遮中文(mask_zh) 时显示「遮单词」；点1下切为遮单词(mask_en)且显示「全不遮」；
  //       再点切为全不遮(show_all)且显示「遮中文」；再点回到遮中文(mask_zh)！
  const nextMaskLabel =
    displayMode === 'mask_zh' ? '遮单词' : displayMode === 'mask_en' ? '全不遮' : '遮中文';

  const cycleDisplayMode = useCallback(() => {
    const prev = displayModeRef.current;
    const next: RowDisplayMode =
      prev === 'mask_zh' ? 'mask_en' : prev === 'mask_en' ? 'show_all' : 'mask_zh';
    displayModeRef.current = next;
    setDisplayMode(next);
    // 切换至「遮单词」或「遮中文」时，立刻清空当前视觉揭开状态重新盖上遮罩，
    // 保证打卡后或已全揭开单元依然随时可反复遮挡自测，同时 100% 保留已学进度计数（revealedIds）不清零！
    const curKey = unitRevealKeyRef.current;
    if (next === 'mask_en' || next === 'mask_zh') {
      if (curKey) {
        persistedUnmaskedByUnitKey[curKey] = {
          mode: next,
          ids: {},
          overrideActive: true,
        };
      }
      setUnmaskedIds({});
    } else if (curKey) {
      persistedUnmaskedByUnitKey[curKey] = {
        mode: next,
        ids: {},
        overrideActive: false,
      };
    }
  }, []);

  const shuffleHomeWords = useCallback(() => {
    closeActiveSwipe();
    hapticSelection();
    setWords((prev) => {
      if (prev.length <= 1) return prev;
      const copy = prev.slice();
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = copy[i];
        copy[i] = copy[j];
        copy[j] = tmp;
      }
      return copy;
    });
    showToast('已随机打乱当前单词排序');
  }, [closeActiveSwipe, showToast]);

  const toolActionOptions = useMemo<CapsuleExpandOption[]>(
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
              wordIds:
                !activeUnit?.list?.id && activeUnit?.wordIds?.length
                  ? activeUnit.wordIds.join(',')
                  : '',
              unitLabel: activeUnit?.shortLabel ?? 'List 1',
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
              wordIds:
                !activeUnit?.list?.id && activeUnit?.wordIds?.length
                  ? activeUnit.wordIds.join(',')
                  : '',
            },
          }),
      },
      {
        id: 'walkman',
        label: '随身听',
        icon: 'headphones',
        onPress: () =>
          router.push({
            pathname: '/plugin/[route]',
            params: {
              route: 'walkman',
              listId: activeUnit?.list?.id ?? '',
            },
          }),
      },
      {
        id: 'mask_cycle',
        label: nextMaskLabel,
        icon: displayMode === 'show_all' ? 'eye' : 'eye-off',
        active: displayMode !== 'mask_zh',
        keepOpen: true,
        onPress: cycleDisplayMode,
      },
      {
        id: 'shuffle_home',
        label: '随机',
        icon: 'shuffle',
        keepOpen: true,
        onPress: shuffleHomeWords,
      },
    ],
    [
      activeUnit?.list?.id,
      activeUnit?.shortLabel,
      cycleDisplayMode,
      displayMode,
      nextMaskLabel,
      router,
      shuffleHomeWords,
    ]
  );

  // ---------- 3. 底部左侧 [List 1] 从左向右滑出：当天单元列表 + 追加下一组 + 撤回未开始追加 ----------
  const todayUnitOptions = useMemo<CapsuleExpandOption[]>(() => {
    const opts: CapsuleExpandOption[] = units.map((u) => ({
      id: u.id,
      label: u.label,
      active: u.id === activeUnit?.id,
      tone: u.tag === '加餐' ? 'peach' : 'default',
      onPress: () => setActiveUnitId(u.id),
    }));

    // 仅在当前活动 Day 展示追加入口（B1 #3）
    if (dayOffset === todayDayIdx) {
      if (nextAppendCandidate?.canAppend) {
        opts.push({
          id: '__append_next_list__',
          label: `追加 ${nextAppendCandidate.candidateLabel} (${nextAppendCandidate.wordCount}词)`,
          icon: 'plus',
          tone: 'peach',
          onPress: () => void handleAppendNextList(),
        });
      } else if (nextAppendCandidate?.reason === 'no_more_lists') {
        opts.push({
          id: '__append_exhausted__',
          label: '新词已学完',
          icon: 'check-circle',
          onPress: () => showToast('本书新词已学完'),
        });
      }

      if (
        activeUnit &&
        activeUnit.kind === 'optional_append' &&
        activeUnit.canWithdraw &&
        revealedCount === 0
      ) {
        opts.push({
          id: '__withdraw_append__',
          label: `撤回 ${activeUnit.shortLabel}`,
          icon: 'x',
          tone: 'danger',
          onPress: () => void handleWithdrawAppend(activeUnit),
        });
      }
    }

    return opts;
  }, [
    activeUnit,
    dayOffset,
    handleAppendNextList,
    handleWithdrawAppend,
    nextAppendCandidate,
    revealedCount,
    showToast,
    todayDayIdx,
    units,
  ]);

  const checkInReady = remainingCount === 0;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      {/* ================= 紧凑顶栏（锁死高 44px）：右侧日期向下展开滑动选择 ================= */}
      <View style={styles.topBar}>
        <Text style={[styles.progressHeadline, { color: theme.textPrimary }]}>
          {dayOffset === todayDayIdx ? 'Today' : `Day ${dayOffset + 1}`} ·{' '}
          <Text style={{ color: theme.accent }}>
            {revealedCount}/{totalCount}
          </Text>
        </Text>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Pressable
            accessibilityLabel="查词与全部词库"
            hitSlop={6}
            onPress={() => {
              hapticSelection();
              router.push('/vocab-browser');
            }}
            style={[
              styles.dateTrigger,
              {
                backgroundColor: theme.sunken,
                borderColor: 'transparent',
                paddingHorizontal: 9,
              },
            ]}
          >
            <LineIcon name="search" size={14} color={theme.textSecondary} />
          </Pressable>

          <CapsuleExpand
            direction="down"
            dropdownWidth={184}
            dropdownMaxHeight={264}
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
                  {currentDayPillText}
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
      </View>

      {/* ================= 4px 细进度条 + peach 连续打卡标记 ================= */}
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

      {/* ================= 高密度单词列表 ================= */}
      {loading ? (
        <View style={styles.skeletonWrap}>
          {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
            <Skeleton key={i} height={60} borderRadius={radius.md} />
          ))}
        </View>
      ) : words.length === 0 ? (
        <View style={styles.emptyWrap}>
          <EmptyState
            icon="check-circle"
            title={units.length === 0 ? '今日暂无必做任务' : '本组单词已全部掌握'}
            description={
              units.length === 0
                ? nextAppendCandidate?.canAppend
                  ? `今天没有到期的必做新学或复习任务。你可以点击下方主动追加 ${nextAppendCandidate.candidateLabel}，或前往词书计划查看后续日程。`
                  : '本书新词已学完，今天没有到期的复习任务。可前往词书计划查看后续复习安排。'
                : '可以切换当天其他单元继续学习，或去词书计划查看后续日程。'
            }
            actionLabel={
              units.length === 0 && dayOffset === todayDayIdx && nextAppendCandidate?.canAppend
                ? `追加 ${nextAppendCandidate.candidateLabel}`
                : '查看词书计划'
            }
            onAction={() => {
              if (units.length === 0 && dayOffset === todayDayIdx && nextAppendCandidate?.canAppend) {
                void handleAppendNextList();
              } else {
                router.push('/books');
              }
            }}
          />
        </View>
      ) : (
        <FlatList<Word>
          ref={flatListRef}
          data={words}
          extraData={{ progressMap, revealedIds, unmaskedIds, displayMode, customMeanings }}
          onContentSizeChange={() => {
            if (!focused.current) return;
            const y = persistedScrollOffsetByUnitKey[unitRevealKey] ?? 0;
            if (y > 0) flatListRef.current?.scrollToOffset({ offset: y, animated: false });
          }}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          scrollEventThrottle={16}
          onScroll={(e) => {
            if (!focused.current) return;
            const y = Math.max(0, e.nativeEvent.contentOffset.y);
            scrollOffsetRef.current = y;
            if (unitRevealKeyRef.current) {
              persistedScrollOffsetByUnitKey[unitRevealKeyRef.current] = y;
            }
          }}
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
              isRevealed={Boolean(unmaskedIds[item.id])}
              accent={settings.accent}
              customMeaning={customMeanings[item.id]}
              theme={theme}
              fontScale={settings.fontScale}
              onRevealOnly={handleRevealOnly}
              onPlayOnly={handlePlayOnly}
              onWordTap={(w) => void handleWordTap(w)}
              onLongPress={handleLongPress}
              onIncrementUnfamiliar={(w) => void handleIncrementUnfamiliar(w)}
              onDecrementUnfamiliar={(w) => void handleDecrementUnfamiliar(w)}
              onEditMeaning={handleEditMeaning}
              onToggleNotebook={(w) => void handleToggleNotebook(w)}
              onMasterAndDismiss={(w) => void handleMasterAndDismiss(w)}
              onSwipeActive={handleSwipeActive}
            />
          )}
        />
      )}

      {/* ================= 底部单元控制栏（已互换：[List 1]=当天单元列表 / [»]=闪卡·测验·三态遮挡） ================= */}
      <View style={[styles.unitControlBar, { backgroundColor: theme.bg }]}>
        <View style={styles.leftCapsules}>
          <CapsuleExpand
            direction="right"
            capsuleHeight={36}
            options={todayUnitOptions}
            onOpenChange={setUnitExpandOpen}
            renderTrigger={({ open, toggle }) => (
              <Pressable
                hitSlop={4}
                onPress={toggle}
                accessibilityLabel="展开当天单词列表"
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
              </Pressable>
            )}
          />

          <View
            pointerEvents={unitExpandOpen ? 'none' : 'auto'}
            style={{ opacity: unitExpandOpen ? 0 : 1 }}
          >
            <CapsuleExpand
              direction="right"
              capsuleHeight={36}
              options={toolActionOptions}
              onOpenChange={setToolExpandOpen}
              renderTrigger={({ open, toggle }) => (
              <Pressable
                hitSlop={4}
                onPress={toggle}
                accessibilityLabel="展开闪卡测验与遮挡工具"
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
        </View>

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
