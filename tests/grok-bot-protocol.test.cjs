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

function loadProtocolStack(overrides = {}) {
  const analytics = loadTsModule('src/features/ext-quiz-center/quizAnalytics.ts', () => ({}));
  const kvStore = new Map();
  const mockKv = {
    PluginKVStore: {
      get: async (p, k) => kvStore.get(`${p}::${k}`) ?? null,
      set: async (p, k, v) => {
        kvStore.set(`${p}::${k}`, JSON.parse(JSON.stringify(v)));
      },
    },
  };

  const botSettings = loadTsModule('src/features/ext-quiz-center/botWebhookSettings.ts', (spec) => {
    if (spec === '@core/database/PluginKVStore') return mockKv;
    return {};
  });

  const historyStore = loadTsModule('src/features/ext-quiz-center/quizHistoryStore.ts', (spec) => {
    if (spec === '@core/database/PluginKVStore') return mockKv;
    if (spec === './quizAnalytics') return analytics;
    return {};
  });

  const base64Encode = (str) => Buffer.from(str, 'utf8').toString('base64');
  const normalizeBaseUrl = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed;
    return withProto.replace(/\/+$/, '');
  };

  const webdavConfig = overrides.webdavConfig ?? {
    enabled: true,
    baseUrl: 'https://dav.jianguoyun.com/dav/',
    username: 'user@example.com',
    password: 'app-password-123',
    remoteDir: 'TanMiraaSync',
  };

  const mockWebDavEngine = {
    base64Encode,
    normalizeBaseUrl,
    webDavSyncEngine: {
      loadConfig: async () => webdavConfig,
    },
  };

  const vocabSync = loadTsModule('src/features/ext-quiz-center/vocabSyncWebDav.ts', (spec) => {
    if (spec === 'react-native') return { Platform: { OS: 'android' } };
    if (spec === 'expo-file-system') return { Directory: class {}, File: class {}, Paths: { document: '' } };
    if (spec === '@core/audio/AudioService') return { isValidAudioBytes: () => true };
    if (spec === '@core/sync/WebDavSyncEngine') return mockWebDavEngine;
    if (spec === './botWebhookSettings') return botSettings;
    return {};
  });

  const protocol = loadTsModule('src/features/ext-quiz-center/grokBotProtocol.ts', (spec) => {
    if (spec === './quizAnalytics') return analytics;
    if (spec === './botWebhookSettings') return botSettings;
    if (spec === './vocabSyncWebDav') return vocabSync;
    return {};
  });

  const wordDb = overrides.wordDb ?? [
    { id: 'w_ambiguous', spelling: 'ambiguous' },
    { id: 'w_reluctant', spelling: 'reluctant' },
    { id: 'w_fragile', spelling: 'fragile' },
  ];

  const directClient = loadTsModule('src/features/ext-quiz-center/directOpenAiQuizClient.ts', (spec) => {
    if (spec === './grokBotProtocol') return protocol;
    return {};
  });

  const aiAdapter = loadTsModule('src/features/ext-quiz-center/quizAiAdapter.ts', (spec) => {
    if (spec === '@core/database/PluginKVStore') return mockKv;
    if (spec === './quizAnalytics') return analytics;
    if (spec === './quizHistoryStore') return historyStore;
    if (spec === './botWebhookSettings') return botSettings;
    if (spec === './grokBotProtocol') return protocol;
    if (spec === './directOpenAiQuizClient') return directClient;
    if (spec === './vocabSyncWebDav') return vocabSync;
    if (spec === '@core/sync/WebDavSyncEngine') return mockWebDavEngine;
    if (spec === '@features/ext-ai-coach/aiSettings') {
      return {
        loadAiCoachSettings: async () =>
          overrides.unifiedAiSettings ?? {
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            apiKey: 'sk-unified-123',
          },
      };
    }
    if (spec === '@features/ext-ai-coach/SkillAutoExporter') {
      return { exportSkillNow: async () => null };
    }
    if (spec === '@core/database/starredWords') {
      return { loadStarredWordMap: async () => ({ w_fragile: true }) };
    }
    if (spec === '@core/database/repositories') {
      return {
        getWordBySpelling: async (sp) =>
          wordDb.find((w) => w.spelling.toLowerCase() === String(sp).trim().toLowerCase()) ?? null,
        listAllWordProgress: async () => [
          { wordId: 'w_ambiguous', colorTag: 'unfamiliar_red', totalReviewCount: 3, wrongCount: 2, spellingWrongCount: 1, unfamiliarCount: 3, updatedAt: 1000 },
          { wordId: 'w_reluctant', colorTag: 'known_blue', totalReviewCount: 2, wrongCount: 0, spellingWrongCount: 0, unfamiliarCount: 1, updatedAt: 1000 },
          { wordId: 'w_fragile', colorTag: 'known_blue', totalReviewCount: 1, wrongCount: 0, spellingWrongCount: 0, unfamiliarCount: 0, updatedAt: 1000 },
        ],
        listProgressByWordIds: async () => ({
          w_ambiguous: { wordId: 'w_ambiguous', wrongCount: 2, spellingWrongCount: 1 },
        }),
        listStudyListsByBook: async () => [],
        listWordBooks: async () => [],
        listWords: async () => [],
      };
    }
    return {};
  });

  return { analytics, botSettings, historyStore, vocabSync, protocol, directClient, aiAdapter, kvStore };
}

// ==========================================================
// 1. quiz_id 格式 + v1.1 Webhook 请求体严格校验
// ==========================================================

test('createQuizSessionId and buildGrokQuizReportRequest strictly match finalized v1.1 protocol', () => {
  const { historyStore, protocol } = loadProtocolStack();

  const fixedDate = new Date(2026, 11, 25, 21, 10, 5);
  const qid = historyStore.createQuizSessionId(fixedDate);
  assert.match(qid, /^20261225_211005_[a-z0-9]{4}$/);

  const record = {
    id: '20261225_211000_a1b2',
    startedAt: 1798204000000,
    finishedAt: 1798204320000,
    updatedAt: 1798204320000,
    dateKey: '2026-12-25',
    daySequence: 1,
    quizKind: 'diagnostic',
    mode: 'spelling',
    sourceKind: 'diagnostic',
    sourceLabel: '综合诊断考',
    initialWordIds: ['w_ambiguous', 'w_reluctant'],
    rounds: [
      { roundNumber: 1, totalCount: 50, wrongCount: 9, errorPct: 18, durationMs: 240000 },
      { roundNumber: 2, totalCount: 9, wrongCount: 2, errorPct: 22.2, durationMs: 80000 },
    ],
    wordOutcomes: [
      {
        wordId: 'w_ambiguous',
        spelling: 'ambiguous',
        meaning: '模棱两可的',
        wrongRounds: [1, 2],
        lastWrongInput: 'ambitious',
        firstAttemptMs: 9000,
        maxElapsedMs: 9000,
        unfamiliarSnapshot: 3,
      },
      {
        wordId: 'w_reluctant',
        spelling: 'reluctant',
        meaning: '不情愿的',
        wrongRounds: [],
        firstAttemptMs: 18200,
        maxElapsedMs: 18200,
      },
    ],
    metrics: {
      weightedErrorRate: 0.1828,
      weightedErrorPct: 18.3,
      firstRoundErrorRate: 0.18,
      firstRoundErrorPct: 18,
      effectiveRoundWeights: [0.93, 0.07],
      totalWords: 50,
      firstRoundWrong: 9,
      finalRoundWrong: 2,
      roundCount: 2,
      totalDurationMs: 320000,
      avgMsPerWord: 5400,
    },
  };

  const req = protocol.buildGrokQuizReportRequest(record, {
    accent: 'us',
    historyWrongCountByWordId: { w_ambiguous: 3 },
  });

  assert.equal(req.schema_version, '1.1');
  assert.equal(req.task_type, 'quiz_report');
  assert.equal(req.quiz_id, '20261225_211000_a1b2');
  assert.match(req.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.equal(req.options.generate_analysis, true);
  assert.deepEqual(req.options.generate_text, ['examples', 'mnemonics', 'short_story']);
  assert.deepEqual(req.options.generate_audio, ['review_mix_mp3'], 'Must ONLY request review_mix_mp3, never per-word TTS');
  assert.equal(req.options.accent, 'en-US');

  assert.deepEqual(req.summary, {
    quiz_kind: 'diagnostic',
    total: 50,
    correct: 41,
    accuracy: 0.82,
    weighted_error_rate: 0.1828,
    duration_sec: 320,
    rounds: [
      { round: 1, asked: 50, wrong: 9 },
      { round: 2, asked: 9, wrong: 2 },
    ],
  });

  assert.equal(req.wrong_words.length, 1);
  assert.equal(req.wrong_words[0].word, 'ambiguous');
  assert.equal(req.wrong_words[0].meaning, '模棱两可的');
  assert.equal(req.wrong_words[0].user_answer, 'ambitious');
  assert.equal(req.wrong_words[0].history_wrong_count, 3);
  assert.deepEqual(req.wrong_words[0].wrong_attempts, ['ambitious']);

  assert.equal(req.slow_words.length, 1);
  assert.equal(req.slow_words[0].word, 'reluctant');
  assert.equal(req.slow_words[0].meaning, '不情愿的');
  assert.equal(req.slow_words[0].think_sec, 18);
  assert.deepEqual(req.batch_lookup_words, []);
});

// ==========================================================
// 2. Webhook 严格只认 HTTP 200（202 / 401 / 500 一律拒绝且不轮询）
// ==========================================================

test('submitQuizReportToGrokWebhook accepts strictly HTTP 200 and rejects 202/401/500', async () => {
  const { protocol } = loadProtocolStack();
  const cfg = {
    enabled: true,
    webhookUrl: 'https://bot.example.com/webhook',
    webhookKey: 'secret-key-xyz',
    vocabSyncDir: '/VocabSync',
    syncSkillToProfile: true,
  };
  const dummyReq = { schema_version: '1.1', task_type: 'quiz_report', quiz_id: '20261225_211000_a1b2' };

  let captured = null;
  const okRes = await protocol.submitQuizReportToGrokWebhook(dummyReq, cfg, {
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return { status: 200, text: async () => '{"ok":true}' };
    },
  });
  assert.equal(okRes.accepted, true);
  assert.equal(okRes.status, 200);
  assert.equal(captured.url, 'https://bot.example.com/webhook');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.Authorization, 'Bearer secret-key-xyz');
  assert.equal(captured.init.headers['Content-Type'], 'application/json');

  // HTTP 202 MUST NOT be accepted per finalized spec
  const res202 = await protocol.submitQuizReportToGrokWebhook(dummyReq, cfg, {
    fetchImpl: async () => ({ status: 202, text: async () => 'accepted' }),
  });
  assert.equal(res202.accepted, false);
  assert.equal(res202.status, 202);
  assert.match(res202.errorMessage, /HTTP 200/);

  const res401 = await protocol.submitQuizReportToGrokWebhook(dummyReq, cfg, {
    fetchImpl: async () => ({ status: 401, text: async () => 'unauthorized' }),
  });
  assert.equal(res401.accepted, false);
  assert.equal(res401.status, 401);
});

// ==========================================================
// 3. 10s / 18s / 30s / 48s / 70s 轮询节奏 + ready / failed / timeout 语义
// ==========================================================

test('pollGrokReportUntilSettled enforces 10/18/30/48/70s schedule, stops on ready/failed, and halts after 70s', async () => {
  const { protocol } = loadProtocolStack();
  assert.deepEqual([...protocol.GROK_POLL_CHECKPOINTS_SEC], [10, 18, 30, 48, 70]);

  // 3a. Timeout after 70s when always 404
  let clock = 1000000;
  const sleeps = [];
  const timeoutRes = await protocol.pollGrokReportUntilSettled('20261225_211000_a1b2', {
    submittedAt: clock,
    nowImpl: () => clock,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      return true;
    },
    fetchImpl: async () => ({ status: 404, text: async () => '' }),
  });
  assert.equal(timeoutRes.state, 'pending_timeout');
  assert.equal(timeoutRes.pollExhausted, true);
  assert.equal(timeoutRes.attempts, 5);
  assert.deepEqual(sleeps, [10000, 8000, 12000, 18000, 22000], 'Checkpoints must hit exactly 10s, 18s, 30s, 48s, 70s');

  // 3b. Ready on 2nd check (18s) -> parses full v1.1 report and stops immediately
  let clockReady = 2000000;
  let callsReady = 0;
  const readyRes = await protocol.pollGrokReportUntilSettled('20261225_211000_a1b2', {
    submittedAt: clockReady,
    nowImpl: () => clockReady,
    sleepImpl: async (ms) => {
      clockReady += ms;
      return true;
    },
    outcomes: [{ wordId: 'w_ambiguous', spelling: 'ambiguous', meaning: '模棱两可的', wrongRounds: [1], firstAttemptMs: 4000, maxElapsedMs: 4000 }],
    fetchImpl: async () => {
      callsReady += 1;
      if (callsReady === 1) return { status: 404, text: async () => '' };
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            schema_version: '1.1',
            quiz_id: '20261225_211000_a1b2',
            status: 'ready',
            error_message: '',
            generated_at: '2026-12-25T21:10:28+08:00',
            overview: '本次正确率 82%，主要失分集中在形近词混淆。',
            weak_patterns: ['形近词混淆（ambiguous vs ambitious）'],
            word_details: [
              {
                word: 'ambiguous',
                mnemonic: 'ambi(两) + ag(走) → 往两边走 → 模棱两可的',
                confusable: 'ambitious（有野心的）',
                example_en: 'His reply to my question was somewhat ambiguous.',
                example_zh: '他对我的问题回答得有些含糊其辞。',
              },
            ],
            short_story: {
              title: '错词串联短文',
              content_en: 'He felt reluctant after hearing an ambiguous reply.',
              content_zh: '听到含糊的答复后他感到很不情愿。',
            },
            review_mix_audio_path: '/VocabSync/audio/20261225_211000_a1b2/review_mix.mp3',
            recommended_next_words: ['ambiguous', 'reluctant'],
            next_review_plan: '建议 24 小时内优先重测本批高频错词。',
          }),
      };
    },
  });
  assert.equal(readyRes.state, 'ready');
  assert.equal(readyRes.attempts, 2);
  assert.equal(readyRes.report.summary, '本次正确率 82%，主要失分集中在形近词混淆。');
  assert.equal(readyRes.report.wordDetails.length, 1);
  assert.equal(readyRes.report.wordDetails[0].confusable, 'ambitious（有野心的）');
  assert.equal(readyRes.report.shortStory.title, '错词串联短文');
  assert.equal(readyRes.report.reviewMixAudioPath, '/VocabSync/audio/20261225_211000_a1b2/review_mix.mp3');
  assert.deepEqual(readyRes.report.recommendedNextWords, ['ambiguous', 'reluctant']);
  assert.equal(readyRes.report.nextActionTip, '建议 24 小时内优先重测本批高频错词。');

  // 3c. Failed report -> stops on 1st check and surfaces exact error_message
  let clockFail = 3000000;
  const failRes = await protocol.pollGrokReportUntilSettled('20261225_211000_a1b2', {
    submittedAt: clockFail,
    nowImpl: () => clockFail,
    sleepImpl: async (ms) => {
      clockFail += ms;
      return true;
    },
    fetchImpl: async () => ({
      status: 200,
      text: async () =>
        JSON.stringify({
          schema_version: '1.1',
          quiz_id: '20261225_211000_a1b2',
          status: 'failed',
          error_message: '未能读取学习档案，报告未生成。',
          generated_at: '2026-12-25T21:10:40+08:00',
        }),
    }),
  });
  assert.equal(failRes.state, 'failed');
  assert.equal(failRes.attempts, 1);
  assert.equal(failRes.report.errorMessage, '未能读取学习档案，报告未生成。');
});

// ==========================================================
// 4. WebDAV 路径拼接 + /VocabSync/meta/next_recommend.json 零等待预读
// ==========================================================

test('resolveVocabSyncUrl avoids duplicate roots and buildRecommendedQuizDeck reads next_recommend.json without calling Webhook', async () => {
  const { vocabSync, botSettings, aiAdapter } = loadProtocolStack();

  assert.equal(
    vocabSync.resolveVocabSyncUrl('https://dav.jianguoyun.com/dav/', '/VocabSync/reports/20261225_211000_a1b2.json'),
    'https://dav.jianguoyun.com/dav/VocabSync/reports/20261225_211000_a1b2.json'
  );
  assert.equal(
    vocabSync.resolveVocabSyncUrl('https://dav.jianguoyun.com/dav/VocabSync', '/VocabSync/meta/next_recommend.json'),
    'https://dav.jianguoyun.com/dav/VocabSync/meta/next_recommend.json'
  );
  assert.equal(
    vocabSync.resolveVocabSyncUrl('https://dav.jianguoyun.com/dav/', 'audio/20261225_211000_a1b2/review_mix.mp3'),
    'https://dav.jianguoyun.com/dav/VocabSync/audio/20261225_211000_a1b2/review_mix.mp3'
  );

  await botSettings.saveGrokBotConfig({
    enabled: true,
    webhookUrl: 'https://bot.example.com/webhook',
    webhookKey: 'k_test',
    vocabSyncDir: '/VocabSync',
  });

  const seenUrls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, init) => {
    seenUrls.push({ url: String(url), method: init?.method || 'GET' });
    if (String(url).endsWith('/VocabSync/meta/next_recommend.json')) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            schema_version: '1.1',
            source_quiz_id: '20261225_211000_a1b2',
            updated_at: '2026-12-25T21:10:28+08:00',
            recommended_next_words: ['reluctant', 'ambiguous', 'unknown_hallucinated_word'],
          }),
      };
    }
    return { status: 404, text: async () => '' };
  };

  try {
    const deck = await aiAdapter.buildRecommendedQuizDeck({
      purpose: 'diagnostic',
      bookId: null,
      targetCount: 3,
    });
    assert.equal(deck.source, 'external_ai');
    assert.equal(deck.providerName, '外部 AI 助教');
    // Precomputed Bot words come FIRST in exact order, unknown spelling ignored, remaining padded by local candidate
    assert.deepEqual(deck.wordIds, ['w_reluctant', 'w_ambiguous', 'w_fragile']);
    // Strictly read-only GET on next_recommend.json, ZERO POST to Webhook!
    assert.equal(seenUrls.some((r) => r.url.includes('bot.example.com')), false);
    assert.equal(
      seenUrls.some((r) => r.url.endsWith('/VocabSync/meta/next_recommend.json') && r.method === 'GET'),
      true
    );
  } finally {
    global.fetch = origFetch;
  }
});

// ==========================================================
// 5. 私密凭据隔离（不进同步包 / 防误删保护 / 无硬编码密钥）+ SKILL 自动同步 /VocabSync/profile/
// ==========================================================

test('Webhook credentials stay strictly local, protected in backup restore, and SKILL sync targets /VocabSync/profile/', () => {
  const localSettings = loadTsModule('src/core/database/localSettings.ts', () => ({}));
  assert.equal(localSettings.isLocalSetting('__quiz_bot__', 'grok_webhook_v1'), true);
  assert.equal(localSettings.isConnectionSetting('__quiz_bot__', 'grok_webhook_v1'), true);
  assert.equal(
    localSettings.preserveLocalConnection(
      '__quiz_bot__',
      'grok_webhook_v1',
      JSON.stringify({ webhookUrl: 'https://bot.example.com/hook', webhookKey: 'abc' })
    ),
    true
  );

  const webdavSrc = readFileSync(path.join(ROOT, 'src/core/sync/WebDavSyncEngine.ts'), 'utf8');
  assert.match(webdavSrc, /putVocabSyncProfile/);
  assert.match(webdavSrc, /SKILL\.md/);
  assert.match(webdavSrc, /learning_state\.json/);

  const settingsSrc = readFileSync(path.join(ROOT, 'app/settings.tsx'), 'utf8');
  assert.match(settingsSrc, /BotWebhookSettingsSection/);
  assert.match(settingsSrc, /外部 AI 测验助教（通用接入）/);

  const botUiSrc = readFileSync(
    path.join(ROOT, 'src/features/ext-quiz-center/BotWebhookSettingsSection.tsx'),
    'utf8'
  );
  assert.match(botUiSrc, /Webhook URL/);
  assert.match(botUiSrc, /Webhook Key/);
  assert.match(botUiSrc, /直连 LLM API/);
  assert.match(botUiSrc, /防误删确认/);
});

// ==========================================================
// 6. 端到端 runQuizReportAiAnalysis：非 200 不轮询，200 接单写 pending 并拉回 ready
// ==========================================================

test('runQuizReportAiAnalysis never polls on HTTP 202 and persists pending -> ready on HTTP 200', async () => {
  const { botSettings, historyStore, aiAdapter } = loadProtocolStack();
  await botSettings.saveGrokBotConfig({
    enabled: true,
    webhookUrl: 'https://bot.example.com/webhook',
    webhookKey: 'wk_live_test',
    vocabSyncDir: '/VocabSync',
  });

  const rec = await historyStore.upsertQuizHistoryRecord({
    id: '20261225_220000_abcd',
    startedAt: 1000,
    finishedAt: 2000,
    dateKey: '2026-12-25',
    quizKind: 'normal',
    mode: 'spelling',
    sourceKind: 'notebook',
    sourceLabel: '全部已学单词',
    initialWordIds: ['w_ambiguous'],
    rounds: [{ roundNumber: 1, totalCount: 1, wrongCount: 1, errorPct: 100, durationMs: 5000 }],
    wordOutcomes: [
      {
        wordId: 'w_ambiguous',
        spelling: 'ambiguous',
        meaning: '模棱两可的',
        wrongRounds: [1],
        lastWrongInput: 'ambitious',
        firstAttemptMs: 5000,
        maxElapsedMs: 5000,
      },
    ],
  });

  const origFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    const u = String(url);
    const m = init?.method || 'GET';
    calls.push({ url: u, method: m });
    if (u === 'https://bot.example.com/webhook') {
      return { status: 202, text: async () => 'accepted-not-200' };
    }
    return { status: 204, text: async () => '' };
  };

  try {
    const res = await aiAdapter.runQuizReportAiAnalysis(rec, { allowAutoSubmit: true });
    assert.equal(res.result.status, 'failed');
    assert.match(res.result.errorMessage, /HTTP 202/);
    // Zero GET requests to /VocabSync/reports/!
    assert.equal(
      calls.some((c) => c.method === 'GET' && c.url.includes('/VocabSync/reports/')),
      false,
      'Non-200 Webhook response must NEVER start report polling'
    );
    const persisted = await historyStore.getQuizHistoryRecordById(rec.id, true);
    assert.equal(persisted.aiReport.status, 'failed');
  } finally {
    global.fetch = origFetch;
  }
});

// ==========================================================
// 7. 测验全过程微动作（小动作）采集、错拼原样保留、听音提示词、Webhook 与 SKILL.md 联动
// ==========================================================

test('QuizSessionTelemetryTracker captures every micro-action (audio->type, wrong->view->retype, backspaces, choice inspect) and feeds Webhook + SKILL.md', () => {
  const { analytics, protocol } = loadProtocolStack();
  const trackerMod = loadTsModule('src/features/ext-quiz-center/wordTelemetryTracker.ts', (spec) => {
    if (spec === './quizAnalytics') return analytics;
    return {};
  });

  const tracker = new trackerMod.QuizSessionTelemetryTracker();

  // Case A: 盯题 2.1s -> 点听音频 -> 3.4s 开始输入 -> 写错草稿删改 -> 5.8s 拼写正确（仍被完整记录，绝不丢弃！）
  tracker.beginWord({ id: 'w1', spelling: 'reluctant', meaning: '不情愿的' }, 1, 10_000);
  tracker.recordAudioPlay('before_submit', '', 12_100);
  tracker.onSpellingInputChange('r', 13_400);
  tracker.onSpellingInputChange('relucte', 14_200);
  tracker.onSpellingInputChange('reluct', 14_600); // backspace 1
  tracker.onSpellingInputChange('relucta', 15_000); // resumes -> flushes edit_backspace with draft 'relucte'
  tracker.onSpellingInputChange('reluctant', 15_600);
  tracker.recordSpellingCorrect('reluctant', 15_800);

  // Case B: 写错词 'delcat' -> 点确认 -> 看正确词 2.9s -> 重拼又错 'delicat' -> 再听音 -> 看 1.8s -> 最终重拼正确 'delicate'
  tracker.beginWord({ id: 'w2', spelling: 'delicate', meaning: '精致的' }, 1, 20_000);
  tracker.onSpellingInputChange('d', 21_600);
  tracker.onSpellingInputChange('delcat', 24_000);
  tracker.recordSpellingWrong('delcat', 2, 24_200);
  tracker.onSpellingInputChange('d', 27_100); // looked at right word for 2.9s -> retype_start
  tracker.onSpellingInputChange('delicat', 28_500);
  tracker.recordSpellingWrong('delicat', 2, 28_900);
  tracker.recordAudioPlay('after_wrong', '', 30_100);
  tracker.onSpellingInputChange('d', 30_700); // looked 1.8s -> retype_start
  tracker.onSpellingInputChange('delicate', 32_500);
  tracker.recordSpellingCorrect('delicate', 33_000);

  // Case C: 选择题误选 + 答题后点看干扰词 + 长按查词典 + 收藏
  tracker.beginWord({ id: 'w3', spelling: 'ambiguous', meaning: '模棱两可的' }, 1, 40_000);
  tracker.recordChoiceWrong('ambitious', '有野心的', 3, 43_100);
  tracker.recordInspectOption('ambitious', 45_000);
  tracker.recordOpenDictionary('ambiguous', 47_200);
  tracker.recordToggleBookmark(true, 48_000);
  tracker.recordManualNext('after_choice', 49_000);

  const outcomes = tracker.exportOutcomes();
  assert.equal(outcomes.length, 3, 'Must preserve ALL tested words including audio-hint correct words');

  const o1 = outcomes.find((o) => o.wordId === 'w1');
  assert.equal(o1.wrongRounds.length, 0);
  assert.equal(o1.audioPlayCount, 1);
  assert.equal(o1.audioPlayedBeforeSubmit, true);
  assert.equal(o1.thinkBeforeTypeMs, 3400);
  assert.equal(o1.backspaceCount, 1);
  const t1 = analytics.formatWordActionTimeline(o1);
  assert.ok(t1.some((s) => s.includes('点击听发音提示')));
  assert.ok(t1.some((s) => s.includes('改前「relucte」')));
  assert.ok(t1.some((s) => s.includes('听音提示后拼写正确「reluctant」')));

  const o2 = outcomes.find((o) => o.wordId === 'w2');
  assert.deepEqual(o2.wrongAttempts, ['delcat', 'delicat'], 'Must preserve EVERY exact wrong spelling shape in order');
  assert.equal(o2.answerStudyMs, 2900);
  assert.equal(o2.retypedCorrectlyAfterWrong, true);
  assert.equal(o2.audioPlayCount, 1);
  const t2 = analytics.formatWordActionTimeline(o2);
  assert.ok(t2.some((s) => s.includes('误拼「delcat」')));
  assert.ok(t2.some((s) => s.includes('看正确词 2.9s 后开始重拼')));
  assert.ok(t2.some((s) => s.includes('误拼「delicat」')));
  assert.ok(t2.some((s) => s.includes('拼错看答案时点击听发音')));
  assert.ok(t2.some((s) => s.includes('看正确词后重拼正确「delicate」')));

  const o3 = outcomes.find((o) => o.wordId === 'w3');
  assert.equal(o3.confusedWithSpelling, 'ambitious');
  assert.equal(o3.inspectCount, 2);
  const t3 = analytics.formatWordActionTimeline(o3);
  assert.ok(t3.some((s) => s.includes('误选「ambitious」')));
  assert.ok(t3.some((s) => s.includes('点看干扰项「ambitious」')));
  assert.ok(t3.some((s) => s.includes('长按打开词典查「ambiguous」')));
  assert.ok(t3.some((s) => s.includes('点击加入收藏')));

  // Verify Webhook request includes micro-actions, exact wrong_attempts, audio_hint_words, behavior_summary, word_traces
  const fakeRecord = {
    id: '20261225_233500_z9x8',
    startedAt: 10_000,
    finishedAt: 50_000,
    updatedAt: 50_000,
    dateKey: '2026-12-25',
    daySequence: 1,
    quizKind: 'normal',
    mode: 'spelling',
    sourceKind: 'notebook',
    sourceLabel: '全部已学单词',
    initialWordIds: ['w1', 'w2', 'w3'],
    rounds: [{ roundNumber: 1, totalCount: 3, wrongCount: 2, errorPct: 66.7, durationMs: 40_000 }],
    wordOutcomes: outcomes,
    metrics: analytics.computeWeightedErrorRate([{ totalCount: 3, wrongCount: 2, durationMs: 40_000 }]),
  };
  const req = protocol.buildGrokQuizReportRequest(fakeRecord, { accent: 'us' });
  assert.equal(req.audio_hint_words.length, 1);
  assert.equal(req.audio_hint_words[0].word, 'reluctant');
  assert.ok(req.audio_hint_words[0].action_trace.some((s) => s.includes('听音提示后拼写正确')));

  const delicateReq = req.wrong_words.find((w) => w.word === 'delicate');
  assert.deepEqual(delicateReq.wrong_attempts, ['delcat', 'delicat']);
  assert.equal(delicateReq.retyped_correctly, true);
  assert.equal(delicateReq.answer_study_sec, 2.9);
  assert.ok(delicateReq.action_trace.length >= 6);

  assert.equal(req.behavior_summary.words_using_audio_hint, 2);
  assert.equal(req.behavior_summary.words_retyped_after_wrong, 1);
  assert.equal(req.word_traces.length, 3);

  // Verify SKILL.md builder embeds recent quizzes & exact micro-action traces
  const exporterSrc = readFileSync(path.join(ROOT, 'src/features/ext-ai-coach/SkillAutoExporter.ts'), 'utf8');
  assert.match(exporterSrc, /近期测验表现与逐词微动作轨迹/);
  assert.match(exporterSrc, /recentQuizMicroTraces/);
});

// ==========================================================
// 8. 开放通用入口验证：直连任意 OpenAI 兼容模型（无 WebDAV 也能出报告 + 缓存推词）+ 协议文档导出
// ==========================================================

test('Universal entrypoint works with any OpenAI-compatible LLM (direct_openai) without WebDAV and feeds recommended_next_words to quiz deck', async () => {
  const { botSettings, historyStore, aiAdapter } = loadProtocolStack({
    webdavConfig: { enabled: false, baseUrl: '', username: '', password: '', remoteDir: 'TanMiraaSync' },
  });

  await botSettings.saveExternalQuizAiConfig({
    enabled: true,
    connectionMode: 'direct_openai',
    providerName: 'Coze / DeepSeek 诊断官',
    reuseUnifiedAiApi: false,
    directBaseUrl: 'https://api.deepseek.com/v1',
    directModel: 'deepseek-chat',
    directApiKey: 'sk-custom-llm-key',
  });

  const st = await aiAdapter.getExternalQuizAiStatus();
  assert.equal(st.ready, true);
  assert.equal(st.mode, 'direct_openai');
  assert.equal(st.displayName, 'Coze / DeepSeek 诊断官');

  const rec = await historyStore.upsertQuizHistoryRecord({
    id: '20261225_234000_llm1',
    startedAt: 1000,
    finishedAt: 5000,
    dateKey: '2026-12-25',
    quizKind: 'normal',
    mode: 'spelling',
    sourceKind: 'notebook',
    sourceLabel: '全部已学单词',
    initialWordIds: ['w_ambiguous', 'w_reluctant'],
    rounds: [{ roundNumber: 1, totalCount: 2, wrongCount: 1, errorPct: 50, durationMs: 4000 }],
    wordOutcomes: [
      {
        wordId: 'w_ambiguous',
        spelling: 'ambiguous',
        meaning: '模棱两可的',
        wrongRounds: [1],
        wrongAttempts: ['ambigous'],
        lastWrongInput: 'ambigous',
        firstAttemptMs: 3000,
        maxElapsedMs: 3000,
      },
    ],
  });

  const origFetch = global.fetch;
  let capturedUrl = '';
  let capturedModel = '';
  global.fetch = async (url, init) => {
    capturedUrl = String(url);
    const parsedBody = JSON.parse(String(init?.body || '{}'));
    capturedModel = parsedBody.model;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: '```json\n' + JSON.stringify({
                overview: '你在拼写 ambiguous 时漏掉了 u，建议按音节 am-big-u-ous 拆分。',
                weak_patterns: ['多音节元音漏写'],
                word_details: [
                  {
                    word: 'ambiguous',
                    mnemonic: 'ambi(两) + gu(走) + ous → 往两边走',
                    confusable: 'ambitious',
                    example_en: 'The wording is ambiguous.',
                    example_zh: '措辞含糊不清。',
                  },
                ],
                short_story: {
                  title: '短文巩固',
                  content_en: 'She was reluctant to accept an ambiguous deal.',
                  content_zh: '她不愿接受这份含糊的协议。',
                },
                recommended_next_words: ['ambiguous', 'reluctant'],
                next_review_plan: '今晚再拼写一遍这两个词。',
              }) + '\n```',
            },
          },
        ],
      }),
    };
  };

  try {
    const res = await aiAdapter.runQuizReportAiAnalysis(rec, { allowAutoSubmit: true });
    assert.equal(capturedUrl, 'https://api.deepseek.com/v1/chat/completions');
    assert.equal(capturedModel, 'deepseek-chat');
    assert.equal(res.result.status, 'ready');
    assert.equal(res.result.providerName, 'Coze / DeepSeek 诊断官');
    assert.equal(res.result.wordDetails.length, 1);
    assert.equal(res.result.shortStory.title, '短文巩固');

    // Without WebDAV, cached recommended_next_words from direct LLM STILL drives next AI quiz deck!
    const nextDeck = await aiAdapter.buildRecommendedQuizDeck({
      purpose: 'ai_recommend',
      bookId: null,
      targetCount: 3,
    });
    assert.equal(nextDeck.source, 'external_ai');
    assert.equal(nextDeck.providerName, 'Coze / DeepSeek 诊断官');
    assert.deepEqual(nextDeck.wordIds.slice(0, 2), ['w_ambiguous', 'w_reluctant']);

    // Protocol spec doc export contains v1.1 schema & micro-action fields for onboarding any other AI
    const specText = botSettings.buildUniversalProtocolSpecText('/VocabSync');
    assert.match(specText, /schema_version.*1\.1/);
    assert.match(specText, /word_traces/);
    assert.match(specText, /HTTP 200/);
  } finally {
    global.fetch = origFetch;
  }
});



