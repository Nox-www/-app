/**
 * 工单 #08 · 文件 ③  ——  src/features/ext-quiz-spelling/quizPrefs.ts
 * --------------------------------------------------------
 * 插件私有手感偏好（zustand + PluginKVStore 持久化）。
 *
 * 铁律遵守说明：
 *   - 命名空间 pluginId = 'ext-quiz-spelling'，key = 'quiz_spelling_prefs'；
 *   - 不新增数据表、不改 AppSettings 契约；
 *   - PluginKVStore.set 内部自动刷新 updatedAt 并写 sync_oplog，
 *     因此两台安卓设备之间的偏好设置同样按 LWW 无损合并。
 */

import { create } from 'zustand';

import { audioService, type KeyTapStyle } from '@core/audio/AudioService';
import { PluginKVStore } from '@core/database/PluginKVStore';

import { QUIZ_SPELLING_PLUGIN_ID } from './types';
import type { ChoiceQuizKind, SpellingInputMode, SyllableHintMode } from './types';

const PREFS_KV_KEY = 'quiz_spelling_prefs';

export interface QuizSpellingPrefs {
  /** 炭炭式音节拆分提示档位 */
  syllableHintMode: SyllableHintMode;
  /** 每敲一个字母播放机械「哒哒哒」按键音 */
  keyTapSound: boolean;
  /** 机械按键音色风格（润轴麻将音 / 醇厚静音闷轴 / 清脆轻敲） */
  keyTapStyle: KeyTapStyle;
  /** 按键与测验判分时启用清脆震动反馈 */
  hapticFeedback: boolean;
  /** 系统键盘 / 手写笔 与 内置字母键盘 的切换 */
  inputMode: SpellingInputMode;
  /** 进入一个新词时自动朗读发音 */
  autoSpeakWord: boolean;
  /** 输入字母数达标即自动判分（极速模式） */
  autoCheckOnFullLength: boolean;
  /** 英汉互选题型 */
  choiceQuizKind: ChoiceQuizKind;
  /** 互选答完后自动跳下一题 */
  autoAdvanceChoice: boolean;
  /** 本轮题目乱序 */
  shuffleItems: boolean;
}

const DEFAULT_PREFS: QuizSpellingPrefs = {
  syllableHintMode: 'first_letter',
  keyTapSound: true,
  keyTapStyle: 'mahjong',
  hapticFeedback: true,
  inputMode: 'system',
  autoSpeakWord: true,
  autoCheckOnFullLength: true,
  choiceQuizKind: 'en_to_zh',
  autoAdvanceChoice: true,
  shuffleItems: true,
};

function isKeyTapStyle(value: unknown): value is KeyTapStyle {
  return value === 'mahjong' || value === 'creamy' || value === 'crisp_ios';
}

function isSyllableHintMode(value: unknown): value is SyllableHintMode {
  return value === 'off' || value === 'first_letter' || value === 'first_syllable';
}

function isInputMode(value: unknown): value is SpellingInputMode {
  return value === 'system' || value === 'builtin';
}

function isChoiceQuizKind(value: unknown): value is ChoiceQuizKind {
  return value === 'en_to_zh' || value === 'zh_to_en' || value === 'audio_to_zh';
}

function toBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** 反序列化防崩：任何脏数据都退回默认值，绝不抛错 */
export function sanitizePrefs(raw: Partial<QuizSpellingPrefs> | null | undefined): QuizSpellingPrefs {
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    return { ...DEFAULT_PREFS };
  }
  return {
    syllableHintMode: isSyllableHintMode(raw.syllableHintMode)
      ? raw.syllableHintMode
      : DEFAULT_PREFS.syllableHintMode,
    keyTapSound: toBoolean(raw.keyTapSound, DEFAULT_PREFS.keyTapSound),
    keyTapStyle: isKeyTapStyle(raw.keyTapStyle) ? raw.keyTapStyle : DEFAULT_PREFS.keyTapStyle,
    hapticFeedback: toBoolean(raw.hapticFeedback, DEFAULT_PREFS.hapticFeedback),
    inputMode: isInputMode(raw.inputMode) ? raw.inputMode : DEFAULT_PREFS.inputMode,
    autoSpeakWord: toBoolean(raw.autoSpeakWord, DEFAULT_PREFS.autoSpeakWord),
    autoCheckOnFullLength: toBoolean(raw.autoCheckOnFullLength, DEFAULT_PREFS.autoCheckOnFullLength),
    choiceQuizKind: isChoiceQuizKind(raw.choiceQuizKind)
      ? raw.choiceQuizKind
      : DEFAULT_PREFS.choiceQuizKind,
    autoAdvanceChoice: toBoolean(raw.autoAdvanceChoice, DEFAULT_PREFS.autoAdvanceChoice),
    shuffleItems: toBoolean(raw.shuffleItems, DEFAULT_PREFS.shuffleItems),
  };
}

export interface QuizPrefsState extends QuizSpellingPrefs {
  hydrated: boolean;
  hydrate: () => Promise<void>;
  setSyllableHintMode: (mode: SyllableHintMode) => void;
  setKeyTapSound: (enabled: boolean) => void;
  setKeyTapStyle: (style: KeyTapStyle) => void;
  setHapticFeedback: (enabled: boolean) => void;
  setInputMode: (mode: SpellingInputMode) => void;
  setAutoSpeakWord: (enabled: boolean) => void;
  setAutoCheckOnFullLength: (enabled: boolean) => void;
  setChoiceQuizKind: (kind: ChoiceQuizKind) => void;
  setAutoAdvanceChoice: (enabled: boolean) => void;
  setShuffleItems: (enabled: boolean) => void;
}

function pickPrefs(state: QuizPrefsState): QuizSpellingPrefs {
  return {
    syllableHintMode: state.syllableHintMode,
    keyTapSound: state.keyTapSound,
    keyTapStyle: state.keyTapStyle,
    hapticFeedback: state.hapticFeedback,
    inputMode: state.inputMode,
    autoSpeakWord: state.autoSpeakWord,
    autoCheckOnFullLength: state.autoCheckOnFullLength,
    choiceQuizKind: state.choiceQuizKind,
    autoAdvanceChoice: state.autoAdvanceChoice,
    shuffleItems: state.shuffleItems,
  };
}

function persist(state: QuizPrefsState): void {
  void PluginKVStore.set(QUIZ_SPELLING_PLUGIN_ID, PREFS_KV_KEY, pickPrefs(state)).catch(
    (error: unknown) => {
      console.warn('[ext-quiz-spelling] 偏好持久化失败：', error);
    }
  );
}

export const useQuizPrefsStore = create<QuizPrefsState>()((set, get) => ({
  ...DEFAULT_PREFS,
  hydrated: false,

  hydrate: async () => {
    if (get().hydrated) return;
    try {
      const stored = await PluginKVStore.get<Partial<QuizSpellingPrefs>>(
        QUIZ_SPELLING_PLUGIN_ID,
        PREFS_KV_KEY
      );
      const next = sanitizePrefs(stored);
      audioService.setKeyTapStyle(next.keyTapStyle);
      set({ ...next, hydrated: true });
    } catch (error: unknown) {
      console.warn('[ext-quiz-spelling] 偏好读取失败，使用默认值：', error);
      set({ hydrated: true });
    }
  },

  setSyllableHintMode: (mode) => {
    set({ syllableHintMode: mode });
    persist(get());
  },

  setKeyTapSound: (enabled) => {
    set({ keyTapSound: enabled });
    persist(get());
  },

  setKeyTapStyle: (style) => {
    audioService.setKeyTapStyle(style);
    set({ keyTapStyle: style });
    persist(get());
  },

  setHapticFeedback: (enabled) => {
    set({ hapticFeedback: enabled });
    persist(get());
  },

  setInputMode: (mode) => {
    set({ inputMode: mode });
    persist(get());
  },

  setAutoSpeakWord: (enabled) => {
    set({ autoSpeakWord: enabled });
    persist(get());
  },

  setAutoCheckOnFullLength: (enabled) => {
    set({ autoCheckOnFullLength: enabled });
    persist(get());
  },

  setChoiceQuizKind: (kind) => {
    set({ choiceQuizKind: kind });
    persist(get());
  },

  setAutoAdvanceChoice: (enabled) => {
    set({ autoAdvanceChoice: enabled });
    persist(get());
  },

  setShuffleItems: (enabled) => {
    set({ shuffleItems: enabled });
    persist(get());
  },
}));

export const DEFAULT_QUIZ_PREFS: QuizSpellingPrefs = { ...DEFAULT_PREFS };
