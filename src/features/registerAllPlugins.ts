import { featureRegistry } from '@core/plugin-system/FeatureRegistry';
import { webDavSyncEngine } from '@core/sync/WebDavSyncEngine';
import { aiCoachAndSkillPlugin } from '@features/ext-ai-coach';
import { registerSkillSyncAdapter } from '@features/ext-ai-coach/SkillAutoExporter';
import { inAppDictionaryPlugin } from '@features/ext-dictionary';
import { miraaStudioPlugin } from '@features/ext-miraa-studio';
import { pdfExportPlugin } from '@features/ext-pdf-export';
import { quizAndSpellingPlugin } from '@features/ext-quiz-spelling';
import { syncSettingsPlugin } from '@features/ext-sync-settings';
import { walkmanPlugin } from '@features/ext-walkman';

/**
 * 🔌 全局插件总闸门（唯一挂载与管理全部扩展模块的文件）
 * ----------------------------------------------------
 * 每一个插件完全独立封装在 `src/features/ext-<name>/` 下，通过 `FeatureRegistry` 挂载路由与 UI 插槽。
 * 若后期想禁用或调整任意模块顺序，只需在此处注释或调整顺序，对核心背词内核 0 侵入！
 */
export async function bootstrapAllPlugins(): Promise<void> {
  // 1. 内置统一风格权威词典（5分页 + 离线ECDICT + 在线柯林斯/真题例句缓存 + 首页随手查词）
  featureRegistry.register(inAppDictionaryPlugin);

  // 2. 拼写默写（音节拆分 + A~Z按键音 + 平板手写输入）& 英汉互选测试
  featureRegistry.register(quizAndSpellingPlugin);

  // 3. 单词随身听播放器（英汉间隔循环播报 + 倍速 + 定时关闭）
  featureRegistry.register(walkmanPlugin);

  // 4. List / 生词本一键导出双栏打印版 A4 PDF（背诵版 / 遮英默写版 / 遮汉自测版）
  featureRegistry.register(pdfExportPlugin);

  // 5. Miraa 全媒介沉浸式精听 & PDF/Word/图片文章阅读器（三段式点词跳音频 + Echo 回声跟读）
  featureRegistry.register(miraaStudioPlugin);

  // 6. 全局 AI 深度查词助记（统一5维模板 + 继续提问追问）+ 自动更新外部 SKILL.md + AI 口语陪练
  featureRegistry.register(aiCoachAndSkillPlugin);

  // 7. 双安卓设备无感同步（免费 WebDAV LWW 毫秒合并 + 本地 .tansync 文件互传）
  featureRegistry.register(syncSettingsPlugin);

  // 打通「自动更新外部 SKILL.md -> WebDAV 云盘自动上传」桥接
  registerSkillSyncAdapter({
    id: 'webdav',
    pushChanges: async (_changes, skillFiles) => {
      if (skillFiles) {
        return webDavSyncEngine.uploadSkillFilesIfEnabled(skillFiles.skillMd, skillFiles.stateJson);
      }
    },
    pullChanges: async () => [],
  });

  await featureRegistry.initAll();
}
