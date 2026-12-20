// Run with: node --test tests/fixes-410-regressions.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const ts = require('typescript');

function loadTs(relPath, modules = {}) {
  const { outputText } = ts.transpileModule(readFileSync(relPath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, (id) => {
    if (!(id in modules)) throw new Error('Missing stub ' + id + ' required by ' + relPath);
    return modules[id];
  });
  return exports;
}

/** Synthesize a valid 16-bit mono PCM WAV buffer with a real audible sine tone in the middle */
function buildTestWavBuffer(durationMs = 1200, sampleRate = 16000) {
  const totalSamples = Math.round((durationMs / 1000) * sampleRate);
  const dataSize = totalSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const voiceStart = Math.round(totalSamples * 0.15);
  const voiceEnd = Math.round(totalSamples * 0.85);
  for (let i = voiceStart; i < voiceEnd; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 14000);
    view.setInt16(44 + i * 2, sample, true);
  }
  return buf;
}

// ==========================================================
// 1. DashScope native HTTP TTS + capability matrix + readable 404 errors
// ==========================================================

test('DashScope provider uses native multimodal-generation endpoint (never /audio/speech) and returns WAV bytes', async () => {
  const miraaTypes = loadTs('src/features/ext-miraa-studio/types.ts', {});
  const aiApi = loadTs('src/features/ext-miraa-studio/aiApi.ts', {
    'react-native': { Platform: { OS: 'android' } },
    'expo-file-system': { File: class {} },
    './types': miraaTypes,
  });

  // Capability matrix checks
  const qwenCap = aiApi.getRemoteTtsCapability({
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-test-key',
    ttsModel: 'cosyvoice-v1',
  });
  assert.equal(qwenCap.supported, true);
  assert.equal(qwenCap.protocol, 'dashscope_native');

  const deepseekCap = aiApi.getRemoteTtsCapability({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-test-key',
    ttsModel: '',
  });
  assert.equal(deepseekCap.supported, false);
  assert.equal(deepseekCap.protocol, 'unsupported');
  assert.ok(deepseekCap.reason.includes('DeepSeek'));

  const sfCap = aiApi.getRemoteTtsCapability({
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-test-key',
    ttsModel: 'FunAudioLLM/CosyVoice2-0.5B',
  });
  assert.equal(sfCap.supported, true);
  assert.equal(sfCap.protocol, 'siliconflow');

  // Mock fetch to verify exact request URL & body for DashScope
  const wavBuf = buildTestWavBuffer(900);
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
    if (String(url).includes('/api/v1/services/aigc/multimodal-generation/generation')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          output: {
            audio: {
              url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/mock_cue.wav',
            },
          },
        }),
      };
    }
    if (String(url).includes('mock_cue.wav')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/wav' },
        arrayBuffer: async () => wavBuf,
      };
    }
    throw new Error('Unexpected fetch URL: ' + url);
  };

  try {
    const out = await aiApi.synthesizeSentenceAudioBuffer('At seven in the evening, the roof was dark.', {
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'sk-test-qwen',
      ocrModel: 'qwen-vl-plus',
      ttsModel: 'cosyvoice-v1', // legacy saved preset must auto-route to qwen3-tts-flash
      ttsVoice: 'longxiaochun', // legacy CosyVoice voice must auto-map to Cherry
      ttsStyle: 'natural',
      remoteTtsEnabled: true,
    });
    assert.equal(out.byteLength, wavBuf.byteLength);
    assert.equal(calls.length, 2);
    assert.equal(
      calls[0].url,
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
    );
    assert.ok(!calls.some((c) => c.url.includes('/audio/speech')), 'Must NEVER hit /audio/speech on DashScope');
    const reqJson = JSON.parse(calls[0].body);
    assert.equal(reqJson.model, 'qwen3-tts-flash');
    assert.equal(reqJson.input.voice, 'Cherry');
    assert.equal(reqJson.input.language_type, 'English');
  } finally {
    global.fetch = origFetch;
  }
});

test('Empty-body HTTP 404 on unsupported custom TTS gateway produces clear Chinese error instead of bare [TTS] HTTP 404', async () => {
  const miraaTypes = loadTs('src/features/ext-miraa-studio/types.ts', {});
  const aiApi = loadTs('src/features/ext-miraa-studio/aiApi.ts', {
    'react-native': { Platform: { OS: 'android' } },
    'expo-file-system': { File: class {} },
    './types': miraaTypes,
  });

  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: false,
    status: 404,
    headers: { get: () => '' },
    text: async () => '',
  });

  try {
    await assert.rejects(
      () =>
        aiApi.synthesizeSentenceAudioBuffer('Hello world.', {
          baseUrl: 'https://example-custom-proxy.invalid/v1',
          apiKey: 'sk-test',
          ocrModel: 'gpt-4o-mini',
          ttsModel: 'tts-1',
          ttsVoice: 'alloy',
          ttsStyle: 'natural',
          remoteTtsEnabled: true,
        }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.notEqual(err.message.trim(), '[TTS] HTTP 404');
        assert.ok(err.message.includes('404'));
        assert.ok(err.message.includes('不支持'));
        return true;
      }
    );
  } finally {
    global.fetch = origFetch;
  }
});

test('sanitizeAiCoachSettings auto-migrates legacy DashScope cosyvoice-v1 / longxiaochun to qwen3-tts-flash / Cherry', () => {
  const aiTypes = loadTs('src/features/ext-ai-coach/types.ts', {});
  const aiSettings = loadTs('src/features/ext-ai-coach/aiSettings.ts', {
    'react-native': { Platform: { OS: 'android' } },
    zustand: { create: () => () => ({}) },
    '@core/database/PluginKVStore': { PluginKVStore: { get: async () => null, set: async () => {} } },
    '@core/database/userCenterRepository': { syncApiVaultSnapshot: async () => {} },
    './AiClient': { AiClient: class {}, AiClientError: class extends Error {} },
    './types': aiTypes,
  });

  const migrated = aiSettings.sanitizeAiCoachSettings({
    providerId: 'qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    ttsModel: 'cosyvoice-v1',
    ttsVoice: 'longxiaochun',
  });
  assert.equal(migrated.ttsModel, 'qwen3-tts-flash');
  assert.equal(migrated.ttsVoice, 'Cherry');
});

// ==========================================================
// 2. WAV PCM calibration on Android + cross-version persistent TTS cache index
// ==========================================================

test('audioTrackStore detects WAV, aligns word timings via PCM waveform on Android, and survives model/voice key changes across updates', async () => {
  const memFiles = new Map();
  class FakeDir {
    constructor(parent, name) {
      this.uri = (typeof parent === 'string' ? parent : parent.uri) + '/' + name;
      this.exists = true;
    }
    create() {
      this.exists = true;
    }
    list() {
      return [];
    }
  }
  class FakeFile {
    constructor(dir, name) {
      this.name = name;
      this.uri = dir.uri + '/' + name;
    }
    get exists() {
      return memFiles.has(this.uri);
    }
    get size() {
      const v = memFiles.get(this.uri);
      if (!v) return 0;
      return typeof v === 'string' ? Buffer.byteLength(v) : v.byteLength;
    }
    delete() {
      memFiles.delete(this.uri);
    }
    write(data) {
      memFiles.set(this.uri, data);
    }
    async text() {
      const v = memFiles.get(this.uri);
      return typeof v === 'string' ? v : Buffer.from(v).toString('utf8');
    }
  }

  const textUtils = loadTs('src/features/ext-miraa-studio/textUtils.ts', {});
  const store = loadTs('src/features/ext-miraa-studio/audioTrackStore.ts', {
    'expo-file-system': {
      Directory: FakeDir,
      File: FakeFile,
      Paths: { document: 'file:///app/files', cache: 'file:///app/cache' },
    },
    'react-native': { Platform: { OS: 'android' } },
  });

  const wavBuf = buildTestWavBuffer(1200, 16000);
  assert.equal(store.detectAudioFormat(wavBuf), 'wav');

  // Persist under old version cacheKey (e.g. v4.1.0 key) with stable text fallback key
  const savedUri = await store.persistAudioBuffer('old_model_key_v410', wavBuf, 'stable_text_hash_1');
  assert.ok(savedUri.endsWith('.wav'));

  // Simulate app version upgrade where default ttsModel/ttsVoice changed -> brand new cacheKey
  const foundAfterUpgrade = await store.getPersistedAudioUri('new_model_key_v420', 'stable_text_hash_1');
  assert.equal(foundAfterUpgrade, savedUri, 'Generated sentence audio must survive version update model/voice migration');

  // Verify real WAV PCM calibration on Android (no Web AudioContext)
  const spans = textUtils.tokenizeWithSpans('At seven in the evening.');
  const calibrated = await store.calibrateWordTimingsForBuffer(wavBuf, spans, {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-test',
    ocrModel: 'qwen-vl-plus',
    ttsModel: 'qwen3-tts-flash',
    ttsVoice: 'Cherry',
    ttsStyle: 'natural',
    remoteTtsEnabled: true,
  });
  assert.ok(calibrated);
  assert.equal(calibrated.durationMs, 1200);
  assert.equal(calibrated.wordTokens.length, spans.length);
  assert.ok(calibrated.wordTokens[0].startMs >= 150, 'Leading silence should be stripped by WAV PCM VAD');
  assert.ok(calibrated.wordTokens[spans.length - 1].endMs <= 1100, 'Trailing silence should be stripped by WAV PCM VAD');
});

// ==========================================================
// 3. Offline pronunciation cache resume starts from existing cached count (never 0)
// ==========================================================

test('AudioService.prefetchWordsWithProgress skips already cached words and resumes from N/total instead of 0/total', async () => {
  const existingFiles = new Map([
    ['file:///app/files/parro_pron/apple_2.mp3', 2048],
    ['file:///app/files/parro_pron/banana_2.mp3', 2048],
  ]);
  const downloadedUrls = [];

  class FakeDir {
    constructor(parent, name) {
      this.uri = (typeof parent === 'string' ? parent : parent.uri) + '/' + name;
      this.exists = true;
    }
    create() {}
    list() {
      const out = [];
      for (const [uri, size] of existingFiles.entries()) {
        if (uri.startsWith(this.uri + '/')) {
          const name = uri.slice(this.uri.length + 1);
          const f = new FakeFile(this, name);
          f._sizeOverride = size;
          out.push(f);
        }
      }
      return out;
    }
  }
  class FakeFile {
    constructor(dir, name) {
      this.name = name;
      this.uri = dir.uri + '/' + name;
    }
    get exists() {
      return existingFiles.has(this.uri);
    }
    get size() {
      return existingFiles.get(this.uri) ?? 0;
    }
    write(u8) {
      existingFiles.set(this.uri, u8.byteLength);
    }
    delete() {
      existingFiles.delete(this.uri);
    }
    static async downloadFileAsync(url, destFile) {
      downloadedUrls.push(url);
      existingFiles.set(destFile.uri, 1024);
      return destFile;
    }
  }

  const audioMod = loadTs('src/core/audio/AudioService.ts', {
    'react-native': { Platform: { OS: 'android' } },
    'expo-audio': {
      createAudioPlayer: () => ({ play() {}, pause() {}, seekTo: async () => {}, remove() {} }),
      setAudioModeAsync: async () => {},
    },
    'expo-file-system': {
      Directory: FakeDir,
      File: FakeFile,
      Paths: { document: 'file:///app/files', cache: 'file:///app/cache' },
    },
    'expo-speech': { speak() {}, stop() {} },
    '../event-bus/EventBus': { eventBus: { emit: async () => {} } },
  });

  const progressEvents = [];
  const res = await audioMod.audioService.prefetchWordsWithProgress(
    ['apple', 'banana', 'cherry', 'date'],
    'us',
    {
      concurrency: 1,
      onProgress: (done, total, cached) => {
        progressEvents.push({ done, total, cached });
      },
    }
  );

  assert.equal(progressEvents[0].done, 2, 'First progress callback must start at already-cached count (2), never 0');
  assert.equal(progressEvents[0].cached, 2);
  assert.equal(downloadedUrls.length, 2, 'Must ONLY download missing words (cherry, date)');
  assert.ok(downloadedUrls.every((u) => !u.includes('apple') && !u.includes('banana')));
  assert.deepEqual(res, { done: 4, total: 4, cachedCount: 4 });
});

// ==========================================================
// 4. Mastered-word milestone return (Day 7 / 15 / 30) & device-local keys
// ==========================================================

test('reviewScheduleConfig persists masteredReturnDays and returns mastered words strictly on configured review milestones', () => {
  const schedCfg = loadTs('src/core/scheduler/reviewScheduleConfig.ts', {
    '../database/PluginKVStore': { PluginKVStore: { get: async () => null, set: async () => {} } },
    '../database/schema': { CORE_PLUGIN_ID: '__core__' },
    './EbbinghausScheduler': { ebbinghausScheduler: { setIntervalsDays() {} } },
  });

  const normalized = schedCfg.normalizeStoredSchedule({
    activePlanId: 'ebbinghaus_5',
    customPlans: [],
    masteredReturnDays: [30, 7, 15, 7, -2],
  });
  assert.deepEqual(normalized.masteredReturnDays, [7, 15, 30]);

  // Day 7 review of List 1 -> mastered word returns with milestone 7
  assert.equal(
    schedCfg.resolveMasteredReturnMilestone({
      unitKind: 'review',
      reviewOffset: 7,
      masteredReturnDays: [7, 15, 30],
      isMastered: true,
      alreadyDismissedInUnit: false,
    }),
    7
  );

  // Day 2 review of List 1 -> stays hidden
  assert.equal(
    schedCfg.resolveMasteredReturnMilestone({
      unitKind: 'review',
      reviewOffset: 2,
      masteredReturnDays: [7, 15, 30],
      isMastered: true,
      alreadyDismissedInUnit: false,
    }),
    null
  );

  // Once user swipes it left again during Day 7 review -> stays hidden for this review unit
  assert.equal(
    schedCfg.resolveMasteredReturnMilestone({
      unitKind: 'review',
      reviewOffset: 7,
      masteredReturnDays: [7, 15, 30],
      isMastered: true,
      alreadyDismissedInUnit: true,
    }),
    null
  );

  // New-study unit -> mastered word does not return
  assert.equal(
    schedCfg.resolveMasteredReturnMilestone({
      unitKind: 'mandatory_new',
      reviewOffset: 7,
      masteredReturnDays: [7, 15, 30],
      isMastered: true,
      alreadyDismissedInUnit: false,
    }),
    null
  );

  // Local mask & Miraa playback keys are excluded from WebDAV sync
  const localSettings = loadTs('src/core/database/localSettings.ts', {});
  assert.equal(localSettings.isDeviceOnly('core-study', 'home_mask_state_v1'), true);
  assert.equal(localSettings.isLocalSetting('core-study', 'home_mask_state_v1'), true);
  assert.equal(localSettings.isDeviceOnly('ext-miraa-studio', 'playback_progress_v1'), true);
  assert.equal(localSettings.isLocalSetting('ext-miraa-studio', 'playback_progress_v1'), true);
});

// ==========================================================
// 5. Auto-sync on app open & dirty app exit (WebDavSyncEngine)
// ==========================================================

test('WebDavSyncEngine syncOnAppOpen throttles safely and syncOnExitIfDirty flushes app:will-background and syncs only when dirty', async () => {
  const { eventBus } = loadTs('src/core/event-bus/EventBus.ts', {});
  const syncMod = loadTs('src/core/sync/WebDavSyncEngine.ts', {
    'expo-constants': { default: { expoConfig: { version: '4.1.0' } } },
    'react-native': { Platform: { OS: 'android' } },
    '@core/database/userCenterRepository': {
      loadLocalDeviceProfile: async () => ({}),
      saveCachedLinkedDevices: async () => {},
    },
    'expo-document-picker': {},
    'expo-file-system': {
      File: class {},
      Paths: { document: 'file:///doc/', cache: 'file:///cache/' },
    },
    'expo-sharing': {},
    '../database/PluginKVStore': { PluginKVStore: { get: async () => null, set: async () => {} } },
    '../database/repositories': {
      wordBookRowToWordBook: () => ({}),
      wordRowToWord: () => ({}),
      normalizeSpellingKey: (s) => String(s || '').trim().toLowerCase(),
      studyListRowToStudyList: () => ({}),
      wordProgressRowToProgress: () => ({}),
      extraScheduledWordRowToExtra: () => ({}),
    },
    '../database/schema': {
      getDeviceId: async () => 'dev_test',
      initDatabase: async () => ({}),
      nowMs: () => Date.now(),
      parseJsonValue: (s, fb) => {
        try {
          return JSON.parse(s);
        } catch {
          return fb;
        }
      },
      toJsonString: (v) => JSON.stringify(v),
      withExclusiveTransaction: async (fn) => fn({}),
    },
    '../database/localSettings': loadTs('src/core/database/localSettings.ts', {}),
    '../event-bus/EventBus': { eventBus },
    '../scheduler/flexiblePlan': loadTs('src/core/scheduler/flexiblePlan.ts', {
      './EbbinghausScheduler': loadTs('src/core/scheduler/EbbinghausScheduler.ts', {}),
    }),
    './studioMedia': {
      STUDIO_PLUGIN: 'ext-miraa-studio',
      mergedStudioEpisode: (a) => a,
      refreshStudioIndex: async () => {},
      syncStudioMedia: async () => ({ uploaded: 0, downloaded: 0, skipped: 0 }),
    },
  });

  const engine = new syncMod.WebDavSyncEngine();
  let syncCalls = 0;
  let pendingCount = 0;
  let flushedBg = 0;
  const unsub = eventBus.on('app:will-background', () => {
    flushedBg += 1;
  });

  engine.loadConfig = async () => ({
    enabled: true,
    baseUrl: 'https://dav.jianguoyun.com/dav/',
    username: 'u',
    password: 'p',
    remoteDir: '/ParroSync',
    autoSyncOnSessionFinish: true,
    syncStudioMedia: false,
  });
  engine.countPendingOps = async () => pendingCount;
  engine.syncNow = async () => {
    syncCalls += 1;
    return { ok: true, trigger: 'auto', pushed: pendingCount, uploadedFiles: 0, pulledFiles: 0, pulledRecords: 0, merge: { applied: 0, created: 0, updated: 0, deleted: 0, skipped: 0 }, message: 'ok' };
  };

  try {
    // Cold open triggers immediately
    await engine.syncOnAppOpen(0);
    assert.equal(syncCalls, 1);

    // Immediate foreground re-trigger within 15s cooldown is throttled
    await engine.syncOnAppOpen(15_000);
    assert.equal(syncCalls, 1);

    // Clean exit (pending = 0): flushes local listeners, does NOT trigger network sync
    pendingCount = 0;
    await engine.syncOnExitIfDirty();
    assert.equal(flushedBg, 1);
    assert.equal(syncCalls, 1);

    // Dirty exit (pending = 3): flushes local listeners AND immediately syncs
    pendingCount = 3;
    await engine.syncOnExitIfDirty();
    assert.equal(flushedBg, 2);
    assert.equal(syncCalls, 2);
  } finally {
    unsub();
  }
});
