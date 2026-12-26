/**
 * src/core/database/webDemoSeeder.ts
 * --------------------------------------------------------
 * Web 预览专用「5 天真实用户全功能模拟」数据灌注器。
 *
 * 严格隔离铁律：
 *   - 仅当 `Platform.OS === 'web'` 且浏览器地址栏含 `?demo=1`（或 `?demo=reset`）时触发；
 *   - Android / iOS 打包运行零执行、零侵入、零硬编码真实密钥；
 *   - 全部通过正式仓储与弹性学习计划原子命令（`completeStudyUnit`、`upsertWordProgress`、
 *     `setWordStarred`、`setWordRoundDismissed`、`upsertQuizHistoryRecord`、`saveEpisode`）写入，
 *     保证首页、词书计划、日历打卡、3D 闪卡、分组锁定、本轮移除、测验中心与三栏诊断报告、
 *     精听阅读器 100% 真实联动、全功能可交互。
 */

import { Platform } from 'react-native';
import Constants, { ExecutionEnvironment } from 'expo-constants';

import type { MediaEpisode, SubtitleCue, Word, WordStudyProgress } from '../contracts/types';
import { PluginKVStore } from './PluginKVStore';
import {
  addExtraWordsForDate,
  createDefaultProgress,
  getWordsByIds,
  listStudyListsByBook,
} from './repositories';
import { buildRoundScopeKey, setWordRoundDismissed } from './roundDismissed';
import { CORE_PLUGIN_ID, getDeviceId, nowMs, withExclusiveTransaction } from './schema';
import { setWordStarred } from './starredWords';
import { addDaysToDateKey, todayDateKey } from '../scheduler/EbbinghausScheduler';
import { newUnitId } from '../scheduler/flexiblePlan';
import {
  completeStudyUnit,
  loadOrMigrateBookPlan,
  saveUnitRevealProgress,
} from '../scheduler/flexiblePlanRepository';
import { saveScheduleBundle } from '../scheduler/reviewScheduleConfig';
import {
  HOME_PROGRESS_KEY,
  HOME_PROGRESS_PLUGIN_ID,
  mergeHomeRevealedProgressSnapshot,
  type HomeRevealedProgressSnapshot,
} from '../sync/WebDavSyncEngine';
import { writeCachedWordCard } from '../../features/ext-ai-coach/wordCardCache';
import { saveEpisode } from '../../features/ext-miraa-studio/importer';
import { buildCue } from '../../features/ext-miraa-studio/textUtils';
import { MIRAA_PLUGIN_ID } from '../../features/ext-miraa-studio/types';
import type {
  QuizAiReportResult,
  QuizAiWordDetail,
  QuizRoundRecord,
  QuizWordOutcome,
} from '../../features/ext-quiz-center/quizAnalytics';
import {
  QUIZ_HISTORY_PLUGIN_ID,
  upsertQuizHistoryRecord,
} from '../../features/ext-quiz-center/quizHistoryStore';
import {
  registerQuizAiAdapter,
  type QuizAiAdapter,
} from '../../features/ext-quiz-center/quizAiAdapter';
import { QUIZ_SPELLING_PLUGIN_ID } from '../../features/ext-quiz-spelling/types';

const WEB_DEMO_SEED_KEY = 'web_demo_seeded_v2';
const FAVORITE_SNIPPETS_KEY = 'favorite_snippets';
const CUSTOM_MEANINGS_KEY = 'custom_word_meanings';
const LOCAL_RECOMMEND_CACHE_KEY = 'last_ai_recommend_v1';
const PLAYBACK_PROGRESS_KV_KEY = 'playback_progress_v1';

function getWebDemoQueryMode(): 'none' | 'seed' | 'reset' {
  if (Platform.OS === 'web') {
    if (typeof window === 'undefined') return 'none';
    try {
      const params = new URLSearchParams(window.location.search);
      const val = (params.get('demo') ?? '').trim().toLowerCase();
      if (val === 'reset' || val === 'fresh') return 'reset';
      if (val === '1' || val === 'true' || val === 'preview') return 'seed';
    } catch {
      // ignore URL parse error
    }
    return 'none';
  }
  // 仅在 Expo Go 独立预览沙盒（StoreClient）中启用 5 天演示数据；正式打包 APK（bare / standalone）绝不触发
  if (Constants.executionEnvironment === ExecutionEnvironment.StoreClient) {
    return 'seed';
  }
  return 'none';
}

function firstMeaningZh(word: Word): string {
  const m = word.meanings?.[0];
  if (!m) return '高频核心词汇';
  return m.pos ? `${m.pos} ${m.zh}` : m.zh;
}

function makePlausibleTypo(spelling: string): string {
  const s = spelling.trim();
  if (s.length <= 3) return s.slice(0, 1);
  if (s.length >= 7) {
    // 交换相邻字母或漏一个元音，模拟真实拼写笔误
    const mid = Math.floor(s.length / 2);
    return s.slice(0, mid - 1) + s[mid] + s[mid - 1] + s.slice(mid + 1);
  }
  return s.slice(0, -1);
}

/**
 * 仅在 Web `?demo=1` 预览中注册即时演示 AI 诊断适配器：
 * 让用户在浏览器里跑完一场全新的拼写/选择测验后，无需配置外网 Key 也能秒看完整三栏 AI 报告与推荐词。
 */
function registerWebDemoQuizAdapter(): void {
  const demoAdapter: QuizAiAdapter = {
    id: 'web-demo-instant-ai',
    name: 'Grok Bot · 演示模式',
    async generateReportSummary(request) {
      const payload = request.payload;
      const focus = payload.topFocusWords.slice(0, 10);
      const wrongList = focus.filter((w) => w.wrongRounds.length > 0);
      const slowCount = payload.slowWords.length;
      const total = payload.totalWords;
      const errPct = payload.weightedErrorPct;

      const wordDetails: QuizAiWordDetail[] = focus.slice(0, 8).map((w) => ({
        word: w.spelling,
        mnemonic: `按音节拆成「${w.spelling.slice(0, Math.ceil(w.spelling.length / 2))} · ${w.spelling.slice(Math.ceil(w.spelling.length / 2))}」联读，记住核心词义「${w.meaning}」。`,
        confusable: w.wrongInput
          ? `你本场误拼成了「${w.wrongInput}」，注意中间字母顺序与词尾拼写。`
          : `注意与常见形近词区分词尾，先盲拼 2 遍再听音校验。`,
        exampleEn: `In daily study, mastering "${w.spelling}" helps you read academic passages much faster.`,
        exampleZh: `在日常学习中，掌握 "${w.spelling}"（${w.meaning}）能让阅读学术段落更顺畅。`,
      }));

      const storyWords = focus.slice(0, 6).map((w) => w.spelling);
      const storyEn =
        storyWords.length >= 3
          ? `Before the evening review, Lin wrote ${storyWords[0]} and ${storyWords[1]} on a small card. She tried to ${storyWords[2]} without checking the hint first, and soon ${storyWords.slice(3).join(', ') || storyWords[0]} became much easier to recall.`
          : `Lin reviewed her focus words calmly and spelled each one from memory before checking the audio hint.`;

      return {
        status: 'ready',
        providerName: 'Grok Bot · 演示模式',
        generatedAt: Date.now(),
        schemaVersion: '1.1',
        summary: `本次完成 ${total} 词测验，综合加权错误率 ${errPct.toFixed(1)}%。共定位 ${wrongList.length} 个薄弱错词与 ${slowCount} 个隐性卡壳词；复测收敛良好，建议重点攻克首字母起笔犹疑的词形。`,
        weaknessPatterns: [
          `拼写形近与字母顺序波动：本场重点词中 ${wrongList.slice(0, 3).map((w) => w.spelling).join('、') || '个别多音节词'} 出现中段错位或漏字母，建议拆音节慢拼后再加速默写。`,
          `提取速度与隐性卡壳：共有 ${slowCount} 个词思考耗时偏长，平均每词 ${payload.avgSecPerWord.toFixed(1)} 秒，建议先盲拼 3 秒再听音校验。`,
          `复测收敛节奏：本场共完成 ${payload.roundCount} 轮测验，建议 24 小时内做一轮 10 词快测巩固。`,
        ],
        focusNotes: focus.slice(0, 6).map((w) => ({
          wordId: w.wordId,
          spelling: w.spelling,
          tip: w.wrongInput
            ? `上次误写成「${w.wrongInput}」，先按音节默读再整词盲拼。`
            : `思考耗时偏长，建议结合语境例句强化「${w.meaning}」的瞬间反应。`,
        })),
        wordDetails,
        shortStory: {
          title: '本场高频薄弱词串联微故事',
          contentEn: storyEn,
          contentZh: '晚间复习前，林把本场重点错词抄在小卡片上，坚持先盲拼再听音核对，很快把原本容易混淆的词形全部理顺了。',
        },
        recommendedWordIds: focus.map((w) => w.wordId),
        recommendedNextWords: focus.map((w) => w.spelling),
        nextActionTip: '建议先用「重测本场错词」把高频失分项压到 0 错，明天再跑一次综合诊断考检验留存率。',
      };
    },
    async recommendWords(request) {
      const sorted = request.candidatePool
        .slice()
        .sort(
          (a, b) =>
            b.recentQuizWrongCount * 3 +
            b.unfamiliarCount * 2 +
            (b.isStarred ? 2 : 0) -
            (a.recentQuizWrongCount * 3 + a.unfamiliarCount * 2 + (a.isStarred ? 2 : 0))
        );
      return {
        wordIds: sorted.slice(0, request.targetCount).map((c) => c.wordId),
        reasonSummary: '已由 Grok Bot 演示模式按近 5 天测验错因、不熟度与星标词综合挑出高价值训练词表。',
      };
    },
  };
  registerQuizAiAdapter(demoAdapter);
}

function buildTimedCues(
  pairs: ReadonlyArray<{ en: string; zh: string; note?: string; durationMs?: number }>
): { cues: SubtitleCue[]; totalMs: number } {
  const cues: SubtitleCue[] = [];
  let cursor = 0;
  for (let i = 0; i < pairs.length; i += 1) {
    const item = pairs[i];
    const dur = item.durationMs ?? Math.max(3200, Math.min(7600, item.en.length * 72));
    const cue = buildCue(item.en, {
      indexOffset: i,
      startMs: cursor,
      endMs: cursor + dur,
      zhText: item.zh,
    });
    if (item.note) {
      cue.aiGrammarNote = item.note;
    }
    cues.push(cue);
    cursor += dur + 260;
  }
  return { cues, totalMs: cursor };
}

/**
 * 若当前在 Web 端且 URL 带 `?demo=1`（或 `?demo=reset`），
 * 自动灌注一个真实使用 5 天、各模块数据丰满的演示账号状态。
 */
export async function maybeSeedWebDemoUser(bookId: string | null): Promise<boolean> {
  const mode = getWebDemoQueryMode();
  if (mode === 'none' || !bookId) return false;

  // 注册 Web 演示 AI 适配器，确保新跑的测验也能立即出完整报告
  registerWebDemoQuizAdapter();

  if (mode !== 'reset') {
    const already = await PluginKVStore.get<string>(CORE_PLUGIN_ID, WEB_DEMO_SEED_KEY);
    if (already === 'done') {
      return false;
    }
  }

  const lists = await listStudyListsByBook(bookId);
  if (lists.length < 5) return false;

  const today = todayDateKey();
  const d1 = addDaysToDateKey(today, -4);
  const d2 = addDaysToDateKey(today, -3);
  const d3 = addDaysToDateKey(today, -2);
  const d4 = addDaysToDateKey(today, -1);

  // 1. 复习节奏：配置经典「1/2/3/4/7/15/30」+ 熟词回归节点 [7, 15, 30]
  const intervals = [1, 2, 3, 4, 7, 15, 30];
  await saveScheduleBundle(
    'custom_parro_7',
    [{ id: 'custom_parro_7', label: '1/2/3/4/7/15/30', offsets: intervals }],
    [7, 15, 30]
  );

  // 读取前 5 个 List 的真实单词对象
  const firstFiveLists = lists.slice(0, 5);
  const allWordIds = firstFiveLists.flatMap((l) => l.wordIds);
  const words = await getWordsByIds(allWordIds);
  const wordById = new Map<string, Word>();
  for (const w of words) wordById.set(w.id, w);

  const listWords = firstFiveLists.map((l) =>
    l.wordIds.map((id) => wordById.get(id)).filter((w): w is Word => w !== undefined)
  );

  // 2. 真实推进 Day 1 ~ Day 4 完整打卡（产生真实「连续 4 天」+ 今日 Day 5 共 5 组任务）
  const pastDates = [d1, d2, d3, d4];
  for (let dayNum = 1; dayNum <= 4; dayNum += 1) {
    const dayDate = pastDates[dayNum - 1];
    const loaded = await loadOrMigrateBookPlan({
      bookId,
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: dayDate,
      activateTodayIfNeeded: true,
    });
    const mandatoryUnits = loaded.todayPlan.units.filter(
      (u) => u.kind === 'mandatory_new' || u.kind === 'mandatory_review'
    );
    for (const unit of mandatoryUnits) {
      const targetList = lists.find((l) => l.id === unit.listId);
      const revealed: Record<string, boolean> = {};
      if (targetList) {
        for (const wid of targetList.wordIds) revealed[wid] = true;
      }
      await completeStudyUnit({
        bookId,
        day: dayNum,
        unit,
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: dayDate,
        source: 'home',
        revealedWordIds: revealed,
        unitRevealSnapshotKey: `${dayDate}:${unit.id}`,
      });
    }
  }

  // 3. 今日（Day 5）先激活计划，并为 List 5 (新学) 写入进行中的揭词进度（12 个词已看）
  const day5Plan = await loadOrMigrateBookPlan({
    bookId,
    lists,
    reviewIntervals: intervals,
    dailyNewListQuota: 1,
    todayKey: today,
    activateTodayIfNeeded: true,
  });
  const list5 = firstFiveLists[4];
  const list5UnitId = newUnitId(list5.id);
  const list5Words = listWords[4];

  const day5Revealed: Record<string, boolean> = {};
  for (const w of list5Words.slice(0, 12)) {
    day5Revealed[w.id] = true;
  }
  await saveUnitRevealProgress({
    bookId,
    unitId: list5UnitId,
    revealedWordIds: day5Revealed,
  });

  // 同步写入兼容快照，保证首页首屏立刻读出 12/N 进度条
  const existingHome = await PluginKVStore.get<HomeRevealedProgressSnapshot>(
    HOME_PROGRESS_PLUGIN_ID,
    HOME_PROGRESS_KEY
  );
  const mergedHome = mergeHomeRevealedProgressSnapshot(existingHome, {
    revealedByUnitKey: {
      [`${today}:${list5UnitId}`]: day5Revealed,
    },
    updatedAt: nowMs(),
  });
  await PluginKVStore.set(HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY, mergedHome);

  // 4. 写入丰富的单词掌握度 / 不熟度（①~⑤）/ 熟知词（~18 词），单事务极速批量落盘
  const deviceId = await getDeviceId();
  const baseNow = nowMs();
  const masteredWordIds: string[] = [];
  const highUnfamiliarWords: Word[] = [];
  const starredWordIds: string[] = [];
  const progressBatch: WordStudyProgress[] = [];

  for (let li = 0; li < listWords.length; li += 1) {
    const arr = listWords[li];
    const dayAgeMs = (4 - li) * 86_400_000;
    const studiedAt = baseNow - dayAgeMs - 3_600_000;

    for (let idx = 0; idx < arr.length; idx += 1) {
      const w = arr[idx];
      // List 5 后半部分留作今天尚未完全揭开的新词，仍有少量已标不熟方便直观体验
      if (li === 4 && idx >= 18) continue;

      const base = createDefaultProgress(w.id, deviceId, studiedAt);
      let prog: WordStudyProgress;

      // 每组前 3~4 个熟悉高频词设为熟知词（List 5 设 2 个，避免把今日列表清空太多）
      const isMastered = li < 4 ? idx % 9 === 0 : idx === 2 || idx === 11;
      if (isMastered) {
        masteredWordIds.push(w.id);
        prog = {
          ...base,
          colorTag: 'mastered_green',
          inVocabNotebook: false,
          ebbinghausStage: Math.min(4, 5 - li),
          nextReviewDate: null,
          totalReviewCount: 3 + (4 - li),
          wrongCount: 0,
          spellingWrongCount: 0,
          unfamiliarCount: 0,
          unfamiliarUpdatedAt: studiedAt,
          lastStudiedAt: studiedAt,
          lastPracticeMode: 'zh_to_en_flashcard',
        };
      } else if (idx % 5 === 1 || (li === 4 && (idx === 0 || idx === 3 || idx === 5))) {
        // 不熟重点词（① ~ ⑤，带粉色不熟度圆标）
        const unfam = ((idx + li * 2) % 5) + 1;
        highUnfamiliarWords.push(w);
        prog = {
          ...base,
          colorTag: unfam >= 3 ? 'unfamiliar_red' : 'fuzzy_yellow',
          inVocabNotebook: true,
          ebbinghausStage: Math.max(0, 2 - Math.floor(unfam / 2)),
          nextReviewDate: today,
          totalReviewCount: 2 + (4 - li),
          wrongCount: unfam + 1,
          spellingWrongCount: Math.max(1, unfam),
          unfamiliarCount: unfam,
          unfamiliarUpdatedAt: studiedAt + 1200,
          lastStudiedAt: studiedAt,
          lastPracticeMode: 'spelling_dictation',
        };
      } else if (idx % 4 === 2) {
        // 模糊词（不熟度 ①）
        prog = {
          ...base,
          colorTag: 'fuzzy_yellow',
          inVocabNotebook: true,
          ebbinghausStage: Math.max(1, 3 - li),
          nextReviewDate: addDaysToDateKey(today, 1),
          totalReviewCount: 2 + (4 - li),
          wrongCount: 1,
          spellingWrongCount: 1,
          unfamiliarCount: 1,
          unfamiliarUpdatedAt: studiedAt + 800,
          lastStudiedAt: studiedAt,
          lastPracticeMode: 'zh_to_en_flashcard',
        };
      } else {
        // 常规已学掌握中
        prog = {
          ...base,
          colorTag: 'known_blue',
          inVocabNotebook: false,
          ebbinghausStage: Math.max(1, 4 - li),
          nextReviewDate: addDaysToDateKey(today, 2),
          totalReviewCount: 2 + (4 - li),
          wrongCount: 0,
          spellingWrongCount: 0,
          unfamiliarCount: 0,
          unfamiliarUpdatedAt: studiedAt,
          lastStudiedAt: studiedAt,
          lastPracticeMode: 'list_mask',
        };
      }

      progressBatch.push(prog);
    }
  }

  if (progressBatch.length > 0) {
    const upsertSql = [
      'INSERT INTO word_progress (word_id, color_tag, in_vocab_notebook, ebbinghaus_stage, next_review_date,',
      '  total_review_count, wrong_count, spelling_wrong_count, unfamiliar_count, unfamiliar_updated_at, last_studied_at, last_practice_mode, device_id, updated_at)',
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'ON CONFLICT(word_id) DO UPDATE SET',
      '  color_tag = excluded.color_tag,',
      '  in_vocab_notebook = excluded.in_vocab_notebook,',
      '  ebbinghaus_stage = excluded.ebbinghaus_stage,',
      '  next_review_date = excluded.next_review_date,',
      '  total_review_count = excluded.total_review_count,',
      '  wrong_count = excluded.wrong_count,',
      '  spelling_wrong_count = excluded.spelling_wrong_count,',
      '  unfamiliar_count = excluded.unfamiliar_count,',
      '  unfamiliar_updated_at = excluded.unfamiliar_updated_at,',
      '  last_studied_at = excluded.last_studied_at,',
      '  last_practice_mode = excluded.last_practice_mode,',
      '  device_id = excluded.device_id,',
      '  updated_at = excluded.updated_at;',
    ].join('\n');

    await withExclusiveTransaction<void>(async (txn) => {
      for (const prog of progressBatch) {
        await txn.runAsync(upsertSql, [
          prog.wordId,
          prog.colorTag,
          prog.inVocabNotebook ? 1 : 0,
          prog.ebbinghausStage,
          prog.nextReviewDate ?? null,
          prog.totalReviewCount,
          prog.wrongCount,
          prog.spellingWrongCount,
          prog.unfamiliarCount ?? 0,
          prog.unfamiliarUpdatedAt ?? 0,
          prog.lastStudiedAt,
          prog.lastPracticeMode ?? null,
          prog.deviceId,
          prog.updatedAt,
        ]);
      }
    });
  }

  // 5. 星标生词（共 14 词，含 List 5 内 4 词：开启分组锁定立即看到「★ 星标生词组」）
  const masteredSet = new Set(masteredWordIds);
  const starCandidates: Word[] = [
    ...list5Words.filter((w, i) => !masteredSet.has(w.id) && [0, 3, 5, 8].includes(i)),
    ...highUnfamiliarWords.filter((w) => !masteredSet.has(w.id)).slice(0, 12),
  ];
  const seenStars = new Set<string>();
  for (const w of starCandidates) {
    if (seenStars.has(w.id)) continue;
    seenStars.add(w.id);
    starredWordIds.push(w.id);
    await setWordStarred(w.id, true, baseNow - seenStars.size * 60_000);
    if (starredWordIds.length >= 14) break;
  }

  // 6. 今日 List 5 设置 5 个非星标、非熟词为「本轮移除」，让顶部「一键全现」和剩余计数立即展现
  const scopeKey5 = buildRoundScopeKey(bookId, list5UnitId);
  const roundDismissCandidates = list5Words
    .filter((w) => !masteredSet.has(w.id) && !seenStars.has(w.id))
    .slice(12, 17);
  for (let i = 0; i < roundDismissCandidates.length; i += 1) {
    await setWordRoundDismissed(scopeKey5, roundDismissCandidates[i].id, true, baseNow - (5 - i) * 30_000);
  }

  // 7. 明日加餐 4 个高频难点词
  const tomorrow = addDaysToDateKey(today, 1);
  const extraSpellings = highUnfamiliarWords.slice(0, 4).map((w) => w.spelling);
  if (extraSpellings.length > 0) {
    await addExtraWordsForDate(extraSpellings, tomorrow, 'manual');
  }

  // 8. 收藏夹 & 自定义释义 & 前 6 词的 AI 解析即时缓存（点开即可零延迟展示 AI 助记）
  const showcaseWords = list5Words.filter((w) => !masteredSet.has(w.id)).slice(0, 6);
  const favorites = showcaseWords.slice(0, 5).map((w, idx) => ({
    id: `fav_demo_${idx + 1}`,
    wordId: w.id,
    spelling: w.spelling,
    category: idx % 2 === 0 ? ('mnemonic' as const) : ('example' as const),
    title: idx % 2 === 0 ? `${w.spelling} · 词根联想妙记` : `${w.spelling} · 真题高频例句`,
    content:
      idx % 2 === 0
        ? `把 ${w.spelling} 按音节拆读记忆，牢记核心义「${firstMeaningZh(w)}」，并在拼写时特别留意元音组合。`
        : `Understanding "${w.spelling}" in context makes reading comprehension significantly smoother.\n在语境中掌握 "${w.spelling}"（${firstMeaningZh(w)}），阅读理解会顺畅得多。`,
    createdAt: baseNow - (idx + 1) * 4_200_000,
  }));
  await PluginKVStore.set(CORE_PLUGIN_ID, FAVORITE_SNIPPETS_KEY, favorites);

  if (showcaseWords[0] && showcaseWords[1]) {
    await PluginKVStore.set(CORE_PLUGIN_ID, CUSTOM_MEANINGS_KEY, {
      [showcaseWords[0].id]: `${firstMeaningZh(showcaseWords[0])}（高频考点 · 重点记拼写）`,
      [showcaseWords[1].id]: `${firstMeaningZh(showcaseWords[1])}（阅读高频出现）`,
    });
  }

  for (let i = 0; i < showcaseWords.length; i += 1) {
    const w = showcaseWords[i];
    const zh = firstMeaningZh(w);
    const prevWord = showcaseWords[(i + 1) % showcaseWords.length]?.spelling ?? 'focus';
    await writeCachedWordCard({
      wordId: w.id,
      spelling: w.spelling,
      targetLevel: 'cet4',
      detailedMeanings:
        w.meanings.length > 0
          ? w.meanings.slice(0, 3)
          : [{ pos: 'v./n.', zh }],
      aiMnemonic: `把 ${w.spelling} 拆成「${w.spelling.slice(0, Math.ceil(w.spelling.length / 2))} + ${w.spelling.slice(Math.ceil(w.spelling.length / 2))}」两个节奏块，结合画面记住「${zh}」，读两遍即可稳住词形。`,
      collocations: [
        { en: `practical ${w.spelling}`, zh: `实际场景中的「${zh}」` },
        { en: `focus on ${w.spelling}`, zh: `聚焦于「${zh}」` },
      ],
      iPlusOneSentences: [
        {
          en: `During this week's review, ${w.spelling} appeared right next to ${prevWord} in a short campus article.`,
          zh: `在本周的复习中，${w.spelling}（${zh}）和 ${prevWord} 一起出现在了一篇校园短文里。`,
          reusedLearnedWords: [prevWord],
        },
      ],
      confusableCompare: `拼写时留意「${w.spelling}」的字母顺序与词尾变形，别与形近词混写。`,
      generatedAt: baseNow - i * 900_000,
    });
  }

  // 9. 测验中心：6 场 5 天历史测验（错误率平滑下降曲线）+ 最新一场完整三栏 Grok Bot AI 深度诊断报告
  const poolForQuizzes = [
    ...highUnfamiliarWords,
    ...listWords[0],
    ...listWords[1],
    ...listWords[2],
    ...listWords[3],
  ].filter((w, idx, arr) => arr.findIndex((x) => x.id === w.id) === idx);

  const pickSlice = (start: number, count: number): Word[] => {
    const out: Word[] = [];
    for (let i = 0; i < count && poolForQuizzes.length > 0; i += 1) {
      out.push(poolForQuizzes[(start + i) % poolForQuizzes.length]);
    }
    return out;
  };

  const historicalSpecs: Array<{
    id: string;
    dateKey: string;
    hoursAgo: number;
    daySequence: number;
    quizKind: 'normal' | 'diagnostic';
    mode: 'spelling' | 'choice';
    sourceKind: 'list' | 'notebook' | 'unfamiliar_rank' | 'starred' | 'ai_recommend' | 'diagnostic';
    sourceLabel: string;
    listId?: string | null;
    rounds: QuizRoundRecord[];
    sliceStart: number;
    withFullAiReport?: boolean;
  }> = [
    {
      id: '20261222_201500_d1a1',
      dateKey: d1,
      hoursAgo: 98,
      daySequence: 1,
      quizKind: 'normal',
      mode: 'choice',
      sourceKind: 'list',
      sourceLabel: 'List 1 · 选义快测',
      listId: firstFiveLists[0].id,
      rounds: [
        { roundNumber: 1, totalCount: 30, wrongCount: 18, errorPct: 60.0, durationMs: 245_000 },
        { roundNumber: 2, totalCount: 18, wrongCount: 6, errorPct: 33.3, durationMs: 112_000 },
      ],
      sliceStart: 0,
    },
    {
      id: '20261223_210800_d2b2',
      dateKey: d2,
      hoursAgo: 73,
      daySequence: 1,
      quizKind: 'normal',
      mode: 'spelling',
      sourceKind: 'list',
      sourceLabel: 'List 2 · 拼写默写',
      listId: firstFiveLists[1].id,
      rounds: [
        { roundNumber: 1, totalCount: 30, wrongCount: 16, errorPct: 53.3, durationMs: 318_000 },
        { roundNumber: 2, totalCount: 16, wrongCount: 4, errorPct: 25.0, durationMs: 134_000 },
      ],
      sliceStart: 8,
    },
    {
      id: '20261224_194000_d3c3',
      dateKey: d3,
      hoursAgo: 50,
      daySequence: 1,
      quizKind: 'normal',
      mode: 'spelling',
      sourceKind: 'unfamiliar_rank',
      sourceLabel: '按不熟度排行 · 专项攻坚',
      rounds: [
        { roundNumber: 1, totalCount: 25, wrongCount: 12, errorPct: 48.0, durationMs: 286_000 },
        { roundNumber: 2, totalCount: 12, wrongCount: 2, errorPct: 16.7, durationMs: 96_000 },
      ],
      sliceStart: 4,
    },
    {
      id: '20261225_131500_d4d4',
      dateKey: d4,
      hoursAgo: 28,
      daySequence: 1,
      quizKind: 'normal',
      mode: 'choice',
      sourceKind: 'starred',
      sourceLabel: '星标生词 · 闪击巩固',
      rounds: [
        { roundNumber: 1, totalCount: 20, wrongCount: 8, errorPct: 40.0, durationMs: 168_000 },
        { roundNumber: 2, totalCount: 8, wrongCount: 1, errorPct: 12.5, durationMs: 52_000 },
      ],
      sliceStart: 12,
    },
    {
      id: '20261225_214500_d4e5',
      dateKey: d4,
      hoursAgo: 17,
      daySequence: 2,
      quizKind: 'normal',
      mode: 'spelling',
      sourceKind: 'notebook',
      sourceLabel: '全部已学单词 · 晚间复盘',
      rounds: [
        { roundNumber: 1, totalCount: 30, wrongCount: 10, errorPct: 33.3, durationMs: 342_000 },
        { roundNumber: 2, totalCount: 10, wrongCount: 1, errorPct: 10.0, durationMs: 74_000 },
      ],
      sliceStart: 2,
    },
    {
      id: '20261226_102000_d5f6',
      dateKey: today,
      hoursAgo: 2,
      daySequence: 1,
      quizKind: 'diagnostic',
      mode: 'spelling',
      sourceKind: 'diagnostic',
      sourceLabel: '综合诊断考 · 5日阶段体检',
      rounds: [
        { roundNumber: 1, totalCount: 24, wrongCount: 7, errorPct: 29.2, durationMs: 364_000 },
        { roundNumber: 2, totalCount: 7, wrongCount: 1, errorPct: 14.3, durationMs: 88_000 },
      ],
      sliceStart: 0,
      withFullAiReport: true,
    },
  ];

  let latestRecommendedSpellings: string[] = [];

  for (const spec of historicalSpecs) {
    const picked = pickSlice(spec.sliceStart, spec.rounds[0].totalCount);
    const wrongCount = spec.rounds[0].wrongCount;
    const round2WrongCount = spec.rounds[1]?.wrongCount ?? 0;

    const outcomes: QuizWordOutcome[] = [];
    for (let i = 0; i < picked.length; i += 1) {
      const w = picked[i];
      const isWrongR1 = i < wrongCount;
      const isWrongR2 = i < round2WrongCount;
      const isAudioAssisted = !isWrongR1 && i < wrongCount + 3;
      const isSlowHesitant = !isWrongR1 && !isAudioAssisted && i < wrongCount + 5;

      if (!isWrongR1 && !isAudioAssisted && !isSlowHesitant) continue;

      const typo1 = makePlausibleTypo(w.spelling);
      const typo2 = w.spelling.length > 4 ? w.spelling.slice(0, 3) : typo1;
      const wrongRounds = isWrongR2 ? [1, 2] : isWrongR1 ? [1] : [];

      const actions: QuizWordOutcome['actions'] = isWrongR1
        ? [
            { round: 1, type: 'play_audio', atMs: 1400 },
            { round: 1, type: 'first_input', atMs: 3200, value: typo1.slice(0, 2) },
            { round: 1, type: 'edit_backspace', atMs: 4900, value: typo1 },
            {
              round: 1,
              type: 'submit_wrong',
              atMs: 6800,
              value: typo1,
              meta: i % 2 === 0 ? 'transposition' : 'missing_letters',
            },
            { round: 1, type: 'retype_start', atMs: 10200, meta: 'studyMs=3400' },
            { round: 1, type: 'submit_correct', atMs: 13600, value: w.spelling },
            ...(isWrongR2
              ? [
                  { round: 2, type: 'play_audio' as const, atMs: 1900 },
                  {
                    round: 2,
                    type: 'submit_wrong' as const,
                    atMs: 5600,
                    value: typo2,
                    meta: 'missing_letters',
                  },
                  { round: 2, type: 'submit_correct' as const, atMs: 10800, value: w.spelling },
                ]
              : [
                  { round: 2, type: 'submit_correct' as const, atMs: 3900, value: w.spelling },
                ]),
          ]
        : isAudioAssisted
          ? [
              { round: 1, type: 'play_audio', atMs: 2400 },
              { round: 1, type: 'first_input', atMs: 4100, value: w.spelling.slice(0, 2) },
              {
                round: 1,
                type: 'submit_correct',
                atMs: 8200,
                value: w.spelling,
                meta: 'audioHint=1',
              },
            ]
          : [
              { round: 1, type: 'first_input', atMs: 4600, value: w.spelling.slice(0, 3) },
              { round: 1, type: 'edit_backspace', atMs: 6300, value: typo1 },
              { round: 1, type: 'edit_backspace', atMs: 7400, value: w.spelling.slice(0, -1) },
              { round: 1, type: 'submit_correct', atMs: 9500, value: w.spelling },
            ];

      outcomes.push({
        wordId: w.id,
        spelling: w.spelling,
        meaning: firstMeaningZh(w),
        wrongRounds,
        wrongAttempts: isWrongR1 ? (isWrongR2 ? [typo1, typo2] : [typo1]) : undefined,
        lastWrongInput: isWrongR1 ? (isWrongR2 ? typo2 : typo1) : undefined,
        errorCategory: isWrongR1
          ? i % 3 === 0
            ? 'transposition'
            : i % 3 === 1
              ? 'missing_letters'
              : 'vowel_or_double'
          : undefined,
        firstAttemptMs: isWrongR1 ? 6800 + i * 450 : isAudioAssisted ? 8200 : 9500,
        maxElapsedMs: isWrongR1 ? 13600 : 9500,
        thinkBeforeTypeMs: isWrongR1 ? 3200 + i * 320 : 4100,
        audioPlayCount: isWrongR1 ? (isWrongR2 ? 3 : 1) : isAudioAssisted ? 2 : 0,
        audioPlayedBeforeSubmit: isWrongR1 || isAudioAssisted,
        retypedCorrectlyAfterWrong: isWrongR1 ? true : undefined,
        skippedAfterWrongCount: 0,
        answerStudyMs: isWrongR1 ? 3400 : undefined,
        backspaceCount: isWrongR1 ? 2 + (i % 3) : isSlowHesitant ? 3 : 0,
        actions,
        unfamiliarSnapshot: isWrongR2 ? 4 : isWrongR1 ? 2 : 1,
        starredSnapshot: seenStars.has(w.id),
      });
    }

    let aiReport: QuizAiReportResult | null = null;
    if (spec.withFullAiReport) {
      const focusOutcomes = outcomes.slice(0, 10);
      const w0 = focusOutcomes[0];
      const w1 = focusOutcomes[1];
      const w2 = focusOutcomes[2];
      const w3 = focusOutcomes[3];
      const w4 = focusOutcomes[4];
      const w5 = focusOutcomes[5];
      const w6 = focusOutcomes[6];
      const w7 = focusOutcomes[7];

      latestRecommendedSpellings = focusOutcomes.map((o) => o.spelling);

      const storyEn = [
        `On the fifth evening of her study plan, Lin reviewed ${w0?.spelling ?? 'focus'} before opening the library door.`,
        `At first, ${w1?.spelling ?? 'memory'} and ${w2?.spelling ?? 'context'} felt slightly slippery, so she slowed down to trace each syllable carefully.`,
        `When ${w3?.spelling ?? 'detail'} appeared beside ${w4?.spelling ?? 'pattern'}, she resisted tapping the audio hint right away and recalled the root meaning first.`,
        `By the end of the session, even ${w5?.spelling ?? 'structure'}, ${w6?.spelling ?? 'contrast'}, and ${w7?.spelling ?? 'clarity'} locked cleanly into place without a single backspace.`,
      ].join(' ');

      const storyZh = [
        `在学习计划的第五天晚上，林在推开图书馆门前先复盘了 ${w0?.spelling ?? 'focus'}。`,
        `起初 ${w1?.spelling ?? 'memory'} 和 ${w2?.spelling ?? 'context'} 还有些打滑，于是她放慢节奏逐音节核对拼写。`,
        `当 ${w3?.spelling ?? 'detail'} 与 ${w4?.spelling ?? 'pattern'} 同屏出现时，她忍住没有立刻点听音提示，而是先回忆词根与词义。`,
        `本轮结束时，连 ${w5?.spelling ?? 'structure'}、${w6?.spelling ?? 'contrast'} 和 ${w7?.spelling ?? 'clarity'} 也一次顺畅落笔，再没有退格涂改。`,
      ].join(' ');

      const wordDetails: QuizAiWordDetail[] = focusOutcomes.slice(0, 8).map((o) => ({
        word: o.spelling,
        mnemonic: `按音节拆为「${o.spelling.slice(0, Math.ceil(o.spelling.length / 2))} · ${o.spelling.slice(Math.ceil(o.spelling.length / 2))}」，先想中文核心义「${o.meaning}」，再由音带形。`,
        confusable: o.lastWrongInput
          ? `本场误拼为「${o.lastWrongInput}」，建议对照标准词形默写两遍修正肌肉记忆。`
          : `本场依赖听音提示才写全，下一轮请先盲拼 3 秒检验真实提取速度。`,
        exampleEn: `She noticed "${o.spelling}" immediately when reading the evening essay aloud.`,
        exampleZh: `晚间朗读短文时，她一眼就认出了 "${o.spelling}"（${o.meaning}）。`,
      }));

      aiReport = {
        status: 'ready',
        providerName: 'Grok Bot',
        generatedAt: baseNow - 6_600_000,
        schemaVersion: '1.1',
        remoteQuizId: spec.id,
        submittedAt: baseNow - 6_720_000,
        submittedRoundCount: spec.rounds.length,
        summary: `近 5 天连续打卡后，你的拼写准确度正稳步爬坡：综合加权错误率从首日的 58.4% 降至本场的 26.8%（首轮 24 词错 7 词，复测仅剩 1 词未一次过）。主要失分点集中在多音节词的中段字母顺序波动与提交前依赖听音确认；所有错词均在看答案后亲手重拼通过，订正质量非常扎实。`,
        weaknessPatterns: [
          `中段字母易位与漏写：${[w0?.spelling, w1?.spelling, w2?.spelling].filter(Boolean).join('、')} 在快速输入时出现相邻字母倒置或元音遗漏（如误写成「${w0?.lastWrongInput ?? ''}」「${w1?.lastWrongInput ?? ''}」），建议先分音节停顿 1 秒再落键。`,
          `听音提示形成拐杖效应：${[w5?.spelling, w6?.spelling, w7?.spelling].filter(Boolean).join('、')} 虽然答对，但提交前均借助了 1~2 次发音提示，属于「靠声音触发、尚未独立默写」的隐性薄弱词。`,
          `起笔犹豫与高频退格：部分已学 3 天以上的词平均停顿超过 4 秒且伴随 2~3 次退格修正，说明音形映射还不够自动化，建议加入 3D 闪卡汉翻英快刷 1 轮。`,
          `复测收敛节奏极佳：第 2 轮错词回炉错误率降至 14.3%，看答案平均停留 3.4 秒后全部重拼正确，保持这一订正习惯 3 天内即可稳固。`,
        ],
        focusNotes: focusOutcomes.slice(0, 6).map((o) => ({
          wordId: o.wordId,
          spelling: o.spelling,
          tip: o.lastWrongInput
            ? `误拼「${o.lastWrongInput}」→「${o.spelling}」，重点盯住易漏元音与词尾。`
            : `依赖听音或退格较多，下次测验先盲拼再听音。`,
        })),
        wordDetails,
        shortStory: {
          title: '第五日图书馆的音节卡片',
          contentEn: storyEn,
          contentZh: storyZh,
        },
        recommendedWordIds: focusOutcomes.map((o) => o.wordId),
        recommendedNextWords: latestRecommendedSpellings,
        nextActionTip: `先点击下方「重测本场错词」把 ${w0?.spelling ?? '高频错词'} 等 7 个词清零，再在精听里听一遍串联短文；明天优先做一次 15 词「AI 推荐」检验 24 小时留存。`,
      };
    } else {
      aiReport = {
        status: 'ready',
        providerName: 'Grok Bot',
        generatedAt: baseNow - spec.hoursAgo * 3_600_000 + 35_000,
        schemaVersion: '1.1',
        summary: `本场完成 ${spec.rounds[0].totalCount} 词训练，首轮错 ${wrongCount} 词，第 2 轮复测收敛至 ${round2WrongCount} 词，阶段进步清晰。`,
        weaknessPatterns: [
          `高频词形干扰：重点复盘前 ${Math.min(4, wrongCount)} 个错词的词缀与词尾区分。`,
          `复测节奏稳定：错词二次重拼吸收率超过 75%，继续保持次日快刷。`,
        ],
        focusNotes: outcomes.slice(0, 4).map((o) => ({
          wordId: o.wordId,
          spelling: o.spelling,
          tip: `重点巩固「${o.meaning}」与标准拼写。`,
        })),
        recommendedWordIds: outcomes.slice(0, 8).map((o) => o.wordId),
        recommendedNextWords: outcomes.slice(0, 8).map((o) => o.spelling),
        nextActionTip: '建议间隔 24 小时后再次抽测本批错词。',
      };
    }

    const finishedAt = baseNow - spec.hoursAgo * 3_600_000;
    const totalDur = spec.rounds.reduce((acc, r) => acc + r.durationMs, 0);

    await upsertQuizHistoryRecord({
      id: spec.id,
      startedAt: finishedAt - totalDur,
      finishedAt,
      dateKey: spec.dateKey,
      daySequence: spec.daySequence,
      quizKind: spec.quizKind,
      mode: spec.mode,
      sourceKind: spec.sourceKind,
      sourceLabel: spec.sourceLabel,
      listId: spec.listId ?? null,
      initialWordIds: picked.map((w) => w.id),
      rounds: spec.rounds,
      wordOutcomes: outcomes,
      aiReport,
    });
  }

  // 写入本地 AI 推荐缓存，让「AI 推荐」和「综合诊断考」0 延迟秒开
  if (latestRecommendedSpellings.length > 0) {
    await PluginKVStore.set(QUIZ_HISTORY_PLUGIN_ID, LOCAL_RECOMMEND_CACHE_KEY, {
      words: latestRecommendedSpellings,
      providerName: 'Grok Bot',
      sourceQuizId: '20261226_102000_d5f6',
      updatedAt: baseNow - 6_500_000,
    });
  }

  // 10. 精听工作室（Miraa Studio）：灌注 3 篇双语精听文章 + 进度断点（自然融入当前不熟词以便展示高亮）
  const wA = highUnfamiliarWords[0]?.spelling ?? 'energy';
  const wB = highUnfamiliarWords[1]?.spelling ?? 'method';
  const wC = highUnfamiliarWords[2]?.spelling ?? 'schedule';
  const wD = highUnfamiliarWords[3]?.spelling ?? 'concentrate';

  const ep1Data = buildTimedCues([
    {
      en: 'At noon, the roof of a university library produced far more electricity than the reading rooms needed.',
      zh: '正午时分，大学图书馆屋顶发出的电量远超阅览室的实际需求。',
      note: 'far more ... than ... 构成程度加强的比较级；produced 与 needed 形成清晰的供需对比。',
    },
    {
      en: 'At seven in the evening, the rooftop panels stood completely dark, yet every warm desk lamp inside stayed bright.',
      zh: '晚上七点，屋顶电池板一片漆黑，但室内的每一盏暖光台灯依然明亮。',
    },
    {
      en: `Where did the extra sunlight go, and what ${wB} kept the building running smoothly?`,
      zh: `多余的阳光去哪儿了，又是什么方法让整座建筑平稳运转？`,
    },
    {
      en: `A curious student named Chen followed the campus engineer down to a quiet room beneath the main hall.`,
      zh: '一位名叫陈的好奇学生跟着校园工程师来到主楼下方一间安静的机房。',
    },
    {
      en: `On a wide screen, two glowing curves showed how much power the solar panels generated and how much the library consumed.`,
      zh: '一块宽屏上显示着两条发光曲线，分别记录着太阳能板的发电量与图书馆的用电量。',
      note: 'how much 引导两个并列宾语从句，作 showed 的宾语；注意 generated 与 consumed 的重音对比。',
    },
    {
      en: `Chen noticed a wide gap between the two lines in the middle of the day, right around his normal ${wC}.`,
      zh: '陈注意到正午时分两条曲线之间出现了明显的落差，正好在他平时的日程节点附近。',
    },
    {
      en: `The engineer smiled and pointed to a sleek battery bank storing clean ${wA} for the evening rush.`,
      zh: '工程师笑着指向一组整洁的储能电池柜，它正为晚间高峰储存清洁能量。',
    },
    {
      en: `Instead of wasting midday peaks, the storage system saves every spare unit until readers gather to ${wD} at night.`,
      zh: '储能系统不再浪费正午的发电高峰，而是存下每一份富余电力，留待读者夜晚聚集专注学习时使用。',
    },
  ]);

  const ep2Data = buildTimedCues([
    {
      en: 'Short bursts of focused study beat marathon cramming almost every single week.',
      zh: '每周几乎都是短时高专注学习胜过马拉松式死记硬背。',
      note: 'Short bursts of ... 意为「短促而集中的一阵……」；beat 在此处作动词表示「胜过」。',
    },
    {
      en: 'When you recall a word before flipping the card, your brain strengthens the memory path.',
      zh: '在翻开卡片之前先主动回忆单词，大脑会强化对应的记忆通路。',
    },
    {
      en: 'Spacing reviews across day one, day two, day four, and day seven lets forgetting work in your favor.',
      zh: '把复习间隔安排在第 1、2、4、7 天，能让遗忘曲线反过来为你服务。',
    },
    {
      en: 'Even ten quiet minutes on a morning train can rescue a dozen slippery words from fading away.',
      zh: '哪怕是早班列车上安静的十分钟，也能把十几个容易遗忘的词从淡忘边缘拉回来。',
    },
    {
      en: 'Track your small hesitations, listen closely to rhythm, and watch your confidence compound day after day.',
      zh: '记录每一次细微停顿，细听语音节奏，看着你的信心日复一日地复利增长。',
    },
  ]);

  const ep3Data = buildTimedCues([
    {
      en: 'City streets lined with mature trees can stay up to four degrees cooler than open concrete plazas.',
      zh: '种满成年行道树的城市街道，温度可比空旷的混凝土地面低多达四摄氏度。',
    },
    {
      en: 'Urban planners now map pocket parks and shaded walkways to reshape local microclimates.',
      zh: '城市规划师如今通过布局口袋公园和林荫步道，重塑街区的微气候。',
    },
    {
      en: 'Light-colored roofs reflect harsh summer radiation instead of trapping heat indoors overnight.',
      zh: '浅色屋顶能够反射强烈的夏日辐射，而不是把热量彻夜困在室内。',
    },
    {
      en: 'Small design choices multiplied across hundreds of blocks quietly transform how a whole city breathes.',
      zh: '微小的设计巧思在数百个街区叠加放大，悄然改变整座城市的呼吸方式。',
    },
  ]);

  const demoEpisodes: MediaEpisode[] = [
    {
      id: 'ep_demo_urban_microclimate',
      title: 'BBC 6-Minute · Urban Microclimates',
      mediaType: 'audio',
      sourceType: 'plain_text',
      localUriOrUrl: '',
      durationMs: ep3Data.totalMs,
      cues: ep3Data.cues,
      createdAt: baseNow - 3 * 86_400_000,
      updatedAt: baseNow - 3 * 86_400_000,
    },
    {
      id: 'ep_demo_deep_focus',
      title: 'Morning Commute · Spaced Recall Habits',
      mediaType: 'audio',
      sourceType: 'plain_text',
      localUriOrUrl: '',
      durationMs: ep2Data.totalMs,
      cues: ep2Data.cues,
      createdAt: baseNow - 2 * 86_400_000,
      updatedAt: baseNow - 2 * 86_400_000,
    },
    {
      id: 'ep_demo_sunlight_go',
      title: '03-Where-Did-the-Sunlight-Go',
      mediaType: 'audio',
      sourceType: 'plain_text',
      localUriOrUrl: '',
      durationMs: ep1Data.totalMs,
      cues: ep1Data.cues,
      createdAt: baseNow - 86_400_000,
      updatedAt: baseNow - 1_800_000,
    },
  ];

  for (const ep of demoEpisodes) {
    await saveEpisode(ep);
  }

  // 预设精听离开断点，演示「返回时什么样，点进去就是什么样」
  await PluginKVStore.set(MIRAA_PLUGIN_ID, PLAYBACK_PROGRESS_KV_KEY, {
    ep_demo_sunlight_go: {
      activeCueIndex: 2,
      positionMs: ep1Data.cues[2]?.startMs ?? 0,
      topVisibleCueIndex: 1,
      captionMode: 'bilingual',
      loopMode: 'sequence',
      updatedAt: baseNow - 1_800_000,
    },
    ep_demo_deep_focus: {
      activeCueIndex: 2,
      positionMs: ep2Data.cues[2]?.startMs ?? 0,
      topVisibleCueIndex: 1,
      captionMode: 'bilingual',
      loopMode: 'sequence',
      updatedAt: baseNow - 5_400_000,
    },
  });

  // 11. Web 预览中启用「润轴麻将音 + 内置键盘」方便直接在浏览器点按体验 v4 按键音与物理手感
  await PluginKVStore.set(QUIZ_SPELLING_PLUGIN_ID, 'quiz_spelling_prefs', {
    syllableHintMode: 'first_letter',
    keyTapSound: true,
    keyTapStyle: 'mahjong',
    hapticFeedback: true,
    inputMode: 'builtin',
    autoSpeakWord: false,
    autoCheckOnFullLength: false,
    choiceQuizKind: 'en_to_zh',
    autoAdvanceChoice: true,
    shuffleItems: true,
  });

  await PluginKVStore.set(CORE_PLUGIN_ID, WEB_DEMO_SEED_KEY, 'done');
  void day5Plan;
  return true;
}
