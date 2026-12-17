/**
 * 工单 #05 · 文件 ⑤  ——  src/features/core-study/sessionData.ts
 * --------------------------------------------------------
 * 背词会话装载：把「今日任务」或「指定 List」变成一串 SessionWordItem。
 *
 * 排序口径（与首页「先复习 · 后新学」一致）：
 *   ① 艾宾浩斯到期复习词（错得越多越靠前，已由 DailyTaskService 排好）
 *   ② 今日计划新学 List（按 List 序号、List 内原顺序）
 *   ③ 今日额外加餐词（不受新词配额限制）
 * 同一词只出现一次（先到先得，复习优先）。
 */

import type { ExtraScheduledWord, StudyList, Word } from '@core/contracts/types';
import { getStudyListById, getWordsByIds } from '@core/database/repositories';
import { getTodayFlexiblePlanBundle } from '@core/scheduler/DailyTaskService';

import type { SessionPayload, SessionSourceKind, SessionWordItem } from './types';

export interface LoadSessionOptions {
  /** 会话日期 "YYYY-MM-DD"（调用方传入，避免跨零点不一致） */
  dateKey: string;
  /** 只看某本词书；null 表示跨词书全量 */
  bookId: string | null;
  /** 今日新学 List 配额 */
  dailyNewListQuota: number;
  /** 指定只学某一个 List；null 表示走「今日任务」 */
  listId: string | null;
}

function makeItem(
  word: Word,
  source: SessionSourceKind,
  listId: string | null,
  extra: ExtraScheduledWord | null
): SessionWordItem {
  return {
    key: source + ':' + word.id,
    word,
    source,
    listId,
    extra,
  };
}

/** 按 list.wordIds 的原始顺序还原词条（数据库返回顺序不保证） */
function orderWordsByIds(wordIds: readonly string[], words: readonly Word[]): Word[] {
  const byId = new Map<string, Word>();
  for (const word of words) {
    byId.set(word.id, word);
  }
  const ordered: Word[] = [];
  for (const id of wordIds) {
    const word = byId.get(id);
    if (word !== undefined) ordered.push(word);
  }
  return ordered;
}

function dedupeLists(lists: readonly StudyList[]): StudyList[] {
  const seen = new Set<string>();
  const result: StudyList[] = [];
  for (const list of lists) {
    if (seen.has(list.id)) continue;
    seen.add(list.id);
    result.push(list);
  }
  return result;
}

/** 指定单个 List 的会话 */
async function loadListSession(listId: string, dateKey: string): Promise<SessionPayload> {
  const list = await getStudyListById(listId);
  if (list === null) {
    throw new Error('未找到对应的 List：' + listId);
  }
  const words = orderWordsByIds(list.wordIds, await getWordsByIds(list.wordIds));
  const isNewList = list.firstStudiedDate === undefined || list.firstStudiedDate === dateKey;
  const source: SessionSourceKind = isNewList ? 'new_list' : 'review_word';

  return {
    dateKey,
    title: list.title,
    items: words.map((word) => makeItem(word, source, list.id, null)),
    lists: [list],
    primaryList: list,
    primaryListWords: words,
    isTargetedListPractice: true,
    planContext: null,
  };
}

/** 今日任务会话（统一读取弹性计划的今日必做/追加新学 + 到期复习 + 独立复习词与加餐） */
async function loadTodaySession(options: LoadSessionOptions): Promise<SessionPayload> {
  const flex = await getTodayFlexiblePlanBundle(
    options.dateKey,
    options.bookId,
    options.dailyNewListQuota
  );
  const { bundle } = flex;

  const listIdByWordId = new Map<string, string>();
  for (const list of bundle.dueReviewLists) {
    for (const wordId of list.wordIds) {
      if (!listIdByWordId.has(wordId)) listIdByWordId.set(wordId, list.id);
    }
  }
  for (const list of bundle.plannedNewLists) {
    for (const wordId of list.wordIds) {
      if (!listIdByWordId.has(wordId)) listIdByWordId.set(wordId, list.id);
    }
  }

  const seen = new Set<string>();
  const items: SessionWordItem[] = [];

  // ① 独立艾宾浩斯到期复习词
  for (const word of bundle.dueReviewWords) {
    if (seen.has(word.id)) continue;
    seen.add(word.id);
    const listId = listIdByWordId.get(word.id);
    items.push(makeItem(word, 'review_word', listId !== undefined ? listId : null, null));
  }

  // ② 弹性计划今日到期复习 List（按原词序，按稳定 word.id 去重）
  for (const list of bundle.dueReviewLists) {
    const words = orderWordsByIds(list.wordIds, await getWordsByIds(list.wordIds));
    for (const word of words) {
      if (seen.has(word.id)) continue;
      seen.add(word.id);
      items.push(makeItem(word, 'review_word', list.id, null));
    }
  }

  // ③ 弹性计划今日新学 List（含必做新学、当日追加及待续结转组）
  for (const list of bundle.plannedNewLists) {
    const words = orderWordsByIds(list.wordIds, await getWordsByIds(list.wordIds));
    for (const word of words) {
      if (seen.has(word.id)) continue;
      seen.add(word.id);
      items.push(makeItem(word, 'new_list', list.id, null));
    }
  }

  // ④ 额外加餐词（携带上下文原句 / 译文）
  const extraWordIds = bundle.extraNewWords.map((extra) => extra.wordId);
  const extraWords = await getWordsByIds(extraWordIds);
  const extraWordById = new Map<string, Word>();
  for (const word of extraWords) {
    extraWordById.set(word.id, word);
  }
  for (const extra of bundle.extraNewWords) {
    const word = extraWordById.get(extra.wordId);
    if (word === undefined) continue;
    if (seen.has(word.id)) continue;
    seen.add(word.id);
    items.push(makeItem(word, 'extra_word', null, extra));
  }

  const lists = dedupeLists(bundle.plannedNewLists.concat(bundle.dueReviewLists));
  const primaryList =
    bundle.plannedNewLists.length > 0
      ? bundle.plannedNewLists[0]
      : bundle.dueReviewLists.length > 0
        ? bundle.dueReviewLists[0]
        : null;

  let primaryListWords: Word[] = [];
  if (primaryList !== null) {
    primaryListWords = orderWordsByIds(
      primaryList.wordIds,
      await getWordsByIds(primaryList.wordIds)
    );
  }

  const planContext =
    flex.bookId && flex.loadedPlan
      ? {
          bookId: flex.bookId,
          activeDay: flex.activeDay,
          lists: flex.lists,
          reviewIntervals: flex.reviewIntervals,
          dailyNewListQuota: options.dailyNewListQuota,
          units: flex.loadedPlan.todayPlan.units,
        }
      : null;

  return {
    dateKey: bundle.date,
    title: primaryList !== null ? primaryList.title : '今日背词',
    items,
    lists,
    primaryList,
    primaryListWords,
    isTargetedListPractice: false,
    planContext,
  };
}

export async function loadStudySession(options: LoadSessionOptions): Promise<SessionPayload> {
  const trimmedListId = options.listId !== null ? options.listId.trim() : '';
  if (trimmedListId.length > 0) {
    return loadListSession(trimmedListId, options.dateKey);
  }
  return loadTodaySession(options);
}
