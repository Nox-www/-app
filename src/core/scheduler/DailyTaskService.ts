/**
 * 工单 #03 · 文件 ②  ——  src/core/scheduler/DailyTaskService.ts
 * --------------------------------------------------------
 * 每日任务组装服务：把「新学 + 额外加词 + 艾宾浩斯到期复习」拼成 DailyTaskBundle。
 *
 * 三路数据来源互不干扰：
 *   ① plannedNewLists  ← study_lists（今日已开始的不占用配额，配额只分配全新 List）
 *   ② extraNewWords    ← extra_scheduled_words（targetDate <= 今天 且未消费；逾期自动顺延，
 *                        完全不受 dailyNewListQuota 限制 —— 这是用户定制的加餐池）
 *   ③ dueReviewWords   ← word_progress（nextReviewDate <= 今天；逾期词合并进今天，
 *                        并按「错误次数」优先排序：错得越多越先考）
 *   + dueReviewLists   ← 按 List 维度汇总今日该复习哪几组（炭炭复习表口径）
 *
 * 所有日期比较都走 EbbinghausScheduler 的纯字符串/整数历法工具，绝不碰 UTC。
 */

import type {
  DailyTaskBundle,
  ExtraScheduledWord,
  StudyList,
  Word,
} from '../contracts/types';

import {
  initDatabase,
  type ExtraScheduledWordRow,
  type StudyListRow,
  type WordRow,
} from '../database/schema';

import {
  extraScheduledWordRowToExtra,
  listStudyListsByBook,
  listWordBooks,
  studyListRowToStudyList,
  wordRowToWord,
} from '../database/repositories';

import {
  addDaysToDateKey,
  coerceDateKey,
  compareDateKeys,
  diffDays,
  ebbinghausScheduler,
  todayDateKey,
} from './EbbinghausScheduler';
import { loadOrMigrateBookPlan, type LoadedBookPlan } from './flexiblePlanRepository';
import { loadActiveReviewOffsets } from './reviewScheduleConfig';

/** 默认每日新学 List 配额（1 组 ≈ 30~50 词，便于每天稳定推进） */
export const DEFAULT_DAILY_NEW_LIST_QUOTA = 1;

/** 配额上限保护（防止误传 999 把整本书一次性排进来） */
const MAX_DAILY_NEW_LIST_QUOTA = 50;

// ==========================================================
// 0. 小工具
// ==========================================================

/** 把任意传入值收敛成 0..50 的整数配额 */
export function normalizeQuota(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DAILY_NEW_LIST_QUOTA;
  const integer = Math.trunc(value);
  if (integer < 0) return 0;
  if (integer > MAX_DAILY_NEW_LIST_QUOTA) return MAX_DAILY_NEW_LIST_QUOTA;
  return integer;
}

/** List 稳定排序：先按词书，再按组序号 */
function compareLists(left: StudyList, right: StudyList): number {
  if (left.bookId !== right.bookId) return left.bookId < right.bookId ? -1 : 1;
  if (left.listIndex !== right.listIndex) return left.listIndex - right.listIndex;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

function resolveTodayDateKey(todayDate: string): string {
  return coerceDateKey(todayDate) ?? todayDateKey();
}

/** 读取 List（bookId 为空则跨词书全量） */
async function loadStudyLists(bookId: string | null): Promise<StudyList[]> {
  const db = await initDatabase();
  const trimmed = bookId !== null ? bookId.trim() : '';
  const rows =
    trimmed.length > 0
      ? await db.getAllAsync<StudyListRow>(
          'SELECT * FROM study_lists WHERE book_id = ? ORDER BY list_index ASC;',
          [trimmed]
        )
      : await db.getAllAsync<StudyListRow>(
          'SELECT * FROM study_lists ORDER BY book_id ASC, list_index ASC;'
        );
  return rows.map(studyListRowToStudyList);
}

// ==========================================================
// 1. 今日计划新学 List
// ==========================================================

/**
 * 挑选今日要新学的 List：
 * - 今天已经开始学的 List 必须继续出现在计划里（否则刷新一下任务就消失）；
 * - 额度只分配给「从未开始」的 List，按序号正序推进；
 * - 已学过但不在今天的 List 属于复习范畴，不会重复占用新学额度。
 */
export function selectPlannedNewLists(
  lists: readonly StudyList[],
  todayDate: string,
  dailyNewListQuota: number
): StudyList[] {
  const today = resolveTodayDateKey(todayDate);
  const quota = normalizeQuota(dailyNewListQuota);
  const ordered = lists.slice().sort(compareLists);

  const startedToday = ordered.filter((list) => list.firstStudiedDate === today);
  const notStarted = ordered.filter((list) => list.firstStudiedDate === undefined);
  const remaining = Math.max(0, quota - startedToday.length);
  const picked = startedToday.concat(notStarted.slice(0, remaining));

  return picked.sort(compareLists);
}

// ==========================================================
// 2. 额外待背单词池（不占配额）
// ==========================================================

/**
 * 今天要背的额外词：target_date <= 今天 且尚未消费。
 * 昨天没背完的会自动顺延进来（不会凭空消失），明天及以后的不会提前出现。
 */
export async function listPendingExtraWords(todayDate: string): Promise<ExtraScheduledWord[]> {
  const today = resolveTodayDateKey(todayDate);
  const db = await initDatabase();
  const rows = await db.getAllAsync<ExtraScheduledWordRow>(
    'SELECT * FROM extra_scheduled_words WHERE target_date <= ? AND is_consumed = 0 ' +
      'ORDER BY target_date ASC, created_at ASC;',
    [today]
  );
  return rows.map(extraScheduledWordRowToExtra);
}

/** 统计某一天精确日期的额外词数量（未消费） */
export async function countExtraWordsOnDate(
  targetDate: string,
  onlyPending = true
): Promise<number> {
  const dateKey = coerceDateKey(targetDate) ?? todayDateKey();
  const db = await initDatabase();
  const sql = onlyPending
    ? 'SELECT COUNT(*) AS total FROM extra_scheduled_words WHERE target_date = ? AND is_consumed = 0;'
    : 'SELECT COUNT(*) AS total FROM extra_scheduled_words WHERE target_date = ?;';
  const row = await db.getFirstAsync<{ total: number }>(sql, [dateKey]);
  return row !== null && typeof row.total === 'number' ? row.total : 0;
}

/** 统计截至某天（含逾期）仍未背的额外词总量 */
export async function countPendingExtraWordsUntil(dateKey: string): Promise<number> {
  const today = resolveTodayDateKey(dateKey);
  const db = await initDatabase();
  const row = await db.getFirstAsync<{ total: number }>(
    'SELECT COUNT(*) AS total FROM extra_scheduled_words WHERE target_date <= ? AND is_consumed = 0;',
    [today]
  );
  return row !== null && typeof row.total === 'number' ? row.total : 0;
}

/** 首页 home.extraBanner 插槽要的数字：明天额外待背词有多少个 */
export async function getTomorrowExtraWordCount(fromDate?: string): Promise<number> {
  const baseDate = fromDate !== undefined ? resolveTodayDateKey(fromDate) : todayDateKey();
  return countExtraWordsOnDate(addDaysToDateKey(baseDate, 1), true);
}

// ==========================================================
// 3. 艾宾浩斯到期复习词（按错误次数优先）
// ==========================================================

interface DueWordRow extends WordRow {
  progress_wrong_count: number;
  progress_spelling_wrong_count: number;
  progress_next_review_date: string | null;
}

export interface DueReviewItem {
  word: Word;
  wrongCount: number;
  spellingWrongCount: number;
  nextReviewDate: string | null;
  overdueDays: number;
  /** 越大越优先：错误次数为主权重，逾期天数做次级权重 */
  priority: number;
}

function dueReviewSelectSql(limitClause: string): string {
  return [
    'SELECT w.*,',
    '  p.wrong_count AS progress_wrong_count,',
    '  p.spelling_wrong_count AS progress_spelling_wrong_count,',
    '  p.next_review_date AS progress_next_review_date',
    'FROM word_progress p',
    'INNER JOIN words w ON w.id = p.word_id',
    'WHERE p.next_review_date IS NOT NULL AND p.next_review_date <= ?',
    'ORDER BY (p.wrong_count + p.spelling_wrong_count) DESC,',
    '  p.next_review_date ASC,',
    '  p.wrong_count DESC,',
    '  w.spelling ASC',
    limitClause,
  ].join('\n');
}

function toDueReviewItem(row: DueWordRow, today: string): DueReviewItem {
  const wrongCount = typeof row.progress_wrong_count === 'number' ? row.progress_wrong_count : 0;
  const spellingWrongCount =
    typeof row.progress_spelling_wrong_count === 'number' ? row.progress_spelling_wrong_count : 0;
  const nextReviewDate =
    row.progress_next_review_date !== null && row.progress_next_review_date.length > 0
      ? row.progress_next_review_date
      : null;
  const overdueDays = nextReviewDate !== null ? Math.max(0, diffDays(nextReviewDate, today)) : 0;
  return {
    word: wordRowToWord(row),
    wrongCount,
    spellingWrongCount,
    nextReviewDate,
    overdueDays,
    priority: (wrongCount + spellingWrongCount) * 100 + Math.min(99, overdueDays),
  };
}

/**
 * 今日所有到期（含逾期）复习词，附带错误次数与逾期天数，已按优先级排好。
 * 逾期词不会丢 —— 它们会合并进今天的队列，并因为逾期更久而排在前面。
 */
export async function listDueReviewItems(todayDate: string): Promise<DueReviewItem[]> {
  const today = resolveTodayDateKey(todayDate);
  const db = await initDatabase();
  const rows = await db.getAllAsync<DueWordRow>(dueReviewSelectSql(';'), [today]);
  return rows.map((row) => toDueReviewItem(row, today));
}

/** 今日到期复习词本体（DailyTaskBundle.dueReviewWords 直接用这个） */
export async function listDueReviewWords(todayDate: string): Promise<Word[]> {
  const items = await listDueReviewItems(todayDate);
  return items.map((item) => item.word);
}

// ==========================================================
// 4. 今日待复习 List（炭炭复习表维度）
// ==========================================================

/**
 * 一个 List 命中今日复习的条件（满足其一）：
 *   a) 该 List 已开始学，且按 firstStudiedDate + 间隔推出的某个阶段已到期且未打勾；
 *   b) 该 List 里至少有一个词在 word_progress 里已到期（词级兜底，防止 List 未登记开始日期）。
 * 返回按「最早到期日」升序排列的 List。
 */
export async function collectDueReviewLists(
  lists: readonly StudyList[],
  todayDate: string
): Promise<StudyList[]> {
  if (lists.length === 0) return [];
  await loadActiveReviewOffsets();
  const today = resolveTodayDateKey(todayDate);
  const db = await initDatabase();
  const dueRows = await db.getAllAsync<{ word_id: string; next_review_date: string }>(
    'SELECT word_id, next_review_date FROM word_progress ' +
      'WHERE next_review_date IS NOT NULL AND next_review_date <= ?;',
    [today]
  );

  const dueByWordId = new Map<string, string>();
  for (const row of dueRows) {
    dueByWordId.set(row.word_id, row.next_review_date);
  }

  const picked: Array<{ list: StudyList; dueDate: string }> = [];
  for (const list of lists) {
    let earliest = ebbinghausScheduler.getListDueDate(list, today);
    for (const wordId of list.wordIds) {
      const wordDueDate = dueByWordId.get(wordId);
      if (wordDueDate === undefined) continue;
      if (earliest === null || compareDateKeys(wordDueDate, earliest) < 0) {
        earliest = wordDueDate;
      }
    }
    if (earliest !== null) {
      picked.push({ list, dueDate: earliest });
    }
  }

  picked.sort((left, right) => {
    const byDate = compareDateKeys(left.dueDate, right.dueDate);
    if (byDate !== 0) return byDate;
    return compareLists(left.list, right.list);
  });
  return picked.map((item) => item.list);
}

/** 便利封装：直接按词书（或全量）取今日待复习 List */
export async function listDueReviewLists(
  todayDate: string,
  bookId: string | null = null
): Promise<StudyList[]> {
  const lists = await loadStudyLists(bookId);
  return collectDueReviewLists(lists, todayDate);
}

// ==========================================================
// 5. 每日任务总装
// ==========================================================

export interface TodayFlexiblePlanBundle {
  date: string;
  bookId: string | null;
  activeDay: number;
  reviewIntervals: readonly number[];
  lists: StudyList[];
  loadedPlan: LoadedBookPlan | null;
  bundle: DailyTaskBundle;
}

/**
 * 统一读取「今日弹性计划 + 今日任务总装」：
 * 首页、词书计划、背词会话、随身听、测验、AI 快照共用同一套计算逻辑，
 * 绝不再按 `firstStudiedDate` 独立重算另一张 List 排期表。
 */
export async function getTodayFlexiblePlanBundle(
  todayDate: string,
  bookId: string | null = null,
  dailyNewListQuota: number = DEFAULT_DAILY_NEW_LIST_QUOTA
): Promise<TodayFlexiblePlanBundle> {
  const dateKey = resolveTodayDateKey(todayDate);
  const quota = normalizeQuota(dailyNewListQuota);
  const reviewIntervals = await loadActiveReviewOffsets();

  const trimmedBookId = bookId !== null ? bookId.trim() : '';
  let targetBookIds: string[] = [];
  if (trimmedBookId.length > 0) {
    targetBookIds = [trimmedBookId];
  } else {
    const allBooks = await listWordBooks();
    targetBookIds = allBooks.map((b) => b.id);
  }

  const plannedNewLists: StudyList[] = [];
  const dueReviewLists: StudyList[] = [];
  const seenNewIds = new Set<string>();
  const seenRevIds = new Set<string>();
  let primaryLoaded: LoadedBookPlan | null = null;
  let primaryLists: StudyList[] = [];

  for (const bid of targetBookIds) {
    const bookLists = await listStudyListsByBook(bid);
    if (bookLists.length === 0) continue;
    const loaded = await loadOrMigrateBookPlan({
      bookId: bid,
      lists: bookLists,
      reviewIntervals,
      dailyNewListQuota: quota,
      todayKey: dateKey,
      activateTodayIfNeeded: false,
    });
    if (primaryLoaded === null) {
      primaryLoaded = loaded;
      primaryLists = bookLists;
    }
    for (const unit of loaded.todayPlan.units) {
      if (!unit.list) continue;
      if (unit.tag === '新学') {
        if (!seenNewIds.has(unit.list.id)) {
          seenNewIds.add(unit.list.id);
          plannedNewLists.push(unit.list);
        }
      } else if (unit.tag === '复习') {
        if (!seenRevIds.has(unit.list.id)) {
          seenRevIds.add(unit.list.id);
          dueReviewLists.push(unit.list);
        }
      }
    }
  }

  const extraNewWords = await listPendingExtraWords(dateKey);
  const dueReviewWords = await listDueReviewWords(dateKey);

  const bundle: DailyTaskBundle = {
    date: dateKey,
    plannedNewLists,
    extraNewWords,
    dueReviewWords,
    dueReviewLists,
  };

  return {
    date: dateKey,
    bookId: trimmedBookId.length > 0 ? trimmedBookId : targetBookIds[0] ?? null,
    activeDay: primaryLoaded?.activeDay ?? 1,
    reviewIntervals,
    lists: primaryLists,
    loadedPlan: primaryLoaded,
    bundle,
  };
}

/**
 * 今日任务总装（核心背词页、随身听、测验、AI 快照统一入口）。
 *
 * @param todayDate        "YYYY-MM-DD"（调用方传入，避免服务内部多次取时钟导致跨零点不一致）
 * @param bookId           只看某本词书；传 null / '' 表示跨词书全量
 * @param dailyNewListQuota 今日新学 List 配额（0 表示今天只复习不学新词）
 */
export async function getTodayTaskBundle(
  todayDate: string,
  bookId: string | null = null,
  dailyNewListQuota: number = DEFAULT_DAILY_NEW_LIST_QUOTA
): Promise<DailyTaskBundle> {
  const res = await getTodayFlexiblePlanBundle(todayDate, bookId, dailyNewListQuota);
  return res.bundle;
}

/** 今日任务体量与预估耗时（首页/统计卡片用，纯计算不打库） */
export interface DailyTaskStats {
  date: string;
  newListCount: number;
  newWordCount: number;
  extraWordCount: number;
  dueReviewWordCount: number;
  dueReviewListCount: number;
  /** 全部去重后的今日单词总数（估算用） */
  totalWordCount: number;
}

export function summarizeBundle(bundle: DailyTaskBundle): DailyTaskStats {
  const uniqueWordIds = new Set<string>();
  let newWordCount = 0;
  for (const list of bundle.plannedNewLists) {
    newWordCount += list.wordIds.length;
    for (const wordId of list.wordIds) uniqueWordIds.add(wordId);
  }
  for (const extra of bundle.extraNewWords) uniqueWordIds.add(extra.wordId);
  for (const word of bundle.dueReviewWords) uniqueWordIds.add(word.id);
  if (bundle.dueReviewWords.length > 0) {
    for (const list of bundle.dueReviewLists) {
      for (const wordId of list.wordIds) uniqueWordIds.add(wordId);
    }
  }
  return {
    date: bundle.date,
    newListCount: bundle.plannedNewLists.length,
    newWordCount,
    extraWordCount: bundle.extraNewWords.length,
    dueReviewWordCount: bundle.dueReviewWords.length,
    dueReviewListCount: bundle.dueReviewLists.length,
    totalWordCount: uniqueWordIds.size,
  };
}

export const dailyTaskService = {
  getTodayFlexiblePlanBundle,
  getTodayTaskBundle,
  summarizeBundle,
  selectPlannedNewLists,
  listPendingExtraWords,
  listDueReviewItems,
  listDueReviewWords,
  listDueReviewLists,
  collectDueReviewLists,
  countExtraWordsOnDate,
  countPendingExtraWordsUntil,
  getTomorrowExtraWordCount,
  DEFAULT_DAILY_NEW_LIST_QUOTA,
} as const;

export default dailyTaskService;
