/**
 * 插件 · ext-walkman · 文件 ⑥ —— src/features/ext-walkman/index.ts
 * --------------------------------------------------------
 * walkmanPlugin：单词随身听（只听英文/中英双语、独立拼写、自动下一词、后台与锁屏播放、倍速/循环/定时关闭）。
 */

import type { FeaturePlugin } from '@core/contracts/types';

import { WalkmanScreen } from './WalkmanScreen';
import { WalkmanListToolbarItem, WalkmanQuickAction } from './slots';

export const walkmanPlugin: FeaturePlugin = {
  id: 'ext-walkman',
  name: '单词随身听',
  version: '2.0.0',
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
export { walkmanService } from './WalkmanService';
export {
  WalkmanEngine,
  WALKMAN_PLUGIN_ID,
  WALKMAN_LOCAL_STATE_KEY,
  loadWalkmanPrefs,
  saveWalkmanPrefs,
  loadLocalWalkmanPlaybackState,
  saveLocalWalkmanPlaybackState,
  type WalkmanDrivers,
} from './engine';
export {
  buildWordSteps,
  sanitizeWalkmanPrefs,
  sanitizeZhForSpeech,
  extractSpellWordGroups,
  computeSpeechGuardMs,
} from './steps';
export { loadWalkmanTracks, buildZhText, type WalkmanLoadResult } from './tracks';
export {
  DEFAULT_WALKMAN_PREFS,
  type EnglishRepeat,
  type LocalWalkmanPlaybackState,
  type SleepMinutes,
  type WalkmanLanguageMode,
  type WalkmanPhase,
  type WalkmanPrefs,
  type WalkmanRate,
  type WalkmanSnapshot,
  type WalkmanSource,
  type WalkmanStatus,
  type WalkmanStep,
  type WalkmanTrack,
} from './types';
