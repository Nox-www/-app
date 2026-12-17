/**
 * src/core/scheduler/bookPlanCalendar.ts
 * --------------------------------------------------------
 * 词书学习日历与自动切日核心算法（纯函数，首页背词与词书计划页共用，保证 1:1 严格一致）：
 *   1. 每个计划日（Day 1 / Day 2 / ...）仅在该日全部计划单元（新学 + 复习）完成打卡后，
 *      才把真实打卡日期（YYYY-MM-DD）写入 completedDayDatesByBookId[bookId][dayNum]；
 *      未完成打卡的 Day 不预设日期，页面仅显示 Day X（日期放在 Day X 后，打卡后才显示）。
 *   2. 跨天 / 跨午夜自动切日：从 Day 1 起顺次扫描：
 *      - 某 Day 的打卡日期早于今天（< todayKey）→ 自动推进到下一 Day；
 *      - 某 Day 是在今天（>= todayKey）刚完成打卡 → 当天仍停在该 Day，次日 00:00 后自动切入下一 Day；
 *      - 某 Day 尚未完成打卡 → 停在该 Day，绝不因断背或跨词书记录误跳到后面的 Day。
 *   3. 严格只读取本词书自身的 study_lists / checkedUnitIds / revealedByUnitKey，
 *      彻底杜绝跨词书 word_progress 或全局 checkedDates 污染起始进度。
 */

import type { StudyList, WordStudyProgress } from '../contracts/types';
import { addDaysToDateKey, isDateKey } from './EbbinghausScheduler';
import type { BuiltDayPlan } from './flexiblePlan';

const UNIT_REVEAL_KEY_PATTERN = /^(\d{4}-\d{2}-\d{2}):((?:new|rev|extra|fallback)_.*)$/;

/** 从弹性计划的 BuiltDayPlan 中取出当日必做单元 ID（替代旧版按数组下标推算） */
export function getPlannedUnitIdsFromDayPlan(plan: BuiltDayPlan): string[] {
  return plan.mandatoryUnits.map((u) => u.id);
}

/** 判断弹性计划的某 Day 必做清单是否非空且全部已完成打卡 */
export function isBuiltDayPlanFullyCheckedIn(plan: BuiltDayPlan): boolean {
  return plan.mandatoryCompleted;
}

export function dateKeyFromTimestamp(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatMonthDayLabel(dateKey: string): string {
  const parts = dateKey.split('-');
  if (parts.length !== 3) return dateKey;
  return `${Number.parseInt(parts[1], 10)}月${Number.parseInt(parts[2], 10)}日`;
}

/** 格式化顶部 Day 胶囊：未完成只显示 `Day 2`，全部必做完成后显示 `Day 2 · 12月17日` */
export function formatDayPillLabel(dayNum: number, completedDateKey?: string | null): string {
  const safeDay = Math.max(1, Math.floor(dayNum));
  if (completedDateKey && isDateKey(completedDateKey)) {
    return `Day ${safeDay} · ${formatMonthDayLabel(completedDateKey)}`;
  }
  return `Day ${safeDay}`;
}

/**
 * 不可变地记录某本书某 Day 的整日完成日期：
 * - 若该 Day 已有合法的历史确认日期，绝不覆盖（重复点击/重进/重播/补同步均不刷新日期）。
 */
export function recordDayCheckInDate(
  existing: Readonly<Record<string, string>> | null | undefined,
  dayNum: number,
  completionDateKey: string
): { next: Record<string, string>; changed: boolean } {
  const base: Record<string, string> = { ...(existing ?? {}) };
  const key = String(Math.max(1, Math.floor(dayNum)));
  if (!isDateKey(completionDateKey)) {
    return { next: base, changed: false };
  }
  if (base[key] && isDateKey(base[key])) {
    return { next: base, changed: false };
  }
  base[key] = completionDateKey;
  return { next: base, changed: true };
}

/**
 * 收集全部已确认的整日完成打卡日期（跨词书按真实本地日期去重，过滤未来日期）。
 * 同一天即使学完两本书或追加多组，也只记 1 个整日完成日期。
 */
export function collectFullDayCheckInDates(
  dayCheckInDatesByBookId: Readonly<Record<string, Readonly<Record<string, string>>>> | null | undefined,
  todayKey: string
): string[] {
  const unique = new Set<string>();
  if (dayCheckInDatesByBookId) {
    for (const perBook of Object.values(dayCheckInDatesByBookId)) {
      if (!perBook) continue;
      for (const dk of Object.values(perBook)) {
        if (isDateKey(dk) && dk <= todayKey) {
          unique.add(dk);
        }
      }
    }
  }
  return Array.from(unique).sort();
}

/**
 * 严格计算连续打卡天数（仅按连续日历日计，绝不用所有历史日期总数代替）：
 * - 若今天已完成整日打卡，从 todayKey 往前数连续天；
 * - 若今天尚未完成、但昨天已完成整日打卡，从 yesterday 往前数连续天；
 * - 若今天和昨天均未完成整日打卡，连续天数为 0。
 */
export function computeConsecutiveStreakDays(
  completedDates: Iterable<string>,
  todayKey: string
): number {
  if (!isDateKey(todayKey)) return 0;
  const validSet = new Set<string>();
  for (const dk of completedDates) {
    if (isDateKey(dk) && dk <= todayKey) {
      validSet.add(dk);
    }
  }
  if (validSet.size === 0) return 0;

  const yesterdayKey = addDaysToDateKey(todayKey, -1);
  let cursor: string | null = validSet.has(todayKey)
    ? todayKey
    : validSet.has(yesterdayKey)
      ? yesterdayKey
      : null;
  if (!cursor) return 0;

  let streak = 0;
  while (validSet.has(cursor)) {
    streak += 1;
    cursor = addDaysToDateKey(cursor, -1);
  }
  return streak;
}

/**
 * 单独统计「有学习活动的日期」（看词/单元/整日打卡），与整日打卡完成数严格分开。
 */
export function collectActiveStudyDates(params: {
  wordProgress?: readonly Pick<WordStudyProgress, 'lastStudiedAt'>[];
  lists?: readonly Pick<StudyList, 'firstStudiedDate'>[];
  checkedDates?: Readonly<Record<string, boolean>> | null;
  fullDayCheckInDates?: readonly string[];
  todayKey: string;
}): string[] {
  const { wordProgress, lists, checkedDates, fullDayCheckInDates, todayKey } = params;
  const active = new Set<string>();
  if (wordProgress) {
    for (const p of wordProgress) {
      if (p.lastStudiedAt > 0) {
        const dk = dateKeyFromTimestamp(p.lastStudiedAt);
        if (dk <= todayKey) active.add(dk);
      }
    }
  }
  if (lists) {
    for (const l of lists) {
      if (l.firstStudiedDate && isDateKey(l.firstStudiedDate) && l.firstStudiedDate <= todayKey) {
        active.add(l.firstStudiedDate);
      }
    }
  }
  if (checkedDates) {
    for (const [dk, flag] of Object.entries(checkedDates)) {
      if (flag === true && isDateKey(dk) && dk <= todayKey) {
        active.add(dk);
      }
    }
  }
  if (fullDayCheckInDates) {
    for (const dk of fullDayCheckInDates) {
      if (isDateKey(dk) && dk <= todayKey) active.add(dk);
    }
  }
  return Array.from(active).sort();
}

/** 获取某计划日（0-based dayIdx）在当前词书计划中需要完成打卡的全部单元 ID（当日新学 + 当日复习） */
export function getPlannedUnitIdsForDay(
  lists: readonly StudyList[],
  reviewIntervals: readonly number[],
  dayIdx: number
): string[] {
  const ids: string[] = [];
  if (dayIdx >= 0 && dayIdx < lists.length) {
    ids.push(`new_${lists[dayIdx].id}`);
  }
  for (let stage = 0; stage < reviewIntervals.length; stage += 1) {
    const sourceIdx = dayIdx - reviewIntervals[stage];
    if (sourceIdx >= 0 && sourceIdx < lists.length) {
      ids.push(`rev_${lists[sourceIdx].id}_s${stage}`);
    }
  }
  return ids;
}

/** 判断某计划单元是否已完成打卡（同时兼容 checkedUnitIds 与 study_lists.completedReviewStages） */
export function isPlannedUnitChecked(
  unitId: string,
  listsById: ReadonlyMap<string, StudyList>,
  checkedUnitIds?: Readonly<Record<string, boolean>>
): boolean {
  if (checkedUnitIds?.[unitId] === true) return true;
  if (unitId.startsWith('rev_')) {
    const m = /^rev_(.+)_s(\d+)$/.exec(unitId);
    if (m) {
      const list = listsById.get(m[1]);
      const stage = Number.parseInt(m[2], 10);
      if (list && Number.isFinite(stage) && list.completedReviewStages.includes(stage)) {
        return true;
      }
    }
  }
  return false;
}

/** 判断指定 Day（0-based dayIdx）的全部计划单元是否都已完成打卡 */
export function isDayFullyCheckedIn(
  lists: readonly StudyList[],
  reviewIntervals: readonly number[],
  dayIdx: number,
  checkedUnitIds?: Readonly<Record<string, boolean>>
): boolean {
  const planned = getPlannedUnitIdsForDay(lists, reviewIntervals, dayIdx);
  if (planned.length === 0) return false;
  const listsById = new Map<string, StudyList>();
  for (const l of lists) listsById.set(l.id, l);
  return planned.every((uid) => isPlannedUnitChecked(uid, listsById, checkedUnitIds));
}

export interface ResolveBookCompletedDayDatesParams {
  lists: readonly StudyList[];
  reviewIntervals: readonly number[];
  savedCompletedDayDates?: Readonly<Record<string, string>> | null;
  checkedUnitIds?: Readonly<Record<string, boolean>>;
  revealedByUnitKey?: Readonly<Record<string, Record<string, boolean>>>;
  todayKey: string;
}

/**
 * 解析并补齐本词书各 Day 的完成打卡日期表（仅已完成全部计划单元的 Day 才会有日期）：
 * - 已保存的合法日期（<= todayKey）直接保留；
 * - 对升级前已打完卡但尚未写入 completedDayDates 的老数据，仅按本词书自身记录做一次性回填，
 *   绝不读取跨词书 word_progress 或全局 checkedDates。
 */
export function resolveBookCompletedDayDates(params: ResolveBookCompletedDayDatesParams): {
  completedDayDates: Record<string, string>;
  shouldPersist: boolean;
} {
  const {
    lists,
    reviewIntervals,
    savedCompletedDayDates,
    checkedUnitIds,
    revealedByUnitKey,
    todayKey,
  } = params;

  const result: Record<string, string> = {};
  let changed = false;

  if (savedCompletedDayDates) {
    for (const [dayStr, dk] of Object.entries(savedCompletedDayDates)) {
      const dayNum = Number.parseInt(dayStr, 10);
      if (Number.isFinite(dayNum) && dayNum >= 1 && isDateKey(dk) && dk <= todayKey) {
        result[String(dayNum)] = dk;
      }
    }
  }

  if (lists.length === 0) {
    return { completedDayDates: result, shouldPersist: false };
  }

  const maxRevOffset =
    reviewIntervals.length > 0 ? reviewIntervals[reviewIntervals.length - 1] : 0;
  const totalDays = Math.max(1, lists.length + maxRevOffset);
  const listsById = new Map<string, StudyList>();
  for (const l of lists) listsById.set(l.id, l);

  // 预先收集每个单元在 revealedByUnitKey 中的最晚学习日期（<= todayKey；旧版错位产生的未来日期视为今天）
  const latestRevealDateByUnitId = new Map<string, string>();
  const earliestRevealDateByUnitId = new Map<string, string>();
  const hasRevealByUnitId = new Set<string>();
  if (revealedByUnitKey) {
    for (const [key, map] of Object.entries(revealedByUnitKey)) {
      if (!map) continue;
      let nonEmpty = false;
      for (const v of Object.values(map)) {
        if (v === true) {
          nonEmpty = true;
          break;
        }
      }
      if (!nonEmpty) continue;
      const m = UNIT_REVEAL_KEY_PATTERN.exec(key);
      if (!m) continue;
      const datePart = m[1];
      const unitId = m[2];
      hasRevealByUnitId.add(unitId);
      const effectiveDate = datePart > todayKey ? todayKey : datePart;
      const prevLatest = latestRevealDateByUnitId.get(unitId);
      if (!prevLatest || effectiveDate > prevLatest) {
        latestRevealDateByUnitId.set(unitId, effectiveDate);
      }
      if (datePart <= todayKey) {
        const prevEarliest = earliestRevealDateByUnitId.get(unitId);
        if (!prevEarliest || datePart < prevEarliest) {
          earliestRevealDateByUnitId.set(unitId, datePart);
        }
      }
    }
  }

  const list1 = lists[1] ?? null;
  const day2HasActivity =
    list1 !== null &&
    (checkedUnitIds?.[`new_${list1.id}`] === true ||
      hasRevealByUnitId.has(`new_${list1.id}`) ||
      Boolean(list1.firstStudiedDate && isDateKey(list1.firstStudiedDate)));

  // 仅对老版本已全部打卡完成的 Day 补齐一次完成日期（严格限制在本词书内）
  for (let dayIdx = 0; dayIdx < totalDays; dayIdx += 1) {
    const dayKey = String(dayIdx + 1);
    if (result[dayKey]) continue;

    const planned = getPlannedUnitIdsForDay(lists, reviewIntervals, dayIdx);
    if (planned.length === 0) continue;

    // 兼容历史 Day 1：老版本只写过 firstStudiedDate 或 checkedUnitIds['new_<list0>']
    const allChecked = planned.every((uid) => isPlannedUnitChecked(uid, listsById, checkedUnitIds));
    const legacyDay1Done =
      dayIdx === 0 &&
      lists[0] !== undefined &&
      (allChecked ||
        Boolean(lists[0].firstStudiedDate && isDateKey(lists[0].firstStudiedDate)) ||
        (day2HasActivity && hasRevealByUnitId.has(`new_${lists[0].id}`)));

    if (!allChecked && !legacyDay1Done) {
      // 未完成打卡的 Day 绝不写日期
      continue;
    }

    // 推断该 Day 的真实打卡日期：
    // - Day 1 若 Day 2 已开始学习，则 Day 1 取最早学习日（且不晚于昨天），保证今天正确落位 Day 2；
    // - 其他 Day 取各计划单元实际完成的「最晚日期」（全部单元打完卡那天才算完成）！
    let inferred: string | null = null;
    if (dayIdx === 0 && day2HasActivity) {
      const earlyDates: string[] = [];
      if (lists[0]?.firstStudiedDate && isDateKey(lists[0].firstStudiedDate) && lists[0].firstStudiedDate < todayKey) {
        earlyDates.push(lists[0].firstStudiedDate);
      }
      for (const uid of planned) {
        const ed = earliestRevealDateByUnitId.get(uid);
        if (ed && ed < todayKey) earlyDates.push(ed);
      }
      earlyDates.sort();
      inferred = earlyDates[0] ?? addDaysToDateKey(todayKey, -1);
    } else {
      const latestDates: string[] = [];
      if (dayIdx < lists.length) {
        const fd = lists[dayIdx].firstStudiedDate;
        if (fd && isDateKey(fd)) {
          latestDates.push(fd > todayKey ? todayKey : fd);
        }
      }
      for (const uid of planned) {
        const ld = latestRevealDateByUnitId.get(uid);
        if (ld) latestDates.push(ld);
      }
      latestDates.sort();
      inferred = latestDates.length > 0 ? latestDates[latestDates.length - 1] : null;
    }

    result[dayKey] = inferred ?? todayKey;
    changed = true;
  }

  return { completedDayDates: result, shouldPersist: changed };
}

/**
 * 计算「今天」应该自动落位的 0-based 计划日索引（Day 1 = 0, Day 2 = 1 ...）：
 * - 已在前一天或更早（< todayKey）完成打卡的 Day，自动推进到下一 Day；
 * - 今天刚完成打卡（>= todayKey）的 Day，当天停在该 Day，跨过 00:00 后自动进入下一 Day；
 * - 尚未完成打卡的 Day，停在该 Day，不会因断背或跨词书记录跳错。
 */
export function computeAutoActiveDayIndex(
  completedDayDates: Readonly<Record<string, string>>,
  todayKey: string,
  totalPlanDays: number
): number {
  const maxDay = Math.max(1, totalPlanDays);
  let targetDay = 1;
  for (let d = 1; d <= maxDay; d += 1) {
    const doneDate = completedDayDates[String(d)];
    if (!doneDate || !isDateKey(doneDate)) {
      targetDay = d;
      break;
    }
    if (doneDate >= todayKey) {
      targetDay = d;
      break;
    }
    targetDay = Math.min(d + 1, maxDay);
  }
  return Math.max(0, Math.min(targetDay - 1, maxDay - 1));
}

/**
 * 解析当前查看的 Day N 对应的查询日期键（用于加餐词列表与单元揭开快照键）：
 * - 若该 Day 已完成打卡，使用其打卡日期；
 * - 若该 Day 等于今天自动落位的 Day，使用 todayKey；
 * - 否则相对 todayKey 偏移 (dayIdx - autoTodayDayIdx) 天。
 */
export function resolveDateKeyForDayIndex(
  dayIdx: number,
  autoTodayDayIdx: number,
  completedDayDates: Readonly<Record<string, string>>,
  todayKey: string
): string {
  const completed = completedDayDates[String(dayIdx + 1)];
  if (completed && isDateKey(completed)) return completed;
  return addDaysToDateKey(todayKey, dayIdx - autoTodayDayIdx);
}

/**
 * 读取某单元的全部已揭开词 ID：
 * 对全局唯一的 new_<listId> / rev_<listId>_s<stage> 单元，自动并入历史其他日期前缀下的同单元记录，
 * 确保跨天或校准后 0 丢失已背的揭开进度。
 */
export function collectRevealedForUnit(
  revealedByUnitKey: Readonly<Record<string, Record<string, boolean>>>,
  canonicalKey: string,
  unitId: string
): Record<string, boolean> {
  const merged: Record<string, boolean> = {
    ...(revealedByUnitKey[canonicalKey] ?? {}),
  };
  if (unitId.startsWith('new_') || unitId.startsWith('rev_')) {
    const suffix = `:${unitId}`;
    for (const [k, map] of Object.entries(revealedByUnitKey)) {
      if (k !== canonicalKey && k.endsWith(suffix) && map) {
        for (const [wid, flag] of Object.entries(map)) {
          if (flag === true) merged[wid] = true;
        }
      }
    }
  }
  return merged;
}
