/**
 * src/core/update/UpdateService.ts
 * --------------------------------------------------------
 * Parro 版本更新自动检测与推送服务（零服务器成本，直连 GitHub Releases）：
 *   - 对比当前本地版本（Constants.expoConfig.version）与 GitHub Latest Release
 *   - 自动提供「GitHub 官方直链」与「国内镜像加速通道」双下载入口
 *   - 首次发现新版本时，同步触发系统本地通知推送（Android/iOS），支持「忽略此版本」防打扰
 */

import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { create } from 'zustand';

import { PluginKVStore } from '@core/database/PluginKVStore';
import { CORE_PLUGIN_ID } from '@core/database/schema';

const GITHUB_REPO = 'Nox-www/-app';
const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const MIRROR_PREFIX = 'https://gh-proxy.com/';

const IGNORED_VERSION_KEY = 'update_ignored_tag_v1';
const NOTIFIED_VERSION_KEY = 'update_notified_tag_v1';

export interface ReleaseUpdateInfo {
  tagName: string;
  version: string;
  title: string;
  notes: string;
  publishedAt: string;
  releaseUrl: string;
  apkUrl: string;
  mirrorApkUrl: string;
  apkSizeBytes: number;
}

export function getCurrentAppVersion(): string {
  const v = Constants.expoConfig?.version;
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : '3.0.4';
}

function parseVersionNums(raw: string): number[] {
  const cleaned = raw.trim().replace(/^[vV]/, '').split('-')[0] ?? '';
  return cleaned
    .split('.')
    .map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
}

/** 判断 remote 是否严格大于 local（兼容 3.04 / 3.0.4 / v3.05 等格式） */
export function isNewerVersion(local: string, remote: string): boolean {
  const norm = (s: string): number[] => {
    const cleaned = s.trim().replace(/^[vV]/, '');
    // 兼容 "3.04" 与 "3.0.4" 两种写法：若仅有两段且次段为两位补零如 "04"，拆分为 [3, 0, 4]
    const parts = cleaned.split('.');
    if (parts.length === 2 && parts[1].length === 2 && parts[1].startsWith('0')) {
      return [
        Number.parseInt(parts[0], 10) || 0,
        0,
        Number.parseInt(parts[1], 10) || 0,
      ];
    }
    return parseVersionNums(cleaned);
  };
  const a = norm(local);
  const b = norm(remote);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (bv > av) return true;
    if (bv < av) return false;
  }
  return false;
}

async function fetchLatestRelease(timeoutMs = 8000): Promise<ReleaseUpdateInfo> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(LATEST_RELEASE_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Parro-App',
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`检测更新失败（HTTP ${resp.status}）`);
    }
    const data = (await resp.json()) as {
      tag_name?: string;
      name?: string;
      body?: string;
      published_at?: string;
      html_url?: string;
      assets?: Array<{
        name?: string;
        size?: number;
        browser_download_url?: string;
      }>;
    };
    const tagName = (data.tag_name ?? '').trim();
    if (!tagName) {
      throw new Error('远端未返回有效版本号');
    }
    const apkAsset = (data.assets ?? []).find((a) =>
      (a.name ?? '').toLowerCase().endsWith('.apk')
    );
    const releaseUrl =
      data.html_url ?? `https://github.com/${GITHUB_REPO}/releases/tag/${tagName}`;
    const apkUrl = apkAsset?.browser_download_url ?? releaseUrl;
    const mirrorApkUrl = apkUrl.startsWith('https://github.com/')
      ? `${MIRROR_PREFIX}${apkUrl}`
      : apkUrl;

    return {
      tagName,
      version: tagName.replace(/^[vV]/, ''),
      title: (data.name ?? `Parro ${tagName}`).trim(),
      notes: (data.body ?? '包含体验优化与稳定性提升。').trim(),
      publishedAt: data.published_at ?? '',
      releaseUrl,
      apkUrl,
      mirrorApkUrl,
      apkSizeBytes: typeof apkAsset?.size === 'number' ? apkAsset.size : 0,
    };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('检查更新超时，请检查网络连接后重试');
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

async function pushUpdateNotificationOnce(release: ReleaseUpdateInfo): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    const lastNotified = await PluginKVStore.get<string>(CORE_PLUGIN_ID, NOTIFIED_VERSION_KEY);
    if (lastNotified === release.tagName) return;
    const perm = await Notifications.getPermissionsAsync();
    if (perm.status !== 'granted') return;
    await Notifications.scheduleNotificationAsync({
      content: {
        title: `Parro 发现新版本 ${release.tagName}`,
        body: '点击打开应用即可一键同步备份并下载覆盖更新（个人数据 100% 保留）',
        sound: true,
      },
      trigger: null,
    });
    await PluginKVStore.set(CORE_PLUGIN_ID, NOTIFIED_VERSION_KEY, release.tagName);
  } catch {
    // 静默忽略通知异常
  }
}

interface AppUpdateState {
  currentVersion: string;
  latestRelease: ReleaseUpdateInfo | null;
  hasUpdate: boolean;
  checking: boolean;
  modalVisible: boolean;
  lastCheckedAt: number | null;
  statusMessage: string | null;
  checkForUpdates: (options?: { silent?: boolean }) => Promise<void>;
  openModal: () => void;
  closeModal: () => void;
  dismissCurrentUpdate: () => Promise<void>;
}

export const useAppUpdateStore = create<AppUpdateState>((set, get) => ({
  currentVersion: getCurrentAppVersion(),
  latestRelease: null,
  hasUpdate: false,
  checking: false,
  modalVisible: false,
  lastCheckedAt: null,
  statusMessage: null,

  checkForUpdates: async (options = {}) => {
    if (get().checking) return;
    const silent = options.silent === true;
    const current = getCurrentAppVersion();
    set({
      checking: true,
      currentVersion: current,
      statusMessage: silent ? get().statusMessage : '正在检查最新版本…',
    });

    try {
      const latest = await fetchLatestRelease();
      const newer = isNewerVersion(current, latest.tagName);
      const ignoredTag = await PluginKVStore.get<string>(CORE_PLUGIN_ID, IGNORED_VERSION_KEY);

      set({
        latestRelease: latest,
        hasUpdate: newer,
        checking: false,
        lastCheckedAt: Date.now(),
        statusMessage: newer
          ? `发现新版本 ${latest.tagName}（当前 v${current}）`
          : `当前已是最新版本 v${current}`,
        modalVisible: newer ? (!silent || ignoredTag !== latest.tagName) : false,
      });

      if (newer) {
        void pushUpdateNotificationOnce(latest);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '检查更新失败';
      set({
        checking: false,
        lastCheckedAt: Date.now(),
        statusMessage: silent ? get().statusMessage : msg,
      });
    }
  },

  openModal: () => {
    if (get().latestRelease) set({ modalVisible: true });
  },

  closeModal: () => set({ modalVisible: false }),

  dismissCurrentUpdate: async () => {
    const tag = get().latestRelease?.tagName;
    if (tag) {
      await PluginKVStore.set(CORE_PLUGIN_ID, IGNORED_VERSION_KEY, tag).catch(() => undefined);
    }
    set({ modalVisible: false });
  },
}));
