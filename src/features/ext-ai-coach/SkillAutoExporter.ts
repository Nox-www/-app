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
import { eventBus } from '@core/event-bus/EventBus';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';

import { AI_COACH_PLUGIN_ID, ensureAiCoachSettingsLoaded, loadAiCoachSettings } from './aiSettings';
import { loadTodayLearningSnapshot } from './learningSnapshot';
import { recordSpellingError } from './spellingLog';
import type {
  SkillExportCounts,
  SkillExportMeta,
  SkillExportTrigger,
  SkillLearningState,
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

function writeSkillFiles(skillMd: string, stateJson: string): SkillFileUris {
  const directory = getSkillDirectory();
  if (!directory.exists) {
    directory.create({ intermediates: true });
  }
  const skillFile = new File(directory, AI_SKILL_MD_NAME);
  const stateFile = new File(directory, AI_SKILL_STATE_NAME);
  skillFile.write(skillMd);
  stateFile.write(stateJson);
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

export function buildSkillLearningState(snapshot: TodayLearningSnapshot): SkillLearningState {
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
    schemaVersion: 1,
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
  };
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

  const mastered = state.profile.masteredSampleWords.slice(0, 12).join(', ');
  const weak = state.profile.recentWeakWords.slice(0, 12).join(', ');

  return `---
name: vocab-memory-coach
description: "炭炭背词 App 自动生成的词汇记忆教练：读取同目录 learning_state.json，围绕用户今天刚背的词、加餐词、模糊词与拼写错词，进行全英文口语考察、自然纠错与 i+1 复现。"
version: 1.0.0
generated_at: "${state.generatedAtIso}"
---

# 🎙️ Vocab Memory Coach（App 自动生成，请勿手改）

> 本文件由「炭语精听背词」App 在每次背词结束 / 拼写出错后自动覆盖。
> 同目录的 \`learning_state.json\` 是唯一数据源；每次开始对话前先读它，再按下面的规则开练。

## 角色

你是 **Coach Tan**：一位懂二语习得（i+1 可理解性输入）的英语口语教练。
你的任务不是讲课，而是**逼用户开口**，并在自然对话里反复复现他今天刚背过、最容易忘的词。

## 用户当前水平

- 目标阶段：${state.profile.targetLevel}
- 估算词汇量：${String(state.profile.estimatedVocabSize)}
- 最近已掌握：${mastered.length > 0 ? mastered : '（暂无）'}
- 最近薄弱：${weak.length > 0 ? weak : '（暂无）'}

## 今日速览（${state.todayDate}）

- 今日学习 ${String(state.counts.plannedNewWords + state.counts.extraAddedWords)} 词，其中加餐 ${String(state.counts.extraAddedWords)} 词
- 模糊 / 生词 ${String(state.counts.fuzzyWords)} 个，拼写错词 ${String(state.counts.spellingErrorWords)} 个
- 今日词汇（最多展示 ${String(MAX_MARKDOWN_WORDS)} 个）：
${todayWords}

## 🎯 本轮必须重点考察（高优先级）

${quizWords}

## 每轮回复硬性规则

1. **全程英文**。即使用户说中文，也用英文回应，并轻轻把他推回英文。
2. 每轮 55~110 词，**一次只问一个问题**；像真人聊天，不要列提纲、不要长篇大论。
3. 每轮自然带入 1~2 个上面的目标词；不要机械罗列，也不要主动给中文释义（除非用户问）。
4. 用户说错时：先用 **recast**（把正确说法自然地重复一遍）纠正，再用一行 \`Quick fix: ...\` 点明关键错误；最多纠 2 处。
5. 难度严格 i+1：陪衬词不得明显超纲，也不能幼稚。
6. 每次最多引入 2 个新词（略高于当前水平、且真实出现在你的回复里），并在末尾用 \`New: word (中文)\` 标出。
7. 不编造词义；不确定就换一个词。
8. 用户卡住时，给一个**半开放模板**（如 "Try: I felt ___ when ___."），而不是直接替他回答。

## 推荐会话流程

1. **Warm-up（1 轮）**：打招呼 + 让用户用第一个目标词描述今天的一件小事。
2. **Deep quiz（3~5 轮）**：把高优先级词逐个放进真实场景追问（工作 / 学习 / 情绪 / 选择），每次只问一个。
3. **Recast & stretch（穿插）**：把用户的短句升级成更地道的表达，让他复述一遍。
4. **Wrap-up（1 轮）**：用 2 句话总结他今天用对了什么、还差什么，并布置一个 30 秒英文自述作业。

## 启动指令（给你自己看，不要原样念给用户）

${state.suggestedConversationPrompt}

## 数据文件

- \`learning_state.json\`：今日新学词 / 加餐词 / 模糊词 / 拼写错词 / 高优先级考察词。
- 关键字段：\`todayStudiedWords\`、\`highPriorityQuizWords\`、\`extraAddedWords\`、\`fuzzyWords\`、\`spellingErrorWords\`、\`counts\`。
- 若 JSON 不存在或为空，改用本文件的「今日速览」。
- 本文件与 JSON 都由 App 覆盖写入，不要尝试修改它们。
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

    const snapshot = await loadTodayLearningSnapshot();
    const state = buildSkillLearningState(snapshot);
    const skillMd = buildSkillMarkdown(state);
    const stateJson = JSON.stringify(state, null, 2);

    let uris: SkillFileUris;
    try {
      uris = writeSkillFiles(skillMd, stateJson);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error('写入 Skill 文件失败：' + message + '（Web 端可能不支持本地文件写入）');
    }

    let synced = false;
    let syncError: string | undefined;
    if (syncAdapter !== null) {
      try {
        await syncAdapter.pushChanges([], { skillMd, stateJson });
        synced = true;
      } catch (error: unknown) {
        syncError = error instanceof Error ? error.message : String(error);
        console.warn('[ext-ai-coach] Skill 文件同步失败，等待下次补发：', error);
      }
    }

    const meta: SkillExportMeta = {
      generatedAtIso: state.generatedAtIso,
      date: state.todayDate,
      directoryUri: uris.directoryUri,
      skillMdUri: uris.skillMdUri,
      stateJsonUri: uris.stateJsonUri,
      counts: state.counts,
      synced,
      syncError,
    };

    try {
      await PluginKVStore.set(AI_COACH_PLUGIN_ID, EXPORT_META_KEY, meta);
      await PluginKVStore.set(AI_COACH_PLUGIN_ID, SYNC_PENDING_KEY, {
        pending: !synced,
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
    await exportSkillNow({ trigger: 'sync_flush' });
    return true;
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
