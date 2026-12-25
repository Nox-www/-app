/**
 * 工单 #03 · 文件 ①  ——  src/core/scheduler/EbbinghausScheduler.ts
 * --------------------------------------------------------
 * 科学艾宾浩斯遗忘曲线调度器（对标「炭炭背单词」的复习表节奏）。
 *
 * 设计要点：
 *   1. 日期一律用 "YYYY-MM-DD" 纯字符串 + 纯整数历法运算（Howard Hinnant 算法），
 *      全程不经过 Date 的时区换算 —— 从根上消灭「UTC 跨时区慢一天/快一天」的 bug。
 *   2. 默认间隔 [1, 2, 4, 7, 15, 30] 天，可用构造参数替换（不同词书可挂不同策略）。
 *   3. stage 语义：ebbinghausStage = k 表示「当前处于第 k 阶段」，
 *      该阶段对应的下次复查间隔就是 intervalsDays[k]。
 *   4. 状态流转（颜色标记）：
 *        know        -> stage + 1，落在下一阶段间隔上，标蓝 known_blue
 *        fuzzy       -> stage 不升（原地停留），明天必须再复习，标黄 fuzzy_yellow
 *        unfamiliar  -> stage 归零，明天重头再来 + 自动进生词本，标红 unfamiliar_red
 *        mastered    -> 移出复习队列（nextReviewDate = null），标绿 mastered_green
 *      走完最后一个阶段（30 天）且仍标「认识」时，自动毕业为熟词。
 */

import type {
  IScheduler,
  MasteryColorTag,
  PracticeMode,
  StudyList,
  WordStudyProgress,
} from '../contracts/types';

/** 复习反馈（与 IScheduler.calculateNextReview 的 feedback 入参完全一致） */
export type ReviewFeedback = 'know' | 'fuzzy' | 'unfamiliar' | 'mastered';

/** 默认艾宾浩斯复习间隔（天）：1 / 2 / 4 / 7 / 15 / 30 */
export const DEFAULT_INTERVALS_DAYS: readonly number[] = [1, 2, 4, 7, 15, 30];

/** 计划表的一行 */
export interface ScheduleSheetRow {
  date: string;
  newLearnListIds: string[];
  reviewListIds: string[];
}

/** 某个 List 的单个复习节点 */
export interface ReviewStageNode {
  stage: number;
  date: string;
  intervalDays: number;
}

// ==========================================================
// 1. 纯字符串日期运算（零时区依赖）
// ==========================================================

const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOOSE_DATE_KEY_PATTERN = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

const MS_PER_DAY_NUMBER_BASE = 719468;

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  if (month < 1 || month > 12) return 0;
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function isValidCivilDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) return false;
  if (day < 1) return false;
  return day <= daysInMonth(year, month);
}

/** 严格校验 "YYYY-MM-DD"（含闰年 2 月 29 日） */
export function isDateKey(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = DATE_KEY_PATTERN.exec(value);
  if (match === null) return false;
  return isValidCivilDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

/**
 * 宽松归一化：允许 "2026-1-5" 这种未补零写法，输出 "2026-01-05"。
 * 非法日期返回 null（调用方自行兜底），绝不抛错、绝不回滚到 UTC。
 */
export function coerceDateKey(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  const match = LOOSE_DATE_KEY_PATTERN.exec(trimmed);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCivilDate(year, month, day)) return null;
  return String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
}

/**
 * 公历 -> 连续天数序号（1970-01-01 = 0）。
 * 纯整数运算，与时区、夏令时、闰秒全部无关。
 */
export function civilToDayNumber(year: number, month: number, day: number): number {
  const adjustedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(adjustedYear / 400);
  const yearOfEra = adjustedYear - era * 400;
  const shiftedMonth = month + (month > 2 ? -3 : 9);
  const dayOfYear = Math.floor((153 * shiftedMonth + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - MS_PER_DAY_NUMBER_BASE;
}

/** 连续天数序号 -> 公历 */
export function dayNumberToCivil(dayNumber: number): { year: number; month: number; day: number } {
  const shifted = dayNumber + MS_PER_DAY_NUMBER_BASE;
  const era = Math.floor(shifted / 146097);
  const dayOfEra = shifted - era * 146097;
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365
  );
  const yearBase = yearOfEra + era * 400;
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthPrime = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthPrime + 2) / 5) + 1;
  const month = monthPrime + (monthPrime < 10 ? 3 : -9);
  return { year: yearBase + (month <= 2 ? 1 : 0), month, day };
}

/** "YYYY-MM-DD" -> 天数序号；非法输入抛错（编程错误应当尽早暴露） */
export function dateKeyToDayNumber(dateKey: string): number {
  const normalized = coerceDateKey(dateKey);
  if (normalized === null) {
    throw new Error('[EbbinghausScheduler] 非法日期：' + dateKey);
  }
  const parts = normalized.split('-');
  return civilToDayNumber(Number(parts[0]), Number(parts[1]), Number(parts[2]));
}

/** 天数序号 -> "YYYY-MM-DD" */
export function dayNumberToDateKey(dayNumber: number): string {
  const civil = dayNumberToCivil(dayNumber);
  return (
    String(civil.year).padStart(4, '0') +
    '-' +
    String(civil.month).padStart(2, '0') +
    '-' +
    String(civil.day).padStart(2, '0')
  );
}

/**
 * 日期加减天数（纯字符串进、纯字符串出）。
 * 2026-03-08（美国夏令时切换）/ 2026-10-25（欧洲夏令时切换）都只是普通的一天。
 */
export function addDaysToDateKey(dateKey: string, days: number): string {
  const step = Number.isFinite(days) ? Math.trunc(days) : 0;
  return dayNumberToDateKey(dateKeyToDayNumber(dateKey) + step);
}

/** to - from 的天数差（可为负） */
export function diffDays(fromDateKey: string, toDateKey: string): number {
  return dateKeyToDayNumber(toDateKey) - dateKeyToDayNumber(fromDateKey);
}

/** 两日期比较：<0 前者早，0 相同，>0 前者晚 */
export function compareDateKeys(left: string, right: string): number {
  return dateKeyToDayNumber(left) - dateKeyToDayNumber(right);
}

/** 取今天（唯一一次读取系统时钟，且只取本地年月日，绝不做 UTC 转换） */
export function todayDateKey(): string {
  const now = new Date();
  return (
    String(now.getFullYear()).padStart(4, '0') +
    '-' +
    String(now.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(now.getDate()).padStart(2, '0')
  );
}

/** 闭区间展开日期序列（供计划表/热力图用） */
export function listDateKeys(fromDateKey: string, toDateKey: string): string[] {
  const start = dateKeyToDayNumber(fromDateKey);
  const end = dateKeyToDayNumber(toDateKey);
  const result: string[] = [];
  for (let cursor = start; cursor <= end; cursor += 1) {
    result.push(dayNumberToDateKey(cursor));
  }
  return result;
}

// ==========================================================
// 2. 间隔工具
// ==========================================================

function normalizeIntervals(intervals: readonly number[]): number[] {
  const cleaned: number[] = [];
  for (const interval of intervals) {
    if (!Number.isFinite(interval)) continue;
    const days = Math.trunc(interval);
    if (days <= 0) continue;
    if (cleaned.indexOf(days) >= 0) continue;
    cleaned.push(days);
  }
  cleaned.sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned : DEFAULT_INTERVALS_DAYS.slice();
}

function clampStage(stage: number, maxStage: number): number {
  if (!Number.isFinite(stage)) return 0;
  const integer = Math.trunc(stage);
  if (integer < 0) return 0;
  if (integer > maxStage) return maxStage;
  return integer;
}

// ==========================================================
// 3. 调度器本体（实现全局冻结契约 IScheduler）
// ==========================================================

export class EbbinghausScheduler implements IScheduler {
  public readonly id: string;
  public readonly intervalsDays: number[];

  constructor(id: string = 'ebbinghaus-carbon', intervalsDays: readonly number[] = DEFAULT_INTERVALS_DAYS) {
    this.id = id.trim().length > 0 ? id.trim() : 'ebbinghaus-carbon';
    this.intervalsDays = normalizeIntervals(intervalsDays);
  }

  /** 动态更新全局复习间隔（使词书计划页切换冲刺/艾宾浩斯/自定义胶囊时，全 App 调度器实时同步） */
  public setIntervalsDays(intervals: readonly number[]): void {
    const next = normalizeIntervals(intervals);
    this.intervalsDays.splice(0, this.intervalsDays.length, ...next);
  }

  /** 最高阶段索引（默认 5，对应 30 天） */
  public getMaxStage(): number {
    return this.intervalsDays.length - 1;
  }

  /** 某阶段对应的复查间隔天数；越界返回 null（表示已走完全程） */
  public getStageIntervalDays(stage: number): number | null {
    if (!Number.isFinite(stage)) return null;
    const index = Math.trunc(stage);
    if (index < 0 || index >= this.intervalsDays.length) return null;
    return this.intervalsDays[index];
  }

  /** 预测「处于该阶段时，下一次复习是哪天」；已走完全程返回 null */
  public predictNextReviewDate(stage: number, fromDateKey: string): string | null {
    const interval = this.getStageIntervalDays(stage);
    if (interval === null) return null;
    return addDaysToDateKey(fromDateKey, interval);
  }

  /**
   * 核心状态机：给定当前进度 + 本次反馈，算出新的 stage / nextReviewDate / colorTag。
   * 纯函数，不读写数据库、不读系统时钟（今天由调用方传入）。
   */
  public calculateNextReview(
    current: WordStudyProgress | null,
    feedback: ReviewFeedback,
    todayDate: string
  ): Pick<WordStudyProgress, 'ebbinghausStage' | 'nextReviewDate' | 'colorTag'> {
    const today = coerceDateKey(todayDate) ?? todayDateKey();
    const maxStage = this.getMaxStage();
    const baseStage =
      current !== null && typeof current.ebbinghausStage === 'number'
        ? clampStage(current.ebbinghausStage, maxStage)
        : 0;

    if (feedback === 'mastered') {
      return { ebbinghausStage: baseStage, nextReviewDate: null, colorTag: 'mastered_green' };
    }

    if (feedback === 'unfamiliar') {
      return {
        ebbinghausStage: 0,
        nextReviewDate: addDaysToDateKey(today, 1),
        colorTag: 'unfamiliar_red',
      };
    }

    if (feedback === 'fuzzy') {
      return {
        ebbinghausStage: baseStage,
        nextReviewDate: addDaysToDateKey(today, 1),
        colorTag: 'fuzzy_yellow',
      };
    }

    if (current?.colorTag === 'mastered_green') {
      return { ebbinghausStage: baseStage, nextReviewDate: null, colorTag: 'mastered_green' };
    }

    const isFirstLearn =
      current === null || current.totalReviewCount === 0 || current.colorTag === 'unlearned';
    const nextStage = isFirstLearn ? 0 : Math.min(maxStage, baseStage + 1);
    const interval = this.getStageIntervalDays(nextStage) ?? this.intervalsDays[maxStage];
    return {
      ebbinghausStage: nextStage,
      nextReviewDate: addDaysToDateKey(today, interval),
      colorTag: 'known_blue',
    };
  }

  /** 第一次学完一个新词：进入 stage 0，明天首次复查 */
  public createInitialReviewState(todayDate: string): Pick<
    WordStudyProgress,
    'ebbinghausStage' | 'nextReviewDate' | 'colorTag'
  > {
    const today = coerceDateKey(todayDate) ?? todayDateKey();
    return {
      ebbinghausStage: 0,
      nextReviewDate: addDaysToDateKey(today, this.intervalsDays[0]),
      colorTag: 'known_blue',
    };
  }

  /** 列出某个 List 全部未完成的复习节点（stage 0..max 中尚未打勾的） */
  public getReviewStageNodes(list: StudyList, fallbackStartDate?: string): ReviewStageNode[] {
    const startDate = coerceDateKey(list.firstStudiedDate ?? fallbackStartDate ?? null);
    if (startDate === null) return [];

    const completed = new Set<number>(list.completedReviewStages);
    const nodes: ReviewStageNode[] = [];
    for (let stage = 0; stage < this.intervalsDays.length; stage += 1) {
      if (completed.has(stage)) continue;
      const intervalDays = this.intervalsDays[stage];
      nodes.push({ stage, date: addDaysToDateKey(startDate, intervalDays), intervalDays });
    }
    return nodes;
  }

  /** 该 List 最早的逾期/到期复习日（无则 null）；用于「今日待复习 List」判定 */
  public getListDueDate(list: StudyList, todayDate: string): string | null {
    const today = coerceDateKey(todayDate) ?? todayDateKey();
    const nodes = this.getReviewStageNodes(list);
    let earliest: string | null = null;
    for (const node of nodes) {
      if (compareDateKeys(node.date, today) > 0) continue;
      if (earliest === null || compareDateKeys(node.date, earliest) < 0) {
        earliest = node.date;
      }
    }
    return earliest;
  }

  /** 该 List 今天应当完成哪几个复习阶段（升序） */
  public getDueStages(list: StudyList, todayDate: string): number[] {
    const today = coerceDateKey(todayDate) ?? todayDateKey();
    return this.getReviewStageNodes(list)
      .filter((node) => compareDateKeys(node.date, today) <= 0)
      .sort((a, b) => a.stage - b.stage)
      .map((node) => node.stage);
  }

  /**
   * 炭炭式艾宾浩斯计划复习表：
   * 每天按顺序新学 1 个 List（从 startDate 起逐日推进），
   * 每个 List 在第 +1/+2/+4/+7/+15/+30 天各复习一次。
   * 返回按日期升序排列的表格行，只包含有任务的日期。
   */
  public buildScheduleSheet(lists: StudyList[], startDate: string): ScheduleSheetRow[] {
    const start = coerceDateKey(startDate) ?? todayDateKey();
    const ordered = lists
      .slice()
      .sort((a, b) => {
        if (a.bookId !== b.bookId) return a.bookId < b.bookId ? -1 : 1;
        if (a.listIndex !== b.listIndex) return a.listIndex - b.listIndex;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

    const buckets = new Map<string, { newLearn: string[]; review: string[] }>();
    const bucketOf = (date: string): { newLearn: string[]; review: string[] } => {
      const existing = buckets.get(date);
      if (existing !== undefined) return existing;
      const created = { newLearn: [] as string[], review: [] as string[] };
      buckets.set(date, created);
      return created;
    };

    const startDayNumber = dateKeyToDayNumber(start);
    ordered.forEach((list, index) => {
      const learnDate = dayNumberToDateKey(startDayNumber + index);
      bucketOf(learnDate).newLearn.push(list.id);
      for (const interval of this.intervalsDays) {
        bucketOf(addDaysToDateKey(learnDate, interval)).review.push(list.id);
      }
    });

    const dates = Array.from(buckets.keys()).sort(compareDateKeys);
    return dates.map((date) => {
      const bucket = buckets.get(date);
      if (bucket === undefined) {
        return { date, newLearnListIds: [], reviewListIds: [] };
      }
      return { date, newLearnListIds: bucket.newLearn, reviewListIds: bucket.review };
    });
  }
}

/** 全局默认实例（核心背词页、今日任务服务共用） */
export const ebbinghausScheduler = new EbbinghausScheduler();

// ==========================================================
// 4. 进度纯函数（给「背完一个词」的写流程复用，不碰数据库）
// ==========================================================

/** 空白进度（新词从未学过时的初始值） */
export function createBlankProgress(
  wordId: string,
  deviceId: string,
  now: number = Date.now()
): WordStudyProgress {
  return {
    wordId,
    colorTag: 'unlearned',
    inVocabNotebook: false,
    ebbinghausStage: 0,
    nextReviewDate: null,
    totalReviewCount: 0,
    wrongCount: 0,
    spellingWrongCount: 0,
    unfamiliarCount: 0,
    unfamiliarUpdatedAt: 0,
    lastStudiedAt: 0,
    deviceId,
    updatedAt: now,
  };
}

/**
 * 把一次复习反馈完整落到 WordStudyProgress 上（纯函数，便于单测与离线推演）。
 * - 只负责计算新状态与计数器，落库请交给 wordProgressRepository.upsert。
 * - wordId / deviceId 由调用方保证；now 可注入便于测试。
 */
export function applyFeedbackToProgress(
  progress: WordStudyProgress | null,
  wordId: string,
  feedback: ReviewFeedback,
  todayDate: string,
  deviceId: string,
  practiceMode?: PracticeMode,
  now: number = Date.now(),
  scheduler: EbbinghausScheduler = ebbinghausScheduler
): WordStudyProgress {
  const base = progress !== null ? progress : createBlankProgress(wordId, deviceId, now);
  const next = scheduler.calculateNextReview(base, feedback, todayDate);

  const isWrong = feedback === 'fuzzy' || feedback === 'unfamiliar';
  const wrongCount = base.wrongCount + (isWrong ? 1 : 0);
  const spellingWrongCount =
    base.spellingWrongCount + (isWrong && practiceMode === 'spelling_dictation' ? 1 : 0);

  let inVocabNotebook = base.inVocabNotebook;
  if (feedback === 'unfamiliar') inVocabNotebook = true;
  if (feedback === 'mastered') inVocabNotebook = false;

  const becomingMastered = next.colorTag === 'mastered_green';
  const prevUnfamiliar = typeof base.unfamiliarCount === 'number' ? Math.max(0, Math.floor(base.unfamiliarCount)) : 0;
  const prevUnfamiliarUpdatedAt =
    typeof base.unfamiliarUpdatedAt === 'number' && Number.isFinite(base.unfamiliarUpdatedAt)
      ? Math.max(0, Math.trunc(base.unfamiliarUpdatedAt))
      : 0;
  // 普通复习反馈不覆盖不熟度及其独立时间戳；仅当变为已掌握（mastered_green）时清零不熟度并推进独立时间戳
  const unfamiliarCount = becomingMastered ? 0 : prevUnfamiliar;
  const unfamiliarUpdatedAt = becomingMastered
    ? Math.max(now, prevUnfamiliarUpdatedAt)
    : prevUnfamiliarUpdatedAt;

  // 每次本地复习反馈必须写入当前执行修改的 deviceId，避免复用对端设备ID导致 sync_oplog 漏推
  const resolvedDeviceId = deviceId.trim().length > 0 ? deviceId : base.deviceId;

  return {
    wordId: base.wordId.length > 0 ? base.wordId : wordId,
    colorTag: next.colorTag,
    inVocabNotebook: becomingMastered ? false : inVocabNotebook,
    ebbinghausStage: next.ebbinghausStage,
    nextReviewDate: becomingMastered ? null : next.nextReviewDate,
    totalReviewCount: base.totalReviewCount + 1,
    wrongCount,
    spellingWrongCount,
    unfamiliarCount,
    unfamiliarUpdatedAt,
    lastStudiedAt: now,
    lastPracticeMode: practiceMode !== undefined ? practiceMode : base.lastPracticeMode,
    deviceId: resolvedDeviceId,
    updatedAt: now,
  };
}

/** 颜色标记 -> 中文文案（UI 直接可用） */
export const MASTERY_COLOR_LABELS: Readonly<Record<MasteryColorTag, string>> = {
  unlearned: '未学',
  mastered_green: '熟词',
  known_blue: '认识',
  fuzzy_yellow: '模糊',
  unfamiliar_red: '生词',
};

export default ebbinghausScheduler;
