/**
 * 插件 · ext-dictionary · 文件 ⑫ —— src/features/ext-dictionary/index.ts
 * --------------------------------------------------------
 * inAppDictionaryPlugin：内置权威词典（半屏原生面板，5 分页，三级数据源）。
 *
 * 接入方式（属插件注册工单范围，本文件只负责导出）：
 *   src/features/registerAllPlugins.ts 中加入
 *     import { inAppDictionaryPlugin } from '@features/ext-dictionary';
 *     featureRegistry.register(inAppDictionaryPlugin);
 */

import type { FeaturePlugin } from '@core/contracts/types';

import { DictionaryScreen } from './DictionaryScreen';
import { readEcdictIndex } from './ecdictPack';
import {
  DictionaryLongPressMenuItem,
  DictionaryQuickAction,
  DictionarySettingsSection,
} from './slots';

export const inAppDictionaryPlugin: FeaturePlugin = {
  id: 'ext-dictionary',
  name: '内置权威词典',
  version: '1.0.0',
  enabledByDefault: true,
  onInit: async () => {
    // 预热离线包索引（失败静默：首次启动尚未导入离线包属正常情况）
    try {
      await readEcdictIndex();
    } catch (error: unknown) {
      console.warn('[ext-dictionary] 初始化失败：', error);
    }
  },
  routes: [
    {
      path: 'dictionary',
      title: '内置权威词典',
      Component: DictionaryScreen,
    },
  ],
  slots: {
    'wordItem.longPressMenu': DictionaryLongPressMenuItem,
    'home.quickActions': DictionaryQuickAction,
    'settings.section': DictionarySettingsSection,
  },
};

export { DictionaryPanel, type DictionaryPanelProps, type DictTabId } from './DictionaryPanel';
export { DictionaryScreen } from './DictionaryScreen';
export { DICTIONARY_PLUGIN_ID } from './dictCache';
export {
  lookupDictionaryEntry,
  lookupDictionaryEntryFastLocal,
  entryToWordObject,
  type DictLookupOptions,
} from './dictService';
export type { DictEntry, DictLookupResult, DictMeaning } from './types';
