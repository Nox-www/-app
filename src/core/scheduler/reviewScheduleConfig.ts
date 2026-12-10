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
  // 兼容旧版字段
  preset?: 'sprint_4' | 'ebbinghaus_5' | 'custom';
  customOffsets?: number[];
}

export const SCHEDULE_KV_KEY = 'study_plan_schedule_v1';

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
}

export function normalizeStoredSchedule(saved: StoredScheduleConfig | null): LoadedScheduleBundle {
  if (!saved || typeof saved !== 'object') {
    return {
      activePlanId: 'sprint_4',
      customPlans: [],
      offsets: [...PRESET_REVIEW_OFFSETS.sprint_4],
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

  return { activePlanId, customPlans, offsets };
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

/** 原子落盘新的复习节奏配置，并立即更新全局 ebbinghausScheduler（供调用方 await 后再触发 UI 刷新） */
export async function saveScheduleBundle(
  activePlanId: ActivePlanId,
  customPlans: SavedCustomPlan[]
): Promise<LoadedScheduleBundle> {
  const normalized = normalizeStoredSchedule({ activePlanId, customPlans });
  ebbinghausScheduler.setIntervalsDays(normalized.offsets);
  await PluginKVStore.set<StoredScheduleConfig>(CORE_PLUGIN_ID, SCHEDULE_KV_KEY, {
    activePlanId: normalized.activePlanId,
    customPlans: normalized.customPlans,
  });
  return normalized;
}
