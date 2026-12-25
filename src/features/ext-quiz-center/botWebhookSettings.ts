/**
 * src/features/ext-quiz-center/botWebhookSettings.ts
 * --------------------------------------------------------
 * Parro 测验中心「通用外部 AI 助教接入」本地私密配置仓库：
 *   - 存于 plugin_kv（pluginId = '__quiz_bot__'，key = 'grok_webhook_v1'，向下 100% 兼容历史配置）
 *   - '__' 前缀命名空间永不进入 WebDAV sync_oplog，所有 URL / Key 均仅存本机、绝不硬编码
 *   - 同一入口同时支持两种开放接入方式（不绑定单一厂商）：
 *       1) webhook_webdav：异步 Webhook + 坚果云 WebDAV v1.1 开放协议
 *          （适用 Grok Bot、Coze、Dify、n8n、FastGPT、自建 Agent 等任意外部机器人）
 *       2) direct_openai：同步直连 OpenAI 兼容 /chat/completions 接口
 *          （可直接复用「统一 AI 接口中心」，也可单独填任意模型如 DeepSeek / 千问 / ChatGPT / Gemini / Claude / Ollama）
 */

import { PluginKVStore } from '@core/database/PluginKVStore';

export const QUIZ_BOT_PLUGIN_ID = '__quiz_bot__';
export const QUIZ_BOT_CONFIG_KEY = 'grok_webhook_v1';
export const DEFAULT_VOCAB_SYNC_DIR = '/VocabSync';
export const DEFAULT_EXTERNAL_AI_NAME = '外部 AI 助教';

export type ExternalQuizAiMode = 'webhook_webdav' | 'direct_openai';

export interface ExternalQuizAiConfig {
  /** 是否启用测验结束自动调用外部 AI 生成报告 */
  enabled: boolean;
  /** 接入方式：异步 Webhook + 坚果云 WebDAV（v1.1 通用协议） | 同步直连 OpenAI 兼容 API */
  connectionMode: ExternalQuizAiMode;
  /** 用户自定义显示名称（如 Grok Bot / Coze 助教 / Dify Agent / DeepSeek 诊断） */
  providerName: string;
  /** 异步 Webhook 公网 HTTPS 地址（webhook_webdav 模式） */
  webhookUrl: string;
  /** Bearer Token 鉴权密钥（Authorization: Bearer <WEBHOOK_KEY>） */
  webhookKey: string;
  /** 坚果云 WebDAV 协作根目录，默认 '/VocabSync' */
  vocabSyncDir: string;
  /** 是否在刷新 SKILL.md 时同步写入 /VocabSync/profile/ */
  syncSkillToProfile: boolean;
  /** direct_openai 模式下，是否直接复用「统一 AI 接口中心」的 BaseURL / Model / Key */
  reuseUnifiedAiApi: boolean;
  /** direct_openai 独立接口 BaseURL（关闭复用时生效） */
  directBaseUrl: string;
  /** direct_openai 独立模型名（关闭复用时生效） */
  directModel: string;
  /** direct_openai 独立 API Key（关闭复用时生效） */
  directApiKey: string;
}

/** 保持向后兼容的类型别名 */
export type GrokBotWebhookConfig = ExternalQuizAiConfig;

export const DEFAULT_EXTERNAL_QUIZ_AI_CONFIG: ExternalQuizAiConfig = {
  enabled: true,
  connectionMode: 'webhook_webdav',
  providerName: '',
  webhookUrl: '',
  webhookKey: '',
  vocabSyncDir: DEFAULT_VOCAB_SYNC_DIR,
  syncSkillToProfile: true,
  reuseUnifiedAiApi: true,
  directBaseUrl: '',
  directModel: '',
  directApiKey: '',
};

export const DEFAULT_GROK_BOT_CONFIG = DEFAULT_EXTERNAL_QUIZ_AI_CONFIG;

export const EXTERNAL_AI_NAME_PRESETS = [
  '通用 Webhook Bot',
  'Grok Bot',
  'Coze / Dify / n8n',
  '自建 Agent',
] as const;

type ConfigListener = (config: ExternalQuizAiConfig) => void;
const listeners = new Set<ConfigListener>();
let cachedConfig: ExternalQuizAiConfig | null = null;

/** 规范化坚果云协作根目录，返回形如 '/VocabSync' 的标准路径（过滤非法 '..'） */
export function normalizeVocabSyncDir(raw: string | undefined | null): string {
  const parts = String(raw ?? '')
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== '.' && p !== '..');
  if (parts.length === 0) return DEFAULT_VOCAB_SYNC_DIR;
  return '/' + parts.join('/');
}

export function sanitizeExternalQuizAiConfig(
  raw: Partial<ExternalQuizAiConfig> | null | undefined
): ExternalQuizAiConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_EXTERNAL_QUIZ_AI_CONFIG };
  }
  const mode: ExternalQuizAiMode =
    raw.connectionMode === 'direct_openai' ? 'direct_openai' : 'webhook_webdav';
  return {
    enabled:
      typeof raw.enabled === 'boolean'
        ? raw.enabled
        : DEFAULT_EXTERNAL_QUIZ_AI_CONFIG.enabled,
    connectionMode: mode,
    providerName:
      typeof raw.providerName === 'string' ? raw.providerName.trim().slice(0, 32) : '',
    webhookUrl: typeof raw.webhookUrl === 'string' ? raw.webhookUrl.trim() : '',
    webhookKey: typeof raw.webhookKey === 'string' ? raw.webhookKey.trim() : '',
    vocabSyncDir: normalizeVocabSyncDir(raw.vocabSyncDir),
    syncSkillToProfile:
      typeof raw.syncSkillToProfile === 'boolean'
        ? raw.syncSkillToProfile
        : DEFAULT_EXTERNAL_QUIZ_AI_CONFIG.syncSkillToProfile,
    reuseUnifiedAiApi:
      typeof raw.reuseUnifiedAiApi === 'boolean'
        ? raw.reuseUnifiedAiApi
        : DEFAULT_EXTERNAL_QUIZ_AI_CONFIG.reuseUnifiedAiApi,
    directBaseUrl: typeof raw.directBaseUrl === 'string' ? raw.directBaseUrl.trim() : '',
    directModel: typeof raw.directModel === 'string' ? raw.directModel.trim() : '',
    directApiKey: typeof raw.directApiKey === 'string' ? raw.directApiKey.trim() : '',
  };
}

export const sanitizeGrokBotConfig = sanitizeExternalQuizAiConfig;

/** 返回界面展示用的 AI 助教名称（不硬编码单一品牌） */
export function resolveExternalQuizAiDisplayName(
  config: Partial<ExternalQuizAiConfig> | null | undefined
): string {
  const custom = typeof config?.providerName === 'string' ? config.providerName.trim() : '';
  if (custom.length > 0) return custom;
  if (config?.connectionMode === 'direct_openai') {
    const m = typeof config.directModel === 'string' ? config.directModel.trim() : '';
    return m.length > 0 && !config.reuseUnifiedAiApi ? m : '直连 AI 助教';
  }
  return DEFAULT_EXTERNAL_AI_NAME;
}

/** 仅检查 Webhook 模式凭据是否完整 */
export function isGrokBotWebhookReady(
  config: Partial<ExternalQuizAiConfig> | null | undefined
): boolean {
  if (!config || !config.enabled) return false;
  if (config.connectionMode === 'direct_openai') return false;
  const url = typeof config.webhookUrl === 'string' ? config.webhookUrl.trim() : '';
  const key = typeof config.webhookKey === 'string' ? config.webhookKey.trim() : '';
  return /^https?:\/\/.+/i.test(url) && key.length > 0;
}

/**
 * 判断外部 AI 测验入口是否已就绪（兼容两种模式）：
 *   - webhook_webdav：需启用且填好合法 Webhook URL + Key
 *   - direct_openai：需启用，且（复用统一 AI 接口时外部传入 unifiedApiReady，或已填好独立 BaseURL + Model + Key）
 */
export function isExternalQuizAiReady(
  config: Partial<ExternalQuizAiConfig> | null | undefined,
  options: { unifiedApiReady?: boolean } = {}
): boolean {
  if (!config || !config.enabled) return false;
  if (config.connectionMode === 'direct_openai') {
    if (config.reuseUnifiedAiApi !== false) {
      return Boolean(options.unifiedApiReady);
    }
    const url = typeof config.directBaseUrl === 'string' ? config.directBaseUrl.trim() : '';
    const model = typeof config.directModel === 'string' ? config.directModel.trim() : '';
    const key = typeof config.directApiKey === 'string' ? config.directApiKey.trim() : '';
    return /^https?:\/\/.+/i.test(url) && model.length > 0 && key.length > 0;
  }
  return isGrokBotWebhookReady(config);
}

export function maskWebhookKey(raw: string): string {
  const k = raw.trim();
  if (!k) return '未配置';
  if (k.length <= 8) return '••••' + k.slice(-2);
  return k.slice(0, 4) + '••••••' + k.slice(-4);
}

function notifyListeners(config: ExternalQuizAiConfig): void {
  for (const fn of listeners) {
    try {
      fn(config);
    } catch {
      // ignore
    }
  }
}

export function subscribeExternalQuizAiConfig(listener: ConfigListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const subscribeGrokBotConfig = subscribeExternalQuizAiConfig;

export async function loadExternalQuizAiConfig(
  forceReload = false
): Promise<ExternalQuizAiConfig> {
  if (!forceReload && cachedConfig !== null) {
    return { ...cachedConfig };
  }
  const raw = await PluginKVStore.get<Partial<ExternalQuizAiConfig>>(
    QUIZ_BOT_PLUGIN_ID,
    QUIZ_BOT_CONFIG_KEY
  );
  const clean = sanitizeExternalQuizAiConfig(raw);
  cachedConfig = clean;
  return { ...clean };
}

export const loadGrokBotConfig = loadExternalQuizAiConfig;

export async function saveExternalQuizAiConfig(
  patch: Partial<ExternalQuizAiConfig>
): Promise<ExternalQuizAiConfig> {
  const current = await loadExternalQuizAiConfig(true);
  const next = sanitizeExternalQuizAiConfig({ ...current, ...patch });
  cachedConfig = next;
  await PluginKVStore.set(QUIZ_BOT_PLUGIN_ID, QUIZ_BOT_CONFIG_KEY, next);
  notifyListeners(next);
  return { ...next };
}

export const saveGrokBotConfig = saveExternalQuizAiConfig;

export function clearGrokBotConfigCache(): void {
  cachedConfig = null;
}

/** 通用开放接入规范文本（用户可在设置页一键复制发给任意第三方 AI / Bot 平台直接对接） */
export function buildUniversalProtocolSpecText(vocabSyncDir: string = DEFAULT_VOCAB_SYNC_DIR): string {
  const root = normalizeVocabSyncDir(vocabSyncDir);
  return `# Parro 外部 AI 测验助教开放对接协议 (v1.1)

适用于任意支持 Webhook + WebDAV 的外部 AI 助手 / Agent（如 Grok Bot、Coze、Dify、n8n、FastGPT、自建服务）。

## 1. 请求方式（Parro → 你的 AI Webhook）
- Method: POST <你的 Webhook URL>
- Headers:
  - Authorization: Bearer <你的 WEBHOOK_KEY>
  - Content-Type: application/json
- 接单判定：收到请求后请立即返回 **HTTP 200** 表示已接单（非 200 视为失败不进入轮询）。

## 2. 请求体核心字段（schema_version: "1.1"）
- quiz_id: "yyyyMMdd_HHmmss_<4位随机>"
- task_type: "quiz_report"
- options: { generate_analysis: true, generate_text: ["examples","mnemonics","short_story"], generate_audio: ["review_mix_mp3"], accent: "en-US"|"en-GB" }
- summary: { quiz_kind: "normal"|"diagnostic", total, correct, accuracy, weighted_error_rate, duration_sec, rounds: [{ round, asked, wrong }] }
- wrong_words: [{ word, meaning, user_answer, history_wrong_count, wrong_attempts, used_audio_hint, retyped_correctly, answer_study_sec, action_trace }]
- slow_words: [{ word, meaning, think_sec, used_audio_hint, action_trace }]
- audio_hint_words: [{ word, meaning, audio_play_count, think_sec, action_trace }]
- behavior_summary: 全场微动作统计（听音次数、重拼次数、跳过次数、退格次数、起手耗时）
- word_traces: 全场逐词小动作时间线（含错拼原样、听音提示、看答案重拼）

## 3. WebDAV 协作目录（默认根目录 ${root}）
- 读取用户档案：${root}/profile/SKILL.md 与 ${root}/profile/learning_state.json
- 写回分析报告：${root}/reports/{quiz_id}.json
- 写回唯一串讲音频（可选）：${root}/audio/{quiz_id}/review_mix.mp3（不再逐词生成单词 MP3）
- 写回下次推荐词：${root}/meta/next_recommend.json

## 4. 写回报告 JSON 格式（${root}/reports/{quiz_id}.json）
{
  "schema_version": "1.1",
  "quiz_id": "<同请求>",
  "status": "ready",
  "error_message": "",
  "generated_at": "2026-12-25T21:10:28+08:00",
  "overview": "总评...",
  "weak_patterns": ["薄弱规律1"],
  "word_details": [
    { "word": "ambiguous", "mnemonic": "词根助记", "confusable": "易混词", "example_en": "...", "example_zh": "..." }
  ],
  "short_story": { "title": "错词串联短文", "content_en": "...", "content_zh": "..." },
  "review_mix_audio_path": "${root}/audio/{quiz_id}/review_mix.mp3",
  "recommended_next_words": ["ambiguous", "reluctant"],
  "next_review_plan": "下一步复习建议..."
}
失败时请写入 status: "failed" 与 error_message。Parro 按 10s / 18s / 30s / 48s / 70s 拉取报告。
`;
}
