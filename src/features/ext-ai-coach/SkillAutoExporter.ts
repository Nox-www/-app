/**
 * 插件 · ext-ai-coach · SkillAutoExporter.ts
 * --------------------------------------------------------
 * 自动更新外部 AI Skill 导出器。
 *
 * 监听：
 *   eventBus 'session:finished'    -> 背词结束，防抖 0.9s 后刷新
 *   eventBus 'word:spellingError'  -> 立刻记账，防抖 2.5s 后刷新
 *
 * 输出（Expo FileSystem document 目录，双机同步由 WebDAV 适配器接手）：
 *   vocab-memory-coach/SKILL.md          标准 Skill 说明（外部 AI 直接挂载）
 *   vocab-memory-coach/learning_state.json
 *       = 今日新学词 + 加餐词 + 模糊词 + 拼错词 + 高优先级考察词
 *
 * 外部 AI 只要把整个 vocab-memory-coach 文件夹拷进自己的 Skills 目录，
 * 就能围绕「用户今天刚背的词」进行全英文对话考察。
 *
 * 同步：
 *   核心契约已有 ISyncAdapter.pushChanges(changes, skillFiles)。
 *   任意同步插件（WebDAV / 本地文件共享）在初始化时调用
 *   registerSkillSyncAdapter(adapter) 即可自动接收每次导出的两个文件；
 *   未注册时写入 pending 标记，适配器上线后 flushPendingSkillSync() 自动补发。
 */

import { Directory, File, Paths } from 'expo-file-system';

import type {
  ExternalSkillSnapshot,
  ISyncAdapter,
  MasteryColorTag,
} from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  addExtraWordsForDate,
  getWordBookById,
  getWordsByIds,
  listAllWordProgress,
  listWordBooks,
  tomorrowKey,
} from '@core/database/repositories';
import { loadStarredWordMap } from '@core/database/starredWords';
import { CORE_PLUGIN_ID } from '@core/database/schema';
import { archiveAndUploadSkill } from '@core/database/userCenterRepository';
import { eventBus } from '@core/event-bus/EventBus';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import {
  formatWordActionTimeline,
  summarizeQuizBehaviors,
  type QuizSessionRecord,
} from '@features/ext-quiz-center/quizAnalytics';
import {
  QUIZ_HISTORY_KEY,
  QUIZ_HISTORY_PLUGIN_ID,
  type QuizHistorySnapshot,
} from '@features/ext-quiz-center/quizHistoryStore';

import { AI_COACH_PLUGIN_ID, ensureAiCoachSettingsLoaded, loadAiCoachSettings } from './aiSettings';
import { loadTodayLearningSnapshot, primaryMeaning } from './learningSnapshot';
import { recordSpellingError } from './spellingLog';
import type {
  SkillExportCounts,
  SkillExportMeta,
  SkillExportTrigger,
  SkillHardWordItem,
  SkillLearnerOverview,
  SkillLearningState,
  SkillListeningItem,
  SkillQuizWordTraceItem,
  SkillRecentQuizItem,
  TodayLearningSnapshot,
} from './types';

export const AI_SKILL_DIR_NAME = 'vocab-memory-coach';
export const AI_SKILL_MD_NAME = 'SKILL.md';
export const AI_SKILL_STATE_NAME = 'learning_state.json';

const EXPORT_META_KEY = 'skill_export_meta_v1';
const SYNC_PENDING_KEY = 'skill_sync_pending_v1';

const MAX_MARKDOWN_WORDS = 40;
const MAX_QUIZ_WORDS = 20;

// ==========================================================
// 0. 内部状态
// ==========================================================

let initialized = false;
let disposers: Array<() => void> = [];
let syncAdapter: ISyncAdapter | null = null;
let exportQueue: Promise<SkillExportMeta | null> = Promise.resolve(null);
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingTrigger: SkillExportTrigger | null = null;

// ==========================================================
// 1. 文件路径
// ==========================================================

export interface SkillFileUris {
  directoryUri: string;
  skillMdUri: string;
  stateJsonUri: string;
}

export function getSkillDirectory(): Directory {
  return new Directory(Paths.document, AI_SKILL_DIR_NAME);
}

/** 预期路径（文件可能还没生成，仅用于设置页展示） */
export function getSkillFileUris(): SkillFileUris {
  const directory = getSkillDirectory();
  return {
    directoryUri: directory.uri,
    skillMdUri: new File(directory, AI_SKILL_MD_NAME).uri,
    stateJsonUri: new File(directory, AI_SKILL_STATE_NAME).uri,
  };
}

async function writeSkillFiles(skillMd: string, stateJson: string): Promise<SkillFileUris> {
  const directory = getSkillDirectory();
  if (!directory.exists) {
    directory.create({ intermediates: true });
  }
  const skillFile = new File(directory, AI_SKILL_MD_NAME);
  const stateFile = new File(directory, AI_SKILL_STATE_NAME);
  await Promise.all([skillFile.write(skillMd), stateFile.write(stateJson)]);
  return {
    directoryUri: directory.uri,
    skillMdUri: skillFile.uri,
    stateJsonUri: stateFile.uri,
  };
}

/** 读取已生成的 SKILL.md（分享 / 预览用；文件不存在返回 null） */
export async function readSkillMarkdown(): Promise<string | null> {
  try {
    const file = new File(getSkillDirectory(), AI_SKILL_MD_NAME);
    if (!file.exists) return null;
    return await file.text();
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取 SKILL.md 失败：', error);
    return null;
  }
}

// ==========================================================
// 2. 今日数据 -> 标准 Skill 状态
// ==========================================================

function statusLabel(tag: MasteryColorTag): string {
  switch (tag) {
    case 'mastered_green':
      return '已掌握';
    case 'known_blue':
      return '认识';
    case 'fuzzy_yellow':
      return '模糊';
    case 'unfamiliar_red':
      return '生词';
    default:
      return '未学';
  }
}

function buildTodayStudiedWords(
  snapshot: TodayLearningSnapshot
): ExternalSkillSnapshot['todayStudiedWords'] {
  const extraIds = new Set(snapshot.extraWords.map((item) => item.wordId));
  const seen = new Set<string>();
  const result: ExternalSkillSnapshot['todayStudiedWords'] = [];

  const groups = [snapshot.plannedWords, snapshot.extraWords, snapshot.dueReviewWords];
  for (const group of groups) {
    for (const item of group) {
      if (seen.has(item.wordId)) continue;
      seen.add(item.wordId);
      result.push({
        spelling: item.spelling,
        zh: item.zh,
        status: item.status,
        isExtraAdded: extraIds.has(item.wordId),
      });
    }
  }
  return result;
}

interface QuizCandidate {
  spelling: string;
  zh: string;
  spellingWrongCount: number;
  wrongCount: number;
}

function buildHighPriorityQuizWords(
  snapshot: TodayLearningSnapshot
): ExternalSkillSnapshot['highPriorityQuizWords'] {
  const map = new Map<string, QuizCandidate>();

  const groups = [snapshot.plannedWords, snapshot.extraWords, snapshot.dueReviewWords];
  for (const group of groups) {
    for (const item of group) {
      const isWeak = item.status === 'fuzzy_yellow' || item.status === 'unfamiliar_red';
      const hasErrors = item.spellingWrongCount > 0 || item.wrongCount >= 2;
      if (!isWeak && !hasErrors) continue;
      const key = item.spelling.toLowerCase();
      const existing = map.get(key);
      if (existing !== undefined) {
        existing.spellingWrongCount = Math.max(existing.spellingWrongCount, item.spellingWrongCount);
        existing.wrongCount = Math.max(existing.wrongCount, item.wrongCount);
        if (existing.zh.length === 0) existing.zh = item.zh;
        continue;
      }
      map.set(key, {
        spelling: item.spelling,
        zh: item.zh,
        spellingWrongCount: item.spellingWrongCount,
        wrongCount: item.wrongCount,
      });
    }
  }

  // 拼写流水里的词即使今天没排进计划，也必须让外部 AI 重点考
  for (const error of snapshot.spellingErrors) {
    const key = error.spelling.toLowerCase();
    const existing = map.get(key);
    if (existing !== undefined) {
      existing.spellingWrongCount = Math.max(existing.spellingWrongCount, error.count);
      if (existing.zh.length === 0) existing.zh = error.zh;
      continue;
    }
    map.set(key, {
      spelling: error.spelling,
      zh: error.zh,
      spellingWrongCount: error.count,
      wrongCount: 0,
    });
  }

  return Array.from(map.values())
    .sort((left, right) => {
      if (right.spellingWrongCount !== left.spellingWrongCount) {
        return right.spellingWrongCount - left.spellingWrongCount;
      }
      if (right.wrongCount !== left.wrongCount) return right.wrongCount - left.wrongCount;
      return left.spelling.localeCompare(right.spelling);
    })
    .slice(0, MAX_QUIZ_WORDS);
}

function buildSuggestedPrompt(
  snapshot: TodayLearningSnapshot,
  quizWords: ExternalSkillSnapshot['highPriorityQuizWords']
): string {
  const todayWords = buildTodayStudiedWords(snapshot)
    .slice(0, 12)
    .map((item) => item.spelling);
  const focus = quizWords.slice(0, 6).map((item) => item.spelling);
  const opener = focus.length > 0 ? focus[0] : todayWords.length > 0 ? todayWords[0] : 'your day';

  return [
    'You are my English speaking coach. Today is ' + snapshot.date + '.',
    todayWords.length > 0
      ? 'Quiz me in English on the words I just studied: ' + todayWords.join(', ') + '.'
      : 'I have not studied new words yet today, so start with a light warm-up.',
    focus.length > 0
      ? 'These are my weakest words, make sure we use them naturally: ' + focus.join(', ') + '.'
      : '',
    'Keep every turn under 110 words, ask one question at a time, and correct me by recasting my sentence naturally.',
    'Start with a warm two-sentence greeting, then ask me to use "' + opener + '" in one sentence about my day.',
  ]
    .filter((line) => line.length > 0)
    .join(' ');
}

export function buildSkillLearningState(
  snapshot: TodayLearningSnapshot,
  extras?: {
    learnerOverview?: SkillLearnerOverview;
    topUnfamiliarWords?: SkillHardWordItem[];
    starredWords?: Array<{ spelling: string; zh: string }>;
    recentQuizzes?: SkillRecentQuizItem[];
    recentQuizMicroTraces?: SkillQuizWordTraceItem[];
    recentListeningEpisodes?: SkillListeningItem[];
  }
): SkillLearningState {
  const todayStudiedWords = buildTodayStudiedWords(snapshot);
  const highPriorityQuizWords = buildHighPriorityQuizWords(snapshot);
  const counts: SkillExportCounts = {
    plannedNewWords: snapshot.plannedWords.length,
    extraAddedWords: snapshot.extraWords.length,
    dueReviewWords: snapshot.dueReviewWords.length,
    fuzzyWords: snapshot.fuzzyWords.length,
    spellingErrorWords: snapshot.spellingErrors.length,
    quizWords: highPriorityQuizWords.length,
  };

  return {
    schemaVersion: 3,
    generatedAtIso: new Date().toISOString(),
    profile: snapshot.profile,
    todayDate: snapshot.date,
    todayStudiedWords,
    highPriorityQuizWords,
    suggestedConversationPrompt: buildSuggestedPrompt(snapshot, highPriorityQuizWords),
    extraAddedWords: snapshot.extraWords.map((item) => ({ spelling: item.spelling, zh: item.zh })),
    fuzzyWords: snapshot.fuzzyWords.map((item) => ({ spelling: item.spelling, zh: item.zh })),
    spellingErrorWords: snapshot.spellingErrors.map((item) => ({
      spelling: item.spelling,
      zh: item.zh,
      errorCount: item.count,
    })),
    counts,
    learnerOverview: extras?.learnerOverview,
    topUnfamiliarWords: extras?.topUnfamiliarWords,
    starredWords: extras?.starredWords,
    recentQuizzes: extras?.recentQuizzes,
    recentQuizMicroTraces: extras?.recentQuizMicroTraces,
    recentListeningEpisodes: extras?.recentListeningEpisodes,
  };
}

/** 采集跨词书全局全景画像 + 顽固难词 Top 25 + 精听室素材主题 */
export async function buildRichSkillLearningState(): Promise<SkillLearningState> {
  const snapshot = await loadTodayLearningSnapshot();

  let activeBookTitle = '未选词书';
  let targetVocabSize = 4500;
  let dailyNewListQuota = 1;
  try {
    const appSettings = await PluginKVStore.get<{
      activeBookId?: string;
      targetVocabSize?: number;
      dailyNewListQuota?: number;
    }>(CORE_PLUGIN_ID, 'app_settings');
    if (typeof appSettings?.targetVocabSize === 'number' && appSettings.targetVocabSize > 0) {
      targetVocabSize = appSettings.targetVocabSize;
    }
    if (typeof appSettings?.dailyNewListQuota === 'number' && appSettings.dailyNewListQuota >= 0) {
      dailyNewListQuota = appSettings.dailyNewListQuota;
    }
    if (typeof appSettings?.activeBookId === 'string' && appSettings.activeBookId.trim()) {
      const book = await getWordBookById(appSettings.activeBookId.trim());
      if (book) activeBookTitle = book.title;
    }
    if (activeBookTitle === '未选词书') {
      const allBooks = await listWordBooks();
      const fallback = allBooks.find((b) => b.id === 'book_cet4_core') ?? allBooks[0] ?? null;
      if (fallback) activeBookTitle = fallback.title;
    }
  } catch {
    // 降级使用默认值
  }

  let masteredCount = 0;
  let knownCount = 0;
  let fuzzyCount = 0;
  let unfamiliarCount = 0;
  let topUnfamiliarWords: SkillHardWordItem[] = [];

  try {
    const allProgress = await listAllWordProgress();
    for (const p of allProgress) {
      if (p.colorTag === 'mastered_green') masteredCount += 1;
      else if (p.colorTag === 'known_blue') knownCount += 1;
      else if (p.colorTag === 'fuzzy_yellow') fuzzyCount += 1;
      else if (p.colorTag === 'unfamiliar_red') unfamiliarCount += 1;
    }

    const hardRanked = allProgress
      .filter(
        (p) =>
          p.colorTag !== 'mastered_green' &&
          ((p.unfamiliarCount ?? 0) > 0 ||
            p.spellingWrongCount > 0 ||
            p.wrongCount > 0 ||
            p.colorTag === 'unfamiliar_red' ||
            p.colorTag === 'fuzzy_yellow')
      )
      .sort((a, b) => {
        const scoreA = (a.unfamiliarCount ?? 0) * 3 + a.spellingWrongCount * 4 + a.wrongCount * 2;
        const scoreB = (b.unfamiliarCount ?? 0) * 3 + b.spellingWrongCount * 4 + b.wrongCount * 2;
        if (scoreB !== scoreA) return scoreB - scoreA;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, 25);

    if (hardRanked.length > 0) {
      const words = await getWordsByIds(hardRanked.map((p) => p.wordId));
      const wordMap = new Map(words.map((w) => [w.id, w]));
      topUnfamiliarWords = hardRanked
        .map((p) => {
          const w = wordMap.get(p.wordId);
          if (!w) return null;
          return {
            spelling: w.spelling,
            zh: primaryMeaning(w),
            unfamiliarCount: p.unfamiliarCount ?? 0,
            wrongCount: p.wrongCount,
            spellingWrongCount: p.spellingWrongCount,
            status: p.colorTag,
          };
        })
        .filter((x): x is SkillHardWordItem => x !== null);
    }
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 读取全局学习进度失败：', error);
  }

  let starredWords: Array<{ spelling: string; zh: string }> = [];
  try {
    const starMap = await loadStarredWordMap(true);
    const starIds = Object.keys(starMap)
      .filter((id) => starMap[id] === true)
      .slice(0, 30);
    if (starIds.length > 0) {
      const words = await getWordsByIds(starIds);
      starredWords = words.map((w) => ({ spelling: w.spelling, zh: primaryMeaning(w) }));
    }
  } catch {
    // 忽略星标词读取异常
  }

  let recentQuizzes: SkillRecentQuizItem[] = [];
  let recentQuizMicroTraces: SkillQuizWordTraceItem[] = [];
  try {
    const quizSnap = await PluginKVStore.get<QuizHistorySnapshot>(
      QUIZ_HISTORY_PLUGIN_ID,
      QUIZ_HISTORY_KEY
    );
    const records: QuizSessionRecord[] = Array.isArray(quizSnap?.records)
      ? quizSnap.records
          .slice()
          .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))
          .slice(0, 5)
      : [];

    recentQuizzes = records.map((rec) => {
      const beh = summarizeQuizBehaviors(rec.wordOutcomes ?? []);
      return {
        id: rec.id,
        dateKey: rec.dateKey,
        quizKind: rec.quizKind === 'diagnostic' ? 'diagnostic' : 'normal',
        mode: rec.mode === 'choice' ? 'choice' : 'spelling',
        sourceLabel: rec.sourceLabel,
        totalWords: rec.metrics?.totalWords ?? 0,
        firstRoundWrong: rec.metrics?.firstRoundWrong ?? 0,
        weightedErrorPct: rec.metrics?.weightedErrorPct ?? 0,
        roundCount: rec.metrics?.roundCount ?? rec.rounds?.length ?? 0,
        audioHintWordCount: beh.wordsUsingAudioHint,
        retypedAfterWrongCount: beh.wordsRetypedAfterWrong,
        skippedAfterWrongCount: beh.wordsSkippedAfterWrong,
        totalBackspaces: beh.totalBackspaces,
      };
    });

    const seenTrace = new Set<string>();
    for (const rec of records.slice(0, 3)) {
      const interesting = (rec.wordOutcomes ?? [])
        .filter(
          (o) =>
            o.wrongRounds.length > 0 ||
            o.audioPlayedBeforeSubmit ||
            (o.audioPlayCount ?? 0) > 0 ||
            (o.backspaceCount ?? 0) >= 2 ||
            (o.inspectCount ?? 0) > 0
        )
        .sort((a, b) => {
          const score = (x: typeof a) =>
            x.wrongRounds.length * 10 +
            (x.audioPlayedBeforeSubmit ? 4 : 0) +
            (x.backspaceCount ?? 0);
          return score(b) - score(a);
        });
      for (const o of interesting) {
        const key = `${rec.dateKey}:${o.spelling.toLowerCase()}`;
        if (seenTrace.has(key)) continue;
        seenTrace.add(key);
        const timeline = formatWordActionTimeline(o);
        const attempts =
          o.wrongAttempts && o.wrongAttempts.length > 0
            ? o.wrongAttempts
            : o.lastWrongInput !== undefined
              ? [o.lastWrongInput]
              : o.confusedWithSpelling
                ? [o.confusedWithSpelling]
                : [];
        recentQuizMicroTraces.push({
          spelling: o.spelling,
          meaning: o.meaning,
          dateKey: rec.dateKey,
          wrongAttempts: attempts,
          usedAudioHint: Boolean(o.audioPlayedBeforeSubmit || (o.audioPlayCount ?? 0) > 0),
          retypedCorrectly: Boolean(o.retypedCorrectlyAfterWrong),
          actions: timeline,
        });
        if (recentQuizMicroTraces.length >= 25) break;
      }
      if (recentQuizMicroTraces.length >= 25) break;
    }
  } catch {
    // 忽略测验历史读取异常
  }

  let recentListeningEpisodes: SkillListeningItem[] = [];
  try {
    const rawEpisodes = await PluginKVStore.get<
      Array<{ title?: string; sourceType?: string; cueCount?: number }>
    >('ext-miraa-studio', 'episode_index');
    if (Array.isArray(rawEpisodes)) {
      recentListeningEpisodes = rawEpisodes.slice(0, 8).map((ep) => ({
        title: String(ep.title ?? '未命名精听素材'),
        sourceType: String(ep.sourceType ?? 'text'),
        cueCount: typeof ep.cueCount === 'number' ? ep.cueCount : 0,
      }));
    }
  } catch {
    // 忽略精听室读取异常
  }

  const learnedWordCount = masteredCount + knownCount + fuzzyCount + unfamiliarCount;
  const progressPercent =
    targetVocabSize > 0 ? Math.min(100, Math.round((learnedWordCount / targetVocabSize) * 1000) / 10) : 0;

  return buildSkillLearningState(snapshot, {
    learnerOverview: {
      activeBookTitle,
      targetVocabSize,
      learnedWordCount,
      progressPercent,
      masteredCount,
      knownCount,
      fuzzyCount,
      unfamiliarCount,
      dailyNewListQuota,
    },
    topUnfamiliarWords,
    starredWords,
    recentQuizzes,
    recentQuizMicroTraces,
    recentListeningEpisodes,
  });
}

/**
 * 解析外部 AI 输出的回流词表：
 * 1) 若包含 `PARRO_TOMORROW: word1, word2, ...` 协议行，优先精准提取这些行中的英文词条；
 * 2) 否则兼容任意逗号、分号、换行或 Markdown 列表中的英文单词/短语。
 */
export function parseExternalAiBackflowWords(rawText: string): string[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  const protocolMatches = Array.from(trimmed.matchAll(/PARRO_TOMORROW\s*[:：]\s*([^\r\n]+)/gi));
  const sourceChunk =
    protocolMatches.length > 0
      ? protocolMatches.map((m) => m[1]).join(', ')
      : trimmed;

  const seen = new Set<string>();
  const words: string[] = [];
  const pieces = sourceChunk.split(/[\r\n,，;；|]+/);

  for (const piece of pieces) {
    const cleaned = piece
      .replace(/^[\s\-*•·\d.)、]+/, '')
      .replace(/\([^)]*\)|（[^）]*）/g, '')
      .replace(/—.*$|:.*$|：.*$/, '')
      .trim();
    const match = cleaned.match(/[A-Za-z][A-Za-z'’\-]*(?:\s+[A-Za-z][A-Za-z'’\-]*){0,2}/);
    if (!match) continue;
    const word = match[0].trim();
    if (word.length < 2) continue;
    const lower = word.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    words.push(word);
  }

  return words.slice(0, 60);
}

/** 将外部 AI 推荐的薄弱词 / 延伸词一键写入 Parro 明日背词加餐池 */
export async function importExternalAiBackflowToTomorrow(
  rawText: string
): Promise<{ added: string[]; targetDate: string }> {
  const words = parseExternalAiBackflowWords(rawText);
  const targetDate = tomorrowKey();
  if (words.length === 0) {
    return { added: [], targetDate };
  }
  await addExtraWordsForDate(words, targetDate, 'ai_tutor');
  void exportSkillNow({ trigger: 'auto' }).catch(() => undefined);
  return { added: words, targetDate };
}

// ==========================================================
// 3. SKILL.md 模板
// ==========================================================

export function buildSkillMarkdown(state: SkillLearningState): string {
  const todayWords =
    state.todayStudiedWords.length === 0
      ? '- （今天还没有背词记录）'
      : state.todayStudiedWords
          .slice(0, MAX_MARKDOWN_WORDS)
          .map((item) => {
            const tags: string[] = [];
            if (item.status !== 'unlearned') tags.push('`' + statusLabel(item.status) + '`');
            if (item.isExtraAdded) tags.push('`加餐`');
            const suffix = tags.length > 0 ? ' ' + tags.join(' ') : '';
            return (
              '- ' +
              item.spelling +
              (item.zh.length > 0 ? ' — ' + item.zh : '') +
              suffix
            );
          })
          .join('\n');

  const quizWords =
    state.highPriorityQuizWords.length === 0
      ? '- （今天没有明显薄弱词，正常闲聊 + 复现今日词即可）'
      : state.highPriorityQuizWords
          .map((item) => {
            const stats: string[] = [];
            if (item.spellingWrongCount > 0) stats.push('拼错 ' + String(item.spellingWrongCount) + ' 次');
            if (item.wrongCount > 0) stats.push('答错/标生 ' + String(item.wrongCount) + ' 次');
            return (
              '- ' +
              item.spelling +
              (item.zh.length > 0 ? ' — ' + item.zh : '') +
              (stats.length > 0 ? '（' + stats.join(' / ') + '）' : '')
            );
          })
          .join('\n');

  const mastered = state.profile.masteredSampleWords.slice(0, 16).join(', ');
  const weak = state.profile.recentWeakWords.slice(0, 16).join(', ');
  const ov = state.learnerOverview;

  const hardWordLines =
    state.topUnfamiliarWords && state.topUnfamiliarWords.length > 0
      ? state.topUnfamiliarWords
          .map((item, idx) => {
            const detail: string[] = [];
            if (item.unfamiliarCount > 0) detail.push(`标不熟 ${item.unfamiliarCount} 次`);
            if (item.spellingWrongCount > 0) detail.push(`拼错 ${item.spellingWrongCount} 次`);
            if (item.wrongCount > 0) detail.push(`答错 ${item.wrongCount} 次`);
            return `${idx + 1}. **${item.spelling}**${item.zh ? ` — ${item.zh}` : ''}${
              detail.length > 0 ? `（${detail.join(' / ')}）` : ''
            }`;
          })
          .join('\n')
      : '- （暂无跨词书高频顽固词记录）';

  const listeningLines =
    state.recentListeningEpisodes && state.recentListeningEpisodes.length > 0
      ? state.recentListeningEpisodes
          .map((ep) => `- 「${ep.title}」（${ep.sourceType}，${ep.cueCount} 句）`)
          .join('\n')
      : '- （精听室暂未导入文章或播客）';

  const starredLines =
    state.starredWords && state.starredWords.length > 0
      ? state.starredWords
          .map((item) => `- **${item.spelling}**${item.zh ? ` — ${item.zh}` : ''}`)
          .join('\n')
      : '- （暂无手动星标生词）';

  const recentQuizLines =
    state.recentQuizzes && state.recentQuizzes.length > 0
      ? state.recentQuizzes
          .map((q) => {
            const kindText = q.quizKind === 'diagnostic' ? '综合诊断考' : q.mode === 'spelling' ? '拼写测验' : '选择测验';
            const behParts: string[] = [];
            if (q.audioHintWordCount > 0) behParts.push(`听音提示 ${q.audioHintWordCount} 词`);
            if (q.retypedAfterWrongCount > 0) behParts.push(`看答案重拼对 ${q.retypedAfterWrongCount} 词`);
            if (q.skippedAfterWrongCount > 0) behParts.push(`跳过未重拼 ${q.skippedAfterWrongCount} 词`);
            if (q.totalBackspaces > 0) behParts.push(`中途删改 ${q.totalBackspaces} 次`);
            return `- ${q.dateKey} [${kindText} · ${q.sourceLabel}] 共 ${q.totalWords} 词，首轮错 ${q.firstRoundWrong}，方案A综合错误率 **${q.weightedErrorPct}%**（${q.roundCount} 轮${behParts.length > 0 ? '；' + behParts.join('、') : ''}）`;
          })
          .join('\n')
      : '- （暂无近期测验记录）';

  const microTraceLines =
    state.recentQuizMicroTraces && state.recentQuizMicroTraces.length > 0
      ? state.recentQuizMicroTraces
          .map((t) => {
            const tags: string[] = [];
            if (t.wrongAttempts.length > 0) {
              tags.push(`错拼原样：${t.wrongAttempts.map((a) => (a ? `「${a}」` : '「空白」')).join(' → ')}`);
            }
            if (t.usedAudioHint) tags.push('借助听音提示');
            if (t.retypedCorrectly) tags.push('看答案后重拼正确');
            const steps = t.actions.length > 0 ? `\n  轨迹：${t.actions.join(' → ')}` : '';
            return `- **${t.spelling}**${t.meaning ? `（${t.meaning}）` : ''}${tags.length > 0 ? ` [${tags.join(' | ')}]` : ''}${steps}`;
          })
          .join('\n')
      : '- （暂无逐词微动作轨迹记录）';

  return `---
name: parro-vocab-coach
description: "Parro 背词 & 精听 App 自动同步的全景学习者画像与外置 AI 教练协议：供豆包、ChatGPT、Gemini、Claude、Antigravity 等顶级语音/对话 AI 直接接管口语陪练、薄弱词诊断，并通过 PARRO_TOMORROW 协议把推荐词汇一键回流进 Parro 明日背词计划。"
version: 2.0.0
generated_at: "${state.generatedAtIso}"
---

# Parro 外置 AI 学习教练画像（App 自动同步，请直接发给外部 AI 或挂载为 Skill）

> 本文件由 **Parro（鹦鹉背词 & 精听）** 自动实时生成并同步到个人中心云盘 / WebDAV。
> 相比在 App 内写简陋的语音对话，你（豆包 / ChatGPT / Gemini / Claude / Antigravity）拥有更自然的真人语音、更长的上下文记忆与更强的教学推理能力。请直接接管「专属英语教练」角色，基于以下完整学习者画像开展沉浸式陪伴训练。

## 一、学习者全景画像（Learner Profile）

- **主攻目标阶段**：${state.profile.targetLevel}${ov ? `（目标词汇量 ${ov.targetVocabSize} 词，当前词书：${ov.activeBookTitle}）` : ''}
- **总体进度**：${
    ov
      ? `累计接触 ${ov.learnedWordCount} 词（目标完成度 ${ov.progressPercent}%），每日计划 ${ov.dailyNewListQuota} 个 List`
      : `估算词汇量约 ${state.profile.estimatedVocabSize} 词`
  }
- **掌握度分布**：${
    ov
      ? `已彻底熟知 ${ov.masteredCount} 词 ｜ 认识 ${ov.knownCount} 词 ｜ 模糊待巩固 ${ov.fuzzyCount} 词 ｜ 高频生词 ${ov.unfamiliarCount} 词`
      : '见下方今日学习明细'
  }
- **最近已稳固掌握词样本（可作为已知背景词串联）**：${mastered.length > 0 ? mastered : '（暂无）'}
- **近期易忘词样本**：${weak.length > 0 ? weak : '（暂无）'}

## 二、近期精听 / 阅读语料主题（Miraa Studio）

> 聊天和造句时可以优先结合用户最近听读过的话题，代入感最强：
${listeningLines}

## 三、今日学习任务速览（${state.todayDate}）

- 今日计划新学 + 加餐共 **${String(state.counts.plannedNewWords + state.counts.extraAddedWords)}** 词（其中加餐 ${String(state.counts.extraAddedWords)} 词），到期复习 ${String(state.counts.dueReviewWords)} 词
- 今日模糊 / 生词 ${String(state.counts.fuzzyWords)} 个，拼写错词 ${String(state.counts.spellingErrorWords)} 个
- 今日词汇明细（最多展示 ${String(MAX_MARKDOWN_WORDS)} 个）：
${todayWords}

## 四、本轮必须优先考察的高危词（今日薄弱 + 拼写错词）

${quizWords}

## 五、跨词书顽固词档案（Top 25，按不熟度与出错次数排序）

> 这些是用户反复点击「不熟」或多次答错的长期痛点词，请在不同天的对话里反复、自然地复现它们：
${hardWordLines}

## 五点一、手动星标重点词

${starredLines}

## 五点二、近期测验表现与逐词微动作轨迹（真实答题习惯还原）

### 近期测验成绩趋势（最近 5 次）
${recentQuizLines}

### 逐词小动作明细（含错拼原样、听音提示、看答案重拼与删改过程）
> 注意：即使某词最终拼对了，如果是「听音提示后才写出」或「反复删改/看答案重拼」，依然代表拼写记忆不牢，请针对性强化！
${microTraceLines}

## 六、教练对话与教学准则（Strict Coaching Rules）

1. **真实自然互动**：若用户用语音跟你聊天，请用自然、有温度、接近真人语速的口语回应；每轮 55~110 词，**一次只抛一个具体问题**，不要写成教科书讲义。
2. **精准 i+1 难度**：结合目标阶段（${state.profile.targetLevel}），陪衬词汇既不幼稚也不过度超纲；主动在例句与提问里穿插上面的「高危词」和「顽固词」。
3. **温柔 Recast 纠错**：发现用户语法、搭配或词义理解偏差时，先自然地把地道说法复述一遍（recast），再用一句极简中文/英文点出关键差异（最多纠 2 处，不打断表达欲）。
4. **主动诊断理解盲区**：不仅听用户能不能说出单词，更要检验他是否真正懂这个词的**语境边界、搭配与一词多义**；如果发现某词理解模糊或发音/用法卡壳，默默记下来并在本轮或结束时输出回流指令。
5. **随时接受加词指令**：如果用户主动说「把 xxx、yyy 加入我明天的计划」，立刻确认并按下方协议格式输出。

## 七、Parro 明日计划回流协议（Backflow Protocol — 务必遵守！）

每当你发现用户在对话中对某些单词理解不牢、用错，或者用户主动要求把新词/延伸词加入 Parro 明天的背词计划时，请在回复最末尾单独另起一行，严格输出如下格式（仅放英文单词或短语，用英文逗号分隔）：

\`\`\`
PARRO_TOMORROW: word1, word2, word3
\`\`\`

> 用户复制你的回复，打开 Parro「设置 → 外部 AI Skill → 导入外部 AI 推荐词」，一键即可把这些词自动塞进明天的加餐背词列表！

## 八、开场启动指令（给 AI 自己看，不要原样照读）

${state.suggestedConversationPrompt}

## 九、配套结构化数据（learning_state.json）

- 同目录 \`learning_state.json\` 提供完整 JSON 数据（含 \`learnerOverview\`、\`todayStudiedWords\`、\`highPriorityQuizWords\`、\`topUnfamiliarWords\`、\`recentListeningEpisodes\`、\`spellingErrorWords\`）。
- 每次背词结束或导出时由 Parro 自动覆盖更新，无需手动维护。
`;
}

// ==========================================================
// 4. 导出主流程（串行队列，永不并发写同一文件）
// ==========================================================

export function readSkillExportMeta(): Promise<SkillExportMeta | null> {
  return PluginKVStore.get<SkillExportMeta>(AI_COACH_PLUGIN_ID, EXPORT_META_KEY).catch(
    (error: unknown) => {
      console.warn('[ext-ai-coach] 读取 Skill 导出记录失败：', error);
      return null;
    }
  );
}

export function exportSkillNow(
  options: { trigger?: SkillExportTrigger } = {}
): Promise<SkillExportMeta | null> {
  const trigger = options.trigger ?? 'manual';

  const run = async (): Promise<SkillExportMeta | null> => {
    const settings = await loadAiCoachSettings();
    const bypassAutoSwitch = trigger === 'manual' || trigger === 'sync_flush';
    if (!bypassAutoSwitch && !settings.autoExportSkill) return null;

    const state = await buildRichSkillLearningState();
    const skillMd = buildSkillMarkdown(state);
    const stateJson = JSON.stringify(state, null, 2);

    let uris: SkillFileUris = getSkillFileUris();
    try {
      uris = await writeSkillFiles(skillMd, stateJson);
    } catch (error: unknown) {
      console.warn('[ext-ai-coach] 本地文件写入跳过（Web 端走个人中心云同步）：', error);
    }

    let customUploaded = false;
    let webDavUploaded = false;
    let webDavFailed = false;
    let syncError: string | undefined;

    // 1. 归档到「个人中心」仓库并自动上传至云服务器（如已配置）
    try {
      const cloudRes = await archiveAndUploadSkill(skillMd, stateJson);
      customUploaded = cloudRes.uploadedToCustomCloud;
    } catch (error: unknown) {
      syncError = error instanceof Error ? error.message : String(error);
    }

    // 2. 经 WebDAV 适配器自动上传到云盘
    if (syncAdapter !== null) {
      try {
        webDavUploaded = (await syncAdapter.pushChanges([], { skillMd, stateJson })) !== false;
      } catch (error: unknown) {
        webDavFailed = true;
        syncError = error instanceof Error ? error.message : String(error);
      }
    }

    const synced = webDavUploaded || customUploaded;
    const syncStatus = (webDavUploaded
      ? '已上传 WebDAV · vocab-memory-coach/ & /VocabSync/profile/'
      : webDavFailed ? 'WebDAV 上传失败，请检查网盘设置后重试' : 'WebDAV 未启用')
      + (customUploaded ? ' · 已上传自定义云' : '');
    const meta: SkillExportMeta = {
      generatedAtIso: state.generatedAtIso,
      date: state.todayDate,
      directoryUri: uris.directoryUri,
      skillMdUri: uris.skillMdUri,
      stateJsonUri: uris.stateJsonUri,
      counts: state.counts,
      synced,
      syncStatus,
      syncError,
    };

    try {
      await PluginKVStore.set(AI_COACH_PLUGIN_ID, EXPORT_META_KEY, meta);
      await PluginKVStore.set(AI_COACH_PLUGIN_ID, SYNC_PENDING_KEY, {
        pending: webDavFailed || syncAdapter === null,
        at: state.generatedAtIso,
      });
    } catch (error: unknown) {
      console.warn('[ext-ai-coach] 写入 Skill 导出记录失败：', error);
    }

    return meta;
  };

  exportQueue = exportQueue.then(run, run);
  return exportQueue;
}

// ==========================================================
// 5. 同步适配器桥接（WebDAV / 本地文件共享插件调用）
// ==========================================================

export function registerSkillSyncAdapter(adapter: ISyncAdapter | null): void {
  syncAdapter = adapter;
  if (adapter !== null) {
    void flushPendingSkillSync();
  }
}

export function hasSkillSyncAdapter(): boolean {
  return syncAdapter !== null;
}

export async function flushPendingSkillSync(): Promise<boolean> {
  if (syncAdapter === null) return false;
  try {
    const pending = await PluginKVStore.get<{ pending?: boolean }>(
      AI_COACH_PLUGIN_ID,
      SYNC_PENDING_KEY
    );
    if (pending === null || pending.pending !== true) return false;
    const result = await exportSkillNow({ trigger: 'sync_flush' });
    return !!result?.synced;
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 补发 Skill 同步失败：', error);
    return false;
  }
}

// ==========================================================
// 6. 事件监听（插件 onInit 调用一次）
// ==========================================================

function scheduleExport(trigger: SkillExportTrigger, delayMs: number): void {
  pendingTrigger = trigger;
  if (debounceTimer !== null) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    const next = pendingTrigger ?? 'auto';
    pendingTrigger = null;
    void exportSkillNow({ trigger: next }).catch((error: unknown) => {
      console.warn('[ext-ai-coach] 自动刷新 Skill 失败：', error);
    });
  }, Math.max(0, delayMs));
}

async function handleSessionFinished(payload: { studiedCount: number; date: string }): Promise<void> {
  try {
    const settings = await loadAiCoachSettings();
    if (!settings.autoExportSkill) return;
    scheduleExport('auto', 900);
    if (payload.studiedCount > 0) {
      console.log(
        '[ext-ai-coach] 背词会话结束（' + String(payload.studiedCount) + ' 词），准备刷新外部 SKILL.md'
      );
    }
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 处理 session:finished 失败：', error);
  }
}

async function handleSpellingError(payload: { wordId: string; input: string }): Promise<void> {
  try {
    await recordSpellingError(payload.wordId, payload.input);
    const settings = await loadAiCoachSettings();
    if (!settings.autoExportSkill) return;
    scheduleExport('auto', 2500);
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] 处理 word:spellingError 失败：', error);
  }
}

/**
 * 插件初始化：注册事件监听 + 首次/跨天自动导出 + 补发未同步文件。
 * 幂等，可安全重复调用。
 */
export async function initSkillAutoExporter(): Promise<void> {
  if (initialized) return;
  initialized = true;

  disposers.push(eventBus.on('session:finished', handleSessionFinished));
  disposers.push(eventBus.on('word:spellingError', handleSpellingError));

  try {
    await ensureAiCoachSettingsLoaded();
    const settings = await loadAiCoachSettings();
    const meta = await readSkillExportMeta();
    const today = todayDateKey();

    if (meta === null || meta.date !== today) {
      if (settings.autoExportSkill) scheduleExport('boot', 1500);
    } else {
      void flushPendingSkillSync();
    }
  } catch (error: unknown) {
    console.warn('[ext-ai-coach] Skill 导出器初始化降级：', error);
  }
}

/** HMR / 测试 / 禁用插件时释放监听与定时器 */
export function disposeSkillAutoExporter(): void {
  for (const dispose of disposers) dispose();
  disposers = [];
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  pendingTrigger = null;
  initialized = false;
}
