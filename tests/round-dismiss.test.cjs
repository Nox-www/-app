// Run with: node --test tests/round-dismiss.test.cjs
// Covers 「本轮移除」persistence, auto-recovery on next review unit, Group Lock & Starred Group linkage,
// WebDAV cross-device LWW sync, and UI/interaction invariants.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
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

const localSettings = loadTs('src/core/database/localSettings.ts', {});
const groupLock = loadTs('src/features/core-study/groupLock.ts', {});
const schedMod = loadTs('src/core/scheduler/EbbinghausScheduler.ts', {});
const flexMod = loadTs('src/core/scheduler/flexiblePlan.ts', {
  './EbbinghausScheduler': schedMod,
});

function makeIds(n) {
  return Array.from({ length: n }, (_, i) => `w${i + 1}`);
}

function createSqliteSyncEnv(deviceId) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE word_books(id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, total_words INTEGER NOT NULL, words_per_list INTEGER NOT NULL, is_shuffle INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE words(id TEXT PRIMARY KEY, spelling TEXT NOT NULL, spelling_key TEXT NOT NULL, phonetic_us TEXT, phonetic_uk TEXT, meanings TEXT NOT NULL, syllables TEXT, root_affix TEXT, tags TEXT, updated_at INTEGER NOT NULL);
    CREATE TABLE study_lists(id TEXT PRIMARY KEY, book_id TEXT NOT NULL, list_index INTEGER NOT NULL, title TEXT NOT NULL, word_ids TEXT NOT NULL, first_studied_date TEXT, completed_review_stages TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL);
    CREATE TABLE word_progress(word_id TEXT PRIMARY KEY, color_tag TEXT NOT NULL DEFAULT 'unlearned', in_vocab_notebook INTEGER NOT NULL DEFAULT 0, ebbinghaus_stage INTEGER NOT NULL DEFAULT 0, next_review_date TEXT, total_review_count INTEGER NOT NULL DEFAULT 0, wrong_count INTEGER NOT NULL DEFAULT 0, spelling_wrong_count INTEGER NOT NULL DEFAULT 0, last_studied_at INTEGER NOT NULL DEFAULT 0, last_practice_mode TEXT, device_id TEXT NOT NULL, updated_at INTEGER NOT NULL, unfamiliar_count INTEGER NOT NULL DEFAULT 0, unfamiliar_updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE extra_scheduled_words(id TEXT PRIMARY KEY, word_id TEXT NOT NULL, target_date TEXT NOT NULL, source TEXT NOT NULL, context_sentence TEXT, context_translation TEXT, is_consumed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE plugin_kv(plugin_id TEXT NOT NULL, key TEXT NOT NULL, json_value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (plugin_id, key));
    CREATE TABLE sync_oplog(seq INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL, record_id TEXT NOT NULL, payload_json TEXT NOT NULL, is_deleted INTEGER NOT NULL, device_id TEXT NOT NULL, updated_at INTEGER NOT NULL);
  `);

  const asyncDb = {
    getAllAsync: async (sql, params = []) => db.prepare(sql).all(...params),
    getFirstAsync: async (sql, params = []) => db.prepare(sql).get(...params) ?? null,
    runAsync: async (sql, params = []) => db.prepare(sql).run(...params),
  };

  let clock = 1_750_000_000_000;
  const schemaStub = {
    initDatabase: async () => asyncDb,
    withExclusiveTransaction: async (fn) => fn(asyncDb),
    getDeviceId: async () => deviceId,
    nowMs: () => ++clock,
    toJsonString: (v) => JSON.stringify(v),
    parseJsonValue: (raw) => {
      if (typeof raw !== 'string' || raw.length === 0) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },
    appendSyncOp: async (_db, entry) => {
      db.prepare(
        'INSERT INTO sync_oplog (table_name, record_id, payload_json, is_deleted, device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?);'
      ).run(
        entry.tableName,
        entry.recordId,
        JSON.stringify(entry.payload),
        entry.isDeleted ? 1 : 0,
        entry.deviceId,
        entry.updatedAt
      );
    },
  };

  const kvMod = loadTs('src/core/database/PluginKVStore.ts', { './schema': schemaStub });
  const repoMod = loadTs('src/core/database/repositories.ts', { './schema': schemaStub });
  const noop = () => ({});
  const syncMod = loadTs('src/core/sync/WebDavSyncEngine.ts', {
    './studioMedia': {
      STUDIO_PLUGIN: 'ext-miraa-studio',
      mergedStudioEpisode: noop,
      refreshStudioIndex: noop,
      syncStudioMedia: noop,
    },
    '../database/localSettings': localSettings,
    '../database/PluginKVStore': kvMod,
    '../database/repositories': repoMod,
    '../database/schema': schemaStub,
    '../scheduler/flexiblePlan': flexMod,
    '../event-bus/EventBus': { eventBus: { on: () => noop, emit: async () => {} } },
    '@core/database/userCenterRepository': {
      loadLocalDeviceProfile: noop,
      saveCachedLinkedDevices: noop,
    },
    'expo-constants': { default: { expoConfig: { version: '4.2.1' } } },
    'react-native': { Platform: { OS: 'android' } },
    'expo-document-picker': {},
    'expo-file-system': { File: function () {}, Paths: { cache: '' } },
    'expo-sharing': {},
  });

  return { db, asyncDb, kvMod, syncMod };
}

test('roundDismissed persists across restarts, isolates per (bookId, unitId), auto-recovers on next scheduled review, and restores only trainable words', async () => {
  const kv = new Map();
  const roundMod = loadTs('src/core/database/roundDismissed.ts', {
    './PluginKVStore': {
      PluginKVStore: {
        get: async (p, k) => kv.get(`${p}::${k}`) ?? null,
        set: async (p, k, v) => {
          kv.set(`${p}::${k}`, JSON.parse(JSON.stringify(v)));
        },
      },
    },
  });

  const scopeNew = roundMod.buildRoundScopeKey('book_cet4', flexMod.newUnitId('list_3'));
  const scopeRev0 = roundMod.buildRoundScopeKey('book_cet4', flexMod.reviewUnitId('list_3', 0));
  const scopeRev1 = roundMod.buildRoundScopeKey('book_cet4', flexMod.reviewUnitId('list_3', 1));
  const scopeOtherBook = roundMod.buildRoundScopeKey('book_cet6', flexMod.newUnitId('list_3'));

  assert.notEqual(scopeNew, scopeRev0);
  assert.notEqual(scopeRev0, scopeRev1);
  assert.notEqual(scopeNew, scopeOtherBook);

  await roundMod.setWordRoundDismissed(scopeNew, 'w1', true, 1000);
  await roundMod.setWordRoundDismissed(scopeNew, 'w2', true, 1100);
  await roundMod.setWordRoundDismissed(scopeNew, 'w3', true, 1200);

  // Cold restart (clear memory cache): state persists
  roundMod.clearRoundDismissedMemoryCache();
  assert.deepEqual(await roundMod.loadRoundDismissedMap(scopeNew, true), {
    w1: true,
    w2: true,
    w3: true,
  });

  // Next scheduled review of List 3 (1天后 / 2天后) automatically recovers all words
  assert.deepEqual(await roundMod.loadRoundDismissedMap(scopeRev0, true), {});
  assert.deepEqual(await roundMod.loadRoundDismissedMap(scopeRev1, true), {});
  // Other book isolated
  assert.deepEqual(await roundMod.loadRoundDismissedMap(scopeOtherBook, true), {});

  // Restore current round with only trainable words (w2 was later mastered via 熟·移除 and excluded from trainable list)
  const restoreRes = await roundMod.restoreAllInRoundScope(scopeNew, ['w1', 'w3', 'w4'], 2000);
  assert.equal(restoreRes.restoredCount, 2);
  roundMod.clearRoundDismissedMemoryCache();
  const afterRestore = await roundMod.loadRoundDismissedMap(scopeNew, true);
  assert.equal(afterRestore.w1, undefined);
  assert.equal(afterRestore.w3, undefined);
  assert.equal(afterRestore.w2, true); // untouched because w2 wasn't in trainable words
});

test('Group Lock partitions ONLY remaining visible words (40 - 10 dismissed = 30 -> 3 groups of 10), preserves round-dismiss & order on unlock, and keeps starred words protected', () => {
  const trainable40 = makeIds(40);
  const dismissedMap = {};
  for (let i = 1; i <= 10; i += 1) dismissedMap[`w${i}`] = true;

  // Starred words (w15, w28) cannot be round-dismissed and always remain visible
  const starredMap = { w15: true, w28: true };

  // Remaining visible = 30 words (w11..w40); any starred word is always visible even if a legacy dismissed flag exists
  const visible30 = trainable40.filter((id) => Boolean(starredMap[id]) || !dismissedMap[id]);
  assert.equal(visible30.length, 30);

  const preview = groupLock.formatGroupPartitionPreview(visible30.length, 10);
  assert.equal(preview.groupCount, 3);
  assert.deepEqual(preview.sizes, [10, 10, 10]);

  const locked = groupLock.createLockedUnitState(visible30, 10, starredMap, undefined, 1000);
  assert.equal(locked.groups.length, 3);
  assert.deepEqual(locked.groups[0].wordIds, makeIds(20).slice(10));
  assert.deepEqual(locked.groups[1].wordIds, makeIds(30).slice(20));
  assert.deepEqual(locked.groups[2].wordIds, makeIds(40).slice(30));
  assert.deepEqual(locked.starredGroup.orderedWordIds, ['w15', 'w28']);

  // Legacy dismissed entry for a newly starred word still surfaces in visible list
  const visibleWithNewlyStarredW3 = trainable40.filter(
    (id) => Boolean({ ...starredMap, w3: true }[id]) || !dismissedMap[id]
  );
  assert.ok(visibleWithNewlyStarredW3.includes('w3'));

  // Shuffle group 1, then unlock -> preserves exact order of visible 30 and never alters dismissedMap
  const shuffled = groupLock.shuffleWithinGroup(locked, 'g1', () => 0.3, 2000);
  const { nextState, preservedWordOrder } = groupLock.unlockUnitState(shuffled, 3000);
  assert.equal(nextState.locked, false);
  assert.equal(preservedWordOrder.length, 30);
  assert.deepEqual(preservedWordOrder.slice(0, 10), shuffled.groups[0].wordIds);
  assert.equal(Object.keys(dismissedMap).length, 10);
});

test('WebDAV sync merges round_dismissed_v1 per-(scope, word) LWW across devices with idempotence and is sync-eligible', async () => {
  assert.equal(localSettings.isLocalSetting('core-study', 'round_dismissed_v1'), false);
  assert.equal(localSettings.isDeviceOnly('core-study', 'round_dismissed_v1'), false);

  const phone = createSqliteSyncEnv('dev-phone');
  const pad = createSqliteSyncEnv('dev-pad');

  const scope = 'book_cet4::new_list_3';
  const phoneSnap = {
    byScopeKey: {
      [scope]: {
        entries: {
          w1: { dismissed: true, updatedAt: 1000 },
          w2: { dismissed: true, updatedAt: 1500 },
        },
        updatedAt: 1500,
      },
    },
    updatedAt: 1500,
  };
  const padSnap = {
    byScopeKey: {
      [scope]: {
        entries: {
          w1: { dismissed: false, updatedAt: 2000 }, // Pad restored w1 later
          w3: { dismissed: true, updatedAt: 1800 }, // Pad dismissed w3
        },
        updatedAt: 2000,
      },
    },
    updatedAt: 2000,
  };

  // Pure merge is commutative
  const m1 = phone.syncMod.mergeRoundDismissedSnapshot(phoneSnap, padSnap);
  const m2 = phone.syncMod.mergeRoundDismissedSnapshot(padSnap, phoneSnap);
  assert.deepEqual(m1, m2);
  assert.equal(m1.byScopeKey[scope].entries.w1.dismissed, false);
  assert.equal(m1.byScopeKey[scope].entries.w2.dismissed, true);
  assert.equal(m1.byScopeKey[scope].entries.w3.dismissed, true);

  // Full SQLite mergePluginKv & dedupeRecords round-trip
  await phone.kvMod.PluginKVStore.set('core-study', 'round_dismissed_v1', phoneSnap);
  const incomingRec = {
    tableName: 'plugin_kv',
    recordId: 'core-study::round_dismissed_v1',
    payload: {
      pluginId: 'core-study',
      key: 'round_dismissed_v1',
      value: padSnap,
    },
    isDeleted: false,
    deviceId: 'dev-pad',
    updatedAt: 2000,
  };
  assert.equal(phone.syncMod.shouldSyncRecord(incomingRec), true);

  const stats1 = { applied: 0, created: 0, updated: 0, deleted: 0, skipped: 0, byTable: {} };
  await phone.syncMod.mergeOneRecord(phone.asyncDb, incomingRec, stats1);
  assert.equal(stats1.applied, 1);

  const stored = await phone.kvMod.PluginKVStore.get('core-study', 'round_dismissed_v1');
  assert.equal(stored.byScopeKey[scope].entries.w1.dismissed, false);
  assert.equal(stored.byScopeKey[scope].entries.w2.dismissed, true);
  assert.equal(stored.byScopeKey[scope].entries.w3.dismissed, true);

  // Repeat sync of same record is zero-write idempotent
  const stats2 = { applied: 0, created: 0, updated: 0, deleted: 0, skipped: 0, byTable: {} };
  await phone.syncMod.mergeOneRecord(phone.asyncDb, incomingRec, stats2);
  assert.equal(stats2.applied, 0);
  assert.equal(stats2.skipped, 1);

  // dedupeRecords merges two concurrent snapshots instead of dropping older device's word
  const deduped = phone.syncMod.dedupeRecords([
    {
      ...incomingRec,
      deviceId: 'dev-phone',
      updatedAt: 1500,
      payload: { pluginId: 'core-study', key: 'round_dismissed_v1', value: phoneSnap },
    },
    incomingRec,
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].payload.value.byScopeKey[scope].entries.w2.dismissed, true);
  assert.equal(deduped[0].payload.value.byScopeKey[scope].entries.w1.dismissed, false);
  assert.equal(deduped[0].payload.value.byScopeKey[scope].entries.w3.dismissed, true);
});

test('UI & interaction invariants in TantanWordRow.tsx and app/(tabs)/index.tsx match specification', () => {
  const rowSrc = readFileSync('src/features/core-study/components/TantanWordRow.tsx', 'utf8');
  const homeSrc = readFileSync('app/(tabs)/index.tsx', 'utf8');

  // 1. Exact confirmation copy for both remove operations
  assert.ok(rowSrc.includes("'是否从本轮移除？'"));
  assert.ok(rowSrc.includes("'该单词将在本轮训练中隐藏，下次计划复习时自动恢复。'"));
  assert.ok(rowSrc.includes("'是否标记为熟词并移除？'"));
  assert.ok(rowSrc.includes("'该单词将被标记为熟词，退出常规复习，后续按照熟词回归设置参与复习。'"));
  assert.ok(rowSrc.includes("text: '确认移除'"));

  // 2. Left-to-right button order: 本轮移除 appears BEFORE 熟·移除 (熟·移除 always rightmost)
  const roundBtnPos = rowSrc.indexOf('accessibilityLabel="本轮移除"');
  const masterBtnPos = rowSrc.indexOf('accessibilityLabel="熟·移除"');
  assert.ok(roundBtnPos > 0 && masterBtnPos > roundBtnPos, '本轮移除 must precede 熟·移除');

  // 3. PanResponder NEVER invokes triggerMasterSlideOut (熟·移除 is strictly tap-only)
  const panStart = rowSrc.indexOf('PanResponder.create({');
  const panEnd = rowSrc.indexOf('const outerAnimStyle', panStart);
  const panSlice = rowSrc.slice(panStart, panEnd);
  assert.ok(panSlice.includes('triggerRoundDismiss'), 'Deep left-swipe triggers round dismiss confirmation');
  assert.ok(!panSlice.includes('triggerMasterSlideOut'), 'Swipe must NEVER trigger mastered removal');

  // 4. Group Lock, Starred Group, and any Starred word disable round dismiss
  assert.ok(
    rowSrc.includes("const canRoundDismiss = allowRoundDismiss && !starred && typeof onRoundDismiss === 'function';"),
    'TantanWordRow must block round dismiss for starred words'
  );
  assert.ok(homeSrc.includes('!starredMap[item.word.id]'), 'Home must pass allowRoundDismiss=false for starred words');
  assert.ok(homeSrc.includes('if (!scope || starredMapRef.current[word.id]) return;'), 'handleRoundDismiss must guard against starred words');

  // 5. Remaining count shown only when unlocked & 0/X renders ONLY 恢复本组 / 闪卡 / 测验 without 本轮完成
  assert.ok(homeSrc.includes('{roundRemainingCount}/{totalCount}'));
  assert.ok(homeSrc.includes('accessibilityLabel="恢复本组"'));
  assert.ok(homeSrc.includes('accessibilityLabel="闪卡"'));
  assert.ok(homeSrc.includes('accessibilityLabel="测验"'));
  assert.ok(!homeSrc.includes('本轮完成'), 'Must NOT display extra 本轮完成 banner/popup');
});
