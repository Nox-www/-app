const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, mockRequire) {
  const fullPath = path.join(ROOT, relPath);
  const src = readFileSync(fullPath, 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const exportsObj = {};
  const moduleObj = { exports: exportsObj };
  const fn = new Function('exports', 'require', 'module', outputText);
  fn(exportsObj, mockRequire, moduleObj);
  return moduleObj.exports;
}

// ==========================================================
// 1. 方案 A 多轮综合加权错误率数学与边界验证
// ==========================================================

test('computeWeightedErrorRate (Scheme A, r=0.4) matches exact multi-round expectations and avoids base-rate distortion', () => {
  const analytics = loadTsModule('src/features/ext-quiz-center/quizAnalytics.ts', () => ({}));

  // Single round: 50/100 -> 50.0%
  const single = analytics.computeWeightedErrorRate([{ totalCount: 100, wrongCount: 50, durationMs: 60000 }]);
  assert.equal(single.weightedErrorPct, 50.0);
  assert.equal(single.firstRoundErrorPct, 50.0);

  // User's multi-round scenario: R1 50/100 -> R2 25/50 -> R3 5/25 -> R4 0/5 => 48.9%
  const multi = analytics.computeWeightedErrorRate([
    { totalCount: 100, wrongCount: 50, durationMs: 120000 },
    { totalCount: 50, wrongCount: 25, durationMs: 60000 },
    { totalCount: 25, wrongCount: 5, durationMs: 30000 },
    { totalCount: 5, wrongCount: 0, durationMs: 8000 },
  ]);
  assert.equal(multi.weightedErrorPct, 48.9);
  assert.equal(multi.firstRoundErrorPct, 50.0);
  assert.equal(multi.roundCount, 4);
  // First round dominates (~80.4%), R2 secondary (~16.1%), R3 (~3.2%), R4 (~0.3%)
  assert.ok(multi.effectiveRoundWeights[0] > 0.78);
  assert.ok(multi.effectiveRoundWeights[1] > 0.14 && multi.effectiveRoundWeights[1] < 0.18);
  assert.ok(multi.effectiveRoundWeights[2] < 0.04);
  assert.ok(multi.effectiveRoundWeights[3] < 0.01);

  // Fast remediation: R1 50/100 -> R2 0/50 => 41.7% (drops below 50%)
  const remediated = analytics.computeWeightedErrorRate([
    { totalCount: 100, wrongCount: 50, durationMs: 90000 },
    { totalCount: 50, wrongCount: 0, durationMs: 40000 },
  ]);
  assert.equal(remediated.weightedErrorPct, 41.7);

  // Stubborn relapse: R1 50/100 -> R2 45/50 => 56.7% (rises above 50%)
  const stubborn = analytics.computeWeightedErrorRate([
    { totalCount: 100, wrongCount: 50, durationMs: 90000 },
    { totalCount: 50, wrongCount: 45, durationMs: 60000 },
  ]);
  assert.equal(stubborn.weightedErrorPct, 56.7);

  // Anti-base-rate trap: R1 1/100 -> R2 1/1 -> R3 0/1 => 1.4% (NOT 25%+)
  const singleStubborn = analytics.computeWeightedErrorRate([
    { totalCount: 100, wrongCount: 1, durationMs: 90000 },
    { totalCount: 1, wrongCount: 1, durationMs: 5000 },
    { totalCount: 1, wrongCount: 0, durationMs: 3000 },
  ]);
  assert.equal(singleStubborn.weightedErrorPct, 1.4);

  // Error classifier & focus ranking
  assert.equal(analytics.classifySpellingError('accommodate', 'acomodate'), 'vowel_or_double');
  assert.equal(analytics.classifySpellingError('receive', 'recieve'), 'transposition');
  assert.equal(analytics.classifySpellingError('delicate', 'delcat'), 'missing_letters');
  assert.equal(analytics.classifySpellingError('delicate', ''), 'blank');
});

// ==========================================================
// 2. 测验历史存储、当日序号递增、正倒序排序与 WebDAV 双端合并
// ==========================================================

test('quizHistoryStore persists sessions, numbers daily sequences, sorts asc/desc, and merges commutatively across devices', async () => {
  const analytics = loadTsModule('src/features/ext-quiz-center/quizAnalytics.ts', () => ({}));
  let stored = null;
  const store = loadTsModule('src/features/ext-quiz-center/quizHistoryStore.ts', (spec) => {
    if (spec === '@core/database/PluginKVStore') {
      return {
        PluginKVStore: {
          get: async () => stored,
          set: async (_p, _k, val) => {
            stored = JSON.parse(JSON.stringify(val));
          },
        },
      };
    }
    if (spec === './quizAnalytics') return analytics;
    return {};
  });

  const rec1 = await store.upsertQuizHistoryRecord({
    id: 'q_1',
    startedAt: 1000,
    finishedAt: 2000,
    dateKey: '2026-12-25',
    quizKind: 'normal',
    mode: 'spelling',
    sourceKind: 'notebook',
    sourceLabel: '全部已学单词',
    initialWordIds: ['w1', 'w2'],
    rounds: [{ roundNumber: 1, totalCount: 100, wrongCount: 50, errorPct: 50, durationMs: 50000 }],
    wordOutcomes: [],
  });
  assert.equal(rec1.daySequence, 1);
  assert.equal(rec1.metrics.weightedErrorPct, 50);

  // Updating same session with Round 2 keeps daySequence = 1 and recalculates Scheme A weighted error
  const rec1Updated = await store.upsertQuizHistoryRecord({
    ...rec1,
    finishedAt: 3000,
    rounds: [
      { roundNumber: 1, totalCount: 100, wrongCount: 50, errorPct: 50, durationMs: 50000 },
      { roundNumber: 2, totalCount: 50, wrongCount: 0, errorPct: 0, durationMs: 25000 },
    ],
  });
  assert.equal(rec1Updated.daySequence, 1);
  assert.equal(rec1Updated.metrics.weightedErrorPct, 41.7);

  // Second quiz on same date gets daySequence = 2
  const rec2 = await store.upsertQuizHistoryRecord({
    id: 'q_2',
    startedAt: 4000,
    finishedAt: 5000,
    dateKey: '2026-12-25',
    quizKind: 'diagnostic',
    mode: 'spelling',
    sourceKind: 'diagnostic',
    sourceLabel: '综合诊断考',
    initialWordIds: ['w1'],
    rounds: [{ roundNumber: 1, totalCount: 40, wrongCount: 8, errorPct: 20, durationMs: 30000 }],
    wordOutcomes: [],
  });
  assert.equal(rec2.daySequence, 2);

  const desc = await store.listQuizHistoryRecords('desc', true);
  const asc = await store.listQuizHistoryRecords('asc', true);
  assert.deepEqual(desc.map((r) => r.id), ['q_2', 'q_1']);
  assert.deepEqual(asc.map((r) => r.id), ['q_1', 'q_2']);

  // Commutative merge across two devices + tombstone delete
  const phoneSnap = { records: [rec1Updated], deletedIds: {}, updatedAt: 3000 };
  const padSnap = { records: [rec2], deletedIds: {}, updatedAt: 5000 };
  const mergedAB = store.mergeQuizHistorySnapshot(phoneSnap, padSnap);
  const mergedBA = store.mergeQuizHistorySnapshot(padSnap, phoneSnap);
  assert.deepEqual(mergedAB.records.map((r) => r.id), ['q_2', 'q_1']);
  assert.deepEqual(mergedBA.records.map((r) => r.id), ['q_2', 'q_1']);

  await store.deleteQuizHistoryRecord('q_1');
  const afterDel = await store.listQuizHistoryRecords('desc', true);
  assert.deepEqual(afterDel.map((r) => r.id), ['q_2']);
});

// ==========================================================
// 3. 可插拔外部 AI 适配器框架（默认空槽位占位 + 注册后无缝接管）
// ==========================================================

test('quizAiAdapter runs cleanly as a placeholder when disconnected and delegates seamlessly once an external adapter is registered', async () => {
  const analytics = loadTsModule('src/features/ext-quiz-center/quizAnalytics.ts', () => ({}));
  let stored = null;
  const historyStore = loadTsModule('src/features/ext-quiz-center/quizHistoryStore.ts', (spec) => {
    if (spec === '@core/database/PluginKVStore') {
      return {
        PluginKVStore: {
          get: async () => stored,
          set: async (_p, _k, val) => {
            stored = JSON.parse(JSON.stringify(val));
          },
        },
      };
    }
    if (spec === './quizAnalytics') return analytics;
    return {};
  });

  const aiMod = loadTsModule('src/features/ext-quiz-center/quizAiAdapter.ts', (spec) => {
    if (spec === './quizAnalytics') return analytics;
    if (spec === './quizHistoryStore') return historyStore;
    if (spec === '@core/database/repositories') {
      return {
        listAllWordProgress: async () => [
          { wordId: 'w1', colorTag: 'unfamiliar_red', totalReviewCount: 3, wrongCount: 5, spellingWrongCount: 4, unfamiliarCount: 6, updatedAt: 1000 },
          { wordId: 'w2', colorTag: 'known_blue', totalReviewCount: 2, wrongCount: 1, spellingWrongCount: 1, unfamiliarCount: 2, updatedAt: 1000 },
          { wordId: 'w3', colorTag: 'mastered_green', totalReviewCount: 5, wrongCount: 0, spellingWrongCount: 0, unfamiliarCount: 0, updatedAt: 1000 },
        ],
        listStudyListsByBook: async () => [],
        listWordBooks: async () => [],
        listWords: async () => [],
      };
    }
    if (spec === '@core/database/starredWords') {
      return { loadStarredWordMap: async () => ({ w2: true }) };
    }
    return {};
  });

  const sampleRecord = await historyStore.upsertQuizHistoryRecord({
    id: 'q_ai_1',
    startedAt: 1000,
    finishedAt: 2000,
    dateKey: '2026-12-25',
    quizKind: 'diagnostic',
    mode: 'spelling',
    sourceKind: 'diagnostic',
    sourceLabel: '综合诊断考',
    initialWordIds: ['w1', 'w2', 'w3'],
    rounds: [{ roundNumber: 1, totalCount: 3, wrongCount: 1, errorPct: 33.3, durationMs: 12000 }],
    wordOutcomes: [
      { wordId: 'w1', spelling: 'accommodate', meaning: 'v. 容纳', wrongRounds: [1], lastWrongInput: 'acomodate', errorCategory: 'vowel_or_double', firstAttemptMs: 5000, maxElapsedMs: 5000 },
    ],
  });

  // 3a. Disconnected -> placeholder slot + local smart deck fallback
  aiMod.registerQuizAiAdapter(null);
  assert.equal(aiMod.isQuizAiAdapterConnected(), false);
  const placeholderRes = await aiMod.runQuizReportAiAnalysis(sampleRecord);
  assert.equal(placeholderRes.result.status, 'awaiting_adapter');
  assert.equal(placeholderRes.payload.topFocusWords.length, 1);

  const localDeck = await aiMod.buildRecommendedQuizDeck({
    purpose: 'diagnostic',
    bookId: null,
    targetCount: 3,
    latestRecord: sampleRecord,
  });
  assert.equal(localDeck.adapterConnected, false);
  assert.equal(localDeck.wordIds[0], 'w1', 'Highest-risk recent wrong word must rank first');
  assert.equal(localDeck.wordIds.length, 3);

  // 3b. Register custom external adapter -> delegates and persists ready report
  aiMod.registerQuizAiAdapter({
    id: 'custom-ext',
    name: '自定义外部AI',
    generateReportSummary: async (req) => ({
      status: 'ready',
      providerName: '自定义外部AI',
      generatedAt: 9999,
      summary: `共分析 ${req.payload.topFocusWords.length} 个重点词`,
      weaknessPatterns: ['双写辅音薄弱'],
      focusNotes: [{ wordId: 'w1', spelling: 'accommodate', tip: '记住双 c 双 m' }],
      nextActionTip: '重点复习双写词',
      recommendedWordIds: ['w1', 'w2'],
    }),
    recommendWords: async () => ({
      wordIds: ['w2', 'w1', 'nonexistent_hallucinated_id'],
      reasonSummary: '外部接口定制推荐',
    }),
  });

  assert.equal(aiMod.isQuizAiAdapterConnected(), true);
  const liveRes = await aiMod.runQuizReportAiAnalysis(sampleRecord);
  assert.equal(liveRes.result.status, 'ready');
  assert.equal(liveRes.result.providerName, '自定义外部AI');
  assert.equal(liveRes.result.focusNotes[0].tip, '记住双 c 双 m');

  const extDeck = await aiMod.buildRecommendedQuizDeck({
    purpose: 'ai_recommend',
    bookId: null,
    targetCount: 2,
    latestRecord: sampleRecord,
  });
  assert.equal(extDeck.adapterConnected, true);
  assert.deepEqual(extDeck.wordIds, ['w2', 'w1'], 'Hallucinated word IDs outside local DB must be filtered out');
});

// ==========================================================
// 4. UI 架构契约验证：我的 1大+4小方框 / 词本去入口 / 测验中心 6 项 + 综合诊断考 / WebDAV 合并
// ==========================================================

test('Profile 1+4 grid, Notebook cleanup, Quiz Center 6 scopes + 综合诊断考, and WebDAV quiz_history_v1 merge are wired', () => {
  const profileSrc = readFileSync(path.join(ROOT, 'app/(tabs)/profile.tsx'), 'utf8');
  assert.match(profileSrc, /router\.push\('\/quiz-center'\)/);
  assert.match(profileSrc, /accessibilityLabel="测验"/);
  assert.match(profileSrc, /accessibilityLabel="设置"/);
  assert.equal((profileSrc.match(/styles\.twoGrid/g) || []).length, 2, 'Profile should have two 2-column rows (4 equal small cards under 1 big hero card)');

  const myContentSrc = readFileSync(path.join(ROOT, 'app/my-content.tsx'), 'utf8');
  assert.doesNotMatch(myContentSrc, /拼写 \/ 选择测试/, 'Quiz button must be moved out of 词本');
  assert.doesNotMatch(myContentSrc, /闪卡复习 \(/, 'Flashcard button must be moved out of 词本');

  const centerSrc = readFileSync(path.join(ROOT, 'app/quiz-center.tsx'), 'utf8');
  for (const label of ['AI 推荐', '全部已学单词', '指定 List', '熟知词', '星标词', '按不熟度排行', '历史测验', '综合诊断考']) {
    assert.ok(centerSrc.includes(label), `Quiz Center must include "${label}"`);
  }

  const syncSrc = readFileSync(path.join(ROOT, 'src/core/sync/WebDavSyncEngine.ts'), 'utf8');
  assert.match(syncSrc, /QUIZ_HISTORY_KEY = 'quiz_history_v1'/);
  assert.match(syncSrc, /mergeQuizHistorySnapshot/);
});
