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


