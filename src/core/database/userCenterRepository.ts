/**
 * src/core/database/userCenterRepository.ts
 * --------------------------------------------------------
 * Parro 「个人中心」统一用户数据仓库：
 *   - 集中汇总并管理全部个人数据（学习进度、词本、收藏、自定义词书、API Key、Skill 档案）
 *   - 统一保存与同步 API Key 保险库、Skill 自动上传云服务器配置（支持 WebDAV + 自定义云接口）
 *   - 提供「清除数据」能力，支持显式勾选「是否同时清除 API Key」
 */

import { PluginKVStore } from './PluginKVStore';
import { initDatabase, withExclusiveTransaction } from './schema';

export const USER_CENTER_PLUGIN_ID = 'user_center';
const CLOUD_CONFIG_KEY = 'skill_cloud_config_v1';
const SKILL_ARCHIVE_KEY = 'skill_archive_v1';
const API_VAULT_KEY = 'api_key_vault_v1';

const BUILTIN_BOOK_IDS = new Set([
  'book_cet4_core',
  'book_cet6_core',
  'book_kaoyan_core',
  'book_essential_base',
  'book_ielts_8000',
]);

export interface SkillCloudConfig {
  autoSyncToCloud: boolean;
  customEndpointUrl: string;
  customBearerToken: string;
  lastUploadedAt: number | null;
  lastUploadStatus: string;
}

export interface UserCenterSkillArchive {
  skillMd: string;
  stateJson: string;
  updatedAt: number;
}

export interface UserCenterApiVault {
  providerId: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  updatedAt: number;
}

export interface UserCenterSummary {
  learnedWords: number;
  notebookWords: number;
  masteredWords: number;
  customBooks: number;
  extraWords: number;
  hasApiKey: boolean;
  apiProvider: string;
  apiModel: string;
  apiKeyMasked: string;
  hasSkillArchive: boolean;
  skillUpdatedAt: number | null;
  cloudConfig: SkillCloudConfig;
}

const DEFAULT_CLOUD_CONFIG: SkillCloudConfig = {
  autoSyncToCloud: true,
  customEndpointUrl: '',
  customBearerToken: '',
  lastUploadedAt: null,
  lastUploadStatus: '尚未上传',
};

function maskKey(raw: string): string {
  const k = raw.trim();
  if (!k) return '未配置';
  if (k.length <= 8) return '••••' + k.slice(-2);
  return k.slice(0, 4) + '••••••' + k.slice(-4);
}

export async function loadSkillCloudConfig(): Promise<SkillCloudConfig> {
  const raw = await PluginKVStore.get<Partial<SkillCloudConfig>>(
    USER_CENTER_PLUGIN_ID,
    CLOUD_CONFIG_KEY
  );
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_CLOUD_CONFIG };
  return {
    autoSyncToCloud: raw.autoSyncToCloud !== false,
    customEndpointUrl: typeof raw.customEndpointUrl === 'string' ? raw.customEndpointUrl.trim() : '',
    customBearerToken: typeof raw.customBearerToken === 'string' ? raw.customBearerToken.trim() : '',
    lastUploadedAt: typeof raw.lastUploadedAt === 'number' ? raw.lastUploadedAt : null,
    lastUploadStatus:
      typeof raw.lastUploadStatus === 'string' && raw.lastUploadStatus.length > 0
        ? raw.lastUploadStatus
        : DEFAULT_CLOUD_CONFIG.lastUploadStatus,
  };
}

export async function saveSkillCloudConfig(
  patch: Partial<SkillCloudConfig>
): Promise<SkillCloudConfig> {
  const curr = await loadSkillCloudConfig();
  const next: SkillCloudConfig = {
    ...curr,
    ...patch,
    customEndpointUrl:
      typeof patch.customEndpointUrl === 'string'
        ? patch.customEndpointUrl.trim()
        : curr.customEndpointUrl,
    customBearerToken:
      typeof patch.customBearerToken === 'string'
        ? patch.customBearerToken.trim()
        : curr.customBearerToken,
  };
  await PluginKVStore.set(USER_CENTER_PLUGIN_ID, CLOUD_CONFIG_KEY, next);
  return next;
}

/** 同步镜像一份 API Key 到「个人中心」仓库 */
export async function syncApiVaultSnapshot(vault: Omit<UserCenterApiVault, 'updatedAt'>): Promise<void> {
  await PluginKVStore.set<UserCenterApiVault>(USER_CENTER_PLUGIN_ID, API_VAULT_KEY, {
    ...vault,
    updatedAt: Date.now(),
  });
}

/** 同步镜像一份最新 Skill 到「个人中心」仓库，并在开启自动上传时推送至自定义云服务器 */
export async function archiveAndUploadSkill(
  skillMd: string,
  stateJson: string
): Promise<{ uploadedToCustomCloud: boolean; statusText: string }> {
  const now = Date.now();
  await PluginKVStore.set<UserCenterSkillArchive>(USER_CENTER_PLUGIN_ID, SKILL_ARCHIVE_KEY, {
    skillMd,
    stateJson,
    updatedAt: now,
  });

  const cfg = await loadSkillCloudConfig();
  if (!cfg.autoSyncToCloud) {
    return { uploadedToCustomCloud: false, statusText: '已存本地个人中心（自动云上传已关闭）' };
  }

  let statusParts: string[] = ['已写入个人中心仓库'];
  let uploadedToCustomCloud = false;

  if (cfg.customEndpointUrl.length > 0) {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (cfg.customBearerToken.length > 0) {
        headers.Authorization = 'Bearer ' + cfg.customBearerToken;
      }
      const resp = await fetch(cfg.customEndpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          app: 'Parro',
          updatedAt: now,
          skillMd,
          learningState: JSON.parse(stateJson),
        }),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      uploadedToCustomCloud = true;
      statusParts.push('已上传云服务器');
    } catch (err: unknown) {
      statusParts.push(
        '云服务器上传失败(' + (err instanceof Error ? err.message : String(err)) + ')'
      );
    }
  }

  const statusText = statusParts.join(' · ');
  await saveSkillCloudConfig({
    lastUploadedAt: now,
    lastUploadStatus: statusText,
  });

  return { uploadedToCustomCloud, statusText };
}

export async function getUserCenterSummary(): Promise<UserCenterSummary> {
  const db = await initDatabase();

  const [progRows, bookRows, extraRow, aiSettingsRaw, skillArchive, cloudConfig] =
    await Promise.all([
      db.getAllAsync<{
        color_tag: string;
        in_vocab_notebook: number;
        total_review_count: number;
        unfamiliar_count: number | null;
      }>('SELECT color_tag, in_vocab_notebook, total_review_count, unfamiliar_count FROM word_progress;'),
      db.getAllAsync<{ id: string }>('SELECT id FROM word_books;'),
      db.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM extra_scheduled_words;'),
      PluginKVStore.get<{
        providerId?: string;
        model?: string;
        apiKey?: string;
      }>('ext-ai-coach', 'ai_coach_settings_v1'),
      PluginKVStore.get<UserCenterSkillArchive>(USER_CENTER_PLUGIN_ID, SKILL_ARCHIVE_KEY),
      loadSkillCloudConfig(),
    ]);

  let learnedWords = 0;
  let notebookWords = 0;
  let masteredWords = 0;
  for (const r of progRows) {
    if (
      r.color_tag !== 'unlearned' ||
      r.total_review_count > 0 ||
      (typeof r.unfamiliar_count === 'number' && r.unfamiliar_count > 0)
    ) {
      learnedWords += 1;
    }
    if (r.in_vocab_notebook === 1) notebookWords += 1;
    if (r.color_tag === 'mastered_green') masteredWords += 1;
  }

  const customBooks = bookRows.filter((b) => !BUILTIN_BOOK_IDS.has(b.id)).length;
  const apiKey = typeof aiSettingsRaw?.apiKey === 'string' ? aiSettingsRaw.apiKey.trim() : '';

  return {
    learnedWords,
    notebookWords,
    masteredWords,
    customBooks,
    extraWords: extraRow?.cnt ?? 0,
    hasApiKey: apiKey.length > 0,
    apiProvider: aiSettingsRaw?.providerId ?? '未选择',
    apiModel: aiSettingsRaw?.model ?? '未设置',
    apiKeyMasked: maskKey(apiKey),
    hasSkillArchive: Boolean(skillArchive?.skillMd),
    skillUpdatedAt: skillArchive?.updatedAt ?? null,
    cloudConfig,
  };
}

/**
 * 清除个人中心全部个人数据（保留内置 10,963 词库与 5 本内置词书）。
 * @param clearApiKey true = 连同 API Key 一并清除；false = 保留 API Key 配置
 */
export async function clearUserCenterData(options: { clearApiKey: boolean }): Promise<void> {
  await withExclusiveTransaction<void>(async (txn) => {
    // 1. 清空学习进度、明日额外词、同步日志、打卡记录
    await txn.runAsync('DELETE FROM word_progress;');
    await txn.runAsync('DELETE FROM extra_scheduled_words;');
    await txn.runAsync('DELETE FROM sync_oplog;');
    await txn.runAsync(
      "UPDATE study_lists SET first_studied_date = NULL, completed_review_stages = '[]';"
    );

    // 2. 删除用户自定义词书及其 List（保留 5 本内置词书）
    const allBooks = await txn.getAllAsync<{ id: string }>('SELECT id FROM word_books;');
    for (const b of allBooks) {
      if (!BUILTIN_BOOK_IDS.has(b.id)) {
        await txn.runAsync('DELETE FROM study_lists WHERE book_id = ?;', [b.id]);
        await txn.runAsync('DELETE FROM word_books WHERE id = ?;', [b.id]);
      }
    }

    // 3. 清理 plugin_kv 中的个人数据（按选项保留或清除 API Key）
    const kvRows = await txn.getAllAsync<{ plugin_id: string; key: string }>(
      'SELECT plugin_id, key FROM plugin_kv;'
    );
    for (const row of kvRows) {
      // 保留内核基础标识（device_id、内置词库版本）
      if (
        row.plugin_id === '__core__' &&
        (row.key === 'device_id' || row.key === 'builtin_vocab_seed_version')
      ) {
        continue;
      }
      // 不清除 API Key 时，保留 AI 接口配置与个人中心 API 保险库
      if (
        !options.clearApiKey &&
        ((row.plugin_id === 'ext-ai-coach' && row.key === 'ai_coach_settings_v1') ||
          (row.plugin_id === USER_CENTER_PLUGIN_ID && row.key === API_VAULT_KEY))
      ) {
        continue;
      }
      await txn.runAsync('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?;', [
        row.plugin_id,
        row.key,
      ]);
    }
  });
}
