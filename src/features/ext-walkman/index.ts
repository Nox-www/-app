/**
 * 插件 · ext-walkman · 文件 ⑥ —— src/features/ext-walkman/index.ts
 * --------------------------------------------------------
 * walkmanPlugin：单词随身听（英文 1~3 遍 → 停顿 1.5s → 中文 TTS，循环 / 倍速 / 定时关闭）。
 *
 * 接入方式（属插件注册工单范围，本文件只负责导出）：
 *   src/features/registerAllPlugins.ts 中加入
 *     import { walkmanPlugin } from '@features/ext-walkman';
 *     featureRegistry.register(walkmanPlugin);
 */

import type { FeaturePlugin } from '@core/contracts/types';

import { WalkmanScreen } from './WalkmanScreen';
import { WalkmanListToolbarItem, WalkmanQuickAction } from './slots';

export const walkmanPlugin: FeaturePlugin = {
  id: 'ext-walkman',
  name: '单词随身听',
  version: '1.0.0',
  enabledByDefault: true,
  routes: [
    {
      path: 'walkman',
      title: '单词随身听',
      Component: WalkmanScreen,
    },
  ],
  slots: {
    'home.quickActions': WalkmanQuickAction,
    'studyList.headerToolbar': WalkmanListToolbarItem,
  },
};

export { WalkmanScreen } from './WalkmanScreen';
export {
  WalkmanEngine,
  WALKMAN_PLUGIN_ID,
  loadWalkmanPrefs,
  saveWalkmanPrefs,
} from './engine';
export { loadWalkmanTracks, buildZhText, type WalkmanLoadResult } from './tracks';
export {
  DEFAULT_WALKMAN_PREFS,
  type EnglishRepeat,
  type SleepMinutes,
  type WalkmanPhase,
  type WalkmanPrefs,
  type WalkmanRate,
  type WalkmanSnapshot,
  type WalkmanSource,
  type WalkmanStatus,
  type WalkmanTrack,
} from './types';
