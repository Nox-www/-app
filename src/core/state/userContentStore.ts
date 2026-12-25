/**
 * src/core/state/userContentStore.ts
 * --------------------------------------------------------
 * 统一管理用户自定义释义（图9/图8编辑 + 图11一键还原）、
 * 图12「我的收藏」（妙记、例句卡、AI 笔记），以及单次会话不熟悉度冷却控制器。
 * 全部持久化到 PluginKVStore（自动随双机同步）。
 */

import { create } from 'zustand';
import type { FavoriteSnippet } from '../contracts/types';
import { PluginKVStore } from '../database/PluginKVStore';
import { CORE_PLUGIN_ID } from '../database/schema';

const CUSTOM_MEANINGS_KEY = 'custom_word_meanings';
const FAVORITE_SNIPPETS_KEY = 'favorite_snippets';

/**
 * 单次学习会话内同词不熟悉度防误触冷却：
 * 仅拦截 450ms 内的无意识连点，不再设 3 次封顶（允许自由累加突破 ④、⑤、⑩ 等任意等级）。
 */
export const UNFAMILIAR_SESSION_MAX_INC = Number.MAX_SAFE_INTEGER;
export const UNFAMILIAR_COOLDOWN_MS = 450;

interface SessionWordCooldown {
  sessionIncCount: number;
  lastIncAt: number;
}

const sessionCooldownMap = new Map<string, SessionWordCooldown>();

export function resetUnfamiliarSessionCooldowns(): void {
  sessionCooldownMap.clear();
}

export function tryConsumeUnfamiliarIncrement(
  wordId: string,
  now: number = Date.now()
): { allowed: boolean; reason?: 'cooldown' | 'session_cap' } {
  const prev = sessionCooldownMap.get(wordId);
  if (prev) {
    if (prev.sessionIncCount >= UNFAMILIAR_SESSION_MAX_INC) {
      return { allowed: false, reason: 'session_cap' };
    }
    if (now - prev.lastIncAt < UNFAMILIAR_COOLDOWN_MS) {
      return { allowed: false, reason: 'cooldown' };
    }
    sessionCooldownMap.set(wordId, {
      sessionIncCount: prev.sessionIncCount + 1,
      lastIncAt: now,
    });
    return { allowed: true };
  }
  sessionCooldownMap.set(wordId, {
    sessionIncCount: 1,
    lastIncAt: now,
  });
  return { allowed: true };
}

interface UserContentState {
  loaded: boolean;
  customMeanings: Record<string, string>;
  favorites: FavoriteSnippet[];

  hydrate: () => Promise<void>;
  setCustomMeaning: (wordId: string, meaningText: string) => Promise<void>;
  resetAllCustomMeanings: () => Promise<void>;
  addFavorite: (item: Omit<FavoriteSnippet, 'id' | 'createdAt'>) => Promise<FavoriteSnippet>;
  removeFavorite: (id: string) => Promise<void>;
  isFavorited: (wordId: string, content: string) => boolean;
}

export const useUserContentStore = create<UserContentState>()((set, get) => ({
  loaded: false,
  customMeanings: {},
  favorites: [],

  hydrate: async () => {
    try {
      const [meaningsRaw, favRaw] = await Promise.all([
        PluginKVStore.get<Record<string, string>>(CORE_PLUGIN_ID, CUSTOM_MEANINGS_KEY),
        PluginKVStore.get<FavoriteSnippet[]>(CORE_PLUGIN_ID, FAVORITE_SNIPPETS_KEY),
      ]);
      set({
        loaded: true,
        customMeanings:
          meaningsRaw && typeof meaningsRaw === 'object' && !Array.isArray(meaningsRaw)
            ? meaningsRaw
            : {},
        favorites: Array.isArray(favRaw) ? favRaw : [],
      });
    } catch {
      set({ loaded: true });
    }
  },

  setCustomMeaning: async (wordId, meaningText) => {
    const trimmed = meaningText.trim();
    const next = { ...get().customMeanings };
    if (trimmed.length === 0) {
      delete next[wordId];
    } else {
      next[wordId] = trimmed;
    }
    set({ customMeanings: next });
    await PluginKVStore.set(CORE_PLUGIN_ID, CUSTOM_MEANINGS_KEY, next);
  },

  resetAllCustomMeanings: async () => {
    set({ customMeanings: {} });
    await PluginKVStore.set(CORE_PLUGIN_ID, CUSTOM_MEANINGS_KEY, {});
  },

  addFavorite: async (item) => {
    const existing = get().favorites.find(
      (f) => f.wordId === item.wordId && f.content.trim() === item.content.trim()
    );
    if (existing) return existing;
    const created: FavoriteSnippet = {
      ...item,
      id: `fav_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      createdAt: Date.now(),
    };
    const next = [created, ...get().favorites];
    set({ favorites: next });
    await PluginKVStore.set(CORE_PLUGIN_ID, FAVORITE_SNIPPETS_KEY, next);
    return created;
  },

  removeFavorite: async (id) => {
    const next = get().favorites.filter((f) => f.id !== id);
    set({ favorites: next });
    await PluginKVStore.set(CORE_PLUGIN_ID, FAVORITE_SNIPPETS_KEY, next);
  },

  isFavorited: (wordId, content) => {
    const trimmed = content.trim();
    return get().favorites.some((f) => f.wordId === wordId && f.content.trim() === trimmed);
  },
}));
