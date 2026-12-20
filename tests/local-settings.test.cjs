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

test('WebDavSyncEngine syncs unfamiliar_count with independent unfamiliar_updated_at and unions home revealed progress', () => {
  const syncSrc = readFileSync('src/core/sync/WebDavSyncEngine.ts', 'utf8');
  assert.match(syncSrc, /unfamiliar_count = excluded\.unfamiliar_count/);
  assert.match(syncSrc, /unfamiliar_updated_at = excluded\.unfamiliar_updated_at/);
  assert.match(syncSrc, /unfamiliarCount: finalUnfamiliarCount/);
  assert.match(syncSrc, /unfamiliarUpdatedAt: finalUnfamiliarUpdatedAt/);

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
      checkedDates: { '2026-12-15': true },
      dayCheckInDatesByBookId: { book_cet4: { '1': '2026-12-17' } },
      updatedAt: 100,
    },
    {
      revealedByUnitKey: { '2026-12-16:new_list_1': { w2: true, w3: true } },
      checkedUnitIds: { new_list_1: true },
      checkedDates: { '2026-12-16': true, bad_date: true },
      dayCheckInDatesByBookId: { book_cet4: { '1': '2026-12-16', '2': '2026-12-17' }, book_ielts: { '1': '2026-12-14' } },
      updatedAt: 200,
    }
  );
  assert.deepEqual(merged.revealedByUnitKey['2026-12-16:new_list_1'], { w1: true, w2: true, w3: true });
  assert.deepEqual(merged.checkedUnitIds, { new_list_0: true, new_list_1: true });
  assert.deepEqual(merged.checkedDates, { '2026-12-15': true, '2026-12-16': true });
  assert.deepEqual(merged.dayCheckInDatesByBookId, {
    book_cet4: { '1': '2026-12-16', '2': '2026-12-17' },
    book_ielts: { '1': '2026-12-14' },
  });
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
  db.exec('CREATE TABLE word_progress(word_id TEXT PRIMARY KEY,color_tag,in_vocab_notebook,ebbinghaus_stage,next_review_date,total_review_count,wrong_count,spelling_wrong_count,unfamiliar_count,unfamiliar_updated_at INTEGER NOT NULL DEFAULT 0,last_studied_at,last_practice_mode,device_id,updated_at)');
  const adapter = {
    getFirstAsync: async (q,args)=>db.prepare(q).get(...args) ?? null,
    runAsync: async (q,args)=>db.prepare(q).run(...args),
  };
  const src = readFileSync('src/core/sync/WebDavSyncEngine.ts','utf8')+'\nexport { mergeWordProgress, dedupeRecords, emptyStats };';
  const mod = {};
  new Function('exports','require',ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(mod,id=>{
    if (id === '../database/localSettings') return localSettings;
    return new Proxy({}, {get:()=>()=>({})});
  });
  async function apply(updatedAt, payload, expected, deviceId = 'phone', wordId = 'one') {
    await mod.mergeWordProgress(adapter,{tableName:'word_progress',recordId:wordId,deviceId,isDeleted:false,updatedAt,payload},mod.emptyStats());
    assert.equal(db.prepare('SELECT unfamiliar_count FROM word_progress WHERE word_id = ?').get(wordId).unfamiliar_count,expected);
  }
  await apply(1,{colorTag:'unfamiliar_red',unfamiliarCount:3},3);
  await apply(2,{colorTag:'unfamiliar_red'},3);
  await apply(3,{colorTag:'unfamiliar_red',unfamiliarCount:1},1);
  await apply(4,{colorTag:'mastered_green',unfamiliarCount:3},0);
  db.close();
});

test('dual-timestamp merge syncs Phone ① -> Pad (even with newer Pad study), Pad ② -> Phone, decrement/cancel, mastery, and protects against ordinary study overwrite', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const syncSrc = readFileSync('src/core/sync/WebDavSyncEngine.ts', 'utf8') + '\nexport { mergeWordProgress, dedupeRecords, emptyStats };';
  const syncMod = {};
  new Function('exports', 'require', ts.transpileModule(syncSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText)(syncMod, id => {
    if (id === '../database/localSettings') return localSettings;
    return new Proxy({}, { get: () => () => ({}) });
  });

  function makeDb() {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE word_progress(word_id TEXT PRIMARY KEY,color_tag,in_vocab_notebook,ebbinghaus_stage,next_review_date,total_review_count,wrong_count,spelling_wrong_count,unfamiliar_count INTEGER NOT NULL DEFAULT 0,unfamiliar_updated_at INTEGER NOT NULL DEFAULT 0,last_studied_at,last_practice_mode,device_id,updated_at)');
    const adapter = {
      getFirstAsync: async (q, args = []) => db.prepare(q).get(...args) ?? null,
      runAsync: async (q, args = []) => db.prepare(q).run(...args),
    };
    return { db, adapter };
  }

  const pad = makeDb();
  const phone = makeDb();

  // 1. Pad already studied 'grade' at t=2000 (ordinary study, unfamiliar=0, unfamiliar_updated_at=0)
  await syncMod.mergeWordProgress(pad.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PAD',
    isDeleted: false,
    updatedAt: 2000,
    payload: { wordId: 'w_grade', colorTag: 'unlearned', totalReviewCount: 2, unfamiliarCount: 0, unfamiliarUpdatedAt: 0 },
  }, syncMod.emptyStats());

  // Phone (even older v4.0.5 without unfamiliarUpdatedAt) marked 'grade' ① at t=1000 (< 2000!)
  await syncMod.mergeWordProgress(pad.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PHONE',
    isDeleted: false,
    updatedAt: 1000,
    payload: { wordId: 'w_grade', colorTag: 'unfamiliar_red', totalReviewCount: 0, unfamiliarCount: 1 },
  }, syncMod.emptyStats());

  let padRow = pad.db.prepare('SELECT * FROM word_progress WHERE word_id = ?').get('w_grade');
  assert.equal(padRow.unfamiliar_count, 1, 'Pad must display Phone ① even when Pad had newer ordinary study updated_at');
  assert.equal(padRow.unfamiliar_updated_at, 1000);
  assert.equal(padRow.total_review_count, 2, 'Pad keeps its newer study fields');
  assert.equal(padRow.color_tag, 'unfamiliar_red');

  // 2. Pad increments ① -> ② at t=3000 -> Phone syncs to ②
  await syncMod.mergeWordProgress(phone.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PHONE',
    isDeleted: false,
    updatedAt: 1000,
    payload: { wordId: 'w_grade', colorTag: 'unfamiliar_red', unfamiliarCount: 1, unfamiliarUpdatedAt: 1000 },
  }, syncMod.emptyStats());
  await syncMod.mergeWordProgress(phone.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PAD',
    isDeleted: false,
    updatedAt: 3000,
    payload: { wordId: 'w_grade', colorTag: 'unfamiliar_red', unfamiliarCount: 2, unfamiliarUpdatedAt: 3000 },
  }, syncMod.emptyStats());
  let phoneRow = phone.db.prepare('SELECT * FROM word_progress WHERE word_id = ?').get('w_grade');
  assert.equal(phoneRow.unfamiliar_count, 2, 'Phone syncs Pad ②');

  // 3. Pad decrements ② -> ① at t=4000, while Phone does an ordinary flashcard review at t=6000 (keeping stale unfamiliarUpdatedAt=3000)
  await syncMod.mergeWordProgress(pad.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PAD',
    isDeleted: false,
    updatedAt: 4000,
    payload: { wordId: 'w_grade', colorTag: 'unfamiliar_red', totalReviewCount: 2, unfamiliarCount: 1, unfamiliarUpdatedAt: 4000 },
  }, syncMod.emptyStats());
  // Phone sends its ordinary review (updatedAt=6000, unfamiliarCount=2, unfamiliarUpdatedAt=3000) to Pad
  await syncMod.mergeWordProgress(pad.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PHONE',
    isDeleted: false,
    updatedAt: 6000,
    payload: { wordId: 'w_grade', colorTag: 'fuzzy_yellow', totalReviewCount: 5, unfamiliarCount: 2, unfamiliarUpdatedAt: 3000 },
  }, syncMod.emptyStats());
  // Pad sends its decrement (updatedAt=4000, unfamiliarCount=1, unfamiliarUpdatedAt=4000) to Phone (which has updatedAt=6000)
  await syncMod.mergeWordProgress(phone.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PHONE',
    isDeleted: false,
    updatedAt: 6000,
    payload: { wordId: 'w_grade', colorTag: 'fuzzy_yellow', totalReviewCount: 5, unfamiliarCount: 2, unfamiliarUpdatedAt: 3000 },
  }, syncMod.emptyStats());
  await syncMod.mergeWordProgress(phone.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PAD',
    isDeleted: false,
    updatedAt: 4000,
    payload: { wordId: 'w_grade', colorTag: 'unfamiliar_red', totalReviewCount: 2, unfamiliarCount: 1, unfamiliarUpdatedAt: 4000 },
  }, syncMod.emptyStats());

  padRow = pad.db.prepare('SELECT * FROM word_progress WHERE word_id = ?').get('w_grade');
  phoneRow = phone.db.prepare('SELECT * FROM word_progress WHERE word_id = ?').get('w_grade');
  assert.equal(padRow.unfamiliar_count, 1, 'Ordinary study on Phone does not resurrect ② on Pad');
  assert.equal(phoneRow.unfamiliar_count, 1, 'Pad decrement ② -> ① syncs to Phone even with older study updatedAt');
  assert.equal(padRow.total_review_count, 5, 'Both converge on newer study count');
  assert.equal(phoneRow.total_review_count, 5, 'Both converge on newer study count');
  assert.equal(padRow.color_tag, phoneRow.color_tag, 'Both converge on identical color_tag');

  // 4. Cancel mark ① -> 0 at t=7000 (NOT Math.max!)
  await syncMod.mergeWordProgress(phone.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PAD',
    isDeleted: false,
    updatedAt: 7000,
    payload: { wordId: 'w_grade', colorTag: 'fuzzy_yellow', totalReviewCount: 5, unfamiliarCount: 0, unfamiliarUpdatedAt: 7000 },
  }, syncMod.emptyStats());
  phoneRow = phone.db.prepare('SELECT * FROM word_progress WHERE word_id = ?').get('w_grade');
  assert.equal(phoneRow.unfamiliar_count, 0, 'Canceling mark ① -> 0 syncs cleanly');
  assert.equal(phoneRow.unfamiliar_updated_at, 7000);

  // 5. Mark mastered clears unfamiliarity to 0 and syncs across devices
  await syncMod.mergeWordProgress(pad.adapter, {
    tableName: 'word_progress',
    recordId: 'w_grade',
    deviceId: 'dev_PHONE',
    isDeleted: false,
    updatedAt: 8000,
    payload: { wordId: 'w_grade', colorTag: 'mastered_green', unfamiliarCount: 0, unfamiliarUpdatedAt: 8000 },
  }, syncMod.emptyStats());
  padRow = pad.db.prepare('SELECT * FROM word_progress WHERE word_id = ?').get('w_grade');
  assert.equal(padRow.color_tag, 'mastered_green');
  assert.equal(padRow.unfamiliar_count, 0);

  // 6. dedupeRecords merges study domain and unfamiliar domain independently inside a single batch
  const deduped = syncMod.dedupeRecords([
    {
      tableName: 'word_progress',
      recordId: 'w_batch',
      deviceId: 'dev_PAD',
      isDeleted: false,
      updatedAt: 4000,
      payload: { wordId: 'w_batch', colorTag: 'unfamiliar_red', totalReviewCount: 1, unfamiliarCount: 1, unfamiliarUpdatedAt: 4500 },
    },
    {
      tableName: 'word_progress',
      recordId: 'w_batch',
      deviceId: 'dev_PHONE',
      isDeleted: false,
      updatedAt: 5000,
      payload: { wordId: 'w_batch', colorTag: 'fuzzy_yellow', totalReviewCount: 4, unfamiliarCount: 2, unfamiliarUpdatedAt: 3000 },
    },
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].payload.totalReviewCount, 4);
  assert.equal(deduped[0].payload.unfamiliarCount, 1);
  assert.equal(deduped[0].payload.unfamiliarUpdatedAt, 4500);

  pad.db.close();
  phone.db.close();
});

test('upsertWordProgress always stamps local deviceId into sync_oplog and advances unfamiliarUpdatedAt monotonically even under clock skew', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE word_progress(
      word_id TEXT PRIMARY KEY,
      color_tag TEXT NOT NULL,
      in_vocab_notebook INTEGER NOT NULL,
      ebbinghaus_stage INTEGER NOT NULL,
      next_review_date TEXT,
      total_review_count INTEGER NOT NULL,
      wrong_count INTEGER NOT NULL,
      spelling_wrong_count INTEGER NOT NULL,
      unfamiliar_count INTEGER NOT NULL DEFAULT 0,
      unfamiliar_updated_at INTEGER NOT NULL DEFAULT 0,
      last_studied_at INTEGER NOT NULL,
      last_practice_mode TEXT,
      device_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE sync_oplog(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      is_deleted INTEGER NOT NULL,
      device_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  // Seed row originating from Phone whose clock is 60s ahead of Pad
  const phoneFutureTs = 2000000;
  db.prepare(
    'INSERT INTO word_progress VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run('w_research', 'unfamiliar_red', 0, 0, null, 0, 1, 0, 1, phoneFutureTs, phoneFutureTs, null, 'dev_PHONE', phoneFutureTs);

  let fakeNow = 1940000; // Pad clock lags Phone by 60s
  const txn = {
    getFirstAsync: async (q, args = []) => db.prepare(q).get(...args) ?? null,
    getAllAsync: async (q, args = []) => db.prepare(q).all(...args),
    runAsync: async (q, args = []) => db.prepare(q).run(...args),
  };
  const repo = load('repositories', {
    './schema': {
      CORE_PLUGIN_ID: '__core__',
      initDatabase: async () => txn,
      getDeviceId: async () => 'dev_PAD',
      nowMs: () => fakeNow,
      parseJsonArray: v => JSON.parse(v),
      toJsonString: v => JSON.stringify(v),
      withExclusiveTransaction: fn => fn(txn),
      appendSyncOp: async (t, entry) => {
        await t.runAsync(
          'INSERT INTO sync_oplog (table_name, record_id, payload_json, is_deleted, device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          [entry.tableName, entry.recordId, JSON.stringify(entry.payload), entry.isDeleted ? 1 : 0, entry.deviceId, entry.updatedAt]
        );
      },
    },
  });

  // 1. Pad increments ① -> ② on row that originally had device_id = 'dev_PHONE'
  const inc = await repo.adjustWordUnfamiliarCount('w_research', 1);
  assert.equal(inc.deviceId, 'dev_PAD', 'Must adopt local deviceId instead of keeping dev_PHONE');
  assert.equal(inc.unfamiliarCount, 2);
  assert.ok(inc.unfamiliarUpdatedAt > phoneFutureTs, 'Must advance monotonically past Phone clock skew');

  const oplog1 = db.prepare('SELECT * FROM sync_oplog ORDER BY seq DESC LIMIT 1').get();
  assert.equal(oplog1.device_id, 'dev_PAD', 'sync_oplog must carry local device_id so Pad uploads it');
  const payload1 = JSON.parse(oplog1.payload_json);
  assert.equal(payload1.unfamiliarCount, 2);
  assert.equal(payload1.unfamiliarUpdatedAt, inc.unfamiliarUpdatedAt);

  // 2. Ordinary study update (same unfamiliarCount=2) does NOT bump unfamiliarUpdatedAt
  fakeNow = 2005000;
  const ordinary = await repo.upsertWordProgress({
    ...inc,
    totalReviewCount: 3,
    colorTag: 'fuzzy_yellow',
  });
  assert.equal(ordinary.unfamiliarCount, 2);
  assert.equal(ordinary.unfamiliarUpdatedAt, inc.unfamiliarUpdatedAt, 'Ordinary study must NOT touch unfamiliarUpdatedAt');
  assert.ok(ordinary.updatedAt >= 2005000);

  // 3. Decrement ② -> ① -> 0 advances unfamiliarUpdatedAt each time
  const dec1 = await repo.adjustWordUnfamiliarCount('w_research', -1);
  assert.equal(dec1.unfamiliarCount, 1);
  assert.ok(dec1.unfamiliarUpdatedAt > inc.unfamiliarUpdatedAt);

  const dec0 = await repo.adjustWordUnfamiliarCount('w_research', -1);
  assert.equal(dec0.unfamiliarCount, 0);
  assert.ok(dec0.unfamiliarUpdatedAt > dec1.unfamiliarUpdatedAt);

  db.close();
});

test('EbbinghausScheduler.applyFeedbackToProgress preserves unfamiliarCount & unfamiliarUpdatedAt on normal review and clears on mastered_green', () => {
  const { outputText } = ts.transpileModule(
    readFileSync('src/core/scheduler/EbbinghausScheduler.ts', 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  );
  const sched = {};
  new Function('exports', 'require', outputText)(sched, () => ({}));

  const base = {
    wordId: 'w_test',
    colorTag: 'unfamiliar_red',
    inVocabNotebook: false,
    ebbinghausStage: 1,
    nextReviewDate: '2026-12-17',
    totalReviewCount: 1,
    wrongCount: 1,
    spellingWrongCount: 0,
    unfamiliarCount: 2,
    unfamiliarUpdatedAt: 123456,
    lastStudiedAt: 123456,
    deviceId: 'dev_PHONE',
    updatedAt: 123456,
  };

  const reviewed = sched.applyFeedbackToProgress(base, 'w_test', 'fuzzy', '2026-12-16', 'dev_PAD', 'flashcard', 200000);
  assert.equal(reviewed.deviceId, 'dev_PAD', 'Uses current deviceId');
  assert.equal(reviewed.unfamiliarCount, 2, 'Preserves unfamiliarCount on normal review');
  assert.equal(reviewed.unfamiliarUpdatedAt, 123456, 'Preserves unfamiliarUpdatedAt on normal review');

  const mastered = sched.applyFeedbackToProgress(reviewed, 'w_test', 'mastered', '2026-12-16', 'dev_PAD', 'flashcard', 300000);
  assert.equal(mastered.colorTag, 'mastered_green');
  assert.equal(mastered.unfamiliarCount, 0);
  assert.ok(mastered.unfamiliarUpdatedAt >= 300000);
});

test('markStudyListFirstStudied persists first_studied_date to sync_oplog idempotently and Home decouples mask state from studied progress', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE study_lists(
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      list_index INTEGER NOT NULL,
      title TEXT NOT NULL,
      word_ids TEXT NOT NULL,
      first_studied_date TEXT,
      completed_review_stages TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE sync_oplog(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      is_deleted INTEGER NOT NULL,
      device_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  db.prepare('INSERT INTO study_lists VALUES (?,?,?,?,?,?,?,?)').run(
    'cet4_list_1',
    'book_cet4',
    1,
    'List 1',
    '["w1","w2"]',
    null,
    '[]',
    1000
  );

  const txn = {
    getFirstAsync: async (q, args = []) => db.prepare(q).get(...args) ?? null,
    getAllAsync: async (q, args = []) => db.prepare(q).all(...args),
    runAsync: async (q, args = []) => db.prepare(q).run(...args),
  };
  const repo = load('repositories', {
    './schema': {
      CORE_PLUGIN_ID: '__core__',
      initDatabase: async () => txn,
      getDeviceId: async () => 'dev_PHONE',
      nowMs: () => 5000,
      parseJsonArray: v => JSON.parse(v),
      toJsonString: v => JSON.stringify(v),
      withExclusiveTransaction: fn => fn(txn),
      appendSyncOp: async (t, entry) => {
        await t.runAsync(
          'INSERT INTO sync_oplog (table_name, record_id, payload_json, is_deleted, device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          [entry.tableName, entry.recordId, JSON.stringify(entry.payload), entry.isDeleted ? 1 : 0, entry.deviceId, entry.updatedAt]
        );
      },
    },
  });

  const first = await repo.markStudyListFirstStudied('cet4_list_1', '2026-12-16');
  assert.equal(first.firstStudiedDate, '2026-12-16');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sync_oplog').get().c, 1);
  const op = db.prepare('SELECT * FROM sync_oplog LIMIT 1').get();
  assert.equal(op.table_name, 'study_lists');
  assert.equal(op.device_id, 'dev_PHONE');
  assert.equal(JSON.parse(op.payload_json).firstStudiedDate, '2026-12-16');

  // Repeat call is idempotent (preserves original date, does not duplicate oplog)
  const second = await repo.markStudyListFirstStudied('cet4_list_1', '2026-12-17');
  assert.equal(second.firstStudiedDate, '2026-12-16');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM sync_oplog').get().c, 1);

  db.close();

  const homeSrc = readFileSync('app/(tabs)/index.tsx', 'utf8');
  assert.match(homeSrc, /isRevealed:\s*Boolean\(unmaskedIds\[item\.word\.id\]\)/);
  assert.match(homeSrc, /isRevealed=\{rowDisplay\.isRevealed\}/);
  assert.match(homeSrc, /await completeStudyUnit\(/);
  assert.ok(
    homeSrc.indexOf('await completeStudyUnit(') < homeSrc.indexOf("await eventBus.emit('session:finished'"),
    'Check-in must atomically commit plan facts + study_lists + home snapshot via completeStudyUnit before emitting session:finished'
  );
});

test('bookPlanCalendar records date only after full day check-in, lands on Day 2 today, and auto-advances without cross-book pollution', () => {
  const schedMod = {};
  new Function(
    'exports',
    'require',
    ts.transpileModule(readFileSync('src/core/scheduler/EbbinghausScheduler.ts', 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
  )(schedMod, () => ({}));

  const calMod = {};
  new Function(
    'exports',
    'require',
    ts.transpileModule(readFileSync('src/core/scheduler/bookPlanCalendar.ts', 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
  )(calMod, id => {
    if (id === './EbbinghausScheduler') return schedMod;
    throw Error('Missing stub ' + id);
  });

  const lists = [
    { id: 'cet4_l1', bookId: 'cet4', listIndex: 1, title: 'List 1', wordIds: ['w1', 'w2'], completedReviewStages: [], updatedAt: 100 },
    { id: 'cet4_l2', bookId: 'cet4', listIndex: 2, title: 'List 2', wordIds: ['w3', 'w4'], completedReviewStages: [], updatedAt: 100 },
    { id: 'cet4_l3', bookId: 'cet4', listIndex: 3, title: 'List 3', wordIds: ['w5', 'w6'], completedReviewStages: [], updatedAt: 100 },
  ];
  const intervals = [1, 2, 3, 4];

  // 1. Day 1 checked in on Dec 16; Day 2 has List 2 checked in but List 1 (1天后) NOT checked in yet -> only Day 1 has a date!
  const resolved = calMod.resolveBookCompletedDayDates({
    lists,
    reviewIntervals: intervals,
    savedCompletedDayDates: null,
    checkedUnitIds: { new_cet4_l1: true, new_cet4_l2: true },
    revealedByUnitKey: {
      '2026-12-16:new_cet4_l1': { w1: true, w2: true },
      '2026-12-18:new_cet4_l2': { w3: true, w4: true },
    },
    todayKey: '2026-12-17',
  });
  assert.deepEqual(resolved.completedDayDates, { '1': '2026-12-16' });
  assert.equal(resolved.completedDayDates['2'], undefined, 'Unfinished Day 2 must NOT display a check-in date');
  assert.equal(resolved.shouldPersist, true);

  // 2. Today (2026-12-17) lands strictly on Day 2 (idx=1: List 2 + List 1 1天后), NEVER Day 3!
  assert.equal(calMod.computeAutoActiveDayIndex(resolved.completedDayDates, '2026-12-17', 20), 1);

  // 3. Completing both List 2 and List 1 (1天后) completes Day 2 -> stays on Day 2 today, auto-advances to Day 3 tomorrow!
  assert.equal(calMod.isDayFullyCheckedIn(lists, intervals, 1, { new_cet4_l2: true }), false);
  assert.equal(calMod.isDayFullyCheckedIn(lists, intervals, 1, { new_cet4_l2: true, rev_cet4_l1_s0: true }), true);
  const afterDay2 = { '1': '2026-12-16', '2': '2026-12-17' };
  assert.equal(calMod.computeAutoActiveDayIndex(afterDay2, '2026-12-17', 20), 1, 'Stays on Day 2 on the same day it was completed');
  assert.equal(calMod.computeAutoActiveDayIndex(afterDay2, '2026-12-18', 20), 2, 'Auto-advances to Day 3 next morning');
  assert.equal(calMod.computeAutoActiveDayIndex(afterDay2, '2026-12-23', 20), 2, 'Does not skip Day 3 even after a 5-day break');

  // 3b. Even if Day 2 had an accidental 2026-12-16 key AND a 2026-12-17/2026-12-18 key, Day 2 infers LATEST (2026-12-17) and stays on Day 2 today!
  const bothDone = calMod.resolveBookCompletedDayDates({
    lists,
    reviewIntervals: intervals,
    savedCompletedDayDates: null,
    checkedUnitIds: { new_cet4_l1: true, new_cet4_l2: true, rev_cet4_l1_s0: true },
    revealedByUnitKey: {
      '2026-12-16:new_cet4_l1': { w1: true, w2: true },
      '2026-12-16:new_cet4_l2': { w3: true, w4: true },
      '2026-12-17:new_cet4_l2': { w3: true, w4: true },
      '2026-12-16:rev_cet4_l1_s0': { w1: true, w2: true },
    },
    todayKey: '2026-12-17',
  });
  assert.deepEqual(bothDone.completedDayDates, { '1': '2026-12-16', '2': '2026-12-17' });
  assert.equal(calMod.computeAutoActiveDayIndex(bothDone.completedDayDates, '2026-12-17', 20), 1, 'Stays on Day 2 today');
  assert.equal(calMod.computeAutoActiveDayIndex(bothDone.completedDayDates, '2026-12-18', 20), 2, 'Advances to Day 3 tomorrow');

  // 4. Preserves Day 2 revealed words regardless of legacy date prefix
  const preserved = calMod.collectRevealedForUnit(
    { '2026-12-18:new_cet4_l2': { w3: true, w4: true } },
    '2026-12-17:new_cet4_l2',
    'new_cet4_l2'
  );
  assert.deepEqual(preserved, { w3: true, w4: true });
});
