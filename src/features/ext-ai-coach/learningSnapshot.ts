/**
 * 插件 · ext-ai-coach · learningSnapshot.ts
 * --------------------------------------------------------
 * 「今日学习快照」统一装配层：
 *   DailyTaskBundle（今日新学 List + 明日加餐词 + 艾宾浩斯到期复习）
 *   + 词条本体 + 熟练度 + 拼写错误流水 + 用户能力画像
 *   -> 一份内存快照，供 SkillAutoExporter 与 AI 口语陪练共用。
 *
 * 只读核心仓储，不写任何核心表；所有私有数据仍走 PluginKVStore。
 */

import type {
  DailyTaskBundle,
  MasteryColorTag,
  UserProficiencyProfile,
  Word,
  WordStudyProgress,
} from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  getWordProgress,
  getWordsByIds,
} from '@core/database/repositories';
import { CORE_PLUGIN_ID } from '@core/database/schema';
import {
  DEFAULT_DAILY_NEW_LIST_QUOTA,
  getTodayTaskBundle,
} from '@core/scheduler/DailyTaskService';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import {
  DEFAULT_USER_PROFILE,
  buildUserProficiencyProfile,
} from '@features/core-study/profileService';

import { readSpellingErrorLog } from './spellingLog';
import type {
  SpellingErrorRecord,
  SnapshotWordItem,
  TodayLearningSnapshot,
  TutorTargetWord,
  TutorWordReason,
} from './types';

/** 一次快照最多回查多少条进度（防止几千词库时页面卡顿） */
const MAX_PROGRESS_LOOKUPS = 180;

/** 今日任务最多带多少词进快照（外部 AI 也不需要几千词） */
const MAX_SNAPSHOT_WORDS = 160;

interface AppSettingsSlice {
  activeBookId: string | null;
  dailyNewListQuota: number;
}

/** 直接读 appStore 落盘的同名 KV，避免插件反向 import 全局 store 造成循环依赖 */
export async function readAppSettingsSlice(): Promise<AppSettingsSlice> {
  try {
    const stored = await PluginKVStore.get<{
      activeBookId?: unknown;
      dailyNewListQuota?: unknown;
    }>(CORE_PLUGIN_ID, 'app_settings');

    const activeBookId =
      stored !== null &&
      typeof stored.activeBookId === 'string' &&
      stored.activeBookId.trim().length > 0
        ? stored.activeBookId.trim()
        : null;
    const quota =
      stored !== null &&
      typeof stored.dailyNewListQuota === 'number' &&
      Number.isFinite(stored.dailyNewListQuota)
        ? Math.max(0, Math.floor(stored.dailyNewListQuota))
        : DEFAULT_DAILY_NEW_LIST_QUOTA;

    return { activeBookId, dailyNewListQuota: quota };
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取 App 设置失败，使用默认值：', error);
    return { activeBookId: null, dailyNewListQuota: DEFAULT_DAILY_NEW_LIST_QUOTA };
  }
}

/** 取第一个释义：'adj. 短暂的' */
export function primaryMeaning(word: Word): string {
  const first = word.meanings[0];
  if (first === undefined) return '';
  return first.pos.length > 0 ? first.pos + ' ' + first.zh : first.zh;
}

function uniqueStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const key = item.trim();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

function flattenListWordIds(bundle: DailyTaskBundle): string[] {
  const ids: string[] = [];
  for (const list of bundle.plannedNewLists) {
    for (const wordId of list.wordIds) ids.push(wordId);
  }
  return uniqueStrings(ids);
}

async function loadProgressMap(
  wordIds: readonly string[]
): Promise<Map<string, WordStudyProgress | null>> {
  const targets = wordIds.slice(0, MAX_PROGRESS_LOOKUPS);
  const pairs = await Promise.all(
    targets.map(async (wordId) => {
      try {
        const progress = await getWordProgress(wordId);
        return [wordId, progress] as const;
      } catch (error: unknown) {
        console.warn('[ext-ai-coach] 读取单词进度失败：', wordId, error);
        return [wordId, null] as const;
      }
    })
  );
  const map = new Map<string, WordStudyProgress | null>();
  for (const [wordId, progress] of pairs) {
    map.set(wordId, progress);
  }
  return map;
}

function statusOf(
  progressMap: Map<string, WordStudyProgress | null>,
  wordId: string
): MasteryColorTag {
  const progress = progressMap.get(wordId);
  return progress !== null && progress !== undefined ? progress.colorTag : 'unlearned';
}

async function loadProfile(): Promise<UserProficiencyProfile> {
  try {
    return await buildUserProficiencyProfile();
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 构建用户画像失败，使用默认画像：', error);
    return { ...DEFAULT_USER_PROFILE };
  }
}

async function loadSpellingErrors(): Promise<SpellingErrorRecord[]> {
  const log = await readSpellingErrorLog();
  const entries = Object.values(log)
    .sort((left, right) => right.lastAt - left.lastAt)
    .slice(0, 30);
  if (entries.length === 0) return [];

  let words: Word[] = [];
  try {
    words = await getWordsByIds(entries.map((entry) => entry.wordId));
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 拼写错词回查失败：', error);
  }
  const wordById = new Map<string, Word>();
  for (const word of words) wordById.set(word.id, word);

  return entries.map((entry) => {
    const word = wordById.get(entry.wordId);
    return {
      ...entry,
      spelling: word !== undefined ? word.spelling : entry.spelling,
      zh: word !== undefined ? primaryMeaning(word) : '',
    };
  });
}

/**
 * 装配今日学习快照。
 * 任何一步失败都尽量降级为空数组，绝不阻塞背词主流程。
 */
export async function loadTodayLearningSnapshot(): Promise<TodayLearningSnapshot> {
  const date = todayDateKey();
  const appSettings = await readAppSettingsSlice();

  let bundle: DailyTaskBundle = {
    date,
    plannedNewLists: [],
    extraNewWords: [],
    dueReviewWords: [],
    dueReviewLists: [],
  };
  try {
    bundle = await getTodayTaskBundle(date, appSettings.activeBookId, appSettings.dailyNewListQuota);
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取今日任务失败，快照降级为空：', error);
  }

  const plannedIds = flattenListWordIds(bundle);
  const extraIds = uniqueStrings(bundle.extraNewWords.map((extra) => extra.wordId));
  const dueListWordIds: string[] = [];
  for (const list of bundle.dueReviewLists) {
    for (const wid of list.wordIds) dueListWordIds.push(wid);
  }
  const dueIds = uniqueStrings([
    ...bundle.dueReviewWords.map((word) => word.id),
    ...dueListWordIds,
  ]);
  const allIds = uniqueStrings([...plannedIds, ...extraIds, ...dueIds]).slice(0, MAX_SNAPSHOT_WORDS);

  let words: Word[] = [];
  if (allIds.length > 0) {
    try {
      words = await getWordsByIds(allIds);
    } catch (error: unknown) {
      console.warn('[ext-ai-coach] 批量读取词条失败：', error);
    }
  }
  const wordById = new Map<string, Word>();
  for (const word of words) wordById.set(word.id, word);

  const progressMap = await loadProgressMap(allIds);
  const profile = await loadProfile();
  const spellingErrors = await loadSpellingErrors();

  const pickWords = (ids: readonly string[]): SnapshotWordItem[] => {
    const result: SnapshotWordItem[] = [];
    for (const wordId of ids) {
      const word = wordById.get(wordId);
      if (word === undefined) continue;
      const progress = progressMap.get(word.id);
      result.push({
        wordId: word.id,
        spelling: word.spelling,
        zh: primaryMeaning(word),
        status: statusOf(progressMap, word.id),
        wrongCount: progress !== null && progress !== undefined ? progress.wrongCount : 0,
        spellingWrongCount:
          progress !== null && progress !== undefined ? progress.spellingWrongCount : 0,
      });
    }
    return result;
  };

  const fuzzyWords: Array<{ wordId: string; spelling: string; zh: string }> = [];
  for (const wordId of allIds) {
    const word = wordById.get(wordId);
    if (word === undefined) continue;
    if (statusOf(progressMap, wordId) === 'fuzzy_yellow') {
      fuzzyWords.push({ wordId: word.id, spelling: word.spelling, zh: primaryMeaning(word) });
    }
  }

  return {
    date,
    profile,
    plannedWords: pickWords(plannedIds),
    extraWords: pickWords(extraIds),
    dueReviewWords: pickWords(dueIds),
    fuzzyWords,
    spellingErrors,
  };
}

/**
 * 陪练词挑选：拼错词 > 模糊词 > 未掌握 > 加餐词 > 今日新学 > 今日复习。
 * 控制在 8 个以内，保证一节课真的能练完。
 */
export function selectTutorTargets(
  snapshot: TodayLearningSnapshot,
  limit = 8
): TutorTargetWord[] {
  const scored: Array<{ target: TutorTargetWord; score: number; order: number }> = [];
  const seen = new Set<string>();
  let order = 0;

  const push = (
    wordId: string,
    spelling: string,
    zh: string,
    reason: TutorWordReason,
    score: number
  ): void => {
    const key = wordId.length > 0 ? wordId : spelling.toLowerCase();
    if (key.length === 0 || seen.has(key)) return;
    seen.add(key);
    scored.push({ target: { wordId, spelling, zh, reason }, score, order });
    order += 1;
  };

  for (const error of snapshot.spellingErrors) {
    push(error.wordId, error.spelling, error.zh, '拼错词', 100 + Math.min(20, error.count));
  }
  for (const word of snapshot.fuzzyWords) {
    push(word.wordId, word.spelling, word.zh, '模糊词', 80);
  }
  for (const word of snapshot.plannedWords) {
    if (word.status === 'unfamiliar_red') {
      push(word.wordId, word.spelling, word.zh, '模糊词', 75);
    }
  }
  for (const word of snapshot.extraWords) {
    push(word.wordId, word.spelling, word.zh, '明日加餐', 60);
  }
  for (const word of snapshot.plannedWords) {
    push(word.wordId, word.spelling, word.zh, '今日新学', 50);
  }
  for (const word of snapshot.dueReviewWords) {
    push(word.wordId, word.spelling, word.zh, '今日复习', 40);
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.order - right.order;
  });

  return scored.slice(0, Math.max(1, limit)).map((item) => item.target);
}
