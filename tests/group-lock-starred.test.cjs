// Run with: node --test tests/group-lock-starred.test.cjs
// Covers Group Lock Mode + Starred Words / Starred Group + Vocab/Quiz collection rules.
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

const groupLock = loadTs('src/features/core-study/groupLock.ts', {});
const localSettings = loadTs('src/core/database/localSettings.ts', {});

function makeIds(n) {
  return Array.from({ length: n }, (_, i) => `w${i + 1}`);
}

test('Group Lock partitions sequentially by X with remainder group, locks membership, and preserves order on unlock', () => {
  const ids25 = makeIds(25);
  const preview = groupLock.formatGroupPartitionPreview(25, 10);
  assert.equal(preview.groupCount, 3);
  assert.deepEqual(preview.sizes, [10, 10, 5]);
  assert.equal(preview.summary, '3 组（10 + 10 + 5）');

  const locked = groupLock.createLockedUnitState(ids25, 10, {}, undefined, 1000);
  assert.equal(locked.locked, true);
  assert.equal(locked.groupSize, 10);
  assert.equal(locked.groups.length, 3);
  assert.deepEqual(locked.groups[0].wordIds, makeIds(10));
  assert.deepEqual(locked.groups[1].wordIds, ids25.slice(10, 20));
  assert.deepEqual(locked.groups[2].wordIds, ids25.slice(20, 25));

  // Shuffle only group 2 -> group 1 and group 3 remain completely unchanged
  const afterG2Shuffle = groupLock.shuffleWithinGroup(locked, 'g2', () => 0.25, 2000);
  assert.deepEqual(afterG2Shuffle.groups[0].wordIds, locked.groups[0].wordIds);
  assert.deepEqual(afterG2Shuffle.groups[2].wordIds, locked.groups[2].wordIds);
  assert.deepEqual(
    afterG2Shuffle.groups[1].wordIds.slice().sort(),
    locked.groups[1].wordIds.slice().sort(),
    'Group 2 keeps exact same members'
  );
  assert.notDeepEqual(
    afterG2Shuffle.groups[1].wordIds,
    locked.groups[1].wordIds,
    'Group 2 intra-group order actually changes'
  );
  assert.equal(afterG2Shuffle.groups[1].maskOverride.mode, 'mask_en');
  assert.deepEqual(afterG2Shuffle.groups[1].maskOverride.revealedIds, {});
  assert.equal(afterG2Shuffle.groups[0].maskOverride, null);
  assert.equal(afterG2Shuffle.groups[2].maskOverride, null);

  // Global shuffle while locked never moves words across groups
  const afterAllShuffle = groupLock.shuffleAllGroupsInPlace(afterG2Shuffle, () => 0.1, 3000);
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(
      afterAllShuffle.groups[i].wordIds.slice().sort(),
      locked.groups[i].wordIds.slice().sort(),
      `Group ${i + 1} membership stays strictly locked`
    );
    assert.equal(afterAllShuffle.groups[i].maskOverride.mode, 'mask_en');
  }

  // Unlock preserves exact current intra-group arrangement without re-sorting
  const { nextState, preservedWordOrder } = groupLock.unlockUnitState(afterAllShuffle, 4000);
  assert.equal(nextState.locked, false);
  assert.deepEqual(
    preservedWordOrder,
    afterAllShuffle.groups.flatMap((g) => g.wordIds)
  );
});

test('Manual show/hide English and repeated intra-group shuffle work per-group independently', () => {
  const locked = groupLock.createLockedUnitState(makeIds(12), 6, {}, undefined, 1000);

  // Shuffle g1 -> masks English in g1
  const s1 = groupLock.shuffleWithinGroup(locked, 'g1', () => 0.3, 2000);
  assert.equal(
    groupLock.isGroupEnglishCurrentlyMasked(s1.groups[0].maskOverride, s1.groups[0].wordIds, 'mask_zh', {}),
    true
  );

  // Reveal one word in g1
  const rev = groupLock.revealWordInSection(s1, 'g1', 'w1', 2100);
  assert.equal(rev.handledLocally, true);
  assert.equal(
    groupLock.resolveSectionRowDisplay(rev.nextState, 'g1', 'w1', 'mask_zh', {}).isRevealed,
    true
  );
  assert.equal(
    groupLock.resolveSectionRowDisplay(rev.nextState, 'g1', 'w2', 'mask_zh', {}).isRevealed,
    false
  );

  // Manual toggle -> shows all English in g1 only
  const unmasked = groupLock.toggleGroupEnglishMask(rev.nextState, 'g1', 'mask_zh', {}, 2200);
  assert.equal(unmasked.maskedNow, false);
  assert.equal(unmasked.nextState.groups[0].maskOverride.mode, 'show_all');
  assert.equal(unmasked.nextState.groups[1].maskOverride, null);

  // Manual toggle again -> masks all English in g1 again
  const remasked = groupLock.toggleGroupEnglishMask(unmasked.nextState, 'g1', 'mask_zh', {}, 2300);
  assert.equal(remasked.maskedNow, true);
  assert.equal(remasked.nextState.groups[0].maskOverride.mode, 'mask_en');

  // Repeat shuffle resets revealedIds so all words in g1 are masked again
  const s2 = groupLock.shuffleWithinGroup(rev.nextState, 'g1', () => 0.6, 2400);
  assert.equal(
    groupLock.resolveSectionRowDisplay(s2, 'g1', 'w1', 'mask_zh', {}).isRevealed,
    false
  );
});

test('Starred Group auto-generates at end, syncs live on star/unstar, hides when empty, and isolates order & mask from regular groups', () => {
  const ids30 = makeIds(30);
  const starredMap = { w2: true, w7: true, w14: true, w21: true, w29: true };
  const locked = groupLock.createLockedUnitState(ids30, 10, starredMap, undefined, 1000);

  // 3 regular groups (10 each) + 5 starred words in Starred Group, while remaining in original groups
  assert.equal(locked.groups.length, 3);
  assert.deepEqual(locked.starredGroup.orderedWordIds, ['w2', 'w7', 'w14', 'w21', 'w29']);
  assert.ok(locked.groups[0].wordIds.includes('w2'));
  assert.ok(locked.groups[2].wordIds.includes('w29'));

  // Shuffle Starred Group -> ONLY Starred Group reorders & masks English; regular groups untouched
  const shuffledStar = groupLock.shuffleWithinGroup(
    locked,
    groupLock.STARRED_GROUP_ID,
    () => 0.2,
    2000
  );
  assert.notDeepEqual(shuffledStar.starredGroup.orderedWordIds, locked.starredGroup.orderedWordIds);
  assert.equal(shuffledStar.starredGroup.maskOverride.mode, 'mask_en');
  assert.deepEqual(shuffledStar.groups, locked.groups);

  // Reveal w2 inside Starred Group -> does NOT reveal w2 inside g1 (mask independence)
  const starRev = groupLock.revealWordInSection(
    shuffledStar,
    groupLock.STARRED_GROUP_ID,
    'w2',
    2100
  );
  assert.equal(
    groupLock.resolveSectionRowDisplay(
      starRev.nextState,
      groupLock.STARRED_GROUP_ID,
      'w2',
      'mask_zh',
      {}
    ).isRevealed,
    true
  );
  assert.equal(
    groupLock.resolveSectionRowDisplay(starRev.nextState, 'g1', 'w2', 'mask_zh', {}).isRevealed,
    false
  );
  assert.equal(
    groupLock.resolveSectionRowDisplay(starRev.nextState, 'g1', 'w2', 'mask_zh', {}).displayMode,
    'mask_zh'
  );

  // Unstar w2 -> removed from Starred Group, STILL in g1 in exact same position
  const withoutW2 = { ...starredMap, w2: false };
  const afterUnstar = groupLock.reconcileLockedUnitState(starRev.nextState, ids30, withoutW2);
  assert.equal(afterUnstar.starredGroup.orderedWordIds.includes('w2'), false);
  assert.equal(afterUnstar.starredGroup.orderedWordIds.length, 4);
  assert.equal(afterUnstar.groups[0].wordIds[1], 'w2');

  // Star w30 -> added live to Starred Group preserving existing shuffled order of remaining 4
  const withW30 = { ...withoutW2, w30: true };
  const afterStar = groupLock.reconcileLockedUnitState(afterUnstar, ids30, withW30);
  assert.equal(afterStar.starredGroup.orderedWordIds.length, 5);
  assert.equal(afterStar.starredGroup.orderedWordIds[4], 'w30');

  // Unstar all -> Starred Group empties (auto-hides in UI) without touching regular groups
  const afterClearAll = groupLock.reconcileLockedUnitState(afterStar, ids30, {});
  assert.deepEqual(afterClearAll.starredGroup.orderedWordIds, []);
  assert.equal(afterClearAll.groups.length, 3);
  assert.equal(afterClearAll.groups.reduce((s, g) => s + g.wordIds.length, 0), 30);

  // Unlock then re-lock -> restores Starred Group from persisted starredMap
  const unlocked = groupLock.unlockUnitState(afterStar, 3000);
  const relocked = groupLock.createLockedUnitState(
    unlocked.preservedWordOrder,
    10,
    withW30,
    unlocked.nextState.starredGroup.orderedWordIds,
    4000
  );
  assert.deepEqual(relocked.starredGroup.orderedWordIds, afterStar.starredGroup.orderedWordIds);
});

test('starredWords persists via PluginKVStore, syncs per-word LWW across devices, and localSettings keeps group lock device-only', async () => {
  const kv = new Map();
  const starredMod = loadTs('src/core/database/starredWords.ts', {
    './PluginKVStore': {
      PluginKVStore: {
        get: async (p, k) => kv.get(`${p}::${k}`) ?? null,
        set: async (p, k, v) => {
          kv.set(`${p}::${k}`, JSON.parse(JSON.stringify(v)));
        },
      },
    },
  });

  const events = [];
  const unsub = starredMod.subscribeStarredWords((snap) => {
    events.push(starredMod.extractStarredWordIds(snap));
  });

  try {
    const r1 = await starredMod.toggleWordStarred('w1', 1000);
    assert.equal(r1.starred, true);
    const r2 = await starredMod.toggleWordStarred('w2', 2000);
    assert.equal(r2.starred, true);
    const r3 = await starredMod.toggleWordStarred('w1', 3000);
    assert.equal(r3.starred, false);

    // Survives cold reload (clearing memory cache)
    starredMod.clearStarredWordsMemoryCache();
    const reloaded = await starredMod.listStarredWordIds(true);
    assert.deepEqual(reloaded, ['w2']);
    assert.equal(events.length, 3);
  } finally {
    unsub();
  }

  // Cross-device per-word LWW merge
  const phone = {
    entries: {
      w1: { starred: true, updatedAt: 1000 },
      w2: { starred: true, updatedAt: 1500 },
    },
    updatedAt: 1500,
  };
  const pad = {
    entries: {
      w1: { starred: false, updatedAt: 2000 }, // Pad unstarred w1 later
      w3: { starred: true, updatedAt: 1800 }, // Pad starred w3
    },
    updatedAt: 2000,
  };
  const merged = starredMod.mergeStarredWordsSnapshot(phone, pad);
  assert.equal(merged.entries.w1.starred, false);
  assert.equal(merged.entries.w2.starred, true);
  assert.equal(merged.entries.w3.starred, true);

  // Sync boundaries: group lock is device-only, starred words sync across devices
  assert.equal(localSettings.isDeviceOnly('core-study', 'home_group_lock_v1'), true);
  assert.equal(localSettings.isLocalSetting('core-study', 'starred_words_v1'), false);
});

test('Quiz loadQuizData supports starred source and includes mastered + starred + other learned words in notebook (已学单词)', async () => {
  const wordsById = new Map([
    ['w_mastered', { id: 'w_mastered', spelling: 'apple', meanings: [{ pos: 'n.', zh: '苹果' }], updatedAt: 1 }],
    ['w_starred', { id: 'w_starred', spelling: 'ephemeral', meanings: [{ pos: 'adj.', zh: '短暂的' }], updatedAt: 1 }],
    ['w_known', { id: 'w_known', spelling: 'clarity', meanings: [{ pos: 'n.', zh: '清晰' }], updatedAt: 1 }],
    ['w_unlearned', { id: 'w_unlearned', spelling: 'dormant', meanings: [{ pos: 'adj.', zh: '休眠的' }], updatedAt: 1 }],
  ]);

  const progressRows = [
    { wordId: 'w_mastered', colorTag: 'mastered_green', totalReviewCount: 5, unfamiliarCount: 0 },
    { wordId: 'w_known', colorTag: 'known_blue', totalReviewCount: 2, unfamiliarCount: 0 },
    { wordId: 'w_unlearned', colorTag: 'unlearned', totalReviewCount: 0, unfamiliarCount: 0 },
  ];

  const quizData = loadTs('src/features/ext-quiz-spelling/quizData.ts', {
    '@core/database/repositories': {
      countWords: async () => wordsById.size,
      getStudyListById: async () => null,
      getWordsByIds: async (ids) => ids.map((id) => wordsById.get(id)).filter(Boolean),
      listAllWordProgress: async () => progressRows,
      listProgressByWordIds: async () => ({}),
      listStudyListsByBook: async () => [],
      listWords: async () => Array.from(wordsById.values()),
    },
    '@core/database/starredWords': {
      listStarredWordIds: async () => ['w_starred'],
    },
    '@core/scheduler/DailyTaskService': {
      getTodayTaskBundle: async () => ({
        dueReviewWords: [],
        dueReviewLists: [],
        plannedNewLists: [],
        extraNewWords: [],
      }),
    },
  });

  const starredQuiz = await quizData.loadQuizData(
    { source: 'starred', listId: null, wordIds: null, limit: null },
    { dateKey: '2026-12-20', bookId: null, dailyNewListQuota: 1, shuffle: true }
  );
  assert.equal(starredQuiz.title, '星标单词');
  assert.deepEqual(
    starredQuiz.items.map((it) => it.word.id),
    ['w_starred']
  );

  const learnedQuiz = await quizData.loadQuizData(
    { source: 'notebook', listId: null, wordIds: null, limit: null },
    { dateKey: '2026-12-20', bookId: null, dailyNewListQuota: 1, shuffle: true }
  );
  assert.equal(learnedQuiz.title, '已学单词');
  assert.deepEqual(
    learnedQuiz.items.map((it) => it.word.id).sort(),
    ['w_known', 'w_mastered', 'w_starred'],
    '已学单词 must include mastered, starred, and other learned words (and exclude unlearned)'
  );
});
