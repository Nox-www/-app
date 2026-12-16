/**
 * src/core/database/userCenterRepository.ts
 * --------------------------------------------------------
 * Parro 「个人中心」统一用户数据仓库：
 *   - 集中汇总并管理全部个人数据（学习进度、词本、收藏、自定义词书、API Key、Skill 档案）
 *   - 统一保存与同步 API Key 保险库、Skill 自动上传云服务器配置（支持 WebDAV + 自定义云接口）
 *   - 提供「清除数据」能力，支持显式勾选「是否同时清除 API Key」
 */

import { Platform } from 'react-native';

import { PluginKVStore } from './PluginKVStore';
import { isConnectionSetting, isDeviceOnly, preserveLocalConnection } from './localSettings';
import { getDeviceId, initDatabase, withExclusiveTransaction } from './schema';

export const USER_CENTER_PLUGIN_ID = 'user_center';
const CLOUD_CONFIG_KEY = 'skill_cloud_config_v1';
const SKILL_ARCHIVE_KEY = 'skill_archive_v1';
const API_VAULT_KEY = 'api_key_vault_v1';
const DEVICE_PROFILE_KEY = 'device_profile_v1';
const LINKED_DEVICES_KEY = 'linked_devices_cache_v1';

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
      if (isConnectionSetting(row.plugin_id, row.key) &&
          (!options.clearApiKey || row.plugin_id === '__sync__' || row.key === CLOUD_CONFIG_KEY)) {
        continue;
      }
      await txn.runAsync('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?;', [
        row.plugin_id,
        row.key,
      ]);
    }
  });
}

// ==========================================================
// 全量个人数据本地快照备份 / 无损恢复（.parro.json）
// ==========================================================

export interface ParroFullBackupPayload {
  format: 'parro_full_backup_v1';
  exportedAt: number;
  word_books: Record<string, unknown>[];
  study_lists: Record<string, unknown>[];
  word_progress: Record<string, unknown>[];
  extra_scheduled_words: Record<string, unknown>[];
  plugin_kv: Record<string, unknown>[];
  custom_words: Record<string, unknown>[];
}

/** 导出全部个人数据（学习进度、词书排版、生词本、API Key、网盘设置、精听素材、Skill 档案等）为 JSON 字符串 */
export async function exportFullPersonalBackupJson(): Promise<{
  json: string;
  counts: { progress: number; books: number; kv: number; extras: number };
}> {
  const db = await initDatabase();
  const [wordBooks, studyLists, wordProgress, extraWords, pluginKv] = await Promise.all([
    db.getAllAsync<Record<string, unknown>>('SELECT * FROM word_books;'),
    db.getAllAsync<Record<string, unknown>>('SELECT * FROM study_lists;'),
    db.getAllAsync<Record<string, unknown>>('SELECT * FROM word_progress;'),
    db.getAllAsync<Record<string, unknown>>('SELECT * FROM extra_scheduled_words;'),
    db.getAllAsync<Record<string, unknown>>('SELECT * FROM plugin_kv;'),
  ]);

  // 仅打包自定义词书涉及的词条（内置 10,963 词启动时会自动还原，避免备份文件过大）
  const customBookIds = new Set(
    wordBooks
      .map((b) => String(b.id ?? ''))
      .filter((id) => id.length > 0 && !BUILTIN_BOOK_IDS.has(id))
  );
  const customWordIdSet = new Set<string>();
  for (const list of studyLists) {
    if (!customBookIds.has(String(list.book_id ?? ''))) continue;
    try {
      const ids = JSON.parse(String(list.word_ids ?? '[]'));
      if (Array.isArray(ids)) {
        for (const wid of ids) {
          if (typeof wid === 'string' && wid) customWordIdSet.add(wid);
        }
      }
    } catch {
      // ignore
    }
  }

  const customWords: Record<string, unknown>[] = [];
  const customIds = Array.from(customWordIdSet);
  for (let i = 0; i < customIds.length; i += 200) {
    const chunk = customIds.slice(i, i + 200);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await db.getAllAsync<Record<string, unknown>>(
      `SELECT * FROM words WHERE id IN (${placeholders});`,
      chunk
    );
    customWords.push(...rows);
  }

  const payload: ParroFullBackupPayload = {
    format: 'parro_full_backup_v1',
    exportedAt: Date.now(),
    word_books: wordBooks,
    study_lists: studyLists,
    word_progress: wordProgress,
    extra_scheduled_words: extraWords,
    plugin_kv: pluginKv,
    custom_words: customWords,
  };

  return {
    json: JSON.stringify(payload),
    counts: {
      progress: wordProgress.length,
      books: wordBooks.length,
      kv: pluginKv.length,
      extras: extraWords.length,
    },
  };
}

/** 从 .parro.json 备份文件无损恢复全部个人数据（单事务原子写入） */
export async function importFullPersonalBackupJson(rawJson: string): Promise<{
  progress: number;
  books: number;
  kv: number;
  extras: number;
}> {
  let parsed: Partial<ParroFullBackupPayload>;
  try {
    parsed = JSON.parse(rawJson) as Partial<ParroFullBackupPayload>;
  } catch {
    throw new Error('备份文件不是有效的 JSON 格式');
  }
  if (parsed.format !== 'parro_full_backup_v1') {
    throw new Error('不支持的备份文件格式（请使用 Parro 导出的 .parro.json 文件）');
  }

  const wordBooks = Array.isArray(parsed.word_books) ? parsed.word_books : [];
  const studyLists = Array.isArray(parsed.study_lists) ? parsed.study_lists : [];
  const wordProgress = Array.isArray(parsed.word_progress) ? parsed.word_progress : [];
  const extraWords = Array.isArray(parsed.extra_scheduled_words) ? parsed.extra_scheduled_words : [];
  const pluginKv = Array.isArray(parsed.plugin_kv) ? parsed.plugin_kv : [];
  const customWords = Array.isArray(parsed.custom_words) ? parsed.custom_words : [];
  let restoredKv = 0;

  await withExclusiveTransaction<void>(async (txn) => {
    for (const w of customWords) {
      await txn.runAsync(
        `INSERT OR REPLACE INTO words
          (id, spelling, spelling_key, phonetic_us, phonetic_uk, meanings, syllables, root_affix, tags, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          String(w.id ?? ''),
          String(w.spelling ?? ''),
          String(w.spelling_key ?? ''),
          (w.phonetic_us as string | null) ?? null,
          (w.phonetic_uk as string | null) ?? null,
          String(w.meanings ?? '[]'),
          (w.syllables as string | null) ?? null,
          (w.root_affix as string | null) ?? null,
          (w.tags as string | null) ?? null,
          Number(w.updated_at ?? Date.now()),
        ]
      );
    }

    for (const b of wordBooks) {
      await txn.runAsync(
        `INSERT OR REPLACE INTO word_books
          (id, title, category, total_words, words_per_list, is_shuffle, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          String(b.id ?? ''),
          String(b.title ?? ''),
          String(b.category ?? 'custom'),
          Number(b.total_words ?? 0),
          Number(b.words_per_list ?? 50),
          Number(b.is_shuffle ?? 0),
          Number(b.created_at ?? Date.now()),
          Number(b.updated_at ?? Date.now()),
        ]
      );
    }

    for (const l of studyLists) {
      await txn.runAsync(
        `INSERT OR REPLACE INTO study_lists
          (id, book_id, list_index, title, word_ids, first_studied_date, completed_review_stages, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          String(l.id ?? ''),
          String(l.book_id ?? ''),
          Number(l.list_index ?? 1),
          String(l.title ?? 'List 1'),
          String(l.word_ids ?? '[]'),
          (l.first_studied_date as string | null) ?? null,
          String(l.completed_review_stages ?? '[]'),
          Number(l.updated_at ?? Date.now()),
        ]
      );
    }

    for (const p of wordProgress) {
      const updatedAt = Number(p.updated_at ?? Date.now());
      const unfamiliarCount = Number(p.unfamiliar_count ?? 0);
      const colorTag = String(p.color_tag ?? 'unlearned');
      const rawUnfamTs = Number(p.unfamiliar_updated_at ?? 0);
      const unfamiliarUpdatedAt =
        Number.isFinite(rawUnfamTs) && rawUnfamTs > 0
          ? rawUnfamTs
          : unfamiliarCount > 0 || colorTag === 'mastered_green'
            ? updatedAt
            : 0;
      await txn.runAsync(
        `INSERT OR REPLACE INTO word_progress
          (word_id, color_tag, in_vocab_notebook, ebbinghaus_stage, next_review_date, total_review_count, wrong_count, spelling_wrong_count, unfamiliar_count, unfamiliar_updated_at, last_studied_at, last_practice_mode, device_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          String(p.word_id ?? ''),
          colorTag,
          Number(p.in_vocab_notebook ?? 0),
          Number(p.ebbinghaus_stage ?? 0),
          (p.next_review_date as string | null) ?? null,
          Number(p.total_review_count ?? 0),
          Number(p.wrong_count ?? 0),
          Number(p.spelling_wrong_count ?? 0),
          unfamiliarCount,
          unfamiliarUpdatedAt,
          Number(p.last_studied_at ?? 0),
          (p.last_practice_mode as string | null) ?? null,
          String(p.device_id ?? 'backup_restore'),
          updatedAt,
        ]
      );
    }

    for (const e of extraWords) {
      await txn.runAsync(
        `INSERT OR REPLACE INTO extra_scheduled_words
          (id, word_id, target_date, source, context_sentence, context_translation, is_consumed, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          String(e.id ?? ''),
          String(e.word_id ?? ''),
          String(e.target_date ?? ''),
          String(e.source ?? 'manual'),
          (e.context_sentence as string | null) ?? null,
          (e.context_translation as string | null) ?? null,
          Number(e.is_consumed ?? 0),
          Number(e.created_at ?? Date.now()),
          Number(e.updated_at ?? Date.now()),
        ]
      );
    }

    for (const kv of pluginKv) {
      const pluginId = String(kv.plugin_id ?? '');
      const key = String(kv.key ?? '');
      // Device identity and sync cursors belong to this installation.
      if (isDeviceOnly(pluginId, key)) continue;
      if (isConnectionSetting(pluginId, key)) {
        const local = await txn.getFirstAsync<{ json_value: string }>(
          'SELECT json_value FROM plugin_kv WHERE plugin_id = ? AND key = ?;',
          [pluginId, key]
        );
        if (local && preserveLocalConnection(pluginId, key, local.json_value)) continue;
      }
      restoredKv += 1;
      await txn.runAsync(
        `INSERT OR REPLACE INTO plugin_kv (plugin_id, key, json_value, updated_at)
         VALUES (?, ?, ?, ?);`,
        [
          pluginId,
          key,
          String(kv.json_value ?? 'null'),
          Number(kv.updated_at ?? Date.now()),
        ]
      );
    }
  });

  return {
    progress: wordProgress.length,
    books: wordBooks.length,
    kv: restoredKv,
    extras: extraWords.length,
  };
}

// ==========================================================
// 多设备身份档案与云端设备列表缓存（配合 WebDAV devices.json）
// ==========================================================

export interface LocalDeviceProfile {
  deviceId: string;
  deviceName: string;
  userNickname: string;
  platform: 'android' | 'ios' | 'web';
}

export interface LinkedDeviceRecord {
  deviceId: string;
  deviceName: string;
  userNickname: string;
  platform: 'android' | 'ios' | 'web';
  appVersion: string;
  lastSyncAt: number;
}

function defaultDeviceName(): string {
  if (Platform.OS === 'android') return 'Android 设备';
  if (Platform.OS === 'ios') return 'iOS 设备';
  return '电脑浏览器';
}

function currentPlatformTag(): 'android' | 'ios' | 'web' {
  if (Platform.OS === 'android') return 'android';
  if (Platform.OS === 'ios') return 'ios';
  return 'web';
}

export async function loadLocalDeviceProfile(): Promise<LocalDeviceProfile> {
  const deviceId = await getDeviceId();
  const stored = await PluginKVStore.get<Partial<LocalDeviceProfile>>(
    USER_CENTER_PLUGIN_ID,
    DEVICE_PROFILE_KEY
  );
  return {
    deviceId,
    deviceName:
      typeof stored?.deviceName === 'string' && stored.deviceName.trim().length > 0
        ? stored.deviceName.trim()
        : defaultDeviceName(),
    userNickname:
      typeof stored?.userNickname === 'string' && stored.userNickname.trim().length > 0
        ? stored.userNickname.trim()
        : 'Parro 学习者',
    platform: currentPlatformTag(),
  };
}

export async function saveLocalDeviceProfile(
  patch: Partial<Pick<LocalDeviceProfile, 'deviceName' | 'userNickname'>>
): Promise<LocalDeviceProfile> {
  const curr = await loadLocalDeviceProfile();
  const next: LocalDeviceProfile = {
    ...curr,
    deviceName:
      typeof patch.deviceName === 'string' && patch.deviceName.trim().length > 0
        ? patch.deviceName.trim().slice(0, 32)
        : curr.deviceName,
    userNickname:
      typeof patch.userNickname === 'string' && patch.userNickname.trim().length > 0
        ? patch.userNickname.trim().slice(0, 24)
        : curr.userNickname,
  };
  await PluginKVStore.set(USER_CENTER_PLUGIN_ID, DEVICE_PROFILE_KEY, next);
  return next;
}

export async function loadCachedLinkedDevices(): Promise<LinkedDeviceRecord[]> {
  const raw = await PluginKVStore.get<LinkedDeviceRecord[]>(
    USER_CENTER_PLUGIN_ID,
    LINKED_DEVICES_KEY
  );
  return Array.isArray(raw) ? raw : [];
}

export async function saveCachedLinkedDevices(devices: LinkedDeviceRecord[]): Promise<void> {
  await PluginKVStore.set(USER_CENTER_PLUGIN_ID, LINKED_DEVICES_KEY, devices);
}
