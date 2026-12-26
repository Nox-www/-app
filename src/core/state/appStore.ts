/**
 * 工单 #04 · 文件 ③  ——  src/core/state/appStore.ts
 * --------------------------------------------------------
 * 全局 Zustand 状态（App 唯一全局_store）：
 *   - 启动引导：initDatabase -> 空库自动导入演示词书 -> 加载设置 -> bootstrapAllPlugins
 *   - 今日任务：DailyTaskBundle / DailyTaskStats / 明日额外待背词数
 *   - 用户设置：主题模式 / 发音口音 / 每日新学 List 配额 / 当前词书 / 首选练习模式
 *     （全部经 PluginKVStore 持久化到 plugin_kv，自动进 sync_oplog 双机同步）
 *
 * 页面只 import 本文件的 hooks 与 actions，绝不直接拼 SQL。
 */

import { useColorScheme } from 'react-native';
import { create } from 'zustand';

import type { DailyTaskBundle, PracticeMode } from '../contracts/types';
import { CORE_PLUGIN_ID, initDatabase } from '../database/schema';
import { PluginKVStore } from '../database/PluginKVStore';
import {
  addExtraWordsForDate,
  countWords,
  listWordBooks,
  seedBuiltinWordBooks,
} from '../database/repositories';
import { maybeSeedWebDemoUser } from '../database/webDemoSeeder';
import {
  DEFAULT_DAILY_NEW_LIST_QUOTA,
  getTomorrowExtraWordCount,
  getTodayTaskBundle,
  normalizeQuota,
  summarizeBundle,
  type DailyTaskStats,
} from '../scheduler/DailyTaskService';
import { addDaysToDateKey, todayDateKey } from '../scheduler/EbbinghausScheduler';
import { loadActiveReviewOffsets } from '../scheduler/reviewScheduleConfig';
import { syncDailyReminders } from '../notifications/ReminderService';
import { bootstrapAllPlugins } from '../../features/registerAllPlugins';
import { audioService } from '../audio/AudioService';
import { eventBus } from '../event-bus/EventBus';
import { useUserContentStore } from './userContentStore';
import {
  DEFAULT_THEME_SEED,
  getTheme,
  normalizeHex,
  type AppTheme,
  type FontScaleMode,
  type ThemeMode,
  type ThemeSeed,
  type ThemeSoftness,
} from '../theme/theme';

import cet4CoreBook from '../../../assets/wordbooks/cet4_core.json';
import cet6CoreBook from '../../../assets/wordbooks/cet6_core.json';
import kaoyanCoreBook from '../../../assets/wordbooks/kaoyan_core.json';
import essentialBaseBook from '../../../assets/wordbooks/essential_base.json';
import ielts8000Book from '../../../assets/wordbooks/ielts_8000.json';

const BUILTIN_SEED_VERSION_KEY = 'builtin_vocab_seed_version';
const BUILTIN_SEED_VERSION = 'v3_ielts_10963';

// ==========================================================
// 设置模型与持久化
// ==========================================================

export type PreferredStudyMode = Extract<PracticeMode, 'list_mask' | 'zh_to_en_flashcard'>;

export interface TargetVocabGoal {
  label: string;
  count: number;
}

export const TARGET_VOCAB_PRESETS: readonly TargetVocabGoal[] = [
  { label: '英语4级', count: 4500 },
  { label: '英语6级', count: 6000 },
  { label: '考研英语', count: 5500 },
  { label: '雅思词汇', count: 8000 },
] as const;

export interface AppSettings {
  themeMode: ThemeMode;
  themeSeed: ThemeSeed;
  fontScale: FontScaleMode;
  accent: 'us' | 'uk';
  dailyNewListQuota: number;
  activeBookId: string | null;
  preferredStudyMode: PreferredStudyMode;
  reminderEnabled: boolean;
  reminderTime: string;
  reminderTimes: string[];
  hasCompletedOnboarding: boolean;
  targetVocabGoal: TargetVocabGoal;
}

const SETTINGS_KV_KEY = 'app_settings';

const DEFAULT_SETTINGS: AppSettings = {
  themeMode: 'light',
  themeSeed: { ...DEFAULT_THEME_SEED },
  fontScale: 'normal',
  accent: 'us',
  dailyNewListQuota: DEFAULT_DAILY_NEW_LIST_QUOTA,
  activeBookId: null,
  preferredStudyMode: 'list_mask',
  reminderEnabled: false,
  reminderTime: '21:00',
  reminderTimes: ['21:00'],
  hasCompletedOnboarding: true,
  targetVocabGoal: { label: '英语4级', count: 4500 },
};

function sanitizeThemeSeed(raw: Partial<ThemeSeed> | undefined): ThemeSeed {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_THEME_SEED };
  const hex = typeof raw.hex === 'string' ? normalizeHex(raw.hex) ?? DEFAULT_THEME_SEED.hex : DEFAULT_THEME_SEED.hex;
  const softness: ThemeSoftness =
    raw.softness === 'soft' || raw.softness === 'vivid' || raw.softness === 'mid'
      ? raw.softness
      : DEFAULT_THEME_SEED.softness;
  return { hex, softness };
}

function sanitizeSettings(raw: Partial<AppSettings> | null): AppSettings {
  if (raw === null || typeof raw !== 'object') return { ...DEFAULT_SETTINGS, themeSeed: { ...DEFAULT_THEME_SEED } };
  const themeMode: ThemeMode =
    raw.themeMode === 'light' || raw.themeMode === 'dark' || raw.themeMode === 'system'
      ? raw.themeMode
      : DEFAULT_SETTINGS.themeMode;
  const themeSeed = sanitizeThemeSeed(raw.themeSeed);
  const fontScale: FontScaleMode =
    raw.fontScale === 'small' || raw.fontScale === 'large' || raw.fontScale === 'normal'
      ? raw.fontScale
      : DEFAULT_SETTINGS.fontScale;
  const accent: 'us' | 'uk' = raw.accent === 'uk' ? 'uk' : 'us';
  const dailyNewListQuota = normalizeQuota(
    typeof raw.dailyNewListQuota === 'number' ? raw.dailyNewListQuota : DEFAULT_SETTINGS.dailyNewListQuota
  );
  const activeBookId =
    typeof raw.activeBookId === 'string' && raw.activeBookId.trim().length > 0
      ? raw.activeBookId
      : null;
  const preferredStudyMode: PreferredStudyMode =
    raw.preferredStudyMode === 'zh_to_en_flashcard' ? 'zh_to_en_flashcard' : 'list_mask';
  const reminderEnabled = raw.reminderEnabled === true;
  const reminderTime =
    typeof raw.reminderTime === 'string' && /^\d{2}:\d{2}$/.test(raw.reminderTime)
      ? raw.reminderTime
      : DEFAULT_SETTINGS.reminderTime;
  const rawTimes = Array.isArray(raw.reminderTimes)
    ? raw.reminderTimes.filter((t): t is string => typeof t === 'string' && /^\d{2}:\d{2}$/.test(t))
    : [];
  const reminderTimes = rawTimes.length > 0 ? Array.from(new Set(rawTimes)).sort() : [reminderTime];
  const hasCompletedOnboarding = raw.hasCompletedOnboarding !== false;
  const rawGoal = raw.targetVocabGoal;
  const targetVocabGoal: TargetVocabGoal =
    rawGoal &&
    typeof rawGoal === 'object' &&
    typeof rawGoal.label === 'string' &&
    rawGoal.label.trim().length > 0 &&
    typeof rawGoal.count === 'number' &&
    rawGoal.count >= 500
      ? { label: rawGoal.label.trim(), count: Math.round(rawGoal.count) }
      : { ...DEFAULT_SETTINGS.targetVocabGoal };
  return {
    themeMode,
    themeSeed,
    fontScale,
    accent,
    dailyNewListQuota,
    activeBookId,
    preferredStudyMode,
    reminderEnabled,
    reminderTime,
    reminderTimes,
    hasCompletedOnboarding,
    targetVocabGoal,
  };
}

function persistSettings(settings: AppSettings): void {
  void PluginKVStore.set(CORE_PLUGIN_ID, SETTINGS_KV_KEY, settings).catch((error: unknown) => {
    console.warn('[appStore] 设置持久化失败：', error);
  });
}

// ==========================================================
// Store 定义
// ==========================================================

export type BootstrapStatus = 'idle' | 'loading' | 'ready' | 'error';

interface AppStoreState {
  bootstrapStatus: BootstrapStatus;
  bootstrapError: string | null;
  settings: AppSettings;
  todayBundle: DailyTaskBundle | null;
  todayStats: DailyTaskStats | null;
  tomorrowExtraCount: number;
  totalWordCount: number;
  isRefreshingToday: boolean;
  /** 词书排版 / 复习节奏 / 词书切换的版本号：变更时通知首页、闪卡、测验、词本立即同步刷新 */
  planRevision: number;

  initialize: () => Promise<void>;
  refreshToday: () => Promise<void>;
  bumpPlanRevision: () => void;
  refreshTomorrowExtraCount: () => Promise<void>;
  addExtraWordsForTomorrow: (rawText: string) => Promise<number>;
  setThemeMode: (mode: ThemeMode) => void;
  setThemeSeed: (seed: ThemeSeed) => void;
  toggleLightDarkTheme: () => void;
  setFontScale: (scale: FontScaleMode) => void;
  setAccent: (accent: 'us' | 'uk') => void;
  setDailyNewListQuota: (quota: number) => void;
  setActiveBookId: (bookId: string | null) => void;
  setPreferredStudyMode: (mode: PreferredStudyMode) => void;
  setReminder: (enabled: boolean, time?: string) => void;
  setReminderTimes: (times: string[]) => void;
  setTargetVocabGoal: (goal: TargetVocabGoal) => void;
  completeOnboarding: () => void;
}

let initializePromise: Promise<void> | null = null;

export const useAppStore = create<AppStoreState>()((set, get) => ({
  bootstrapStatus: 'idle',
  bootstrapError: null,
  settings: { ...DEFAULT_SETTINGS },
  todayBundle: null,
  todayStats: null,
  tomorrowExtraCount: 0,
  totalWordCount: 0,
  isRefreshingToday: false,
  planRevision: 0,

  bumpPlanRevision: () => {
    set((state) => ({ planRevision: state.planRevision + 1 }));
  },

  initialize: async () => {
    if (get().bootstrapStatus === 'ready') return;
    if (initializePromise !== null) return initializePromise;
    set({ bootstrapStatus: 'loading', bootstrapError: null });

    initializePromise = (async () => {
      await initDatabase();
      await loadActiveReviewOffsets();

      // 启动自动校验/升级全量内置精简词库（四级 / 六级 / 考研 / 基础日常 / 雅思全库共 10,900+ 词，单事务极速批量写入）
      const seededVersion = await PluginKVStore.get<string>(CORE_PLUGIN_ID, BUILTIN_SEED_VERSION_KEY);
      const existingWordCount = await countWords();
      if (seededVersion !== BUILTIN_SEED_VERSION || existingWordCount < 8000) {
        await seedBuiltinWordBooks([
          cet4CoreBook,
          cet6CoreBook,
          kaoyanCoreBook,
          essentialBaseBook,
          ielts8000Book,
        ]);
        await PluginKVStore.set(CORE_PLUGIN_ID, BUILTIN_SEED_VERSION_KEY, BUILTIN_SEED_VERSION);
      }

      const stored = await PluginKVStore.get<Partial<AppSettings>>(CORE_PLUGIN_ID, SETTINGS_KV_KEY);
      const nextSettings = sanitizeSettings(stored);
      const allBooks = await listWordBooks();
      if (
        !nextSettings.activeBookId ||
        !allBooks.some((b) => b.id === nextSettings.activeBookId)
      ) {
        const preferred =
          allBooks.find((b) => b.id === 'book_cet4_core') ?? allBooks[0] ?? null;
        nextSettings.activeBookId = preferred ? preferred.id : null;
        // 立刻落盘默认选中词书，确保外部 AI Skill 与跨页面读库时永不出现「未选词书」
        await PluginKVStore.set(CORE_PLUGIN_ID, SETTINGS_KV_KEY, nextSettings);
      }

      // 仅 Web 端带 `?demo=1` 时自动灌注「5 天真实用户」全功能演示数据（原生 App 零执行）
      const seededDemo = await maybeSeedWebDemoUser(nextSettings.activeBookId);
      if (seededDemo) {
        await loadActiveReviewOffsets();
      }

      set({ settings: nextSettings });
      void syncDailyReminders(nextSettings.reminderEnabled, nextSettings.reminderTimes);
      await useUserContentStore.getState().hydrate();

      await bootstrapAllPlugins();
      void audioService.init();

      // 跨设备 WebDAV 同步或离线导入完成后，统一刷新今日任务（不触发词书重排清缓存）
      eventBus.on('sync:completed', () => {
        void get().refreshToday();
      });

      await get().refreshToday();
      set({ bootstrapStatus: 'ready' });
    })().catch((error: unknown) => {
      initializePromise = null;
      const message = error instanceof Error ? error.message : String(error);
      console.error('[appStore] 启动失败：', error);
      set({ bootstrapStatus: 'error', bootstrapError: message });
    });

    return initializePromise;
  },

  refreshToday: async () => {
    if (get().isRefreshingToday) return;
    set({ isRefreshingToday: true });
    try {
      const { settings } = get();
      const dateKey = todayDateKey();
      const bundle = await getTodayTaskBundle(dateKey, settings.activeBookId, settings.dailyNewListQuota);
      const stats = summarizeBundle(bundle);
      const tomorrowCount = await getTomorrowExtraWordCount(dateKey);
      const wordCount = await countWords();
      set({
        todayBundle: bundle,
        todayStats: stats,
        tomorrowExtraCount: tomorrowCount,
        totalWordCount: wordCount,
      });
    } catch (error: unknown) {
      console.error('[appStore] 今日任务刷新失败：', error);
    } finally {
      set({ isRefreshingToday: false });
    }
  },

  refreshTomorrowExtraCount: async () => {
    try {
      const count = await getTomorrowExtraWordCount(todayDateKey());
      set({ tomorrowExtraCount: count });
    } catch (error: unknown) {
      console.warn('[appStore] 明日额外词计数刷新失败：', error);
    }
  },

  /**
   * 「明日额外待背池」批量加词：支持单个输入、整段粘贴（换行 / 逗号 / 分号 / 空格分隔）。
   * 返回实际加入的词数；重复词由 repositories 层 ON CONFLICT 自动去重。
   */
  addExtraWordsForTomorrow: async (rawText: string) => {
    const tokens = rawText
      .split(/[\s,，;；、|]+/)
      .map((token) => token.trim())
      .filter((token) => /^[A-Za-z][A-Za-z'’\- ]*$/.test(token) && token.length <= 45);
    if (tokens.length === 0) return 0;

    const seen = new Set<string>();
    const unique: string[] = [];
    for (const token of tokens) {
      const key = token.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(token);
    }

    const targetDate = addDaysToDateKey(todayDateKey(), 1);
    const source = unique.length > 1 ? 'clipboard_batch' : 'manual';
    await addExtraWordsForDate(unique, targetDate, source);
    await get().refreshTomorrowExtraCount();
    return unique.length;
  },

  setThemeMode: (mode) => {
    const settings = { ...get().settings, themeMode: mode };
    set({ settings });
    persistSettings(settings);
  },

  setThemeSeed: (seed) => {
    const nextSeed = sanitizeThemeSeed(seed);
    const settings = { ...get().settings, themeSeed: nextSeed };
    set({ settings });
    persistSettings(settings);
  },

  toggleLightDarkTheme: () => {
    const current = get().settings.themeMode;
    const next: ThemeMode = current === 'light' ? 'dark' : 'light';
    const settings = { ...get().settings, themeMode: next };
    set({ settings });
    persistSettings(settings);
  },

  setFontScale: (fontScale) => {
    const settings = { ...get().settings, fontScale };
    set({ settings });
    persistSettings(settings);
  },

  setAccent: (accent) => {
    const settings = { ...get().settings, accent };
    set({ settings });
    persistSettings(settings);
  },

  setDailyNewListQuota: (quota) => {
    const settings = { ...get().settings, dailyNewListQuota: normalizeQuota(quota) };
    set((state) => ({ settings, planRevision: state.planRevision + 1 }));
    persistSettings(settings);
    void get().refreshToday();
  },

  setActiveBookId: (bookId) => {
    const settings = { ...get().settings, activeBookId: bookId };
    set((state) => ({ settings, planRevision: state.planRevision + 1 }));
    persistSettings(settings);
    void get().refreshToday();
  },

  setPreferredStudyMode: (mode) => {
    const settings = { ...get().settings, preferredStudyMode: mode };
    set({ settings });
    persistSettings(settings);
  },

  setReminder: (reminderEnabled, time) => {
    const prev = get().settings;
    const nextTimes =
      time && /^\d{2}:\d{2}$/.test(time)
        ? Array.from(new Set([...prev.reminderTimes, time])).sort()
        : prev.reminderTimes;
    const settings: AppSettings = {
      ...prev,
      reminderEnabled,
      reminderTime: time ?? nextTimes[0] ?? prev.reminderTime,
      reminderTimes: nextTimes,
    };
    set({ settings });
    persistSettings(settings);
    void syncDailyReminders(settings.reminderEnabled, settings.reminderTimes);
  },

  setReminderTimes: (times) => {
    const prev = get().settings;
    const cleaned = Array.from(
      new Set(times.filter((t) => /^\d{2}:\d{2}$/.test(t)))
    ).sort();
    const finalTimes = cleaned.length > 0 ? cleaned : ['21:00'];
    const settings: AppSettings = {
      ...prev,
      reminderTimes: finalTimes,
      reminderTime: finalTimes[0],
    };
    set({ settings });
    persistSettings(settings);
    void syncDailyReminders(settings.reminderEnabled, settings.reminderTimes);
  },

  setTargetVocabGoal: (targetVocabGoal) => {
    const settings = { ...get().settings, targetVocabGoal };
    set({ settings });
    persistSettings(settings);
  },

  completeOnboarding: () => {
    const settings = { ...get().settings, hasCompletedOnboarding: true };
    set({ settings });
    persistSettings(settings);
  },
}));

// ==========================================================
// 主题 hook（页面统一入口）
// ==========================================================

export function useAppTheme(): AppTheme {
  const themeMode = useAppStore((state) => state.settings.themeMode);
  const themeSeed = useAppStore((state) => state.settings.themeSeed);
  const systemScheme = useColorScheme();
  return getTheme(themeMode, systemScheme, themeSeed);
}