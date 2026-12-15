/**
 * 工单 #12 · 文件 ③  ——  src/features/ext-sync-settings/syncStore.ts
 * --------------------------------------------------------
 * 设置页专用的同步状态机（zustand）：
 *   draft   = 输入框里正在编辑、尚未落库的配置
 *   saved   = 已经写进 plugin_kv、同步内核真正使用的配置
 *
 * 所有网络/文件动作都在这里统一 try/catch，把 SyncError 的中文文案直接抛给 UI，
 * 组件层只负责渲染，不写一行业务逻辑。
 */

import { create } from 'zustand';

import { useAppStore } from '@core/state/appStore';
import {
  SyncError,
  webDavSyncEngine,
  type WebDavConfig,
} from '@core/sync/WebDavSyncEngine';

export type SyncBusy =
  | 'idle'
  | 'hydrate'
  | 'save'
  | 'test'
  | 'sync'
  | 'export'
  | 'import'
  | 'reset';

interface SyncSettingsState {
  draft: WebDavConfig;
  saved: WebDavConfig;
  deviceId: string;
  pendingCount: number;
  lastSyncAt: number;
  lastMessage: string;
  mediaProgress: string;
  errorMessage: string | null;
  ready: boolean;
  busy: SyncBusy;

  hydrate: (force?: boolean) => Promise<void>;
  patchDraft: (patch: Partial<WebDavConfig>) => void;
  save: () => Promise<void>;
  testConnection: () => Promise<void>;
  syncNow: () => Promise<void>;
  exportFile: () => Promise<void>;
  importFile: () => Promise<void>;
  resetCursor: () => Promise<void>;
  refreshPending: () => Promise<void>;
  clearMessages: () => void;
}

const EMPTY_CONFIG: WebDavConfig = {
  enabled: false,
  baseUrl: '',
  username: '',
  password: '',
  remoteDir: 'TanMiraaSync',
  autoSyncOnSessionFinish: true,
  syncMedia: false,
  autoCleanupRemote: false,
  remoteRetentionDays: 60,
};

function describeError(error: unknown): string {
  if (error instanceof SyncError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/** 同步/导入后让首页今日任务重新聚合（同步会把对方的复习进度并进本地库） */
function refreshDerivedState(): void {
  try {
    void useAppStore
      .getState()
      .refreshToday()
      .catch((error: unknown) => {
        console.warn('[syncStore] 同步后刷新今日任务失败（不影响数据）：', error);
      });
  } catch (error: unknown) {
    console.warn('[syncStore] 同步后刷新今日任务失败（不影响数据）：', error);
  }
}

export const useSyncSettingsStore = create<SyncSettingsState>()((set, get) => ({
  draft: EMPTY_CONFIG,
  saved: EMPTY_CONFIG,
  deviceId: '',
  pendingCount: 0,
  lastSyncAt: 0,
  lastMessage: '',
  mediaProgress: '',
  errorMessage: null,
  ready: false,
  busy: 'idle',

  hydrate: async (force = false) => {
    if ((!force && get().ready) || get().busy === 'hydrate') return;
    set({ busy: 'hydrate', errorMessage: null });
    try {
      const config = await webDavSyncEngine.getConfig();
      const state = await webDavSyncEngine.getState();
      const deviceId = await webDavSyncEngine.getDeviceId();
      const pendingCount = await webDavSyncEngine.countPendingOps();
      set({
        draft: config,
        saved: config,
        deviceId,
        pendingCount,
        lastSyncAt: state.lastSyncAt,
        lastMessage: state.lastResult !== null ? state.lastResult.message : '',
        ready: true,
      });
    } catch (error: unknown) {
      set({ errorMessage: '读取同步配置失败：' + describeError(error) });
    } finally {
      set({ busy: 'idle' });
    }
  },

  patchDraft: (patch) => {
    set({ draft: { ...get().draft, ...patch }, errorMessage: null });
  },

  save: async () => {
    if (get().busy !== 'idle') return;
    set({ busy: 'save', errorMessage: null });
    try {
      const saved = await webDavSyncEngine.saveConfig(get().draft);
      set({
        draft: saved,
        saved,
        lastMessage: saved.enabled
          ? '设置已保存：背完一轮会自动同步，也可以随时点「立即同步」。'
          : '设置已保存：同步开关处于关闭状态，不会发起任何网络请求。',
      });
    } catch (error: unknown) {
      set({ errorMessage: '保存失败：' + describeError(error) });
    } finally {
      set({ busy: 'idle' });
    }
  },

  testConnection: async () => {
    if (get().busy !== 'idle') return;
    set({ busy: 'test', errorMessage: null });
    try {
      const result = await webDavSyncEngine.testConnection(get().draft);
      set({ lastMessage: result.message });
    } catch (error: unknown) {
      set({ errorMessage: describeError(error) });
    } finally {
      set({ busy: 'idle' });
    }
  },

  syncNow: async () => {
    if (get().busy !== 'idle') return;
    set({ busy: 'sync', errorMessage: null, mediaProgress: '' });
    try {
      const { draft, ready } = get();
      if (!ready) throw new Error('请等网盘配置加载完成后再同步。');
      const current = await webDavSyncEngine.getConfig();
      if ((current.password && !draft.password.trim()) ||
          (current.username && !draft.username.trim()) ||
          (current.baseUrl && !draft.baseUrl.trim())) {
        throw new Error('网盘信息不完整，已保留原配置。如需清空，请使用「保存设置」确认。');
      }
      const saved = await webDavSyncEngine.saveConfig(draft);
      set({ saved, draft: saved });
      if (!saved.enabled) {
        throw new SyncError('disabled', '请先打开「启用双机同步」开关，再点立即同步。');
      }
      const result = await webDavSyncEngine.syncNow('manual', mediaProgress => set({ mediaProgress }));
      set({ lastMessage: result.message, lastSyncAt: result.finishedAt });
      const pendingCount = await webDavSyncEngine.countPendingOps();
      set({ pendingCount });
      refreshDerivedState();
    } catch (error: unknown) {
      set({ errorMessage: describeError(error) });
    } finally {
      set({ busy: 'idle' });
    }
  },

  exportFile: async () => {
    if (get().busy !== 'idle') return;
    set({ busy: 'export', errorMessage: null });
    try {
      const result = await webDavSyncEngine.exportSnapshotAndShare();
      set({
        lastMessage:
          '已导出 ' +
          result.fileName +
          '（' +
          String(result.records) +
          ' 条记录）。用 OPPO 互传 / 蓝牙发给另一台手机，在那台点「导入 .tansync」即可，完全不需要网络。',
      });
    } catch (error: unknown) {
      set({ errorMessage: describeError(error) });
    } finally {
      set({ busy: 'idle' });
    }
  },

  importFile: async () => {
    if (get().busy !== 'idle') return;
    set({ busy: 'import', errorMessage: null });
    try {
      const result = await webDavSyncEngine.importFromPicker();
      if (result === null) return;
      set({
        lastMessage:
          '已导入 ' +
          result.fileName +
          '（' +
          String(result.records) +
          ' 条）：合并生效 ' +
          String(result.merge.applied) +
          ' 条（新增 ' +
          String(result.merge.created) +
          ' · 更新 ' +
          String(result.merge.updated) +
          ' · 删除 ' +
          String(result.merge.deleted) +
          '），按更新时间跳过 ' +
          String(result.merge.skipped) +
          ' 条较旧记录。',
      });
      const pendingCount = await webDavSyncEngine.countPendingOps();
      set({ pendingCount });
      refreshDerivedState();
    } catch (error: unknown) {
      set({ errorMessage: describeError(error) });
    } finally {
      set({ busy: 'idle' });
    }
  },

  resetCursor: async () => {
    if (get().busy !== 'idle') return;
    set({ busy: 'reset', errorMessage: null });
    try {
      await webDavSyncEngine.resetRemoteCursor();
      set({ lastMessage: '同步游标已重置：下次同步会重新拉取云端全部增量包（已合并的记录不会重复生效）。' });
    } catch (error: unknown) {
      set({ errorMessage: '重置失败：' + describeError(error) });
    } finally {
      set({ busy: 'idle' });
    }
  },

  refreshPending: async () => {
    try {
      const pendingCount = await webDavSyncEngine.countPendingOps();
      set({ pendingCount });
    } catch (error: unknown) {
      console.warn('[syncStore] 读取待上传增量失败：', error);
    }
  },

  clearMessages: () => {
    set({ errorMessage: null, lastMessage: '' });
  },
}));

export default useSyncSettingsStore;
