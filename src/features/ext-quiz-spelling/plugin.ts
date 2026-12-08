/**
 * 工单 #08 · 文件 ⑭  ——  src/features/ext-quiz-spelling/plugin.ts
 * --------------------------------------------------------
 * 插件装配出口：一个符合 FeaturePlugin 冻结契约的对象。
 *
 * 接入方式（核心代码只动这一处，且是「取消注释」级别）：
 *   // src/features/registerAllPlugins.ts
 *   import { quizAndSpellingPlugin } from '@features/ext-quiz-spelling';
 *   featureRegistry.register(quizAndSpellingPlugin);
 *
 * 卸载方式：注释掉那一行即可，两个路由页与两个插槽自动消失，核心背词流程零影响。
 */

import { audioService } from '@core/audio/AudioService';
import type { FeaturePlugin } from '@core/contracts/types';

import { ChoiceQuizScreen } from './ChoiceQuizScreen';
import { HomeQuickActionsSlot } from './HomeQuickActionsSlot';
import { SpellingDictationScreen } from './SpellingDictationScreen';
import { StudyListToolbarSlot } from './StudyListToolbarSlot';
import { useQuizPrefsStore } from './quizPrefs';
import { CHOICE_ROUTE_PATH, QUIZ_SPELLING_PLUGIN_ID, SPELLING_ROUTE_PATH } from './types';

export const quizAndSpellingPlugin: FeaturePlugin = {
  id: QUIZ_SPELLING_PLUGIN_ID,
  name: '拼写默写 & 英汉互选',
  version: '1.0.0',
  enabledByDefault: true,

  /**
   * 启动即预热：
   *   - 读回插件偏好（plugin_kv，双机同步）
   *   - 预合成答对 / 答错音效 WAV，第一次答题不卡音
   */
  onInit: async () => {
    await useQuizPrefsStore.getState().hydrate();
    void audioService.init();
  },

  routes: [
    {
      path: SPELLING_ROUTE_PATH,
      title: '拼写默写',
      Component: SpellingDictationScreen,
    },
    {
      path: CHOICE_ROUTE_PATH,
      title: '英汉互选极速刷题',
      Component: ChoiceQuizScreen,
    },
  ],

  slots: {
    'home.quickActions': HomeQuickActionsSlot,
    'studyList.headerToolbar': StudyListToolbarSlot,
  },
};

export default quizAndSpellingPlugin;
