/**
 * src/core/scheduler/reviewScheduleConfig.ts
 * --------------------------------------------------------
 * 全局唯一的「复习节奏配置」读写与调度器同步层：
 *   - 词书计划页 (app/books.tsx)
 *   - 背词首页 (app/(tabs)/index.tsx)
 *   - 每日任务总装 (DailyTaskService.ts -> 测验 / 随身听 / 外部 AI Skill)
 *   - 艾宾浩斯核心状态机 (ebbinghausScheduler -> 闪卡 / 拼写判分写库)
 * 全部共享同一份持久化配置并实时驱动 ebbinghausScheduler.setIntervalsDays(...)。
 */

import { PluginKVStore } from '../database/PluginKVStore';
import { CORE_PLUGIN_ID } from '../database/schema';
import { ebbinghausScheduler } from './EbbinghausScheduler';

export type ActivePlanId = 'sprint_4' | 'ebbinghaus_5' | string;

export interface SavedCustomPlan {
  id: string;
  label: string;
  offsets: number[];
}

export interface StoredScheduleConfig {
  activePlanId: ActivePlanId;
  customPlans: SavedCustomPlan[];
  /** 熟词定期归位回顾节点（如 [7, 15, 30] 表示复习到 7/15/30 天后时，该 List 已标熟的词自动回归回顾一遍；空数组表示关闭） */
  masteredReturnDays?: number[];
  // 兼容旧版字段
  preset?: 'sprint_4' | 'ebbinghaus_5' | 'custom';
  customOffsets?: number[];
}

export const SCHEDULE_KV_KEY = 'study_plan_schedule_v1';

export const PRESET_MASTERED_RETURN_DAYS = [7, 15, 30] as const;

export const PRESET_REVIEW_OFFSETS: Record<'sprint_4' | 'ebbinghaus_5', readonly number[]> = {
  sprint_4: [1, 2, 3, 4],
  ebbinghaus_5: [1, 2, 4, 7, 15],
};

export function normalizeReviewOffsets(raw: readonly number[]): number[] {
  const uniq = new Set<number>();
  for (const n of raw) {
    if (typeof n === 'number' && Number.isFinite(n)) {
      const v = Math.round(n);
      if (v >= 1 && v <= 180) uniq.add(v);
    }
  }
  return Array.from(uniq).sort((a, b) => a - b);
}

export function formatReviewOffsetsLabel(offsets: readonly number[]): string {
  return offsets.join('/');
}

export interface LoadedScheduleBundle {
  activePlanId: ActivePlanId;
  customPlans: SavedCustomPlan[];
  offsets: number[];
  masteredReturnDays: number[];
}

export function normalizeStoredSchedule(saved: StoredScheduleConfig | null): LoadedScheduleBundle {
  if (!saved || typeof saved !== 'object') {
    return {
      activePlanId: 'sprint_4',
      customPlans: [],
      offsets: [...PRESET_REVIEW_OFFSETS.sprint_4],
      masteredReturnDays: [],
    };
  }

  let customPlans: SavedCustomPlan[] = Array.isArray(saved.customPlans)
    ? saved.customPlans
        .map((p) => {
          if (!p || typeof p.id !== 'string' || !Array.isArray(p.offsets)) return null;
          const cleaned = normalizeReviewOffsets(p.offsets);
          if (cleaned.length === 0) return null;
          return {
            id: p.id,
            label: typeof p.label === 'string' && p.label.trim() ? p.label.trim() : formatReviewOffsetsLabel(cleaned),
            offsets: cleaned,
          };
        })
        .filter((p): p is SavedCustomPlan => p !== null)
    : [];

  if (customPlans.length === 0 && Array.isArray(saved.customOffsets) && saved.customOffsets.length > 0) {
    const cleaned = normalizeReviewOffsets(saved.customOffsets);
    if (cleaned.length > 0) {
      customPlans = [
        { id: 'custom_legacy', label: formatReviewOffsetsLabel(cleaned), offsets: cleaned },
      ];
    }
  }

  let activePlanId: ActivePlanId = 'sprint_4';
  if (typeof saved.activePlanId === 'string' && saved.activePlanId.length > 0) {
    activePlanId = saved.activePlanId;
  } else if (saved.preset === 'ebbinghaus_5') {
    activePlanId = 'ebbinghaus_5';
  } else if (saved.preset === 'custom' && customPlans[0]) {
    activePlanId = customPlans[0].id;
  }

  let offsets: number[];
  if (activePlanId === 'sprint_4') {
    offsets = [...PRESET_REVIEW_OFFSETS.sprint_4];
  } else if (activePlanId === 'ebbinghaus_5') {
    offsets = [...PRESET_REVIEW_OFFSETS.ebbinghaus_5];
  } else {
    const matched = customPlans.find((p) => p.id === activePlanId);
    if (matched) {
      offsets = matched.offsets;
    } else {
      activePlanId = 'sprint_4';
      offsets = [...PRESET_REVIEW_OFFSETS.sprint_4];
    }
  }

  const masteredReturnDays = Array.isArray(saved.masteredReturnDays)
    ? normalizeReviewOffsets(saved.masteredReturnDays)
    : [];

  return { activePlanId, customPlans, offsets, masteredReturnDays };
}

/**
 * 判断某个已标「熟·移出」的单词在当前学习单元是否应当按里程碑自动归位回顾：
 * - 仅在复习单元（unitKind === 'mandatory_review' || unitKind === 'review'）且当前复习节点（reviewOffset，如 7 / 15 / 30）命中 masteredReturnDays 时返回该天数；
 * - 若用户已在本轮该复习单元中再次左滑确认「熟·移出」（alreadyDismissedInUnit === true），则本次不再展示。
 */
export function resolveMasteredReturnMilestone(params: {
  unitKind: string;
  reviewOffset?: number;
  masteredReturnDays: readonly number[];
  isMastered: boolean;
  alreadyDismissedInUnit?: boolean;
}): number | null {
  if (!params.isMastered || params.alreadyDismissedInUnit) return null;
  if (params.unitKind !== 'mandatory_review' && params.unitKind !== 'review') return null;
  if (typeof params.reviewOffset !== 'number' || !Number.isFinite(params.reviewOffset)) return null;
  const offset = Math.round(params.reviewOffset);
  if (offset <= 0) return null;
  return params.masteredReturnDays.includes(offset) ? offset : null;
}

/** 读取完整复习计划配置并同步刷新全局 EbbinghausScheduler 间隔 */
export async function loadScheduleBundle(): Promise<LoadedScheduleBundle> {
  try {
    const saved = await PluginKVStore.get<StoredScheduleConfig>(CORE_PLUGIN_ID, SCHEDULE_KV_KEY);
    const bundle = normalizeStoredSchedule(saved);
    ebbinghausScheduler.setIntervalsDays(bundle.offsets);
    return bundle;
  } catch {
    const fallback = normalizeStoredSchedule(null);
    ebbinghausScheduler.setIntervalsDays(fallback.offsets);
    return fallback;
  }
}

/** 读取当前生效的复习间隔天数数组（同时确保 ebbinghausScheduler 已同步） */
export async function loadActiveReviewOffsets(): Promise<number[]> {
  const bundle = await loadScheduleBundle();
  return bundle.offsets;
}

/** 原子落盘新的复习节奏与熟词回归配置，并立即更新全局 ebbinghausScheduler */
export async function saveScheduleBundle(
  activePlanId: ActivePlanId,
  customPlans: SavedCustomPlan[],
  masteredReturnDays?: readonly number[]
): Promise<LoadedScheduleBundle> {
  let nextReturnDays = masteredReturnDays;
  if (nextReturnDays === undefined) {
    const existing = await PluginKVStore.get<StoredScheduleConfig>(CORE_PLUGIN_ID, SCHEDULE_KV_KEY);
    nextReturnDays = Array.isArray(existing?.masteredReturnDays) ? existing.masteredReturnDays : [];
  }
  const normalized = normalizeStoredSchedule({
    activePlanId,
    customPlans,
    masteredReturnDays: [...nextReturnDays],
  });
  ebbinghausScheduler.setIntervalsDays(normalized.offsets);
  await PluginKVStore.set<StoredScheduleConfig>(CORE_PLUGIN_ID, SCHEDULE_KV_KEY, {
    activePlanId: normalized.activePlanId,
    customPlans: normalized.customPlans,
    masteredReturnDays: normalized.masteredReturnDays,
  });
  return normalized;
}

/** 独立保存「熟词定期归位回顾」天数配置（不改变当前选中的复习节奏） */
export async function saveMasteredReturnDays(
  days: readonly number[]
): Promise<LoadedScheduleBundle> {
  const current = await loadScheduleBundle();
  return saveScheduleBundle(current.activePlanId, current.customPlans, days);
}
