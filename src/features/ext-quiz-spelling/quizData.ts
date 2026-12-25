/**
 * 工单 #08 · 文件 ④  ——  src/features/ext-quiz-spelling/quizData.ts
 * --------------------------------------------------------
 * 题目装载与干扰项生成（只读 repositories / DailyTaskService，绝不自己拼 SQL）：
 *
 *   1. loadQuizData      两种入口：
 *                          - source = 'list'  列表顶部工具栏进来，考本组全部词；
 *                          - source = 'today' 首页快捷入口进来，考今日任务
 *                            （到期复习词 -> 计划新学 List -> 额外加餐词），
 *                            今日无任务时自动退化为「全库随机抽词」，功能永不空转。
 *   2. loadBookPool      干扰项候选池 = 同词书全部单词（词书过大时随机抽样封顶，
 *                        避免一次性把上万词读进内存）。
 *   3. buildChoiceOptions 四选一选项：1 个正确项 + 3 个「同词书 + 同词性」干扰项，
 *                        同词性不足时依次放宽到「同词书任意词性」->「任意释义」。
 */

import type { Word, WordMeaning } from '@core/contracts/types';
import {
  countWords,
  getStudyListById,
  getWordsByIds,
  listAllWordProgress,
  listProgressByWordIds,
  listStudyListsByBook,
  listWords,
} from '@core/database/repositories';
import { listStarredWordIds } from '@core/database/starredWords';
import { getTodayTaskBundle } from '@core/scheduler/DailyTaskService';

import type { ChoiceQuizKind, QuizChoiceOption, QuizLoadResult, QuizRequest, QuizWordItem } from './types';

/** 干扰项候选池上限（超出则随机抽样，控制内存与查询耗时） */
const MAX_POOL_SIZE = 1200;
/** 无词书上下文时的兜底取词量 */
const FALLBACK_POOL_SIZE = 600;
/** 池子小于这个数就继续放宽来源，否则四选一凑不出干扰项 */
const MIN_POOL_SIZE = 24;
/** 今日任务模式默认题量 */
const DEFAULT_TODAY_ITEMS = 50;
/** 全库随机兜底时的题量 */
const RANDOM_FALLBACK_ITEMS = 30;
/** 每道互选题的选项数（四选一） */
export const OPTION_COUNT = 4;

export interface QuizLoadOptions {
  dateKey: string;
  bookId: string | null;
  dailyNewListQuota: number;
  shuffle: boolean;
}

/** Fisher-Yates 洗牌（返回新数组，不改入参） */
export function shuffleCopy<T>(items: readonly T[]): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const swap = copy[i];
    copy[i] = copy[j];
    copy[j] = swap;
  }
  return copy;
}

/** 按 list.wordIds 的原始顺序还原词条（数据库返回顺序不保证） */
function orderWordsByIds(wordIds: readonly string[], words: readonly Word[]): Word[] {
  const byId = new Map<string, Word>();
  for (const word of words) {
    byId.set(word.id, word);
  }
  const ordered: Word[] = [];
  const seen = new Set<string>();
  for (const id of wordIds) {
    const word = byId.get(id);
    if (word === undefined || seen.has(word.id)) continue;
    seen.add(word.id);
    ordered.push(word);
  }
  return ordered;
}

/** 合并多个词表并按 id 去重（先出现的优先） */
function mergeWords(...groups: Array<readonly Word[]>): Word[] {
  const seen = new Set<string>();
  const merged: Word[] = [];
  for (const group of groups) {
    for (const word of group) {
      if (seen.has(word.id)) continue;
      seen.add(word.id);
      merged.push(word);
    }
  }
  return merged;
}

function capPool(words: readonly Word[]): Word[] {
  if (words.length <= MAX_POOL_SIZE) return words.slice();
  return shuffleCopy(words).slice(0, MAX_POOL_SIZE);
}

/** 词性归一化：去掉点号与大小写差异（"vt." 与 "vt" 视为同一词性） */
function normalizePos(pos: string): string {
  return pos.replace(/\./g, '').trim().toLowerCase();
}

// ==========================================================
// 1. 释义选择与展示
// ==========================================================

/**
 * 为一个词挑出「本轮考察用」的那条释义（装载时定死，保证题目稳定不跳变）：
 * 优先有词性、释义长度适中（2~20 字）的那条，避免超长释义把选项卡撑爆。
 */
export function pickMeaningForQuiz(word: Word): WordMeaning {
  const usable = word.meanings.filter((meaning) => meaning.zh.trim().length > 0);
  if (usable.length === 0) {
    return { pos: '', zh: '（暂无释义）' };
  }
  if (usable.length === 1) {
    return usable[0];
  }

  const scoreOf = (meaning: WordMeaning): number => {
    const zh = meaning.zh.trim();
    let score = 0;
    if (normalizePos(meaning.pos).length > 0) score += 4;
    if (zh.length >= 2 && zh.length <= 20) score += 3;
    if (zh.length > 34) score -= 3;
    return score;
  };

  let best = usable[0];
  let bestScore = scoreOf(best);
  for (let i = 1; i < usable.length; i += 1) {
    const candidate = usable[i];
    const score = scoreOf(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/** 选项 / 题面统一展示文本："vt. 放弃；抛弃" */
export function meaningLabel(meaning: WordMeaning): string {
  const pos = meaning.pos.trim();
  const zh = meaning.zh.trim();
  return pos.length > 0 ? pos + ' ' + zh : zh;
}

/** 一个词的全部释义拼成一行（默写页副题面用） */
export function allMeaningsLabel(word: Word): string {
  if (word.meanings.length === 0) return '（暂无释义）';
  return word.meanings.map((meaning) => meaningLabel(meaning)).join('；');
}

function findMeaningByPos(word: Word, pos: string): WordMeaning | null {
  const target = normalizePos(pos);
  if (target.length === 0) return null;
  for (const meaning of word.meanings) {
    if (normalizePos(meaning.pos) === target && meaning.zh.trim().length > 0) {
      return meaning;
    }
  }
  return null;
}

function toItem(word: Word): QuizWordItem {
  return { key: word.id, word, meaning: pickMeaningForQuiz(word) };
}

function applyLimit(
  words: readonly Word[],
  requestedLimit: number | null,
  defaultLimit: number | null,
  shuffle: boolean
): Word[] {
  const prepared = shuffle ? shuffleCopy(words) : words.slice();
  const limit =
    requestedLimit !== null && requestedLimit > 0
      ? Math.min(requestedLimit, prepared.length)
      : defaultLimit !== null && defaultLimit > 0
        ? Math.min(defaultLimit, prepared.length)
        : prepared.length;
  return prepared.slice(0, limit);
}

// ==========================================================
// 2. 干扰项候选池
// ==========================================================

/** 同词书全部单词（词书过大时随机抽样封顶） */
async function loadBookPool(bookId: string | null): Promise<Word[]> {
  const trimmed = bookId !== null ? bookId.trim() : '';
  if (trimmed.length === 0) {
    return capPool(await listWords(FALLBACK_POOL_SIZE, 0));
  }

  const lists = await listStudyListsByBook(trimmed);
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const id of list.wordIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length === 0) {
    return capPool(await listWords(FALLBACK_POOL_SIZE, 0));
  }

  const sampled = ids.length > MAX_POOL_SIZE ? shuffleCopy(ids).slice(0, MAX_POOL_SIZE) : ids;
  return getWordsByIds(sampled);
}

/** 全库随机抽一批词（今日无任务时的兜底题源） */
async function loadRandomWordsFromDb(count: number): Promise<Word[]> {
  const total = await countWords();
  if (total === 0) return [];
  const limit = Math.min(count, total);
  const maxOffset = Math.max(0, total - limit);
  const offset = maxOffset > 0 ? Math.floor(Math.random() * maxOffset) : 0;
  return listWords(limit, offset);
}

// ==========================================================
// 3. 会话装载
// ==========================================================

async function filterUnmasteredWithFallback(words: readonly Word[]): Promise<Word[]> {
  if (words.length === 0) return [];
  const progMap = await listProgressByWordIds(words.map((w) => w.id));
  const unmastered = words.filter((w) => progMap[w.id]?.colorTag !== 'mastered_green');
  return unmastered.length > 0 ? unmastered : words.slice();
}

async function loadFromList(
  listId: string,
  request: QuizRequest,
  options: QuizLoadOptions
): Promise<QuizLoadResult> {
  const list = await getStudyListById(listId);
  if (list === null) {
    throw new Error('未找到对应的 List：' + listId);
  }

  const allWords = orderWordsByIds(list.wordIds, await getWordsByIds(list.wordIds));
  // 与首页单元词表保持一致：常态排除熟词；熟词归位回顾节点（如第 7/15/30 天）则全量保留回归
  const activeWords = request.includeMastered
    ? allWords
    : await filterUnmasteredWithFallback(allWords);
  const bookPool = await loadBookPool(list.bookId);
  const targets = applyLimit(activeWords, request.limit, null, options.shuffle);

  return {
    title: list.title,
    subtitle: '本组 ' + String(activeWords.length) + ' 词 · 本轮 ' + String(targets.length) + ' 题',
    items: targets.map(toItem),
    distractorPool: mergeWords(bookPool, allWords),
  };
}

async function loadFromToday(
  request: QuizRequest,
  options: QuizLoadOptions
): Promise<QuizLoadResult> {
  const bundle = await getTodayTaskBundle(
    options.dateKey,
    options.bookId,
    options.dailyNewListQuota
  );

  const targets: Word[] = [];

  // ① 艾宾浩斯到期复习词（错得越多越靠前，沿用核心口径）
  for (const word of bundle.dueReviewWords) {
    targets.push(word);
  }

  // ② 弹性计划今日到期复习 List（含当日已到期复习的整组词）
  for (const list of bundle.dueReviewLists) {
    const words = orderWordsByIds(list.wordIds, await getWordsByIds(list.wordIds));
    for (const word of words) {
      targets.push(word);
    }
  }

  // ③ 今日计划新学 List（含必做新学、当日追加及结转待续组）
  for (const list of bundle.plannedNewLists) {
    const words = orderWordsByIds(list.wordIds, await getWordsByIds(list.wordIds));
    for (const word of words) {
      targets.push(word);
    }
  }

  // ③ 额外加餐词（不受新词配额限制）
  if (bundle.extraNewWords.length > 0) {
    const extraWords = await getWordsByIds(bundle.extraNewWords.map((extra) => extra.wordId));
    for (const word of extraWords) {
      targets.push(word);
    }
  }

  const dedupedTargets = mergeWords(targets);
  const bundleListIds = new Set<string>();
  const bundleWordIds: string[] = [];
  for (const list of bundle.plannedNewLists.concat(bundle.dueReviewLists)) {
    if (bundleListIds.has(list.id)) continue;
    bundleListIds.add(list.id);
    for (const id of list.wordIds) {
      bundleWordIds.push(id);
    }
  }
  const bundleWords = bundleWordIds.length > 0 ? await getWordsByIds(bundleWordIds) : [];

  // 今日无任务：退化为全库随机抽词，保证「极速刷题」任何时候都能开
  if (dedupedTargets.length === 0) {
    const randomWords = await loadRandomWordsFromDb(RANDOM_FALLBACK_ITEMS);
    const bookPool = await loadBookPool(options.bookId);
    return {
      title: '随机抽词',
      subtitle: '今日任务为空 · 已从词库随机抽 ' + String(randomWords.length) + ' 词',
      items: randomWords.map(toItem),
      distractorPool: mergeWords(bookPool, randomWords),
    };
  }

  let pool = mergeWords(bundleWords, dedupedTargets);
  if (pool.length < MIN_POOL_SIZE) {
    pool = mergeWords(pool, await loadBookPool(options.bookId));
  }
  if (pool.length < MIN_POOL_SIZE) {
    pool = mergeWords(pool, await loadRandomWordsFromDb(FALLBACK_POOL_SIZE));
  }

  const activeTargets = await filterUnmasteredWithFallback(dedupedTargets);
  const limited = applyLimit(activeTargets, request.limit, DEFAULT_TODAY_ITEMS, options.shuffle);

  return {
    title: '今日任务',
    subtitle:
      '待复习 ' +
      String(bundle.dueReviewWords.length) +
      ' · 新学 ' +
      String(bundle.plannedNewLists.length) +
      ' 组 · 加餐 ' +
      String(bundle.extraNewWords.length) +
      ' 词 → 本轮 ' +
      String(limited.length) +
      ' 题',
    items: limited.map(toItem),
    distractorPool: capPool(pool),
  };
}

async function loadFromCollection(
  kind: 'notebook' | 'mastered' | 'starred' | 'learned' | 'unfamiliar_rank',
  request: QuizRequest,
  options: QuizLoadOptions
): Promise<QuizLoadResult> {
  const [allProg, starredIds] = await Promise.all([
    listAllWordProgress(),
    listStarredWordIds(true),
  ]);
  let ids: string[] = [];

  if (kind === 'unfamiliar_rank') {
    ids = allProg
      .filter((p) => p.colorTag !== 'mastered_green' && (p.unfamiliarCount ?? 0) > 0)
      .slice()
      .sort((a, b) => {
        const diff = (b.unfamiliarCount ?? 0) - (a.unfamiliarCount ?? 0);
        if (diff !== 0) return diff;
        return (b.unfamiliarUpdatedAt ?? b.updatedAt) - (a.unfamiliarUpdatedAt ?? a.updatedAt);
      })
      .map((p) => p.wordId);
  } else if (kind === 'starred') {
    ids = starredIds;
  } else if (kind === 'learned' && options.bookId) {
    const bookLists = await listStudyListsByBook(options.bookId);
    const bookIdSet = new Set<string>();
    for (const l of bookLists) {
      for (const wid of l.wordIds) bookIdSet.add(wid);
    }
    const idSet = new Set<string>();
    for (const p of allProg) {
      if (
        bookIdSet.has(p.wordId) &&
        (p.colorTag !== 'unlearned' || p.totalReviewCount > 0 || (p.unfamiliarCount ?? 0) > 0)
      ) {
        idSet.add(p.wordId);
      }
    }
    for (const wid of starredIds) {
      if (bookIdSet.has(wid)) idSet.add(wid);
    }
    ids = Array.from(idSet);
  } else if (kind === 'mastered') {
    ids = allProg.filter((p) => p.colorTag === 'mastered_green').map((p) => p.wordId);
  } else {
    // 已学单词统一包含熟知词、星标词及其他所有已学单词
    const idSet = new Set<string>();
    for (const p of allProg) {
      if (
        p.colorTag !== 'unlearned' ||
        p.totalReviewCount > 0 ||
        (p.unfamiliarCount ?? 0) > 0
      ) {
        idSet.add(p.wordId);
      }
    }
    for (const wid of starredIds) idSet.add(wid);
    ids = Array.from(idSet);
  }

  const rawWords = ids.length > 0 ? await getWordsByIds(ids) : [];
  const words = kind === 'unfamiliar_rank' ? orderWordsByIds(ids, rawWords) : rawWords;
  const shouldShuffle = kind === 'unfamiliar_rank' ? options.shuffle : true;
  // 按不熟度排行且选了 Top N 时，先取前 N 个最不熟的词再按需打乱
  const preSliced =
    kind === 'unfamiliar_rank' && request.limit !== null && request.limit > 0
      ? words.slice(0, Math.min(request.limit, words.length))
      : words;
  const targets = applyLimit(preSliced, request.limit, null, shouldShuffle);

  let pool: Word[] = [];
  if (options.bookId) {
    pool = await loadBookPool(options.bookId);
  }
  if (pool.length < MIN_POOL_SIZE) {
    const extra = await loadRandomWordsFromDb(FALLBACK_POOL_SIZE);
    pool = mergeWords(pool, extra);
  }
  pool = mergeWords(pool, words);

  const label =
    kind === 'mastered'
      ? '熟知词'
      : kind === 'starred'
        ? '星标单词'
        : kind === 'learned'
          ? '本书已学'
          : kind === 'unfamiliar_rank'
            ? '按不熟度排行'
            : '已学单词';
  return {
    title: label,
    subtitle: `${label} ${words.length} 词 · 本轮 ${targets.length} 题`,
    items: targets.map(toItem),
    distractorPool: capPool(pool),
  };
}

async function loadFromCustomWords(
  wordIds: readonly string[],
  request: QuizRequest,
  options: QuizLoadOptions
): Promise<QuizLoadResult> {
  const orderedAll = orderWordsByIds(wordIds, await getWordsByIds(wordIds));
  const activeWords = request.includeMastered
    ? orderedAll
    : await filterUnmasteredWithFallback(orderedAll);
  const targets = applyLimit(activeWords, request.limit, null, options.shuffle);

  let pool: Word[] = [];
  if (options.bookId) {
    pool = await loadBookPool(options.bookId);
  }
  if (pool.length < MIN_POOL_SIZE) {
    pool = mergeWords(pool, await loadRandomWordsFromDb(FALLBACK_POOL_SIZE));
  }
  pool = mergeWords(pool, orderedAll);

  return {
    title: '专项测验',
    subtitle: `共 ${activeWords.length} 词 · 本轮 ${targets.length} 题`,
    items: targets.map(toItem),
    distractorPool: capPool(pool),
  };
}

/**
 * 装载一轮题目。
 * 抛错仅代表数据层真出问题（如 listId 不存在），页面负责展示错误态。
 */
export async function loadQuizData(
  request: QuizRequest,
  options: QuizLoadOptions
): Promise<QuizLoadResult> {
  if (request.source === 'custom' && request.wordIds && request.wordIds.length > 0) {
    return loadFromCustomWords(request.wordIds, request, options);
  }
  if (
    request.source === 'notebook' ||
    request.source === 'mastered' ||
    request.source === 'starred' ||
    request.source === 'learned' ||
    request.source === 'unfamiliar_rank'
  ) {
    return loadFromCollection(request.source, request, options);
  }
  if (request.source === 'list' && request.listId !== null && request.listId.trim().length > 0) {
    return loadFromList(request.listId.trim(), request, options);
  }
  return loadFromToday(request, options);
}

// ==========================================================
// 4. 四选一选项生成
// ==========================================================

/**
 * 生成一道四选一题目：
 *   - en_to_zh / audio_to_zh：正确项 = 目标词释义，干扰项 = 同词书同词性的其它释义
 *   - zh_to_en              ：正确项 = 目标词拼写，干扰项 = 同词书的其它拼写
 * 同词性干扰项不足 3 个时，依次放宽到「同词书任意词性」，再放宽到「任意可用释义」。
 */
export function buildChoiceOptions(
  target: QuizWordItem,
  pool: readonly Word[],
  kind: ChoiceQuizKind
): QuizChoiceOption[] {
  const correctLabel = kind === 'zh_to_en' ? target.word.spelling : meaningLabel(target.meaning);
  const correctKey = correctLabel.trim().toLowerCase();
  const targetPos = normalizePos(target.meaning.pos);

  const labelOf = (word: Word, meaning: WordMeaning): string =>
    kind === 'zh_to_en' ? word.spelling : meaningLabel(meaning);

  const picked: Array<{ wordId: string; label: string }> = [];
  const usedKeys = new Set<string>([correctKey]);

  const tryPush = (wordId: string, label: string): boolean => {
    const key = label.trim().toLowerCase();
    if (key.length === 0 || usedKeys.has(key)) return false;
    usedKeys.add(key);
    picked.push({ wordId, label });
    return true;
  };

  const needCount = OPTION_COUNT - 1;
  // 按随机起点遍历候选池（避免在 240+ 题测验里重复完整洗牌 1200 词池造成卡顿）
  const poolLen = pool.length;
  const startOffset = poolLen > 0 ? Math.floor(Math.random() * poolLen) : 0;

  // 第一轮：同词书 + 同词性
  if (targetPos.length > 0 && poolLen > 0) {
    for (let step = 0; step < poolLen; step += 1) {
      if (picked.length >= needCount) break;
      const word = pool[(startOffset + step) % poolLen];
      if (word.id === target.word.id) continue;
      const meaning = findMeaningByPos(word, target.meaning.pos);
      if (meaning === null) continue;
      tryPush(word.id, labelOf(word, meaning));
    }
  }

  // 第二轮：同词书任意词性
  if (picked.length < needCount && poolLen > 0) {
    for (let step = 0; step < poolLen; step += 1) {
      if (picked.length >= needCount) break;
      const word = pool[(startOffset + step) % poolLen];
      if (word.id === target.word.id) continue;
      const meaning = pickMeaningForQuiz(word);
      if (meaning.zh.trim().length === 0) continue;
      tryPush(word.id, labelOf(word, meaning));
    }
  }

  // 第三轮：同一个词的其它释义（极小词书兜底，至少让题目能作答）
  if (picked.length < needCount) {
    for (const meaning of target.word.meanings) {
      if (picked.length >= needCount) break;
      if (meaning.zh.trim().length === 0) continue;
      tryPush(`${target.word.id}_alt`, labelOf(target.word, meaning));
    }
  }

  const entries = shuffleCopy(
    [{ wordId: target.word.id, label: correctLabel, isCorrect: true }].concat(
      picked.map((p) => ({ wordId: p.wordId, label: p.label, isCorrect: false }))
    )
  );
  return entries.map((entry, index) => ({
    id: target.key + '_' + kind + '_' + String(index),
    wordId: entry.wordId,
    label: entry.label,
    isCorrect: entry.isCorrect,
  }));
}

/** 一次性把整轮题目的选项都算好（避免翻页 / 重渲染时选项跳变） */
export function buildAllChoiceOptions(
  items: readonly QuizWordItem[],
  pool: readonly Word[],
  kind: ChoiceQuizKind
): QuizChoiceOption[][] {
  return items.map((item) => buildChoiceOptions(item, pool, kind));
}
