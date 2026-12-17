/**
 * src/core/scheduler/flexiblePlanRepository.ts
 * --------------------------------------------------------
 * 弹性学习计划的事务持久化仓库、一次性幂等迁移器与统一写命令层。
 *
 * 铁律：
 *   - 仅使用现有核心表 `plugin_kv`（plugin_id = 'core-study', prefix = 'plan_v2/'）与 `study_lists`；
 *   - 每次写入（计划事实 + study_lists 兼容字段 + home_revealed_progress_v1 + sync_oplog）
 *     都在单一 `withExclusiveTransaction` 内原子提交或整体回滚，绝不嵌套事务；
 *   - 首页打卡与学习会话完成共用同一个 `completeStudyUnit` 命令入口；
 *   - `appendNextList` 在事务内重读并校验 `expectedListId`，天然免疫双击与过期候选。
 */

import type { SQLiteDatabase } from 'expo-sqlite';

import type { StudyList } from '../contracts/types';
import {
  getByPrefix,
  getByPrefixInTxn,
  getInTxn,
  setInTxn,
} from '../database/PluginKVStore';
import {
  markReviewStageCompletedInTxn,
  markStudyListFirstStudiedInTxn,
} from '../database/repositories';
import { getDeviceId, nowMs, withExclusiveTransaction } from '../database/schema';
import {
  HOME_PROGRESS_KEY,
  HOME_PROGRESS_PLUGIN_ID,
  mergeHomeRevealedProgressSnapshot,
  type HomeRevealedProgressSnapshot,
} from '../sync/WebDavSyncEngine';
import { isDateKey } from './EbbinghausScheduler';
import {
  collectRevealedForUnit,
  getPlannedUnitIdsForDay,
  isPlannedUnitChecked,
  resolveBookCompletedDayDates,
} from './bookPlanCalendar';
import {
  DEFAULT_PLAN_ROUND_ID,
  PLAN_V2_MIGRATION_VERSION,
  PLAN_V2_PLUGIN_ID,
  PLAN_V2_PREFIX,
  appendFactId,
  buildDayPlan,
  canWithdrawAppend,
  computeFlexibleActiveDay,
  hydrateBookPlanStateFromKv,
  mergeUnitProgressFact,
  newUnitId,
  parsePlanV2Key,
  planAppendKey,
  planBookPrefix,
  planCheckInKey,
  planDaySheetKey,
  planFirstStudyKey,
  planMetaKey,
  planReviewKey,
  planUnitProgressKey,
  previewAppend,
  reconcileBookPlanState,
  reviewFactId,
  reviewUnitId,
  sanitizeIntervals,
  scheduleVersionFromIntervals,
  sortStudyLists,
  type AppendPreview,
  type BookPlanMetaFact,
  type BookPlanState,
  type BuiltDayPlan,
  type DayCheckInFact,
  type DayMandatorySheet,
  type FirstStudyCompletionFact,
  type PlanAppendFact,
  type PlanCompletionSource,
  type PlanUnit,
  type ReviewCompletionFact,
  type ReviewTaskRef,
  type UnitRevealProgressFact,
} from './flexiblePlan';

// ==========================================================
// 1. 内部事务读/迁移辅助
// ==========================================================

async function readBookPlanStateInTxn(
  txn: SQLiteDatabase,
  bookId: string,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): Promise<BookPlanState> {
  const prefix = planBookPrefix(bookId, roundId);
  const raw = await getByPrefixInTxn<unknown>(txn, PLAN_V2_PLUGIN_ID, prefix);
  return hydrateBookPlanStateFromKv(bookId, raw, roundId);
}

function hasAnyRevealedWord(map: Readonly<Record<string, boolean>> | undefined): boolean {
  if (!map) return false;
  for (const v of Object.values(map)) {
    if (v === true) return true;
  }
  return false;
}

function collectLegacyRevealedForUnitId(
  revealedByUnitKey: Readonly<Record<string, Record<string, boolean>>> | undefined,
  unitId: string
): Record<string, boolean> {
  if (!revealedByUnitKey) return {};
  return collectRevealedForUnit(revealedByUnitKey, `legacy:${unitId}`, unitId);
}

/**
 * 幂等单书旧数据迁移（Phase C1）：
 * - 在同一独占事务内完成全部事实落盘，最后写 meta 标记；
 * - 严格证据门槛：仅有 firstStudiedDate 或部分揭词绝不编造首学完成或打卡日期；
 * - 未完成进度全部迁移至 `plan_v2/.../progress/<unitId>`，保留原 home_revealed_progress_v1 不破坏兼容；
 * - 已有 plan_v2 事实的条目绝不覆盖。
 */
async function migrateLegacyBookPlanInTxn(params: {
  txn: SQLiteDatabase;
  bookId: string;
  lists: readonly StudyList[];
  reviewIntervals: readonly number[];
  todayKey: string;
  deviceId: string;
  stamp: number;
  roundId?: string;
}): Promise<{ state: BookPlanState; migrated: boolean }> {
  const {
    txn,
    bookId,
    lists,
    reviewIntervals,
    todayKey,
    deviceId,
    stamp,
    roundId = DEFAULT_PLAN_ROUND_ID,
  } = params;

  const state = await readBookPlanStateInTxn(txn, bookId, roundId);
  if (
    state.meta?.migratedFromLegacyV1 === true &&
    state.meta.migrationVersion >= PLAN_V2_MIGRATION_VERSION
  ) {
    return { state, migrated: false };
  }

  const sortedLists = sortStudyLists(lists);
  const listsById = new Map<string, StudyList>();
  for (const l of sortedLists) listsById.set(l.id, l);
  const intervals = sanitizeIntervals(reviewIntervals);
  const storedHome = await getInTxn<HomeRevealedProgressSnapshot>(
    txn,
    HOME_PROGRESS_PLUGIN_ID,
    HOME_PROGRESS_KEY
  );

  const hasExistingV2History =
    Object.keys(state.firstStudyCompletions).length > 0 ||
    Object.keys(state.checkIns).length > 0 ||
    Object.keys(state.daySheets).length > 0 ||
    Object.keys(state.appends).length > 0 ||
    Object.keys(state.unitProgress).length > 0;

  const checkedUnitIds = storedHome?.checkedUnitIds ?? {};
  const revealedByUnitKey = storedHome?.revealedByUnitKey ?? {};
  const savedLegacyDayDates = storedHome?.dayCheckInDatesByBookId?.[bookId] ?? null;

  const hasLegacyDataForBook =
    Boolean(savedLegacyDayDates && Object.keys(savedLegacyDayDates).length > 0) ||
    sortedLists.some(
      (l) =>
        checkedUnitIds[newUnitId(l.id)] === true ||
        l.completedReviewStages.length > 0 ||
        hasAnyRevealedWord(collectLegacyRevealedForUnitId(revealedByUnitKey, newUnitId(l.id))) ||
        Array.from({ length: Math.max(intervals.length, 6) }, (_, st) => reviewUnitId(l.id, st)).some(
          (ruid) =>
            checkedUnitIds[ruid] === true ||
            hasAnyRevealedWord(collectLegacyRevealedForUnitId(revealedByUnitKey, ruid))
        )
    );

  // 空白新设备在首轮云端拉取前若本地无任何旧数据或新历史，不提前写入空 meta/空清单污染 sync_oplog
  if (!hasExistingV2History && !hasLegacyDataForBook) {
    return { state, migrated: false };
  }

  // 仅当本词书尚无新版本历史时，才按严格证据从旧固定排期迁入历史 Day/完成事实
  if (!hasExistingV2History && sortedLists.length > 0) {
    const maxOffset = intervals.length > 0 ? intervals[intervals.length - 1] : 0;
    const maxDays = Math.max(1, sortedLists.length + maxOffset);

    // 校验哪些历史 Day 具有明确完成证据（已确认的 dayCheckInDates 或该日全部计划单元均显式打卡）
    const legacyResolved = resolveBookCompletedDayDates({
      lists: sortedLists,
      reviewIntervals: intervals,
      savedCompletedDayDates: savedLegacyDayDates,
      checkedUnitIds,
      revealedByUnitKey,
      todayKey,
    });

    // 额外校验：resolveBookCompletedDayDates 的旧 Day 1 兜底可能仅凭 firstStudiedDate 推断，
    // 按 C1 #2 要求，若没有任何显式打卡证据（无 savedLegacyDayDates 且无 checkedUnitIds 且 Day2 未打卡），不编造 Day 1 完成！
    const confirmedDayDates: Record<string, string> = {};
    for (let dayIdx = 0; dayIdx < maxDays; dayIdx += 1) {
      const dayNum = dayIdx + 1;
      const dayKey = String(dayNum);
      const savedDate =
        savedLegacyDayDates && isDateKey(savedLegacyDayDates[dayKey]) && savedLegacyDayDates[dayKey] <= todayKey
          ? savedLegacyDayDates[dayKey]
          : null;
      const planned = getPlannedUnitIdsForDay(sortedLists, intervals, dayIdx);
      const allExplicitlyChecked =
        planned.length > 0 &&
        planned.every((uid) => isPlannedUnitChecked(uid, listsById, checkedUnitIds));

      // 历史 Day 1 特殊兼容：仅当 Day 2 的新学单元已有明确打卡（checkedUnitIds）且 Day 1 有揭词，说明用户在引入 checkedUnitIds 前已学完 Day 1
      const day2Checked =
        dayIdx === 0 &&
        sortedLists[1] !== undefined &&
        checkedUnitIds[newUnitId(sortedLists[1].id)] === true &&
        hasAnyRevealedWord(collectLegacyRevealedForUnitId(revealedByUnitKey, newUnitId(sortedLists[0].id)));

      if (savedDate) {
        confirmedDayDates[dayKey] = savedDate;
      } else if (allExplicitlyChecked || day2Checked) {
        confirmedDayDates[dayKey] = legacyResolved.completedDayDates[dayKey] ?? todayKey;
      }
    }

    // 逐日还原历史必做清单、首学完成、复习完成与整日打卡
    for (let dayIdx = 0; dayIdx < maxDays; dayIdx += 1) {
      const dayNum = dayIdx + 1;
      const dayKey = String(dayNum);
      const dayDoneDate = confirmedDayDates[dayKey] ?? null;

      const newList = dayIdx < sortedLists.length ? sortedLists[dayIdx] : null;
      const mandatoryNewListIds: string[] = newList ? [newList.id] : [];
      const mandatoryReviews: ReviewTaskRef[] = [];
      for (let stage = 0; stage < intervals.length; stage += 1) {
        const offset = intervals[stage];
        const srcIdx = dayIdx - offset;
        if (srcIdx >= 0 && srcIdx < sortedLists.length) {
          const srcList = sortedLists[srcIdx];
          mandatoryReviews.push({
            listId: srcList.id,
            stage,
            offset,
            dueDay: dayNum,
            unitId: reviewUnitId(srcList.id, stage),
          });
        }
      }

      const anyUnitExplicitlyChecked =
        (newList !== null && checkedUnitIds[newUnitId(newList.id)] === true) ||
        mandatoryReviews.some((r) => isPlannedUnitChecked(r.unitId, listsById, checkedUnitIds));

      if (!dayDoneDate && !anyUnitExplicitlyChecked) {
        continue;
      }

      // 落盘该 Day 的必做清单
      if (!state.daySheets[dayKey] && (mandatoryNewListIds.length > 0 || mandatoryReviews.length > 0)) {
        const sheet: DayMandatorySheet = {
          bookId,
          roundId,
          day: dayNum,
          mandatoryNewListIds,
          mandatoryReviews,
          quota: 1,
          scheduleVersion: scheduleVersionFromIntervals(intervals),
          createdAt: stamp,
          updatedAt: stamp,
          deviceId,
        };
        state.daySheets[dayKey] = sheet;
        await setInTxn(txn, PLAN_V2_PLUGIN_ID, planDaySheetKey(bookId, dayNum, roundId), sheet, {
          deviceId,
          updatedAt: stamp,
        });
      }

      // 迁移有明确完成证据的首学完成（整日已确认打卡 OR 显式 checkedUnitIds['new_<listId>']）
      if (newList) {
        const explicitNewChecked = checkedUnitIds[newUnitId(newList.id)] === true;
        if ((dayDoneDate !== null || explicitNewChecked) && !state.firstStudyCompletions[newList.id]) {
          const inferredDate =
            dayDoneDate ??
            (newList.firstStudiedDate && isDateKey(newList.firstStudiedDate) && newList.firstStudiedDate <= todayKey
              ? newList.firstStudiedDate
              : todayKey);
          const fact: FirstStudyCompletionFact = {
            bookId,
            roundId,
            listId: newList.id,
            completedDay: dayNum,
            completedDate: inferredDate,
            completedAt: stamp,
            source: 'migration',
            intervalsSnapshot: intervals,
            deviceId,
          };
          state.firstStudyCompletions[newList.id] = fact;
          await setInTxn(
            txn,
            PLAN_V2_PLUGIN_ID,
            planFirstStudyKey(bookId, newList.id, roundId),
            fact,
            { deviceId, updatedAt: stamp }
          );
        }
      }

      // 迁移有明确完成证据的复习阶段
      for (const rev of mandatoryReviews) {
        const revChecked =
          dayDoneDate !== null || isPlannedUnitChecked(rev.unitId, listsById, checkedUnitIds);
        const rfId = reviewFactId(rev.listId, rev.stage);
        if (revChecked && !state.reviewCompletions[rfId]) {
          const fact: ReviewCompletionFact = {
            bookId,
            roundId,
            listId: rev.listId,
            stage: rev.stage,
            offset: rev.offset,
            dueDay: rev.dueDay,
            completedDay: dayNum,
            completedDate: dayDoneDate ?? todayKey,
            completedAt: stamp,
            source: 'migration',
            deviceId,
          };
          state.reviewCompletions[rfId] = fact;
          await setInTxn(
            txn,
            PLAN_V2_PLUGIN_ID,
            planReviewKey(bookId, rev.listId, rev.stage, roundId),
            fact,
            { deviceId, updatedAt: stamp }
          );
        }
      }

      // 仅对明确完成整日打卡的 Day 写入 DayCheckInFact
      if (dayDoneDate && !state.checkIns[dayKey]) {
        const ci: DayCheckInFact = {
          bookId,
          roundId,
          day: dayNum,
          completedDate: dayDoneDate,
          completedAt: stamp,
          deviceId,
        };
        state.checkIns[dayKey] = ci;
        await setInTxn(txn, PLAN_V2_PLUGIN_ID, planCheckInKey(bookId, dayNum, roundId), ci, {
          deviceId,
          updatedAt: stamp,
        });
      }
    }
  }

  // 迁移本词书所有已有揭开进度（含半组进度，不编造完成日期、跨天永不丢失、不受 45 键裁剪影响）
  for (const list of sortedLists) {
    const newUid = newUnitId(list.id);
    const legacyNewRev = collectLegacyRevealedForUnitId(revealedByUnitKey, newUid);
    if (hasAnyRevealedWord(legacyNewRev)) {
      const merged = mergeUnitProgressFact(state.unitProgress[newUid], {
        bookId,
        roundId,
        unitId: newUid,
        revealedWordIds: legacyNewRev,
        startedAt: stamp,
        updatedAt: stamp,
        deviceId,
      });
      if (merged) {
        state.unitProgress[newUid] = merged;
        await setInTxn(txn, PLAN_V2_PLUGIN_ID, planUnitProgressKey(bookId, newUid, roundId), merged, {
          deviceId,
          updatedAt: stamp,
        });
      }
    }
    for (let stage = 0; stage < Math.max(intervals.length, 6); stage += 1) {
      const revUid = reviewUnitId(list.id, stage);
      const legacyRev = collectLegacyRevealedForUnitId(revealedByUnitKey, revUid);
      if (hasAnyRevealedWord(legacyRev)) {
        const merged = mergeUnitProgressFact(state.unitProgress[revUid], {
          bookId,
          roundId,
          unitId: revUid,
          revealedWordIds: legacyRev,
          startedAt: stamp,
          updatedAt: stamp,
          deviceId,
        });
        if (merged) {
          state.unitProgress[revUid] = merged;
          await setInTxn(txn, PLAN_V2_PLUGIN_ID, planUnitProgressKey(bookId, revUid, roundId), merged, {
            deviceId,
            updatedAt: stamp,
          });
        }
      }
    }
  }

  // 所有迁移事实在同一事务内写完后，再写入迁移完成标记（保证崩溃原子性与幂等性）
  const meta: BookPlanMetaFact = {
    bookId,
    roundId,
    migratedFromLegacyV1: true,
    migrationVersion: PLAN_V2_MIGRATION_VERSION,
    migratedAt: stamp,
    updatedAt: stamp,
    deviceId,
  };
  state.meta = meta;
  await setInTxn(txn, PLAN_V2_PLUGIN_ID, planMetaKey(bookId, roundId), meta, {
    deviceId,
    updatedAt: stamp,
  });

  return { state, migrated: true };
}

/** 将 reconcile 发现的冲突修正与自动推导的整日打卡在同一事务内落盘 */
async function persistReconciliationInTxn(params: {
  txn: SQLiteDatabase;
  state: BookPlanState;
  lists: readonly StudyList[];
  reviewIntervals: readonly number[];
  dailyNewListQuota: number;
  deviceId: string;
  stamp: number;
}): Promise<BookPlanState> {
  const { txn, state, lists, reviewIntervals, dailyNewListQuota, deviceId, stamp } = params;
  const reconciled = reconcileBookPlanState({
    state,
    lists,
    activeReviewIntervals: reviewIntervals,
    dailyNewListQuota,
    deviceId,
  });

  for (const day of reconciled.updatedSheetDays) {
    const sheet = reconciled.state.daySheets[String(day)];
    if (!sheet) continue;
    const updatedSheet: DayMandatorySheet = { ...sheet, updatedAt: stamp };
    reconciled.state.daySheets[String(day)] = updatedSheet;
    await setInTxn(
      txn,
      PLAN_V2_PLUGIN_ID,
      planDaySheetKey(state.bookId, day, state.roundId),
      updatedSheet,
      { deviceId, updatedAt: stamp }
    );
  }

  if (reconciled.derivedCheckInDays.length > 0) {
    const storedHome = await getInTxn<HomeRevealedProgressSnapshot>(
      txn,
      HOME_PROGRESS_PLUGIN_ID,
      HOME_PROGRESS_KEY
    );
    const patchBookDays: Record<string, string> = {};
    const patchCheckedDates: Record<string, boolean> = {};
    for (const day of reconciled.derivedCheckInDays) {
      const ci = reconciled.state.checkIns[String(day)];
      if (!ci) continue;
      await setInTxn(
        txn,
        PLAN_V2_PLUGIN_ID,
        planCheckInKey(state.bookId, day, state.roundId),
        ci,
        { deviceId, updatedAt: stamp }
      );
      patchBookDays[String(day)] = ci.completedDate;
      patchCheckedDates[ci.completedDate] = true;
    }
    const nextHome = mergeHomeRevealedProgressSnapshot(storedHome, {
      revealedByUnitKey: {},
      checkedUnitIds: {},
      checkedDates: patchCheckedDates,
      dayCheckInDatesByBookId: { [state.bookId]: patchBookDays },
      updatedAt: stamp,
    });
    await setInTxn(txn, HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY, nextHome, {
      deviceId,
      updatedAt: stamp,
    });
  }

  return reconciled.state;
}

// ==========================================================
// 2. 对外公开查询与原子命令接口
// ==========================================================

export interface LoadBookPlanParams {
  bookId: string;
  lists: readonly StudyList[];
  reviewIntervals: readonly number[];
  dailyNewListQuota: number;
  todayKey: string;
  /** true 时在实际进入活动 Day 且必做清单尚未落盘时写入该 Day 的必做清单；只读浏览页传 false */
  activateTodayIfNeeded?: boolean;
  roundId?: string;
}

export interface LoadedBookPlan {
  state: BookPlanState;
  activeDay: number;
  todayPlan: BuiltDayPlan;
  completedDayDates: Record<string, string>;
  migrated: boolean;
}

/** 加载（并在首次自动幂等迁移）指定词书的弹性计划状态，计算活动 Day 与今日任务 */
export async function loadOrMigrateBookPlan(
  params: LoadBookPlanParams
): Promise<LoadedBookPlan> {
  const {
    bookId,
    lists,
    reviewIntervals,
    dailyNewListQuota,
    todayKey,
    activateTodayIfNeeded = false,
    roundId = DEFAULT_PLAN_ROUND_ID,
  } = params;

  const deviceId = await getDeviceId();
  const stamp = nowMs();

  return withExclusiveTransaction<LoadedBookPlan>(async (txn) => {
    const mig = await migrateLegacyBookPlanInTxn({
      txn,
      bookId,
      lists,
      reviewIntervals,
      todayKey,
      deviceId,
      stamp,
      roundId,
    });

    const reconciledState = await persistReconciliationInTxn({
      txn,
      state: mig.state,
      lists,
      reviewIntervals,
      dailyNewListQuota,
      deviceId,
      stamp,
    });

    const { activeDay } = computeFlexibleActiveDay({
      state: reconciledState,
      lists,
      activeReviewIntervals: reviewIntervals,
      dailyNewListQuota,
      todayKey,
    });

    let todayPlan = buildDayPlan({
      state: reconciledState,
      lists,
      day: activeDay,
      activeDay,
      activeReviewIntervals: reviewIntervals,
      dailyNewListQuota,
      nowTimestamp: stamp,
      deviceId,
    });

    const hasAnyBookActivity =
      Object.keys(reconciledState.firstStudyCompletions).length > 0 ||
      Object.keys(reconciledState.checkIns).length > 0 ||
      Object.keys(reconciledState.daySheets).length > 0 ||
      Object.keys(reconciledState.appends).length > 0 ||
      Object.keys(reconciledState.unitProgress).length > 0 ||
      mig.migrated;

    if (activateTodayIfNeeded && hasAnyBookActivity && todayPlan.sheetToPersist) {
      reconciledState.daySheets[String(activeDay)] = todayPlan.sheetToPersist;
      await setInTxn(
        txn,
        PLAN_V2_PLUGIN_ID,
        planDaySheetKey(bookId, activeDay, roundId),
        todayPlan.sheetToPersist,
        { deviceId, updatedAt: stamp }
      );
      todayPlan = { ...todayPlan, sheetToPersist: null };
    }

    const completedDayDates: Record<string, string> = {};
    for (const ci of Object.values(reconciledState.checkIns)) {
      if (isDateKey(ci.completedDate)) {
        completedDayDates[String(ci.day)] = ci.completedDate;
      }
    }

    return {
      state: reconciledState,
      activeDay,
      todayPlan,
      completedDayDates,
      migrated: mig.migrated,
    };
  });
}

export interface AppendNextListResult {
  status: 'appended' | 'already_appended' | 'stale_candidate' | 'unavailable';
  appendedList: StudyList | null;
  unitId: string | null;
  preview: AppendPreview;
  state: BookPlanState;
  plan: BuiltDayPlan;
}

/**
 * 统一原子命令 ①：追加下一组（带事务内重读与 expectedListId 校验，免疫双击与并发过期）。
 */
export async function appendNextList(params: {
  bookId: string;
  day: number;
  expectedListId?: string | null;
  lists: readonly StudyList[];
  reviewIntervals: readonly number[];
  dailyNewListQuota: number;
  todayKey: string;
  roundId?: string;
}): Promise<AppendNextListResult> {
  const {
    bookId,
    day,
    expectedListId,
    lists,
    reviewIntervals,
    dailyNewListQuota,
    todayKey,
    roundId = DEFAULT_PLAN_ROUND_ID,
  } = params;

  const deviceId = await getDeviceId();
  const stamp = nowMs();

  return withExclusiveTransaction<AppendNextListResult>(async (txn) => {
    const mig = await migrateLegacyBookPlanInTxn({
      txn,
      bookId,
      lists,
      reviewIntervals,
      todayKey,
      deviceId,
      stamp,
      roundId,
    });
    const state = await persistReconciliationInTxn({
      txn,
      state: mig.state,
      lists,
      reviewIntervals,
      dailyNewListQuota,
      deviceId,
      stamp,
    });

    const { activeDay } = computeFlexibleActiveDay({
      state,
      lists,
      activeReviewIntervals: reviewIntervals,
      dailyNewListQuota,
      todayKey,
    });

    const currentPlan = buildDayPlan({
      state,
      lists,
      day,
      activeDay,
      activeReviewIntervals: reviewIntervals,
      dailyNewListQuota,
      nowTimestamp: stamp,
      deviceId,
    });

    // 若用户双击同一按钮，expectedListId 已刚刚落盘为今日未撤回追加 -> 幂等返回，绝不多发下一组！
    if (expectedListId) {
      const existingAppend = state.appends[appendFactId(activeDay, expectedListId)];
      if (day === activeDay && existingAppend && !existingAppend.withdrawn) {
        const sortedLists = sortStudyLists(lists);
        const found = sortedLists.find((l) => l.id === expectedListId) ?? null;
        return {
          status: 'already_appended',
          appendedList: found,
          unitId: newUnitId(expectedListId),
          preview: currentPlan.nextAppendCandidate,
          state,
          plan: currentPlan,
        };
      }
    }

    const preview = previewAppend({
      state,
      lists,
      day,
      activeDay,
      activeReviewIntervals: reviewIntervals,
      dailyNewListQuota,
    });

    if (!preview.canAppend || !preview.candidateList) {
      return {
        status: 'unavailable',
        appendedList: null,
        unitId: null,
        preview,
        state,
        plan: currentPlan,
      };
    }

    if (expectedListId && preview.candidateList.id !== expectedListId) {
      return {
        status: 'stale_candidate',
        appendedList: null,
        unitId: null,
        preview,
        state,
        plan: currentPlan,
      };
    }

    // 先锁定当天必做清单，再写入选做追加
    if (currentPlan.sheetToPersist) {
      state.daySheets[String(activeDay)] = currentPlan.sheetToPersist;
      await setInTxn(
        txn,
        PLAN_V2_PLUGIN_ID,
        planDaySheetKey(bookId, activeDay, roundId),
        currentPlan.sheetToPersist,
        { deviceId, updatedAt: stamp }
      );
    }

    let maxOrder = 0;
    for (const a of Object.values(state.appends)) {
      if (a.originDay === activeDay && a.appendOrder > maxOrder) {
        maxOrder = a.appendOrder;
      }
    }

    const targetList = preview.candidateList;
    const fact: PlanAppendFact = {
      bookId,
      roundId,
      originDay: activeDay,
      listId: targetList.id,
      appendOrder: maxOrder + 1,
      withdrawn: false,
      createdAt: stamp,
      updatedAt: stamp,
      deviceId,
    };
    state.appends[appendFactId(activeDay, targetList.id)] = fact;
    await setInTxn(
      txn,
      PLAN_V2_PLUGIN_ID,
      planAppendKey(bookId, activeDay, targetList.id, roundId),
      fact,
      { deviceId, updatedAt: stamp }
    );

    const updatedPlan = buildDayPlan({
      state,
      lists,
      day: activeDay,
      activeDay,
      activeReviewIntervals: reviewIntervals,
      dailyNewListQuota,
      nowTimestamp: stamp,
      deviceId,
    });

    return {
      status: 'appended',
      appendedList: targetList,
      unitId: newUnitId(targetList.id),
      preview: updatedPlan.nextAppendCandidate,
      state,
      plan: updatedPlan,
    };
  });
}

/** 撤回尚未开始（0 进度且未完成）的追加记录，不删除任何已有学习历史 */
export async function withdrawUnstartedAppend(params: {
  bookId: string;
  originDay: number;
  listId: string;
  lists: readonly StudyList[];
  reviewIntervals: readonly number[];
  dailyNewListQuota: number;
  todayKey: string;
  roundId?: string;
}): Promise<{ withdrawn: boolean; reason?: string; state: BookPlanState; plan: BuiltDayPlan }> {
  const {
    bookId,
    originDay,
    listId,
    lists,
    reviewIntervals,
    dailyNewListQuota,
    todayKey,
    roundId = DEFAULT_PLAN_ROUND_ID,
  } = params;

  const deviceId = await getDeviceId();
  const stamp = nowMs();

  return withExclusiveTransaction(async (txn) => {
    const state = await readBookPlanStateInTxn(txn, bookId, roundId);
    const storedHome = await getInTxn<HomeRevealedProgressSnapshot>(
      txn,
      HOME_PROGRESS_PLUGIN_ID,
      HOME_PROGRESS_KEY
    );
    const uid = newUnitId(listId);
    const legacyRevealed = collectLegacyRevealedForUnitId(storedHome?.revealedByUnitKey, uid);

    const { activeDay } = computeFlexibleActiveDay({
      state,
      lists,
      activeReviewIntervals: reviewIntervals,
      dailyNewListQuota,
      todayKey,
    });

    if (!canWithdrawAppend(state, originDay, listId, legacyRevealed)) {
      const plan = buildDayPlan({
        state,
        lists,
        day: activeDay,
        activeDay,
        activeReviewIntervals: reviewIntervals,
        dailyNewListQuota,
        nowTimestamp: stamp,
        deviceId,
      });
      return {
        withdrawn: false,
        reason: state.firstStudyCompletions[listId]
          ? '该组已完成首学，不可撤回'
          : '该组已有学习进度，已为你保留进度可稍后继续',
        state,
        plan,
      };
    }

    const existing = state.appends[appendFactId(originDay, listId)];
    const updated: PlanAppendFact = {
      ...existing,
      withdrawn: true,
      updatedAt: Math.max(stamp, existing.updatedAt + 1),
      deviceId,
    };
    state.appends[appendFactId(originDay, listId)] = updated;
    await setInTxn(
      txn,
      PLAN_V2_PLUGIN_ID,
      planAppendKey(bookId, originDay, listId, roundId),
      updated,
      { deviceId, updatedAt: updated.updatedAt }
    );

    const plan = buildDayPlan({
      state,
      lists,
      day: activeDay,
      activeDay,
      activeReviewIntervals: reviewIntervals,
      dailyNewListQuota,
      nowTimestamp: stamp,
      deviceId,
    });
    return { withdrawn: true, state, plan };
  });
}

/** 持久化单元揭词进度到独立 plan_v2/progress/<unitId>（不受 45 键裁剪影响，跨天结转不丢） */
export async function saveUnitRevealProgress(params: {
  bookId: string;
  unitId: string;
  revealedWordIds: Readonly<Record<string, boolean>>;
  roundId?: string;
}): Promise<UnitRevealProgressFact> {
  const { bookId, unitId, revealedWordIds, roundId = DEFAULT_PLAN_ROUND_ID } = params;
  const deviceId = await getDeviceId();
  const stamp = nowMs();

  return withExclusiveTransaction<UnitRevealProgressFact>(async (txn) => {
    const key = planUnitProgressKey(bookId, unitId, roundId);
    const existing = await getInTxn<UnitRevealProgressFact>(txn, PLAN_V2_PLUGIN_ID, key);
    const cleaned: Record<string, boolean> = {};
    for (const [wid, flag] of Object.entries(revealedWordIds)) {
      if (flag === true) cleaned[wid] = true;
    }
    const merged = mergeUnitProgressFact(existing, {
      bookId,
      roundId,
      unitId,
      revealedWordIds: cleaned,
      startedAt: stamp,
      updatedAt: stamp,
      deviceId,
    })!;
    await setInTxn(txn, PLAN_V2_PLUGIN_ID, key, merged, { deviceId, updatedAt: stamp });
    return merged;
  });
}

export interface CompleteStudyUnitResult {
  state: BookPlanState;
  plan: BuiltDayPlan;
  dayCheckedInNow: boolean;
  dayCheckInFact: DayCheckInFact | null;
  completedDayDates: Record<string, string>;
}

/**
 * 统一原子命令 ②：完成一个学习单元（首页打卡与 StudySession 唯一共用写入口）。
 * 在单一独占事务内同步写入：
 *   1) plan_v2 首学完成 / 复习完成事实（+ 当日必做清单若尚未锁定）
 *   2) study_lists 兼容字段（first_studied_date / completed_review_stages）
 *   3) 仅当该 Day 全部必做单元完成时，写入 DayCheckInFact 与 checkedDates（绝不覆盖历史已确认日期）
 *   4) 单元进度 + home_revealed_progress_v1 兼容快照 + sync_oplog
 */
export async function completeStudyUnit(params: {
  bookId: string;
  day: number;
  unit: Pick<
    PlanUnit,
    'id' | 'kind' | 'listId' | 'reviewStageIndex' | 'reviewOffset' | 'reviewDueDay'
  >;
  lists: readonly StudyList[];
  reviewIntervals: readonly number[];
  dailyNewListQuota: number;
  todayKey: string;
  source: PlanCompletionSource;
  revealedWordIds?: Readonly<Record<string, boolean>>;
  unitRevealSnapshotKey?: string;
  roundId?: string;
}): Promise<CompleteStudyUnitResult> {
  const {
    bookId,
    day,
    unit,
    lists,
    reviewIntervals,
    dailyNewListQuota,
    todayKey,
    source,
    revealedWordIds,
    unitRevealSnapshotKey,
    roundId = DEFAULT_PLAN_ROUND_ID,
  } = params;

  const deviceId = await getDeviceId();
  const stamp = nowMs();
  const intervals = sanitizeIntervals(reviewIntervals);

  return withExclusiveTransaction<CompleteStudyUnitResult>(async (txn) => {
    const mig = await migrateLegacyBookPlanInTxn({
      txn,
      bookId,
      lists,
      reviewIntervals: intervals,
      todayKey,
      deviceId,
      stamp,
      roundId,
    });
    const state = await persistReconciliationInTxn({
      txn,
      state: mig.state,
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota,
      deviceId,
      stamp,
    });

    const { activeDay } = computeFlexibleActiveDay({
      state,
      lists,
      activeReviewIntervals: intervals,
      dailyNewListQuota,
      todayKey,
    });

    // 若操作发生在当前活动 Day 且必做清单尚未落盘，先落盘锁定必做清单
    const prePlan = buildDayPlan({
      state,
      lists,
      day,
      activeDay,
      activeReviewIntervals: intervals,
      dailyNewListQuota,
      nowTimestamp: stamp,
      deviceId,
    });
    if (prePlan.sheetToPersist) {
      state.daySheets[String(day)] = prePlan.sheetToPersist;
      await setInTxn(
        txn,
        PLAN_V2_PLUGIN_ID,
        planDaySheetKey(bookId, day, roundId),
        prePlan.sheetToPersist,
        { deviceId, updatedAt: stamp }
      );
    }

    // 1. 若带了揭开词进度，同步并入 plan_v2/progress/<unitId>
    if (revealedWordIds && hasAnyRevealedWord(revealedWordIds)) {
      const pKey = planUnitProgressKey(bookId, unit.id, roundId);
      const mergedProg = mergeUnitProgressFact(state.unitProgress[unit.id], {
        bookId,
        roundId,
        unitId: unit.id,
        revealedWordIds: { ...revealedWordIds },
        startedAt: stamp,
        updatedAt: stamp,
        deviceId,
      })!;
      state.unitProgress[unit.id] = mergedProg;
      await setInTxn(txn, PLAN_V2_PLUGIN_ID, pKey, mergedProg, { deviceId, updatedAt: stamp });
    }

    // 2. 写入明确完成事实 + study_lists 兼容字段（幂等：已有首学或复习完成绝不覆盖）
    if (
      (unit.kind === 'mandatory_new' ||
        unit.kind === 'optional_append' ||
        unit.kind === 'optional_carryover') &&
      unit.listId
    ) {
      if (!state.firstStudyCompletions[unit.listId]) {
        const fact: FirstStudyCompletionFact = {
          bookId,
          roundId,
          listId: unit.listId,
          completedDay: day,
          completedDate: todayKey,
          completedAt: stamp,
          source,
          intervalsSnapshot: intervals,
          deviceId,
        };
        state.firstStudyCompletions[unit.listId] = fact;
        await setInTxn(
          txn,
          PLAN_V2_PLUGIN_ID,
          planFirstStudyKey(bookId, unit.listId, roundId),
          fact,
          { deviceId, updatedAt: stamp }
        );
      }
      await markStudyListFirstStudiedInTxn(txn, unit.listId, todayKey, deviceId, stamp);
    } else if (
      unit.kind === 'mandatory_review' &&
      unit.listId &&
      typeof unit.reviewStageIndex === 'number'
    ) {
      const rfId = reviewFactId(unit.listId, unit.reviewStageIndex);
      if (!state.reviewCompletions[rfId]) {
        const firstFact = state.firstStudyCompletions[unit.listId];
        const offset =
          unit.reviewOffset ??
          firstFact?.intervalsSnapshot[unit.reviewStageIndex] ??
          intervals[unit.reviewStageIndex] ??
          1;
        const dueDay =
          unit.reviewDueDay ?? (firstFact ? firstFact.completedDay + offset : day);
        const fact: ReviewCompletionFact = {
          bookId,
          roundId,
          listId: unit.listId,
          stage: unit.reviewStageIndex,
          offset,
          dueDay,
          completedDay: day,
          completedDate: todayKey,
          completedAt: stamp,
          source,
          deviceId,
        };
        state.reviewCompletions[rfId] = fact;
        await setInTxn(
          txn,
          PLAN_V2_PLUGIN_ID,
          planReviewKey(bookId, unit.listId, unit.reviewStageIndex, roundId),
          fact,
          { deviceId, updatedAt: stamp }
        );
      }
      await markReviewStageCompletedInTxn(
        txn,
        unit.listId,
        unit.reviewStageIndex,
        todayKey,
        deviceId,
        stamp
      );
    }

    // 3. 重新评估该 Day 的必做完成状态；仅全部非空必做完成且尚无历史打卡日期时写入整日打卡！
    const postPlan = buildDayPlan({
      state,
      lists,
      day,
      activeDay,
      activeReviewIntervals: intervals,
      dailyNewListQuota,
      nowTimestamp: stamp,
      deviceId,
    });

    let dayCheckedInNow = false;
    let dayCheckInFact: DayCheckInFact | null = state.checkIns[String(day)] ?? null;
    if (postPlan.mandatoryCompleted && !dayCheckInFact) {
      dayCheckInFact = {
        bookId,
        roundId,
        day,
        completedDate: todayKey,
        completedAt: stamp,
        deviceId,
      };
      state.checkIns[String(day)] = dayCheckInFact;
      await setInTxn(
        txn,
        PLAN_V2_PLUGIN_ID,
        planCheckInKey(bookId, day, roundId),
        dayCheckInFact,
        { deviceId, updatedAt: stamp }
      );
      dayCheckedInNow = true;
    }

    // 4. 在同一事务内更新兼容快照 home_revealed_progress_v1
    const storedHome = await getInTxn<HomeRevealedProgressSnapshot>(
      txn,
      HOME_PROGRESS_PLUGIN_ID,
      HOME_PROGRESS_KEY
    );
    const patchRevealed: Record<string, Record<string, boolean>> = {};
    if (unitRevealSnapshotKey && revealedWordIds && hasAnyRevealedWord(revealedWordIds)) {
      patchRevealed[unitRevealSnapshotKey] = { ...revealedWordIds };
    }
    const nextHome = mergeHomeRevealedProgressSnapshot(storedHome, {
      revealedByUnitKey: patchRevealed,
      checkedUnitIds: { [unit.id]: true },
      checkedDates: dayCheckedInNow ? { [todayKey]: true } : {},
      dayCheckInDatesByBookId: dayCheckedInNow ? { [bookId]: { [String(day)]: todayKey } } : {},
      updatedAt: stamp,
    });
    await setInTxn(txn, HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY, nextHome, {
      deviceId,
      updatedAt: stamp,
    });

    const completedDayDates: Record<string, string> = {};
    for (const ci of Object.values(state.checkIns)) {
      if (isDateKey(ci.completedDate)) {
        completedDayDates[String(ci.day)] = ci.completedDate;
      }
    }

    const finalPlan = dayCheckedInNow ? { ...postPlan, checkInFact: dayCheckInFact } : postPlan;
    return {
      state,
      plan: finalPlan,
      dayCheckedInNow,
      dayCheckInFact,
      completedDayDates,
    };
  });
}

/** 汇总所有词书的已确认整日打卡日期表（同时合并 plan_v2 与旧版快照，用于首页/我的统一连续打卡统计） */
export async function collectAllBooksDayCheckInDates(): Promise<
  Record<string, Record<string, string>>
> {
  const [allV2Kv, storedHome] = await Promise.all([
    getByPrefix<unknown>(PLAN_V2_PLUGIN_ID, PLAN_V2_PREFIX),
    getByPrefix<HomeRevealedProgressSnapshot>(HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY),
  ]);

  const result: Record<string, Record<string, string>> = {};
  const homeSnap = storedHome[HOME_PROGRESS_KEY];
  if (homeSnap?.dayCheckInDatesByBookId) {
    for (const [bid, perBook] of Object.entries(homeSnap.dayCheckInDatesByBookId)) {
      result[bid] = { ...(perBook ?? {}) };
    }
  }

  for (const [key, val] of Object.entries(allV2Kv)) {
    const parsed = parsePlanV2Key(key);
    if (!parsed || parsed.kind !== 'checkin' || !val || typeof val !== 'object') continue;
    const ci = val as DayCheckInFact;
    if (!isDateKey(ci.completedDate)) continue;
    const bucket = result[parsed.bookId] ?? (result[parsed.bookId] = {});
    const dayKey = String(parsed.day);
    if (!bucket[dayKey] || ci.completedDate < bucket[dayKey]) {
      bucket[dayKey] = ci.completedDate;
    }
  }

  return result;
}
