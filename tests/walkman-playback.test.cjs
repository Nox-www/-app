// Run with: node --test tests/walkman-playback.test.cjs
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

const typesMod = loadTs('src/features/ext-walkman/types.ts', {});
const stepsMod = loadTs('src/features/ext-walkman/steps.ts', {
  './types': typesMod,
});
const engineMod = loadTs('src/features/ext-walkman/engine.ts', {
  'expo-speech': { speak: () => {}, stop: () => {} },
  '@core/database/PluginKVStore': { PluginKVStore: { get: async () => null, set: async () => {} } },
  './steps': stepsMod,
  './types': typesMod,
});

function makeTrack(id, spelling, zhText = '测试释义') {
  return {
    word: {
      id,
      spelling,
      meanings: zhText ? [{ pos: 'n.', zh: zhText }] : [],
      updatedAt: 1000,
    },
    zhText,
  };
}

/** 假时钟 + 假语音驱动（精确记录每次 speak/stop 调用，支持手动延迟完成或制造迟到旧回调） */
function createFakeWalkmanRig() {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  const intervals = new Map();
  const spokenCalls = [];
  let stopCount = 0;
  let activeUtterance = null;
  let autoCompleteSpeech = true;
  let speechDurationMs = 50;

  const scheduleTimeout = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { id, runAt: now + Math.max(0, ms), fn });
    return id;
  };
  const cancelTimeout = (id) => {
    timers.delete(id);
  };
  const scheduleInterval = (fn, ms) => {
    const id = nextId++;
    intervals.set(id, { id, every: Math.max(1, ms), nextAt: now + Math.max(1, ms), fn });
    return id;
  };
  const cancelInterval = (id) => {
    intervals.delete(id);
  };

  async function flushMicrotasks(rounds = 8) {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  }

  async function advanceBy(ms) {
    await flushMicrotasks();
    const target = now + ms;
    while (true) {
      let nextEventTime = Infinity;
      let kind = null;
      let entry = null;

      for (const t of timers.values()) {
        if (t.runAt <= target && t.runAt < nextEventTime) {
          nextEventTime = t.runAt;
          kind = 'timeout';
          entry = t;
        }
      }
      for (const iv of intervals.values()) {
        if (iv.nextAt <= target && iv.nextAt < nextEventTime) {
          nextEventTime = iv.nextAt;
          kind = 'interval';
          entry = iv;
        }
      }

      if (!entry) break;
      now = nextEventTime;
      if (kind === 'timeout') {
        timers.delete(entry.id);
        entry.fn();
      } else {
        entry.nextAt += entry.every;
        entry.fn();
      }
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  const drivers = {
    speak: (text, opts) => {
      const record = { text, language: opts.language, rate: opts.rate, opts, finished: false };
      spokenCalls.push(record);
      activeUtterance = record;
      if (autoCompleteSpeech) {
        scheduleTimeout(() => {
          if (!record.finished) {
            record.finished = true;
            opts.onDone();
          }
        }, speechDurationMs);
      }
    },
    stopSpeech: () => {
      stopCount += 1;
      activeUtterance = null;
    },
    now: () => now,
    setTimeout: scheduleTimeout,
    clearTimeout: cancelTimeout,
    setInterval: scheduleInterval,
    clearInterval: cancelInterval,
  };

  return {
    drivers,
    spokenCalls,
    getStopCount: () => stopCount,
    getActiveUtterance: () => activeUtterance,
    setAutoCompleteSpeech: (v) => {
      autoCompleteSpeech = v;
    },
    advanceBy,
    flushMicrotasks,
  };
}

// ==========================================================
// 1. All 4 combinations (languageMode x spellEnabled) on "research"
// ==========================================================

test('D2: 4 combinations of languageMode x spellEnabled produce exact spoken sequence for research', async () => {
  const track = makeTrack('w_research', 'research', '研究，调查');

  const cases = [
    {
      name: 'en + spell OFF',
      prefs: { languageMode: 'en', spellEnabled: false, autoAdvance: false, englishRepeat: 1 },
      expected: [['research', 'en-US']],
    },
    {
      name: 'en + spell ON',
      prefs: { languageMode: 'en', spellEnabled: true, autoAdvance: false, englishRepeat: 1 },
      expected: [
        ['research', 'en-US'],
        ['R', 'en-US'],
        ['E', 'en-US'],
        ['S', 'en-US'],
        ['E', 'en-US'],
        ['A', 'en-US'],
        ['R', 'en-US'],
        ['C', 'en-US'],
        ['H', 'en-US'],
      ],
    },
    {
      name: 'en_zh + spell OFF',
      prefs: { languageMode: 'en_zh', spellEnabled: false, autoAdvance: false, englishRepeat: 1 },
      expected: [
        ['research', 'en-US'],
        ['研究，调查', 'zh-CN'],
      ],
    },
    {
      name: 'en_zh + spell ON',
      prefs: { languageMode: 'en_zh', spellEnabled: true, autoAdvance: false, englishRepeat: 1 },
      expected: [
        ['research', 'en-US'],
        ['R', 'en-US'],
        ['E', 'en-US'],
        ['S', 'en-US'],
        ['E', 'en-US'],
        ['A', 'en-US'],
        ['R', 'en-US'],
        ['C', 'en-US'],
        ['H', 'en-US'],
        ['研究，调查', 'zh-CN'],
      ],
    },
  ];

  for (const tc of cases) {
    const rig = createFakeWalkmanRig();
    const engine = new engineMod.WalkmanEngine(
      { ...typesMod.DEFAULT_WALKMAN_PREFS, ...tc.prefs },
      rig.drivers
    );
    engine.load([track], 'Test');
    assert.equal(rig.spokenCalls.length, 0, `${tc.name}: load() must NOT auto-play`);

    engine.play();
    await rig.advanceBy(10_000);
    assert.deepEqual(
      rig.spokenCalls.map((c) => [c.text, c.language]),
      tc.expected,
      tc.name
    );
    assert.equal(engine.getSnapshot().status, 'paused');
    engine.dispose();
  }
});

// ==========================================================
// 2. englishRepeat=3 spells ONCE; book (double O), well-being, don't, phrase, empty zh
// ==========================================================

test('D2: englishRepeat=3 spells only once; book double-O, well-being, don\'t, phrases, and empty zh handled cleanly', () => {
  // englishRepeat = 3 + spellEnabled = true -> 3 full en, 1 spell pass, 1 zh
  const stepsResearch = stepsMod.buildWordSteps(
    makeTrack('w1', 'research', '研究'),
    { ...typesMod.DEFAULT_WALKMAN_PREFS, englishRepeat: 3, spellEnabled: true, languageMode: 'en_zh' }
  );
  assert.equal(stepsResearch.filter((s) => s.kind === 'en').length, 3);
  assert.deepEqual(
    stepsResearch.filter((s) => s.kind === 'spell_letter').map((s) => s.letter),
    ['R', 'E', 'S', 'E', 'A', 'R', 'C', 'H']
  );
  assert.equal(stepsResearch.filter((s) => s.kind === 'zh').length, 1);

  // book -> two separate O calls with crisp inter-letter pause (real-device tuned)
  const stepsBook = stepsMod.buildWordSteps(
    makeTrack('w2', 'book', '书'),
    { ...typesMod.DEFAULT_WALKMAN_PREFS, spellEnabled: true, languageMode: 'en' }
  );
  assert.deepEqual(
    stepsBook.filter((s) => s.kind === 'spell_letter').map((s) => s.letter),
    ['B', 'O', 'O', 'K']
  );
  const spellGaps = stepsBook.filter((s) => s.kind === 'pause' && s.reason === 'spell_gap');
  assert.equal(spellGaps.length, 3);
  assert.ok(spellGaps.every((g) => g.durationMs >= 60 && g.durationMs <= 160));
  assert.equal(stepsMod.sanitizeZhForSpeech('/n. 返回，归还'), '返回，归还');
  assert.equal(stepsMod.sanitizeZhForSpeech('v. /n. 返回，归还'), '返回，归还');
  assert.equal(stepsMod.sanitizeZhForSpeech('注意到；n. 通知，公告'), '注意到；通知，公告');

  // well-being -> full word keeps hyphen, spell only A-Z (no punctuation)
  const stepsHyphen = stepsMod.buildWordSteps(
    makeTrack('w3', 'well-being', '幸福'),
    { ...typesMod.DEFAULT_WALKMAN_PREFS, spellEnabled: true, languageMode: 'en' }
  );
  assert.equal(stepsHyphen.find((s) => s.kind === 'en').text, 'well-being');
  assert.deepEqual(
    stepsHyphen.filter((s) => s.kind === 'spell_letter').map((s) => s.letter),
    ['W', 'E', 'L', 'L', 'B', 'E', 'I', 'N', 'G']
  );

  // don't -> full word keeps apostrophe, spell only A-Z
  const stepsApos = stepsMod.buildWordSteps(
    makeTrack('w4', "don't", '不要'),
    { ...typesMod.DEFAULT_WALKMAN_PREFS, spellEnabled: true, languageMode: 'en' }
  );
  assert.equal(stepsApos.find((s) => s.kind === 'en').text, "don't");
  assert.deepEqual(
    stepsApos.filter((s) => s.kind === 'spell_letter').map((s) => s.letter),
    ['D', 'O', 'N', 'T']
  );

  // Phrase "ice cream" -> word gap between E and C
  const stepsPhrase = stepsMod.buildWordSteps(
    makeTrack('w5', 'ice cream', '冰淇淋'),
    { ...typesMod.DEFAULT_WALKMAN_PREFS, spellEnabled: true, languageMode: 'en' }
  );
  assert.ok(stepsPhrase.some((s) => s.kind === 'pause' && s.reason === 'spell_word_gap'));
  assert.deepEqual(
    stepsPhrase.filter((s) => s.kind === 'spell_letter').map((s) => s.letter),
    ['I', 'C', 'E', 'C', 'R', 'E', 'A', 'M']
  );

  // Empty zh or '暂无释义' -> skipped completely, NEVER speaks undefined
  const stepsEmptyZh = stepsMod.buildWordSteps(
    makeTrack('w6', 'echo', ''),
    { ...typesMod.DEFAULT_WALKMAN_PREFS, languageMode: 'en_zh', spellEnabled: false }
  );
  assert.equal(stepsEmptyZh.filter((s) => s.kind === 'zh').length, 0);
  const stepsPlaceholderZh = stepsMod.buildWordSteps(
    makeTrack('w7', 'echo', '暂无释义'),
    { ...typesMod.DEFAULT_WALKMAN_PREFS, languageMode: 'en_zh', spellEnabled: false }
  );
  assert.equal(stepsPlaceholderZh.filter((s) => s.kind === 'zh').length, 0);

  // Non-alphabetic token -> skips spelling safely
  const stepsNoLetters = stepsMod.buildWordSteps(
    makeTrack('w8', '2026!', '年份'),
    { ...typesMod.DEFAULT_WALKMAN_PREFS, languageMode: 'en_zh', spellEnabled: true }
  );
  assert.equal(stepsNoLetters.filter((s) => s.kind === 'spell_letter').length, 0);
  assert.equal(stepsNoLetters.filter((s) => s.kind === 'zh').length, 1);
});

// ==========================================================
// 3. autoAdvance=false & loop=true stops on current word; last word behavior
// ==========================================================

test('D2: autoAdvance=false overrides loop=true and stays on current word; last word respects loop toggle', async () => {
  const t1 = makeTrack('w1', 'book', '书');
  const t2 = makeTrack('w2', 'pen', '钢笔');

  // Case A: autoAdvance=false, loop=true -> stops on word 0, play replays word 0, next moves to word 1 paused
  const rigA = createFakeWalkmanRig();
  const engA = new engineMod.WalkmanEngine(
    { ...typesMod.DEFAULT_WALKMAN_PREFS, languageMode: 'en_zh', spellEnabled: true, autoAdvance: false, loop: true },
    rigA.drivers
  );
  engA.load([t1, t2], 'Two');
  engA.play();
  await rigA.advanceBy(10_000);
  assert.equal(engA.getSnapshot().index, 0);
  assert.equal(engA.getSnapshot().status, 'paused');
  assert.ok(!rigA.spokenCalls.some((c) => c.text === 'pen'), 'Must NOT advance to word 2 when autoAdvance=false');

  // Pressing play replays word 0
  const countBefore = rigA.spokenCalls.length;
  engA.play();
  await rigA.advanceBy(10_000);
  assert.equal(engA.getSnapshot().index, 0);
  assert.ok(rigA.spokenCalls.length > countBefore);

  // Pressing next while paused selects word 1 and stays paused
  engA.next();
  assert.equal(engA.getSnapshot().index, 1);
  assert.equal(engA.getSnapshot().status, 'paused');
  engA.dispose();

  // Case B: autoAdvance=true, loop=false -> plays word 0 -> word 1 -> finishes cleanly
  const rigB = createFakeWalkmanRig();
  const engB = new engineMod.WalkmanEngine(
    { ...typesMod.DEFAULT_WALKMAN_PREFS, languageMode: 'en', spellEnabled: false, autoAdvance: true, loop: false },
    rigB.drivers
  );
  engB.load([t1, t2], 'Two');
  engB.play();
  await rigB.advanceBy(10_000);
  assert.deepEqual(rigB.spokenCalls.map((c) => c.text), ['book', 'pen']);
  assert.equal(engB.getSnapshot().status, 'finished');
  assert.equal(engB.getSnapshot().index, 1);
  engB.dispose();

  // Case C: autoAdvance=true, loop=true -> wraps around to word 0
  const rigC = createFakeWalkmanRig();
  const engC = new engineMod.WalkmanEngine(
    { ...typesMod.DEFAULT_WALKMAN_PREFS, languageMode: 'en', spellEnabled: false, autoAdvance: true, loop: true },
    rigC.drivers
  );
  engC.load([t1, t2], 'Two');
  engC.play();
  await rigC.advanceBy(2200);
  assert.deepEqual(rigC.spokenCalls.slice(0, 3).map((c) => c.text), ['book', 'pen', 'book']);
  engC.dispose();
});

// ==========================================================
// 4. Skip mid-spell, late stale callback ignored, pause/resume mid-spell, sleep timer priority
// ==========================================================

test('D2: skip mid-spell invalidates late stale callback, pause/resume continues from interrupted letter, sleep timer stops everything', async () => {
  const t1 = makeTrack('w1', 'book', '书');
  const t2 = makeTrack('w2', 'cat', '猫');
  const t3 = makeTrack('w3', 'dog', '狗');

  // A. Manual utterance completion: skip mid-spell and fire STALE onDone from word 1
  const rig = createFakeWalkmanRig();
  rig.setAutoCompleteSpeech(false);
  const eng = new engineMod.WalkmanEngine(
    { ...typesMod.DEFAULT_WALKMAN_PREFS, languageMode: 'en', spellEnabled: true, autoAdvance: true, loop: false },
    rig.drivers
  );
  eng.load([t1, t2, t3], 'Three');
  eng.play();
  await rig.flushMicrotasks();
  assert.equal(rig.getActiveUtterance().text, 'book');
  rig.getActiveUtterance().opts.onDone();
  await rig.advanceBy(300); // spell_intro -> letter 'B'
  const staleLetterB = rig.getActiveUtterance();
  assert.equal(staleLetterB.text, 'B');
  assert.equal(eng.getSnapshot().phase, 'spell');
  assert.equal(eng.getSnapshot().spellLetterIndex, 0);

  // Skip to next word mid-spell
  eng.next();
  await rig.flushMicrotasks();
  assert.equal(eng.getSnapshot().index, 1);
  assert.equal(rig.getActiveUtterance().text, 'cat');

  // Fire stale onDone from old letter 'B' -> MUST be completely ignored!
  const callsBeforeStale = rig.spokenCalls.length;
  staleLetterB.opts.onDone();
  await rig.advanceBy(500);
  assert.equal(rig.spokenCalls.length, callsBeforeStale, 'Stale onDone callback MUST NOT trigger extra speech or advance');
  assert.equal(eng.getSnapshot().index, 1);

  // B. Pause mid-spell on 'cat' -> resume replays at most interrupted letter (NOT whole word 'cat')
  rig.getActiveUtterance().opts.onDone(); // 'cat' done
  await rig.advanceBy(300); // 'C'
  rig.getActiveUtterance().opts.onDone(); // 'C' done
  await rig.advanceBy(300); // 'A'
  assert.equal(rig.getActiveUtterance().text, 'A');
  assert.equal(eng.getSnapshot().spellLetterIndex, 1);

  eng.pause();
  assert.equal(eng.getSnapshot().status, 'paused');
  const callsAfterPause = rig.spokenCalls.length;

  // Resume -> must speak 'A' (the interrupted letter), NOT restart 'cat' or 'C'!
  eng.play();
  await rig.flushMicrotasks();
  assert.equal(rig.spokenCalls.length, callsAfterPause + 1);
  assert.equal(rig.spokenCalls[callsAfterPause].text, 'A', 'Resume after pause mid-spell must resume at interrupted letter');
  eng.dispose();

  // C. Sleep timer priority > autoAdvance & loop
  const rigSleep = createFakeWalkmanRig();
  const engSleep = new engineMod.WalkmanEngine(
    { ...typesMod.DEFAULT_WALKMAN_PREFS, languageMode: 'en', spellEnabled: false, autoAdvance: true, loop: true },
    rigSleep.drivers
  );
  engSleep.load([t1, t2], 'Sleep');
  engSleep.updatePrefs({ sleepMinutes: 15 });
  engSleep.play();
  await rigSleep.advanceBy(15 * 60 * 1000 + 2000);
  assert.equal(engSleep.getSnapshot().status, 'finished');
  assert.equal(engSleep.getSnapshot().sleepRemainingMs, null);
  const countAtSleepEnd = rigSleep.spokenCalls.length;
  await rigSleep.advanceBy(5000);
  assert.equal(rigSleep.spokenCalls.length, countAtSleepEnd, 'No audio may play after sleep timer expires');
  engSleep.dispose();
});

// ==========================================================
// 5. Legacy prefs upgrade + explicit false preserved + sync reload preserves current wordId
// ==========================================================

test('D2: legacy prefs upgrade fills defaults without clobbering explicit false; sync reload keeps current wordId and stops if source deleted', async () => {
  const upgraded = stepsMod.sanitizeWalkmanPrefs({
    englishRepeat: 2,
    rate: 1.25,
    thinkPauseMs: 1200,
    accent: 'uk',
    loop: false,
    sleepMinutes: 30,
  });
  assert.equal(upgraded.languageMode, 'en_zh');
  assert.equal(upgraded.spellEnabled, false);
  assert.equal(upgraded.autoAdvance, true);
  assert.equal(upgraded.backgroundEnabled, true);
  assert.equal(upgraded.loop, false, 'Explicit loop: false MUST NEVER be swallowed by || true');
  assert.equal(upgraded.accent, 'uk');
  assert.equal(upgraded.englishRepeat, 2);

  const allExplicitFalse = stepsMod.sanitizeWalkmanPrefs({
    languageMode: 'en',
    spellEnabled: false,
    autoAdvance: false,
    backgroundEnabled: false,
    loop: false,
  });
  assert.equal(allExplicitFalse.languageMode, 'en');
  assert.equal(allExplicitFalse.autoAdvance, false);
  assert.equal(allExplicitFalse.backgroundEnabled, false);
  assert.equal(allExplicitFalse.loop, false);

  // Sync reload preserves current wordId even when queue prepends new words
  const rig = createFakeWalkmanRig();
  rig.setAutoCompleteSpeech(false);
  const eng = new engineMod.WalkmanEngine(typesMod.DEFAULT_WALKMAN_PREFS, rig.drivers);
  const w1 = makeTrack('w1', 'alpha', '阿尔法');
  const w2 = makeTrack('w2', 'beta', '贝塔');
  const w0 = makeTrack('w0', 'zero', '零');
  eng.load([w1, w2], 'Today');
  eng.jumpTo(1); // on 'beta'
  eng.play();
  await rig.flushMicrotasks();
  assert.equal(eng.getSnapshot().wordId, 'w2');
  const speakCount = rig.spokenCalls.length;

  // Sync inserts w0 at front -> index shifts from 1 to 2, wordId stays w2, does NOT restart!
  eng.reloadPreservingCurrent([w0, w1, w2], 'Today Updated', false);
  assert.equal(eng.getSnapshot().index, 2);
  assert.equal(eng.getSnapshot().wordId, 'w2');
  assert.equal(eng.getSnapshot().status, 'playing');
  assert.equal(rig.spokenCalls.length, speakCount, 'Queue refresh must NOT interrupt or restart active word');

  // Deleted source stops playback cleanly and surfaces message
  eng.reloadPreservingCurrent([], 'Deleted', true);
  assert.equal(eng.getSnapshot().status, 'error');
  assert.ok(eng.getSnapshot().error.includes('删除'));
  eng.dispose();
});
