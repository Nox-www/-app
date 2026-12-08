/**
 * 工单 #05 · 文件 ③  ——  src/features/core-study/studyPrefs.ts
 * --------------------------------------------------------
 * 背词会话的 UI 偏好（防误触开关 / 遮挡档位 / 翻面自动发音）。
 *
 * 私有数据一律走 PluginKVStore（pluginId = 'core-study'），
 * 不改 AppSettings 契约、不新建表，写入自动进 sync_oplog 双机同步。
 */

import { create } from 'zustand';

import { PluginKVStore } from '@core/database/PluginKVStore';

import type { MaskMode } from './types';

/** 本模块在 plugin_kv 里的命名空间 */
export const CORE_STUDY_PLUGIN_ID = 'core-study';

const PREFS_KV_KEY = 'study_ui_prefs';

/**
 * 点击单词文本的行为：
 * - speak_only     默认：只播放发音，绝不误改熟练度（防误触）
 * - toggle_reveal  轻点单词文本 = 揭开/合上该行遮挡
 * 无论哪种设置，左侧小喇叭永远只发音。
 */
export type TapWordAction = 'speak_only' | 'toggle_reveal';

export interface StudyUiPrefs {
  tapWordAction: TapWordAction;
  maskMode: MaskMode;
  /** 汉→英闪卡翻到背面时自动播放发音 */
  autoSpeakOnFlip: boolean;
}

const DEFAULT_PREFS: StudyUiPrefs = {
  tapWordAction: 'speak_only',
  maskMode: 'mask_zh',
  autoSpeakOnFlip: true,
};

function sanitizePrefs(raw: Partial<StudyUiPrefs> | null | undefined): StudyUiPrefs {
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    return { ...DEFAULT_PREFS };
  }
  const tapWordAction: TapWordAction =
    raw.tapWordAction === 'toggle_reveal' ? 'toggle_reveal' : 'speak_only';
  const maskMode: MaskMode =
    raw.maskMode === 'mask_en' || raw.maskMode === 'show_all' || raw.maskMode === 'mask_zh'
      ? raw.maskMode
      : DEFAULT_PREFS.maskMode;
  const autoSpeakOnFlip =
    typeof raw.autoSpeakOnFlip === 'boolean' ? raw.autoSpeakOnFlip : DEFAULT_PREFS.autoSpeakOnFlip;
  return { tapWordAction, maskMode, autoSpeakOnFlip };
}

export interface StudyPrefsState extends StudyUiPrefs {
  hydrated: boolean;
  hydrate: () => Promise<void>;
  setTapWordAction: (action: TapWordAction) => void;
  setMaskMode: (mode: MaskMode) => void;
  setAutoSpeakOnFlip: (enabled: boolean) => void;
}

function persistPrefs(state: StudyPrefsState): void {
  const prefs: StudyUiPrefs = {
    tapWordAction: state.tapWordAction,
    maskMode: state.maskMode,
    autoSpeakOnFlip: state.autoSpeakOnFlip,
  };
  void PluginKVStore.set(CORE_STUDY_PLUGIN_ID, PREFS_KV_KEY, prefs).catch((error: unknown) => {
    console.warn('[core-study] 背词偏好持久化失败：', error);
  });
}

export const useStudyPrefsStore = create<StudyPrefsState>()((set, get) => ({
  ...DEFAULT_PREFS,
  hydrated: false,

  hydrate: async () => {
    if (get().hydrated) return;
    try {
      const stored = await PluginKVStore.get<Partial<StudyUiPrefs>>(
        CORE_STUDY_PLUGIN_ID,
        PREFS_KV_KEY
      );
      set({ ...sanitizePrefs(stored), hydrated: true });
    } catch (error: unknown) {
      console.warn('[core-study] 背词偏好读取失败，使用默认值：', error);
      set({ hydrated: true });
    }
  },

  setTapWordAction: (action) => {
    set({ tapWordAction: action });
    persistPrefs(get());
  },

  setMaskMode: (mode) => {
    set({ maskMode: mode });
    persistPrefs(get());
  },

  setAutoSpeakOnFlip: (enabled) => {
    set({ autoSpeakOnFlip: enabled });
    persistPrefs(get());
  },
}));
