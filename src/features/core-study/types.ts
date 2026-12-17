/**
 * 工单 #05 · 文件 ①  ——  src/features/core-study/types.ts
 * --------------------------------------------------------
 * 背词会话（列表遮挡模式 / 汉→英翻转闪卡模式）的内部类型。
 * 只引用 @core/contracts/types 的冻结契约，绝不改核心字段。
 */

import type {
  ExtraScheduledWord,
  StudyList,
  Word,
  WordStudyProgress,
} from '@core/contracts/types';

/** 会话里每个词的来源：新学 List / 额外加餐池 / 艾宾浩斯到期复习 */
export type SessionSourceKind = 'new_list' | 'extra_word' | 'review_word';

/** 会话里的一个可背单元 */
export interface SessionWordItem {
  /** 列表渲染唯一键（来源 + 词ID，避免同一词在不同来源下 key 冲突） */
  key: string;
  word: Word;
  source: SessionSourceKind;
  /** 所属 StudyList（额外加餐词、跨 List 复习词可能为 null） */
  listId: string | null;
  /** 来自「明日/指定日额外待背池」时携带上下文原句与译文 */
  extra: ExtraScheduledWord | null;
}

/** 列表遮挡模式的三种遮挡状态 */
export type MaskMode = 'mask_zh' | 'mask_en' | 'show_all';

/** 复习反馈（与 EbbinghausScheduler 的 ReviewFeedback 完全一致） */
export type StudyFeedback = 'know' | 'fuzzy' | 'unfamiliar' | 'mastered';

import type { PlanUnit } from '@core/scheduler/flexiblePlan';

/** 今日任务模式下的弹性计划上下文（用于整组完成时通过统一写入口落盘，指定 List 练习为 null） */
export interface SessionPlanContext {
  bookId: string;
  activeDay: number;
  lists: StudyList[];
  reviewIntervals: readonly number[];
  dailyNewListQuota: number;
  units: PlanUnit[];
}

/** 一次会话装载结果 */
export interface SessionPayload {
  dateKey: string;
  title: string;
  items: SessionWordItem[];
  /** 本次会话涉及的全部 List */
  lists: StudyList[];
  /** 顶部工具栏插槽用的主 List（没有 List 时为 null） */
  primaryList: StudyList | null;
  primaryListWords: Word[];
  /** 是否为「指定单个 List 练习」（指定练习绝不自动代打卡或登记整日完成） */
  isTargetedListPractice?: boolean;
  /** 仅今日任务模式携带，指向同一套弹性计划单元 */
  planContext?: SessionPlanContext | null;
}

/** 会话进度汇总 */
export interface SessionSummary {
  total: number;
  studied: number;
  know: number;
  fuzzy: number;
  unfamiliar: number;
  mastered: number;
}

export type ProgressMap = Record<string, WordStudyProgress>;
export type FeedbackMap = Record<string, StudyFeedback>;
