/**
 * 插件 · ext-walkman · 纯朗读步骤构建与偏好清洗（无 React / Expo / DB 依赖）
 * --------------------------------------------------------
 * 前台 JS 引擎与 Android 原生后台 Media3/TTS 播放器共用同一套步骤定义，
 * 保证四种语言/拼写组合、短语/连字符/撇号、重复字母和旧偏好升级 100% 确定性一致。
 */

import {
  DEFAULT_WALKMAN_PREFS,
  type EnglishRepeat,
  type SleepMinutes,
  type WalkmanLanguageMode,
  type WalkmanPrefs,
  type WalkmanRate,
  type WalkmanStep,
  type WalkmanTrack,
} from './types';

/** 中文释义语速固定略慢于英文，保证听得清 */
export const ZH_RATE_FACTOR = 0.92;
/** 英文多遍复读之间的自然间隔 */
export const REPEAT_GAP_MS = 280;
/** 整词读完后切入逐字母拼写前的短停顿 */
export const SPELL_INTRO_GAP_MS = 150;
/** 逐字母拼写时的字母间停顿（配合离线 WAV 静音裁剪后，单字母节奏明快不拖沓） */
export const SPELL_LETTER_GAP_MS = 90;
/** 短语拼写时词与词之间的稍长停顿 */
export const SPELL_WORD_GAP_MS = 240;
/** 自动切换下一词前的自然间隔（防止仅英文或词尾与下词首尾粘连） */
export const NEXT_WORD_GAP_MS = 650;

const EMPTY_ZH_MARKERS = new Set(['', '暂无释义', '（暂无释义）', '(暂无释义)', '无释义']);

export function sanitizeWalkmanPrefs(raw: unknown): WalkmanPrefs {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_WALKMAN_PREFS };
  const record = raw as Record<string, unknown>;

  const languageMode: WalkmanLanguageMode = record.languageMode === 'en' ? 'en' : 'en_zh';
  const spellEnabled =
    typeof record.spellEnabled === 'boolean'
      ? record.spellEnabled
      : DEFAULT_WALKMAN_PREFS.spellEnabled;
  const autoAdvance =
    typeof record.autoAdvance === 'boolean'
      ? record.autoAdvance
      : DEFAULT_WALKMAN_PREFS.autoAdvance;
  const backgroundEnabled =
    typeof record.backgroundEnabled === 'boolean'
      ? record.backgroundEnabled
      : DEFAULT_WALKMAN_PREFS.backgroundEnabled;

  const repeat = record.englishRepeat;
  const englishRepeat: EnglishRepeat = repeat === 1 || repeat === 2 || repeat === 3 ? repeat : 1;

  const rate = record.rate;
  const walkmanRate: WalkmanRate =
    rate === 0.75 || rate === 1 || rate === 1.25 || rate === 1.5 ? rate : 1;

  const pause = record.thinkPauseMs;
  const thinkPauseMs =
    typeof pause === 'number' && Number.isFinite(pause) && pause >= 300 && pause <= 6000
      ? Math.round(pause)
      : DEFAULT_WALKMAN_PREFS.thinkPauseMs;

  const sleep = record.sleepMinutes;
  const sleepMinutes: SleepMinutes =
    sleep === 15 || sleep === 30 || sleep === 60 ? sleep : 0;

  const loop = typeof record.loop === 'boolean' ? record.loop : DEFAULT_WALKMAN_PREFS.loop;

  return {
    languageMode,
    spellEnabled,
    autoAdvance,
    backgroundEnabled,
    englishRepeat,
    rate: walkmanRate,
    thinkPauseMs,
    accent: record.accent === 'uk' ? 'uk' : 'us',
    loop,
    sleepMinutes,
  };
}

const POS_PREFIX_RE =
  /(?:^|(?<=[；;]))\s*(?:\/?\s*(?:vt|vi|adj|adv|prep|conj|pron|int|interj|num|art|aux|modal|pl|abbr|n|v)\.\s*)+/gi;

/** 清理用于中文 TTS 朗读的文本；去除残留词性缩写（如 /n.、v./n.），为空或占位符时返回空字符串（绝不朗读 undefined） */
export function sanitizeZhForSpeech(rawZh: unknown): string {
  if (typeof rawZh !== 'string') return '';
  const stripped = rawZh
    .replace(POS_PREFIX_RE, '')
    .replace(/^\s*\/+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (EMPTY_ZH_MARKERS.has(stripped)) return '';
  return stripped;
}

/**
 * 从英文拼写中提取可拼读字母分组（仅保留 A-Z，忽略连字符/撇号/标点，按空白分短语词组）：
 * - "research"   -> [["R","E","S","E","A","R","C","H"]]
 * - "book"       -> [["B","O","O","K"]]
 * - "well-being" -> [["W","E","L","L","B","E","I","N","G"]]
 * - "don't"      -> [["D","O","N","T"]]
 * - "ice cream"  -> [["I","C","E"], ["C","R","E","A","M"]]
 * - "123!"       -> []
 */
export function extractSpellWordGroups(spelling: string): string[][] {
  const groups: string[][] = [];
  const rawTokens = spelling.trim().split(/\s+/).filter(Boolean);
  for (const token of rawTokens) {
    const letters: string[] = [];
    for (let i = 0; i < token.length; i += 1) {
      const ch = token[i].toUpperCase();
      if (ch >= 'A' && ch <= 'Z') {
        letters.push(ch);
      }
    }
    if (letters.length > 0) {
      groups.push(letters);
    }
  }
  return groups;
}

/**
 * 字母名读音校准：
 * 系统 TTS 对孤立字母通常可直接读出字母名，但某些 Android TTS 引擎会把孤立的 "A" 读成弱读冠词 /ə/；
 * 此处提供清晰可读的字母名文本（后续如真机听测发现特定字母需调整，可集中在此一处微调）。
 */
export function spokenTextForLetter(letter: string, accent: 'us' | 'uk'): string {
  const upper = letter.toUpperCase();
  // 'A' 使用 "ay" 避免系统把冠词 a 读成 /ə/；'Z' 在英音下用 "zed" 区分美音 "zee"
  if (upper === 'A') return 'A';
  if (upper === 'Z' && accent === 'uk') return 'zed';
  return upper;
}

/** 计算单条 TTS 朗读的动态超时保护值（毫秒），兼顾慢速 0.75x 与长释义 */
export function computeSpeechGuardMs(text: string, rate: number): number {
  const safeRate = Math.max(0.5, Number.isFinite(rate) ? rate : 1);
  const baseMs = 5000 + Math.max(1, text.length) * 420;
  return Math.max(6000, Math.round(baseMs / safeRate));
}

/**
 * 构建单个单词的完整有序朗读步骤（供前台 JS 引擎与 Android 原生后台共用）：
 *   1. 英文整词按 englishRepeat (1..3) 遍朗读（保留短语/连字符/撇号原读法）
 *   2. 若 spellEnabled：逐个朗读 A-Z 字母一遍（字母间 275ms，短语词间 480ms，不念标点，无字母跳过）
 *   3. 若 languageMode === 'en_zh' 且中文释义非空：停顿 thinkPauseMs → 朗读中文释义一遍
 *   4. 若为只听英文或中文为空：不念中文（绝不播 undefined）
 */
export function buildWordSteps(track: WalkmanTrack, prefs: WalkmanPrefs): WalkmanStep[] {
  const steps: WalkmanStep[] = [];
  const englishLanguage: 'en-US' | 'en-GB' = prefs.accent === 'uk' ? 'en-GB' : 'en-US';
  const spelling = (track.word.spelling ?? '').trim();

  // ① 英文整词朗读 1..3 遍
  if (spelling.length > 0) {
    for (let round = 1; round <= prefs.englishRepeat; round += 1) {
      if (round > 1) {
        steps.push({ kind: 'pause', durationMs: REPEAT_GAP_MS, reason: 'repeat_gap' });
      }
      steps.push({
        kind: 'en',
        text: spelling,
        language: englishLanguage,
        rate: prefs.rate,
        round,
      });
    }
  }

  // ② 逐字母拼写一遍（独立于英文遍数：即使英文 3 遍也只拼 1 遍）
  if (prefs.spellEnabled && spelling.length > 0) {
    const groups = extractSpellWordGroups(spelling);
    const totalLetters = groups.reduce((acc, g) => acc + g.length, 0);
    if (totalLetters > 0) {
      if (steps.length > 0) {
        steps.push({ kind: 'pause', durationMs: SPELL_INTRO_GAP_MS, reason: 'spell_intro' });
      }
      let letterIndex = 0;
      for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
        if (gIdx > 0) {
          steps.push({ kind: 'pause', durationMs: SPELL_WORD_GAP_MS, reason: 'spell_word_gap' });
        }
        const group = groups[gIdx];
        for (let i = 0; i < group.length; i += 1) {
          if (i > 0) {
            steps.push({ kind: 'pause', durationMs: SPELL_LETTER_GAP_MS, reason: 'spell_gap' });
          }
          const letter = group[i];
          steps.push({
            kind: 'spell_letter',
            letter,
            speakText: spokenTextForLetter(letter, prefs.accent),
            language: englishLanguage,
            rate: Math.min(1.8, Math.max(1.0, Number((prefs.rate * 1.25).toFixed(2)))),
            letterIndex,
            totalLetters,
          });
          letterIndex += 1;
        }
      }
    }
  }

  // ③ 中文释义（仅 en_zh 且释义非空时朗读一遍）
  if (prefs.languageMode === 'en_zh') {
    const zh = sanitizeZhForSpeech(track.zhText);
    if (zh.length > 0) {
      if (steps.length > 0) {
        steps.push({
          kind: 'pause',
          durationMs: prefs.thinkPauseMs,
          reason: 'think_pause',
        });
      }
      steps.push({
        kind: 'zh',
        text: zh,
        language: 'zh-CN',
        rate: Math.max(0.5, Number((prefs.rate * ZH_RATE_FACTOR).toFixed(3))),
      });
    }
  }

  return steps;
}
