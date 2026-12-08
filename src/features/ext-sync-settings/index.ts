/**
 * 工单 #12 · 文件 ⑤  ——  src/features/ext-sync-settings/index.ts
 * --------------------------------------------------------
 * 插件出口：一个 FeaturePlugin 对象，挂到 settings.section 插槽。
 *
 * 接入方式（只改 src/features/registerAllPlugins.ts 两行，主程序零改动）：
 *   import { syncSettingsPlugin } from '@features/ext-sync-settings';
 *   featureRegistry.register(syncSettingsPlugin);
 *
 * onInit 里只做一件事：订阅 eventBus 的 session:finished。
 * 背词页照常 emit，同步逻辑完全不知道背词页的存在。
 */

import type { FeaturePlugin } from '@core/contracts/types';
import { webDavSyncEngine } from '@core/sync/WebDavSyncEngine';

import { SyncSettingsSection } from './SyncSettingsSection';

export const syncSettingsPlugin: FeaturePlugin = {
  id: 'ext-sync-settings',
  name: '双机同步（WebDAV / 离线互传）',
  version: '1.0.0',
  enabledByDefault: true,
  onInit: async () => {
    try {
      await webDavSyncEngine.init();
    } catch (error: unknown) {
      // 同步是增强能力：初始化失败也绝不能拖垮 App 启动
      console.warn('[ext-sync-settings] 同步引擎初始化失败：', error);
    }
  },
  slots: {
    'settings.section': SyncSettingsSection,
  },
};

export { SyncSettingsSection } from './SyncSettingsSection';
export { useSyncSettingsStore } from './syncStore';
export {
  WEBDAV_PRESETS,
  DEFAULT_PRESET_ID,
  findPreset,
  type WebDavPreset,
  type WebDavPresetId,
} from './presets';
export type { SyncBusy } from './syncStore';

export default syncSettingsPlugin;
