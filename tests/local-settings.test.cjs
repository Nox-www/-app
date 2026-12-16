// Run with node --test tests/local-settings.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const ts = require('typescript');

function load(name, modules = {}) {
  const { outputText } = ts.transpileModule(readFileSync('src/core/database/' + name + '.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function('exports', 'require', outputText)(exports, id => {
    if (!(id in modules)) throw Error('Missing stub ' + id);
    return modules[id];
  });
  return exports;
}

const localSettings = load('localSettings');
const ai = 'ext-ai-coach::ai_coach_settings_v1';
const dav = '__sync__::webdav_config';
const id = '__core__::device_id';
const cursor = '__sync__::sync_state';
const media = 'ext-miraa-studio::ep:123';
const mirror = 'ext-miraa-studio::prefs';

function simulateImport(existing, incoming) {
  const txn = {
    getFirstAsync: async (sql, [plugin, key]) => {
      const value = existing[plugin + '::' + key];
      return value === undefined ? null : { json_value: JSON.stringify(value) };
    },
    runAsync: async (sql, [plugin, key, json]) => {
      assert.match(sql, /INSERT OR REPLACE INTO plugin_kv/);
      existing[plugin + '::' + key] = JSON.parse(json);
    },
  };
  const repository = load('userCenterRepository', {
    './localSettings': localSettings,
    './schema': { withExclusiveTransaction: fn => fn(txn) },
    './PluginKVStore': {},
    'react-native': {},
  });
  return repository.importFullPersonalBackupJson(JSON.stringify({
    format: 'parro_full_backup_v1',
    plugin_kv: Object.entries(incoming).map(([record, value]) => {
      const [plugin_id, key] = record.split('::');
      return { plugin_id, key, json_value: JSON.stringify(value) };
    }),
  }));
}

test('sync excludes credential-bearing variants and device identity, keeps episodes', () => {
  for (const key of [ai, dav, id, cursor, mirror, 'user_center::api_key_vault_v1', 'user_center::skill_cloud_config_v1']) {
    assert.ok(localSettings.isLocalSetting(...key.split('::')), key);
  }
  assert.equal(localSettings.isLocalSetting(...media.split('::')), false);
});

test('restore does not replace existing connections with changed or empty credentials', async () => {
  const local = {
    [ai]: { apiKey: 'local', baseUrl: 'local-url' },
    [dav]: { password: 'local', username: 'user', remoteDir: 'remote' },
    [mirror]: { ai: { apiKey: 'local' } },
    [id]: 'this-tablet',
    [cursor]: { lastPushedSeq: 13 },
  };
  const before = structuredClone(local);
  const counts = await simulateImport(local, {
    [ai]: { apiKey: 'foreign', baseUrl: 'different' },
    [dav]: { password: '' },
    [mirror]: { ai: {} },
    [id]: 'other-device',
    [cursor]: { lastPushedSeq: 1000 },
    [media]: { title: 'Video' },
  });
  assert.equal(counts.kv, 1);
  assert.deepEqual(local, { ...before, [media]: { title: 'Video' } });
});

test('restore allows migrating saved connections onto a clean installation', async () => {
  const local = { [ai]: { apiKey: '' }, [dav]: { baseUrl: '', password: '' } };
  const saved = { [ai]: { apiKey: 'saved' }, [dav]: { password: 'saved', baseUrl: 'dav' } };
  await simulateImport(local, saved);
  assert.deepEqual(local, saved);
});

test('home revealed progress key is eligible for cross-device sync', () => {
  assert.equal(localSettings.isLocalSetting('core-study', 'home_revealed_progress_v1'), false);
});

test('WebDavSyncEngine syncs unfamiliar_count and unions home revealed progress', () => {
  const syncSrc = readFileSync('src/core/sync/WebDavSyncEngine.ts', 'utf8');
  assert.match(syncSrc, /unfamiliar_count = excluded\.unfamiliar_count/);
  assert.match(syncSrc, /unfamiliarCount: incomingUnfamiliar/);

  // Transpile pure helper mergeHomeRevealedProgressSnapshot from WebDavSyncEngine
  const { outputText } = ts.transpileModule(syncSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = {};
  const noop = () => ({});
  new Function('exports', 'require', outputText)(mod, id => {
    if (id === './studioMedia') return { STUDIO_PLUGIN: 'ext-miraa-studio', mergedStudioEpisode: noop, refreshStudioIndex: noop, syncStudioMedia: noop };
    if (id === '../database/localSettings') return localSettings;
    return new Proxy({}, { get: () => noop });
  });

  const merged = mod.mergeHomeRevealedProgressSnapshot(
    {
      revealedByUnitKey: { '2026-12-16:new_list_1': { w1: true, w2: true } },
      checkedUnitIds: { new_list_0: true },
      updatedAt: 100,
    },
    {
      revealedByUnitKey: { '2026-12-16:new_list_1': { w2: true, w3: true } },
      checkedUnitIds: { new_list_1: true },
      updatedAt: 200,
    }
  );
  assert.deepEqual(merged.revealedByUnitKey['2026-12-16:new_list_1'], { w1: true, w2: true, w3: true });
  assert.deepEqual(merged.checkedUnitIds, { new_list_0: true, new_list_1: true });
  assert.equal(merged.updatedAt, 200);
});

test('Android TTS local track calibration produces valid word timings without Web AudioContext', async () => {
  const { outputText } = ts.transpileModule(
    readFileSync('src/features/ext-miraa-studio/audioTrackStore.ts', 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  );
  const store = {};
  new Function('exports', 'require', outputText)(store, id => {
    if (id === 'react-native') return { Platform: { OS: 'android' } };
    if (id === 'expo-file-system') return { Directory: class {}, File: class {}, Paths: { document: '' } };
    throw Error('Missing stub ' + id);
  });

  // Synthetic 128kbps MPEG1 Layer3 MP3 buffer (~16KB ≈ 1000ms)
  const buf = new Uint8Array(16000);
  buf[0] = 0xff;
  buf[1] = 0xfb; // MPEG1 Layer3
  buf[2] = 0x90; // 128 kbps
  const spans = [
    { start: 0, end: 5, token: { text: 'Hello', normalizedWord: 'hello' } },
    { start: 6, end: 11, token: { text: 'world.', normalizedWord: 'world' } },
  ];
  const res = await store.calibrateWordTimingsForBuffer(buf.buffer, spans, {
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-test',
    ocrModel: '',
    ttsModel: 'FunAudioLLM/CosyVoice2-0.5B',
    ttsVoice: 'alloy',
    ttsStyle: 'natural',
    remoteTtsEnabled: true,
  });
  assert.ok(res && res.durationMs >= 800, 'duration should be parsed from MP3 header');
  assert.equal(res.wordTokens.length, 2);
  assert.ok(res.wordTokens[0].endMs > res.wordTokens[0].startMs);
  assert.ok(res.wordTokens[1].endMs > res.wordTokens[1].startMs);
});

test('syncStudioMedia skips already-recorded synced files with zero hashing and zero network calls', async () => {
  const { outputText } = ts.transpileModule(
    readFileSync('src/core/sync/studioMedia.ts', 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  );
  let digestCalls = 0;
  let prepareCalls = 0;
  let manifestCalls = 0;
  class FakeFile {
    constructor(_dir, name) {
      this.name = name;
      this.uri = 'file:///doc/miraa_studio/media/' + name;
      this.exists = true;
      this.size = 123456;
    }
    async digest() {
      digestCalls += 1;
      return 'a'.repeat(64);
    }
  }
  const mod = {};
  new Function('exports', 'require', outputText)(mod, id => {
    if (id === 'react-native') return { Platform: { OS: 'android' } };
    if (id === 'expo-file-system') {
      return {
        Directory: class { constructor() { this.exists = true; } create() {} },
        File: FakeFile,
        FileMode: { ReadOnly: 'r', ReadWrite: 'rw' },
        Paths: { document: '/doc', cache: '/cache', availableDiskSpace: 1e9 },
      };
    }
    throw Error('Missing stub ' + id);
  });

  const remote = {
    prepare: async () => { prepareCalls += 1; },
    manifest: async () => {
      manifestCalls += 1;
      return JSON.stringify({ size: 123456, sha256: 'a'.repeat(64), chunkBytes: 8 * 1024 * 1024 });
    },
    publish: async () => {},
    existingParts: async () => new Map(),
    read: async () => new ArrayBuffer(0),
    write: async () => {},
  };

  let ledger = {};
  const scope = 'https://dav.jianguoyun.com/dav|user|TanMiraaSync';
  // First sync: verifies once and records receipt in ledger
  const firstMsg = await mod.syncStudioMedia(
    remote,
    ['file:///doc/miraa_studio/media/media_video1.mp4'],
    undefined,
    { ledger, remoteScope: scope, onLedgerChange: next => { ledger = next; } }
  );
  assert.equal(prepareCalls, 1);
  assert.equal(manifestCalls, 1);
  assert.equal(digestCalls, 1);
  assert.equal(ledger['media_video1.mp4'].size, 123456);
  assert.match(firstMsg, /跳过 1 个/);

  // Second sync: hits ledger -> zero prepare, zero manifest, zero SHA-256 hashing!
  const secondMsg = await mod.syncStudioMedia(
    remote,
    ['file:///doc/miraa_studio/media/media_video1.mp4'],
    undefined,
    { ledger, remoteScope: scope, onLedgerChange: next => { ledger = next; } }
  );
  assert.equal(prepareCalls, 1);
  assert.equal(manifestCalls, 1);
  assert.equal(digestCalls, 1);
  assert.match(secondMsg, /跳过 1 个/);

  // Switching remote directory invalidates old ledger receipt automatically
  await mod.syncStudioMedia(
    remote,
    ['file:///doc/miraa_studio/media/media_video1.mp4'],
    undefined,
    { ledger, remoteScope: 'https://dav.jianguoyun.com/dav|user|OtherDir', onLedgerChange: next => { ledger = next; } }
  );
  assert.equal(prepareCalls, 2);
  assert.equal(digestCalls, 2);
});

test('SQLite applies unfamiliar count, preserves it on legacy reviews and clears on mastery', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE word_progress(word_id TEXT PRIMARY KEY,color_tag,in_vocab_notebook,ebbinghaus_stage,next_review_date,total_review_count,wrong_count,spelling_wrong_count,unfamiliar_count,last_studied_at,last_practice_mode,device_id,updated_at)');
  const adapter = {
    getFirstAsync: async (q,args)=>db.prepare(q).get(...args) ?? null,
    runAsync: async (q,args)=>db.prepare(q).run(...args),
  };
  const src = readFileSync('src/core/sync/WebDavSyncEngine.ts','utf8')+'\nexport { mergeWordProgress, emptyStats };';
  const mod = {};
  new Function('exports','require',ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(mod,()=>new Proxy({}, {get:()=>()=>({})}));
  async function apply(updatedAt, payload, expected) {
    await mod.mergeWordProgress(adapter,{recordId:'one',deviceId:'phone',updatedAt,payload},mod.emptyStats());
    assert.equal(db.prepare('SELECT unfamiliar_count FROM word_progress').get().unfamiliar_count,expected);
  }
  await apply(1,{colorTag:'unfamiliar_red',unfamiliarCount:3},3);
  await apply(2,{colorTag:'unfamiliar_red'},3);
  await apply(3,{colorTag:'unfamiliar_red',unfamiliarCount:1},1);
  await apply(4,{colorTag:'mastered_green',unfamiliarCount:3},0);
  db.close();
});
