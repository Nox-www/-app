// Run with: node --test tests/plan-sync.test.cjs
// Covers P09, P10, P11, blank-device snapshot restore, repeat-sync zero-write idempotence, and local-only Walkman exclusion.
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

const schedMod = loadTs('src/core/scheduler/EbbinghausScheduler.ts', {});
const calMod = loadTs('src/core/scheduler/bookPlanCalendar.ts', {
  './EbbinghausScheduler': schedMod,
});
const flexMod = loadTs('src/core/scheduler/flexiblePlan.ts', {
  './EbbinghausScheduler': schedMod,
});
const localSettingsMod = loadTs('src/core/database/localSettings.ts', {});

function makeLists(bookId, count, wordsPerList = 20) {
  const lists = [];
  for (let i = 1; i <= count; i += 1) {
    const wordIds = [];
    for (let w = 1; w <= wordsPerList; w += 1) {
      wordIds.push(`${bookId}_l${i}_w${w}`);
    }
    lists.push({
      id: `${bookId}_list_${i}`,
      bookId,
      listIndex: i,
      title: `List ${i}`,
      wordIds,
      completedReviewStages: [],
      updatedAt: 1000,
    });
  }
  return lists;
}

function createDevice(deviceId, initialClock = 1_760_000_000_000) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE word_books(
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      total_words INTEGER NOT NULL DEFAULT 0,
      words_per_list INTEGER NOT NULL DEFAULT 20,
      is_shuffle INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE words(
      id TEXT PRIMARY KEY,
      spelling TEXT NOT NULL,
      spelling_key TEXT NOT NULL,
      phonetic_us TEXT,
      phonetic_uk TEXT,
      meanings TEXT NOT NULL DEFAULT '[]',
      syllables TEXT,
      root_affix TEXT,
      tags TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE study_lists(
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      list_index INTEGER NOT NULL,
      title TEXT NOT NULL,
      word_ids TEXT NOT NULL,
      first_studied_date TEXT,
      completed_review_stages TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE word_progress(
      word_id TEXT PRIMARY KEY,
      color_tag TEXT NOT NULL DEFAULT 'unlearned',
      in_vocab_notebook INTEGER NOT NULL DEFAULT 0,
      ebbinghaus_stage INTEGER NOT NULL DEFAULT 0,
      next_review_date TEXT,
      total_review_count INTEGER NOT NULL DEFAULT 0,
      wrong_count INTEGER NOT NULL DEFAULT 0,
      spelling_wrong_count INTEGER NOT NULL DEFAULT 0,
      last_studied_at INTEGER NOT NULL DEFAULT 0,
      last_practice_mode TEXT,
      device_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      unfamiliar_count INTEGER NOT NULL DEFAULT 0,
      unfamiliar_updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE extra_scheduled_words(
      id TEXT PRIMARY KEY,
      word_id TEXT NOT NULL,
      target_date TEXT NOT NULL,
      source TEXT NOT NULL,
      context_sentence TEXT,
      context_translation TEXT,
      is_consumed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE plugin_kv(
      plugin_id TEXT NOT NULL,
      key TEXT NOT NULL,
      json_value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (plugin_id, key)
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

  let clock = initialClock;
  let lastPushedSeq = 0;

  const adapter = {
    getFirstAsync: async (sql, args = []) => db.prepare(sql).get(...args) ?? null,
    getAllAsync: async (sql, args = []) => db.prepare(sql).all(...args),
    runAsync: async (sql, args = []) => db.prepare(sql).run(...args),
  };

  const schemaStub = {
    CORE_PLUGIN_ID: '__core__',
    initDatabase: async () => adapter,
    getDeviceId: async () => deviceId,
    nowMs: () => {
      clock += 10;
      return clock;
    },
    parseJsonArray: (v) => (v ? JSON.parse(v) : []),
    parseJsonValue: (v) => {
      if (!v) return null;
      try {
        return JSON.parse(v);
      } catch {
        return null;
      }
    },
    toJsonString: (v) => JSON.stringify(v),
    withExclusiveTransaction: async (fn) => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const res = await fn(adapter);
        db.exec('COMMIT;');
        return res;
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    },
    appendSyncOp: async (t, entry) => {
      await t.runAsync(
        'INSERT INTO sync_oplog (table_name, record_id, payload_json, is_deleted, device_id, updated_at) VALUES (?, ?, ?, ?, ?, ?);',
        [
          entry.tableName,
          entry.recordId,
          JSON.stringify(entry.payload),
          entry.isDeleted ? 1 : 0,
          entry.deviceId,
          entry.updatedAt,
        ]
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
    '../database/localSettings': localSettingsMod,
    '../database/PluginKVStore': kvMod,
    '../database/repositories': repoMod,
    '../database/schema': schemaStub,
    '../scheduler/flexiblePlan': flexMod,
    '../event-bus/EventBus': { eventBus: { on: () => noop, emit: async () => {} } },
    '@core/database/userCenterRepository': {
      loadLocalDeviceProfile: noop,
      saveCachedLinkedDevices: noop,
    },
    'expo-constants': { default: { expoConfig: { version: '4.0.7' } } },
    'react-native': { Platform: { OS: 'android' } },
    'expo-document-picker': {},
    'expo-file-system': { File: function () {}, Paths: { cache: '' } },
    'expo-sharing': {},
  });
  const planRepoMod = loadTs('src/core/scheduler/flexiblePlanRepository.ts', {
    '../database/PluginKVStore': kvMod,
    '../database/repositories': repoMod,
    '../database/schema': schemaStub,
    '../sync/WebDavSyncEngine': syncMod,
    './EbbinghausScheduler': schedMod,
    './bookPlanCalendar': calMod,
    './flexiblePlan': flexMod,
  });

  function seedBook(bookId, count) {
    const lists = makeLists(bookId, count, 20);
    db.prepare(
      'INSERT OR REPLACE INTO word_books (id, title, category, total_words, words_per_list, is_shuffle, created_at, updated_at) VALUES (?, ?, ?, ?, 20, 0, 1000, 1000);'
    ).run(bookId, `Book ${bookId}`, 'cet4', count * 20);
    for (const l of lists) {
      db.prepare(
        'INSERT OR REPLACE INTO study_lists (id, book_id, list_index, title, word_ids, first_studied_date, completed_review_stages, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, 1000);'
      ).run(l.id, l.bookId, l.listIndex, l.title, JSON.stringify(l.wordIds), '[]');
    }
    return lists;
  }

  /** 按 WebDavSyncEngine 真实规则导出未推送增量包（经 shouldSyncRecord + dedupeRecords） */
  function exportIncrementalPack() {
    const rows = db.prepare('SELECT * FROM sync_oplog WHERE seq > ? ORDER BY seq ASC;').all(lastPushedSeq);
    if (rows.length > 0) {
      lastPushedSeq = rows[rows.length - 1].seq;
    }
    const rawRecords = rows.map((r) => ({
      tableName: r.table_name,
      recordId: r.record_id,
      payload: JSON.parse(r.payload_json),
      isDeleted: r.is_deleted === 1,
      deviceId: r.device_id,
      updatedAt: r.updated_at,
    }));
    return syncMod.dedupeRecords(rawRecords);
  }

  /** 导出全量快照（空白新设备恢复用，走与 buildSnapshotPackage 相同的过滤规则） */
  function exportFullSnapshot() {
    const recs = [];
    for (const row of db.prepare('SELECT * FROM word_books').all()) {
      recs.push({
        tableName: 'word_books',
        recordId: row.id,
        payload: {
          id: row.id,
          title: row.title,
          category: row.category,
          totalWords: row.total_words,
          wordsPerList: row.words_per_list,
          isShuffle: row.is_shuffle === 1,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        },
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }
    for (const row of db.prepare('SELECT * FROM study_lists').all()) {
      recs.push({
        tableName: 'study_lists',
        recordId: row.id,
        payload: {
          id: row.id,
          bookId: row.book_id,
          listIndex: row.list_index,
          title: row.title,
          wordIds: JSON.parse(row.word_ids),
          firstStudiedDate: row.first_studied_date ?? undefined,
          completedReviewStages: JSON.parse(row.completed_review_stages),
          updatedAt: row.updated_at,
        },
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }
    for (const row of db.prepare('SELECT * FROM plugin_kv').all()) {
      if (localSettingsMod.isLocalSetting(row.plugin_id, row.key)) continue;
      recs.push({
        tableName: 'plugin_kv',
        recordId: row.plugin_id + '::' + row.key,
        payload: {
          pluginId: row.plugin_id,
          key: row.key,
          value: JSON.parse(row.json_value),
          updatedAt: row.updated_at,
        },
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }
    return syncMod.dedupeRecords(recs);
  }

  /** 按 WebDavSyncEngine 真实 mergeOneRecord 应用远端增量包（并返回应用统计） */
  async function applyRemotePack(records) {
    const deduped = syncMod.dedupeRecords(records);
    const stats = { created: 0, updated: 0, deleted: 0, skipped: 0, applied: 0, byTable: {} };
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const rec of deduped) {
        await syncMod.mergeOneRecord(adapter, rec, stats);
      }
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
    stats.applied = stats.created + stats.updated + stats.deleted;
    return stats;
  }

  return {
    deviceId,
    db,
    kvMod,
    repoMod,
    syncMod,
    planRepoMod,
    seedBook,
    exportIncrementalPack,
    exportFullSnapshot,
    applyRemotePack,
    close: () => db.close(),
  };
}

// ==========================================================
// P09: Phone appends -> syncs to Pad -> Pad completes -> syncs back to Phone
// ==========================================================

test('P09: Phone appends List 3 -> syncs to Pad -> Pad completes List 3 -> syncs back -> Day 3 identical on both; repeat sync writes 0 changes', async () => {
  const phone = createDevice('dev_PHONE', 1_760_000_000_000);
  const pad = createDevice('dev_PAD', 1_760_000_050_000);
  try {
    const intervals = [1, 2, 4, 7, 15];
    const lists = phone.seedBook('book_sync', 8);
    pad.seedBook('book_sync', 8);

    // Phone finishes Day 1 (L1) & Day 2 mandatory (L2 + L1 s0)
    const d1 = await phone.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_sync',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      activateTodayIfNeeded: true,
    });
    await phone.planRepoMod.completeStudyUnit({
      bookId: 'book_sync',
      day: 1,
      unit: d1.todayPlan.mandatoryUnits[0],
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      source: 'home',
    });
    const d2 = await phone.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_sync',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      activateTodayIfNeeded: true,
    });
    for (const u of d2.todayPlan.mandatoryUnits) {
      await phone.planRepoMod.completeStudyUnit({
        bookId: 'book_sync',
        day: 2,
        unit: u,
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
        source: 'home',
      });
    }

    // Phone appends List 3 on Day 2
    const app = await phone.planRepoMod.appendNextList({
      bookId: 'book_sync',
      day: 2,
      expectedListId: 'book_sync_list_3',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(app.status, 'appended');

    // Sync Phone -> Pad
    const pack1 = phone.exportIncrementalPack();
    assert.ok(pack1.length > 0);
    const merge1 = await pad.applyRemotePack(pack1);
    assert.ok(merge1.applied > 0);

    // Pad loads Day 2 -> sees Day 2 checked in + List 3 appended!
    const padDay2 = await pad.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_sync',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(padDay2.activeDay, 2);
    assert.deepEqual(padDay2.completedDayDates, { '1': '2026-12-16', '2': '2026-12-17' });
    const padL3 = padDay2.todayPlan.optionalUnits.find((u) => u.listId === 'book_sync_list_3');
    assert.ok(padL3, 'Pad must see Phone-appended List 3');

    // Pad completes List 3!
    await pad.planRepoMod.completeStudyUnit({
      bookId: 'book_sync',
      day: 2,
      unit: padL3,
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      source: 'home',
    });

    // Sync Pad -> Phone
    const pack2 = pad.exportIncrementalPack();
    const merge2 = await phone.applyRemotePack(pack2);
    assert.ok(merge2.applied > 0);

    // Repeat sync of same pack writes ZERO changes!
    const repeatMerge = await phone.applyRemotePack(pack2);
    assert.equal(repeatMerge.applied, 0, 'Repeat sync with no changes must write 0 rows');

    // Next day (Dec 18): BOTH Phone and Pad compute EXACT same Day 3 (new L4 + reviews L1 s1, L2 s0, L3 s0)
    const phoneD3 = await phone.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_sync',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-18',
    });
    const padD3 = await pad.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_sync',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-18',
    });
    assert.equal(phoneD3.activeDay, 3);
    assert.equal(padD3.activeDay, 3);
    assert.deepEqual(
      phoneD3.todayPlan.mandatoryUnits.map((u) => u.id),
      padD3.todayPlan.mandatoryUnits.map((u) => u.id)
    );
    assert.deepEqual(phoneD3.todayPlan.mandatoryUnits.map((u) => u.id), [
      'new_book_sync_list_4',
      'rev_book_sync_list_1_s1',
      'rev_book_sync_list_2_s0',
      'rev_book_sync_list_3_s0',
    ]);

    // Blank 3rd device restores full snapshot cleanly with identical Day 3!
    const freshDevice = createDevice('dev_BLANK', 1_760_000_900_000);
    try {
      const snapshot = phone.exportFullSnapshot();
      await freshDevice.applyRemotePack(snapshot);
      const freshD3 = await freshDevice.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_sync',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
      });
      assert.equal(freshD3.activeDay, 3);
      assert.deepEqual(freshD3.completedDayDates, { '1': '2026-12-16', '2': '2026-12-17' });
      assert.deepEqual(
        freshD3.todayPlan.mandatoryUnits.map((u) => u.id),
        phoneD3.todayPlan.mandatoryUnits.map((u) => u.id)
      );
    } finally {
      freshDevice.close();
    }
  } finally {
    phone.close();
    pad.close();
  }
});

// ==========================================================
// P10: Two offline devices each complete ONE mandatory unit of Day 2 -> swap incremental packs in BOTH orders -> identical full-day check-in & Day 3!
// ==========================================================

test('P10: Offline split mandatory completion on Phone (Dec 17 List 2) and Pad (Dec 18 review List 1) merges commutatively into Day 2 = Dec 18 and identical Day 3', async () => {
  async function runScenario(order) {
    const phone = createDevice('dev_PHONE', 1_760_000_000_000);
    const pad = createDevice('dev_PAD', 1_760_000_005_000);
    try {
      const intervals = [1, 2, 4, 7, 15];
      const lists = phone.seedBook('book_split', 6);
      pad.seedBook('book_split', 6);

      // Shared history: Day 1 completed on Dec 16
      const d1 = await phone.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_split',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-16',
        activateTodayIfNeeded: true,
      });
      await phone.planRepoMod.completeStudyUnit({
        bookId: 'book_split',
        day: 1,
        unit: d1.todayPlan.mandatoryUnits[0],
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-16',
        source: 'home',
      });
      await pad.applyRemotePack(phone.exportIncrementalPack());

      // Offline on Dec 17: Phone completes ONLY List 2 (new)
      const pD2 = await phone.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_split',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
        activateTodayIfNeeded: true,
      });
      await phone.planRepoMod.completeStudyUnit({
        bookId: 'book_split',
        day: 2,
        unit: pD2.todayPlan.mandatoryUnits.find((u) => u.kind === 'mandatory_new'),
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
        source: 'home',
      });

      // Offline on Dec 18: Pad completes ONLY List 1 (1天后) review
      const tD2 = await pad.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_split',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
        activateTodayIfNeeded: true,
      });
      await pad.planRepoMod.completeStudyUnit({
        bookId: 'book_split',
        day: 2,
        unit: tD2.todayPlan.mandatoryUnits.find((u) => u.kind === 'mandatory_review'),
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
        source: 'home',
      });

      const phonePack = phone.exportIncrementalPack();
      const padPack = pad.exportIncrementalPack();

      // Exchange twice in requested order (also tests dedupe commutativity)
      if (order === 'phone_first') {
        await pad.applyRemotePack(phonePack);
        await phone.applyRemotePack(padPack);
        // Second exchange
        await pad.applyRemotePack(phone.exportIncrementalPack());
        await phone.applyRemotePack(pad.exportIncrementalPack());
      } else {
        await phone.applyRemotePack(padPack);
        await pad.applyRemotePack(phonePack);
        // Second exchange
        await phone.applyRemotePack(pad.exportIncrementalPack());
        await pad.applyRemotePack(phone.exportIncrementalPack());
      }

      const phoneAfter = await phone.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_split',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
      });
      const padAfter = await pad.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_split',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
      });

      // Both must automatically derive Day 2 check-in = 2026-12-18 (latest unit completion date)!
      assert.deepEqual(phoneAfter.completedDayDates, { '1': '2026-12-16', '2': '2026-12-18' });
      assert.deepEqual(padAfter.completedDayDates, { '1': '2026-12-16', '2': '2026-12-18' });
      assert.equal(phoneAfter.activeDay, 2);
      assert.equal(padAfter.activeDay, 2);

      // On Dec 19 both advance to identical Day 3!
      const pD3 = await phone.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_split',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-19',
      });
      const tD3 = await pad.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_split',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-19',
      });
      assert.equal(pD3.activeDay, 3);
      assert.equal(tD3.activeDay, 3);
      return {
        dates: pD3.completedDayDates,
        phoneDay3Units: pD3.todayPlan.mandatoryUnits.map((u) => u.id),
        padDay3Units: tD3.todayPlan.mandatoryUnits.map((u) => u.id),
      };
    } finally {
      phone.close();
      pad.close();
    }
  }

  const resA = await runScenario('phone_first');
  const resB = await runScenario('pad_first');
  assert.deepEqual(resA, resB, 'Swapping incremental sync order MUST yield identical state');
});

// ==========================================================
// P11: Legacy upgrade migration with old check-ins + partial progress + credentials/unfamiliarity preservation; running twice is idempotent
// ==========================================================

test('P11: Upgrading from legacy v4.0.7 data migrates confirmed check-ins and partial progress without doubling, preserves unfamiliarity/API/WebDAV, and is idempotent on repeat runs', async () => {
  const dev = createDevice('dev_LEGACY', 1_760_000_000_000);
  try {
    const intervals = [1, 2, 3, 4];
    const lists = dev.seedBook('book_legacy', 5);

    // Seed legacy v4.0.7 data:
    // - Day 1 completed on Dec 16
    // - Day 2 has List 2 partially revealed (5/20) and NOT checked in -> must stay in progress without fabricated completion date!
    // - Unfamiliarity count = 2 on w1
    // - Protected API Key & WebDAV config in plugin_kv
    await dev.kvMod.set('core-study', 'home_revealed_progress_v1', {
      revealedByUnitKey: {
        '2026-12-16:new_book_legacy_list_1': { book_legacy_l1_w1: true, book_legacy_l1_w2: true },
        '2026-12-17:new_book_legacy_list_2': {
          book_legacy_l2_w1: true,
          book_legacy_l2_w2: true,
          book_legacy_l2_w3: true,
          book_legacy_l2_w4: true,
          book_legacy_l2_w5: true,
        },
      },
      checkedUnitIds: { new_book_legacy_list_1: true },
      checkedDates: { '2026-12-16': true },
      dayCheckInDatesByBookId: { book_legacy: { '1': '2026-12-16' } },
      updatedAt: 5000,
    });
    // Also set a stray first_studied_date on List 2 (like old buggy useStudySession wrote on 1st word!)
    dev.db
      .prepare('UPDATE study_lists SET first_studied_date = ? WHERE id = ?;')
      .run('2026-12-17', 'book_legacy_list_2');

    // Seed unfamiliarity + API + WebDAV + Walkman local playback state
    dev.db
      .prepare(
        "INSERT INTO word_progress (word_id, color_tag, in_vocab_notebook, ebbinghaus_stage, total_review_count, wrong_count, spelling_wrong_count, last_studied_at, device_id, updated_at, unfamiliar_count, unfamiliar_updated_at) VALUES ('book_legacy_l1_w1', 'unfamiliar_red', 1, 0, 1, 1, 0, 5000, 'dev_LEGACY', 5000, 2, 5000);"
      )
      .run();
    await dev.kvMod.set('ext-ai-coach', 'ai_coach_settings_v1', { apiKey: 'sk-keep-secret' });
    await dev.kvMod.set('__sync__', 'webdav_config', { baseUrl: 'https://dav.jianguoyun.com/dav/', username: 'u', password: 'p' });
    await dev.kvMod.set('ext-walkman', 'local_playback_state_v1', { source: 'today', wordId: 'w1' });

    // 1st migration run
    const firstRun = await dev.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_legacy',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(firstRun.migrated, true);
    assert.equal(firstRun.activeDay, 2);
    assert.deepEqual(firstRun.completedDayDates, { '1': '2026-12-16' });
    assert.ok(firstRun.state.firstStudyCompletions['book_legacy_list_1']);
    assert.equal(
      firstRun.state.firstStudyCompletions['book_legacy_list_2'],
      undefined,
      'Lone firstStudiedDate + partial reveals MUST NOT fabricate List 2 completion'
    );
    assert.equal(
      Object.keys(firstRun.state.unitProgress['new_book_legacy_list_2'].revealedWordIds).length,
      5,
      '5/20 partial progress preserved in plan_v2/progress'
    );

    const oplogCountAfterFirst = dev.db.prepare('SELECT COUNT(*) AS c FROM sync_oplog').get().c;

    // 2nd migration run -> strictly idempotent (migrated=false, zero extra oplog writes!)
    const secondRun = await dev.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_legacy',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(secondRun.migrated, false);
    assert.equal(dev.db.prepare('SELECT COUNT(*) AS c FROM sync_oplog').get().c, oplogCountAfterFirst);

    // Unfamiliarity, API key, WebDAV config, and legacy home snapshot all preserved intact
    const progRow = dev.db.prepare("SELECT unfamiliar_count FROM word_progress WHERE word_id = 'book_legacy_l1_w1'").get();
    assert.equal(progRow.unfamiliar_count, 2);
    assert.deepEqual(await dev.kvMod.get('ext-ai-coach', 'ai_coach_settings_v1'), { apiKey: 'sk-keep-secret' });
    assert.deepEqual(await dev.kvMod.get('__sync__', 'webdav_config'), {
      baseUrl: 'https://dav.jianguoyun.com/dav/',
      username: 'u',
      password: 'p',
    });

    // Exported incremental pack MUST exclude API key, WebDAV config, AND local Walkman playback state
    const exported = dev.exportIncrementalPack();
    assert.ok(!exported.some((r) => r.recordId === 'ext-ai-coach::ai_coach_settings_v1'));
    assert.ok(!exported.some((r) => r.recordId === '__sync__::webdav_config'));
    assert.ok(!exported.some((r) => r.recordId === 'ext-walkman::local_playback_state_v1'));
    assert.ok(exported.some((r) => r.recordId.startsWith('core-study::plan_v2/book_legacy/r1/')));
  } finally {
    dev.close();
  }
});

test('C2 conflict convergence: simultaneous appends dedupe, completion beats late withdrawal, and divergent Day 3 sheets converge without summing mandatory lists', async () => {
  for (const order of ['phone_first', 'pad_first']) {
    const phone = createDevice('dev_PHONE', 1_760_000_000_000);
    const pad = createDevice('dev_PAD', 1_760_000_002_000);
    try {
      const intervals = [1, 2, 4, 7, 15];
      const lists = phone.seedBook('book_conf', 6);
      pad.seedBook('book_conf', 6);

      // Shared Day 1 (Dec 16) + Day 2 mandatory (Dec 17)
      for (const tk of ['2026-12-16', '2026-12-17']) {
        const l = await phone.planRepoMod.loadOrMigrateBookPlan({
          bookId: 'book_conf',
          lists,
          reviewIntervals: intervals,
          dailyNewListQuota: 1,
          todayKey: tk,
          activateTodayIfNeeded: true,
        });
        for (const u of l.todayPlan.mandatoryUnits) {
          await phone.planRepoMod.completeStudyUnit({
            bookId: 'book_conf',
            day: l.activeDay,
            unit: u,
            lists,
            reviewIntervals: intervals,
            dailyNewListQuota: 1,
            todayKey: tk,
            source: 'home',
          });
        }
      }
      await pad.applyRemotePack(phone.exportIncrementalPack());

      // Offline Day 2: BOTH Phone and Pad append List 3
      const pApp = await phone.planRepoMod.appendNextList({
        bookId: 'book_conf',
        day: 2,
        expectedListId: 'book_conf_list_3',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
      });
      await pad.planRepoMod.appendNextList({
        bookId: 'book_conf',
        day: 2,
        expectedListId: 'book_conf_list_3',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
      });

      // Phone completes List 3 on Day 2, and opens Day 3 (creating Day 3 sheet with [List 4])
      await phone.planRepoMod.completeStudyUnit({
        bookId: 'book_conf',
        day: 2,
        unit: pApp.plan.units.find((u) => u.listId === 'book_conf_list_3'),
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
        source: 'home',
      });
      await phone.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_conf',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
        activateTodayIfNeeded: true,
      });

      // Pad (with later clock!) withdraws List 3 on Day 2, then opens Day 3 (creating Day 3 sheet with [List 3]!)
      await pad.planRepoMod.withdrawUnstartedAppend({
        bookId: 'book_conf',
        originDay: 2,
        listId: 'book_conf_list_3',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
      });
      await pad.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_conf',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
        activateTodayIfNeeded: true,
      });

      const pPack = phone.exportIncrementalPack();
      const tPack = pad.exportIncrementalPack();
      if (order === 'phone_first') {
        await pad.applyRemotePack(pPack);
        await phone.applyRemotePack(tPack);
      } else {
        await phone.applyRemotePack(tPack);
        await pad.applyRemotePack(pPack);
      }

      const pFinal = await phone.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_conf',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
      });
      const tFinal = await pad.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_conf',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
      });

      // Completion beats late withdrawal AND Day 3 sheets converge to [List 4] + [L1 s1, L2 s0, L3 s0] (NOT [List 3, List 4]!)
      assert.equal(pFinal.state.appends['2::book_conf_list_3'].withdrawn, false);
      assert.equal(tFinal.state.appends['2::book_conf_list_3'].withdrawn, false);
      assert.deepEqual(
        pFinal.todayPlan.mandatoryUnits.map((u) => u.id),
        [
          'new_book_conf_list_4',
          'rev_book_conf_list_1_s1',
          'rev_book_conf_list_2_s0',
          'rev_book_conf_list_3_s0',
        ]
      );
      assert.deepEqual(
        tFinal.todayPlan.mandatoryUnits.map((u) => u.id),
        pFinal.todayPlan.mandatoryUnits.map((u) => u.id)
      );
    } finally {
      phone.close();
      pad.close();
    }
  }
});
