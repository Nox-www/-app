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
import {
  AppState,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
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
import {
  extractStarredWordMap,
  loadStarredWordMap,
  subscribeStarredWords,
  toggleWordStarred,
} from '@core/database/starredWords';
import {
  buildRoundScopeKey,
  extractDismissedMapForScope,
  loadRoundDismissedMap,
  restoreAllInRoundScope,
  setWordRoundDismissed,
  subscribeRoundDismissed,
} from '@core/database/roundDismissed';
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
import {
  loadScheduleBundle,
  resolveMasteredReturnMilestone,
} from '@core/scheduler/reviewScheduleConfig';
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
  parroAlert,
  usePortal,
  useWordSheetStore,
  type CapsuleExpandOption,
} from '@core/ui';
import {
  TantanWordRow,
  type RowDisplayMode,
} from '@features/core-study/components/TantanWordRow';
import {
  HOME_GROUP_LOCK_KEY,
  STARRED_GROUP_ID,
  clampGroupSize,
  clearAllGroupMaskOverrides,
  createLockedUnitState,
  formatGroupPartitionPreview,
  isGroupEnglishCurrentlyMasked,
  reconcileLockedUnitState,
  resolveSectionRowDisplay,
  revealWordInSection,
  shuffleAllGroupsInPlace,
  shuffleWithinGroup,
  toggleGroupEnglishMask,
  unlockUnitState,
  type LocalGroupLockStore,
  type UnitGroupLockState,
} from '@features/core-study/groupLock';

type DayUnit = PlanUnit;

type HomeListRow =
  | {
      kind: 'word';
      rowKey: string;
      sectionId: string | null;
      word: Word;
      indexInSection: number;
    }
  | {
      kind: 'group_header';
      rowKey: string;
      sectionId: string;
      isStarredGroup: boolean;
      title: string;
      count: number;
      isEnglishMasked: boolean;
      isFirst: boolean;
    };

const GROUP_SIZE_PRESETS = [5, 8, 10, 15, 20] as const;

const HOME_MASK_STATE_KEY = 'home_mask_state_v1';

interface LocalHomeMaskState {
  displayMode: RowDisplayMode;
  unmaskedByUnitKey: Record<
    string,
    { mode: RowDisplayMode; ids: Record<string, boolean>; overrideActive: boolean; updatedAt?: number }
  >;
  scrollOffsetByUnitKey: Record<string, number>;
  /** 在第 7/15/30 天熟词回归单元中，用户再次左滑确认「熟·移出」的本轮已确认集合 */
  reconfirmedReturnByUnitKey: Record<string, Record<string, boolean>>;
  updatedAt: number;
}

/** 跨 Tab 切换与跨设备同步的单元已学进度缓存（由 plugin_kv 持久化并同步，切换遮挡模式永不清零） */
const persistedRevealedByUnitKey: Record<string, Record<string, boolean>> = {};
/** 当前遮挡模式下的临时揭开缓存（同步落盘本机 home_mask_state_v1，杀后台重启 100% 恢复半程遮挡状态） */
const persistedUnmaskedByUnitKey: Record<
  string,
  { mode: RowDisplayMode; ids: Record<string, boolean>; overrideActive: boolean; updatedAt?: number }
> = {};
const persistedReconfirmedReturnByUnitKey: Record<string, Record<string, boolean>> = {};
const prefetchedUnitAudioKeys = new Set<string>();
const persistedScrollOffsetByUnitKey: Record<string, number> = {};
const persistedGroupLockByUnitKey: Record<string, UnitGroupLockState> = {};
let persistedLastGroupSize = 10;
let localGroupLockHydrated = false;
let localGroupLockHydratePromise: Promise<void> | null = null;
let localMaskHydrated = false;
let localMaskHydratePromise: Promise<RowDisplayMode | null> | null = null;

async function ensureLocalGroupLockHydrated(): Promise<void> {
  if (localGroupLockHydrated) return;
  if (localGroupLockHydratePromise) return localGroupLockHydratePromise;
  localGroupLockHydratePromise = PluginKVStore.get<LocalGroupLockStore>(
    HOME_PROGRESS_PLUGIN_ID,
    HOME_GROUP_LOCK_KEY
  )
    .then((stored) => {
      localGroupLockHydrated = true;
      if (!stored || typeof stored !== 'object') return;
      if (typeof stored.lastGroupSize === 'number' && Number.isFinite(stored.lastGroupSize)) {
        persistedLastGroupSize = clampGroupSize(stored.lastGroupSize, 10);
      }
      if (stored.byUnitKey && typeof stored.byUnitKey === 'object') {
        for (const [k, entry] of Object.entries(stored.byUnitKey)) {
          if (!persistedGroupLockByUnitKey[k] && entry && typeof entry === 'object' && Array.isArray(entry.groups)) {
            persistedGroupLockByUnitKey[k] = {
              locked: entry.locked === true,
              groupSize: clampGroupSize(entry.groupSize, persistedLastGroupSize),
              groups: entry.groups.map((g, idx) => ({
                id: typeof g.id === 'string' && g.id ? g.id : `g${idx + 1}`,
                index: typeof g.index === 'number' && g.index > 0 ? g.index : idx + 1,
                wordIds: Array.isArray(g.wordIds) ? g.wordIds.filter((id): id is string => typeof id === 'string') : [],
                maskOverride:
                  g.maskOverride && (g.maskOverride.mode === 'mask_en' || g.maskOverride.mode === 'show_all')
                    ? {
                        mode: g.maskOverride.mode,
                        revealedIds:
                          g.maskOverride.revealedIds && typeof g.maskOverride.revealedIds === 'object'
                            ? { ...g.maskOverride.revealedIds }
                            : {},
                      }
                    : null,
              })),
              starredGroup: {
                orderedWordIds: Array.isArray(entry.starredGroup?.orderedWordIds)
                  ? entry.starredGroup.orderedWordIds.filter((id): id is string => typeof id === 'string')
                  : [],
                maskOverride:
                  entry.starredGroup?.maskOverride &&
                  (entry.starredGroup.maskOverride.mode === 'mask_en' ||
                    entry.starredGroup.maskOverride.mode === 'show_all')
                    ? {
                        mode: entry.starredGroup.maskOverride.mode,
                        revealedIds:
                          entry.starredGroup.maskOverride.revealedIds &&
                          typeof entry.starredGroup.maskOverride.revealedIds === 'object'
                            ? { ...entry.starredGroup.maskOverride.revealedIds }
                            : {},
                      }
                    : null,
                inheritRevealedIds:
                  entry.starredGroup?.inheritRevealedIds &&
                  typeof entry.starredGroup.inheritRevealedIds === 'object'
                    ? { ...entry.starredGroup.inheritRevealedIds }
                    : {},
              },
              updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
            };
          }
        }
      }
    })
    .catch(() => {
      localGroupLockHydrated = true;
    })
    .finally(() => {
      localGroupLockHydratePromise = null;
    });
  return localGroupLockHydratePromise;
}

function trimMapByLimit<T>(obj: Record<string, T>, maxKeys = 30): Record<string, T> {
  const keys = Object.keys(obj);
  if (keys.length <= maxKeys) return { ...obj };
  const kept = keys.slice(keys.length - maxKeys);
  const out: Record<string, T> = {};
  for (const k of kept) out[k] = obj[k];
  return out;
}

async function ensureLocalMaskHydrated(): Promise<RowDisplayMode | null> {
  if (localMaskHydrated) return null;
  if (localMaskHydratePromise) return localMaskHydratePromise;
  localMaskHydratePromise = PluginKVStore.get<LocalHomeMaskState>(
    HOME_PROGRESS_PLUGIN_ID,
    HOME_MASK_STATE_KEY
  )
    .then((stored) => {
      localMaskHydrated = true;
      if (!stored || typeof stored !== 'object') return null;
      if (stored.unmaskedByUnitKey && typeof stored.unmaskedByUnitKey === 'object') {
        for (const [k, entry] of Object.entries(stored.unmaskedByUnitKey)) {
          if (!persistedUnmaskedByUnitKey[k] && entry && typeof entry === 'object') {
            persistedUnmaskedByUnitKey[k] = {
              mode:
                entry.mode === 'mask_en' || entry.mode === 'show_all' ? entry.mode : 'mask_zh',
              ids: entry.ids && typeof entry.ids === 'object' ? { ...entry.ids } : {},
              overrideActive: entry.overrideActive === true,
              updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : stored.updatedAt,
            };
          }
        }
      }
      if (stored.scrollOffsetByUnitKey && typeof stored.scrollOffsetByUnitKey === 'object') {
        for (const [k, y] of Object.entries(stored.scrollOffsetByUnitKey)) {
          if (typeof y === 'number' && Number.isFinite(y) && y >= 0 && !(k in persistedScrollOffsetByUnitKey)) {
            persistedScrollOffsetByUnitKey[k] = y;
          }
        }
      }
      if (stored.reconfirmedReturnByUnitKey && typeof stored.reconfirmedReturnByUnitKey === 'object') {
        for (const [k, map] of Object.entries(stored.reconfirmedReturnByUnitKey)) {
          if (map && typeof map === 'object' && !persistedReconfirmedReturnByUnitKey[k]) {
            persistedReconfirmedReturnByUnitKey[k] = { ...map };
          }
        }
      }
      if (
        stored.displayMode === 'mask_zh' ||
        stored.displayMode === 'mask_en' ||
        stored.displayMode === 'show_all'
      ) {
        return stored.displayMode;
      }
      return null;
    })
    .catch(() => {
      localMaskHydrated = true;
      return null;
    })
    .finally(() => {
      localMaskHydratePromise = null;
    });
  return localMaskHydratePromise;
}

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
  const [activeBookIdKey, setActiveBookIdKey] = useState<string>('default');
  const bookListsRef = useRef<StudyList[]>([]);
  const reviewIntervalsRef = useRef<readonly number[]>([]);
  const masteredReturnDaysRef = useRef<readonly number[]>([]);
  const [masteredReturnDays, setMasteredReturnDays] = useState<number[]>([]);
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
      for (const k of Object.keys(persistedReconfirmedReturnByUnitKey)) {
        delete persistedReconfirmedReturnByUnitKey[k];
      }
      for (const k of Object.keys(persistedGroupLockByUnitKey)) {
        delete persistedGroupLockByUnitKey[k];
      }
      void PluginKVStore.set<LocalHomeMaskState>(HOME_PROGRESS_PLUGIN_ID, HOME_MASK_STATE_KEY, {
        displayMode: displayModeRef.current,
        unmaskedByUnitKey: {},
        scrollOffsetByUnitKey: {},
        reconfirmedReturnByUnitKey: {},
        updatedAt: Date.now(),
      });
      void PluginKVStore.set<LocalGroupLockStore>(HOME_PROGRESS_PLUGIN_ID, HOME_GROUP_LOCK_KEY, {
        lastGroupSize: persistedLastGroupSize,
        byUnitKey: {},
        updatedAt: Date.now(),
      });
      setGroupLockState(null);
      setRevealedIds({});
      setUnmaskedIds({});
    }
  }, [planRevision]);

  const [displayMode, setDisplayMode] = useState<RowDisplayMode>('mask_zh');
  const displayModeRef = useRef<RowDisplayMode>('mask_zh');
  displayModeRef.current = displayMode;
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [unmaskedIds, setUnmaskedIds] = useState<Record<string, boolean>>({});
  const [starredMap, setStarredMap] = useState<Record<string, boolean>>({});
  const starredMapRef = useRef<Record<string, boolean>>({});
  starredMapRef.current = starredMap;
  const [roundDismissedMap, setRoundDismissedMap] = useState<Record<string, boolean>>({});
  const roundDismissedMapRef = useRef<Record<string, boolean>>({});
  roundDismissedMapRef.current = roundDismissedMap;
  const [groupLockState, setGroupLockState] = useState<UnitGroupLockState | null>(null);
  const [groupLockModalOpen, setGroupLockModalOpen] = useState(false);
  const [groupSizeDraft, setGroupSizeDraft] = useState('10');
  const [checkedUnitIds, setCheckedUnitIds] = useState<Record<string, boolean>>({});
  const checkedUnitIdsRef = useRef<Record<string, boolean>>({});
  const checkedDatesRef = useRef<Record<string, boolean>>({});
  const [unitExpandOpen, setUnitExpandOpen] = useState(false);
  const [toolExpandOpen, setToolExpandOpen] = useState(false);
  const bottomExpandOpen = unitExpandOpen || toolExpandOpen;
  const [toastText, setToastText] = useState<string | null>(null);

  const flatListRef = useRef<FlatList<HomeListRow> | null>(null);
  const scrollOffsetRef = useRef(0);
  const unitsSignatureRef = useRef('');
  const loadedUnitKeyRef = useRef('');
  const persistProgressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistMaskTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistGroupLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSwipeRef = useRef<{ rowKey: string; close: () => void } | null>(null);

  const focused = useRef(false);

  const persistLocalMaskStateNow = useCallback(async () => {
    if (persistMaskTimerRef.current !== null) {
      clearTimeout(persistMaskTimerRef.current);
      persistMaskTimerRef.current = null;
    }
    try {
      await PluginKVStore.set<LocalHomeMaskState>(HOME_PROGRESS_PLUGIN_ID, HOME_MASK_STATE_KEY, {
        displayMode: displayModeRef.current,
        unmaskedByUnitKey: trimMapByLimit(persistedUnmaskedByUnitKey, 30),
        scrollOffsetByUnitKey: trimMapByLimit(persistedScrollOffsetByUnitKey, 30),
        reconfirmedReturnByUnitKey: trimMapByLimit(persistedReconfirmedReturnByUnitKey, 30),
        updatedAt: Date.now(),
      });
    } catch {
      // ignore local mask persist error
    }
  }, []);

  const persistLocalMaskStateSoon = useCallback(
    (flush = false) => {
      if (persistMaskTimerRef.current !== null) {
        clearTimeout(persistMaskTimerRef.current);
        persistMaskTimerRef.current = null;
      }
      if (flush) {
        void persistLocalMaskStateNow();
      } else {
        persistMaskTimerRef.current = setTimeout(() => {
          void persistLocalMaskStateNow();
        }, 140);
      }
    },
    [persistLocalMaskStateNow]
  );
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

  const persistGroupLockStateNow = useCallback(async () => {
    if (persistGroupLockTimerRef.current !== null) {
      clearTimeout(persistGroupLockTimerRef.current);
      persistGroupLockTimerRef.current = null;
    }
    try {
      await PluginKVStore.set<LocalGroupLockStore>(HOME_PROGRESS_PLUGIN_ID, HOME_GROUP_LOCK_KEY, {
        lastGroupSize: persistedLastGroupSize,
        byUnitKey: trimMapByLimit(persistedGroupLockByUnitKey, 30),
        updatedAt: Date.now(),
      });
    } catch {
      // ignore local group lock persist error
    }
  }, []);

  const persistGroupLockStateSoon = useCallback(
    (flush = false) => {
      if (persistGroupLockTimerRef.current !== null) {
        clearTimeout(persistGroupLockTimerRef.current);
        persistGroupLockTimerRef.current = null;
      }
      if (flush) {
        void persistGroupLockStateNow();
      } else {
        persistGroupLockTimerRef.current = setTimeout(() => {
          void persistGroupLockStateNow();
        }, 140);
      }
    },
    [persistGroupLockStateNow]
  );

  useEffect(() => {
    void loadStarredWordMap(true).then((map) => setStarredMap(map)).catch(() => undefined);
    const unsubStarred = subscribeStarredWords((snap) => {
      setStarredMap(extractStarredWordMap(snap));
    });
    const unsubRound = subscribeRoundDismissed((snap) => {
      const curScope = roundScopeKeyRef.current;
      setRoundDismissedMap(curScope ? extractDismissedMapForScope(snap, curScope) : {});
    });
    const unsubBg = eventBus.on('app:will-background', async () => {
      await Promise.all([
        persistHomeProgressNow(),
        persistLocalMaskStateNow(),
        persistGroupLockStateNow(),
      ]);
    });
    return () => {
      unsubStarred();
      unsubRound();
      unsubBg();
      if (persistProgressTimerRef.current !== null) {
        clearTimeout(persistProgressTimerRef.current);
        void persistHomeProgressNow();
      }
      if (persistMaskTimerRef.current !== null) {
        clearTimeout(persistMaskTimerRef.current);
        void persistLocalMaskStateNow();
      }
      if (persistGroupLockTimerRef.current !== null) {
        clearTimeout(persistGroupLockTimerRef.current);
        void persistGroupLockStateNow();
      }
    };
  }, [persistGroupLockStateNow, persistHomeProgressNow, persistLocalMaskStateNow]);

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

  const handleSwipeActive = useCallback((rowKey: string, closeSelf: () => void) => {
    if (activeSwipeRef.current && activeSwipeRef.current.rowKey !== rowKey) {
      activeSwipeRef.current.close();
    }
    activeSwipeRef.current = { rowKey, close: closeSelf };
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
      const [books, scheduleBundle, storedHome, restoredMode] = await Promise.all([
        listWordBooks(),
        loadScheduleBundle(),
        PluginKVStore.get<HomeRevealedProgressSnapshot>(HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY),
        ensureLocalMaskHydrated(),
      ]);
      if (reqSeq !== loadSeqRef.current) return;
      const reviewIntervals = scheduleBundle.offsets;
      masteredReturnDaysRef.current = scheduleBundle.masteredReturnDays;
      setMasteredReturnDays(scheduleBundle.masteredReturnDays);
      if (restoredMode && restoredMode !== displayModeRef.current) {
        displayModeRef.current = restoredMode;
        setDisplayMode(restoredMode);
      }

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
      setActiveBookIdKey((prev) => (prev === bookIdKey ? prev : bookIdKey));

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
  const roundScopeKey = useMemo(
    () => (activeUnit ? buildRoundScopeKey(activeBookIdKey, activeUnit.id) : ''),
    [activeBookIdKey, activeUnit]
  );
  const activeUnitRef = useRef<DayUnit | null>(null);
  activeUnitRef.current = activeUnit;
  const unitRevealKeyRef = useRef<string>('');
  unitRevealKeyRef.current = unitRevealKey;
  const roundScopeKeyRef = useRef<string>('');
  roundScopeKeyRef.current = roundScopeKey;

  /** 原地刷新当前单元进度与不熟度（不重置 FlatList 滚动位置，也不破坏用户手动随机排序） */
  const refreshCurrentUnitProgressInPlace = useCallback(async () => {
    const unit = activeUnitRef.current;
    const revKey = unitRevealKeyRef.current;
    const [, scheduleBundle] = await Promise.all([
      hydrateSyncedHomeProgress(revKey),
      loadScheduleBundle().catch(() => null),
    ]);
    if (scheduleBundle) {
      masteredReturnDaysRef.current = scheduleBundle.masteredReturnDays;
      setMasteredReturnDays(scheduleBundle.masteredReturnDays);
    }
    if (!unit || unit.wordIds.length === 0) return;
    const [progMap, candidates] = await Promise.all([
      listProgressByWordIds(unit.wordIds), getWordsByIds(unit.wordIds),
    ]);
    if (unitRevealKeyRef.current !== revKey) return;
    setProgressMap(progMap);
    const reconfirmedMap = persistedReconfirmedReturnByUnitKey[revKey] ?? {};
    const activeReturnDays = scheduleBundle?.masteredReturnDays ?? masteredReturnDaysRef.current;
    const isVisibleWord = (wordId: string): boolean => {
      const isMastered = progMap[wordId]?.colorTag === 'mastered_green';
      if (!isMastered) return true;
      return (
        resolveMasteredReturnMilestone({
          unitKind: unit.kind,
          reviewOffset: unit.reviewOffset,
          masteredReturnDays: activeReturnDays,
          isMastered: true,
          alreadyDismissedInUnit: Boolean(reconfirmedMap[wordId]),
        }) !== null
      );
    };
    // 仅剔除真正应隐藏的熟词（若命中第 7/15/30 天熟词回归里程碑则保留展示），其余词保持原顺序与数组引用
    setWords((prev) => {
      const next = prev.filter((w) => isVisibleWord(w.id));
      const retained = new Set(next.map((w) => w.id));
      const missing = candidates.filter((w) => !retained.has(w.id) && isVisibleWord(w.id));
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
      setRoundDismissedMap({});
      return;
    }
    const [restoredMode, , freshStarred, freshRoundDismissed, scheduleBundle] = await Promise.all([
      ensureLocalMaskHydrated(),
      ensureLocalGroupLockHydrated(),
      loadStarredWordMap(true).catch(() => starredMapRef.current),
      loadRoundDismissedMap(roundScopeKey, true).catch(() => roundDismissedMapRef.current),
      loadScheduleBundle().catch(() => null),
    ]);
    if (restoredMode && restoredMode !== displayModeRef.current) {
      displayModeRef.current = restoredMode;
      setDisplayMode(restoredMode);
    }
    setStarredMap(freshStarred);
    if (roundScopeKeyRef.current === roundScopeKey) {
      setRoundDismissedMap(freshRoundDismissed);
    }
    const activeReturnDays = scheduleBundle?.masteredReturnDays ?? masteredReturnDaysRef.current;
    if (scheduleBundle) {
      masteredReturnDaysRef.current = scheduleBundle.masteredReturnDays;
      setMasteredReturnDays(scheduleBundle.masteredReturnDays);
    }
    const unitLoadIdentity = `${unitRevealKey}:${planRevision}:${activeReturnDays.join(',')}:${activeUnit.wordIds.join(',')}`;
    const isSameLoadedUnit = loadedUnitKeyRef.current === unitLoadIdentity;
    await hydrateSyncedHomeProgress(unitRevealKey);
    const [loadedWords, progMap] = await Promise.all([
      getWordsByIds(activeUnit.wordIds),
      listProgressByWordIds(activeUnit.wordIds),
    ]);
    if (activeUnitRef.current !== activeUnit || unitRevealKeyRef.current !== unitRevealKey) return;
    const byId = new Map(loadedWords.map((w) => [w.id, w]));
    const reconfirmedMap = unitRevealKey ? persistedReconfirmedReturnByUnitKey[unitRevealKey] ?? {} : {};
    const shouldShowInUnit = (wordId: string): boolean => {
      const isMastered = progMap[wordId]?.colorTag === 'mastered_green';
      if (!isMastered) return true;
      return (
        resolveMasteredReturnMilestone({
          unitKind: activeUnit.kind,
          reviewOffset: activeUnit.reviewOffset,
          masteredReturnDays: activeReturnDays,
          isMastered: true,
          alreadyDismissedInUnit: Boolean(reconfirmedMap[wordId]),
        }) !== null
      );
    };
    // 过滤已标「熟」的单词；若当前复习节点命中用户设定的熟词归位天数（如 7/15/30 天），自动放回回顾
    const ordered: Word[] = [];
    for (const id of activeUnit.wordIds) {
      const w = byId.get(id);
      if (w && shouldShowInUnit(id)) {
        ordered.push(w);
      }
    }

    if (isSameLoadedUnit) {
      // 同单元刷新时原地保留已有排序与滚动位置
      setWords((prev) => {
        const prevMap = new Map(prev.map((w) => [w.id, w]));
        const surviving = prev
          .filter((w) => shouldShowInUnit(w.id))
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

    // 恢复本单元的分组锁定状态（若已开启，仅对齐当前剩余可见词项及最新星标，不清除本轮移除记录）
    const savedLock = unitRevealKey ? persistedGroupLockByUnitKey[unitRevealKey] ?? null : null;
    if (savedLock && savedLock.locked) {
      const visibleOrderedIds = ordered
        .filter((w) => Boolean(freshStarred[w.id]) || !freshRoundDismissed[w.id])
        .map((w) => w.id);
      const aligned = reconcileLockedUnitState(savedLock, visibleOrderedIds, freshStarred);
      if (unitRevealKey) persistedGroupLockByUnitKey[unitRevealKey] = aligned;
      setGroupLockState(aligned);
    } else {
      setGroupLockState(savedLock);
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
  }, [activeUnit, hydrateSyncedHomeProgress, planRevision, roundScopeKey, settings.accent, unitRevealKey]);

  // 响应词书排版（词量/随机或原书序）、复习节奏、在学词书或日期变化，立即重装当日单元
  useEffect(() => {
    void loadDayUnits();
  }, [loadDayUnits]);

  // 监听 WebDAV 同步完成或离线包导入：立即刷新首页不熟度、熟词过滤、星标、本轮移除与当日揭开进度
  useEffect(() => {
    return eventBus.on('sync:completed', () => {
      void loadStarredWordMap(true).then((map) => setStarredMap(map)).catch(() => undefined);
      const curScope = roundScopeKeyRef.current;
      if (curScope) {
        void loadRoundDismissedMap(curScope, true)
          .then((map) => {
            if (roundScopeKeyRef.current === curScope) setRoundDismissedMap(map);
          })
          .catch(() => undefined);
      }
      void loadDayUnits().then(() => refreshCurrentUnitProgressInPlace());
    });
  }, [loadDayUnits, refreshCurrentUnitProgressInPlace]);

  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      checkDateRollover();
      resetUnfamiliarSessionCooldowns();
      void loadStarredWordMap(true).then((map) => setStarredMap(map)).catch(() => undefined);
      const curScope = roundScopeKeyRef.current;
      if (curScope) {
        void loadRoundDismissedMap(curScope, true)
          .then((map) => {
            if (roundScopeKeyRef.current === curScope) setRoundDismissedMap(map);
          })
          .catch(() => undefined);
      }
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
        persistLocalMaskStateSoon(true);
        persistGroupLockStateSoon(true);
      };
    }, [
      checkDateRollover,
      loadDayUnits,
      persistGroupLockStateSoon,
      persistHomeProgressSoon,
      persistLocalMaskStateSoon,
      refreshCurrentUnitProgressInPlace,
    ])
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

  /** 本轮剩余可见词表（剔除已执行「本轮移除」的非星标单词；星标词始终不可本轮移除且保持可见；与学习进度/打卡判定完全独立） */
  const visibleWords = useMemo(
    () => words.filter((w) => Boolean(starredMap[w.id]) || !roundDismissedMap[w.id]),
    [roundDismissedMap, starredMap, words]
  );
  const roundRemainingCount = visibleWords.length;
  const roundDismissedCount = Math.max(0, totalCount - roundRemainingCount);

  // ---------- 单词行交互 ----------

  const markUnmasked = useCallback((wordId: string) => {
    if (!unitRevealKey || unitRevealKeyRef.current !== unitRevealKey) return;
    const existing = persistedUnmaskedByUnitKey[unitRevealKey];
    let dirty = false;
    if (existing && existing.overrideActive && existing.mode === displayModeRef.current) {
      if (!existing.ids[wordId]) {
        persistedUnmaskedByUnitKey[unitRevealKey] = {
          ...existing,
          ids: { ...existing.ids, [wordId]: true },
          updatedAt: Date.now(),
        };
        dirty = true;
      }
    } else if (displayModeRef.current === 'mask_en') {
      persistedUnmaskedByUnitKey[unitRevealKey] = {
        mode: 'mask_en',
        ids: { [wordId]: true },
        overrideActive: true,
        updatedAt: Date.now(),
      };
      dirty = true;
    }
    setUnmaskedIds((prev) => (prev[wordId] ? prev : { ...prev, [wordId]: true }));
    if (dirty) persistLocalMaskStateSoon();
  }, [persistLocalMaskStateSoon, unitRevealKey]);

  const recordStudiedProgressOnly = useCallback(
    (wordId: string) => {
      if (!unitRevealKey || unitRevealKeyRef.current !== unitRevealKey) return;
      const prior = persistedRevealedByUnitKey[unitRevealKey] ?? {};
      if (!prior[wordId]) {
        persistedRevealedByUnitKey[unitRevealKey] = { ...prior, [wordId]: true };
        persistHomeProgressSoon();
      }
      setRevealedIds((prev) => (prev[wordId] ? prev : { ...prev, [wordId]: true }));
    },
    [unitRevealKey, persistHomeProgressSoon]
  );

  const recordStudied = useCallback(
    (wordId: string) => {
      recordStudiedProgressOnly(wordId);
      markUnmasked(wordId);
    },
    [markUnmasked, recordStudiedProgressOnly]
  );

  /** 当前单元实时对齐后的分组锁定态（未锁定时为 null；仅对当前剩余可见词进行分组） */
  const effectiveGroupLock = useMemo<UnitGroupLockState | null>(() => {
    if (!groupLockState || !groupLockState.locked || visibleWords.length === 0) return null;
    return reconcileLockedUnitState(
      groupLockState,
      visibleWords.map((w) => w.id),
      starredMap
    );
  }, [groupLockState, starredMap, visibleWords]);

  const isGroupLocked = effectiveGroupLock !== null;
  const roundCleared =
    !isGroupLocked && activeUnit !== null && totalCount > 0 && roundRemainingCount === 0;

  const commitGroupLockState = useCallback(
    (next: UnitGroupLockState, flush = false) => {
      const curKey = unitRevealKeyRef.current;
      if (curKey) {
        persistedGroupLockByUnitKey[curKey] = next;
      }
      setGroupLockState(next);
      persistGroupLockStateSoon(flush);
    },
    [persistGroupLockStateSoon]
  );

  const handleRevealInSection = useCallback(
    (sectionId: string | null, wordId: string) => {
      closeActiveSwipe();
      recordStudiedProgressOnly(wordId);
      if (sectionId !== null && effectiveGroupLock !== null) {
        const res = revealWordInSection(effectiveGroupLock, sectionId, wordId);
        if (res.handledLocally) {
          commitGroupLockState(res.nextState);
        } else {
          markUnmasked(wordId);
        }
      } else {
        markUnmasked(wordId);
      }
      const target = words.find((w) => w.id === wordId);
      if (target) {
        void audioService.speakWord(target.spelling, settings.accent, 1.0);
      }
    },
    [
      closeActiveSwipe,
      commitGroupLockState,
      effectiveGroupLock,
      markUnmasked,
      recordStudiedProgressOnly,
      settings.accent,
      words,
    ]
  );

  const handleRevealOnly = useCallback(
    (wordId: string) => {
      handleRevealInSection(null, wordId);
    },
    [handleRevealInSection]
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
      if (effectiveGroupLock !== null) {
        recordStudiedProgressOnly(word.id);
      } else {
        recordStudied(word.id);
      }
      const gate = tryConsumeUnfamiliarIncrement(word.id);
      if (gate.allowed) {
        hapticSelection();
        const updated = await adjustWordUnfamiliarCount(word.id, 1);
        setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      }
    },
    [closeActiveSwipe, effectiveGroupLock, recordStudied, recordStudiedProgressOnly, settings.accent]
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

  const handleToggleStar = useCallback(
    async (word: Word) => {
      const res = await toggleWordStarred(word.id);
      const nextMap = extractStarredWordMap(res.snapshot);
      setStarredMap(nextMap);
      if (res.starred) {
        showToast(
          isGroupLocked
            ? `已星标「${word.spelling}」，已同步加入星标生词组`
            : `已标记为星标生词：${word.spelling}`
        );
      } else {
        showToast(
          isGroupLocked
            ? `已取消星标「${word.spelling}」，已移出星标生词组`
            : `已取消星标：${word.spelling}`
        );
      }
    },
    [isGroupLocked, showToast]
  );

  const handleToggleNotebook = useCallback(
    async (word: Word) => {
      await handleToggleStar(word);
    },
    [handleToggleStar]
  );

  /** 本轮移除：仅在当前计划单元轮次中暂时隐藏非星标词（星标词不可本轮移除），不改动熟词/不熟度/星标/打卡/复习计划 */
  const handleRoundDismiss = useCallback(async (word: Word) => {
    const scope = roundScopeKeyRef.current;
    if (!scope || starredMapRef.current[word.id]) return;
    setRoundDismissedMap((prev) => (prev[word.id] ? prev : { ...prev, [word.id]: true }));
    await setWordRoundDismissed(scope, word.id, true);
  }, []);

  /** 恢复本组：恢复当前 List 内全部被「本轮移除」的单词（绝不恢复已执行「熟·移除」的单词） */
  const handleRestoreRound = useCallback(async () => {
    const scope = roundScopeKeyRef.current;
    if (!scope || words.length === 0) return;
    closeActiveSwipe();
    hapticSelection();
    setRoundDismissedMap({});
    const res = await restoreAllInRoundScope(
      scope,
      words.map((w) => w.id)
    );
    if (res.restoredCount > 0) {
      showToast(`已全现 ${res.restoredCount} 个本轮移除单词`);
    }
  }, [closeActiveSwipe, showToast, words]);

  /** 一键全现：弹出二次确认，确认后将当前 List 内全部「本轮移除」单词重新显现 */
  const handleRequestRestoreAllRound = useCallback(() => {
    if (!activeUnit || roundDismissedCount <= 0) return;
    closeActiveSwipe();
    hapticSelection();
    parroAlert(
      '是否一键全现本轮移除？',
      `将恢复 ${activeUnit.shortLabel} 中全部 ${roundDismissedCount} 个「本轮移除」的单词，已标记「熟·移除」的单词不受影响。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '确认全现',
          onPress: () => {
            void handleRestoreRound();
          },
        },
      ]
    );
  }, [activeUnit, closeActiveSwipe, handleRestoreRound, roundDismissedCount]);

  /** 向左滑动点击「熟·移除」：落库为 mastered_green 并从当前列表移出重排（熟词回归中再划则记为本轮已确认） */
  const handleMasterAndDismiss = useCallback(
    async (word: Word) => {
      setWords((prev) => prev.filter((w) => w.id !== word.id));
      const curKey = unitRevealKeyRef.current;
      const wasMasteredReturn = progressMap[word.id]?.colorTag === 'mastered_green';
      if (wasMasteredReturn && curKey) {
        persistedReconfirmedReturnByUnitKey[curKey] = {
          ...(persistedReconfirmedReturnByUnitKey[curKey] ?? {}),
          [word.id]: true,
        };
        persistLocalMaskStateSoon(true);
      }
      const curr = await getOrCreateWordProgress(word.id);
      const updated = await upsertWordProgress({
        ...curr,
        colorTag: 'mastered_green',
        nextReviewDate: null,
      });
      setProgressMap((prev) => ({ ...prev, [word.id]: updated }));
      showToast(
        wasMasteredReturn
          ? `已确认仍掌握「${word.spelling}」，本轮不再显示`
          : `已标熟并移出：${word.spelling}`
      );
    },
    [persistLocalMaskStateSoon, progressMap, showToast]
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
          updatedAt: Date.now(),
        };
      }
      setUnmaskedIds({});
    } else if (curKey) {
      persistedUnmaskedByUnitKey[curKey] = {
        mode: next,
        ids: {},
        overrideActive: false,
        updatedAt: Date.now(),
      };
    }
    if (effectiveGroupLock !== null) {
      commitGroupLockState(clearAllGroupMaskOverrides(effectiveGroupLock), true);
    }
    persistLocalMaskStateSoon(true);
  }, [commitGroupLockState, effectiveGroupLock, persistLocalMaskStateSoon]);

  const handleOpenGroupLockModal = useCallback(() => {
    closeActiveSwipe();
    if (visibleWords.length === 0) {
      showToast('当前列表暂无可分组单词');
      return;
    }
    const defaultX = Math.min(persistedLastGroupSize, Math.max(1, visibleWords.length));
    setGroupSizeDraft(String(defaultX));
    setGroupLockModalOpen(true);
  }, [closeActiveSwipe, showToast, visibleWords.length]);

  const handleUnlockGroupLock = useCallback(() => {
    if (!effectiveGroupLock) return;
    closeActiveSwipe();
    hapticSelection();
    const { nextState, preservedWordOrder } = unlockUnitState(effectiveGroupLock);
    // 解除锁定时严格保留常规分组当前的完整排列顺序，不主动重新排序
    setWords((prev) => {
      const byId = new Map(prev.map((w) => [w.id, w]));
      const ordered: Word[] = [];
      const seen = new Set<string>();
      for (const wid of preservedWordOrder) {
        const w = byId.get(wid);
        if (w && !seen.has(w.id)) {
          seen.add(w.id);
          ordered.push(w);
        }
      }
      for (const w of prev) {
        if (!seen.has(w.id)) {
          seen.add(w.id);
          ordered.push(w);
        }
      }
      return ordered;
    });
    commitGroupLockState(nextState, true);
    showToast('已解除分组锁定，保留当前排列顺序');
  }, [closeActiveSwipe, commitGroupLockState, effectiveGroupLock, showToast]);

  const handleToggleGroupLockPress = useCallback(() => {
    if (isGroupLocked) {
      handleUnlockGroupLock();
    } else {
      handleOpenGroupLockModal();
    }
  }, [handleOpenGroupLockModal, handleUnlockGroupLock, isGroupLocked]);

  const parsedGroupSizeDraft = useMemo(() => {
    const parsed = Number.parseInt(groupSizeDraft.trim(), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return clampGroupSize(parsed, 10);
  }, [groupSizeDraft]);

  const currentListStarredCount = useMemo(() => {
    let n = 0;
    for (const w of visibleWords) {
      if (starredMap[w.id]) n += 1;
    }
    return n;
  }, [starredMap, visibleWords]);

  const handleConfirmGroupLock = useCallback(() => {
    const size = parsedGroupSizeDraft;
    if (!size) {
      showToast('请输入大于 0 的每组单词数');
      return;
    }
    if (visibleWords.length === 0) {
      setGroupLockModalOpen(false);
      return;
    }
    hapticSuccess();
    persistedLastGroupSize = size;
    const prevStarredOrder = groupLockState?.starredGroup.orderedWordIds;
    // 仅对当前 List 剩余可见单词进行分组，不恢复、不清除此前的本轮移除记录
    const locked = createLockedUnitState(
      visibleWords.map((w) => w.id),
      size,
      starredMap,
      prevStarredOrder
    );
    commitGroupLockState(locked, true);
    setGroupLockModalOpen(false);
    const starSuffix =
      locked.starredGroup.orderedWordIds.length > 0
        ? `，已生成星标生词组（${locked.starredGroup.orderedWordIds.length} 词）`
        : '';
    showToast(`已按每 ${size} 词锁定为 ${locked.groups.length} 组${starSuffix}`);
  }, [
    commitGroupLockState,
    groupLockState?.starredGroup.orderedWordIds,
    parsedGroupSizeDraft,
    showToast,
    starredMap,
    visibleWords,
  ]);

  const handleShuffleSingleGroup = useCallback(
    (sectionId: string, groupTitle: string) => {
      if (!effectiveGroupLock) return;
      closeActiveSwipe();
      hapticSelection();
      const next = shuffleWithinGroup(effectiveGroupLock, sectionId);
      commitGroupLockState(next, true);
      showToast(`${groupTitle} 已随机打乱并遮住英文`);
    },
    [closeActiveSwipe, commitGroupLockState, effectiveGroupLock, showToast]
  );

  const handleToggleSingleGroupMask = useCallback(
    (sectionId: string, groupTitle: string) => {
      if (!effectiveGroupLock) return;
      closeActiveSwipe();
      hapticSelection();
      const { nextState, maskedNow } = toggleGroupEnglishMask(
        effectiveGroupLock,
        sectionId,
        displayModeRef.current,
        unmaskedIds
      );
      commitGroupLockState(nextState, true);
      showToast(maskedNow ? `${groupTitle} 已遮住英文` : `${groupTitle} 已显示英文`);
    },
    [closeActiveSwipe, commitGroupLockState, effectiveGroupLock, showToast, unmaskedIds]
  );

  const shuffleHomeWords = useCallback(() => {
    closeActiveSwipe();
    hapticSelection();
    if (effectiveGroupLock !== null) {
      const next = shuffleAllGroupsInPlace(effectiveGroupLock);
      commitGroupLockState(next, true);
      showToast('分组已锁定：仅在各组内随机并遮住英文');
      return;
    }
    setWords((prev) => {
      const dismissed = roundDismissedMapRef.current;
      const starred = starredMapRef.current;
      const visible: Word[] = [];
      const hidden: Word[] = [];
      for (const w of prev) {
        if (dismissed[w.id] && !starred[w.id]) hidden.push(w);
        else visible.push(w);
      }
      if (visible.length <= 1) return prev;
      for (let i = visible.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = visible[i];
        visible[i] = visible[j];
        visible[j] = tmp;
      }
      return visible.concat(hidden);
    });
    showToast('已随机打乱当前单词排序');
  }, [closeActiveSwipe, commitGroupLockState, effectiveGroupLock, showToast]);

  const listRows = useMemo<HomeListRow[]>(() => {
    if (!effectiveGroupLock) {
      return visibleWords.map((word, idx) => ({
        kind: 'word',
        rowKey: word.id,
        sectionId: null,
        word,
        indexInSection: idx,
      }));
    }
    const wordById = new Map(visibleWords.map((w) => [w.id, w]));
    const rows: HomeListRow[] = [];
    effectiveGroupLock.groups.forEach((group, gIdx) => {
      const groupWords: Word[] = [];
      for (const wid of group.wordIds) {
        const w = wordById.get(wid);
        if (w) groupWords.push(w);
      }
      if (groupWords.length === 0) return;
      rows.push({
        kind: 'group_header',
        rowKey: `hdr::${group.id}`,
        sectionId: group.id,
        isStarredGroup: false,
        title: `第 ${group.index} 组`,
        count: groupWords.length,
        isEnglishMasked: isGroupEnglishCurrentlyMasked(
          group.maskOverride,
          group.wordIds,
          displayMode,
          unmaskedIds
        ),
        isFirst: gIdx === 0 && rows.length === 0,
      });
      groupWords.forEach((word, wIdx) => {
        rows.push({
          kind: 'word',
          rowKey: `${group.id}::${word.id}`,
          sectionId: group.id,
          word,
          indexInSection: wIdx,
        });
      });
    });

    const starredWordsInList: Word[] = [];
    for (const wid of effectiveGroupLock.starredGroup.orderedWordIds) {
      const w = wordById.get(wid);
      if (w) starredWordsInList.push(w);
    }
    if (starredWordsInList.length > 0) {
      rows.push({
        kind: 'group_header',
        rowKey: `hdr::${STARRED_GROUP_ID}`,
        sectionId: STARRED_GROUP_ID,
        isStarredGroup: true,
        title: '星标生词组',
        count: starredWordsInList.length,
        isEnglishMasked: isGroupEnglishCurrentlyMasked(
          effectiveGroupLock.starredGroup.maskOverride,
          effectiveGroupLock.starredGroup.orderedWordIds,
          displayMode,
          effectiveGroupLock.starredGroup.inheritRevealedIds
        ),
        isFirst: rows.length === 0,
      });
      starredWordsInList.forEach((word, wIdx) => {
        rows.push({
          kind: 'word',
          rowKey: `${STARRED_GROUP_ID}::${word.id}`,
          sectionId: STARRED_GROUP_ID,
          word,
          indexInSection: wIdx,
        });
      });
    }
    return rows;
  }, [displayMode, effectiveGroupLock, unmaskedIds, visibleWords]);

  const activeUnitIncludesMasteredReturn = useMemo(
    () =>
      activeUnit
        ? resolveMasteredReturnMilestone({
            unitKind: activeUnit.kind,
            reviewOffset: activeUnit.reviewOffset,
            masteredReturnDays,
            isMastered: true,
          }) !== null
        : false,
    [activeUnit, masteredReturnDays]
  );

  /** 启动当前 List 闪卡（覆盖当前 List 全部可训练单词，包含本轮移除词，不含熟·移除词；不重置本轮移除状态） */
  const openCurrentListFlashcard = useCallback(() => {
    router.push({
      pathname: '/study/session',
      params: {
        mode: 'zh_to_en_flashcard',
        listId: activeUnit?.list?.id ?? '',
        wordIds:
          !activeUnit?.list?.id && words.length > 0
            ? words.map((w) => w.id).join(',')
            : '',
        includeMastered: activeUnitIncludesMasteredReturn ? '1' : '',
        unitLabel: activeUnit?.shortLabel ?? 'List 1',
      },
    });
  }, [
    activeUnit?.list?.id,
    activeUnit?.shortLabel,
    activeUnitIncludesMasteredReturn,
    router,
    words,
  ]);

  /** 启动当前 List 测验（拼写 + 选择，范围与闪卡完全一致；不重置本轮移除状态） */
  const openCurrentListQuiz = useCallback(() => {
    router.push({
      pathname: '/study/quiz',
      params: {
        listId: activeUnit?.list?.id ?? '',
        wordIds:
          !activeUnit?.list?.id && words.length > 0
            ? words.map((w) => w.id).join(',')
            : '',
        includeMastered: activeUnitIncludesMasteredReturn ? '1' : '',
      },
    });
  }, [activeUnit?.list?.id, activeUnitIncludesMasteredReturn, router, words]);

  const toolActionOptions = useMemo<CapsuleExpandOption[]>(
    () => [
      {
        id: 'flashcard',
        label: '闪卡',
        icon: 'layers',
        onPress: openCurrentListFlashcard,
      },
      {
        id: 'quiz',
        label: '测验',
        icon: 'edit-3',
        onPress: openCurrentListQuiz,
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
      {
        id: 'group_lock',
        label: isGroupLocked ? '解除锁定' : '分组锁定',
        icon: isGroupLocked ? 'lock' : 'unlock',
        active: isGroupLocked,
        onPress: handleToggleGroupLockPress,
      },
    ],
    [
      activeUnit?.list?.id,
      cycleDisplayMode,
      displayMode,
      handleToggleGroupLockPress,
      isGroupLocked,
      nextMaskLabel,
      openCurrentListFlashcard,
      openCurrentListQuiz,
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

      {/* ================= 分组锁定轻提示栏 / 未锁定时显示当前 List 本轮剩余训练数量 ================= */}
      {effectiveGroupLock ? (
        <View
          style={[
            styles.groupLockBanner,
            {
              backgroundColor: theme.card,
              borderColor: theme.cardBorder,
            },
          ]}
        >
          <View style={styles.groupLockBannerLeft}>
            <LineIcon name="lock" size={13} color={theme.accent} />
            <Text style={[styles.groupLockBannerText, { color: theme.textPrimary }]} numberOfLines={1}>
              分组锁定 · 每组 {effectiveGroupLock.groupSize} 词 · 共 {effectiveGroupLock.groups.length} 组
              {effectiveGroupLock.starredGroup.orderedWordIds.length > 0
                ? ` · ★ ${effectiveGroupLock.starredGroup.orderedWordIds.length} 生词`
                : ''}
            </Text>
          </View>
          <Pressable
            hitSlop={6}
            onPress={handleUnlockGroupLock}
            style={({ pressed }) => [
              styles.groupLockUnlockBtn,
              {
                backgroundColor: theme.sunken,
                opacity: pressed ? 0.75 : 1,
              },
            ]}
          >
            <LineIcon name="unlock" size={12} color={theme.textSecondary} />
            <Text style={[styles.groupLockUnlockText, { color: theme.textSecondary }]}>解除</Text>
          </Pressable>
        </View>
      ) : activeUnit && totalCount > 0 ? (
        <View style={styles.roundCountRow}>
          <View
            style={[
              styles.roundCountPill,
              {
                backgroundColor: theme.sunken,
                borderColor: theme.cardBorder,
              },
            ]}
          >
            <Text style={[styles.roundCountText, { color: theme.textSecondary }]}>
              {activeUnit.shortLabel} ·{' '}
            </Text>
            <Text
              style={[
                styles.roundCountText,
                {
                  color: roundRemainingCount < totalCount ? theme.accent : theme.textPrimary,
                  fontWeight: '700',
                },
              ]}
            >
              {roundRemainingCount}/{totalCount}
            </Text>
          </View>

          {roundDismissedCount > 0 ? (
            <Pressable
              accessibilityLabel="一键全现"
              hitSlop={6}
              onPress={handleRequestRestoreAllRound}
              style={({ pressed }) => [
                styles.roundRestoreAllBtn,
                {
                  backgroundColor: theme.mint,
                  borderColor: theme.accent,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <LineIcon name="eye" size={12.5} color={theme.onMint} />
              <Text style={[styles.roundRestoreAllText, { color: theme.onMint }]} numberOfLines={1}>
                一键全现
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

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
      ) : roundCleared ? (
        <View style={styles.roundEmptyWrap}>
          <View style={styles.roundQuickRow}>
            <Pressable
              accessibilityLabel="恢复本组"
              onPress={() => void handleRestoreRound()}
              style={({ pressed }) => [
                styles.roundQuickBtn,
                {
                  backgroundColor: theme.mint,
                  borderColor: theme.accent,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              <LineIcon name="rotate-ccw" size={15} color={theme.onMint} />
              <Text style={[styles.roundQuickBtnText, { color: theme.onMint }]} numberOfLines={1}>
                恢复本组
              </Text>
            </Pressable>

            <Pressable
              accessibilityLabel="闪卡"
              onPress={() => {
                hapticSelection();
                openCurrentListFlashcard();
              }}
              style={({ pressed }) => [
                styles.roundQuickBtn,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              <LineIcon name="layers" size={15} color={theme.accent} />
              <Text style={[styles.roundQuickBtnText, { color: theme.textPrimary }]} numberOfLines={1}>
                闪卡
              </Text>
            </Pressable>

            <Pressable
              accessibilityLabel="测验"
              onPress={() => {
                hapticSelection();
                openCurrentListQuiz();
              }}
              style={({ pressed }) => [
                styles.roundQuickBtn,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              <LineIcon name="edit-3" size={15} color={theme.accent} />
              <Text style={[styles.roundQuickBtnText, { color: theme.textPrimary }]} numberOfLines={1}>
                测验
              </Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <FlatList<HomeListRow>
          ref={flatListRef}
          data={listRows}
          extraData={{
            progressMap,
            revealedIds,
            unmaskedIds,
            displayMode,
            customMeanings,
            starredMap,
            roundDismissedMap,
            effectiveGroupLock,
            masteredReturnDays,
          }}
          onContentSizeChange={() => {
            if (!focused.current) return;
            const y = persistedScrollOffsetByUnitKey[unitRevealKey] ?? 0;
            if (y > 0) flatListRef.current?.scrollToOffset({ offset: y, animated: false });
          }}
          keyExtractor={(item) => item.rowKey}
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
          renderItem={({ item }) => {
            if (item.kind === 'group_header') {
              return (
                <View style={styles.groupHeaderWrap}>
                  {!item.isFirst ? (
                    <View
                      style={[
                        styles.groupDivider,
                        {
                          backgroundColor: item.isStarredGroup
                            ? theme.swipeStar + '55'
                            : theme.divider,
                        },
                      ]}
                    />
                  ) : null}
                  <View style={styles.groupHeaderRow}>
                    <View style={styles.groupHeaderLeft}>
                      {item.isStarredGroup ? (
                        <LineIcon name="star" size={14} color={theme.swipeStar} filled />
                      ) : (
                        <View style={[styles.groupDot, { backgroundColor: theme.accent }]} />
                      )}
                      <Text
                        style={[
                          styles.groupHeaderTitle,
                          {
                            color: item.isStarredGroup ? theme.textPrimary : theme.textPrimary,
                          },
                        ]}
                      >
                        {item.title}
                      </Text>
                      <View
                        style={[
                          styles.groupCountPill,
                          {
                            backgroundColor: item.isStarredGroup
                              ? theme.swipeStar + '24'
                              : theme.sunken,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.groupCountText,
                            {
                              color: item.isStarredGroup ? theme.swipeStar : theme.textSecondary,
                            },
                          ]}
                        >
                          {item.count} 词
                        </Text>
                      </View>
                    </View>

                    <View style={styles.groupHeaderActions}>
                      <Pressable
                        hitSlop={4}
                        onPress={() => handleToggleSingleGroupMask(item.sectionId, item.title)}
                        style={({ pressed }) => [
                          styles.groupActionPill,
                          {
                            backgroundColor: item.isEnglishMasked ? theme.mint : theme.card,
                            borderColor: item.isEnglishMasked ? theme.accent : theme.cardBorder,
                            opacity: pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <LineIcon
                          name={item.isEnglishMasked ? 'eye' : 'eye-off'}
                          size={12}
                          color={item.isEnglishMasked ? theme.onMint : theme.textSecondary}
                        />
                        <Text
                          style={[
                            styles.groupActionText,
                            {
                              color: item.isEnglishMasked ? theme.onMint : theme.textSecondary,
                            },
                          ]}
                        >
                          {item.isEnglishMasked ? '显英文' : '遮英文'}
                        </Text>
                      </Pressable>

                      <Pressable
                        hitSlop={4}
                        onPress={() => handleShuffleSingleGroup(item.sectionId, item.title)}
                        style={({ pressed }) => [
                          styles.groupActionPill,
                          {
                            backgroundColor: theme.card,
                            borderColor: theme.cardBorder,
                            opacity: pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <LineIcon name="shuffle" size={12} color={theme.accent} />
                        <Text style={[styles.groupActionText, { color: theme.accent }]}>随机</Text>
                      </Pressable>
                    </View>
                  </View>
                </View>
              );
            }

            const rowDisplay =
              effectiveGroupLock && item.sectionId
                ? resolveSectionRowDisplay(
                    effectiveGroupLock,
                    item.sectionId,
                    item.word.id,
                    displayMode,
                    unmaskedIds
                  )
                : {
                    displayMode,
                    isRevealed: Boolean(unmaskedIds[item.word.id]),
                  };

            return (
              <TantanWordRow
                index={item.indexInSection}
                word={item.word}
                progress={progressMap[item.word.id]}
                displayMode={rowDisplay.displayMode}
                isRevealed={rowDisplay.isRevealed}
                isStarred={Boolean(starredMap[item.word.id])}
                swipeKey={item.rowKey}
                accent={settings.accent}
                customMeaning={customMeanings[item.word.id]}
                theme={theme}
                fontScale={settings.fontScale}
                onRevealOnly={(wordId) => handleRevealInSection(item.sectionId, wordId)}
                onPlayOnly={handlePlayOnly}
                onWordTap={(w) => void handleWordTap(w)}
                onLongPress={handleLongPress}
                onIncrementUnfamiliar={(w) => void handleIncrementUnfamiliar(w)}
                onDecrementUnfamiliar={(w) => void handleDecrementUnfamiliar(w)}
                onEditMeaning={handleEditMeaning}
                onToggleNotebook={(w) => void handleToggleNotebook(w)}
                onToggleStar={(w) => void handleToggleStar(w)}
                allowRoundDismiss={
                  !isGroupLocked &&
                  item.sectionId !== STARRED_GROUP_ID &&
                  !starredMap[item.word.id]
                }
                onRoundDismiss={(w) => void handleRoundDismiss(w)}
                onMasterAndDismiss={(w) => void handleMasterAndDismiss(w)}
                returnedMilestoneDay={
                  activeUnit
                    ? resolveMasteredReturnMilestone({
                        unitKind: activeUnit.kind,
                        reviewOffset: activeUnit.reviewOffset,
                        masteredReturnDays,
                        isMastered: progressMap[item.word.id]?.colorTag === 'mastered_green',
                      })
                    : null
                }
                onSwipeActive={handleSwipeActive}
              />
            );
          }}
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

      {/* ================= 开启分组锁定弹窗（输入 X 为一组，实时预览分组） ================= */}
      <Modal
        visible={groupLockModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setGroupLockModalOpen(false)}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.modalBackdrop}
        >
          <Pressable
            style={styles.modalBackdropHit}
            onPress={() => setGroupLockModalOpen(false)}
          />
          <View
            style={[
              styles.lockModalCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
              },
            ]}
          >
            <View style={styles.lockModalHeader}>
              <View style={[styles.lockModalIconBox, { backgroundColor: theme.mint }]}>
                <LineIcon name="lock" size={16} color={theme.onMint} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.lockModalTitle, { color: theme.textPrimary }]}>
                  开启分组锁定
                </Text>
                <Text style={[styles.lockModalSub, { color: theme.textSecondary }]}>
                  按当前排列顺序，每 X 个单词锁定为一组；各组独立随机并自动遮住英文默写
                </Text>
              </View>
            </View>

            <View style={styles.lockPresetRow}>
              {GROUP_SIZE_PRESETS.map((preset) => {
                const active = parsedGroupSizeDraft === preset;
                return (
                  <Pressable
                    key={preset}
                    onPress={() => {
                      hapticSelection();
                      setGroupSizeDraft(String(preset));
                    }}
                    style={[
                      styles.lockPresetChip,
                      {
                        backgroundColor: active ? theme.mint : theme.sunken,
                        borderColor: active ? theme.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.lockPresetText,
                        { color: active ? theme.onMint : theme.textSecondary },
                      ]}
                    >
                      {preset} 词
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.lockInputRow}>
              <Text style={[styles.lockInputLabel, { color: theme.textSecondary }]}>每组</Text>
              <TextInput
                value={groupSizeDraft}
                onChangeText={(txt) => setGroupSizeDraft(txt.replace(/[^0-9]/g, ''))}
                keyboardType="number-pad"
                returnKeyType="done"
                maxLength={3}
                selectTextOnFocus
                onSubmitEditing={handleConfirmGroupLock}
                placeholder="10"
                placeholderTextColor={theme.textTertiary}
                style={[
                  styles.lockInput,
                  {
                    backgroundColor: theme.sunken,
                    borderColor: theme.cardBorder,
                    color: theme.textPrimary,
                  },
                ]}
              />
              <Text style={[styles.lockInputLabel, { color: theme.textSecondary }]}>个单词为一组</Text>
            </View>

            <View style={[styles.lockPreviewBox, { backgroundColor: theme.sunken }]}>
              <Text style={[styles.lockPreviewText, { color: theme.textPrimary }]}>
                {parsedGroupSizeDraft
                  ? `当前共 ${visibleWords.length} 词，将划分为 ${formatGroupPartitionPreview(visibleWords.length, parsedGroupSizeDraft).summary}`
                  : '请输入大于 0 的数字'}
              </Text>
              {currentListStarredCount > 0 ? (
                <Text style={[styles.lockPreviewStar, { color: theme.swipeStar }]}>
                  ★ 另将在末尾自动生成「星标生词组」（{currentListStarredCount} 词）
                </Text>
              ) : (
                <Text style={[styles.lockPreviewHint, { color: theme.textTertiary }]}>
                  右滑单词点亮 ☆ 星标后，末尾将自动生成独立训练的「★ 星标生词组」
                </Text>
              )}
            </View>

            <View style={styles.lockModalFooter}>
              <Pressable
                onPress={() => setGroupLockModalOpen(false)}
                style={[styles.lockModalBtn, { backgroundColor: theme.sunken }]}
              >
                <Text style={[styles.lockModalBtnText, { color: theme.textSecondary }]}>取消</Text>
              </Pressable>
              <Pressable
                onPress={handleConfirmGroupLock}
                style={[
                  styles.lockModalBtn,
                  {
                    backgroundColor: parsedGroupSizeDraft ? theme.accent : theme.sunken,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.lockModalBtnText,
                    { color: parsedGroupSizeDraft ? theme.onAccent : theme.textTertiary },
                  ]}
                >
                  确认锁定
                </Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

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
  roundCountRow: {
    paddingHorizontal: 20,
    paddingBottom: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  roundCountPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  roundCountText: {
    fontSize: 12,
    fontWeight: '600',
  },
  roundRestoreAllBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  roundRestoreAllText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  roundEmptyWrap: {
    flex: 1,
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  roundQuickRow: {
    width: '100%',
    maxWidth: 420,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  roundQuickBtn: {
    flex: 1,
    height: 44,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  roundQuickBtnText: {
    fontSize: 13.5,
    fontWeight: '700',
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
  groupLockBanner: {
    marginHorizontal: 20,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  groupLockBannerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  groupLockBannerText: {
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
  },
  groupLockUnlockBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  groupLockUnlockText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  groupHeaderWrap: {
    marginHorizontal: 20,
    marginBottom: 8,
  },
  groupDivider: {
    height: StyleSheet.hairlineWidth,
    marginTop: 8,
    marginBottom: 10,
  },
  groupHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingVertical: 2,
  },
  groupHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  groupDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  groupHeaderTitle: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  groupCountPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  groupCountText: {
    fontSize: 11,
    fontWeight: '700',
  },
  groupHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  groupActionPill: {
    height: 26,
    paddingHorizontal: 9,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  groupActionText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.48)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  modalBackdropHit: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  lockModalCard: {
    width: '100%',
    maxWidth: 380,
    borderRadius: radius.lg,
    borderWidth: 1,
    padding: 18,
    gap: 14,
  },
  lockModalHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  lockModalIconBox: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  lockModalTitle: {
    fontSize: 16,
    fontWeight: '800',
  },
  lockModalSub: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 3,
  },
  lockPresetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  lockPresetChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  lockPresetText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  lockInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  lockInputLabel: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  lockInput: {
    width: 78,
    height: 38,
    borderRadius: radius.md,
    borderWidth: 1,
    textAlign: 'center',
    fontSize: 16,
    fontWeight: '800',
    paddingVertical: 0,
  },
  lockPreviewBox: {
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4,
  },
  lockPreviewText: {
    fontSize: 12.5,
    fontWeight: '600',
    lineHeight: 18,
  },
  lockPreviewStar: {
    fontSize: 12,
    fontWeight: '700',
    lineHeight: 17,
  },
  lockPreviewHint: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  lockModalFooter: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 2,
  },
  lockModalBtn: {
    flex: 1,
    height: 40,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  lockModalBtnText: {
    fontSize: 14,
    fontWeight: '700',
  },
});
