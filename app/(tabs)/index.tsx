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
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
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
  listAllWordProgress,
  listExtraWordsWithWordByDate,
  listProgressByWordIds,
  listStudyListsByBook,
  listWordBooks,
  markReviewStageCompleted,
  markStudyListFirstStudied,
  upsertWordProgress,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import {
  HOME_PROGRESS_KEY,
  HOME_PROGRESS_PLUGIN_ID,
  mergeHomeRevealedProgressSnapshot,
  type HomeRevealedProgressSnapshot,
} from '@core/sync/WebDavSyncEngine';
import { addDaysToDateKey, todayDateKey } from '@core/scheduler/EbbinghausScheduler';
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

function dateKeyFromTimestamp(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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

  const [dayOffset, setDayOffset] = useState(0);
  const [units, setUnits] = useState<DayUnit[]>([]);
  const [activeUnitId, setActiveUnitId] = useState<string | null>(null);
  const [words, setWords] = useState<Word[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, WordStudyProgress>>({});
  const [loading, setLoading] = useState(true);
  const [streakDays, setStreakDays] = useState(1);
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
      updatedAt: Date.now(),
    });
    await PluginKVStore.set(HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY, snapshot);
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
      const saved = persistedRevealedByUnitKey[currentUnitRevealKey];
      if (saved) {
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
    // Keep the mounted list and its native scroll position during background refresh.
    try {
      const [books, allProg, reviewIntervals, storedHome] = await Promise.all([
        listWordBooks(),
        listAllWordProgress(),
        loadActiveReviewOffsets(),
        PluginKVStore.get<HomeRevealedProgressSnapshot>(HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY),
      ]);
      const activeBook =
        books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null;

      const allLists = activeBook
        ? await listStudyListsByBook(activeBook.id)
        : await listAllStudyLists();

      const activeDays = new Set<string>();
      for (const p of allProg) {
        if (p.lastStudiedAt > 0) {
          activeDays.add(dateKeyFromTimestamp(p.lastStudiedAt));
        }
      }
      for (const list of allLists) {
        if (list.firstStudiedDate && /^\d{4}-\d{2}-\d{2}$/.test(list.firstStudiedDate)) {
          activeDays.add(list.firstStudiedDate);
        }
      }
      const syncedCheckedDates = {
        ...checkedDatesRef.current,
        ...(storedHome?.checkedDates ?? {}),
      };
      checkedDatesRef.current = syncedCheckedDates;
      for (const [dk, flag] of Object.entries(syncedCheckedDates)) {
        if (flag) activeDays.add(dk);
      }
      setStreakDays(Math.max(1, activeDays.size));

      const maxRevOffset =
        reviewIntervals.length > 0 ? reviewIntervals[reviewIntervals.length - 1] : 0;
      const computedTotalDays = Math.max(1, allLists.length + maxRevOffset);
      setTotalPlanDays(computedTotalDays);
      const effectiveDayIdx = Math.min(Math.max(0, dayOffset), computedTotalDays - 1);
      if (effectiveDayIdx !== dayOffset) {
        setDayOffset(effectiveDayIdx);
      }

      const nextUnits: DayUnit[] = [];
      const currentDayIdx = effectiveDayIdx;

      // 仅放入当天（selected day）的单词列表：当日新学 + 当日待复习 + 当日加餐
      if (currentDayIdx < allLists.length) {
        const list = allLists[currentDayIdx];
        const short = formatShortListLabel(list, currentDayIdx);
        nextUnits.push({
          id: `new_${list.id}`,
          label: `${short} (新学)`,
          shortLabel: short,
          tag: '新学',
          list,
          wordIds: list.wordIds,
        });
      }

      for (let stage = 0; stage < reviewIntervals.length; stage += 1) {
        const offset = reviewIntervals[stage];
        const sourceIdx = currentDayIdx - offset;
        if (sourceIdx >= 0 && sourceIdx < allLists.length) {
          const list = allLists[sourceIdx];
          const short = formatShortListLabel(list, sourceIdx);
          nextUnits.push({
            id: `rev_${list.id}_s${stage}`,
            label: `${short} (${offset}天后)`,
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

      const nextSig =
        `${targetDateKey}|${planRevision}|${settings.activeBookId ?? ''}|` +
        nextUnits.map((u) => `${u.id}:${u.wordIds.join(',')}`).join('|');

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
      setLoading(false);
    }
  }, [dayOffset, planRevision, settings.activeBookId, targetDateKey]);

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
    // 恢复该单元此前已学进度（含云端同步合并结果，绝不清零）
    const savedRevealed = unitRevealKey ? persistedRevealedByUnitKey[unitRevealKey] : undefined;
    setRevealedIds(savedRevealed ? { ...savedRevealed } : {});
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
    }, [loadDayUnits, refreshCurrentUnitProgressInPlace])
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
    if (!activeUnit) return;
    if (remainingCount > 0 && !isCurrentChecked) {
      showToast(`还有 ${remainingCount} 个词未揭开`);
      return;
    }

    hapticSuccess();
    const nextChecked = { ...checkedUnitIdsRef.current, [activeUnit.id]: true };
    checkedUnitIdsRef.current = nextChecked;
    setCheckedUnitIds(nextChecked);

    const todayKeyNow = todayDateKey();
    const nextCheckedDates = {
      ...checkedDatesRef.current,
      [todayKeyNow]: true,
      [targetDateKey]: true,
    };
    checkedDatesRef.current = nextCheckedDates;

    // 1. 立即同步落盘 checkedUnitIds / checkedDates 到 plugin_kv + sync_oplog，消除 180ms 防抖与自动同步竞态
    await persistHomeProgressNow();

    // 2. 新学单元写 first_studied_date、复习单元写 completed_review_stages（均写入 study_lists + sync_oplog）
    if (activeUnit.list) {
      if (typeof activeUnit.reviewStageIndex === 'number') {
        await markReviewStageCompleted(activeUnit.list.id, activeUnit.reviewStageIndex, targetDateKey);
      } else {
        await markStudyListFirstStudied(activeUnit.list.id, targetDateKey);
      }
    }

    setStreakDays((prev) => Math.max(prev, Object.keys(nextCheckedDates).length));

    // 3. 等本地数据全部落入 sync_oplog 后再广播 session:finished，确保自动同步第一时间把打卡传上云盘
    await eventBus.emit('session:finished', {
      studiedCount: words.length,
      date: todayKeyNow,
    });
    void refreshToday();

    const nextUnchecked = units.find(
      (u) => u.id !== activeUnit.id && !nextChecked[u.id]
    );
    if (nextUnchecked) {
      showToast(`${activeUnit.shortLabel} 打卡完成，切入 ${nextUnchecked.shortLabel}`);
      setActiveUnitId(nextUnchecked.id);
    } else {
      showToast(`${activeUnit.shortLabel} 打卡完成`);
    }
  }, [
    activeUnit,
    isCurrentChecked,
    persistHomeProgressNow,
    refreshToday,
    remainingCount,
    showToast,
    targetDateKey,
    units,
    words.length,
  ]);

  // ---------- 1. 右上角日期下拉列表（与词书计划页总天数 1:1 严格对齐） ----------
  const dateOptions = useMemo<CapsuleExpandOption[]>(() => {
    const items: CapsuleExpandOption[] = [];
    const daysCount = Math.min(365, Math.max(1, totalPlanDays));
    for (let off = 0; off < daysCount; off += 1) {
      const dk = addDaysToDateKey(todayDateKey(), off);
      items.push({
        id: `day_${off}`,
        label: formatDatePill(dk),
        subLabel: off === 0 ? '今天' : `Day ${off + 1}`,
        active: off === dayOffset,
        dot: off === 0,
        onPress: () => setDayOffset(off),
      });
    }
    return items;
  }, [dayOffset, totalPlanDays]);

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

  // ---------- 3. 底部左侧 [List 1] 从左向右滑出：仅放当天的单词列表 ----------
  const todayUnitOptions = useMemo<CapsuleExpandOption[]>(() => {
    return units.map((u) => ({
      id: u.id,
      label: u.label,
      active: u.id === activeUnit?.id,
      tone: u.tag === '加餐' ? 'peach' : 'default',
      onPress: () => setActiveUnitId(u.id),
    }));
  }, [activeUnit?.id, units]);

  const checkInReady = remainingCount === 0;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      {/* ================= 紧凑顶栏（锁死高 44px）：右侧日期向下展开滑动选择 ================= */}
      <View style={styles.topBar}>
        <Text style={[styles.progressHeadline, { color: theme.textPrimary }]}>
          {dayOffset === 0 ? 'Today' : `Day ${dayOffset + 1}`} ·{' '}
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
            dropdownWidth={172}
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
            title="本组单词已全部掌握"
            description="可以切换当天其他单元继续学习，或去词书计划查看后续日程。"
            actionLabel="查看词书计划"
            onAction={() => router.push('/books')}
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
