const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, mockRequire) {
  const fullPath = path.join(ROOT, relPath);
  const src = readFileSync(fullPath, 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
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
// 1. Home: 一键全现按钮 + 二次确认弹窗契约
// ==========================================================

test('Home screen renders 一键全现 button with confirmation modal for round-dismissed words', () => {
  const homeSrc = readFileSync(path.join(ROOT, 'app/(tabs)/index.tsx'), 'utf8');
  assert.match(homeSrc, /const roundDismissedCount = Math\.max\(0, totalCount - roundRemainingCount\);/);
  assert.match(homeSrc, /const handleRequestRestoreAllRound = useCallback\(/);
  assert.match(homeSrc, /parroAlert\(\s*'是否一键全现本轮移除？'/);
  assert.match(homeSrc, /text:\s*'确认全现'/);
  assert.match(homeSrc, /accessibilityLabel="一键全现"/);
  assert.match(homeSrc, /roundDismissedCount > 0 \?/);
});

// ==========================================================
// 2. 词本已学单词 240 词进测验不再被 200 上限截断
// ==========================================================

test('loadQuizData returns all 240 learned words (including 4 mastered) without 200-item truncation', async () => {
  const words = Array.from({ length: 240 }, (_, i) => ({
    id: `w_${i + 1}`,
    spelling: `word${i + 1}`,
    meanings: [{ pos: 'n.', zh: `释义${i + 1}` }],
    updatedAt: 1000,
  }));
  const progress = words.map((w, i) => ({
    wordId: w.id,
    colorTag: i < 4 ? 'mastered_green' : 'known_blue',
    inVocabNotebook: false,
    ebbinghausStage: 1,
    nextReviewDate: i < 4 ? null : '2026-12-26',
    totalReviewCount: 2,
    wrongCount: 0,
    spellingWrongCount: 0,
    unfamiliarCount: i >= 4 && i < 20 ? 3 : 0,
    unfamiliarUpdatedAt: 1000,
    lastStudiedAt: 1000,
    deviceId: 'dev_test',
    updatedAt: 1000,
  }));
  const wordById = new Map(words.map((w) => [w.id, w]));

  const quizData = loadTsModule('src/features/ext-quiz-spelling/quizData.ts', (spec) => {
    if (spec === '@core/database/repositories') {
      return {
        countWords: async () => words.length,
        getStudyListById: async () => ({
          id: 'list_big',
          bookId: 'book_1',
          listIndex: 1,
          title: 'Big List',
          wordIds: words.map((w) => w.id),
          completedReviewStages: [],
          updatedAt: 1000,
        }),
        getWordsByIds: async (ids) => ids.map((id) => wordById.get(id)).filter(Boolean),
        listAllWordProgress: async () => progress,
        listProgressByWordIds: async (ids) => {
          const out = {};
          for (const p of progress) {
            if (ids.includes(p.wordId)) out[p.wordId] = p;
          }
          return out;
        },
        listStudyListsByBook: async () => [
          {
            id: 'list_big',
            bookId: 'book_1',
            listIndex: 1,
            title: 'Big List',
            wordIds: words.map((w) => w.id),
            completedReviewStages: [],
            updatedAt: 1000,
          },
        ],
        listWords: async (limit = 500) => words.slice(0, limit),
      };
    }
    if (spec === '@core/database/starredWords') {
      return { listStarredWordIds: async () => [] };
    }
    if (spec === '@core/scheduler/DailyTaskService') {
      return { getTodayTaskBundle: async () => ({ dueReviewWords: [], dueReviewLists: [], plannedNewLists: [], extraNewWords: [] }) };
    }
    return {};
  });

  const notebookRes = await quizData.loadQuizData(
    { source: 'notebook', listId: null, wordIds: null, limit: null },
    { dateKey: '2026-12-25', bookId: 'book_1', dailyNewListQuota: 1, shuffle: true }
  );
  assert.equal(notebookRes.items.length, 240, 'Notebook quiz must contain all 240 learned words, not 200');

  const explicitLimitRes = await quizData.loadQuizData(
    { source: 'notebook', listId: null, wordIds: null, limit: 50 },
    { dateKey: '2026-12-25', bookId: 'book_1', dailyNewListQuota: 1, shuffle: true }
  );
  assert.equal(explicitLimitRes.items.length, 50, 'Explicit limit must still be respected');

  const listRes = await quizData.loadQuizData(
    { source: 'list', listId: 'list_big', wordIds: null, includeMastered: true, limit: null },
    { dateKey: '2026-12-25', bookId: 'book_1', dailyNewListQuota: 1, shuffle: true }
  );
  assert.equal(listRes.items.length, 240, 'List quiz with 240 words must not truncate at 200');

  const allChoice = quizData.buildAllChoiceOptions(notebookRes.items, notebookRes.distractorPool, 'en_to_zh');
  assert.equal(allChoice.length, 240);
  for (const opts of allChoice) {
    assert.equal(opts.length, 4);
    assert.equal(opts.filter((o) => o.isCorrect).length, 1);
  }
});

// ==========================================================
// 3. 不熟度突破 4 次不受封顶 + 测验答对不会静默毕业清零不熟度
// ==========================================================

test('EbbinghausScheduler never auto-graduates know feedback into mastered_green or wipes unfamiliarCount', () => {
  const schedMod = loadTsModule('src/core/scheduler/EbbinghausScheduler.ts', () => ({}));
  const sprintScheduler = new schedMod.EbbinghausScheduler('sprint', [1, 2, 3, 4]);

  let prog = {
    wordId: 'w_persist',
    colorTag: 'unfamiliar_red',
    inVocabNotebook: false,
    ebbinghausStage: 0,
    nextReviewDate: '2026-12-26',
    totalReviewCount: 1,
    wrongCount: 4,
    spellingWrongCount: 4,
    unfamiliarCount: 5,
    unfamiliarUpdatedAt: 10000,
    lastStudiedAt: 10000,
    deviceId: 'dev_1',
    updatedAt: 10000,
  };

  for (let i = 0; i < 8; i += 1) {
    prog = schedMod.applyFeedbackToProgress(
      prog,
      'w_persist',
      'know',
      '2026-12-25',
      'dev_1',
      'spelling_dictation',
      20000 + i * 1000,
      sprintScheduler
    );
    assert.equal(prog.colorTag, 'known_blue', `Step ${i + 1}: know must not auto-graduate to mastered_green`);
    assert.equal(prog.unfamiliarCount, 5, `Step ${i + 1}: unfamiliarCount must stay intact`);
    assert.ok(prog.ebbinghausStage <= 3, 'Stage should clamp at maxStage');
  }

  // Only explicit mastered feedback turns a word into mastered_green and clears unfamiliarCount
  const mastered = schedMod.applyFeedbackToProgress(
    prog,
    'w_persist',
    'mastered',
    '2026-12-25',
    'dev_1',
    'spelling_dictation',
    50000,
    sprintScheduler
  );
  assert.equal(mastered.colorTag, 'mastered_green');
  assert.equal(mastered.unfamiliarCount, 0);

  // Already-mastered word answered correctly stays mastered_green
  const keptMastered = schedMod.applyFeedbackToProgress(
    mastered,
    'w_persist',
    'know',
    '2026-12-25',
    'dev_1',
    'spelling_dictation',
    60000,
    sprintScheduler
  );
  assert.equal(keptMastered.colorTag, 'mastered_green');
});

test('Home unfamiliar cooldown blocks accidental double-taps (<450ms) but allows unlimited increments past 4', () => {
  const storeMod = loadTsModule('src/core/state/userContentStore.ts', (spec) => {
    if (spec === 'zustand') return { create: () => () => ({}) };
    if (spec === '../database/PluginKVStore') return { PluginKVStore: { get: async () => null, set: async () => undefined } };
    if (spec === '../database/schema') return { CORE_PLUGIN_ID: '__core__' };
    return {};
  });

  storeMod.resetUnfamiliarSessionCooldowns();
  assert.equal(storeMod.tryConsumeUnfamiliarIncrement('w1', 1000).allowed, true);
  assert.equal(storeMod.tryConsumeUnfamiliarIncrement('w1', 1200).allowed, false, 'Double-tap within 450ms should be ignored');

  for (let k = 2; k <= 10; k += 1) {
    const res = storeMod.tryConsumeUnfamiliarIncrement('w1', 1000 + k * 600);
    assert.equal(res.allowed, true, `Deliberate tap #${k} (past 4) must be allowed`);
  }
});

test('adjustWordUnfamiliarCount atomically increments past 4 and review writes without unfamiliarCount preserve it', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE word_progress (
      word_id TEXT PRIMARY KEY NOT NULL,
      color_tag TEXT NOT NULL DEFAULT 'unlearned',
      in_vocab_notebook INTEGER NOT NULL DEFAULT 0,
      ebbinghaus_stage INTEGER NOT NULL DEFAULT 0,
      next_review_date TEXT,
      total_review_count INTEGER NOT NULL DEFAULT 0,
      wrong_count INTEGER NOT NULL DEFAULT 0,
      spelling_wrong_count INTEGER NOT NULL DEFAULT 0,
      unfamiliar_count INTEGER NOT NULL DEFAULT 0,
      unfamiliar_updated_at INTEGER NOT NULL DEFAULT 0,
      last_studied_at INTEGER NOT NULL DEFAULT 0,
      last_practice_mode TEXT,
      device_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE sync_oplog (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      device_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const adapter = {
    getFirstAsync: async (sql, params = []) => db.prepare(sql).get(...params) ?? null,
    getAllAsync: async (sql, params = []) => db.prepare(sql).all(...params),
    runAsync: async (sql, params = []) => db.prepare(sql).run(...params),
  };

  let clock = 100_000;
  let txQueue = Promise.resolve();
  const mockSchema = {
    initDatabase: async () => adapter,
    getDeviceId: async () => 'dev_TEST',
    nowMs: () => ++clock,
    toJsonString: (v) => JSON.stringify(v),
    parseJsonArray: (s) => (s ? JSON.parse(s) : []),
    withExclusiveTransaction: (task) => {
      const next = txQueue.then(() => task(adapter), () => task(adapter));
      txQueue = next.then(() => undefined, () => undefined);
      return next;
    },
    appendSyncOp: async (txn, entry) => {
      await txn.runAsync(
        'INSERT INTO sync_oplog (table_name, record_id, payload_json, is_deleted, device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?);',
        [entry.tableName, entry.recordId, JSON.stringify(entry.payload), entry.isDeleted ? 1 : 0, entry.deviceId, entry.updatedAt]
      );
    },
  };

  const repo = loadTsModule('src/core/database/repositories.ts', (spec) => {
    if (spec === './schema') return mockSchema;
    if (spec === './PluginKVStore') return { PluginKVStore: { get: async () => null, set: async () => undefined } };
    if (spec === '../scheduler/EbbinghausScheduler') {
      return loadTsModule('src/core/scheduler/EbbinghausScheduler.ts', () => ({}));
    }
    return {};
  });

  // Increment 7 times concurrently & sequentially -> must cleanly reach 7 (no cap at 4, no lost increment)
  await Promise.all([
    repo.adjustWordUnfamiliarCount('w_hard', 1),
    repo.adjustWordUnfamiliarCount('w_hard', 1),
    repo.adjustWordUnfamiliarCount('w_hard', 1),
    repo.adjustWordUnfamiliarCount('w_hard', 1),
    repo.adjustWordUnfamiliarCount('w_hard', 1),
  ]);
  let latest = await repo.adjustWordUnfamiliarCount('w_hard', 1);
  assert.equal(latest.unfamiliarCount, 6);
  latest = await repo.adjustWordUnfamiliarCount('w_hard', 1);
  assert.equal(latest.unfamiliarCount, 7);

  // Simulate review write omitting unfamiliarCount (like recordSpellingError / commitReview) -> must preserve 7
  const afterReview = await repo.upsertWordProgress({
    wordId: 'w_hard',
    colorTag: 'fuzzy_yellow',
    inVocabNotebook: false,
    ebbinghausStage: 1,
    nextReviewDate: '2026-12-26',
    totalReviewCount: 3,
    wrongCount: 7,
    spellingWrongCount: 7,
    lastStudiedAt: clock,
    deviceId: 'dev_TEST',
    updatedAt: clock,
  });
  assert.equal(afterReview.unfamiliarCount, 7, 'Review upsert without unfamiliarCount must never overwrite live unfamiliarCount');

  db.close();
});

// ==========================================================
// 4. 有道语音：复用单一播放器 + 并发下载去重 + 脏缓存校验，连续点击 10 次不降级本地 TTS
// ==========================================================

test('AudioService validates audio bytes, deduplicates downloads, reuses one AudioPlayer across 10 rapid taps without TTS fallback', async () => {
  const validMp3 = new Uint8Array(1024);
  validMp3[0] = 0x49; // 'I'
  validMp3[1] = 0x44; // 'D'
  validMp3[2] = 0x33; // '3'

  const htmlError = new TextEncoder().encode('<html><body>403 Forbidden</body></html>'.repeat(20));

  const files = new Map();
  let downloadCalls = 0;
  let createPlayerCalls = 0;
  let replaceCalls = 0;
  let seekToZeroCalls = 0;
  let playCalls = 0;
  let ttsCalls = 0;

  class MockDirectory {
    constructor(base, name) {
      this.uri = `${typeof base === 'string' ? base : base.uri}/${name}`;
      this.exists = true;
    }
    create() {
      this.exists = true;
    }
    list() {
      return [];
    }
  }

  class MockFile {
    constructor(dir, name) {
      this.dir = dir;
      this.name = name;
      this.uri = `${dir.uri}/${name}`;
    }
    get exists() {
      return files.has(this.uri);
    }
    get size() {
      return files.get(this.uri)?.length ?? 0;
    }
    async bytes() {
      return files.get(this.uri) ?? new Uint8Array(0);
    }
    write(data) {
      files.set(this.uri, data instanceof Uint8Array ? data : new Uint8Array(data));
    }
    delete() {
      files.delete(this.uri);
    }
    async move(dest) {
      const content = files.get(this.uri);
      if (!content) throw new Error('missing source');
      files.set(dest.uri, content);
      files.delete(this.uri);
    }
    static async downloadFileAsync(_url, dest) {
      downloadCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      dest.write(validMp3);
      return dest;
    }
  }

  const audioMod = loadTsModule('src/core/audio/AudioService.ts', (spec) => {
    if (spec === 'react-native') return { Platform: { OS: 'android' } };
    if (spec === 'expo-file-system') {
      return {
        Directory: MockDirectory,
        File: MockFile,
        Paths: { document: 'file:///doc', cache: 'file:///cache' },
      };
    }
    if (spec === 'expo-speech') {
      return {
        stop: () => undefined,
        speak: () => {
          ttsCalls += 1;
        },
      };
    }
    if (spec === 'expo-audio') {
      return {
        setAudioModeAsync: async () => undefined,
        createAudioPlayer: ({ uri }) => {
          createPlayerCalls += 1;
          return {
            uri,
            volume: 1,
            shouldCorrectPitch: true,
            playbackRate: 1,
            setPlaybackRate: () => undefined,
            addListener: () => ({ remove: () => undefined }),
            pause: () => undefined,
            play: () => {
              playCalls += 1;
            },
            seekTo: async (sec) => {
              if (sec === 0) seekToZeroCalls += 1;
            },
            replace: () => {
              replaceCalls += 1;
            },
            remove: () => undefined,
          };
        },
      };
    }
    if (spec === '../event-bus/EventBus') {
      return { eventBus: { emit: async () => undefined } };
    }
    return {};
  });

  // 4a. Pure byte validation
  assert.equal(audioMod.isValidAudioBytes(validMp3), true);
  assert.equal(audioMod.isValidAudioBytes(htmlError), false, 'HTML response must be rejected');
  assert.equal(audioMod.isValidAudioBytes(new Uint8Array([0x49, 0x44, 0x33])), false, 'Truncated file <256B must be rejected');

  // Seed corrupt HTML cache for "apple" to verify automatic self-healing
  files.set('file:///doc/parro_pron/apple_2.mp3', htmlError);

  // 4b. Tap "apple" 10 times (some concurrent, some sequential)
  await Promise.all([
    audioMod.audioService.speakWord('apple', 'us'),
    audioMod.audioService.speakWord('apple', 'us'),
    audioMod.audioService.speakWord('apple', 'us'),
  ]);
  for (let i = 0; i < 7; i += 1) {
    await audioMod.audioService.speakWord('apple', 'us');
  }

  // Tap a second word "banana" 3 times
  for (let i = 0; i < 3; i += 1) {
    await audioMod.audioService.speakWord('banana', 'us');
  }

  assert.equal(ttsCalls, 0, 'Must NEVER fall back to local TTS during rapid Youdao playback');
  assert.equal(downloadCalls, 2, 'Concurrent taps must deduplicate downloads (1 for apple + 1 for banana)');
  assert.equal(createPlayerCalls, 1, 'Must reuse ONE persistent AudioPlayer instead of recreating ExoPlayer every tap');
  assert.ok(seekToZeroCalls >= 9, 'Replaying same word must rewind via seekTo(0)');
  assert.equal(replaceCalls, 1, 'Switching from apple to banana must reuse player via replace()');
  assert.ok(playCalls >= 10, 'All valid replays must play');
});

// ==========================================================
// 5. 百炼云端 TTS 返回 http:// OSS 链接在安卓触发 CLEARTEXT 拦截的修复
// ==========================================================

test('DashScope TTS automatically upgrades http:// OSS audio.url to https:// to avoid Android CLEARTEXT failure', async () => {
  const aiApi = loadTsModule('src/features/ext-miraa-studio/aiApi.ts', (spec) => {
    if (spec === 'react-native') return { Platform: { OS: 'android' } };
    if (spec === 'expo-file-system') return { File: class {} };
    if (spec === '@features/ext-ai-coach/aiSettings') return { loadAiCoachSettings: async () => ({}) };
    return {};
  });

  assert.equal(
    aiApi.upgradeAudioDownloadUrlToHttps('http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/1d/a.wav?Expires=123'),
    'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/1d/a.wav?Expires=123'
  );
  assert.equal(
    aiApi.upgradeAudioDownloadUrlToHttps('http://127.0.0.1:8080/test.wav'),
    'http://127.0.0.1:8080/test.wav',
    'Local loopback URL should remain http'
  );

  const origFetch = global.fetch;
  const fetchedUrls = [];
  const fakeWav = new Uint8Array(512);
  fakeWav[0] = 0x52; fakeWav[1] = 0x49; fakeWav[2] = 0x46; fakeWav[3] = 0x46;
  global.fetch = async (url) => {
    fetchedUrls.push(String(url));
    if (String(url).includes('multimodal-generation/generation')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          output: {
            audio: {
              url: 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/test/hello.wav?Expires=999',
            },
          },
        }),
      };
    }
    if (String(url).startsWith('http://')) {
      throw new Error('java.net.UnknownServiceException: CLEARTEXT communication not permitted');
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/wav' },
      arrayBuffer: async () => fakeWav.buffer,
    };
  };

  try {
    const buf = await aiApi.synthesizeSentenceAudioBuffer('Hello world.', {
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-test-valid',
      ocrModel: '',
      translateModel: '',
      ttsModel: 'qwen3-tts-flash',
      ttsVoice: 'Cherry',
      ttsStyle: 'natural',
      enableRemoteTts: true,
    });
    assert.equal(buf.byteLength, 512);
    assert.equal(
      fetchedUrls[1],
      'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/test/hello.wav?Expires=999',
      'Audio download must be upgraded to https://'
    );
  } finally {
    global.fetch = origFetch;
  }
});

// ==========================================================
// 6. 机械按键「哒哒哒」音效、温润答对/答错提示音、防误触键盘布局与测验「返回上一题」
// ==========================================================

test('AudioService synthesizes valid crisp mechanical clicks and refined chimes, and quizzes support prev-word + haptics', () => {
  const audioMod = loadTsModule('src/core/audio/AudioService.ts', (spec) => {
    if (spec === 'react-native') return { Platform: { OS: 'web' } };
    if (spec === 'expo-file-system') return { Directory: class {}, File: class {}, Paths: {} };
    if (spec === 'expo-speech') return { stop: () => undefined, speak: () => undefined };
    if (spec === 'expo-audio') return { setAudioModeAsync: async () => undefined, createAudioPlayer: () => ({}) };
    if (spec === '../event-bus/EventBus') return { eventBus: { emit: async () => undefined } };
    return {};
  });

  const click0 = audioMod.synthesizeMechanicalClickWav('letter', 0, 'mahjong');
  const click1 = audioMod.synthesizeMechanicalClickWav('letter', 1, 'mahjong');
  const creamyClick = audioMod.synthesizeMechanicalClickWav('letter', 0, 'creamy');
  const crispClick = audioMod.synthesizeMechanicalClickWav('letter', 0, 'crisp_ios');
  const spaceClick = audioMod.synthesizeMechanicalClickWav('space', 0, 'mahjong');
  const delClick = audioMod.synthesizeMechanicalClickWav('backspace', 0, 'mahjong');
  const correctWav = audioMod.synthesizeCorrectChimeWav();
  const wrongWav = audioMod.synthesizeWrongChimeWav();

  assert.equal(audioMod.KEY_TAP_STYLE_OPTIONS.length, 3, 'Must expose 3 selectable keystroke sound styles');
  for (const [name, wav] of [
    ['click0', click0],
    ['click1', click1],
    ['creamyClick', creamyClick],
    ['crispClick', crispClick],
    ['spaceClick', spaceClick],
    ['delClick', delClick],
    ['correctWav', correctWav],
    ['wrongWav', wrongWav],
  ]) {
    assert.ok(audioMod.isValidAudioBytes(wav), `${name} must be valid RIFF/WAVE bytes`);
    assert.ok(wav.byteLength > 1000, `${name} should contain actual PCM samples`);
  }
  assert.notEqual(
    Buffer.from(click0).equals(Buffer.from(click1)),
    true,
    'Mechanical key click variants should differ organically for natural 哒哒哒 rapid typing'
  );
  assert.notEqual(
    Buffer.from(click0).equals(Buffer.from(creamyClick)),
    true,
    'Different keystroke styles must generate distinct waveforms'
  );
  assert.ok(spaceClick.byteLength > click0.byteLength, 'Space key should have slightly fuller body');

  const settingsSrc = readFileSync(path.join(ROOT, 'app/settings.tsx'), 'utf8');
  assert.match(settingsSrc, /KEY_TAP_STYLE_OPTIONS/, 'Main settings must expose selectable keystroke styles');
  assert.match(settingsSrc, /playKeyTapPreview/, 'Main settings must audition keystroke style on tap');

  const kbSrc = readFileSync(path.join(ROOT, 'src/features/ext-quiz-spelling/LetterKeyboard.tsx'), 'utf8');
  assert.match(kbSrc, /rowTwoInset/, 'Row 2 must be staggered for ergonomic anti-mistap alignment');
  assert.match(kbSrc, /popupBubble/, 'Key press must render floating magnification preview bubble');
  assert.match(kbSrc, /onPressIn/, 'Keys must trigger responsively on press-in');
  assert.match(kbSrc, /repeatIntervalRef/, 'Backspace must support hold-to-continuous-delete');

  const spellingSrc = readFileSync(
    path.join(ROOT, 'src/features/ext-quiz-spelling/SpellingDictationScreen.tsx'),
    'utf8'
  );
  assert.match(spellingSrc, /handleGoPrevious/);
  assert.match(spellingSrc, /bottomSideLeft[\s\S]*上一题/, 'Spelling ‹ 上一题 button must live in bottom-left bar');
  assert.doesNotMatch(spellingSrc, /styles\.topLeft[\s\S]*?prevWordPill[\s\S]*?styles\.topRight/, 'Spelling top bar should not render ‹ 上一题');
  assert.match(spellingSrc, /hapticKeyTap/);
  assert.match(spellingSrc, /hapticConfirm/);
  assert.match(spellingSrc, /哒哒哒按键音/);

  const choiceSrc = readFileSync(
    path.join(ROOT, 'src/features/ext-quiz-spelling/ChoiceQuizScreen.tsx'),
    'utf8'
  );
  assert.match(choiceSrc, /handleGoPrevious/);
  assert.match(choiceSrc, /answeredChoiceByIndexRef/);
  assert.match(choiceSrc, /bottomLeftGroup[\s\S]*上一题/, 'Choice ‹ 上一题 button must live in bottom-left bar');
  assert.doesNotMatch(choiceSrc, /styles\.topLeft[\s\S]*?prevWordPill[\s\S]*?styles\.topRight/, 'Choice top bar should not render ‹ 上一题');
  assert.match(choiceSrc, /答对了 · 精准掌握/);
});

// ==========================================================
// 7. 精听纯文本流式 WAV 音轨对齐修复、长视频零卡顿/原样还原/卡片放大动画、紧凑分栏诊断报告
// ==========================================================

test('decodeWavPcmSpeechBounds handles streaming WAV headers (0xFFFFFFFF data size) without 4x MP3 fallback drift', async () => {
  const trackMod = loadTsModule('src/features/ext-miraa-studio/audioTrackStore.ts', (spec) => {
    if (spec === 'react-native') return { Platform: { OS: 'android' } };
    if (spec === 'expo-file-system') return { Directory: class {}, File: class {}, Paths: {} };
    return {};
  });

  // 构造 3.0 秒 24kHz 16-bit mono WAV，刻意将 data chunk size 写成 0xFFFFFFFF（模拟阿里云百炼/Android TTS 流式头）
  const sampleRate = 24000;
  const totalFrames = sampleRate * 3;
  const pcmBytes = totalFrames * 2;
  const buf = new ArrayBuffer(44 + pcmBytes);
  const view = new DataView(buf);
  const writeAscii = (off, s) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 0xffffffff, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, 0xffffffff, true);

  // 在 0.2s ~ 2.7s 之间写入真实正弦发声能量，模拟开口与尾音静音
  for (let i = Math.round(sampleRate * 0.2); i < Math.round(sampleRate * 2.7); i += 1) {
    view.setInt16(44 + i * 2, Math.round(Math.sin(i * 0.05) * 14000), true);
  }

  const parsed = trackMod.decodeWavPcmSpeechBounds(buf);
  assert.ok(parsed, 'Streaming WAV with 0xFFFFFFFF data size must still parse cleanly');
  assert.equal(parsed.durationMs, 3000, 'Must recover exact 3000ms duration instead of 12000ms MP3 rough estimate');
  assert.ok(parsed.islands[0].startMs >= 180 && parsed.islands[0].startMs <= 240, 'Should detect ~200ms speech start');
  assert.ok(parsed.islands[0].endMs >= 2650 && parsed.islands[0].endMs <= 2760, 'Should detect ~2700ms speech end');

  // isTimelineSaneForDuration 必须拒绝 4x 错位时间轴和跨句累计偏移，接受正常时间轴
  assert.equal(
    trackMod.isTimelineSaneForDuration(
      [
        { startMs: 120, endMs: 4200 },
        { startMs: 4200, endMs: 12000 },
      ],
      2,
      3000
    ),
    false,
    '4x stretched timeline must be rejected for self-healing'
  );
  assert.equal(
    trackMod.isTimelineSaneForDuration(
      [
        { startMs: 13500, endMs: 15000 },
        { startMs: 15000, endMs: 16500 },
      ],
      2,
      3000
    ),
    false,
    'Cumulative multi-cue offset timeline must be rejected'
  );
  assert.equal(
    trackMod.isTimelineSaneForDuration(
      [
        { startMs: 180, endMs: 1450 },
        { startMs: 1450, endMs: 2820 },
      ],
      2,
      3000
    ),
    true,
    'Well-calibrated cue-relative timeline must pass'
  );

  const engineSrc = readFileSync(path.join(ROOT, 'src/features/ext-miraa-studio/engine.ts'), 'utf8');
  assert.match(engineSrc, /updateInterval:\s*50/, 'TTS player must poll at 50ms for crisp word sync');
  assert.match(engineSrc, /syncTimelineWithRealDuration/, 'Playback must self-heal mismatched cached timelines');
});

test('Miraa reader virtualizes transcript with FlatList + exact UI restore + card zoom transition', () => {
  const readerSrc = readFileSync(path.join(ROOT, 'src/features/ext-miraa-studio/MiraaReaderScreen.tsx'), 'utf8');
  assert.match(readerSrc, /<FlatList/, 'Transcript must use virtualized FlatList to prevent 18-min video entry lag');
  assert.match(readerSrc, /React\.memo\(function MiraaCueItem/, 'Cue rows must be memoized');
  assert.match(readerSrc, /registerReaderUiSnapshotGetter/, 'Reader must snapshot exact UI state on exit');
  assert.match(readerSrc, /attemptRestoreInitialScroll/, 'Reader must immediately restore exact scroll position on entry');
  assert.match(readerSrc, /applyPendingSeek/, 'VideoView must re-apply saved timestamp on sourceLoad');

  const studioSrc = readFileSync(path.join(ROOT, 'src/features/ext-miraa-studio/MiraaStudioScreen.tsx'), 'utf8');
  assert.match(studioSrc, /handleOpenEpisodeFromCard/, 'Opening card must measure card origin for zoom animation');
  assert.match(studioSrc, /handleAnimatedCloseEpisode/, 'Closing reader must animate smoothly back to card');
  assert.match(studioSrc, /readerOverlay/, 'Reader must expand in an animated overlay above library');
});

test('Miraa keeps the tapped cover on screen until expansion and reader layout both finish', async () => {
  const rect = { x: 204, y: 401, width: 168, height: 164, hostWidth: 390, hostHeight: 844 };
  const item = { id: 'article', title: 'Long article', cueCount: 300, durationMs: 0 };
  const noop = () => {};
  const frames = [];
  const animations = [];
  let cover, back, opens = 0, closes = 0;
  const studio = {
    episode: null, episodes: [item], pendingImport: null,
    openEpisode: async () => { opens++; studio.episode = item; return true; },
    closeEpisode: () => { closes++; studio.episode = null; },
  };
  const portal = {
    measureAnchor: (_, done, opts) => { assert.ok(opts.includeScrollOffset); done(rect); },
    mount: (_, node) => { cover = node; },
    unmount: () => { cover = null; },
  };
  const slots = [];
  let cursor;
  function useRef(initial) {
    return slots[cursor++] ??= { current: initial };
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useMemo: fn => fn(), useCallback: fn => fn, useEffect: noop, useId: () => 'zoom', useRef,
    useState: initial => {
      const slot = useRef(initial);
      return [slot.current, next => { slot.current = next; }];
    },
  };
  const mocks = {
    react,
    'react-native': {
      StyleSheet: { create: s => s }, View: 'View', Pressable: 'Pressable',
      BackHandler: { addEventListener: (_, cb) => { back = cb; } },
    },
    'react-native-reanimated': {
      Easing: { bezier: noop, out: noop },
      useSharedValue: value => useRef({ value }).current,
      useAnimatedStyle: fn => fn,
      withTiming: (to, options, finish) => { animations.push({ to, finish }); return to; },
    },
    'react-native-worklets': { scheduleOnRN: fn => fn() },
    'expo-router': { useFocusEffect: fn => fn(), useRouter: () => ({}) },
    '@core/state/appStore': { useAppTheme: () => ({ semantic: new Proxy({}, { get: () => ({}) }) }) },
    '@core/theme/theme': { radius: { lg: 18 }, floatingShadow: noop },
    './MiraaReaderScreen': { MiraaReaderScreen: 'Reader' },
    './useMiraaStudio': { useMiraaStudio: () => studio },
  };
  const resolve = spec => mocks[spec] ?? {};
  const flip = loadTsModule('src/core/ui/CardExpandTransition.tsx', resolve);
  mocks['@core/ui'] = { ...flip, usePortal: () => portal, hapticSelection: noop };
  const { MiraaStudioScreen } = loadTsModule('src/features/ext-miraa-studio/MiraaStudioScreen.tsx', resolve);
  const render = () => { cursor = 0; return MiraaStudioScreen(); };
  function find(node, predicate) {
    if (!node?.children) return;
    if (predicate(node)) return node;
    for (const child of node.children) {
      const found = find(child, predicate);
      if (found) return found;
    }
  }
  const getReader = () => find(render(), n => n.children.some(c => c?.type === 'Reader'));
  const press = () => {
    const card = find(render(), n => n.props?.key === item.id);
    card.props.ref({});
    card.children[0].props.onPress();
  };
  const finishNext = to => {
    const anim = animations.shift();
    assert.equal(anim.to, to);
    anim.finish(true);
  };
  const oldFrame = global.requestAnimationFrame;
  global.requestAnimationFrame = fn => frames.push(fn);
  try {
    press();
    press();
    assert.equal(opens, 0);
    const overlay = cover.type(cover.props);
    const surface = () => overlay.children[1].props.style.at(-1)().transform;
    const [{translateX}, {translateY}, {scaleX}, {scaleY}] = surface();
    assert.equal(translateX + 195, rect.x + rect.width / 2);
    assert.equal(translateY + 422, rect.y + rect.height / 2);
    assert.ok(Math.abs(scaleX * 390 - rect.width) < 1e-6);
    assert.ok(Math.abs(scaleY * 844 - rect.height) < 1e-6);
    overlay.props.onLayout();
    frames.shift()();
    await Promise.resolve();
    assert.equal(opens, 1);
    assert.equal(getReader(), undefined, 'Fast cached article must not cover an unfinished animation');
    finishNext(1);
    assert.deepEqual(surface(), [{translateX: 0}, {translateY: 0}, {scaleX: 1}, {scaleY: 1}]);
    assert.ok(cover);
    getReader().props.onLayout();
    finishNext(0);
    assert.equal(cover, null);
    back();
    cover.props.onReady();
    finishNext(1);
    assert.equal(closes, 1);
    finishNext(0);
    assert.equal(cover, null);
    press();
    cover.props.onReady();
    back();
    frames.shift()();
    finishNext(1); // A late completion cannot remount a cancelled reader.
    finishNext(0);
    assert.equal(opens, 1);
    assert.equal(getReader(), undefined);
    assert.equal(cover, null);

    // Slow storage keeps the cover visible after the motion ends.
    let resolveOpen;
    studio.openEpisode = () => new Promise(resolve => { resolveOpen = resolve; });
    press();
    cover.props.onReady();
    frames.shift()();
    finishNext(1);
    assert.equal(getReader(), undefined);
    assert.ok(cover);
    studio.episode = item;
    resolveOpen(true);
    await Promise.resolve();
    getReader().props.onLayout();
    finishNext(0);
    back();
    cover.props.onReady();
    finishNext(1);
    finishNext(0);

    // A missing article must release the overlay and leave the library accessible.
    studio.openEpisode = async () => false;
    press();
    cover.props.onReady();
    frames.shift()();
    await Promise.resolve();
    finishNext(1);
    finishNext(0);
    assert.equal(cover, null);
    assert.equal(getReader(), undefined);
  } finally {
    if (oldFrame) global.requestAnimationFrame = oldFrame;
    else delete global.requestAnimationFrame;
  }
});

test('QuizAnalysisReportView provides clean prose formatting, collapsible weakness accordions, and 3-tab layout', () => {
  const reportSrc = readFileSync(path.join(ROOT, 'src/features/ext-quiz-center/QuizAnalysisReportView.tsx'), 'utf8');
  assert.match(reportSrc, /segmentBar/, 'Report must organize content with a compact segmented tab switcher');
  assert.match(reportSrc, /主要失分点/, 'Weak patterns must render as collapsible accordion rows');
  assert.match(reportSrc, /cleanAiProseForDisplay/, 'Report must humanize raw protocol keys in AI prose');
  assert.match(reportSrc, /splitWeakPatternItem/, 'Report must split dense weakness paragraphs into headline + expandable detail');
  assert.match(reportSrc, /renderInteractiveStory/, 'Short story tab must highlight wrong words for tap-to-pronounce');

  const viewMod = loadTsModule('src/features/ext-quiz-center/QuizAnalysisReportView.tsx', (spec) => {
    if (spec === 'react') return { default: { memo: (x) => x }, useCallback: () => () => {}, useEffect: () => {}, useMemo: (f) => f(), useState: (v) => [v, () => {}] };
    if (spec === 'react-native') return { ActivityIndicator: 'V', Pressable: 'V', ScrollView: 'V', StyleSheet: { create: (s) => s, hairlineWidth: 1 }, Text: 'V', View: 'V' };
    if (spec === 'expo-router') return { useRouter: () => ({ push: () => {} }) };
    if (spec.startsWith('@core/') || spec.startsWith('@features/') || spec.startsWith('./')) {
      return { radius: { pill: 99, lg: 16, md: 12, sm: 8 } };
    }
    return {};
  });

  const cleaned = viewMod.cleanAiProseForDisplay(
    '这是一次普通拼写测验(quiz_kind=normal，来源AI推荐)。word_traces显示：active为audio_hint_correct。batch_lookup_words为空。本次请求的options.generate_audio含review_mix_mp3，review_mix_audio_path留空。'
  );
  assert.doesNotMatch(cleaned, /word_traces|audio_hint_correct|batch_lookup_words|review_mix_audio_path/);
  assert.match(cleaned, /答题轨迹/);
  assert.match(cleaned, /听音后拼对/);

  const weak = viewMod.splitWeakPatternItem(
    '只写出开头或单个字母就提交。schedule 听音1次后只写了「s」，properly 只写「e」。'
  );
  assert.equal(weak.title, '只写出开头或单个字母就提交');
  assert.match(weak.detail, /schedule/);

  const bullets = viewMod.splitPlanBullets('先重测 schedule 和 gradually。再对比 efficient 与 effectively。三天后抽查。');
  assert.equal(bullets.length, 3);
});

// ==========================================================
// 8. 物理 3D 悬浮闪卡：渐进阻力、360° 悬浮、过阈值翻面、方向飞出、未翻面停 1s、圆形熟词确认与撤回回滚
// ==========================================================

test('flashcard faces stay coplanar and switch visibility once at each edge', () => {
  const { computeFlashcardPlanes } = loadTsModule('src/features/core-study/flashcardPhysics.ts', () => ({}));
  const { zh, en } = computeFlashcardPlanes(55, -22, 1);
  assert.deepEqual(zh.transform, [
    { perspective: 1400 }, { rotateZ: '1deg' }, { rotateX: '-22deg' }, { rotateY: '55deg' },
  ]);
  assert.deepEqual(en.transform, [...zh.transform.slice(0, 3), { rotateY: '235deg' }]);
  for (const angle of [-180, -91, -90, -89, 0, 89, 90, 91, 180, 270, 360, 540]) {
    const faces = computeFlashcardPlanes(angle, 0, 13);
    assert.equal(faces.zh.opacity + faces.en.opacity, 1);
    if (Math.abs(angle) % 180 === 90) assert.ok(Math.abs(faces.matte.opacity - 0.14) < 1e-9);
    if (Math.abs(angle) % 180 === 0) assert.equal(faces.en.opacity, Math.abs(angle) % 360 === 180 ? 1 : 0);
  }
});

test('fixed light casts a wider, softer penumbra at the lifted edge of the flashcard', () => {
  const { computeGroundShadow, projectShadowRay, SHADOW_RAYS } =
    loadTsModule('src/features/core-study/flashcardShadow.ts', () => ({}));
  const rest = computeGroundShadow(340, 382, 0, 0, 0, 1, 1400);
  const lift = computeGroundShadow(340, 382, 0, 0, 0, 1.024, 1400);
  const light = SHADOW_RAYS[0];
  const center = (p) => projectShadowRay(p, light.x, light.y);
  assert.ok(center(rest).centerX > 0 && center(lift).centerY > center(rest).centerY);
  assert.ok(lift.density < rest.density);

  for (const angle of [-55, 55]) {
    const p = computeGroundShadow(340, 382, angle, 28, 1, 1.024, 1400);
    const ys = (x, y) => SHADOW_RAYS.map(ray => {
      const s = projectShadowRay(p, ray.x, ray.y);
      return s.centerY + x * s.uy + y * s.vy;
    });
    const spread = values => Math.max(...values) - Math.min(...values);
    const highX = -Math.sign(angle) * p.halfW;
    const near = ys(-highX, -p.halfH);
    const far = ys(highX, p.halfH);
    assert.ok(spread(far) > 3 * spread(near), 'High corner must cast a softer shadow');
    assert.ok(near[0] > (-highX * p.uy - p.halfH * p.vy) * p.scale, 'Low corner stays above board');
    assert.ok(far[0] > (highX * p.uy + p.halfH * p.vy) * p.scale + 50, 'High corner projects farther');
  }
});

test('ground shadow survives edge-on flips and keeps the same footprint after a half turn', () => {
  const { computeGroundShadow, projectShadowRay, groundShadowPath, SHADOW_RAYS } =
    loadTsModule('src/features/core-study/flashcardShadow.ts', () => ({}));
  const pose = angle => computeGroundShadow(320, 360, angle, 0, 0, 1, 1400);
  const edge = pose(90);
  const { x, y } = SHADOW_RAYS[0];
  assert.ok(Math.abs(edge.ux) < 1e-9);
  assert.ok(Math.abs(projectShadowRay(edge, x, y).ux) * 320 > 25, 'Slanted rays still hit the board');
  for (const angle of [-270, -90, 0, 45, 89.99, 90, 90.01, 180, 270, 360, 540]) {
    const a = pose(angle);
    const b = pose(angle + 180);
    for (const ray of SHADOW_RAYS) {
      const u = projectShadowRay(a, ray.x, ray.y);
      const v = projectShadowRay(b, ray.x, ray.y);
      assert.ok(Math.abs(u.centerX - v.centerX) < 1e-9 && Math.abs(u.centerY - v.centerY) < 1e-9);
      assert.ok(Math.abs(u.ux + v.ux) < 1e-9 && Math.abs(u.uy + v.uy) < 1e-9);
      assert.ok(Math.abs(u.vx - v.vx) < 1e-9 && Math.abs(u.vy - v.vy) < 1e-9);
      assert.match(groundShadowPath(a, ray.x, ray.y), /^M[-0-9 LQ]+Z$/);
    }
  }
});

test('flashcardPhysics enforces nonlinear resistance, threshold flip, and directional exits', () => {
  const phys = loadTsModule('src/features/core-study/flashcardPhysics.ts', () => ({}));

  // 渐进阻尼：位移翻倍时增量明显递减，绝不超过极限值
  const s1 = phys.computeHoverTransform(60, 0, 320);
  const s2 = phys.computeHoverTransform(120, 0, 320);
  const s4 = phys.computeHoverTransform(400, 0, 320);
  assert.ok(s1.dragRotateYDeg > 0 && s2.dragRotateYDeg > s1.dragRotateYDeg);
  assert.ok(
    s2.dragRotateYDeg - s1.dragRotateYDeg < s1.dragRotateYDeg,
    'Marginal rotation must decrease as resistance builds'
  );
  assert.ok(s4.dragRotateYDeg < 152, 'Rotation must asymptotically stay below limit');

  // 360° 垂直俯仰与更大上下拖动自由度
  const vUp = phys.computeHoverTransform(0, -140, 320);
  assert.ok(vUp.tiltRotateXDeg > 20 && vUp.tiltRotateXDeg < 49, 'Upward drag tilts top edge away with generous range and resistance');
  assert.ok(Math.abs(vUp.hoverTranslateY) > 25 && Math.abs(vUp.hoverTranslateY) < 53, 'Vertical drag amplitude must be noticeably responsive');
  assert.ok(vUp.hoverScale > 1 && vUp.hoverScale <= 1.036, 'Card subtly floats upward on grab');
  assert.ok(vUp.sheenOpacity > 0, 'Specular sheen activates with 3D tilt');

  // 过临界角松手自动翻面，未过阈值弹性归位
  assert.equal(phys.resolveDragFlipDirection(20, 0), 0, 'Small slow drag must spring back');
  assert.equal(phys.resolveDragFlipDirection(50, 0), 1, 'Crossing +46deg commits clockwise flip');
  assert.equal(phys.resolveDragFlipDirection(-50, 0), -1, 'Crossing -46deg commits counterclockwise flip');
  assert.equal(phys.resolveDragFlipDirection(18, 0.7), 1, 'Brisk flick past 15deg commits flip');
  assert.equal(phys.resolveDragFlipDirection(18, -0.7), 0, 'Conflicting flick direction springs back');

  // 分类对应物理飞出方向：不熟/模糊向左，认识向右，熟词向上
  assert.equal(phys.exitDirectionForFeedback('unfamiliar'), 'left');
  assert.equal(phys.exitDirectionForFeedback('fuzzy'), 'left');
  assert.equal(phys.exitDirectionForFeedback('know'), 'right');
  assert.equal(phys.exitDirectionForFeedback('mastered'), 'up');
  assert.equal(phys.UNFLIPPED_AUTO_FLIP_PAUSE_MS, 1000);

  const viewSrc = readFileSync(path.join(ROOT, 'src/features/core-study/ZhToEnFlashcardView.tsx'), 'utf8');
  assert.match(viewSrc, /styles\.stage, stageAnimStyle[\s\S]*<FlashcardGroundShadow[\s\S]*zhFaceAnimStyle/, 'Shadow travels behind the faces during exit and undo');
  const shadowSrc = readFileSync(path.join(ROOT, 'src/features/core-study/FlashcardGroundShadow.tsx'), 'utf8');
  assert.doesNotMatch(shadowSrc, /\b(?:elevation|perspective|rotateX|rotateY|backfaceVisibility):/, 'Ground must stay flat');
  assert.doesNotMatch(viewSrc, /borderBottomWidth:\s*[2-9]/, 'Card face must not draw a fake thick bottom line');
  assert.doesNotMatch(viewSrc, /拖动 360° 悬浮翻转/, 'Bottom flip instruction text must be removed');
  assert.doesNotMatch(viewSrc, /elevation:\s*\d/, '3D-rotated card faces must NOT use Android elevation to avoid shadow triangle tearing');
  assert.match(viewSrc, /SHUFFLE_SPIN_MS \* 0\.5/, 'Shuffle must perform 360-degree spin and swap words mid-spin');
  assert.match(viewSrc, /masteredCircleBtn/, 'Mastered button must be a compact circle above bottom row right');
  assert.match(viewSrc, /是否标记为熟词并移除？/, 'Mastered button must require confirmation dialog');
  assert.match(viewSrc, /UNFLIPPED_AUTO_FLIP_PAUSE_MS/, 'Unflipped card must auto-flip and pause 1s before exit');
  assert.match(viewSrc, /prevCardPill/, 'Flashcard must expose ‹ 上一张 button');

  const portalSrc = readFileSync(path.join(ROOT, 'src/core/ui/PortalHost.tsx'), 'utf8');
  assert.match(portalSrc, /measureAnchor/, 'PortalHost must measure anchors relative to its own root to eliminate Android status-bar drift');

  const studioSrc = readFileSync(path.join(ROOT, 'src/features/ext-miraa-studio/MiraaStudioScreen.tsx'), 'utf8');
  assert.match(studioSrc, /computeFlipCardTransform/, 'Miraa must use pure-GPU FLIP card transform instead of per-frame layout animation');
  assert.match(studioSrc, /readerContentMounted && episode !== null/, 'Both article data and the completed zoom are required to show the reader');

  const sessionSrc = readFileSync(path.join(ROOT, 'app/study/session.tsx'), 'utf8');
  assert.match(sessionSrc, /handleUndoPrevious/, 'Session must support full undo rollback');
  assert.match(sessionSrc, /prevProgressPromise/, 'Undo must restore prior SQLite WordStudyProgress including mastered');
  assert.match(sessionSrc, /已撤回/, 'Undoing mastered removal must confirm rollback via toast');
});


