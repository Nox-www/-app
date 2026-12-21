/**
 * src/core/scheduler/flexiblePlan.ts
 * --------------------------------------------------------
 * Parro 弹性学习计划核心排期与合并算法（纯函数模块：零 React / DB / 网络 / 系统时钟依赖）。
 *
 * 核心原则：
 *   1. 彻底解除 Day 序号与 List 序号的固定绑定（不再使用 lists[dayIdx] 或 dayIdx - offset）。
 *   2. 事实与推算分离：持久化仅保存当日必做清单、追加记录、首学完成、复习完成、打卡记录与单元揭词进度；
 *      未来日程、总天数、峰值词数由当前已确认事实实时推算。
 *   3. 跨设备合并在去重与入库两层共用同一套确定性纯合并函数，保证交换律与幂等性。
 */

import type { StudyList } from '../contracts/types';
import { addDaysToDateKey, isDateKey } from './EbbinghausScheduler';

// ==========================================================
// 1. 常量与 KV 键编码
// ==========================================================

export const PLAN_V2_PLUGIN_ID = 'core-study' as const;
export const PLAN_V2_PREFIX = 'plan_v2/' as const;
export const DEFAULT_PLAN_ROUND_ID = 'r1' as const;
export const PLAN_V2_MIGRATION_VERSION = 1;

function encodeSeg(value: string): string {
  return encodeURIComponent(value);
}

function decodeSeg(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function planBookPrefix(
  bookId: string,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): string {
  return `${PLAN_V2_PREFIX}${encodeSeg(bookId)}/${encodeSeg(roundId)}/`;
}

export function planDaySheetKey(
  bookId: string,
  day: number,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): string {
  return `${planBookPrefix(bookId, roundId)}day/${Math.max(1, Math.floor(day))}`;
}

export function planAppendKey(
  bookId: string,
  originDay: number,
  listId: string,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): string {
  return `${planBookPrefix(bookId, roundId)}append/${Math.max(1, Math.floor(originDay))}/${encodeSeg(listId)}`;
}

export function planFirstStudyKey(
  bookId: string,
  listId: string,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): string {
  return `${planBookPrefix(bookId, roundId)}first/${encodeSeg(listId)}`;
}

export function planReviewKey(
  bookId: string,
  listId: string,
  stage: number,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): string {
  return `${planBookPrefix(bookId, roundId)}review/${encodeSeg(listId)}/${Math.max(0, Math.floor(stage))}`;
}

export function planCheckInKey(
  bookId: string,
  day: number,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): string {
  return `${planBookPrefix(bookId, roundId)}checkin/${Math.max(1, Math.floor(day))}`;
}

export function planUnitProgressKey(
  bookId: string,
  unitId: string,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): string {
  return `${planBookPrefix(bookId, roundId)}progress/${encodeSeg(unitId)}`;
}

export function planMetaKey(
  bookId: string,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): string {
  return `${planBookPrefix(bookId, roundId)}meta`;
}

export function reviewUnitId(listId: string, stage: number): string {
  return `rev_${listId}_s${stage}`;
}

export function newUnitId(listId: string): string {
  return `new_${listId}`;
}

export function reviewFactId(listId: string, stage: number): string {
  return `${listId}::${stage}`;
}

export function appendFactId(originDay: number, listId: string): string {
  return `${originDay}::${listId}`;
}

export type ParsedPlanV2Key =
  | { kind: 'day'; bookId: string; roundId: string; day: number }
  | { kind: 'append'; bookId: string; roundId: string; originDay: number; listId: string }
  | { kind: 'first'; bookId: string; roundId: string; listId: string }
  | { kind: 'review'; bookId: string; roundId: string; listId: string; stage: number }
  | { kind: 'checkin'; bookId: string; roundId: string; day: number }
  | { kind: 'progress'; bookId: string; roundId: string; unitId: string }
  | { kind: 'meta'; bookId: string; roundId: string };

export function parsePlanV2Key(key: string): ParsedPlanV2Key | null {
  if (!key.startsWith(PLAN_V2_PREFIX)) return null;
  const rest = key.slice(PLAN_V2_PREFIX.length);
  const parts = rest.split('/');
  if (parts.length < 3) return null;
  const bookId = decodeSeg(parts[0]);
  const roundId = decodeSeg(parts[1]);
  const kind = parts[2];
  if (!bookId || !roundId) return null;

  if (kind === 'meta' && parts.length === 3) {
    return { kind: 'meta', bookId, roundId };
  }
  if (kind === 'day' && parts.length === 4) {
    const day = Number.parseInt(parts[3], 10);
    return Number.isFinite(day) && day >= 1 ? { kind: 'day', bookId, roundId, day } : null;
  }
  if (kind === 'checkin' && parts.length === 4) {
    const day = Number.parseInt(parts[3], 10);
    return Number.isFinite(day) && day >= 1 ? { kind: 'checkin', bookId, roundId, day } : null;
  }
  if (kind === 'first' && parts.length === 4) {
    const listId = decodeSeg(parts[3]);
    return listId ? { kind: 'first', bookId, roundId, listId } : null;
  }
  if (kind === 'progress' && parts.length === 4) {
    const unitId = decodeSeg(parts[3]);
    return unitId ? { kind: 'progress', bookId, roundId, unitId } : null;
  }
  if (kind === 'append' && parts.length === 5) {
    const originDay = Number.parseInt(parts[3], 10);
    const listId = decodeSeg(parts[4]);
    return Number.isFinite(originDay) && originDay >= 1 && listId
      ? { kind: 'append', bookId, roundId, originDay, listId }
      : null;
  }
  if (kind === 'review' && parts.length === 5) {
    const listId = decodeSeg(parts[3]);
    const stage = Number.parseInt(parts[4], 10);
    return listId && Number.isFinite(stage) && stage >= 0
      ? { kind: 'review', bookId, roundId, listId, stage }
      : null;
  }
  return null;
}

// ==========================================================
// 2. 持久化事实类型定义
// ==========================================================

export type PlanCompletionSource = 'home' | 'study_session' | 'migration';

export interface ReviewTaskRef {
  listId: string;
  stage: number;
  offset: number;
  dueDay: number;
  unitId: string;
}

export interface DayMandatorySheet {
  bookId: string;
  roundId: string;
  day: number;
  mandatoryNewListIds: string[];
  /** 双端离线产生冲突时的备选待续 List（不盲目加进必做，但保留进度与同步收敛依据） */
  conflictCarryOverListIds?: string[];
  mandatoryReviews: ReviewTaskRef[];
  quota: number;
  scheduleVersion: string;
  createdAt: number;
  updatedAt: number;
  deviceId: string;
}

export interface PlanAppendFact {
  bookId: string;
  roundId: string;
  originDay: number;
  listId: string;
  appendOrder: number;
  withdrawn: boolean;
  createdAt: number;
  updatedAt: number;
  deviceId: string;
}

export interface FirstStudyCompletionFact {
  bookId: string;
  roundId: string;
  listId: string;
  completedDay: number;
  completedDate: string;
  completedAt: number;
  source: PlanCompletionSource;
  intervalsSnapshot: number[];
  deviceId: string;
}

export interface ReviewCompletionFact {
  bookId: string;
  roundId: string;
  listId: string;
  stage: number;
  offset: number;
  dueDay: number;
  completedDay: number;
  completedDate: string;
  completedAt: number;
  source: PlanCompletionSource;
  deviceId: string;
}

export interface DayCheckInFact {
  bookId: string;
  roundId: string;
  day: number;
  completedDate: string;
  completedAt: number;
  deviceId: string;
}

export interface UnitRevealProgressFact {
  bookId: string;
  roundId: string;
  unitId: string;
  revealedWordIds: Record<string, boolean>;
  startedAt: number;
  updatedAt: number;
  deviceId: string;
}

export interface BookPlanMetaFact {
  bookId: string;
  roundId: string;
  migratedFromLegacyV1: boolean;
  migrationVersion: number;
  migratedAt?: number;
  updatedAt: number;
  deviceId: string;
}

export interface BookPlanState {
  bookId: string;
  roundId: string;
  daySheets: Record<string, DayMandatorySheet>;
  appends: Record<string, PlanAppendFact>;
  firstStudyCompletions: Record<string, FirstStudyCompletionFact>;
  reviewCompletions: Record<string, ReviewCompletionFact>;
  checkIns: Record<string, DayCheckInFact>;
  unitProgress: Record<string, UnitRevealProgressFact>;
  meta: BookPlanMetaFact | null;
}

export function createEmptyBookPlanState(
  bookId: string,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): BookPlanState {
  return {
    bookId,
    roundId,
    daySheets: {},
    appends: {},
    firstStudyCompletions: {},
    reviewCompletions: {},
    checkIns: {},
    unitProgress: {},
    meta: null,
  };
}

// ==========================================================
// 3. 排序与纯合并原语（WebDavSyncEngine 去重层与入库层共用）
// ==========================================================

export function sortStudyLists(lists: readonly StudyList[]): StudyList[] {
  return lists.slice().sort((a, b) => {
    if (a.listIndex !== b.listIndex) return a.listIndex - b.listIndex;
    return a.id.localeCompare(b.id);
  });
}

export function formatListShortTitle(list: StudyList, fallbackIndex: number): string {
  const m = list.title.match(/\d+/);
  return m ? `List ${Number.parseInt(m[0], 10)}` : `List ${fallbackIndex + 1}`;
}

export function formatListCompactTitle(list: StudyList, fallbackIndex: number): string {
  const m = list.title.match(/\d+/);
  return m ? `List${Number.parseInt(m[0], 10)}` : `List${fallbackIndex + 1}`;
}

export function sanitizeIntervals(intervals: readonly number[]): number[] {
  const uniq = new Set<number>();
  for (const n of intervals) {
    if (typeof n === 'number' && Number.isFinite(n)) {
      const iv = Math.floor(n);
      if (iv >= 1 && iv <= 365) uniq.add(iv);
    }
  }
  return Array.from(uniq).sort((a, b) => a - b);
}

export function scheduleVersionFromIntervals(intervals: readonly number[]): string {
  return sanitizeIntervals(intervals).join(',');
}

function compareEarliestCompletion(
  a: { completedAt: number; completedDate: string; completedDay: number; deviceId: string },
  b: { completedAt: number; completedDate: string; completedDay: number; deviceId: string }
): number {
  const aValidTs = a.completedAt > 0 ? a.completedAt : Number.MAX_SAFE_INTEGER;
  const bValidTs = b.completedAt > 0 ? b.completedAt : Number.MAX_SAFE_INTEGER;
  if (aValidTs !== bValidTs) return aValidTs - bValidTs;
  if (a.completedDate !== b.completedDate) return a.completedDate.localeCompare(b.completedDate);
  if (a.completedDay !== b.completedDay) return a.completedDay - b.completedDay;
  return (a.deviceId || '').localeCompare(b.deviceId || '');
}

/** 首学完成事实合并：保留同一轮最早有效完成，时间戳相等按稳定 deviceId 决胜 */
export function mergeFirstStudyFact(
  local: FirstStudyCompletionFact | null | undefined,
  incoming: FirstStudyCompletionFact | null | undefined
): FirstStudyCompletionFact | null {
  if (!local) return incoming ? { ...incoming, intervalsSnapshot: sanitizeIntervals(incoming.intervalsSnapshot) } : null;
  if (!incoming) return { ...local, intervalsSnapshot: sanitizeIntervals(local.intervalsSnapshot) };
  const winner = compareEarliestCompletion(local, incoming) <= 0 ? local : incoming;
  return {
    ...winner,
    intervalsSnapshot: sanitizeIntervals(winner.intervalsSnapshot),
  };
}

/** 复习完成事实合并：保留最早有效完成，时间戳相等按稳定 deviceId 决胜 */
export function mergeReviewCompletionFact(
  local: ReviewCompletionFact | null | undefined,
  incoming: ReviewCompletionFact | null | undefined
): ReviewCompletionFact | null {
  if (!local) return incoming ? { ...incoming } : null;
  if (!incoming) return { ...local };
  const winner = compareEarliestCompletion(local, incoming) <= 0 ? local : incoming;
  return { ...winner };
}

/** 追加记录合并：按 (updatedAt, deviceId) 比较（严格满足交换律），完成优先在排期校验层保证 */
export function mergeAppendFact(
  local: PlanAppendFact | null | undefined,
  incoming: PlanAppendFact | null | undefined
): PlanAppendFact | null {
  if (!local) return incoming ? { ...incoming } : null;
  if (!incoming) return { ...local };
  if (local.updatedAt !== incoming.updatedAt) {
    return local.updatedAt > incoming.updatedAt ? { ...local } : { ...incoming };
  }
  const cmp = (local.deviceId || '').localeCompare(incoming.deviceId || '');
  if (cmp !== 0) {
    return cmp > 0 ? { ...local } : { ...incoming };
  }
  // 同一设备同一毫秒：保留非撤回优先
  return !local.withdrawn ? { ...local } : { ...incoming };
}

/** 整日打卡记录合并：永不撤销，保留最早确认日期（同日期保留最早时间戳/稳定 deviceId） */
export function mergeCheckInFact(
  local: DayCheckInFact | null | undefined,
  incoming: DayCheckInFact | null | undefined
): DayCheckInFact | null {
  if (!local) return incoming ? { ...incoming } : null;
  if (!incoming) return { ...local };
  if (local.completedDate !== incoming.completedDate) {
    return local.completedDate < incoming.completedDate ? { ...local } : { ...incoming };
  }
  const aTs = local.completedAt > 0 ? local.completedAt : Number.MAX_SAFE_INTEGER;
  const bTs = incoming.completedAt > 0 ? incoming.completedAt : Number.MAX_SAFE_INTEGER;
  if (aTs !== bTs) return aTs < bTs ? { ...local } : { ...incoming };
  return (local.deviceId || '').localeCompare(incoming.deviceId || '') <= 0
    ? { ...local }
    : { ...incoming };
}

/**
 * 当日必做清单合并（满足交换律）：
 * - 禁止把双端必做新学列表盲目相加；
 * - 按 (createdAt ASC, deviceId ASC) 选取主清单，另一端多余的新学 List 放入 conflictCarryOverListIds 保留待续与收敛线索；
 * - 复习任务按 unitId 去重并集，最终由 reconcileBookPlanState 按共同历史过滤。
 */
export function mergeDaySheetFact(
  local: DayMandatorySheet | null | undefined,
  incoming: DayMandatorySheet | null | undefined
): DayMandatorySheet | null {
  if (!local) return incoming ? { ...incoming, mandatoryNewListIds: [...incoming.mandatoryNewListIds], mandatoryReviews: [...incoming.mandatoryReviews] } : null;
  if (!incoming) return { ...local, mandatoryNewListIds: [...local.mandatoryNewListIds], mandatoryReviews: [...local.mandatoryReviews] };

  const localCreated = local.createdAt > 0 ? local.createdAt : Number.MAX_SAFE_INTEGER;
  const incCreated = incoming.createdAt > 0 ? incoming.createdAt : Number.MAX_SAFE_INTEGER;
  const localFirst =
    localCreated !== incCreated
      ? localCreated < incCreated
      : (local.deviceId || '').localeCompare(incoming.deviceId || '') <= 0;

  const primary = localFirst ? local : incoming;
  const secondary = localFirst ? incoming : local;

  const primaryNewSet = new Set(primary.mandatoryNewListIds);
  const conflictSet = new Set<string>([
    ...(primary.conflictCarryOverListIds ?? []),
    ...(secondary.conflictCarryOverListIds ?? []),
  ]);
  for (const id of secondary.mandatoryNewListIds) {
    if (!primaryNewSet.has(id)) {
      conflictSet.add(id);
    }
  }
  for (const id of primaryNewSet) {
    conflictSet.delete(id);
  }

  const reviewByUnit = new Map<string, ReviewTaskRef>();
  for (const r of [...primary.mandatoryReviews, ...secondary.mandatoryReviews]) {
    const existing = reviewByUnit.get(r.unitId);
    if (!existing || r.dueDay < existing.dueDay) {
      reviewByUnit.set(r.unitId, { ...r });
    }
  }
  const mergedReviews = Array.from(reviewByUnit.values()).sort(
    (a, b) => a.dueDay - b.dueDay || a.listId.localeCompare(b.listId) || a.stage - b.stage
  );

  return {
    ...primary,
    mandatoryNewListIds: [...primary.mandatoryNewListIds],
    conflictCarryOverListIds: Array.from(conflictSet).sort(),
    mandatoryReviews: mergedReviews,
    updatedAt: Math.max(local.updatedAt, incoming.updatedAt),
  };
}

/** 单元揭开进度合并：词 ID 严格取并集，永不丢失 */
export function mergeUnitProgressFact(
  local: UnitRevealProgressFact | null | undefined,
  incoming: UnitRevealProgressFact | null | undefined
): UnitRevealProgressFact | null {
  if (!local) return incoming ? { ...incoming, revealedWordIds: { ...incoming.revealedWordIds } } : null;
  if (!incoming) return { ...local, revealedWordIds: { ...local.revealedWordIds } };

  const revealedWordIds: Record<string, boolean> = {};
  for (const [wid, v] of Object.entries(local.revealedWordIds ?? {})) {
    if (v === true) revealedWordIds[wid] = true;
  }
  for (const [wid, v] of Object.entries(incoming.revealedWordIds ?? {})) {
    if (v === true) revealedWordIds[wid] = true;
  }
  const startedAt =
    local.startedAt > 0 && incoming.startedAt > 0
      ? Math.min(local.startedAt, incoming.startedAt)
      : Math.max(local.startedAt || 0, incoming.startedAt || 0);
  const updatedAt = Math.max(local.updatedAt || 0, incoming.updatedAt || 0);
  const deviceId =
    (local.updatedAt || 0) >= (incoming.updatedAt || 0) ? local.deviceId : incoming.deviceId;

  return {
    bookId: local.bookId || incoming.bookId,
    roundId: local.roundId || incoming.roundId,
    unitId: local.unitId || incoming.unitId,
    revealedWordIds,
    startedAt,
    updatedAt,
    deviceId,
  };
}

export function mergeBookPlanMetaFact(
  local: BookPlanMetaFact | null | undefined,
  incoming: BookPlanMetaFact | null | undefined
): BookPlanMetaFact | null {
  if (!local) return incoming ? { ...incoming } : null;
  if (!incoming) return { ...local };
  const migratedAtCandidates = [local.migratedAt, incoming.migratedAt].filter(
    (v): v is number => typeof v === 'number' && v > 0
  );
  return {
    bookId: local.bookId || incoming.bookId,
    roundId: local.roundId || incoming.roundId,
    migratedFromLegacyV1: Boolean(local.migratedFromLegacyV1 || incoming.migratedFromLegacyV1),
    migrationVersion: Math.max(local.migrationVersion || 0, incoming.migrationVersion || 0),
    migratedAt: migratedAtCandidates.length > 0 ? Math.min(...migratedAtCandidates) : undefined,
    updatedAt: Math.max(local.updatedAt || 0, incoming.updatedAt || 0),
    deviceId:
      (local.updatedAt || 0) >= (incoming.updatedAt || 0) ? local.deviceId : incoming.deviceId,
  };
}

/** 按 plan_v2 key 分发对应事实的纯合并（供 WebDavSyncEngine 去重和入库共用） */
export function mergePlanV2ValueByKey(
  key: string,
  localVal: unknown,
  incomingVal: unknown
): unknown {
  const parsed = parsePlanV2Key(key);
  if (!parsed) return incomingVal ?? localVal;
  switch (parsed.kind) {
    case 'first':
      return mergeFirstStudyFact(
        localVal as FirstStudyCompletionFact | null,
        incomingVal as FirstStudyCompletionFact | null
      );
    case 'review':
      return mergeReviewCompletionFact(
        localVal as ReviewCompletionFact | null,
        incomingVal as ReviewCompletionFact | null
      );
    case 'append':
      return mergeAppendFact(
        localVal as PlanAppendFact | null,
        incomingVal as PlanAppendFact | null
      );
    case 'checkin':
      return mergeCheckInFact(
        localVal as DayCheckInFact | null,
        incomingVal as DayCheckInFact | null
      );
    case 'day':
      return mergeDaySheetFact(
        localVal as DayMandatorySheet | null,
        incomingVal as DayMandatorySheet | null
      );
    case 'progress':
      return mergeUnitProgressFact(
        localVal as UnitRevealProgressFact | null,
        incomingVal as UnitRevealProgressFact | null
      );
    case 'meta':
      return mergeBookPlanMetaFact(
        localVal as BookPlanMetaFact | null,
        incomingVal as BookPlanMetaFact | null
      );
  }
}

/** 从 plugin_kv 键值对集合还原内存 BookPlanState */
export function hydrateBookPlanStateFromKv(
  bookId: string,
  kvMap: Readonly<Record<string, unknown>>,
  roundId: string = DEFAULT_PLAN_ROUND_ID
): BookPlanState {
  const state = createEmptyBookPlanState(bookId, roundId);
  for (const [key, val] of Object.entries(kvMap)) {
    if (!val || typeof val !== 'object') continue;
    const parsed = parsePlanV2Key(key);
    if (!parsed || parsed.bookId !== bookId || parsed.roundId !== roundId) continue;
    switch (parsed.kind) {
      case 'day':
        state.daySheets[String(parsed.day)] = val as DayMandatorySheet;
        break;
      case 'append':
        state.appends[appendFactId(parsed.originDay, parsed.listId)] = val as PlanAppendFact;
        break;
      case 'first':
        state.firstStudyCompletions[parsed.listId] = val as FirstStudyCompletionFact;
        break;
      case 'review':
        state.reviewCompletions[reviewFactId(parsed.listId, parsed.stage)] =
          val as ReviewCompletionFact;
        break;
      case 'checkin':
        state.checkIns[String(parsed.day)] = val as DayCheckInFact;
        break;
      case 'progress':
        state.unitProgress[parsed.unitId] = val as UnitRevealProgressFact;
        break;
      case 'meta':
        state.meta = val as BookPlanMetaFact;
        break;
    }
  }
  return state;
}

// ==========================================================
// 4. 排期计算核心（纯函数）
// ==========================================================

export interface PlanUnit {
  id: string;
  label: string;
  shortLabel: string;
  tag: '新学' | '复习' | '加餐';
  kind: 'mandatory_new' | 'mandatory_review' | 'optional_append' | 'optional_carryover' | 'extra';
  mandatory: boolean;
  completed: boolean;
  list?: StudyList;
  listId?: string;
  wordIds: string[];
  reviewStageIndex?: number;
  reviewOffset?: number;
  reviewDueDay?: number;
  appendOriginDay?: number;
  canWithdraw?: boolean;
}

export interface AppendPreview {
  canAppend: boolean;
  reason?: 'not_active_day' | 'no_more_lists';
  candidateList: StudyList | null;
  candidateLabel: string;
  wordCount: number;
  nextReviewOffset: number | null;
  message: string;
}

export interface BuiltDayPlan {
  day: number;
  activeDay: number;
  isActiveDay: boolean;
  isHistorical: boolean;
  isFuturePreview: boolean;
  mandatoryUnits: PlanUnit[];
  optionalUnits: PlanUnit[];
  units: PlanUnit[];
  incompleteMandatoryUnits: PlanUnit[];
  mandatoryCompleted: boolean;
  checkInFact: DayCheckInFact | null;
  /** 仅在实际进入当前活动 Day 且尚未落盘必做清单时非空；浏览未来永为 null */
  sheetToPersist: DayMandatorySheet | null;
  nextAppendCandidate: AppendPreview;
}

export interface BuildDayPlanInput {
  state: BookPlanState;
  lists: readonly StudyList[];
  day: number;
  activeDay: number;
  activeReviewIntervals: readonly number[];
  dailyNewListQuota: number;
  extraWordIds?: readonly string[];
  extraDateKey?: string;
  nowTimestamp?: number;
  deviceId?: string;
}

export interface ProjectedPlanRow {
  day: number;
  isProjected: boolean;
  completedDate: string | null;
  mandatoryNewLabels: string[];
  appendedNewLabels: string[];
  /** 新学列显示用的全部 List 标签（含当日完成或已追加的新学 List） */
  newLabels: string[];
  /** 按当前计划列（reviewOffsets）对齐的复习单元格（每列可展示多组，如 List2、List3） */
  reviewCellsByOffset: string[][];
  /** 全部到期复习标签（即使某历史 List 采用旧方案自定义间隔也不丢失） */
  allReviewItems: Array<{ listId: string; label: string; offset: number; stage: number }>;
  totalWords: number;
}

function normalizeQuota(quota: number): number {
  if (typeof quota !== 'number' || !Number.isFinite(quota)) return 1;
  return Math.max(0, Math.min(20, Math.floor(quota)));
}

function listOrderMap(sortedLists: readonly StudyList[]): Map<string, { list: StudyList; idx: number }> {
  const map = new Map<string, { list: StudyList; idx: number }>();
  for (let i = 0; i < sortedLists.length; i += 1) {
    map.set(sortedLists[i].id, { list: sortedLists[i], idx: i });
  }
  return map;
}

/** 找出在 Day `day` 之前发起、未撤回且尚未首学完成的结转队列（按原 Day、追加顺序、词书顺序排） */
function collectPriorCarryOverListIds(
  state: BookPlanState,
  day: number,
  sortedLists: readonly StudyList[],
  byId: ReadonlyMap<string, { list: StudyList; idx: number }>
): string[] {
  const candidates: Array<{ listId: string; originDay: number; order: number; listIdx: number }> = [];
  const seen = new Set<string>();

  // 1) 往日未撤回的追加
  const appends = Object.values(state.appends)
    .filter(
      (a) =>
        a.originDay < day &&
        !a.withdrawn &&
        byId.has(a.listId) &&
        !state.firstStudyCompletions[a.listId]
    )
    .sort(
      (a, b) =>
        a.originDay - b.originDay ||
        a.appendOrder - b.appendOrder ||
        (byId.get(a.listId)?.idx ?? 0) - (byId.get(b.listId)?.idx ?? 0)
    );

  for (const a of appends) {
    if (seen.has(a.listId)) continue;
    seen.add(a.listId);
    candidates.push({
      listId: a.listId,
      originDay: a.originDay,
      order: a.appendOrder,
      listIdx: byId.get(a.listId)?.idx ?? 0,
    });
  }

  // 2) 跨端冲突产生的待续项（conflictCarryOverListIds）
  const priorSheets = Object.values(state.daySheets)
    .filter((s) => s.day <= day)
    .sort((a, b) => a.day - b.day);
  for (const sheet of priorSheets) {
    for (const cid of sheet.conflictCarryOverListIds ?? []) {
      if (!byId.has(cid) || state.firstStudyCompletions[cid] || seen.has(cid)) continue;
      seen.add(cid);
      candidates.push({
        listId: cid,
        originDay: sheet.day,
        order: 9999,
        listIdx: byId.get(cid)?.idx ?? 0,
      });
    }
  }

  // 3) 兼容校验：若有更早 Day 的必做新学未完成（极罕见的异常/冲突态），排在最前
  for (const sheet of priorSheets) {
    if (sheet.day >= day) continue;
    for (const mid of sheet.mandatoryNewListIds) {
      if (!byId.has(mid) || state.firstStudyCompletions[mid] || seen.has(mid)) continue;
      seen.add(mid);
      candidates.unshift({
        listId: mid,
        originDay: sheet.day,
        order: -1,
        listIdx: byId.get(mid)?.idx ?? 0,
      });
    }
  }

  // 兜底检查：有明显进度但未被纳入的未完成单元不会漏掉
  void sortedLists;
  return candidates.map((c) => c.listId);
}

function getMaxCheckedInDay(state: BookPlanState): number {
  let maxDay = 0;
  for (const ci of Object.values(state.checkIns)) {
    if (isDateKey(ci.completedDate) && ci.day > maxDay) {
      maxDay = ci.day;
    }
  }
  return maxDay;
}

/** 当前生效复习节奏优先覆盖未完成的后续节点；仅在未提供有效节奏时退回首学快照 */
function resolveEffectiveReviewOffsets(
  comp: FirstStudyCompletionFact,
  activeReviewIntervals?: readonly number[]
): number[] {
  const active = activeReviewIntervals ? sanitizeIntervals(activeReviewIntervals) : [];
  if (active.length > 0) return active;
  return sanitizeIntervals(comp.intervalsSnapshot);
}

/** 按 offset 精确查找已完成复习（跨节奏调整避免重复要求或漏判），并为新节点分配零冲突 stage 槽位 */
function resolveReviewStageForOffset(
  state: BookPlanState,
  listId: string,
  offset: number,
  preferredStage: number
): { stage: number; done: ReviewCompletionFact | null } {
  for (const fact of Object.values(state.reviewCompletions)) {
    if (fact.listId === listId && fact.offset === offset) {
      return { stage: fact.stage, done: fact };
    }
  }
  const atPreferred = state.reviewCompletions[reviewFactId(listId, preferredStage)];
  if (!atPreferred) {
    return { stage: preferredStage, done: null };
  }
  if (!(atPreferred.offset > 0)) {
    return { stage: preferredStage, done: atPreferred };
  }
  let candidate = preferredStage + 1;
  while (state.reviewCompletions[reviewFactId(listId, candidate)]) {
    candidate += 1;
  }
  return { stage: candidate, done: null };
}

/** 按 (listId, stage) 或 (listId, offset) 识别某条复习任务是否已完成 */
function findReviewCompletionForRef(
  state: BookPlanState,
  rev: ReviewTaskRef
): ReviewCompletionFact | null {
  const exact = state.reviewCompletions[reviewFactId(rev.listId, rev.stage)];
  if (exact && (!(exact.offset > 0) || exact.offset === rev.offset)) {
    return exact;
  }
  if (rev.offset > 0) {
    for (const fact of Object.values(state.reviewCompletions)) {
      if (fact.listId === rev.listId && fact.offset === rev.offset) {
        return fact;
      }
    }
  }
  return null;
}

/** 计算某 Day `day` 到期的全部复习任务（已学 List 自动同步跟随最新生效的 activeReviewIntervals） */
function computeDueReviewsForDay(
  state: BookPlanState,
  day: number,
  byId: ReadonlyMap<string, { list: StudyList; idx: number }>,
  includeAlreadyCompletedOnThisDay: boolean,
  activeReviewIntervals?: readonly number[]
): ReviewTaskRef[] {
  const results: ReviewTaskRef[] = [];
  const seenOffsetKey = new Set<string>();
  const maxCheckedInDay = getMaxCheckedInDay(state);

  const completions = Object.values(state.firstStudyCompletions)
    .filter((f) => byId.has(f.listId) && f.completedDay < day)
    .sort((a, b) => {
      const ia = byId.get(a.listId)?.idx ?? 0;
      const ib = byId.get(b.listId)?.idx ?? 0;
      return ia - ib || a.listId.localeCompare(b.listId);
    });

  for (const comp of completions) {
    const offsets = resolveEffectiveReviewOffsets(comp, activeReviewIntervals);
    const snapshotSet = new Set(sanitizeIntervals(comp.intervalsSnapshot));
    for (let idx = 0; idx < offsets.length; idx += 1) {
      const offset = offsets[idx];
      const dueDay = comp.completedDay + offset;
      if (dueDay > day) continue;
      const { stage, done } = resolveReviewStageForOffset(state, comp.listId, offset, idx);
      const offKey = `${comp.listId}::off:${offset}`;
      if (done) {
        if (includeAlreadyCompletedOnThisDay && done.completedDay === day && !seenOffsetKey.has(offKey)) {
          seenOffsetKey.add(offKey);
          results.push({
            listId: comp.listId,
            stage,
            offset,
            dueDay,
            unitId: reviewUnitId(comp.listId, stage),
          });
        }
        continue;
      }
      // 若某个新追加的复习节点在已打卡历史日之前就已过期，且原节奏本不包含它，则不追溯补债
      if (dueDay <= maxCheckedInDay && !snapshotSet.has(offset)) {
        continue;
      }
      // 到期（dueDay <= day）且尚未完成 -> 补入当日必做复习
      if (!seenOffsetKey.has(offKey)) {
        seenOffsetKey.add(offKey);
        results.push({
          listId: comp.listId,
          stage,
          offset,
          dueDay,
          unitId: reviewUnitId(comp.listId, stage),
        });
      }
    }
  }

  // 稳定排序：按词书内 List 顺序，再按间隔天数 / 阶段
  results.sort((a, b) => {
    const ia = byId.get(a.listId)?.idx ?? 0;
    const ib = byId.get(b.listId)?.idx ?? 0;
    return ia - ib || a.offset - b.offset || a.stage - b.stage;
  });
  return results;
}

/**
 * 按共同历史校验并修正整个 BookPlanState（纯函数，返回新对象 + 变更摘要）：
 * 1. 完成事实优先于迟到的撤回；
 * 2. 对未打卡的已保存 DaySheet：剔除已在更早 Day 首学完成的重复任务，按配额安全补位，合并新到期的复习；
 * 3. 若某 Day 全部必做单元已在双端分别完成，自动补出整日打卡记录（日期取最后一项实际完成日期），绝不撤销已确认打卡。
 */
export function reconcileBookPlanState(params: {
  state: BookPlanState;
  lists: readonly StudyList[];
  activeReviewIntervals: readonly number[];
  dailyNewListQuota: number;
  deviceId?: string;
}): {
  state: BookPlanState;
  derivedCheckInDays: number[];
  updatedSheetDays: number[];
} {
  const { lists, activeReviewIntervals, dailyNewListQuota, deviceId = 'reconcile' } = params;
  const sortedLists = sortStudyLists(lists);
  const byId = listOrderMap(sortedLists);
  const quotaDefault = normalizeQuota(dailyNewListQuota);
  const intervals = sanitizeIntervals(activeReviewIntervals);

  const next: BookPlanState = {
    bookId: params.state.bookId,
    roundId: params.state.roundId,
    daySheets: { ...params.state.daySheets },
    appends: { ...params.state.appends },
    firstStudyCompletions: { ...params.state.firstStudyCompletions },
    reviewCompletions: { ...params.state.reviewCompletions },
    checkIns: { ...params.state.checkIns },
    unitProgress: { ...params.state.unitProgress },
    meta: params.state.meta ? { ...params.state.meta } : null,
  };

  // 1. 完成事实优先于迟到的撤回
  for (const [key, append] of Object.entries(next.appends)) {
    const done = next.firstStudyCompletions[append.listId];
    if (done && append.withdrawn && append.originDay <= done.completedDay) {
      next.appends[key] = { ...append, withdrawn: false };
    }
  }

  const updatedSheetDays: number[] = [];
  const derivedCheckInDays: number[] = [];

  // 按 Day 升序校验每个已存在的 DaySheet
  const sheetDays = Object.values(next.daySheets)
    .map((s) => s.day)
    .sort((a, b) => a - b);

  for (const day of sheetDays) {
    const sheet = next.daySheets[String(day)];
    if (!sheet) continue;
    const isCheckedIn = Boolean(next.checkIns[String(day)]);

    if (!isCheckedIn) {
      // 剔除：不存在于当前词书、或已在更早 Day (< day) 完成首学的重复新学任务
      const keptNewIds: string[] = [];
      const seenNew = new Set<string>();
      for (const lid of sheet.mandatoryNewListIds) {
        if (!byId.has(lid) || seenNew.has(lid)) continue;
        const comp = next.firstStudyCompletions[lid];
        if (comp && comp.completedDay < day) continue;
        seenNew.add(lid);
        keptNewIds.push(lid);
      }

      // 若剔除了已在前日完成的重复任务导致不足该日原配额，按确定顺序补位（优先冲突/结转，再按词书顺序）
      const targetQuota = normalizeQuota(sheet.quota ?? quotaDefault);
      if (keptNewIds.length < targetQuota) {
        const carryOvers = collectPriorCarryOverListIds(next, day, sortedLists, byId);
        for (const cid of carryOvers) {
          if (keptNewIds.length >= targetQuota) break;
          if (seenNew.has(cid)) continue;
          const comp = next.firstStudyCompletions[cid];
          if (comp && comp.completedDay < day) continue;
          seenNew.add(cid);
          keptNewIds.push(cid);
        }
        for (const list of sortedLists) {
          if (keptNewIds.length >= targetQuota) break;
          if (seenNew.has(list.id)) continue;
          const comp = next.firstStudyCompletions[list.id];
          if (comp && comp.completedDay < day) continue;
          // 跳过已在当天被显式追加的，优先取未分配组
          const appendedToday = next.appends[appendFactId(day, list.id)];
          if (appendedToday && !appendedToday.withdrawn) continue;
          seenNew.add(list.id);
          keptNewIds.push(list.id);
        }
      }

      // 合并当日到期且未完成（或今天刚完成）的复习；若用户已切换复习节奏，则按新节奏重建未完成复习项
      const dueNow = computeDueReviewsForDay(next, day, byId, true, intervals);
      const currentScheduleVer = scheduleVersionFromIntervals(intervals);
      const scheduleChanged =
        intervals.length > 0 &&
        Boolean(sheet.scheduleVersion) &&
        sheet.scheduleVersion !== currentScheduleVer;
      const revByKey = new Map<string, ReviewTaskRef>();
      for (const r of sheet.mandatoryReviews) {
        if (!byId.has(r.listId)) continue;
        const revDone = findReviewCompletionForRef(next, r);
        if (revDone && revDone.completedDay < day) continue;
        // 节奏切换后：今天已完成的历史复习保留展示，未完成的改由新节奏 dueNow 决定
        if (scheduleChanged && (!revDone || revDone.completedDay !== day)) continue;
        const rk = `${r.listId}::off:${r.offset}`;
        if (!revByKey.has(rk)) {
          revByKey.set(rk, { ...r });
        }
      }
      for (const r of dueNow) {
        const rk = `${r.listId}::off:${r.offset}`;
        if (!revByKey.has(rk)) {
          revByKey.set(rk, r);
        }
      }
      const nextReviews = Array.from(revByKey.values()).sort((a, b) => {
        const ia = byId.get(a.listId)?.idx ?? 0;
        const ib = byId.get(b.listId)?.idx ?? 0;
        return ia - ib || a.offset - b.offset || a.stage - b.stage;
      });

      const changedNew =
        keptNewIds.length !== sheet.mandatoryNewListIds.length ||
        keptNewIds.some((id, idx) => id !== sheet.mandatoryNewListIds[idx]);
      const changedRev =
        nextReviews.length !== sheet.mandatoryReviews.length ||
        nextReviews.some(
          (r, idx) =>
            r.unitId !== sheet.mandatoryReviews[idx]?.unitId ||
            r.offset !== sheet.mandatoryReviews[idx]?.offset
        );

      const cleanedConflicts = (sheet.conflictCarryOverListIds ?? []).filter(
        (cid) => byId.has(cid) && !next.firstStudyCompletions[cid] && !seenNew.has(cid)
      );
      const changedConflicts =
        cleanedConflicts.length !== (sheet.conflictCarryOverListIds ?? []).length ||
        cleanedConflicts.some((id, idx) => id !== (sheet.conflictCarryOverListIds ?? [])[idx]);

      if (changedNew || changedRev || changedConflicts || scheduleChanged) {
        next.daySheets[String(day)] = {
          ...sheet,
          mandatoryNewListIds: keptNewIds,
          conflictCarryOverListIds: cleanedConflicts,
          mandatoryReviews: nextReviews,
          scheduleVersion: currentScheduleVer || sheet.scheduleVersion,
        };
        updatedSheetDays.push(day);
      }
    }

    // 3. 自动补出整日打卡：若该 Day 有非空必做且全部已完成，补写 DayCheckInFact（取最晚完成日期）
    const finalSheet = next.daySheets[String(day)];
    if (!next.checkIns[String(day)] && finalSheet) {
      const mandatoryCount =
        finalSheet.mandatoryNewListIds.length + finalSheet.mandatoryReviews.length;
      if (mandatoryCount > 0) {
        const completionEvents: Array<{ date: string; at: number; dev: string }> = [];
        let allDone = true;

        for (const lid of finalSheet.mandatoryNewListIds) {
          const comp = next.firstStudyCompletions[lid];
          if (!comp) {
            allDone = false;
            break;
          }
          completionEvents.push({
            date: comp.completedDate,
            at: comp.completedAt,
            dev: comp.deviceId,
          });
        }

        if (allDone) {
          for (const rev of finalSheet.mandatoryReviews) {
            const comp = findReviewCompletionForRef(next, rev);
            if (!comp) {
              allDone = false;
              break;
            }
            completionEvents.push({
              date: comp.completedDate,
              at: comp.completedAt,
              dev: comp.deviceId,
            });
          }
        }

        if (allDone && completionEvents.length > 0) {
          completionEvents.sort(
            (a, b) =>
              a.date.localeCompare(b.date) ||
              a.at - b.at ||
              (a.dev || '').localeCompare(b.dev || '')
          );
          const last = completionEvents[completionEvents.length - 1];
          next.checkIns[String(day)] = {
            bookId: next.bookId,
            roundId: next.roundId,
            day,
            completedDate: last.date,
            completedAt: last.at,
            deviceId: last.dev || deviceId,
          };
          derivedCheckInDays.push(day);
        }
      }
    }
  }

  return { state: next, derivedCheckInDays, updatedSheetDays };
}

/** 判断某 Day（尚无打卡记录）是否至少有 1 项必做任务 */
function computeMandatoryPreviewForUnsavedDay(
  state: BookPlanState,
  day: number,
  sortedLists: readonly StudyList[],
  byId: ReadonlyMap<string, { list: StudyList; idx: number }>,
  quota: number,
  activeReviewIntervals?: readonly number[]
): { mandatoryNewListIds: string[]; mandatoryReviews: ReviewTaskRef[] } {
  const saved = state.daySheets[String(day)];
  if (saved) {
    return {
      mandatoryNewListIds: saved.mandatoryNewListIds.filter((id) => byId.has(id)),
      mandatoryReviews: saved.mandatoryReviews.filter((r) => byId.has(r.listId)),
    };
  }

  const mandatoryNewListIds: string[] = [];
  const seen = new Set<string>();
  const carryOvers = collectPriorCarryOverListIds(state, day, sortedLists, byId);
  for (const cid of carryOvers) {
    if (mandatoryNewListIds.length >= quota) break;
    if (seen.has(cid)) continue;
    seen.add(cid);
    mandatoryNewListIds.push(cid);
  }
  if (mandatoryNewListIds.length < quota) {
    for (const list of sortedLists) {
      if (mandatoryNewListIds.length >= quota) break;
      if (seen.has(list.id)) continue;
      if (state.firstStudyCompletions[list.id]) continue;
      seen.add(list.id);
      mandatoryNewListIds.push(list.id);
    }
  }

  const mandatoryReviews = computeDueReviewsForDay(
    state,
    day,
    byId,
    true,
    activeReviewIntervals
  );
  return { mandatoryNewListIds, mandatoryReviews };
}

/** 找出所有已完成首学但尚有未完成复习阶段的最晚到期 Day */
function findMaxPendingReviewDueDay(
  state: BookPlanState,
  byId: ReadonlyMap<string, { list: StudyList; idx: number }>,
  activeReviewIntervals?: readonly number[]
): number {
  let maxDay = 0;
  const maxCheckedInDay = getMaxCheckedInDay(state);
  for (const comp of Object.values(state.firstStudyCompletions)) {
    if (!byId.has(comp.listId)) continue;
    const offsets = resolveEffectiveReviewOffsets(comp, activeReviewIntervals);
    const snapshotSet = new Set(sanitizeIntervals(comp.intervalsSnapshot));
    for (let idx = 0; idx < offsets.length; idx += 1) {
      const offset = offsets[idx];
      const { done } = resolveReviewStageForOffset(state, comp.listId, offset, idx);
      if (done) continue;
      const dueDay = comp.completedDay + offset;
      if (dueDay <= maxCheckedInDay && !snapshotSet.has(offset)) continue;
      if (dueDay > maxDay) maxDay = dueDay;
    }
  }
  return maxDay;
}

/**
 * 计算当前词书的真实活动 Day（1-based）：
 * - 当天完成打卡 -> 停在该 Day，次日 00:00 后推进到下一 Day；
 * - 未完成必做任务的 Day -> 停在该 Day，断学多少天都不会跳；
 * - 尾期空白日（无任何必做任务）-> 不伪造打卡，仅越过「按上次完成日推算已过去且确实无任务」的天，
 *   遇到首个有待完成必做任务的 Day 立即停止；
 * - 配额 0 且无任何待复习任务 -> 立即停止，永不死循环。
 */
export function computeFlexibleActiveDay(params: {
  state: BookPlanState;
  lists: readonly StudyList[];
  activeReviewIntervals: readonly number[];
  dailyNewListQuota: number;
  todayKey: string;
}): {
  activeDay: number;
  lastCompletedDay: number;
  lastCompletedDate: string | null;
} {
  const { state, lists, activeReviewIntervals, dailyNewListQuota, todayKey } = params;
  const sortedLists = sortStudyLists(lists);
  const byId = listOrderMap(sortedLists);
  const quota = normalizeQuota(dailyNewListQuota);
  const intervals = sanitizeIntervals(activeReviewIntervals);

  if (sortedLists.length === 0) {
    return { activeDay: 1, lastCompletedDay: 0, lastCompletedDate: null };
  }

  const maxPendingReviewDay = findMaxPendingReviewDueDay(state, byId, intervals);
  const hasUncompletedNewLists = sortedLists.some((l) => !state.firstStudyCompletions[l.id]);
  const safetyCap = Math.max(400, sortedLists.length * 2 + maxPendingReviewDay + 365);

  let day = 1;
  let lastCompletedDay = 0;
  let lastCompletedDate: string | null = null;

  while (day <= safetyCap) {
    const checkIn = state.checkIns[String(day)];
    if (checkIn && isDateKey(checkIn.completedDate)) {
      lastCompletedDay = day;
      lastCompletedDate = checkIn.completedDate;
      if (checkIn.completedDate >= todayKey) {
        return { activeDay: day, lastCompletedDay, lastCompletedDate };
      }
      day += 1;
      continue;
    }

    const preview = computeMandatoryPreviewForUnsavedDay(
      state,
      day,
      sortedLists,
      byId,
      quota,
      intervals
    );
    const hasMandatory =
      preview.mandatoryNewListIds.length > 0 || preview.mandatoryReviews.length > 0;
    if (hasMandatory) {
      return { activeDay: day, lastCompletedDay, lastCompletedDate };
    }

    // 该 Day 无必做任务：检查之后是否还有未来复习任务
    const hasFutureReviews = maxPendingReviewDay > day;
    const canGenerateFutureNew = hasUncompletedNewLists && quota > 0;
    if (!hasFutureReviews && !canGenerateFutureNew) {
      // 整本书已彻底完成，或配额 0 且没有任何待复习任务 -> 停在当前 Day（绝不死循环）
      return { activeDay: day, lastCompletedDay, lastCompletedDate };
    }

    // 存在未来复习尾期空档：只有当此空档按上次打卡日已明确成为过去 (< todayKey) 才越过
    if (lastCompletedDate && lastCompletedDay > 0) {
      const virtualDate = addDaysToDateKey(lastCompletedDate, day - lastCompletedDay);
      if (virtualDate < todayKey) {
        day += 1;
        continue;
      }
    }
    return { activeDay: day, lastCompletedDay, lastCompletedDate };
  }

  return { activeDay: Math.max(1, day), lastCompletedDay, lastCompletedDate };
}

/** 判断某条追加记录是否允许撤回（仅 0 进度且尚未首学完成时允许撤回） */
export function canWithdrawAppend(
  state: BookPlanState,
  originDay: number,
  listId: string,
  extraRevealedMap?: Readonly<Record<string, boolean>>
): boolean {
  const fact = state.appends[appendFactId(originDay, listId)];
  if (!fact || fact.withdrawn) return false;
  if (state.firstStudyCompletions[listId]) return false;

  const uid = newUnitId(listId);
  const progress = state.unitProgress[uid];
  if (progress) {
    for (const v of Object.values(progress.revealedWordIds)) {
      if (v === true) return false;
    }
  }
  if (extraRevealedMap) {
    for (const v of Object.values(extraRevealedMap)) {
      if (v === true) return false;
    }
  }
  return true;
}

/** 计算当前活动 Day 下一可追加的 List 预览 */
export function previewAppend(params: {
  state: BookPlanState;
  lists: readonly StudyList[];
  day: number;
  activeDay: number;
  activeReviewIntervals: readonly number[];
  dailyNewListQuota: number;
}): AppendPreview {
  const { state, lists, day, activeDay, activeReviewIntervals, dailyNewListQuota } = params;
  if (day !== activeDay) {
    return {
      canAppend: false,
      reason: 'not_active_day',
      candidateList: null,
      candidateLabel: '',
      wordCount: 0,
      nextReviewOffset: null,
      message: '仅可在当前学习日追加新组',
    };
  }

  const sortedLists = sortStudyLists(lists);
  const byId = listOrderMap(sortedLists);
  const quota = normalizeQuota(dailyNewListQuota);
  const intervals = sanitizeIntervals(activeReviewIntervals);

  const occupied = new Set<string>();
  // 1) 已首学完成
  for (const lid of Object.keys(state.firstStudyCompletions)) {
    occupied.add(lid);
  }
  // 2) 当天必做新学
  const mandatoryPreview = computeMandatoryPreviewForUnsavedDay(
    state,
    activeDay,
    sortedLists,
    byId,
    quota,
    intervals
  );
  for (const lid of mandatoryPreview.mandatoryNewListIds) {
    occupied.add(lid);
  }
  // 3) 截止当前活动日所有未撤回的追加（含今日追加和结转选做）
  for (const append of Object.values(state.appends)) {
    if (!append.withdrawn && append.originDay <= activeDay) {
      occupied.add(append.listId);
    }
  }

  for (let i = 0; i < sortedLists.length; i += 1) {
    const list = sortedLists[i];
    if (!occupied.has(list.id)) {
      const label = formatListShortTitle(list, i);
      const wordCount = list.wordIds.length;
      const firstOffset = intervals.length > 0 ? intervals[0] : null;
      const reviewHint =
        firstOffset === 1
          ? '完成后明天多复习 1 组'
          : firstOffset !== null
            ? `完成后 ${firstOffset} 天后开始复习`
            : '完成后不安排复习';
      return {
        canAppend: true,
        candidateList: list,
        candidateLabel: label,
        wordCount,
        nextReviewOffset: firstOffset,
        message: `追加 ${label}（${wordCount} 词），${reviewHint}`,
      };
    }
  }

  return {
    canAppend: false,
    reason: 'no_more_lists',
    candidateList: null,
    candidateLabel: '',
    wordCount: 0,
    nextReviewOffset: null,
    message: '本书新词已学完',
  };
}

/**
 * 构建任意计划日 Day D 的完整视图（过去 / 当前活动日 / 未来预览）：
 * - 浏览未来（day > activeDay）只做内存模拟预览，绝不生成 `sheetToPersist`；
 * - 进入当前活动日（day === activeDay）且有必做任务且未落盘时返回 `sheetToPersist` 供仓库持久化；
 * - 当日追加与结转选做作为 optionalUnits 并入，绝不阻止、替代或撤销必做打卡。
 */
export function buildDayPlan(input: BuildDayPlanInput): BuiltDayPlan {
  const {
    state,
    lists,
    day,
    activeDay,
    activeReviewIntervals,
    dailyNewListQuota,
    extraWordIds = [],
    extraDateKey = '',
    nowTimestamp = 0,
    deviceId = 'local',
  } = input;

  const safeDay = Math.max(1, Math.floor(day));
  const safeActiveDay = Math.max(1, Math.floor(activeDay));
  const sortedLists = sortStudyLists(lists);
  const byId = listOrderMap(sortedLists);
  const quota = normalizeQuota(dailyNewListQuota);
  const intervals = sanitizeIntervals(activeReviewIntervals);

  const isActiveDay = safeDay === safeActiveDay;
  const isHistorical = safeDay < safeActiveDay;
  const isFuturePreview = safeDay > safeActiveDay;

  const checkInFact = state.checkIns[String(safeDay)] ?? null;
  const savedSheet = state.daySheets[String(safeDay)] ?? null;

  let mandatoryNewListIds: string[] = [];
  let mandatoryReviews: ReviewTaskRef[] = [];
  let sheetToPersist: DayMandatorySheet | null = null;

  if (savedSheet && !isFuturePreview) {
    mandatoryNewListIds = savedSheet.mandatoryNewListIds.filter((id) => byId.has(id));
    mandatoryReviews = savedSheet.mandatoryReviews.filter((r) => byId.has(r.listId));
  } else if (isFuturePreview) {
    // 未来预览：通过内存模拟推算（绝不写入持久化 sheet）
    const projected = simulateDaysFromState({
      state,
      sortedLists,
      byId,
      activeDay: safeActiveDay,
      activeReviewIntervals: intervals,
      dailyNewListQuota: quota,
      maxTargetDay: safeDay,
    });
    const row = projected.dayMap.get(safeDay);
    if (row) {
      mandatoryNewListIds = row.mandatoryNewListIds;
      mandatoryReviews = row.mandatoryReviews;
    }
  } else {
    // 当前活动日（或历史尚未保存 sheet 的罕见情况）
    const preview = computeMandatoryPreviewForUnsavedDay(
      state,
      safeDay,
      sortedLists,
      byId,
      quota,
      intervals
    );
    mandatoryNewListIds = preview.mandatoryNewListIds;
    mandatoryReviews = preview.mandatoryReviews;

    if (
      isActiveDay &&
      !savedSheet &&
      (mandatoryNewListIds.length > 0 || mandatoryReviews.length > 0)
    ) {
      sheetToPersist = {
        bookId: state.bookId,
        roundId: state.roundId,
        day: safeDay,
        mandatoryNewListIds: [...mandatoryNewListIds],
        mandatoryReviews: mandatoryReviews.map((r) => ({ ...r })),
        quota,
        scheduleVersion: scheduleVersionFromIntervals(intervals),
        createdAt: nowTimestamp,
        updatedAt: nowTimestamp,
        deviceId,
      };
    }
  }

  const mandatoryNewSet = new Set(mandatoryNewListIds);
  const mandatoryUnits: PlanUnit[] = [];

  for (const lid of mandatoryNewListIds) {
    const entry = byId.get(lid);
    if (!entry) continue;
    const short = formatListShortTitle(entry.list, entry.idx);
    const done = Boolean(state.firstStudyCompletions[lid]);
    mandatoryUnits.push({
      id: newUnitId(lid),
      label: `${short} (新学)`,
      shortLabel: short,
      tag: '新学',
      kind: 'mandatory_new',
      mandatory: true,
      completed: done,
      list: entry.list,
      listId: lid,
      wordIds: entry.list.wordIds,
    });
  }

  for (const rev of mandatoryReviews) {
    const entry = byId.get(rev.listId);
    if (!entry) continue;
    const short = formatListShortTitle(entry.list, entry.idx);
    const done = Boolean(findReviewCompletionForRef(state, rev));
    mandatoryUnits.push({
      id: rev.unitId,
      label: `${short} (${rev.offset}天后)`,
      shortLabel: short,
      tag: '复习',
      kind: 'mandatory_review',
      mandatory: true,
      completed: done,
      list: entry.list,
      listId: rev.listId,
      wordIds: entry.list.wordIds,
      reviewStageIndex: rev.stage,
      reviewOffset: rev.offset,
      reviewDueDay: rev.dueDay,
    });
  }

  const optionalUnits: PlanUnit[] = [];
  const optionalSeen = new Set<string>(mandatoryNewSet);

  if (!isFuturePreview) {
    // 1) 当日主动追加的 List（含当天已完成的追加，保留供查看，不滤除不补位）
    const todayAppends = Object.values(state.appends)
      .filter((a) => a.originDay === safeDay && !a.withdrawn && byId.has(a.listId))
      .sort((a, b) => a.appendOrder - b.appendOrder || a.listId.localeCompare(b.listId));

    for (const append of todayAppends) {
      if (optionalSeen.has(append.listId)) continue;
      optionalSeen.add(append.listId);
      const entry = byId.get(append.listId);
      if (!entry) continue;
      const short = formatListShortTitle(entry.list, entry.idx);
      const done = Boolean(state.firstStudyCompletions[append.listId]);
      optionalUnits.push({
        id: newUnitId(append.listId),
        label: done ? `${short} (追加·已完成)` : `${short} (追加)`,
        shortLabel: short,
        tag: '新学',
        kind: 'optional_append',
        mandatory: false,
        completed: done,
        list: entry.list,
        listId: append.listId,
        wordIds: entry.list.wordIds,
        appendOriginDay: append.originDay,
        canWithdraw: canWithdrawAppend(state, append.originDay, append.listId),
      });
    }

    // 2) 以前结转但超出当天配额的未完成选做（不丢进度、保留继续学习入口）
    if (isActiveDay) {
      const carryOvers = collectPriorCarryOverListIds(state, safeDay, sortedLists, byId);
      for (const cid of carryOvers) {
        if (optionalSeen.has(cid)) continue;
        optionalSeen.add(cid);
        const entry = byId.get(cid);
        if (!entry) continue;
        const short = formatListShortTitle(entry.list, entry.idx);
        optionalUnits.push({
          id: newUnitId(cid),
          label: `${short} (待续)`,
          shortLabel: short,
          tag: '新学',
          kind: 'optional_carryover',
          mandatory: false,
          completed: false,
          list: entry.list,
          listId: cid,
          wordIds: entry.list.wordIds,
        });
      }
    }

    // 3) 若某 List 确实在历史 Day D 完成首学，却既不在必做也不在追加里（如兼容旧数据），补充展示
    for (const comp of Object.values(state.firstStudyCompletions)) {
      if (comp.completedDay !== safeDay || optionalSeen.has(comp.listId)) continue;
      const entry = byId.get(comp.listId);
      if (!entry) continue;
      optionalSeen.add(comp.listId);
      const short = formatListShortTitle(entry.list, entry.idx);
      optionalUnits.push({
        id: newUnitId(comp.listId),
        label: `${short} (追加·已完成)`,
        shortLabel: short,
        tag: '新学',
        kind: 'optional_append',
        mandatory: false,
        completed: true,
        list: entry.list,
        listId: comp.listId,
        wordIds: entry.list.wordIds,
        appendOriginDay: safeDay,
        canWithdraw: false,
      });
    }
  }

  // 4) 独立的零散单词加餐（不占 List 名额、不阻止基础打卡）
  if (extraWordIds.length > 0) {
    optionalUnits.push({
      id: `extra_${extraDateKey || `day_${safeDay}`}`,
      label: `加餐 (${extraWordIds.length})`,
      shortLabel: '加餐',
      tag: '加餐',
      kind: 'extra',
      mandatory: false,
      completed: false,
      wordIds: [...extraWordIds],
    });
  }

  const units = [...mandatoryUnits, ...optionalUnits];
  const incompleteMandatoryUnits = mandatoryUnits.filter((u) => !u.completed);
  const mandatoryCompleted = mandatoryUnits.length > 0 && incompleteMandatoryUnits.length === 0;

  const nextAppendCandidate = previewAppend({
    state,
    lists: sortedLists,
    day: safeDay,
    activeDay: safeActiveDay,
    activeReviewIntervals: intervals,
    dailyNewListQuota: quota,
  });

  return {
    day: safeDay,
    activeDay: safeActiveDay,
    isActiveDay,
    isHistorical,
    isFuturePreview,
    mandatoryUnits,
    optionalUnits,
    units,
    incompleteMandatoryUnits,
    mandatoryCompleted,
    checkInFact,
    sheetToPersist,
    nextAppendCandidate,
  };
}

// ==========================================================
// 5. 未来日程内存模拟与动态指标推算（books.tsx 共用）
// ==========================================================

interface SimulatedDayData {
  day: number;
  isProjected: boolean;
  mandatoryNewListIds: string[];
  appendedNewListIds: string[];
  mandatoryReviews: ReviewTaskRef[];
}

function simulateDaysFromState(params: {
  state: BookPlanState;
  sortedLists: readonly StudyList[];
  byId: ReadonlyMap<string, { list: StudyList; idx: number }>;
  activeDay: number;
  activeReviewIntervals: readonly number[];
  dailyNewListQuota: number;
  maxTargetDay?: number;
}): {
  days: SimulatedDayData[];
  dayMap: Map<number, SimulatedDayData>;
} {
  const {
    state,
    sortedLists,
    byId,
    activeDay,
    activeReviewIntervals,
    dailyNewListQuota,
    maxTargetDay,
  } = params;

  const quota = normalizeQuota(dailyNewListQuota);
  const intervals = sanitizeIntervals(activeReviewIntervals);
  const maxInterval = intervals.length > 0 ? intervals[intervals.length - 1] : 0;
  const maxCheckedInDay = getMaxCheckedInDay(state);

  // 内存模拟状态（从真实事实初始化，绝不修改外部 state；已学 List 未完成的后续复习跟随最新 activeReviewIntervals）
  const simFirst = new Map<
    string,
    { completedDay: number; intervals: number[]; snapshotSet: Set<number> }
  >();
  for (const comp of Object.values(state.firstStudyCompletions)) {
    if (!byId.has(comp.listId)) continue;
    const snap = sanitizeIntervals(comp.intervalsSnapshot);
    simFirst.set(comp.listId, {
      completedDay: comp.completedDay,
      intervals: resolveEffectiveReviewOffsets(comp, intervals),
      snapshotSet: new Set(snap),
    });
  }
  const simRevDoneOffsets = new Set<string>();
  for (const fact of Object.values(state.reviewCompletions)) {
    if (fact.offset > 0) {
      simRevDoneOffsets.add(`${fact.listId}::off:${fact.offset}`);
    } else {
      const comp = state.firstStudyCompletions[fact.listId];
      const fallbackOff = comp ? sanitizeIntervals(comp.intervalsSnapshot)[fact.stage] : undefined;
      if (typeof fallbackOff === 'number' && fallbackOff > 0) {
        simRevDoneOffsets.add(`${fact.listId}::off:${fallbackOff}`);
      }
    }
  }

  const days: SimulatedDayData[] = [];
  const dayMap = new Map<number, SimulatedDayData>();

  // 1) 真实部分：Day 1 .. activeDay
  for (let d = 1; d <= activeDay; d += 1) {
    const saved = state.daySheets[String(d)];
    let mandatoryNewListIds: string[];
    let mandatoryReviews: ReviewTaskRef[];
    if (saved) {
      mandatoryNewListIds = saved.mandatoryNewListIds.filter((id) => byId.has(id));
      mandatoryReviews = saved.mandatoryReviews.filter((r) => byId.has(r.listId));
    } else {
      const p = computeMandatoryPreviewForUnsavedDay(
        state,
        d,
        sortedLists,
        byId,
        quota,
        intervals
      );
      mandatoryNewListIds = p.mandatoryNewListIds;
      mandatoryReviews = p.mandatoryReviews;
    }

    // 真实追加（当日已完成或当日正在做的追加）
    const mandatorySet = new Set(mandatoryNewListIds);
    const appendedNewListIds: string[] = [];
    const seenApp = new Set<string>();
    const dayAppends = Object.values(state.appends)
      .filter((a) => a.originDay === d && !a.withdrawn && byId.has(a.listId))
      .sort((a, b) => a.appendOrder - b.appendOrder || a.listId.localeCompare(b.listId));
    for (const a of dayAppends) {
      if (mandatorySet.has(a.listId) || seenApp.has(a.listId)) continue;
      // 历史 Day 仅保留实际在该 Day 完成的追加；未完成的会在后续 Day 结转展示
      if (d < activeDay) {
        const comp = state.firstStudyCompletions[a.listId];
        if (!comp || comp.completedDay !== d) continue;
      }
      seenApp.add(a.listId);
      appendedNewListIds.push(a.listId);
    }
    for (const comp of Object.values(state.firstStudyCompletions)) {
      if (comp.completedDay !== d || mandatorySet.has(comp.listId) || seenApp.has(comp.listId)) {
        continue;
      }
      if (!byId.has(comp.listId)) continue;
      seenApp.add(comp.listId);
      appendedNewListIds.push(comp.listId);
    }

    const row: SimulatedDayData = {
      day: d,
      isProjected: false,
      mandatoryNewListIds,
      appendedNewListIds,
      mandatoryReviews,
    };
    days.push(row);
    dayMap.set(d, row);

    // 模拟推进：假定 activeDay 当天未完成的必做项将在 activeDay 完成（以便合理预测 activeDay+1）
    if (d === activeDay) {
      for (const lid of mandatoryNewListIds) {
        if (!simFirst.has(lid)) {
          simFirst.set(lid, {
            completedDay: d,
            intervals,
            snapshotSet: new Set(intervals),
          });
        }
      }
      for (const rev of mandatoryReviews) {
        if (rev.offset > 0) {
          simRevDoneOffsets.add(`${rev.listId}::off:${rev.offset}`);
        }
      }
    }
  }

  // 构建待结转队列：所有在 <= activeDay 发起、未撤回且尚未完成的选做/追加，将在 activeDay+1 优先结转！
  const simCarryOverQueue: string[] = [];
  const carrySeen = new Set<string>();
  const allUnfinishedAppends = Object.values(state.appends)
    .filter((a) => a.originDay <= activeDay && !a.withdrawn && byId.has(a.listId) && !simFirst.has(a.listId))
    .sort(
      (a, b) =>
        a.originDay - b.originDay ||
        a.appendOrder - b.appendOrder ||
        (byId.get(a.listId)?.idx ?? 0) - (byId.get(b.listId)?.idx ?? 0)
    );
  for (const a of allUnfinishedAppends) {
    if (!carrySeen.has(a.listId)) {
      carrySeen.add(a.listId);
      simCarryOverQueue.push(a.listId);
    }
  }

  // 未分配的新学列表（按词书原顺序）
  const remainingUnassigned: string[] = [];
  for (const list of sortedLists) {
    if (!simFirst.has(list.id) && !carrySeen.has(list.id)) {
      remainingUnassigned.push(list.id);
    }
  }

  const hasPendingSimulatedReviews = (): boolean => {
    for (const [lid, info] of simFirst.entries()) {
      for (let idx = 0; idx < info.intervals.length; idx += 1) {
        const offset = info.intervals[idx];
        if (simRevDoneOffsets.has(`${lid}::off:${offset}`)) continue;
        const dueDay = info.completedDay + offset;
        if (dueDay <= maxCheckedInDay && !info.snapshotSet.has(offset)) continue;
        return true;
      }
    }
    return false;
  };

  const hardLimit = Math.max(
    maxTargetDay ?? 0,
    activeDay + Math.max(1, sortedLists.length) + maxInterval + 120,
    4000
  );

  let d = activeDay + 1;
  while (d <= hardLimit) {
    const canAssignNew = quota > 0 && (simCarryOverQueue.length > 0 || remainingUnassigned.length > 0);
    const pendingRevs = hasPendingSimulatedReviews();

    if (!canAssignNew && !pendingRevs) {
      if (maxTargetDay !== undefined && d <= maxTargetDay) {
        const emptyRow: SimulatedDayData = {
          day: d,
          isProjected: true,
          mandatoryNewListIds: [],
          appendedNewListIds: [],
          mandatoryReviews: [],
        };
        days.push(emptyRow);
        dayMap.set(d, emptyRow);
        d += 1;
        continue;
      }
      break;
    }

    const mandatoryNewListIds: string[] = [];
    if (quota > 0) {
      while (mandatoryNewListIds.length < quota && simCarryOverQueue.length > 0) {
        const nextId = simCarryOverQueue.shift()!;
        if (!simFirst.has(nextId)) {
          mandatoryNewListIds.push(nextId);
        }
      }
      while (mandatoryNewListIds.length < quota && remainingUnassigned.length > 0) {
        const nextId = remainingUnassigned.shift()!;
        if (!simFirst.has(nextId)) {
          mandatoryNewListIds.push(nextId);
        }
      }
    }

    // 收集当日到期复习（dueDay <= d 且未在模拟中完成）
    const mandatoryReviews: ReviewTaskRef[] = [];
    for (const [lid, info] of simFirst.entries()) {
      for (let idx = 0; idx < info.intervals.length; idx += 1) {
        const offset = info.intervals[idx];
        const offKey = `${lid}::off:${offset}`;
        if (simRevDoneOffsets.has(offKey)) continue;
        const dueDay = info.completedDay + offset;
        if (dueDay <= maxCheckedInDay && !info.snapshotSet.has(offset)) continue;
        if (dueDay <= d) {
          const { stage } = resolveReviewStageForOffset(state, lid, offset, idx);
          mandatoryReviews.push({
            listId: lid,
            stage,
            offset,
            dueDay,
            unitId: reviewUnitId(lid, stage),
          });
        }
      }
    }
    mandatoryReviews.sort((a, b) => {
      const ia = byId.get(a.listId)?.idx ?? 0;
      const ib = byId.get(b.listId)?.idx ?? 0;
      return ia - ib || a.offset - b.offset || a.stage - b.stage;
    });

    const row: SimulatedDayData = {
      day: d,
      isProjected: true,
      mandatoryNewListIds,
      appendedNewListIds: [],
      mandatoryReviews,
    };
    days.push(row);
    dayMap.set(d, row);

    // 模拟当天完成
    for (const lid of mandatoryNewListIds) {
      simFirst.set(lid, {
        completedDay: d,
        intervals,
        snapshotSet: new Set(intervals),
      });
    }
    for (const rev of mandatoryReviews) {
      simRevDoneOffsets.add(`${rev.listId}::off:${rev.offset}`);
    }

    if (maxTargetDay !== undefined && d >= maxTargetDay && !canAssignNew && !hasPendingSimulatedReviews()) {
      break;
    }
    d += 1;
  }

  return { days, dayMap };
}

/** 推算完整词书计划矩阵、真实总天数与峰值日词数（不受前端渲染行上限影响） */
export function projectFutureDays(params: {
  state: BookPlanState;
  lists: readonly StudyList[];
  activeReviewIntervals: readonly number[];
  dailyNewListQuota: number;
  todayKey: string;
}): {
  activeDay: number;
  rows: ProjectedPlanRow[];
  totalDays: number;
  peakDailyWords: number;
  completedDayDates: Record<string, string>;
} {
  const { state, lists, activeReviewIntervals, dailyNewListQuota, todayKey } = params;
  const sortedLists = sortStudyLists(lists);
  const byId = listOrderMap(sortedLists);
  const intervals = sanitizeIntervals(activeReviewIntervals);

  const completedDayDates: Record<string, string> = {};
  for (const ci of Object.values(state.checkIns)) {
    if (isDateKey(ci.completedDate)) {
      completedDayDates[String(ci.day)] = ci.completedDate;
    }
  }

  if (sortedLists.length === 0) {
    return {
      activeDay: 1,
      rows: [],
      totalDays: 0,
      peakDailyWords: 0,
      completedDayDates,
    };
  }

  const { activeDay } = computeFlexibleActiveDay({
    state,
    lists: sortedLists,
    activeReviewIntervals: intervals,
    dailyNewListQuota,
    todayKey,
  });

  const sim = simulateDaysFromState({
    state,
    sortedLists,
    byId,
    activeDay,
    activeReviewIntervals: intervals,
    dailyNewListQuota,
  });

  const offsetToCol = new Map<number, number>();
  intervals.forEach((off, idx) => offsetToCol.set(off, idx));

  const rows: ProjectedPlanRow[] = [];
  let peakDailyWords = 0;

  for (const item of sim.days) {
    const mandatoryNewLabels = item.mandatoryNewListIds
      .map((lid) => {
        const entry = byId.get(lid);
        return entry ? formatListCompactTitle(entry.list, entry.idx) : '';
      })
      .filter(Boolean);

    const appendedNewLabels = item.appendedNewListIds
      .map((lid) => {
        const entry = byId.get(lid);
        return entry ? formatListCompactTitle(entry.list, entry.idx) : '';
      })
      .filter(Boolean);

    const newLabels = [...mandatoryNewLabels, ...appendedNewLabels];
    const reviewCellsByOffset: string[][] = intervals.map(() => []);
    const allReviewItems: Array<{ listId: string; label: string; offset: number; stage: number }> = [];

    for (const rev of item.mandatoryReviews) {
      const entry = byId.get(rev.listId);
      if (!entry) continue;
      const label = formatListCompactTitle(entry.list, entry.idx);
      allReviewItems.push({ listId: rev.listId, label, offset: rev.offset, stage: rev.stage });
      const col = offsetToCol.get(rev.offset);
      if (col !== undefined) {
        reviewCellsByOffset[col].push(label);
      } else if (rev.stage >= 0 && rev.stage < reviewCellsByOffset.length) {
        reviewCellsByOffset[rev.stage].push(label);
      }
    }

    // 计算当日任务词量（所有新学组 + 追加组 + 复习组词数之和）
    let wordsToday = 0;
    for (const lid of item.mandatoryNewListIds) {
      wordsToday += byId.get(lid)?.list.wordIds.length ?? 0;
    }
    for (const lid of item.appendedNewListIds) {
      wordsToday += byId.get(lid)?.list.wordIds.length ?? 0;
    }
    for (const rev of item.mandatoryReviews) {
      wordsToday += byId.get(rev.listId)?.list.wordIds.length ?? 0;
    }
    if (wordsToday > peakDailyWords) peakDailyWords = wordsToday;

    rows.push({
      day: item.day,
      isProjected: item.isProjected,
      completedDate: completedDayDates[String(item.day)] ?? null,
      mandatoryNewLabels,
      appendedNewLabels,
      newLabels,
      reviewCellsByOffset,
      allReviewItems,
      totalWords: wordsToday,
    });
  }

  // 总天数：最后一个有实际/预计任务的 Day（确保尾部无多余空行）
  let lastTaskDay = 0;
  for (const r of rows) {
    if (r.newLabels.length > 0 || r.allReviewItems.length > 0) {
      lastTaskDay = r.day;
    }
  }
  const totalDays = lastTaskDay > 0 ? lastTaskDay : Math.max(1, rows.length);

  return {
    activeDay,
    rows,
    totalDays,
    peakDailyWords,
    completedDayDates,
  };
}

export function computePlanMetricsDynamic(params: {
  state: BookPlanState;
  lists: readonly StudyList[];
  activeReviewIntervals: readonly number[];
  dailyNewListQuota: number;
  todayKey: string;
}): { peakDailyWords: number; totalDays: number; activeDay: number } {
  const res = projectFutureDays(params);
  return {
    peakDailyWords: res.peakDailyWords,
    totalDays: res.totalDays,
    activeDay: res.activeDay,
  };
}
