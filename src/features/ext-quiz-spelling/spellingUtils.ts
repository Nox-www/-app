/**
 * 工单 #08 · 文件 ②  ——  src/features/ext-quiz-spelling/spellingUtils.ts
 * --------------------------------------------------------
 * 拼写默写用到的纯函数（零副作用、零 IO、可直接单测）：
 *
 *   1. resolveSyllables      优先用契约里的 word.syllables；缺失或长度对不上时用
 *                              内置英文音节启发式切分兜底（保证任何词都能给出音节格）。
 *   2. buildHintModel        生成「炭炭式音节拆分提示」格子模型：
 *                              abandon + first_letter -> a | b _ _ | d _ _
 *                              短语（ice cream）里的空格 / 连字符会单独成组，不占字母格。
 *   3. compareSpelling       归一化判分 + 逐字母对错标记（用于错后红绿高亮）。
 *   4. detectAppendedLetters 供系统键盘 / 手写笔输入时识别「本次新增了哪几个字母」，
 *                              从而逐键触发 AudioService.playKeyTap。
 */

import type { Word } from '@core/contracts/types';

import type { HintCell, HintGroup, SyllableHintMode } from './types';

// ==========================================================
// 1. 基础字符工具
// ==========================================================

const LETTER_PATTERN = /[A-Za-z]/;
const VOWEL_LETTERS = new Set<string>(['a', 'e', 'i', 'o', 'u', 'y']);

/** 合法的音节首辅音簇（含单辅音），用于启发式切分时判断「辅音串该归谁」 */
const VALID_ONSETS = new Set<string>([
  'b', 'c', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'm', 'n', 'p', 'q', 'r', 's', 't', 'v', 'w', 'x', 'z',
  'bl', 'br', 'ch', 'cl', 'cr', 'dr', 'dw', 'fl', 'fr', 'gl', 'gr', 'kn', 'ph', 'pl', 'pr',
  'qu', 'sh', 'sk', 'sl', 'sm', 'sn', 'sp', 'st', 'sw', 'th', 'tr', 'tw', 'wh', 'wr',
  'scr', 'shr', 'spl', 'spr', 'squ', 'str', 'thr',
]);

export function isLetterChar(char: string): boolean {
  return LETTER_PATTERN.test(char);
}

/** 只保留 a-z 小写字母（音节切分与校验的统一口径） */
export function lettersOnly(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z]/g, '');
}

/** 取一个字符串里的全部字母（保留原顺序，转小写） */
export function letterCharsOf(raw: string): string[] {
  return Array.from(raw).filter((char) => isLetterChar(char)).map((char) => char.toLowerCase());
}

/**
 * 判分归一化：
 *   去零宽字符 -> 弯引号转直引号 -> 折叠空白 -> 去首尾空白与句末标点 -> 转小写。
 * 保留词内空格与连字符（"ice cream" / "well-known" 必须原样拼对）。
 */
export function normalizeSpellingInput(raw: string): string {
  return raw
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,;:!?\u3002\uff0c\uff1b\uff1a\uff01\uff1f]+$/g, '')
    .trim()
    .toLowerCase();
}

// ==========================================================
// 2. 音节切分（契约数据优先 + 启发式兜底）
// ==========================================================

/**
 * 英文音节启发式切分（仅作为 word.syllables 缺失时的兜底）：
 *   - 元音组 = 音节核；末尾「辅音 + e」的哑音 e 不单独成核（complete -> com|plete）；
 *   - 「辅音 + le」结尾时，-le 单独成音节（apple -> ap|ple）；
 *   - 两核之间的辅音串按「下一音节首音最大化」切分：
 *       VCV   -> V|CV    （abandon -> a|ban|don）
 *       VCCV  -> 若尾部是合法首音簇则归下一音节，否则一分为二（absorb -> ab|sorb）
 */
export function fallbackSyllables(spelling: string): string[] {
  const letters = lettersOnly(spelling);
  if (letters.length === 0) return [];
  if (letters.length <= 3) return [letters];

  const chars = Array.from(letters);
  const isVowelAt = (position: number): boolean => {
    const char = chars[position];
    if (!VOWEL_LETTERS.has(char)) return false;
    // 词首 y 视为辅音（yes / yellow）
    if (char === 'y' && position === 0) return false;
    return true;
  };

  // 末尾「辅音 + le」优先保住 -le 音节，否则按哑音 e 处理
  const endsWithConsonantLe =
    chars.length >= 3 &&
    chars[chars.length - 1] === 'e' &&
    chars[chars.length - 2] === 'l' &&
    !isVowelAt(chars.length - 3);

  // 收集元音组（音节核）区间
  const nuclei: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  while (cursor < chars.length) {
    if (!isVowelAt(cursor)) {
      cursor += 1;
      continue;
    }
    const start = cursor;
    while (cursor < chars.length && isVowelAt(cursor)) {
      cursor += 1;
    }
    nuclei.push({ start, end: cursor - 1 });
  }

  // 哑音 e：词尾 e 单独成核、前面有辅音、且不是唯一音节核时丢弃
  if (!endsWithConsonantLe && nuclei.length >= 2) {
    const last = nuclei[nuclei.length - 1];
    const isTrailingSilentE =
      last.start === chars.length - 1 &&
      last.end === chars.length - 1 &&
      chars[last.start] === 'e' &&
      last.start > 0 &&
      !isVowelAt(last.start - 1);
    if (isTrailingSilentE) {
      nuclei.pop();
    }
  }

  if (nuclei.length <= 1) {
    return [letters];
  }

  const splitPoints: number[] = [];
  for (let i = 0; i < nuclei.length - 1; i += 1) {
    const runStart = nuclei[i].end + 1;
    const runEnd = nuclei[i + 1].start - 1;
    const runLength = runEnd - runStart + 1;
    if (runLength <= 0) continue;
    const run = chars.slice(runStart, runEnd + 1).join('');
    const onsetLength = longestOnsetSuffix(run);
    splitPoints.push(runStart + (runLength - onsetLength));
  }

  const syllables: string[] = [];
  let previous = 0;
  for (const point of splitPoints) {
    if (point <= previous || point >= chars.length) continue;
    syllables.push(chars.slice(previous, point).join(''));
    previous = point;
  }
  syllables.push(chars.slice(previous).join(''));

  return syllables.filter((part) => part.length > 0);
}

/** 辅音串里「能当下一音节首音」的最长后缀长度（至少 1） */
function longestOnsetSuffix(run: string): number {
  const maxTake = Math.min(3, run.length);
  for (let take = maxTake; take >= 2; take -= 1) {
    const suffix = run.slice(run.length - take);
    if (VALID_ONSETS.has(suffix)) return take;
  }
  return 1;
}

/**
 * 解析一个词的音节数组（返回值只含小写字母，且各段长度之和 === 单词字母总数）。
 * 契约里的 word.syllables 校验通过就直接用；否则启发式兜底；短语逐词切分后拼接。
 */
export function resolveSyllables(word: Word): string[] {
  const target = lettersOnly(word.spelling);
  if (target.length === 0) return [];

  const given = (word.syllables !== undefined ? word.syllables : [])
    .map((part) => lettersOnly(part))
    .filter((part) => part.length > 0);
  if (given.length >= 2 && given.join('') === target) {
    return given;
  }

  const tokens = word.spelling
    .trim()
    .toLowerCase()
    .split(/[^a-z']+/)
    .filter((token) => token.length > 0);
  if (tokens.length > 1) {
    const merged: string[] = [];
    for (const token of tokens) {
      for (const part of fallbackSyllables(token)) {
        merged.push(part);
      }
    }
    return merged.length > 0 ? merged : [target];
  }

  const fallback = fallbackSyllables(word.spelling);
  if (fallback.length === 0 || fallback.join('') !== target) {
    return [target];
  }
  return fallback;
}

/** 音节数（用于「7 个字母 · 3 个音节」这类提示文案） */
export function countSyllables(word: Word): number {
  return resolveSyllables(word).length;
}

// ==========================================================
// 3. 音节提示格模型
// ==========================================================

/**
 * 生成音节提示格：
 *   - off            所有字母格都不揭示，只保留格子数量与音节分隔
 *   - first_letter   每个音节揭示首字母
 *   - first_syllable 第一个音节整段揭示，其余音节揭示首字母
 * 短语中的空格 / 连字符 / 撇号单独成 gap 组并始终显示（不算默写负担）。
 */
export function buildHintModel(word: Word, mode: SyllableHintMode): HintGroup[] {
  const spelling = word.spelling;
  const chars = Array.from(spelling);
  const letterTotal = chars.filter((char) => isLetterChar(char)).length;
  if (letterTotal === 0) return [];

  const sizes = resolveSyllables(word).map((part) => part.length).filter((size) => size > 0);
  const sizeSum = sizes.reduce((sum, size) => sum + size, 0);
  const groupSizes = sizeSum === letterTotal && sizes.length > 0 ? sizes : [letterTotal];

  const groups: HintGroup[] = [];
  let current: HintCell[] = [];
  let groupOrdinal = 0;
  let lettersInGroup = 0;

  const flushCurrent = (): void => {
    if (current.length === 0) return;
    groups.push({ cells: current, isGapGroup: false });
    current = [];
    groupOrdinal += 1;
    lettersInGroup = 0;
  };

  chars.forEach((char, index) => {
    if (!isLetterChar(char)) {
      flushCurrent();
      groups.push({
        cells: [{ char, index, kind: 'gap', revealed: true }],
        isGapGroup: true,
      });
      return;
    }

    const expected = groupOrdinal < groupSizes.length ? groupSizes[groupOrdinal] : letterTotal;
    const revealed =
      mode === 'off'
        ? false
        : mode === 'first_syllable'
          ? groupOrdinal === 0 || lettersInGroup === 0
          : lettersInGroup === 0;

    current.push({ char, index, kind: 'letter', revealed });
    lettersInGroup += 1;
    if (lettersInGroup >= expected) {
      flushCurrent();
    }
  });
  flushCurrent();

  return groups;
}

/** 提示格的纯文本表达（无障碍朗读 / 日志排查用）：a | b _ _ | d _ _ */
export function formatHintText(groups: readonly HintGroup[]): string {
  return groups
    .map((group) =>
      group.cells
        .map((cell) => {
          if (cell.kind === 'gap') {
            return cell.char === ' ' ? '\u2423' : cell.char;
          }
          return cell.revealed ? cell.char.toLowerCase() : '_';
        })
        .join(' ')
    )
    .join(' | ');
}

// ==========================================================
// 4. 判分与逐字母标记
// ==========================================================

export interface SpellingComparison {
  isCorrect: boolean;
  /** 与「答案字母序列」等长的逐字母判定（供格子红绿高亮） */
  letterMarks: Array<'match' | 'mismatch'>;
}

/**
 * 判分：整体按 normalizeSpellingInput 严格比对；
 * 逐字母标记按「字母投影」比对（忽略空格 / 连字符位置差异），
 * 这样短语默写时格子高亮依然对得上号。
 */
export function compareSpelling(answer: string, input: string): SpellingComparison {
  const normalizedAnswer = normalizeSpellingInput(answer);
  const normalizedInput = normalizeSpellingInput(input);
  const answerLetters = letterCharsOf(normalizedAnswer);
  const inputLetters = letterCharsOf(normalizedInput);

  const letterMarks: Array<'match' | 'mismatch'> = answerLetters.map((char, position) =>
    inputLetters[position] === char ? 'match' : 'mismatch'
  );

  return {
    isCorrect:
      normalizedAnswer.length > 0 &&
      (normalizedAnswer === normalizedInput ||
        normalizedAnswer.replace(/-/g, ' ') === normalizedInput.replace(/-/g, ' ')),
    letterMarks,
  };
}

/** 答案字母总数（用于「已输入 3 / 7」进度文案） */
export function countAnswerLetters(answer: string): number {
  return letterCharsOf(answer).length;
}

/** 输入里的字母序列（小写），供格子逐格回填 */
export function inputLetterSequence(input: string): string[] {
  return letterCharsOf(input);
}

/**
 * 系统键盘 / 手写笔输入时识别「本次新增的字母」：
 *   - 纯追加：返回新增部分里的字母（逐键敲击 -> 逐键按键音）
 *   - 非追加（手写整段提交 / 中间插入 / 删除）：返回空数组，由调用方决定兜底音效
 */
export function detectAppendedLetters(previous: string, next: string): string[] {
  if (next.length <= previous.length) return [];
  if (!next.startsWith(previous)) return [];
  return letterCharsOf(next.slice(previous.length));
}

/** 手写笔整段提交时的兜底：取末尾一个字母放一次按键音 */
export function lastLetterOf(input: string): string | null {
  const letters = letterCharsOf(input);
  return letters.length > 0 ? letters[letters.length - 1] : null;
}
