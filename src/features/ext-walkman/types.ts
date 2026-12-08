/**
 * 插件 · ext-walkman · 文件 ① —— src/features/ext-walkman/types.ts
 * --------------------------------------------------------
 * 单词随身听的内部类型（只依赖 @core/contracts/types 的只读契约）。
 */

import type { Word } from '@core/contracts/types';

/** 播放来源：今日任务 / 指定 List / 生词本 */
export type WalkmanSource = 'today' | 'list' | 'notebook';

/** 英文播报遍数 */
export type EnglishRepeat = 1 | 2 | 3;

/** 倍速档位 */
export type WalkmanRate = 0.75 | 1 | 1.25 | 1.5;

/** 定时关闭分钟数（0 = 不定时） */
export type SleepMinutes = 0 | 15 | 30 | 60;

export interface WalkmanPrefs {
  englishRepeat: EnglishRepeat;
  rate: WalkmanRate;
  /** 英文播完后的「停顿思考」时长（毫秒），默认 1500 */
  thinkPauseMs: number;
  accent: 'us' | 'uk';
  /** 整组播完是否从头循环 */
  loop: boolean;
  sleepMinutes: SleepMinutes;
}

export const DEFAULT_WALKMAN_PREFS: WalkmanPrefs = {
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
  /** 中文 TTS 朗读文本（已去掉词性缩写，避免 TTS 念字母） */
  zhText: string;
}

export type WalkmanStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'finished' | 'error';

/** 当前播报阶段：英文 / 停顿思考 / 中文 */
export type WalkmanPhase = 'idle' | 'en' | 'pause' | 'zh';

export interface WalkmanSnapshot {
  status: WalkmanStatus;
  phase: WalkmanPhase;
  index: number;
  total: number;
  title: string;
  current: WalkmanTrack | null;
  /** 定时关闭剩余毫秒（未开启为 null） */
  sleepRemainingMs: number | null;
  error: string | null;
}
