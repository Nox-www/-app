/**
 * 插件 · ext-walkman · 文件 ① —— src/features/ext-walkman/types.ts
 * --------------------------------------------------------
 * 单词随身听的内部类型（只依赖 @core/contracts/types 的只读契约）。
 */

import type { Word } from '@core/contracts/types';

/** 播放来源：今日任务 / 指定 List / 生词本 */
export type WalkmanSource = 'today' | 'list' | 'notebook';

/** 语言播报模式：只听英文 / 英文＋中文 */
export type WalkmanLanguageMode = 'en' | 'en_zh';

/** 英文播报遍数 */
export type EnglishRepeat = 1 | 2 | 3;

/** 倍速档位 */
export type WalkmanRate = 0.75 | 1 | 1.25 | 1.5;

/** 定时关闭分钟数（0 = 不定时） */
export type SleepMinutes = 0 | 15 | 30 | 60;

export interface WalkmanPrefs {
  /** 只听英文 或 英文＋中文（默认 en_zh） */
  languageMode: WalkmanLanguageMode;
  /** 英文读完后逐字母拼写一遍（默认 false） */
  spellEnabled: boolean;
  /** 播完当前词后是否自动播放下一词（默认 true） */
  autoAdvance: boolean;
  /** 离开页面/锁屏时是否在后台继续播放（默认 true） */
  backgroundEnabled: boolean;
  englishRepeat: EnglishRepeat;
  rate: WalkmanRate;
  /** 英文/拼写播完后的「停顿思考」时长（毫秒），默认 1500 */
  thinkPauseMs: number;
  accent: 'us' | 'uk';
  /** 整组播完是否从头循环（兼容既有默认 true，显式 false 严格保留） */
  loop: boolean;
  sleepMinutes: SleepMinutes;
}

export const DEFAULT_WALKMAN_PREFS: WalkmanPrefs = {
  languageMode: 'en_zh',
  spellEnabled: false,
  autoAdvance: true,
  backgroundEnabled: true,
  englishRepeat: 1,
  rate: 1,
  thinkPauseMs: 1500,
  accent: 'us',
  loop: true,
  sleepMinutes: 0,
};

/** 一条播报单元：英文拼写 + 中文 TTS 文本 */
export interface WalkmanTrack {
  word: Word;
  /** 中文 TTS 朗读文本（已去掉词性缩写，无释义为空字符串） */
  zhText: string;
}

export type WalkmanStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'finished' | 'error';

/** 当前播报阶段：英文 / 拼写字母 / 停顿思考 / 中文 */
export type WalkmanPhase = 'idle' | 'en' | 'spell' | 'pause' | 'zh';

export type WalkmanStep =
  | {
      kind: 'en';
      text: string;
      language: 'en-US' | 'en-GB';
      rate: number;
      round: number;
    }
  | {
      kind: 'spell_letter';
      letter: string;
      speakText: string;
      language: 'en-US' | 'en-GB';
      rate: number;
      letterIndex: number;
      totalLetters: number;
    }
  | {
      kind: 'pause';
      durationMs: number;
      reason: 'repeat_gap' | 'spell_intro' | 'spell_gap' | 'spell_word_gap' | 'think_pause' | 'next_word_gap';
    }
  | {
      kind: 'zh';
      text: string;
      language: 'zh-CN';
      rate: number;
    };

export interface WalkmanSnapshot {
  status: WalkmanStatus;
  phase: WalkmanPhase;
  index: number;
  total: number;
  title: string;
  source: WalkmanSource;
  listId: string | null;
  wordId: string | null;
  current: WalkmanTrack | null;
  /** 拼写阶段的全部待拼字母（A-Z） */
  spellLetters: string[];
  /** 当前正在拼读的字母下标（非拼写阶段为 -1） */
  spellLetterIndex: number;
  /** 当前单词内的步骤索引（暂停后恢复可从中断步骤续播） */
  stepIndex: number;
  /** 定时关闭剩余毫秒（未开启为 null） */
  sleepRemainingMs: number | null;
  error: string | null;
}

/** 本机独有播放位置持久化（严格排除 WebDAV 同步） */
export interface LocalWalkmanPlaybackState {
  source: WalkmanSource;
  listId: string | null;
  wordId: string | null;
  stepIndex: number;
  updatedAt: number;
}
