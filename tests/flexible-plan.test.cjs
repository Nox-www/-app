// Run with: node --test tests/flexible-plan.test.cjs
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

function makeLists(bookId, count, wordsPerList = 40) {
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

/** 创建带完整 7 张核心表的内存 SQLite 沙盒，真实加载 PluginKVStore + repositories + flexiblePlanRepository */
function createSqlitePlanHarness(deviceId = 'dev_TEST', initialNow = 1_760_000_000_000) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE word_books(
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      total_words INTEGER NOT NULL DEFAULT 0,
      words_per_list INTEGER NOT NULL DEFAULT 40,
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

  let clock = initialNow;
  let inTxn = false;
  let failOnNextSqlPattern = null;

  const adapter = {
    getFirstAsync: async (sql, args = []) => db.prepare(sql).get(...args) ?? null,
    getAllAsync: async (sql, args = []) => db.prepare(sql).all(...args),
    runAsync: async (sql, args = []) => {
      if (failOnNextSqlPattern && failOnNextSqlPattern.test(sql)) {
        failOnNextSqlPattern = null;
        throw new Error('Injected SQL failure for atomicity rollback test');
      }
      return db.prepare(sql).run(...args);
    },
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
      if (inTxn) {
        throw new Error('Nested withExclusiveTransaction detected! Must use InTxn helpers.');
      }
      inTxn = true;
      db.exec('BEGIN IMMEDIATE;');
      try {
        const res = await fn(adapter);
        db.exec('COMMIT;');
        return res;
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      } finally {
        inTxn = false;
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

  const kvMod = loadTs('src/core/database/PluginKVStore.ts', {
    './schema': schemaStub,
  });
  const repoMod = loadTs('src/core/database/repositories.ts', {
    './schema': schemaStub,
  });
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

  function seedBook(bookId, listCount, wordsPerList = 40) {
    const lists = makeLists(bookId, listCount, wordsPerList);
    db.prepare(
      'INSERT OR REPLACE INTO word_books (id, title, category, total_words, words_per_list, is_shuffle, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 1000, 1000);'
    ).run(bookId, `Book ${bookId}`, 'cet4', listCount * wordsPerList, wordsPerList);
    for (const l of lists) {
      db.prepare(
        'INSERT OR REPLACE INTO study_lists (id, book_id, list_index, title, word_ids, first_studied_date, completed_review_stages, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, 1000);'
      ).run(l.id, l.bookId, l.listIndex, l.title, JSON.stringify(l.wordIds), '[]');
      for (const wid of l.wordIds) {
        const sp = wid.replace(/_/g, '');
        db.prepare(
          'INSERT OR IGNORE INTO words (id, spelling, spelling_key, meanings, updated_at) VALUES (?, ?, ?, ?, 1000);'
        ).run(wid, sp, sp.toLowerCase(), JSON.stringify([{ pos: 'n.', zh: `释义_${wid}` }]));
      }
    }
    return lists;
  }

  return {
    db,
    adapter,
    schemaStub,
    kvMod,
    repoMod,
    syncMod,
    planRepoMod,
    seedBook,
    setClock: (ms) => {
      clock = ms;
    },
    injectNextSqlError: (regex) => {
      failOnNextSqlPattern = regex;
    },
    close: () => db.close(),
  };
}

// ==========================================================
// Phase A Acceptance
// ==========================================================

test('Phase A acceptance: Dec 16 Day 1 -> Dec 17 partial Day 2 -> Dec 18 still Day 2 no date -> Dec 18 review done -> Day 2 gets Dec 18 -> Dec 19 enters Day 3', () => {
  const lists = makeLists('cet4', 10, 40);
  const intervals = [1, 2, 4, 7, 15];
  const checkedUnitIds = {};
  let completedByBook = {};

  checkedUnitIds[`new_${lists[0].id}`] = true;
  assert.equal(calMod.isDayFullyCheckedIn(lists, intervals, 0, checkedUnitIds), true);
  let rec = calMod.recordDayCheckInDate(completedByBook.cet4, 1, '2026-12-16');
  assert.equal(rec.changed, true);
  completedByBook = { ...completedByBook, cet4: rec.next };
  assert.equal(calMod.formatDayPillLabel(1, completedByBook.cet4['1']), 'Day 1 · 12月16日');
  assert.equal(calMod.computeAutoActiveDayIndex(completedByBook.cet4, '2026-12-16', 25), 0);

  // Dec 17: only List 2 done, missing review List 1
  assert.equal(calMod.computeAutoActiveDayIndex(completedByBook.cet4, '2026-12-17', 25), 1);
  checkedUnitIds[`new_${lists[1].id}`] = true;
  assert.equal(calMod.isDayFullyCheckedIn(lists, intervals, 1, checkedUnitIds), false);
  assert.equal(completedByBook.cet4['2'], undefined);

  // Dec 18: still Day 2 with NO date
  const resolvedDec18Morning = calMod.resolveBookCompletedDayDates({
    lists,
    reviewIntervals: intervals,
    savedCompletedDayDates: completedByBook.cet4,
    checkedUnitIds,
    revealedByUnitKey: {
      [`2026-12-16:new_${lists[0].id}`]: { cet4_l1_w1: true },
      [`2026-12-17:new_${lists[1].id}`]: { cet4_l2_w1: true },
    },
    todayKey: '2026-12-18',
  });
  assert.deepEqual(resolvedDec18Morning.completedDayDates, { '1': '2026-12-16' });
  assert.equal(calMod.computeAutoActiveDayIndex(resolvedDec18Morning.completedDayDates, '2026-12-18', 25), 1);

  // Dec 18: finishes review List 1 -> Day 2 gets 2026-12-18
  checkedUnitIds[`rev_${lists[0].id}_s0`] = true;
  assert.equal(calMod.isDayFullyCheckedIn(lists, intervals, 1, checkedUnitIds), true);
  rec = calMod.recordDayCheckInDate(completedByBook.cet4, 2, '2026-12-18');
  completedByBook = { ...completedByBook, cet4: rec.next };
  assert.equal(completedByBook.cet4['2'], '2026-12-18');
  assert.equal(calMod.computeAutoActiveDayIndex(completedByBook.cet4, '2026-12-18', 25), 1);

  // Repeat check-in never overwrites confirmed date
  assert.equal(calMod.recordDayCheckInDate(completedByBook.cet4, 2, '2026-12-19').changed, false);

  // Dec 19: advances to Day 3
  assert.equal(calMod.computeAutoActiveDayIndex(completedByBook.cet4, '2026-12-19', 25), 2);

  // Consecutive streak counts strictly contiguous days
  const fullDates = calMod.collectFullDayCheckInDates(completedByBook, '2026-12-18');
  assert.deepEqual(fullDates, ['2026-12-16', '2026-12-18']);
  assert.equal(calMod.computeConsecutiveStreakDays(fullDates, '2026-12-18'), 1);
  assert.equal(calMod.computeConsecutiveStreakDays(['2026-12-16', '2026-12-17'], '2026-12-18'), 2);
  assert.equal(calMod.computeConsecutiveStreakDays(['2026-12-16', '2026-12-17'], '2026-12-19'), 0);
});

// ==========================================================
// P01: B2 Fixed 6-Day Acceptance Example ([1,2,4,7,15] & Sprint [1,2,3,4])
// ==========================================================

test('P01: B2 exact 6-day schedule with [1,2,4,7,15] and Sprint [1,2,3,4], checking exact list IDs and review stages', async () => {
  const h = createSqlitePlanHarness('dev_P01');
  try {
    const lists = h.seedBook('book_b2', 10, 40);
    const intervals = [1, 2, 4, 7, 15];

    const completeAllMandatoryForDay = async (todayKey, expectedNewIds, expectedRevPairs) => {
      const loaded = await h.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_b2',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey,
        activateTodayIfNeeded: true,
      });
      const plan = loaded.todayPlan;
      const actualNewIds = plan.mandatoryUnits
        .filter((u) => u.kind === 'mandatory_new')
        .map((u) => u.listId);
      const actualRevPairs = plan.mandatoryUnits
        .filter((u) => u.kind === 'mandatory_review')
        .map((u) => `${u.listId}:s${u.reviewStageIndex}`);

      assert.deepEqual(actualNewIds, expectedNewIds, `Day ${loaded.activeDay} mandatory new lists`);
      assert.deepEqual(actualRevPairs, expectedRevPairs, `Day ${loaded.activeDay} mandatory reviews`);

      for (const u of plan.mandatoryUnits) {
        await h.planRepoMod.completeStudyUnit({
          bookId: 'book_b2',
          day: loaded.activeDay,
          unit: u,
          lists,
          reviewIntervals: intervals,
          dailyNewListQuota: 1,
          todayKey,
          source: 'home',
        });
      }
      return loaded.activeDay;
    };

    // Day 1 (Dec 16): new L1, rev []
    assert.equal(await completeAllMandatoryForDay('2026-12-16', ['book_b2_list_1'], []), 1);

    // Day 2 (Dec 17): new L2, rev [L1 s0]
    assert.equal(
      await completeAllMandatoryForDay('2026-12-17', ['book_b2_list_2'], ['book_b2_list_1:s0']),
      2
    );

    // Day 2 append & complete List 3
    const appRes = await h.planRepoMod.appendNextList({
      bookId: 'book_b2',
      day: 2,
      expectedListId: 'book_b2_list_3',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(appRes.status, 'appended');
    assert.equal(appRes.appendedList.id, 'book_b2_list_3');

    const l3Unit = appRes.plan.units.find((u) => u.listId === 'book_b2_list_3');
    assert.equal(l3Unit.mandatory, false);
    const l3Done = await h.planRepoMod.completeStudyUnit({
      bookId: 'book_b2',
      day: 2,
      unit: l3Unit,
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      source: 'home',
    });
    assert.equal(l3Done.dayCheckedInNow, false, 'Day 2 already checked in — must NOT create second check-in');
    assert.deepEqual(l3Done.completedDayDates, { '1': '2026-12-16', '2': '2026-12-17' });

    // Day 3 (Dec 18): mandatory = 4 units -> new L4 + rev L1(s1), L2(s0), L3(s0)!
    assert.equal(
      await completeAllMandatoryForDay(
        '2026-12-18',
        ['book_b2_list_4'],
        ['book_b2_list_1:s1', 'book_b2_list_2:s0', 'book_b2_list_3:s0']
      ),
      3
    );

    // Day 4 (Dec 19): new L5 + rev L2(s1), L3(s1), L4(s0)
    assert.equal(
      await completeAllMandatoryForDay(
        '2026-12-19',
        ['book_b2_list_5'],
        ['book_b2_list_2:s1', 'book_b2_list_3:s1', 'book_b2_list_4:s0']
      ),
      4
    );

    // Day 5 (Dec 20): new L6 + rev L1(s2), L4(s1), L5(s0)
    assert.equal(
      await completeAllMandatoryForDay(
        '2026-12-20',
        ['book_b2_list_6'],
        ['book_b2_list_1:s2', 'book_b2_list_4:s1', 'book_b2_list_5:s0']
      ),
      5
    );

    // Day 6 (Dec 21): new L7 + rev L2(s2), L3(s2), L5(s1), L6(s0)
    assert.equal(
      await completeAllMandatoryForDay(
        '2026-12-21',
        ['book_b2_list_7'],
        ['book_b2_list_2:s2', 'book_b2_list_3:s2', 'book_b2_list_5:s1', 'book_b2_list_6:s0']
      ),
      6
    );

    // Verify L2 and L3 both due together at Day 9 (2+7) and Day 17 (2+15) in future projection
    const loaded6 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_b2',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-21',
    });
    const proj = flexMod.projectFutureDays({
      state: loaded6.state,
      lists,
      activeReviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-21',
    });
    const row9 = proj.rows.find((r) => r.day === 9);
    const row17 = proj.rows.find((r) => r.day === 17);
    assert.ok(row9.allReviewItems.some((r) => r.listId === 'book_b2_list_2' && r.stage === 3));
    assert.ok(row9.allReviewItems.some((r) => r.listId === 'book_b2_list_3' && r.stage === 3));
    assert.ok(row17.allReviewItems.some((r) => r.listId === 'book_b2_list_2' && r.stage === 4));
    assert.ok(row17.allReviewItems.some((r) => r.listId === 'book_b2_list_3' && r.stage === 4));

    // Also verify Sprint [1,2,3,4]: Day 4 additionally includes List 1 (s2, offset 3)
    const sprintLists = h.seedBook('book_sprint', 6, 30);
    const sprintIntervals = [1, 2, 3, 4];
    const runSprintDay = async (tk) => {
      const l = await h.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_sprint',
        lists: sprintLists,
        reviewIntervals: sprintIntervals,
        dailyNewListQuota: 1,
        todayKey: tk,
        activateTodayIfNeeded: true,
      });
      for (const u of l.todayPlan.mandatoryUnits) {
        await h.planRepoMod.completeStudyUnit({
          bookId: 'book_sprint',
          day: l.activeDay,
          unit: u,
          lists: sprintLists,
          reviewIntervals: sprintIntervals,
          dailyNewListQuota: 1,
          todayKey: tk,
          source: 'home',
        });
      }
      return l;
    };
    await runSprintDay('2026-12-16'); // Day 1: L1
    await runSprintDay('2026-12-17'); // Day 2: L2 + L1 s0
    const spApp = await h.planRepoMod.appendNextList({
      bookId: 'book_sprint',
      day: 2,
      expectedListId: 'book_sprint_list_3',
      lists: sprintLists,
      reviewIntervals: sprintIntervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    await h.planRepoMod.completeStudyUnit({
      bookId: 'book_sprint',
      day: 2,
      unit: spApp.plan.units.find((u) => u.listId === 'book_sprint_list_3'),
      lists: sprintLists,
      reviewIntervals: sprintIntervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      source: 'home',
    });
    await runSprintDay('2026-12-18'); // Day 3: L4 + L1 s1, L2 s0, L3 s0
    const spDay4 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_sprint',
      lists: sprintLists,
      reviewIntervals: sprintIntervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-19',
    });
    const spDay4Revs = spDay4.todayPlan.mandatoryUnits
      .filter((u) => u.kind === 'mandatory_review')
      .map((u) => `${u.listId}:s${u.reviewStageIndex}`);
    assert.deepEqual(spDay4Revs, [
      'book_sprint_list_1:s2',
      'book_sprint_list_2:s1',
      'book_sprint_list_3:s1',
      'book_sprint_list_4:s0',
    ]);
  } finally {
    h.close();
  }
});

// ==========================================================
// P02: Day 2 check-in -> append List 3 -> restart
// ==========================================================

test('P02: Day 2 checks in first, then appends List 3, then restarts -> Day 2 date unchanged, List 3 kept, no second check-in', async () => {
  const h = createSqlitePlanHarness('dev_P02');
  try {
    const lists = h.seedBook('book_p02', 5, 20);
    const intervals = [1, 2, 4, 7, 15];

    // Day 1 complete
    let loaded = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p02',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      activateTodayIfNeeded: true,
    });
    await h.planRepoMod.completeStudyUnit({
      bookId: 'book_p02',
      day: 1,
      unit: loaded.todayPlan.mandatoryUnits[0],
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      source: 'home',
    });

    // Day 2 complete mandatory
    loaded = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p02',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      activateTodayIfNeeded: true,
    });
    for (const u of loaded.todayPlan.mandatoryUnits) {
      await h.planRepoMod.completeStudyUnit({
        bookId: 'book_p02',
        day: 2,
        unit: u,
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
        source: 'home',
      });
    }

    // Append List 3 AFTER check-in
    const app = await h.planRepoMod.appendNextList({
      bookId: 'book_p02',
      day: 2,
      expectedListId: 'book_p02_list_3',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(app.status, 'appended');

    // Simulate cold restart on same day (reload straight from SQLite)
    const afterRestart = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p02',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      activateTodayIfNeeded: true,
    });
    assert.equal(afterRestart.activeDay, 2);
    assert.deepEqual(afterRestart.completedDayDates, { '1': '2026-12-16', '2': '2026-12-17' });
    assert.ok(afterRestart.todayPlan.optionalUnits.some((u) => u.listId === 'book_p02_list_3'));
    assert.equal(Object.keys(afterRestart.state.checkIns).length, 2);
  } finally {
    h.close();
  }
});

// ==========================================================
// P03: Day 2 append first, complete List 3, missing mandatory review List 1
// ==========================================================

test('P03: Day 2 appends and completes List 3 while missing review List 1 -> no Day 2 date, does NOT advance to Day 3', async () => {
  const h = createSqlitePlanHarness('dev_P03');
  try {
    const lists = h.seedBook('book_p03', 5, 20);
    const intervals = [1, 2, 4, 7, 15];

    // Day 1 complete
    const d1 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p03',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      activateTodayIfNeeded: true,
    });
    await h.planRepoMod.completeStudyUnit({
      bookId: 'book_p03',
      day: 1,
      unit: d1.todayPlan.mandatoryUnits[0],
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      source: 'home',
    });

    // Day 2: append List 3 BEFORE check-in, complete List 2 and List 3, but skip review List 1
    const app = await h.planRepoMod.appendNextList({
      bookId: 'book_p03',
      day: 2,
      expectedListId: 'book_p03_list_3',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    const l2Unit = app.plan.mandatoryUnits.find((u) => u.listId === 'book_p03_list_2');
    const l3Unit = app.plan.optionalUnits.find((u) => u.listId === 'book_p03_list_3');
    await h.planRepoMod.completeStudyUnit({
      bookId: 'book_p03',
      day: 2,
      unit: l2Unit,
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      source: 'home',
    });
    const res3 = await h.planRepoMod.completeStudyUnit({
      bookId: 'book_p03',
      day: 2,
      unit: l3Unit,
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      source: 'home',
    });
    assert.equal(res3.dayCheckedInNow, false);
    assert.equal(res3.completedDayDates['2'], undefined, 'Optional append must NOT substitute mandatory review');

    // Next day (Dec 18): still stays on Day 2 with no date!
    const nextMorning = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p03',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-18',
    });
    assert.equal(nextMorning.activeDay, 2);
    assert.equal(nextMorning.completedDayDates['2'], undefined);
  } finally {
    h.close();
  }
});

// ==========================================================
// P04: Partial appended List 3 (8/40) carries over to Day 3 consuming 1 slot
// ==========================================================

test('P04: Appended List 3 only studied 8/40 on Day 2 -> Day 3 carries over 8/40 as mandatory new, NO List 4, NO premature List 3 review', async () => {
  const h = createSqlitePlanHarness('dev_P04');
  try {
    const lists = h.seedBook('book_p04', 6, 40);
    const intervals = [1, 2, 4, 7, 15];

    // Day 1 & Day 2 mandatory completed
    const d1 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p04',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      activateTodayIfNeeded: true,
    });
    await h.planRepoMod.completeStudyUnit({
      bookId: 'book_p04',
      day: 1,
      unit: d1.todayPlan.mandatoryUnits[0],
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      source: 'home',
    });
    const d2 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p04',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      activateTodayIfNeeded: true,
    });
    for (const u of d2.todayPlan.mandatoryUnits) {
      await h.planRepoMod.completeStudyUnit({
        bookId: 'book_p04',
        day: 2,
        unit: u,
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
        source: 'home',
      });
    }

    // Append List 3 on Day 2, reveal 8/40 words (NOT completed!)
    const app = await h.planRepoMod.appendNextList({
      bookId: 'book_p04',
      day: 2,
      expectedListId: 'book_p04_list_3',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    const partialRevealed = {};
    for (let i = 0; i < 8; i += 1) {
      partialRevealed[lists[2].wordIds[i]] = true;
    }
    await h.planRepoMod.saveUnitRevealProgress({
      bookId: 'book_p04',
      unitId: app.unitId,
      revealedWordIds: partialRevealed,
    });

    // Cannot withdraw an already-started append
    const wd = await h.planRepoMod.withdrawUnstartedAppend({
      bookId: 'book_p04',
      originDay: 2,
      listId: 'book_p04_list_3',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(wd.withdrawn, false);

    // Day 3 (Dec 18): carries over List 3 with 8/40 preserved, occupies the 1 mandatory slot (NO List 4!), NO premature review of List 3!
    const d3 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p04',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-18',
      activateTodayIfNeeded: true,
    });
    assert.equal(d3.activeDay, 3);
    assert.deepEqual(
      d3.todayPlan.mandatoryUnits.filter((u) => u.kind === 'mandatory_new').map((u) => u.listId),
      ['book_p04_list_3']
    );
    assert.deepEqual(
      d3.todayPlan.mandatoryUnits.filter((u) => u.kind === 'mandatory_review').map((u) => `${u.listId}:s${u.reviewStageIndex}`),
      ['book_p04_list_1:s1', 'book_p04_list_2:s0']
    );
    const savedProg = d3.state.unitProgress[app.unitId];
    assert.equal(Object.keys(savedProg.revealedWordIds).length, 8, '8/40 progress preserved across midnight');

    // Complete Day 3 -> List 3 first review starts earliest on Day 4!
    for (const u of d3.todayPlan.mandatoryUnits) {
      await h.planRepoMod.completeStudyUnit({
        bookId: 'book_p04',
        day: 3,
        unit: u,
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-18',
        source: 'home',
      });
    }
    const d4 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p04',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-19',
    });
    assert.equal(d4.activeDay, 4);
    assert.deepEqual(
      d4.todayPlan.mandatoryUnits.filter((u) => u.kind === 'mandatory_new').map((u) => u.listId),
      ['book_p04_list_4']
    );
    assert.ok(
      d4.todayPlan.mandatoryUnits.some((u) => u.listId === 'book_p04_list_3' && u.reviewStageIndex === 0)
    );
  } finally {
    h.close();
  }
});

// ==========================================================
// P05: Consecutive double-append (List 3 & List 4) on Day 2
// ==========================================================

test('P05: Appending and completing TWO extra lists on Day 2 -> Day 3 schedules new List 5 + reviews List 1, 2, 3, 4', async () => {
  const h = createSqlitePlanHarness('dev_P05');
  try {
    const lists = h.seedBook('book_p05', 8, 20);
    const intervals = [1, 2, 4, 7, 15];

    // Day 1 & Day 2 mandatory
    for (const tk of ['2026-12-16', '2026-12-17']) {
      const l = await h.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_p05',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: tk,
        activateTodayIfNeeded: true,
      });
      for (const u of l.todayPlan.mandatoryUnits) {
        await h.planRepoMod.completeStudyUnit({
          bookId: 'book_p05',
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

    // Append & complete List 3, then List 4 on Day 2
    for (const expectedId of ['book_p05_list_3', 'book_p05_list_4']) {
      const app = await h.planRepoMod.appendNextList({
        bookId: 'book_p05',
        day: 2,
        expectedListId: expectedId,
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
      });
      assert.equal(app.status, 'appended');
      const u = app.plan.units.find((x) => x.listId === expectedId);
      await h.planRepoMod.completeStudyUnit({
        bookId: 'book_p05',
        day: 2,
        unit: u,
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-17',
        source: 'home',
      });
    }

    // Day 3 (Dec 18): new List 5, reviews List 1(s1), List 2(s0), List 3(s0), List 4(s0)
    const d3 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p05',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-18',
    });
    assert.equal(d3.activeDay, 3);
    assert.deepEqual(
      d3.todayPlan.mandatoryUnits.filter((u) => u.kind === 'mandatory_new').map((u) => u.listId),
      ['book_p05_list_5']
    );
    assert.deepEqual(
      d3.todayPlan.mandatoryUnits
        .filter((u) => u.kind === 'mandatory_review')
        .map((u) => `${u.listId}:s${u.reviewStageIndex}`),
      [
        'book_p05_list_1:s1',
        'book_p05_list_2:s0',
        'book_p05_list_3:s0',
        'book_p05_list_4:s0',
      ]
    );
  } finally {
    h.close();
  }
});

// ==========================================================
// P06: Double-tap append, stale candidate, and atomic rollback on mid-transaction crash
// ==========================================================

test('P06: Rapid double-tap append does not dispatch extra list; mid-commit failure rolls back atomically with zero partial records', async () => {
  const h = createSqlitePlanHarness('dev_P06');
  try {
    const lists = h.seedBook('book_p06', 5, 20);
    const intervals = [1, 2, 4, 7, 15];

    // 1. Rapid double-tap with same expectedListId = List 2
    const [first, second] = await Promise.all([
      h.planRepoMod.appendNextList({
        bookId: 'book_p06',
        day: 1,
        expectedListId: 'book_p06_list_2',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: '2026-12-16',
      }),
      // Note: serialized by app or sequential second click with stale expectedListId
      Promise.resolve(null),
    ]);
    assert.equal(first.status, 'appended');
    const secondClick = await h.planRepoMod.appendNextList({
      bookId: 'book_p06',
      day: 1,
      expectedListId: 'book_p06_list_2',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
    });
    assert.equal(secondClick.status, 'already_appended', 'Duplicate click with same candidate MUST NOT append List 3');
    assert.equal(Object.keys(secondClick.state.appends).length, 1);

    // Withdraw unstarted List 2 append cleanly (0 progress)
    const wd = await h.planRepoMod.withdrawUnstartedAppend({
      bookId: 'book_p06',
      originDay: 1,
      listId: 'book_p06_list_2',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
    });
    assert.equal(wd.withdrawn, true);

    // 2. Inject failure during study_lists write inside completeStudyUnit -> ENTIRE transaction rolls back!
    const d1 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p06',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
    });
    const oplogCountBefore = h.db.prepare('SELECT COUNT(*) AS c FROM sync_oplog').get().c;
    h.injectNextSqlError(/INSERT INTO study_lists|UPDATE study_lists/i);

    await assert.rejects(
      () =>
        h.planRepoMod.completeStudyUnit({
          bookId: 'book_p06',
          day: 1,
          unit: d1.todayPlan.mandatoryUnits[0],
          lists,
          reviewIntervals: intervals,
          dailyNewListQuota: 1,
          todayKey: '2026-12-16',
          source: 'home',
        }),
      /Injected SQL failure/
    );

    // Verify ZERO half-written completion facts, ZERO partial check-ins, ZERO partial oplog!
    const afterCrash = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p06',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
    });
    assert.equal(afterCrash.state.firstStudyCompletions['book_p06_list_1'], undefined);
    assert.equal(afterCrash.state.checkIns['1'], undefined);
    assert.equal(h.db.prepare('SELECT COUNT(*) AS c FROM sync_oplog').get().c, oplogCountBefore);

    // Retry succeeds cleanly
    const retry = await h.planRepoMod.completeStudyUnit({
      bookId: 'book_p06',
      day: 1,
      unit: afterCrash.todayPlan.mandatoryUnits[0],
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      source: 'home',
    });
    assert.equal(retry.dayCheckedInNow, true);
    assert.equal(retry.completedDayDates['1'], '2026-12-16');
  } finally {
    h.close();
  }
});

// ==========================================================
// P07: 3-list book finished by Day 2 -> tail review days, NO fallback list stuffing, gap day skips without fake check-in
// ==========================================================

test('P07: 3-list book finishes all new lists by Day 2 -> Day 3 has reviews only, NO fallback list, gap day Day 7 has no fake check-in', async () => {
  const h = createSqlitePlanHarness('dev_P07');
  try {
    const lists = h.seedBook('book_p07', 3, 20);
    const intervals = [1, 2, 4, 7, 15];

    const finishDay = async (tk) => {
      const l = await h.planRepoMod.loadOrMigrateBookPlan({
        bookId: 'book_p07',
        lists,
        reviewIntervals: intervals,
        dailyNewListQuota: 1,
        todayKey: tk,
        activateTodayIfNeeded: true,
      });
      for (const u of l.todayPlan.mandatoryUnits) {
        await h.planRepoMod.completeStudyUnit({
          bookId: 'book_p07',
          day: l.activeDay,
          unit: u,
          lists,
          reviewIntervals: intervals,
          dailyNewListQuota: 1,
          todayKey: tk,
          source: 'home',
        });
      }
      return l;
    };

    await finishDay('2026-12-16'); // Day 1: L1
    await finishDay('2026-12-17'); // Day 2: L2 + L1 s0
    const app = await h.planRepoMod.appendNextList({
      bookId: 'book_p07',
      day: 2,
      expectedListId: 'book_p07_list_3',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    await h.planRepoMod.completeStudyUnit({
      bookId: 'book_p07',
      day: 2,
      unit: app.plan.units.find((u) => u.listId === 'book_p07_list_3'),
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
      source: 'home',
    });

    // Append preview now says "本书新词已学完"
    const exhausted = await h.planRepoMod.appendNextList({
      bookId: 'book_p07',
      day: 2,
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(exhausted.status, 'unavailable');
    assert.equal(exhausted.preview.message, '本书新词已学完');

    // Day 3 (Dec 18): ONLY reviews (L1 s1, L2 s0, L3 s0), ZERO new lists, ZERO fallback!
    const d3 = await finishDay('2026-12-18');
    assert.equal(d3.activeDay, 3);
    assert.equal(d3.todayPlan.units.filter((u) => u.tag === '新学').length, 0);
    assert.equal(d3.todayPlan.mandatoryUnits.length, 3);

    await finishDay('2026-12-19'); // Day 4: L2 s1, L3 s1
    await finishDay('2026-12-20'); // Day 5: L1 s2
    await finishDay('2026-12-21'); // Day 6: L2 s2, L3 s2

    // Day 7 (Dec 22): GAP DAY (next review is L1 s3 at Day 8!)
    const d7 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p07',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-22',
      activateTodayIfNeeded: true,
    });
    assert.equal(d7.activeDay, 7);
    assert.equal(d7.todayPlan.units.length, 0, 'Gap day must have 0 units, NO fallback last list!');
    assert.equal(d7.completedDayDates['7'], undefined, 'Gap day must NOT forge a check-in');

    // Dec 23: Day 7 was truly a past empty day -> automatically moves to Day 8 (L1 s3)!
    const d8 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p07',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-23',
    });
    assert.equal(d8.activeDay, 8);
    assert.deepEqual(
      d8.todayPlan.mandatoryUnits.map((u) => `${u.listId}:s${u.reviewStageIndex}`),
      ['book_p07_list_1:s3']
    );
    assert.equal(d8.completedDayDates['7'], undefined);
  } finally {
    h.close();
  }
});

// ==========================================================
// P08: Quota 0 & 2, custom intervals, book switch, month rollover, break days
// ==========================================================

test('P08: Quota 0/2, custom intervals, book switching isolation, month rollover, and break days cause no infinite loops or cross-book leakage', async () => {
  const h = createSqlitePlanHarness('dev_P08');
  try {
    const bookA = h.seedBook('book_A', 6, 20);
    const bookB = h.seedBook('book_B', 4, 20);

    // 1. Quota 0 with no completed lists: returns immediately (no infinite loop), 0 mandatory units
    const q0 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_A',
      lists: bookA,
      reviewIntervals: [1, 3, 7],
      dailyNewListQuota: 0,
      todayKey: '2026-12-30',
    });
    assert.equal(q0.activeDay, 1);
    assert.equal(q0.todayPlan.mandatoryUnits.length, 0);
    const projQ0 = flexMod.projectFutureDays({
      state: q0.state,
      lists: bookA,
      activeReviewIntervals: [1, 3, 7],
      dailyNewListQuota: 0,
      todayKey: '2026-12-30',
    });
    assert.equal(projQ0.rows.length, 1);

    // 2. Quota 2 on Book A with custom intervals [1, 3, 7] across month/year boundary (Dec 31 -> Jan 1 -> Jan 10 break)
    const d1A = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_A',
      lists: bookA,
      reviewIntervals: [1, 3, 7],
      dailyNewListQuota: 2,
      todayKey: '2026-12-31',
      activateTodayIfNeeded: true,
    });
    assert.deepEqual(
      d1A.todayPlan.mandatoryUnits.map((u) => u.listId),
      ['book_A_list_1', 'book_A_list_2']
    );
    for (const u of d1A.todayPlan.mandatoryUnits) {
      await h.planRepoMod.completeStudyUnit({
        bookId: 'book_A',
        day: 1,
        unit: u,
        lists: bookA,
        reviewIntervals: [1, 3, 7],
        dailyNewListQuota: 2,
        todayKey: '2026-12-31',
        source: 'home',
      });
    }

    // Switch to Book B on Jan 1: Book B MUST start at Day 1 with zero leakage from Book A!
    const d1B = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_B',
      lists: bookB,
      reviewIntervals: [1, 2, 3, 4],
      dailyNewListQuota: 1,
      todayKey: '2027-01-01',
    });
    assert.equal(d1B.activeDay, 1);
    assert.deepEqual(d1B.completedDayDates, {});

    // Return to Book A on Jan 10 (after a 9-day break): MUST land on Day 2 (never multi-jump to Day 10!)
    // And switching review schedule to [1, 2, 4, 7, 15] MUST NOT resurrect old stages or rewrite List 1 & 2's [1,3,7] snapshot!
    const d2A = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_A',
      lists: bookA,
      reviewIntervals: [1, 2, 4, 7, 15],
      dailyNewListQuota: 1,
      todayKey: '2027-01-10',
    });
    assert.equal(d2A.activeDay, 2);
    assert.deepEqual(
      d2A.todayPlan.mandatoryUnits.filter((u) => u.kind === 'mandatory_new').map((u) => u.listId),
      ['book_A_list_3'],
      'Quota change to 1 takes effect on new Day 2'
    );
    assert.deepEqual(
      d2A.todayPlan.mandatoryUnits
        .filter((u) => u.kind === 'mandatory_review')
        .map((u) => `${u.listId}:off${u.reviewOffset}`),
      ['book_A_list_1:off1', 'book_A_list_2:off1']
    );
    assert.deepEqual(d2A.state.firstStudyCompletions['book_A_list_1'].intervalsSnapshot, [1, 3, 7]);
  } finally {
    h.close();
  }
});

// ==========================================================
// P12: Consistency across Plan Sheet, DailyTaskService, Session, Walkman, Quiz (and passive listening never checks in)
// ==========================================================

test('P12: Plan Sheet, Home, DailyTaskService, StudySession, Walkman, and Quiz read identical today lists; Walkman/Quiz/targeted practice never auto-check-in', async () => {
  const h = createSqlitePlanHarness('dev_P12');
  try {
    const lists = h.seedBook('book_p12', 5, 5);
    const intervals = [1, 2, 4, 7, 15];

    // Complete Day 1 (L1) on Dec 16
    const d1 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p12',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      activateTodayIfNeeded: true,
    });
    await h.planRepoMod.completeStudyUnit({
      bookId: 'book_p12',
      day: 1,
      unit: d1.todayPlan.mandatoryUnits[0],
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-16',
      source: 'home',
    });

    // Day 2 (Dec 17): append List 3! Today lists = new [L2, L3] + review [L1]
    await h.planRepoMod.appendNextList({
      bookId: 'book_p12',
      day: 2,
      expectedListId: 'book_p12_list_3',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });

    // Load real DailyTaskService, sessionData, tracks, quizData wired to same SQLite DB
    const dailySvc = loadTs('src/core/scheduler/DailyTaskService.ts', {
      '../database/schema': h.schemaStub,
      '../database/repositories': h.repoMod,
      './EbbinghausScheduler': schedMod,
      './flexiblePlanRepository': h.planRepoMod,
      './reviewScheduleConfig': { loadActiveReviewOffsets: async () => intervals },
    });
    const sessionDataMod = loadTs('src/features/core-study/sessionData.ts', {
      '@core/database/repositories': h.repoMod,
      '@core/scheduler/DailyTaskService': dailySvc,
    });
    const walkmanTypes = loadTs('src/features/ext-walkman/types.ts', {});
    const walkmanSteps = loadTs('src/features/ext-walkman/steps.ts', {
      './types': walkmanTypes,
    });
    const tracksMod = loadTs('src/features/ext-walkman/tracks.ts', {
      '@core/database/repositories': h.repoMod,
      '@core/scheduler/DailyTaskService': dailySvc,
      '@core/scheduler/EbbinghausScheduler': { todayDateKey: () => '2026-12-17' },
      '@core/state/appStore': {
        useAppStore: { getState: () => ({ settings: { activeBookId: 'book_p12', dailyNewListQuota: 1 } }) },
      },
      './steps': walkmanSteps,
    });
    const quizDataMod = loadTs('src/features/ext-quiz-spelling/quizData.ts', {
      '@core/database/repositories': h.repoMod,
      '@core/database/starredWords': { listStarredWordIds: async () => [] },
      '@core/scheduler/DailyTaskService': dailySvc,
    });

    // 1. Plan Sheet projection
    const loaded2 = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p12',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    const proj = flexMod.projectFutureDays({
      state: loaded2.state,
      lists,
      activeReviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    const row2 = proj.rows.find((r) => r.day === 2);
    assert.deepEqual(row2.newLabels, ['List2', 'List3']);
    assert.deepEqual(row2.allReviewItems.map((r) => r.listId), ['book_p12_list_1']);

    // 2. DailyTaskService
    const bundle = await dailySvc.getTodayTaskBundle('2026-12-17', 'book_p12', 1);
    assert.deepEqual(bundle.plannedNewLists.map((l) => l.id), ['book_p12_list_2', 'book_p12_list_3']);
    assert.deepEqual(bundle.dueReviewLists.map((l) => l.id), ['book_p12_list_1']);

    // 3. StudySession (today mode vs targeted list practice)
    const todaySession = await sessionDataMod.loadStudySession({
      dateKey: '2026-12-17',
      bookId: 'book_p12',
      dailyNewListQuota: 1,
      listId: null,
    });
    assert.equal(todaySession.isTargetedListPractice, false);
    assert.equal(todaySession.items.length, 15, '3 lists * 5 words = 15 unique words');

    const targetedSession = await sessionDataMod.loadStudySession({
      dateKey: '2026-12-17',
      bookId: 'book_p12',
      dailyNewListQuota: 1,
      listId: 'book_p12_list_2',
    });
    assert.equal(targetedSession.isTargetedListPractice, true);
    assert.equal(targetedSession.planContext, null);

    // 4. Walkman today tracks (includes L2, L3, L1 deduped by stable ID; never checks in)
    const walkmanRes = await tracksMod.loadWalkmanTracks('today', null);
    assert.equal(walkmanRes.tracks.length, 15);
    assert.ok(walkmanRes.tracks.some((t) => t.word.id === 'book_p12_l3_w1'));
    assert.ok(walkmanRes.tracks.some((t) => t.word.id === 'book_p12_l1_w1'));

    // 5. Quiz today data (includes L2, L3, L1 deduped; never checks in)
    const quizRes = await quizDataMod.loadQuizData(
      { source: 'today', mode: 'spelling', limit: 50 },
      { dateKey: '2026-12-17', bookId: 'book_p12', dailyNewListQuota: 1, shuffle: false }
    );
    assert.equal(quizRes.items.length, 15);

    // Verify neither Walkman nor Quiz checked in Day 2 or wrote any FirstStudyCompletionFact!
    const afterPassive = await h.planRepoMod.loadOrMigrateBookPlan({
      bookId: 'book_p12',
      lists,
      reviewIntervals: intervals,
      dailyNewListQuota: 1,
      todayKey: '2026-12-17',
    });
    assert.equal(afterPassive.completedDayDates['2'], undefined);
    assert.equal(afterPassive.state.firstStudyCompletions['book_p12_list_2'], undefined);
    assert.equal(afterPassive.state.firstStudyCompletions['book_p12_list_3'], undefined);
  } finally {
    h.close();
  }
});
