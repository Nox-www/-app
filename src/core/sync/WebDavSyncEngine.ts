/**
 * 工单 #12 · 文件 ①  ——  src/core/sync/WebDavSyncEngine.ts
 * --------------------------------------------------------
 * 双安卓（及 PC）无感互通内核：WebDAV 增量同步 + .tansync 离线互传。
 *
 * 一、任意标准 WebDAV（坚果云免费版 / Alist / Nextcloud / 群晖 …）
 *     MKCOL 建目录 → PROPFIND 列文件 → PUT 上传增量包 → GET 拉取 → DELETE 清理
 *     认证统一走 HTTP Basic（坚果云必须用「应用密码」，不是登录密码）。
 *
 * 二、增量推送（只上传本机新改动，绝不整库重传）
 *     sync_oplog 中 seq > 上传水位 的本机记录 → /<远程目录>/oplog_<deviceId>_<ts>.json
 *     每包 800 条封顶，超大词书导入自动分片；全部成功后才推进水位并裁剪本地日志。
 *
 * 三、增量拉取 + LWW 无损合并（一个事务内完成，失败整体回滚）
 *     列出其他设备的 oplog_*.json，逐包按每条记录 updatedAt（Last-Write-Wins）合并：
 *       word_books / words / study_lists / word_progress / extra_scheduled_words / plugin_kv
 *     · 时间戳更大者胜；相等时保留本地（确定性，不来回抖动）
 *     · 逻辑删除（is_deleted=1）同样参与 LWW，不会被另一台设备的旧快照“复活”
 *     · words 是 extra_scheduled_words 的依赖表，必须一起合并，否则生词池只剩空壳
 *
 * 四、离线互传（没网也能一秒同步）
 *     导出 .tansync（expo-sharing）→ OPPO 互传 / 蓝牙 / 微信文件传输助手 → 另一台导入
 *     （expo-document-picker），导入走完全相同的 LWW 合并内核。
 *
 * 五、安全边界
 *     任何以 "__" 开头的 plugin_kv 命名空间（__core__ 的 device_id、__sync__ 的 WebDAV 密码）
 *     永不进入同步包：既不覆盖对方设备ID，也不把云盘密码上传到云盘。
 */

import Constants from 'expo-constants';
import { Platform } from 'react-native';

import {
  loadLocalDeviceProfile,
  saveCachedLinkedDevices,
  type LinkedDeviceRecord,
} from '@core/database/userCenterRepository';
import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import type { SQLiteDatabase } from 'expo-sqlite';
import {
  STUDIO_PLUGIN,
  mergedStudioEpisode,
  refreshStudioIndex,
  syncStudioMedia,
  type MediaRemote,
  type SyncedMediaLedger,
} from './studioMedia';

import type {
  BookCategory,
  ExtraScheduledWord,
  ExtraWordSource,
  MasteryColorTag,
  MediaEpisode,
  PracticeMode,
  StudyList,
  Word,
  WordBook,
  WordMeaning,
  WordStudyProgress,
} from '../contracts/types';
import { PluginKVStore } from '../database/PluginKVStore';
import {
  PLAN_V2_PLUGIN_ID,
  PLAN_V2_PREFIX,
  mergePlanV2ValueByKey,
} from '../scheduler/flexiblePlan';
import {
  extraScheduledWordRowToExtra,
  normalizeSpellingKey,
  studyListRowToStudyList,
  wordBookRowToWordBook,
  wordProgressRowToProgress,
  wordRowToWord,
} from '../database/repositories';
import {
  getDeviceId,
  initDatabase,
  nowMs,
  parseJsonValue,
  toJsonString,
  withExclusiveTransaction,
  type ExtraScheduledWordRow,
  type PluginKVRow,
  type StudyListRow,
  type SyncOpLogRow,
  type WordBookRow,
  type WordProgressRow,
  type WordRow,
} from '../database/schema';
import { eventBus } from '../event-bus/EventBus';
import { isLocalSetting } from '../database/localSettings';

// ==========================================================
// 0. 常量
// ==========================================================

/** 同步引擎自己的 plugin_kv 命名空间（"__" 前缀 = 永不参与同步） */
export const SYNC_PLUGIN_ID = '__sync__';

/** 远程目录默认名（挂在 WebDAV 根目录下） */
export const DEFAULT_REMOTE_DIR = 'TanMiraaSync';

/** 本地配置 / 游标在 plugin_kv 中的 key */
const CONFIG_KEY = 'webdav_config';
const STATE_KEY = 'sync_state';
const UNFAMILIAR_BACKFILL_KEY = 'unfamiliar_oplog_backfill_v3';
const UNFAMILIAR_PULL_REPLAY_KEY = 'unfamiliar_pull_replay_v3';
const SYNCED_MEDIA_LEDGER_KEY = 'synced_studio_media_v1';

/** 首页已揭开单词与单元打卡进度的跨设备同步命名空间（不以 __ 开头，允许跨端同步并集） */
export const HOME_PROGRESS_PLUGIN_ID = 'core-study';
export const HOME_PROGRESS_KEY = 'home_revealed_progress_v1';

/** 星标生词的跨设备逐词 LWW 同步命名空间 */
export const STARRED_WORDS_PLUGIN_ID = 'core-study';
export const STARRED_WORDS_KEY = 'starred_words_v1';

/** 本轮移除状态的跨设备逐单元/逐词 LWW 同步命名空间 */
export const ROUND_DISMISSED_PLUGIN_ID = 'core-study';
export const ROUND_DISMISSED_KEY = 'round_dismissed_v1';

/** 测验历史与分析报告的跨设备按记录并集 + LWW + 墓碑同步命名空间 */
export const QUIZ_HISTORY_PLUGIN_ID = 'ext-quiz-center';
export const QUIZ_HISTORY_KEY = 'quiz_history_v1';

const MAX_SYNCED_QUIZ_HISTORY = 200;

export interface SyncedQuizHistorySnapshot {
  records: Array<Record<string, unknown>>;
  deletedIds: Record<string, number>;
  updatedAt: number;
}

export function mergeQuizHistorySnapshot(
  localRaw: unknown,
  incomingRaw: unknown
): SyncedQuizHistorySnapshot {
  const read = (raw: unknown): SyncedQuizHistorySnapshot => {
    const rec = asRecord(raw);
    const deletedIds: Record<string, number> = {};
    let updatedAt = rec ? Math.max(0, Math.trunc(readNumber(rec, 'updatedAt', 0))) : 0;
    const rawDel = rec ? asRecord(rec.deletedIds) : null;
    if (rawDel) {
      for (const [id, ts] of Object.entries(rawDel)) {
        if (!id || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue;
        deletedIds[id] = Math.trunc(ts);
        if (deletedIds[id] > updatedAt) updatedAt = deletedIds[id];
      }
    }
    const records: Array<Record<string, unknown>> = [];
    if (rec && Array.isArray(rec.records)) {
      for (const item of rec.records) {
        const r = asRecord(item);
        const id = r ? readString(r, 'id') : undefined;
        if (!r || !id) continue;
        records.push(r);
        const ts = Math.max(0, Math.trunc(readNumber(r, 'updatedAt', readNumber(r, 'finishedAt', 0))));
        if (ts > updatedAt) updatedAt = ts;
      }
    }
    return { records, deletedIds, updatedAt };
  };

  const local = read(localRaw);
  const incoming = read(incomingRaw);
  const deletedIds: Record<string, number> = { ...local.deletedIds };
  let maxTs = Math.max(local.updatedAt, incoming.updatedAt);

  for (const [id, ts] of Object.entries(incoming.deletedIds)) {
    if (ts > (deletedIds[id] ?? 0)) deletedIds[id] = ts;
    if (ts > maxTs) maxTs = ts;
  }

  const byId = new Map<string, Record<string, unknown>>();
  const absorb = (item: Record<string, unknown>) => {
    const id = readString(item, 'id');
    if (!id) return;
    const itemTs = Math.max(0, Math.trunc(readNumber(item, 'updatedAt', readNumber(item, 'finishedAt', 0))));
    if ((deletedIds[id] ?? 0) >= itemTs) return;
    const prev = byId.get(id);
    if (!prev) {
      byId.set(id, item);
    } else {
      const prevTs = Math.max(0, Math.trunc(readNumber(prev, 'updatedAt', readNumber(prev, 'finishedAt', 0))));
      if (itemTs > prevTs) {
        byId.set(id, item);
      } else if (itemTs === prevTs) {
        const itemRounds = Array.isArray(item.rounds) ? item.rounds.length : 0;
        const prevRounds = Array.isArray(prev.rounds) ? prev.rounds.length : 0;
        if (itemRounds > prevRounds) byId.set(id, item);
      }
    }
    if (itemTs > maxTs) maxTs = itemTs;
  };
  for (const r of local.records) absorb(r);
  for (const r of incoming.records) absorb(r);

  const mergedRecords = Array.from(byId.values())
    .sort((a, b) => {
      const fa = Math.trunc(readNumber(a, 'finishedAt', 0));
      const fb = Math.trunc(readNumber(b, 'finishedAt', 0));
      if (fb !== fa) return fb - fa;
      return (readString(b, 'id') ?? '').localeCompare(readString(a, 'id') ?? '');
    })
    .slice(0, MAX_SYNCED_QUIZ_HISTORY);

  const trimmedDeleted: Record<string, number> = {};
  for (const [k, v] of Object.entries(deletedIds)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_SYNCED_QUIZ_HISTORY)) {
    trimmedDeleted[k] = v;
  }

  return {
    records: mergedRecords,
    deletedIds: trimmedDeleted,
    updatedAt: maxTs,
  };
}

const MAX_SYNCED_ROUND_SCOPES = 80;

export interface SyncedRoundDismissedSnapshot {
  byScopeKey: Record<
    string,
    {
      entries: Record<string, { dismissed: boolean; updatedAt: number }>;
      updatedAt: number;
    }
  >;
  updatedAt: number;
}

export function mergeRoundDismissedSnapshot(
  localRaw: unknown,
  incomingRaw: unknown
): SyncedRoundDismissedSnapshot {
  const read = (raw: unknown): SyncedRoundDismissedSnapshot => {
    const rec = asRecord(raw);
    const byScopeKey: SyncedRoundDismissedSnapshot['byScopeKey'] = {};
    let updatedAt = rec ? Math.max(0, Math.trunc(readNumber(rec, 'updatedAt', 0))) : 0;
    const rawScopes = rec ? asRecord(rec.byScopeKey) : null;
    if (rawScopes) {
      for (const [scopeKey, bucketRaw] of Object.entries(rawScopes)) {
        const bucketRec = asRecord(bucketRaw);
        if (!scopeKey || !bucketRec) continue;
        let bucketTs = Math.max(0, Math.trunc(readNumber(bucketRec, 'updatedAt', 0)));
        const entries: Record<string, { dismissed: boolean; updatedAt: number }> = {};
        const rawEntries = asRecord(bucketRec.entries);
        if (rawEntries) {
          for (const [wid, val] of Object.entries(rawEntries)) {
            const entryRec = asRecord(val);
            if (!wid || !entryRec) continue;
            const dismissed = entryRec.dismissed === true;
            const ts = Math.max(0, Math.trunc(readNumber(entryRec, 'updatedAt', bucketTs)));
            entries[wid] = { dismissed, updatedAt: ts };
            if (ts > bucketTs) bucketTs = ts;
          }
        }
        if (Object.keys(entries).length > 0) {
          byScopeKey[scopeKey] = { entries, updatedAt: bucketTs };
          if (bucketTs > updatedAt) updatedAt = bucketTs;
        }
      }
    }
    return { byScopeKey, updatedAt };
  };

  const local = read(localRaw);
  const incoming = read(incomingRaw);
  const allScopeKeys = new Set<string>([
    ...Object.keys(local.byScopeKey),
    ...Object.keys(incoming.byScopeKey),
  ]);

  const mergedScopes: SyncedRoundDismissedSnapshot['byScopeKey'] = {};
  let maxTs = Math.max(local.updatedAt, incoming.updatedAt);

  for (const scopeKey of allScopeKeys) {
    const localBucket = local.byScopeKey[scopeKey];
    const incBucket = incoming.byScopeKey[scopeKey];
    const entries: Record<string, { dismissed: boolean; updatedAt: number }> = {
      ...(localBucket?.entries ?? {}),
    };
    let bucketTs = Math.max(localBucket?.updatedAt ?? 0, incBucket?.updatedAt ?? 0);

    for (const [wid, inc] of Object.entries(incBucket?.entries ?? {})) {
      const cur = entries[wid];
      if (!cur || inc.updatedAt > cur.updatedAt) {
        entries[wid] = { dismissed: inc.dismissed, updatedAt: inc.updatedAt };
      } else if (inc.updatedAt === cur.updatedAt && inc.dismissed && !cur.dismissed) {
        entries[wid] = { dismissed: true, updatedAt: inc.updatedAt };
      }
      if (entries[wid].updatedAt > bucketTs) bucketTs = entries[wid].updatedAt;
    }

    if (Object.keys(entries).length > 0) {
      mergedScopes[scopeKey] = { entries, updatedAt: bucketTs };
      if (bucketTs > maxTs) maxTs = bucketTs;
    }
  }

  const scopeKeys = Object.keys(mergedScopes);
  if (scopeKeys.length > MAX_SYNCED_ROUND_SCOPES) {
    scopeKeys.sort((a, b) => {
      const diff = (mergedScopes[b]?.updatedAt ?? 0) - (mergedScopes[a]?.updatedAt ?? 0);
      return diff !== 0 ? diff : b.localeCompare(a);
    });
    const trimmed: SyncedRoundDismissedSnapshot['byScopeKey'] = {};
    for (const k of scopeKeys.slice(0, MAX_SYNCED_ROUND_SCOPES)) {
      trimmed[k] = mergedScopes[k];
    }
    return { byScopeKey: trimmed, updatedAt: maxTs };
  }

  return { byScopeKey: mergedScopes, updatedAt: maxTs };
}

export interface SyncedStarredWordsSnapshot {
  entries: Record<string, { starred: boolean; updatedAt: number }>;
  updatedAt: number;
}

export function mergeStarredWordsSnapshot(
  localRaw: unknown,
  incomingRaw: unknown
): SyncedStarredWordsSnapshot {
  const read = (raw: unknown): SyncedStarredWordsSnapshot => {
    const rec = asRecord(raw);
    const entries: Record<string, { starred: boolean; updatedAt: number }> = {};
    let updatedAt = rec ? Math.max(0, Math.trunc(readNumber(rec, 'updatedAt', 0))) : 0;
    const rawEntries = rec ? asRecord(rec.entries) : null;
    if (rawEntries) {
      for (const [wid, val] of Object.entries(rawEntries)) {
        const entryRec = asRecord(val);
        if (!wid || !entryRec) continue;
        const starred = entryRec.starred === true;
        const ts = Math.max(0, Math.trunc(readNumber(entryRec, 'updatedAt', updatedAt)));
        entries[wid] = { starred, updatedAt: ts };
        if (ts > updatedAt) updatedAt = ts;
      }
    }
    return { entries, updatedAt };
  };
  const local = read(localRaw);
  const incoming = read(incomingRaw);
  const merged: Record<string, { starred: boolean; updatedAt: number }> = { ...local.entries };
  let maxTs = Math.max(local.updatedAt, incoming.updatedAt);
  for (const [wid, inc] of Object.entries(incoming.entries)) {
    const cur = merged[wid];
    if (!cur || inc.updatedAt > cur.updatedAt) {
      merged[wid] = { starred: inc.starred, updatedAt: inc.updatedAt };
    } else if (inc.updatedAt === cur.updatedAt && inc.starred && !cur.starred) {
      merged[wid] = { starred: true, updatedAt: inc.updatedAt };
    }
    if (merged[wid].updatedAt > maxTs) maxTs = merged[wid].updatedAt;
  }
  return { entries: merged, updatedAt: maxTs };
}

export interface HomeRevealedProgressSnapshot {
  revealedByUnitKey: Record<string, Record<string, boolean>>;
  checkedUnitIds: Record<string, boolean>;
  checkedDates?: Record<string, boolean>;
  /** 每本词书各计划日（"1"/"2"/...）完成全部单元打卡后的真实日期 YYYY-MM-DD（仅打卡完成后写入并双端同步） */
  dayCheckInDatesByBookId?: Record<string, Record<string, string>>;
  /** 旧版字段保留兼容，不再用于驱动自动切日 */
  planStartDateByBookId?: Record<string, string>;
  updatedAt: number;
}

const MAX_SYNCED_HOME_UNIT_KEYS = 45;

/** 双端并集合并首页已揭开单词、单元打卡与各 Day 完成打卡日期，避免手机与平板互相覆盖当日已学进度 */
export function mergeHomeRevealedProgressSnapshot(
  localRaw: unknown,
  incomingRaw: unknown
): HomeRevealedProgressSnapshot {
  const readSnapshot = (raw: unknown): HomeRevealedProgressSnapshot => {
    const rec = asRecord(raw);
    const revealedByUnitKey: Record<string, Record<string, boolean>> = {};
    const rawRev = rec ? asRecord(rec.revealedByUnitKey) : null;
    if (rawRev) {
      for (const [unitKey, unitVal] of Object.entries(rawRev)) {
        const map = asRecord(unitVal);
        if (!map) continue;
        const clean: Record<string, boolean> = {};
        for (const [wid, flag] of Object.entries(map)) {
          if (flag === true && wid.length > 0) clean[wid] = true;
        }
        if (Object.keys(clean).length > 0) revealedByUnitKey[unitKey] = clean;
      }
    }
    const checkedUnitIds: Record<string, boolean> = {};
    const rawChecked = rec ? asRecord(rec.checkedUnitIds) : null;
    if (rawChecked) {
      for (const [uid, flag] of Object.entries(rawChecked)) {
        if (flag === true && uid.length > 0) checkedUnitIds[uid] = true;
      }
    }
    const checkedDates: Record<string, boolean> = {};
    const rawDates = rec ? asRecord(rec.checkedDates) : null;
    if (rawDates) {
      for (const [dk, flag] of Object.entries(rawDates)) {
        if (flag === true && /^\d{4}-\d{2}-\d{2}$/.test(dk)) checkedDates[dk] = true;
      }
    }
    const dayCheckInDatesByBookId: Record<string, Record<string, string>> = {};
    const rawCompletedDays = rec ? asRecord(rec.dayCheckInDatesByBookId) : null;
    if (rawCompletedDays) {
      for (const [bid, dayMapVal] of Object.entries(rawCompletedDays)) {
        if (bid.length === 0) continue;
        const dayMap = asRecord(dayMapVal);
        if (!dayMap) continue;
        const cleanDays: Record<string, string> = {};
        for (const [dayKey, dk] of Object.entries(dayMap)) {
          if (/^\d+$/.test(dayKey) && typeof dk === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dk)) {
            cleanDays[dayKey] = dk;
          }
        }
        if (Object.keys(cleanDays).length > 0) {
          dayCheckInDatesByBookId[bid] = cleanDays;
        }
      }
    }
    const updatedAt = rec ? Math.trunc(readNumber(rec, 'updatedAt', 0)) : 0;
    return {
      revealedByUnitKey,
      checkedUnitIds,
      checkedDates,
      dayCheckInDatesByBookId,
      updatedAt,
    };
  };

  const a = readSnapshot(localRaw);
  const b = readSnapshot(incomingRaw);
  const mergedUnitKeys = new Set<string>([
    ...Object.keys(a.revealedByUnitKey),
    ...Object.keys(b.revealedByUnitKey),
  ]);
  const sortedKeys = Array.from(mergedUnitKeys)
    .sort((x, y) => y.localeCompare(x))
    .slice(0, MAX_SYNCED_HOME_UNIT_KEYS);

  const revealedByUnitKey: Record<string, Record<string, boolean>> = {};
  for (const unitKey of sortedKeys) {
    revealedByUnitKey[unitKey] = {
      ...(a.revealedByUnitKey[unitKey] ?? {}),
      ...(b.revealedByUnitKey[unitKey] ?? {}),
    };
  }
  const checkedUnitIds: Record<string, boolean> = {
    ...a.checkedUnitIds,
    ...b.checkedUnitIds,
  };
  const checkedDates: Record<string, boolean> = {
    ...(a.checkedDates ?? {}),
    ...(b.checkedDates ?? {}),
  };
  const dayCheckInDatesByBookId: Record<string, Record<string, string>> = {};
  const allBookIds = new Set<string>([
    ...Object.keys(a.dayCheckInDatesByBookId ?? {}),
    ...Object.keys(b.dayCheckInDatesByBookId ?? {}),
  ]);
  for (const bid of allBookIds) {
    const mergedDays: Record<string, string> = {
      ...(a.dayCheckInDatesByBookId?.[bid] ?? {}),
    };
    for (const [dayKey, dk] of Object.entries(b.dayCheckInDatesByBookId?.[bid] ?? {})) {
      const existing = mergedDays[dayKey];
      if (!existing || dk < existing) {
        mergedDays[dayKey] = dk;
      }
    }
    if (Object.keys(mergedDays).length > 0) {
      dayCheckInDatesByBookId[bid] = mergedDays;
    }
  }
  return {
    revealedByUnitKey,
    checkedUnitIds,
    checkedDates,
    dayCheckInDatesByBookId,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  };
}

/** 增量包命名：oplog_<deviceId>_<YYYYMMDD_HHmmss>.json */
const FILE_PREFIX = 'oplog_';
const FILE_SUFFIX = '.json';

/** 单次网络请求超时（毫秒） */
const REQUEST_TIMEOUT_MS = 15000;

/** 单个增量包最多封装的记录数（过大时部分网盘会 413） */
const PUSH_CHUNK_SIZE = 800;

/** 单次同步最多读取的本机 oplog 行数 */
const MAX_PUSH_ROWS = 4000;

/** 单次同步最多拉取的远端增量包数量（剩余的留给下一次，避免长时间卡住） */
const MAX_PULL_FILES = 20;

/** appliedFiles 游标表最多保留多少条（防止 plugin_kv 无限膨胀） */
const MAX_APPLIED_FILE_ENTRIES = 4096;

/** PROPFIND 请求体：只取文件大小与修改时间，减少流量 */
const PROPFIND_BODY = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<d:propfind xmlns:d="DAV:">',
  '  <d:prop>',
  '    <d:getcontentlength/>',
  '    <d:getlastmodified/>',
  '    <d:resourcetype/>',
  '  </d:prop>',
  '</d:propfind>',
].join('');

// ==========================================================
// 1. 配置 / 状态 / 数据包模型
// ==========================================================

export interface WebDavConfig {
  /** 总开关：关闭后自动同步与手动同步都不会发起网络请求 */
  enabled: boolean;
  /** WebDAV 根地址，如 https://dav.jianguoyun.com/dav/ */
  baseUrl: string;
  /** 账号（坚果云为注册邮箱） */
  username: string;
  /** 应用密码（坚果云「账户信息 → 安全选项 → 添加应用密码」） */
  password: string;
  /** 远程子目录，可多级，如 TanMiraaSync 或 backup/vocab */
  remoteDir: string;
  /** 背完一轮（session:finished）自动同步 */
  autoSyncOnSessionFinish: boolean;
  /** Only a manual sync may transfer imported audio/video files. */
  syncMedia: boolean;
  /** 自动清理已经被本机合并过的旧增量包（默认关闭，保守策略） */
  autoCleanupRemote: boolean;
  /** 旧增量包保留天数 */
  remoteRetentionDays: number;
}

export const DEFAULT_WEBDAV_CONFIG: WebDavConfig = {
  enabled: false,
  baseUrl: '',
  username: '',
  password: '',
  remoteDir: DEFAULT_REMOTE_DIR,
  autoSyncOnSessionFinish: true,
  syncMedia: false,
  autoCleanupRemote: false,
  remoteRetentionDays: 60,
};

/** 同步表名（在契约的 5 张表之外，额外包含 words 依赖表） */
export type SyncTableName =
  | 'word_books'
  | 'words'
  | 'study_lists'
  | 'word_progress'
  | 'extra_words'
  | 'plugin_kv';

/** 与 SyncRecordEnvelope 同构，但允许 'words'（契约里未列出的依赖表） */
export interface TansyncRecord {
  tableName: SyncTableName;
  recordId: string;
  payload: unknown;
  isDeleted: boolean;
  deviceId: string;
  updatedAt: number;
}

/** .tansync 文件与 WebDAV 增量包共用的数据包结构 */
export interface TansyncPackage {
  magic: 'TANSYNC';
  version: number;
  kind: 'incremental' | 'snapshot';
  deviceId: string;
  createdAt: number;
  recordCount: number;
  records: TansyncRecord[];
}

export interface MergeStats {
  applied: number;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
  byTable: Record<string, number>;
}

export type SyncTrigger = 'manual' | 'auto' | 'import';

export interface SyncRunSummary {
  at: number;
  trigger: SyncTrigger;
  pushed: number;
  uploadedFiles: string[];
  pulledFiles: number;
  pulledRecords: number;
  applied: number;
  skipped: number;
  message: string;
}

export interface SyncResult extends SyncRunSummary {
  startedAt: number;
  finishedAt: number;
  merge: MergeStats;
}

export interface SyncState {
  /** 已上传到云端的本地 oplog 水位（seq） */
  lastPushedSeq: number;
  /** 已经合并过的远端文件名 → 合并时间（避免重复下载） */
  appliedFiles: Record<string, number>;
  lastSyncAt: number;
  lastResult: SyncRunSummary | null;
}

export type SyncErrorCode =
  | 'config'
  | 'disabled'
  | 'auth'
  | 'forbidden'
  | 'not_found'
  | 'quota'
  | 'timeout'
  | 'network'
  | 'http'
  | 'parse'
  | 'import'
  | 'share';

/** 带中文可读信息的同步异常（UI 直接展示 message 即可） */
export class SyncError extends Error {
  public readonly code: SyncErrorCode;
  public readonly status: number | undefined;

  constructor(code: SyncErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.status = status;
  }
}

// ==========================================================
// 2. 纯函数工具
// ==========================================================

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === 'string' ? value : undefined;
}

function readNumber(source: Record<string, unknown>, key: string, fallback: number): number {
  const value = source[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function readBoolean(source: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = source[key];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

function readStringArray(source: Record<string, unknown>, key: string): string[] {
  const value = source[key];
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) result.push(item);
  }
  return result;
}

function readNumberArray(source: Record<string, unknown>, key: string): number[] {
  const value = source[key];
  if (!Array.isArray(value)) return [];
  const result: number[] = [];
  for (const item of value) {
    if (typeof item === 'number' && Number.isFinite(item)) result.push(Math.trunc(item));
  }
  return result;
}

function readMeanings(source: Record<string, unknown>, key: string): WordMeaning[] {
  const value = source[key];
  if (!Array.isArray(value)) return [];
  const result: WordMeaning[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record === null) continue;
    const pos = readString(record, 'pos') ?? '';
    const zh = readString(record, 'zh') ?? '';
    if (zh.trim().length > 0) result.push({ pos, zh });
  }
  return result;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed;
  return withProtocol.replace(/\/+$/, '');
}

export function normalizeRemoteDir(raw: string): string {
  const parts = raw
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== '.' && part !== '..');
  return parts.length > 0 ? parts.join('/') : DEFAULT_REMOTE_DIR;
}

export function sanitizeConfig(raw: Partial<WebDavConfig> | null | undefined): WebDavConfig {
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    return { ...DEFAULT_WEBDAV_CONFIG };
  }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_WEBDAV_CONFIG.enabled,
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : DEFAULT_WEBDAV_CONFIG.baseUrl,
    username: typeof raw.username === 'string' ? raw.username.trim() : DEFAULT_WEBDAV_CONFIG.username,
    password: typeof raw.password === 'string' ? raw.password : DEFAULT_WEBDAV_CONFIG.password,
    remoteDir: normalizeRemoteDir(
      typeof raw.remoteDir === 'string' ? raw.remoteDir : DEFAULT_WEBDAV_CONFIG.remoteDir
    ),
    autoSyncOnSessionFinish:
      typeof raw.autoSyncOnSessionFinish === 'boolean'
        ? raw.autoSyncOnSessionFinish
        : DEFAULT_WEBDAV_CONFIG.autoSyncOnSessionFinish,
    syncMedia: raw.syncMedia === true,
    autoCleanupRemote:
      typeof raw.autoCleanupRemote === 'boolean'
        ? raw.autoCleanupRemote
        : DEFAULT_WEBDAV_CONFIG.autoCleanupRemote,
    remoteRetentionDays: clampInt(
      typeof raw.remoteRetentionDays === 'number'
        ? raw.remoteRetentionDays
        : DEFAULT_WEBDAV_CONFIG.remoteRetentionDays,
      1,
      3650,
      DEFAULT_WEBDAV_CONFIG.remoteRetentionDays
    ),
  };
}

function sanitizeState(raw: Partial<SyncState> | null | undefined): SyncState {
  const appliedFiles: Record<string, number> = {};
  const rawApplied = raw !== null && raw !== undefined ? raw.appliedFiles : undefined;
  if (rawApplied !== null && rawApplied !== undefined && typeof rawApplied === 'object') {
    for (const [name, at] of Object.entries(rawApplied)) {
      if (typeof at === 'number' && Number.isFinite(at)) appliedFiles[name] = at;
    }
  }
  const lastResult =
    raw !== null && raw !== undefined && raw.lastResult !== null && raw.lastResult !== undefined
      ? raw.lastResult
      : null;
  return {
    lastPushedSeq:
      raw !== null && raw !== undefined && typeof raw.lastPushedSeq === 'number'
        ? Math.max(0, Math.trunc(raw.lastPushedSeq))
        : 0,
    appliedFiles: pruneAppliedFiles(appliedFiles),
    lastSyncAt:
      raw !== null && raw !== undefined && typeof raw.lastSyncAt === 'number'
        ? Math.trunc(raw.lastSyncAt)
        : 0,
    lastResult,
  };
}

function pruneAppliedFiles(map: Record<string, number>): Record<string, number> {
  const entries = Object.entries(map)
    .filter(([, at]) => Number.isFinite(at))
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_APPLIED_FILE_ENTRIES);
  const next: Record<string, number> = {};
  for (const [name, at] of entries) {
    next[name] = at;
  }
  return next;
}

function emptyStats(): MergeStats {
  return { applied: 0, created: 0, updated: 0, deleted: 0, skipped: 0, byTable: {} };
}

function bumpStats(stats: MergeStats, table: SyncTableName, kind: 'created' | 'updated' | 'deleted'): void {
  stats.applied += 1;
  stats[kind] += 1;
  stats.byTable[table] = (stats.byTable[table] ?? 0) + 1;
}

function accumulateStats(target: MergeStats, source: MergeStats): void {
  target.applied += source.applied;
  target.created += source.created;
  target.updated += source.updated;
  target.deleted += source.deleted;
  target.skipped += source.skipped;
  for (const [table, count] of Object.entries(source.byTable)) {
    target.byTable[table] = (target.byTable[table] ?? 0) + count;
  }
}

/** LWW 判定：远端严格更新才覆盖；时间戳相等保留本地，避免两台设备来回抖动 */
function shouldApply(incomingUpdatedAt: number, localUpdatedAt: number | undefined): boolean {
  if (localUpdatedAt === undefined) return true;
  return incomingUpdatedAt > localUpdatedAt;
}

const TABLE_ORDER: Record<SyncTableName, number> = {
  word_books: 0,
  words: 1,
  study_lists: 2,
  word_progress: 3,
  extra_words: 4,
  plugin_kv: 5,
};

function isSyncTableName(value: string): value is SyncTableName {
  return (
    value === 'word_books' ||
    value === 'words' ||
    value === 'study_lists' ||
    value === 'word_progress' ||
    value === 'extra_words' ||
    value === 'plugin_kv'
  );
}

const BOOK_CATEGORIES: readonly BookCategory[] = ['cet4', 'cet6', 'kaoyan', 'custom'];

function coerceCategory(value: string | undefined): BookCategory {
  return value !== undefined && (BOOK_CATEGORIES as readonly string[]).includes(value)
    ? (value as BookCategory)
    : 'custom';
}

const COLOR_TAGS: readonly MasteryColorTag[] = [
  'unlearned',
  'mastered_green',
  'known_blue',
  'fuzzy_yellow',
  'unfamiliar_red',
];

function coerceColorTag(value: string | undefined): MasteryColorTag {
  return value !== undefined && (COLOR_TAGS as readonly string[]).includes(value)
    ? (value as MasteryColorTag)
    : 'unlearned';
}

const PRACTICE_MODES: readonly PracticeMode[] = [
  'list_mask',
  'zh_to_en_flashcard',
  'choice_quiz',
  'spelling_dictation',
  'walkman_audio',
];

function coercePracticeMode(value: string | undefined): PracticeMode | undefined {
  return value !== undefined && (PRACTICE_MODES as readonly string[]).includes(value)
    ? (value as PracticeMode)
    : undefined;
}

const EXTRA_SOURCES: readonly ExtraWordSource[] = [
  'manual',
  'miraa_subtitle',
  'ai_tutor',
  'clipboard_batch',
];

function coerceExtraSource(value: string | undefined): ExtraWordSource {
  return value !== undefined && (EXTRA_SOURCES as readonly string[]).includes(value)
    ? (value as ExtraWordSource)
    : 'manual';
}

// ==========================================================
// 3. Base64（Hermes 无 Buffer / btoa，手写 UTF-8 + Base64）
// ==========================================================

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return bytes;
}

export function base64Encode(text: string): string {
  const bytes = utf8Bytes(text);
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    output += BASE64_ALPHABET.charAt(b0 >> 2);
    output += BASE64_ALPHABET.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
    output += hasB1 ? BASE64_ALPHABET.charAt(((b1 & 0x0f) << 2) | (b2 >> 6)) : '=';
    output += hasB2 ? BASE64_ALPHABET.charAt(b2 & 0x3f) : '=';
  }
  return output;
}

// ==========================================================
// 4. WebDAV 低层客户端
// ==========================================================

export interface RemoteFile {
  name: string;
  url: string;
  lastModified: number;
  size: number;
}

function originOf(url: string): string {
  const match = /^(https?:\/\/[^/]+)/i.exec(url);
  return match !== null ? match[1] : '';
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function firstTagText(xml: string, localName: string): string | null {
  const pattern = new RegExp('<(?:[\\w.-]+:)?' + localName + '\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?' + localName + '>', 'i');
  const match = pattern.exec(xml);
  return match !== null ? match[1].trim() : null;
}

function matchAllTags(xml: string, localName: string): string[] {
  const pattern = new RegExp('<(?:[\\w.-]+:)?' + localName + '\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?' + localName + '>', 'gi');
  const results: string[] = [];
  let match = pattern.exec(xml);
  while (match !== null) {
    results.push(match[1].trim());
    match = pattern.exec(xml);
  }
  return results;
}

function fileNameOfHref(href: string): string {
  const clean = href.split('?')[0].split('#')[0];
  const segment = clean.substring(clean.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function absolutizeHref(href: string, baseUrl: string): string {
  if (/^https?:\/\//i.test(href)) return href;
  const origin = originOf(baseUrl);
  if (origin.length === 0) return href;
  return origin + (href.startsWith('/') ? href : '/' + href);
}

/**
 * 解析 PROPFIND 的 207 Multi-Status。
 * 同时兼容 <d:href> / <D:href> / <lp1:href> 等任意命名空间前缀，
 * 以及某些极简实现不带 <response> 包裹的返回。
 */
export function parsePropfind(xml: string, baseUrl: string): RemoteFile[] {
  const files: RemoteFile[] = [];
  const responses = matchAllTags(xml, 'response');

  const pushHref = (entry: string, hrefRaw: string): void => {
    const href = decodeXmlEntities(hrefRaw);
    if (href.length === 0 || href.endsWith('/')) return;
    const name = fileNameOfHref(href);
    if (name.length === 0) return;
    const lengthText = firstTagText(entry, 'getcontentlength');
    const modifiedText = firstTagText(entry, 'getlastmodified');
    const size = lengthText !== null ? Number(lengthText) : 0;
    const modified = modifiedText !== null ? Date.parse(modifiedText) : 0;
    files.push({
      name,
      url: absolutizeHref(href, baseUrl),
      size: Number.isFinite(size) ? size : 0,
      lastModified: Number.isFinite(modified) ? modified : 0,
    });
  };

  if (responses.length > 0) {
    for (const entry of responses) {
      const hrefRaw = firstTagText(entry, 'href');
      if (hrefRaw === null) continue;
      pushHref(entry, hrefRaw);
    }
    return files;
  }

  for (const hrefRaw of matchAllTags(xml, 'href')) {
    pushHref('', hrefRaw);
  }
  return files;
}

function httpErrorOf(action: string, status: number): SyncError {
  if (status === 401) {
    return new SyncError(
      'auth',
      action + '失败（401）：账号或应用密码不正确。坚果云必须使用「应用密码」，不能用登录密码。',
      401
    );
  }
  if (status === 403) {
    return new SyncError('forbidden', action + '失败（403）：该账号对目标目录没有写入权限。', 403);
  }
  if (status === 404) {
    return new SyncError(
      'not_found',
      action + '失败（404）：路径不存在。Nextcloud 请把地址填到 /remote.php/dav/files/你的用户名/。',
      404
    );
  }
  if (status === 507) {
    return new SyncError('quota', action + '失败（507）：云盘空间不足。', 507);
  }
  return new SyncError('http', action + '失败：HTTP ' + String(status), status);
}

function toNetworkError(error: unknown): SyncError {
  if (error instanceof SyncError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/abort/i.test(message)) {
    return new SyncError(
      'timeout',
      '连接 WebDAV 超时（' + String(Math.round(REQUEST_TIMEOUT_MS / 1000)) + ' 秒），请检查网络或更换地址。'
    );
  }
  return new SyncError(
    'network',
    Platform.OS === 'web'
      ? '浏览器预览受坚果云/网盘 CORS 跨域限制，WebDAV 请在安卓 APK 中直连同步；网页端可使用下方「导出/导入 .tansync」离线互传。'
      : '网络请求失败：' + message + '（若使用 http:// 明文地址可能被安卓拦截，建议改用 https）。'
  );
}

/** 一个配置对应一个客户端实例；每次同步临时创建，不做长连接 */
class WebDavClient {
  private readonly baseUrl: string;
  private readonly dirSegments: string[];
  private readonly authHeader: string | null;

  constructor(config: WebDavConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.dirSegments = normalizeRemoteDir(config.remoteDir).split('/');
    const hasCredential = config.username.length > 0 || config.password.length > 0;
    this.authHeader = hasCredential
      ? 'Basic ' + base64Encode(config.username + ':' + config.password)
      : null;
  }

  private headersOf(extra: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { Accept: '*/*' };
    if (this.authHeader !== null) headers.Authorization = this.authHeader;
    for (const [key, value] of Object.entries(extra)) {
      headers[key] = value;
    }
    return headers;
  }

  /** 逐级拼出远程目录 URL（带结尾斜杠，WebDAV 集合地址的硬性要求） */
  private dirUrl(depth: number = this.dirSegments.length): string {
    const parts = this.dirSegments.slice(0, depth).map((segment) => encodeURIComponent(segment));
    return this.baseUrl + '/' + parts.join('/') + '/';
  }

  public fileUrl(name: string): string {
    return this.dirUrl() + encodeURIComponent(name);
  }

  private async request(
    method: string,
    url: string,
    init: { headers?: Record<string, string>; body?: string } = {}
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, {
        method,
        headers: this.headersOf(init.headers !== undefined ? init.headers : {}),
        body: init.body,
        signal: controller.signal,
      });
    } catch (error: unknown) {
      throw toNetworkError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  /** 目录是否已存在（MKCOL 返回 409 时用来区分「已存在」和「上级缺失」） */
  private async dirExists(depth: number): Promise<boolean> {
    try {
      const response = await this.request('PROPFIND', this.dirUrl(depth), {
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      });
      return response.status === 207 || response.status === 200;
    } catch {
      return false;
    }
  }

  /** 逐级 MKCOL 建目录；405 = 已存在，视为成功 */
  async ensureRemoteDir(): Promise<void> {
    if (this.baseUrl.length === 0) {
      throw new SyncError('config', '请先填写 WebDAV 服务器地址。');
    }
    if (!/^https?:\/\//i.test(this.baseUrl)) {
      throw new SyncError('config', 'WebDAV 地址必须以 http:// 或 https:// 开头。');
    }
    for (let depth = 1; depth <= this.dirSegments.length; depth += 1) {
      // 带一个空 body，确保服务端收到 Content-Length: 0（部分 Apache 配置对没有长度的 MKCOL 会 400）
      const response = await this.request('MKCOL', this.dirUrl(depth), { body: '' });
      const status = response.status;
      if (status === 200 || status === 201 || status === 204) continue;
      if (status === 405) continue; // 已存在（RFC 4918 标准返回）
      if (status === 409) {
        // 有的服务端（部分 Alist / 群晖版本）对已存在目录也回 409，先探测再决定
        if (await this.dirExists(depth)) continue;
        throw new SyncError(
          'config',
          '建目录失败（409）：上级目录不存在。Nextcloud 请把地址填到 /remote.php/dav/files/你的用户名/。',
          409
        );
      }
      if (status === 401 || status === 403 || status === 404 || status === 507) {
        throw httpErrorOf('创建远程目录', status);
      }
      if (status === 301 || status === 302 || status === 307 || status === 308) continue;
      throw httpErrorOf('创建远程目录', status);
    }
  }

  async listFiles(): Promise<RemoteFile[]> {
    const response = await this.request('PROPFIND', this.dirUrl(), {
      headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY,
    });
    if (response.status !== 207 && response.status !== 200) {
      throw httpErrorOf('读取远程目录', response.status);
    }
    let xml = '';
    try {
      xml = await response.text();
    } catch (error: unknown) {
      throw toNetworkError(error);
    }
    return parsePropfind(xml, this.baseUrl);
  }

  async putJson(fileName: string, body: string): Promise<void> {
    const response = await this.request('PUT', this.fileUrl(fileName), {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body,
    });
    const status = response.status;
    if (status === 200 || status === 201 || status === 204) return;
    throw httpErrorOf('上传增量包', status);
  }

  mediaRemote(): MediaRemote {
    const root = this.dirUrl() + 'media-v1/';
    const mkdir = async (url: string) => {
      const res = await this.request('MKCOL', url, {body: ''});
      if (!res.ok && res.status !== 405) throw httpErrorOf('创建媒体目录', res.status);
    };
    // Keep the timeout active through response body consumption, not just the headers.
    const part = async (path: string, body?: ArrayBuffer) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 120000);
      try {
        const response = await fetch(root + path, {
          method: body ? 'PUT' : 'GET', body, signal: controller.signal,
          headers: this.headersOf(body ? { 'Content-Type': 'application/octet-stream' } : {}),
        });
        if (!response.ok) throw httpErrorOf(body ? '上传媒体分片' : '下载媒体分片', response.status);
        return body ? new ArrayBuffer(0) : await response.arrayBuffer();
      } finally {
        clearTimeout(timeout);
      }
    };
    return {
      prepare: () => mkdir(root),
      async read(path) { return part(path); },
      async write(path, data) { await part(path, data); },
      manifest: async name => {
        const response = await this.request('GET', root + name + '.json');
        if (response.status === 404) return null;
        if (!response.ok) throw httpErrorOf('读取媒体清单', response.status);
        return response.text();
      },
      publish: async (name, body) => {
        const res = await this.request('PUT', root + name + '.json', {
          headers: { 'Content-Type': 'application/json', 'If-None-Match': '*' }, body,
        });
        if (!res.ok) throw httpErrorOf('发布媒体清单', res.status);
      },
      existingParts: async hash => {
        const url = root + hash + '/';
        await mkdir(url);
        const res = await this.request('PROPFIND', url, {
          headers: { Depth: '1', 'Content-Type': 'application/xml' }, body: PROPFIND_BODY,
        });
        if (!res.ok) throw httpErrorOf('检查媒体分片', res.status);
        return new Map(parsePropfind(await res.text(), this.baseUrl).map(f => [f.name, f.size]));
      },
    };
  }

  async putSkillPackage(skillMd: string, stateJson: string): Promise<void> {
    await this.ensureRemoteDir();
    const subDirUrl = this.dirUrl() + 'vocab-memory-coach/';
    const mk = await this.request('MKCOL', subDirUrl, { body: '' });
    if (mk.status !== 200 && mk.status !== 201 && mk.status !== 204 && mk.status !== 405 && mk.status !== 409) {
      throw httpErrorOf('创建远程 Skill 目录', mk.status);
    }
    const mdRes = await this.request('PUT', subDirUrl + 'SKILL.md', {
      headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      body: skillMd,
    });
    if (mdRes.status !== 200 && mdRes.status !== 201 && mdRes.status !== 204) {
      throw httpErrorOf('上传 SKILL.md', mdRes.status);
    }
    const jsonRes = await this.request('PUT', subDirUrl + 'learning_state.json', {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: stateJson,
    });
    if (jsonRes.status !== 200 && jsonRes.status !== 201 && jsonRes.status !== 204) {
      throw httpErrorOf('上传 learning_state.json', jsonRes.status);
    }
  }

  /** 按定稿协议 v1.1 将 SKILL.md 与 learning_state.json 上传至 /VocabSync/profile/ */
  async putVocabSyncProfile(
    skillMd: string,
    stateJson: string,
    vocabSyncDir = '/VocabSync'
  ): Promise<void> {
    if (this.baseUrl.length === 0) {
      throw new SyncError('config', '请先填写 WebDAV 服务器地址。');
    }
    const rootParts = vocabSyncDir
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== '.' && s !== '..');
    const cleanRoot = rootParts.length > 0 ? rootParts : ['VocabSync'];
    const baseTailParts = this.baseUrl
      .replace(/^https?:\/\/[^/]+/i, '')
      .split('/')
      .filter((s) => s.length > 0);
    const baseEndsWithRoot =
      baseTailParts.length >= cleanRoot.length &&
      cleanRoot.every(
        (seg, idx) =>
          baseTailParts[baseTailParts.length - cleanRoot.length + idx].toLowerCase() ===
          seg.toLowerCase()
      );

    const dirParts = baseEndsWithRoot ? ['profile'] : [...cleanRoot, 'profile'];
    for (let depth = 1; depth <= dirParts.length; depth += 1) {
      const targetDir =
        this.baseUrl +
        '/' +
        dirParts
          .slice(0, depth)
          .map((seg) => encodeURIComponent(seg))
          .join('/') +
        '/';
      const mk = await this.request('MKCOL', targetDir, { body: '' });
      if (
        mk.status !== 200 &&
        mk.status !== 201 &&
        mk.status !== 204 &&
        mk.status !== 405 &&
        mk.status !== 409 &&
        mk.status !== 301 &&
        mk.status !== 302 &&
        mk.status !== 307 &&
        mk.status !== 308
      ) {
        throw httpErrorOf('创建 /VocabSync/profile 目录', mk.status);
      }
    }

    const profileUrl =
      this.baseUrl + '/' + dirParts.map((seg) => encodeURIComponent(seg)).join('/') + '/';
    const mdRes = await this.request('PUT', profileUrl + 'SKILL.md', {
      headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      body: skillMd,
    });
    if (mdRes.status !== 200 && mdRes.status !== 201 && mdRes.status !== 204) {
      throw httpErrorOf('上传 /VocabSync/profile/SKILL.md', mdRes.status);
    }
    const jsonRes = await this.request('PUT', profileUrl + 'learning_state.json', {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: stateJson,
    });
    if (jsonRes.status !== 200 && jsonRes.status !== 201 && jsonRes.status !== 204) {
      throw httpErrorOf('上传 /VocabSync/profile/learning_state.json', jsonRes.status);
    }
  }

  async getText(url: string): Promise<string> {
    const response = await this.request('GET', url);
    if (response.status === 404) {
      throw new SyncError('not_found', '增量包已被另一台设备清理（404）。', 404);
    }
    if (response.status !== 200) {
      throw httpErrorOf('下载增量包', response.status);
    }
    try {
      return await response.text();
    } catch (error: unknown) {
      throw toNetworkError(error);
    }
  }

  async deleteFile(url: string): Promise<void> {
    const response = await this.request('DELETE', url);
    const status = response.status;
    if (status === 200 || status === 204 || status === 404) return;
    throw httpErrorOf('清理旧增量包', status);
  }
}

// ==========================================================
// 5. 数据包解析
// ==========================================================

function readEnvelope(item: unknown): TansyncRecord | null {
  const record = asRecord(item);
  if (record === null) return null;
  const tableName = readString(record, 'tableName');
  if (tableName === undefined || !isSyncTableName(tableName)) return null;
  const recordId = readString(record, 'recordId');
  if (recordId === undefined || recordId.length === 0) return null;
  if (!('payload' in record)) return null;
  const updatedAt = readNumber(record, 'updatedAt', 0);
  return {
    tableName,
    recordId,
    payload: record.payload,
    isDeleted: readBoolean(record, 'isDeleted', false),
    deviceId: readString(record, 'deviceId') ?? '',
    updatedAt: Math.trunc(updatedAt),
  };
}

/** 宽松解析：只要能找到 records 数组就吃，兼容手改过的旧备份 */
export function parsePackage(raw: string): TansyncPackage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (root === null) return null;
  const rawRecords = root.records;
  if (!Array.isArray(rawRecords)) return null;

  const records: TansyncRecord[] = [];
  for (const item of rawRecords) {
    const record = readEnvelope(item);
    if (record !== null) records.push(record);
  }
  const kind = readString(root, 'kind') === 'snapshot' ? 'snapshot' : 'incremental';
  return {
    magic: 'TANSYNC',
    version: readNumber(root, 'version', 1),
    kind,
    deviceId: readString(root, 'deviceId') ?? '',
    createdAt: readNumber(root, 'createdAt', 0),
    recordCount: records.length,
    records,
  };
}

// ==========================================================
// 6. 合并 SQL（与 repositories 的落库口径保持一致）
// ==========================================================

const SQL_UPSERT_WORD_BOOK = [
  'INSERT INTO word_books (id, title, category, total_words, words_per_list, is_shuffle, created_at, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(id) DO UPDATE SET',
  '  title = excluded.title,',
  '  category = excluded.category,',
  '  total_words = excluded.total_words,',
  '  words_per_list = excluded.words_per_list,',
  '  is_shuffle = excluded.is_shuffle,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const SQL_UPSERT_WORD = [
  'INSERT INTO words (id, spelling, spelling_key, phonetic_us, phonetic_uk, meanings, syllables, root_affix, tags, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(id) DO UPDATE SET',
  '  spelling = excluded.spelling,',
  '  spelling_key = excluded.spelling_key,',
  '  phonetic_us = excluded.phonetic_us,',
  '  phonetic_uk = excluded.phonetic_uk,',
  '  meanings = excluded.meanings,',
  '  syllables = excluded.syllables,',
  '  root_affix = excluded.root_affix,',
  '  tags = excluded.tags,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const SQL_UPSERT_STUDY_LIST = [
  'INSERT INTO study_lists (id, book_id, list_index, title, word_ids, first_studied_date, completed_review_stages, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(id) DO UPDATE SET',
  '  book_id = excluded.book_id,',
  '  list_index = excluded.list_index,',
  '  title = excluded.title,',
  '  word_ids = excluded.word_ids,',
  '  first_studied_date = excluded.first_studied_date,',
  '  completed_review_stages = excluded.completed_review_stages,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const SQL_UPSERT_PROGRESS = [
  'INSERT INTO word_progress (word_id, color_tag, in_vocab_notebook, ebbinghaus_stage, next_review_date,',
  '  total_review_count, wrong_count, spelling_wrong_count, unfamiliar_count, unfamiliar_updated_at, last_studied_at, last_practice_mode, device_id, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(word_id) DO UPDATE SET',
  '  color_tag = excluded.color_tag,',
  '  in_vocab_notebook = excluded.in_vocab_notebook,',
  '  ebbinghaus_stage = excluded.ebbinghaus_stage,',
  '  next_review_date = excluded.next_review_date,',
  '  total_review_count = excluded.total_review_count,',
  '  wrong_count = excluded.wrong_count,',
  '  spelling_wrong_count = excluded.spelling_wrong_count,',
  '  unfamiliar_count = excluded.unfamiliar_count,',
  '  unfamiliar_updated_at = excluded.unfamiliar_updated_at,',
  '  last_studied_at = excluded.last_studied_at,',
  '  last_practice_mode = excluded.last_practice_mode,',
  '  device_id = excluded.device_id,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const SQL_UPSERT_EXTRA_WORD = [
  'INSERT INTO extra_scheduled_words (id, word_id, target_date, source, context_sentence, context_translation, is_consumed, created_at, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(word_id, target_date) DO UPDATE SET',
  '  source = excluded.source,',
  '  context_sentence = COALESCE(excluded.context_sentence, extra_scheduled_words.context_sentence),',
  '  context_translation = COALESCE(excluded.context_translation, extra_scheduled_words.context_translation),',
  '  is_consumed = excluded.is_consumed,',
  '  updated_at = excluded.updated_at;',
].join('\n');

const SQL_UPSERT_PLUGIN_KV = [
  'INSERT INTO plugin_kv (plugin_id, key, json_value, updated_at) VALUES (?, ?, ?, ?)',
  'ON CONFLICT(plugin_id, key) DO UPDATE SET',
  '  json_value = excluded.json_value,',
  '  updated_at = excluded.updated_at;',
].join('\n');

// ==========================================================
// 7. 逐表 LWW 合并
// ==========================================================

async function mergeWordBook(
  db: SQLiteDatabase,
  record: TansyncRecord,
  stats: MergeStats
): Promise<void> {
  const payload = asRecord(record.payload);
  if (payload === null) {
    stats.skipped += 1;
    return;
  }
  const id = readString(payload, 'id') ?? record.recordId;
  const local = await db.getFirstAsync<{ updated_at: number }>(
    'SELECT updated_at FROM word_books WHERE id = ?;',
    [id]
  );
  if (!shouldApply(record.updatedAt, local !== null ? local.updated_at : undefined)) {
    stats.skipped += 1;
    return;
  }
  if (record.isDeleted) {
    if (local === null) {
      stats.skipped += 1;
      return;
    }
    await db.runAsync('DELETE FROM word_books WHERE id = ?;', [id]);
    bumpStats(stats, 'word_books', 'deleted');
    return;
  }

  const book: WordBook = {
    id,
    title: readString(payload, 'title') ?? '未命名词库',
    category: coerceCategory(readString(payload, 'category')),
    totalWords: Math.max(0, Math.trunc(readNumber(payload, 'totalWords', 0))),
    wordsPerList: clampInt(readNumber(payload, 'wordsPerList', 50), 1, 500, 50),
    isShuffle: readBoolean(payload, 'isShuffle', false),
    createdAt: Math.trunc(readNumber(payload, 'createdAt', record.updatedAt)),
    updatedAt: record.updatedAt,
  };
  await db.runAsync(SQL_UPSERT_WORD_BOOK, [
    book.id,
    book.title,
    book.category,
    book.totalWords,
    book.wordsPerList,
    book.isShuffle ? 1 : 0,
    book.createdAt,
    book.updatedAt,
  ]);
  bumpStats(stats, 'word_books', local !== null ? 'updated' : 'created');
}

async function mergeWord(db: SQLiteDatabase, record: TansyncRecord, stats: MergeStats): Promise<void> {
  const payload = asRecord(record.payload);
  if (payload === null) {
    stats.skipped += 1;
    return;
  }
  const id = readString(payload, 'id') ?? record.recordId;
  const spelling = readString(payload, 'spelling');
  if (spelling === undefined || spelling.trim().length === 0) {
    stats.skipped += 1;
    return;
  }
  const spellingKey = normalizeSpellingKey(spelling);

  // 同一个拼写在两端必然生成同一个确定性 ID（wordIdForSpelling）；
  // 若真出现 ID 不一致（历史手改数据），优先保住本地词条引用完整性，跳过而不是硬改主键。
  const conflict = await db.getFirstAsync<{ id: string }>(
    'SELECT id FROM words WHERE spelling_key = ?;',
    [spellingKey]
  );
  if (conflict !== null && conflict.id !== id) {
    stats.skipped += 1;
    return;
  }

  const local = await db.getFirstAsync<{ updated_at: number }>(
    'SELECT updated_at FROM words WHERE id = ?;',
    [id]
  );
  if (!shouldApply(record.updatedAt, local !== null ? local.updated_at : undefined)) {
    stats.skipped += 1;
    return;
  }
  if (record.isDeleted) {
    if (local === null) {
      stats.skipped += 1;
      return;
    }
    await db.runAsync('DELETE FROM words WHERE id = ?;', [id]);
    bumpStats(stats, 'words', 'deleted');
    return;
  }

  const word: Word = {
    id,
    spelling: spelling.trim(),
    meanings: readMeanings(payload, 'meanings'),
    updatedAt: record.updatedAt,
  };
  const phoneticUs = readString(payload, 'phoneticUs');
  const phoneticUk = readString(payload, 'phoneticUk');
  const rootAffix = readString(payload, 'rootAffix');
  const syllables = readStringArray(payload, 'syllables');
  const tags = readStringArray(payload, 'tags');
  if (phoneticUs !== undefined && phoneticUs.length > 0) word.phoneticUs = phoneticUs;
  if (phoneticUk !== undefined && phoneticUk.length > 0) word.phoneticUk = phoneticUk;
  if (rootAffix !== undefined && rootAffix.length > 0) word.rootAffix = rootAffix;
  if (syllables.length > 0) word.syllables = syllables;
  if (tags.length > 0) word.tags = tags;

  await db.runAsync(SQL_UPSERT_WORD, [
    word.id,
    word.spelling,
    spellingKey,
    word.phoneticUs !== undefined ? word.phoneticUs : null,
    word.phoneticUk !== undefined ? word.phoneticUk : null,
    toJsonString(word.meanings),
    word.syllables !== undefined ? toJsonString(word.syllables) : null,
    word.rootAffix !== undefined ? word.rootAffix : null,
    word.tags !== undefined ? toJsonString(word.tags) : null,
    word.updatedAt,
  ]);
  bumpStats(stats, 'words', local !== null ? 'updated' : 'created');
}

async function mergeStudyList(
  db: SQLiteDatabase,
  record: TansyncRecord,
  stats: MergeStats
): Promise<void> {
  const payload = asRecord(record.payload);
  if (payload === null) {
    stats.skipped += 1;
    return;
  }
  const id = readString(payload, 'id') ?? record.recordId;
  const local = await db.getFirstAsync<{
    updated_at: number;
    first_studied_date: string | null;
    completed_review_stages: string;
  }>(
    'SELECT updated_at, first_studied_date, completed_review_stages FROM study_lists WHERE id = ?;',
    [id]
  );
  const newer = shouldApply(record.updatedAt, local !== null ? local.updated_at : undefined);
  if (record.isDeleted) {
    if (!newer || local === null) {
      stats.skipped += 1;
      return;
    }
    await db.runAsync('DELETE FROM study_lists WHERE id = ?;', [id]);
    bumpStats(stats, 'study_lists', 'deleted');
    return;
  }

  const incomingFirst = readString(payload, 'firstStudiedDate');
  const incomingStages = readNumberArray(payload, 'completedReviewStages');
  const localFirst = local?.first_studied_date ?? undefined;
  const localStages = local
    ? (parseJsonValue<number[]>(local.completed_review_stages) ?? []).filter(
        (n) => typeof n === 'number' && Number.isFinite(n)
      )
    : [];

  // 合并 study_lists 兼容进度字段：firstStudiedDate 保留较早合法日期，completedReviewStages 取并集
  const mergedStages = Array.from(new Set([...localStages, ...incomingStages])).sort(
    (a, b) => a - b
  );
  const pickEarlierDate = (a?: string, b?: string): string | null => {
    const va = a && /^\d{4}-\d{2}-\d{2}$/.test(a) ? a : null;
    const vb = b && /^\d{4}-\d{2}-\d{2}$/.test(b) ? b : null;
    if (va && vb) return va <= vb ? va : vb;
    return va ?? vb;
  };
  const finalFirst = pickEarlierDate(localFirst, incomingFirst);
  const stageChanged =
    local !== null &&
    (mergedStages.length !== localStages.length ||
      mergedStages.some((s, i) => s !== localStages[i]) ||
      finalFirst !== (local.first_studied_date ?? null));

  if (!newer && !stageChanged) {
    stats.skipped += 1;
    return;
  }

  if (!newer && local !== null) {
    await db.runAsync(
      'UPDATE study_lists SET first_studied_date = ?, completed_review_stages = ?, updated_at = ? WHERE id = ?;',
      [finalFirst, toJsonString(mergedStages), Math.max(local.updated_at, record.updatedAt), id]
    );
    bumpStats(stats, 'study_lists', 'updated');
    return;
  }

  const list: StudyList = {
    id,
    bookId: readString(payload, 'bookId') ?? '',
    listIndex: Math.trunc(readNumber(payload, 'listIndex', 0)),
    title: readString(payload, 'title') ?? id,
    wordIds: readStringArray(payload, 'wordIds'),
    completedReviewStages: mergedStages,
    updatedAt: Math.max(record.updatedAt, local?.updated_at ?? 0),
  };

  await db.runAsync(SQL_UPSERT_STUDY_LIST, [
    list.id,
    list.bookId,
    list.listIndex,
    list.title,
    toJsonString(list.wordIds),
    finalFirst,
    toJsonString(list.completedReviewStages),
    list.updatedAt,
  ]);
  bumpStats(stats, 'study_lists', local !== null ? 'updated' : 'created');
}

interface UnfamiliarFieldState {
  hasExplicitValue: boolean;
  count: number;
  updatedAt: number;
}

/**
 * 从远端 word_progress 载荷中提取「不熟度域」独立字段与时间戳：
 * - 新版客户端携带 unfamiliarUpdatedAt（>0）时，无论 +1 / -1 / 归零 / 标熟均严格按独立时间戳裁决
 * - 旧版客户端无 unfamiliarUpdatedAt 时：
 *   1) mastered_green 视为以 recordUpdatedAt 清零不熟度；
 *   2) 显式 unfamiliarCount > 0，或 unfamiliar_red 显式减到 0，回退以 recordUpdatedAt 参与竞争；
 *   3) 缺省或普通学习默认 0，时间戳记 0，绝不覆盖另一端的不熟度标记。
 */
function extractIncomingUnfamiliarState(
  payload: Record<string, unknown>,
  recordUpdatedAt: number,
  incomingColorTag: MasteryColorTag
): UnfamiliarFieldState {
  const hasExplicitCount =
    payload.unfamiliarCount !== undefined || payload.unfamiliar_count !== undefined;
  const rawCount = hasExplicitCount
    ? Math.max(
        0,
        Math.trunc(
          readNumber(payload, 'unfamiliarCount', readNumber(payload, 'unfamiliar_count', 0))
        )
      )
    : 0;
  const rawTs = Math.max(
    0,
    Math.trunc(
      readNumber(payload, 'unfamiliarUpdatedAt', readNumber(payload, 'unfamiliar_updated_at', 0))
    )
  );

  if (incomingColorTag === 'mastered_green') {
    return {
      hasExplicitValue: true,
      count: 0,
      updatedAt: Math.max(rawTs, recordUpdatedAt),
    };
  }
  if (rawTs > 0) {
    return {
      hasExplicitValue: true,
      count: rawCount,
      updatedAt: rawTs,
    };
  }
  if (hasExplicitCount && rawCount > 0) {
    return {
      hasExplicitValue: true,
      count: rawCount,
      updatedAt: recordUpdatedAt,
    };
  }
  if (hasExplicitCount && rawCount === 0 && incomingColorTag === 'unfamiliar_red') {
    return {
      hasExplicitValue: true,
      count: 0,
      updatedAt: recordUpdatedAt,
    };
  }
  return {
    hasExplicitValue: false,
    count: 0,
    updatedAt: 0,
  };
}

function shouldIncomingUnfamiliarWin(
  incoming: UnfamiliarFieldState,
  incomingDeviceId: string,
  localCount: number,
  localTs: number,
  localDeviceId: string
): boolean {
  if (!incoming.hasExplicitValue) return false;
  if (incoming.updatedAt > localTs) return true;
  if (incoming.updatedAt < localTs) return false;
  if (incoming.updatedAt === 0) return false;
  if (incoming.count > 0 && localCount === 0) return true;
  if (localCount > 0 && incoming.count === 0) return false;
  return incomingDeviceId > localDeviceId;
}

async function mergeWordProgress(
  db: SQLiteDatabase,
  record: TansyncRecord,
  stats: MergeStats
): Promise<void> {
  const payload = asRecord(record.payload);
  if (payload === null) {
    stats.skipped += 1;
    return;
  }
  const wordId = readString(payload, 'wordId') ?? record.recordId;
  const local = await db.getFirstAsync<WordProgressRow>(
    'SELECT * FROM word_progress WHERE word_id = ?;',
    [wordId]
  );

  const studyIncomingWins = shouldApply(record.updatedAt, local !== null ? local.updated_at : undefined);

  if (record.isDeleted) {
    if (!studyIncomingWins || local === null) {
      stats.skipped += 1;
      return;
    }
    await db.runAsync('DELETE FROM word_progress WHERE word_id = ?;', [wordId]);
    bumpStats(stats, 'word_progress', 'deleted');
    return;
  }

  const incomingColorTag = coerceColorTag(readString(payload, 'colorTag'));
  const incomingUnfam = extractIncomingUnfamiliarState(payload, record.updatedAt, incomingColorTag);

  const localUnfamCount =
    local !== null && typeof local.unfamiliar_count === 'number'
      ? Math.max(0, Math.floor(local.unfamiliar_count))
      : 0;
  const localUnfamTs =
    local === null
      ? 0
      : typeof local.unfamiliar_updated_at === 'number' &&
          Number.isFinite(local.unfamiliar_updated_at) &&
          local.unfamiliar_updated_at > 0
        ? Math.floor(local.unfamiliar_updated_at)
        : localUnfamCount > 0 || local.color_tag === 'mastered_green'
          ? local.updated_at
          : 0;

  const incomingDeviceId = readString(payload, 'deviceId') ?? record.deviceId;
  const unfamiliarIncomingWins =
    local === null
      ? incomingUnfam.hasExplicitValue
      : shouldIncomingUnfamiliarWin(
          incomingUnfam,
          incomingDeviceId,
          localUnfamCount,
          localUnfamTs,
          local.device_id
        );

  if (!studyIncomingWins && !unfamiliarIncomingWins) {
    stats.skipped += 1;
    return;
  }

  // 1. 学习域字段：按 record.updatedAt 独立裁决（不覆盖对端较新的熟悉度）
  const nextReviewDateRaw = readString(payload, 'nextReviewDate');
  let finalColorTag: MasteryColorTag = studyIncomingWins
    ? incomingColorTag
    : coerceColorTag(local?.color_tag);
  let finalInVocabNotebook = studyIncomingWins
    ? readBoolean(payload, 'inVocabNotebook', false)
    : local?.in_vocab_notebook === 1;
  const finalEbbinghausStage = studyIncomingWins
    ? Math.max(0, Math.trunc(readNumber(payload, 'ebbinghausStage', 0)))
    : Math.max(0, local?.ebbinghaus_stage ?? 0);
  let finalNextReviewDate: string | null = studyIncomingWins
    ? nextReviewDateRaw !== undefined && nextReviewDateRaw.length > 0
      ? nextReviewDateRaw
      : null
    : local?.next_review_date ?? null;
  const finalTotalReviewCount = studyIncomingWins
    ? Math.max(0, Math.trunc(readNumber(payload, 'totalReviewCount', 0)))
    : Math.max(0, local?.total_review_count ?? 0);
  const finalWrongCount = studyIncomingWins
    ? Math.max(0, Math.trunc(readNumber(payload, 'wrongCount', 0)))
    : Math.max(0, local?.wrong_count ?? 0);
  const finalSpellingWrongCount = studyIncomingWins
    ? Math.max(0, Math.trunc(readNumber(payload, 'spellingWrongCount', 0)))
    : Math.max(0, local?.spelling_wrong_count ?? 0);
  const finalLastStudiedAt = studyIncomingWins
    ? Math.trunc(readNumber(payload, 'lastStudiedAt', 0))
    : Math.max(0, local?.last_studied_at ?? 0);
  const incomingPracticeMode = coercePracticeMode(readString(payload, 'lastPracticeMode'));
  const localPracticeMode = coercePracticeMode(local?.last_practice_mode ?? undefined);
  const finalPracticeMode = studyIncomingWins ? incomingPracticeMode : localPracticeMode;
  const finalDeviceId = studyIncomingWins ? incomingDeviceId : local?.device_id ?? incomingDeviceId;
  const finalUpdatedAt = studyIncomingWins
    ? record.updatedAt
    : local?.updated_at ?? record.updatedAt;

  // 2. 不熟度域字段：按 unfamiliar_updated_at 独立裁决（支持 +1 / -1 / 归零 / 标熟清零）
  let finalUnfamiliarCount = unfamiliarIncomingWins ? incomingUnfam.count : localUnfamCount;
  let finalUnfamiliarUpdatedAt = unfamiliarIncomingWins ? incomingUnfam.updatedAt : localUnfamTs;

  // 3. 跨域一致性校验（熟知词 vs 不熟度互斥）
  if (finalColorTag === 'mastered_green') {
    if (finalUnfamiliarCount > 0 && finalUnfamiliarUpdatedAt > finalUpdatedAt) {
      finalColorTag = 'unfamiliar_red';
    } else {
      finalUnfamiliarCount = 0;
      finalUnfamiliarUpdatedAt = Math.max(finalUnfamiliarUpdatedAt, finalUpdatedAt);
      finalInVocabNotebook = false;
      finalNextReviewDate = null;
    }
  } else if (finalColorTag === 'unlearned' && finalUnfamiliarCount > 0) {
    finalColorTag = 'unfamiliar_red';
  }

  const progress: WordStudyProgress = {
    wordId,
    colorTag: finalColorTag,
    inVocabNotebook: finalInVocabNotebook,
    ebbinghausStage: finalEbbinghausStage,
    nextReviewDate: finalNextReviewDate,
    totalReviewCount: finalTotalReviewCount,
    wrongCount: finalWrongCount,
    spellingWrongCount: finalSpellingWrongCount,
    unfamiliarCount: finalUnfamiliarCount,
    unfamiliarUpdatedAt: finalUnfamiliarUpdatedAt,
    lastStudiedAt: finalLastStudiedAt,
    deviceId: finalDeviceId,
    updatedAt: finalUpdatedAt,
  };
  if (finalPracticeMode !== undefined) progress.lastPracticeMode = finalPracticeMode;

  await db.runAsync(SQL_UPSERT_PROGRESS, [
    progress.wordId,
    progress.colorTag,
    progress.inVocabNotebook ? 1 : 0,
    progress.ebbinghausStage,
    progress.nextReviewDate,
    progress.totalReviewCount,
    progress.wrongCount,
    progress.spellingWrongCount,
    progress.unfamiliarCount ?? 0,
    progress.unfamiliarUpdatedAt ?? 0,
    progress.lastStudiedAt,
    progress.lastPracticeMode !== undefined ? progress.lastPracticeMode : null,
    progress.deviceId,
    progress.updatedAt,
  ]);
  bumpStats(stats, 'word_progress', local !== null ? 'updated' : 'created');
}

async function mergeExtraWord(
  db: SQLiteDatabase,
  record: TansyncRecord,
  stats: MergeStats
): Promise<void> {
  const payload = asRecord(record.payload);
  if (payload === null) {
    stats.skipped += 1;
    return;
  }
  const id = readString(payload, 'id') ?? record.recordId;
  const wordId = readString(payload, 'wordId');
  const targetDate = readString(payload, 'targetDate');

  let local = await db.getFirstAsync<{ updated_at: number }>(
    'SELECT updated_at FROM extra_scheduled_words WHERE id = ?;',
    [id]
  );
  if (local === null && wordId !== undefined && targetDate !== undefined) {
    local = await db.getFirstAsync<{ updated_at: number }>(
      'SELECT updated_at FROM extra_scheduled_words WHERE word_id = ? AND target_date = ?;',
      [wordId, targetDate]
    );
  }
  if (!shouldApply(record.updatedAt, local !== null ? local.updated_at : undefined)) {
    stats.skipped += 1;
    return;
  }

  if (record.isDeleted) {
    if (local === null) {
      stats.skipped += 1;
      return;
    }
    await db.runAsync('DELETE FROM extra_scheduled_words WHERE id = ?;', [id]);
    if (wordId !== undefined && targetDate !== undefined) {
      await db.runAsync(
        'DELETE FROM extra_scheduled_words WHERE word_id = ? AND target_date = ?;',
        [wordId, targetDate]
      );
    }
    bumpStats(stats, 'extra_words', 'deleted');
    return;
  }

  if (wordId === undefined || wordId.length === 0 || targetDate === undefined) {
    stats.skipped += 1;
    return;
  }

  const contextSentence = readString(payload, 'contextSentence');
  const contextTranslation = readString(payload, 'contextTranslation');
  const createdAt = Math.trunc(readNumber(payload, 'createdAt', record.updatedAt));
  const extra: ExtraScheduledWord = {
    id,
    wordId,
    targetDate,
    source: coerceExtraSource(readString(payload, 'source')),
    isConsumed: readBoolean(payload, 'isConsumed', false),
    createdAt,
    updatedAt: record.updatedAt,
  };
  if (contextSentence !== undefined && contextSentence.length > 0) {
    extra.contextSentence = contextSentence;
  }
  if (contextTranslation !== undefined && contextTranslation.length > 0) {
    extra.contextTranslation = contextTranslation;
  }

  await db.runAsync(SQL_UPSERT_EXTRA_WORD, [
    extra.id,
    extra.wordId,
    extra.targetDate,
    extra.source,
    extra.contextSentence !== undefined ? extra.contextSentence : null,
    extra.contextTranslation !== undefined ? extra.contextTranslation : null,
    extra.isConsumed ? 1 : 0,
    extra.createdAt,
    extra.updatedAt,
  ]);
  bumpStats(stats, 'extra_words', local !== null ? 'updated' : 'created');
}

async function mergePluginKv(
  db: SQLiteDatabase,
  record: TansyncRecord,
  stats: MergeStats
): Promise<void> {
  const payload = asRecord(record.payload);
  if (payload === null) {
    stats.skipped += 1;
    return;
  }
  const pluginId = readString(payload, 'pluginId');
  const key = readString(payload, 'key');
  if (pluginId === undefined || key === undefined || pluginId.length === 0 || key.length === 0) {
    stats.skipped += 1;
    return;
  }
  // 内核私密命名空间（device_id / WebDAV 密码）永不跨设备
  if (isLocalSetting(pluginId, key)) {
    stats.skipped += 1;
    return;
  }

  if (pluginId === STUDIO_PLUGIN && key === 'episode_index') return;
  const episode = pluginId === STUDIO_PLUGIN && key.startsWith('ep:');
  const isHomeProgress = pluginId === HOME_PROGRESS_PLUGIN_ID && key === HOME_PROGRESS_KEY;
  const isStarredWords = pluginId === STARRED_WORDS_PLUGIN_ID && key === STARRED_WORDS_KEY;
  const isRoundDismissed = pluginId === ROUND_DISMISSED_PLUGIN_ID && key === ROUND_DISMISSED_KEY;
  const isQuizHistory = pluginId === QUIZ_HISTORY_PLUGIN_ID && key === QUIZ_HISTORY_KEY;
  const isPlanV2 = pluginId === PLAN_V2_PLUGIN_ID && key.startsWith(PLAN_V2_PREFIX);
  const needLocalValue = episode || isHomeProgress || isStarredWords || isRoundDismissed || isQuizHistory || isPlanV2;
  const local = await db.getFirstAsync<{ updated_at: number; json_value?: string }>(
    'SELECT updated_at' + (needLocalValue ? ', json_value' : '') + ' FROM plugin_kv WHERE plugin_id = ? AND key = ?;',
    [pluginId, key]
  );
  if (episode && !local) {
    const deleted = await db.getFirstAsync<{ updated_at: number }>(
      'SELECT updated_at FROM plugin_kv WHERE plugin_id = ? AND key = ?;', [SYNC_PLUGIN_ID, 'deleted:' + key]
    );
    if (deleted && deleted.updated_at >= record.updatedAt) {
      stats.skipped++;
      return;
    }
  }
  const newer = shouldApply(record.updatedAt, local?.updated_at);
  if (!newer && !((episode || isHomeProgress || isStarredWords || isRoundDismissed || isQuizHistory || isPlanV2) && !record.isDeleted)) {
    stats.skipped += 1;
    return;
  }

  if (record.isDeleted) {
    if (episode) await db.runAsync(SQL_UPSERT_PLUGIN_KV,
      [SYNC_PLUGIN_ID, 'deleted:' + key, String(record.updatedAt), record.updatedAt]);
    if (local === null) {
      stats.skipped += 1;
      return;
    }
    await db.runAsync('DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?;', [pluginId, key]);
    bumpStats(stats, 'plugin_kv', 'deleted');
    return;
  }

  if (!('value' in payload)) {
    stats.skipped += 1;
    return;
  }

  let value = payload.value;
  if (episode) {
    const incoming = value as MediaEpisode;
    if (!incoming || !Array.isArray(incoming.cues) || 'ep:' + incoming.id !== key) {
      stats.skipped++;
      return;
    }
    const saved = parseJsonValue<MediaEpisode>(local?.json_value);
    value = !newer && saved
      ? mergedStudioEpisode(saved, incoming)
      : mergedStudioEpisode(incoming, saved ?? undefined);
    if (!newer && toJsonString(value) === local?.json_value) {
      stats.skipped++;
      return;
    }
  } else if (isHomeProgress) {
    const saved = parseJsonValue<unknown>(local?.json_value);
    const merged = mergeHomeRevealedProgressSnapshot(saved, value);
    value = merged;
    if (!newer && toJsonString(value) === local?.json_value) {
      stats.skipped++;
      return;
    }
  } else if (isStarredWords) {
    const saved = parseJsonValue<unknown>(local?.json_value);
    const merged = mergeStarredWordsSnapshot(saved, value);
    value = merged;
    if (local !== null && toJsonString(value) === local.json_value) {
      stats.skipped++;
      return;
    }
  } else if (isRoundDismissed) {
    const saved = parseJsonValue<unknown>(local?.json_value);
    const merged = mergeRoundDismissedSnapshot(saved, value);
    value = merged;
    if (local !== null && toJsonString(value) === local.json_value) {
      stats.skipped++;
      return;
    }
  } else if (isQuizHistory) {
    const saved = parseJsonValue<unknown>(local?.json_value);
    const merged = mergeQuizHistorySnapshot(saved, value);
    value = merged;
    if (local !== null && toJsonString(value) === local.json_value) {
      stats.skipped++;
      return;
    }
  } else if (isPlanV2) {
    const saved = parseJsonValue<unknown>(local?.json_value);
    const merged = mergePlanV2ValueByKey(key, saved, value);
    value = merged;
    // 无变化的第二次同步绝不重复写入
    if (local !== null && toJsonString(value) === local.json_value) {
      stats.skipped++;
      return;
    }
  }
  await db.runAsync(SQL_UPSERT_PLUGIN_KV, [
    pluginId,
    key,
    toJsonString(value),
    Math.max(record.updatedAt, local?.updated_at ?? 0),
  ]);
  bumpStats(stats, 'plugin_kv', local !== null ? 'updated' : 'created');
}

export async function mergeOneRecord(
  db: SQLiteDatabase,
  record: TansyncRecord,
  stats: MergeStats
): Promise<void> {
  switch (record.tableName) {
    case 'word_books':
      await mergeWordBook(db, record, stats);
      return;
    case 'words':
      await mergeWord(db, record, stats);
      return;
    case 'study_lists':
      await mergeStudyList(db, record, stats);
      return;
    case 'word_progress':
      await mergeWordProgress(db, record, stats);
      return;
    case 'extra_words':
      await mergeExtraWord(db, record, stats);
      return;
    case 'plugin_kv':
      await mergePluginKv(db, record, stats);
      return;
    default:
      stats.skipped += 1;
  }
}

// ==========================================================
// 8. 同步引擎
// ==========================================================

export class WebDavSyncEngine {
  private stateCache: SyncState | null = null;
  private running: Promise<SyncResult> | null = null;
  private unsubscribeSession: (() => void) | null = null;
  private initialized = false;
  private lastOpenSyncAt = 0;

  /**
   * 订阅 eventBus 的 session:finished：背完一轮自动同步。
   * 永不抛错（插件 onInit 直接 await 也不会拖垮启动流程）。
   */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    try {
      this.unsubscribeSession = eventBus.on('session:finished', async () => {
        try {
          const config = await this.loadConfig();
          if (!config.enabled || !config.autoSyncOnSessionFinish) return;
          await this.syncNow('auto');
        } catch (error: unknown) {
          console.warn('[WebDavSyncEngine] 背完自动同步失败（不影响背词）：', error);
        }
      });
    } catch (error: unknown) {
      console.warn('[WebDavSyncEngine] 订阅 session:finished 失败：', error);
    }
  }

  dispose(): void {
    if (this.unsubscribeSession !== null) {
      this.unsubscribeSession();
      this.unsubscribeSession = null;
    }
    this.initialized = false;
  }

  async getConfig(): Promise<WebDavConfig> {
    return this.loadConfig();
  }

  async loadConfig(): Promise<WebDavConfig> {
    const raw = await PluginKVStore.get<Partial<WebDavConfig>>(SYNC_PLUGIN_ID, CONFIG_KEY);
    return sanitizeConfig(raw);
  }

  async saveConfig(patch: Partial<WebDavConfig>): Promise<WebDavConfig> {
    const current = await this.loadConfig();
    const next = sanitizeConfig({ ...current, ...patch });
    await PluginKVStore.set(SYNC_PLUGIN_ID, CONFIG_KEY, next);
    return { ...next };
  }

  async getState(): Promise<SyncState> {
    return this.loadState();
  }

  async getDeviceId(): Promise<string> {
    return getDeviceId();
  }

  /** 将最新生成的外部 AI Skill 文件同步推送至 WebDAV 远程 vocab-memory-coach/ 与 /VocabSync/profile/ 目录 */
  async uploadSkillFilesIfEnabled(skillMd: string, stateJson: string): Promise<boolean> {
    const config = await this.loadConfig();
    if (!config.enabled || config.baseUrl.length === 0) return false;
    const client = new WebDavClient(config);
    await client.putSkillPackage(skillMd, stateJson);

    const botCfg = await PluginKVStore.get<{
      vocabSyncDir?: string;
      syncSkillToProfile?: boolean;
      webhookUrl?: string;
    }>('__quiz_bot__', 'grok_webhook_v1');
    const shouldSyncProfile = botCfg?.syncSkillToProfile !== false;
    if (shouldSyncProfile) {
      const vocabSyncDir =
        typeof botCfg?.vocabSyncDir === 'string' && botCfg.vocabSyncDir.trim().length > 0
          ? botCfg.vocabSyncDir.trim()
          : '/VocabSync';
      try {
        await client.putVocabSyncProfile(skillMd, stateJson, vocabSyncDir);
      } catch (err: unknown) {
        if (typeof botCfg?.webhookUrl === 'string' && botCfg.webhookUrl.trim().length > 0) {
          throw err;
        }
        console.warn('[WebDavSyncEngine] 同步 /VocabSync/profile/ 跳过：', err);
      }
    }
    return true;
  }

  /**
   * 每次打开软件（冷启动或从后台切回前台）自动同步：
   * 已启用 WebDAV 且配置地址时自动拉取+合并远端增量，带冷却防瞬切弹窗重复请求，永不抛错。
   */
  async syncOnAppOpen(minIntervalMs = 15_000): Promise<SyncResult | null> {
    try {
      const now = nowMs();
      if (minIntervalMs > 0 && now - this.lastOpenSyncAt < minIntervalMs) {
        return null;
      }
      const config = await this.loadConfig();
      if (!config.enabled || config.baseUrl.trim().length === 0) return null;
      this.lastOpenSyncAt = now;
      return await this.syncNow('auto');
    } catch (error: unknown) {
      console.warn('[WebDavSyncEngine] 打开应用自动同步失败（不影响离线使用）：', error);
      return null;
    }
  }

  /**
   * 有修改并退出/切入后台时立即同步：
   * 先通过 app:will-background 通知各页面立刻落盘防抖中的本地进度，再检查是否存在未上传改动，
   * 有改动才静默触发同步，无改动直接返回避免无谓网络请求。
   */
  async syncOnExitIfDirty(): Promise<SyncResult | null> {
    try {
      await eventBus.emit('app:will-background', { at: nowMs() });
      const config = await this.loadConfig();
      if (!config.enabled || config.baseUrl.trim().length === 0) return null;
      const pending = await this.countPendingOps();
      if (pending <= 0) return null;
      return await this.syncNow('auto');
    } catch (error: unknown) {
      console.warn('[WebDavSyncEngine] 退后台增量自动同步失败（本地数据已安全落盘）：', error);
      return null;
    }
  }

  /** 还未上传的本地增量条数（按记录去重，已过滤永不同步的内核 KV） */
  async countPendingOps(): Promise<number> {
    const state = await this.loadState();
    const rows = await this.listOpsAfter(state.lastPushedSeq);
    return dedupeRows(rows).length;
  }

  /** 连接测试：建目录 + 列目录，不需要先打开总开关 */
  async testConnection(configOverride?: WebDavConfig): Promise<{
    ok: boolean;
    message: string;
    remoteFiles: number;
    peerFiles: number;
    deviceId: string;
  }> {
    const config = sanitizeConfig(configOverride !== undefined ? configOverride : await this.loadConfig());
    if (config.baseUrl.length === 0) {
      throw new SyncError('config', '请先填写 WebDAV 服务器地址（例如 https://dav.jianguoyun.com/dav/）。');
    }
    const client = new WebDavClient(config);
    const deviceId = await getDeviceId();
    await client.ensureRemoteDir();
    const files = await client.listFiles();
    const ownPrefix = FILE_PREFIX + deviceId + '_';
    const peerFiles = files.filter(
      (file) =>
        file.name.startsWith(FILE_PREFIX) &&
        file.name.endsWith(FILE_SUFFIX) &&
        !file.name.startsWith(ownPrefix)
    ).length;
    return {
      ok: true,
      remoteFiles: files.length,
      peerFiles,
      deviceId,
      message:
        '连接成功：远程目录可读写，现有 ' +
        String(files.length) +
        ' 个文件，其中 ' +
        String(peerFiles) +
        ' 个来自另一台设备。',
    };
  }

  /**
   * 一键双向同步：推送本机增量 → 拉取对方增量 → 事务内 LWW 合并。
   * 并发调用会复用在途任务，避免两台手机狂点导致重复上传。
   */
  async syncNow(trigger: SyncTrigger = 'manual', onProgress?: (message: string) => void): Promise<SyncResult> {
    const existing = this.running;
    if (existing !== null) {
      const result = await existing;
      if (trigger !== 'manual' || result.trigger === 'manual') return result;
      return this.syncNow(trigger, onProgress);
    }

    const task = this.runSync(trigger, onProgress);
    this.running = task;
    try {
      return await task;
    } finally {
      if (this.running === task) this.running = null;
    }
  }

  private async runSync(trigger: SyncTrigger, onProgress?: (message: string) => void): Promise<SyncResult> {
    const startedAt = nowMs();
    const config = await this.loadConfig();
    if (!config.enabled) {
      throw new SyncError('disabled', '同步未启用：请先在设置里打开「启用双机同步」开关。');
    }
    if (config.baseUrl.length === 0) {
      throw new SyncError('config', '请先填写 WebDAV 服务器地址与账号信息。');
    }

    const deviceId = await getDeviceId();
    const client = new WebDavClient(config);

    await client.ensureRemoteDir();

    const push = await this.pushChanges(client, deviceId);
    if (trigger === 'manual') {
      // Drain the initial backlog, without chasing changes written during this sync.
      const db = await initDatabase();
      const end = await db.getFirstAsync<{ seq: number }>(
        'SELECT max(seq) AS seq FROM sync_oplog;'
      );
      while (end?.seq) {
        const before = (await this.loadState()).lastPushedSeq;
        if (before >= end.seq) break;
        const batch = await this.pushChanges(client, deviceId);
        push.files.push(...batch.files);
        push.records += batch.records;
        if ((await this.loadState()).lastPushedSeq <= before) break;
      }
    }
    const pull = await this.pullChanges(client, deviceId, trigger === 'manual');

    if (config.autoCleanupRemote) {
      try {
        await this.cleanupRemoteOpLogs(client, config);
      } catch (error: unknown) {
        console.warn('[WebDavSyncEngine] 清理旧增量包失败（不影响同步结果）：', error);
      }
    }

    // 静默登记并拉取同网盘下的已关联设备列表（devices.json），不影响主同步结果
    try {
      await this.syncDeviceRegistryWithClient(client, deviceId);
    } catch (error: unknown) {
      console.warn('[WebDavSyncEngine] 更新设备登记表失败（不影响同步结果）：', error);
    }

    let media = '';
    if (trigger === 'manual') {
      if (config.syncMedia) {
        try {
          // Only load episode JSON on a changed library. Receipts still check file existence/size.
          const db = await initDatabase();
          const revisions = await db.getAllAsync<{key:string;updated_at:number}>(
            "SELECT key,updated_at FROM plugin_kv WHERE plugin_id=? AND key LIKE 'ep:%' ORDER BY key", [STUDIO_PLUGIN]);
          const signature = JSON.stringify(revisions);
          const cached = await PluginKVStore.get<{signature:string;uris:string[]}>(SYNC_PLUGIN_ID, 'media_index_v1');
          let uris: string[];
          if (cached?.signature === signature && Array.isArray(cached.uris)) {
            uris = cached.uris;
          } else {
            uris = await withExclusiveTransaction(refreshStudioIndex);
            await PluginKVStore.set(SYNC_PLUGIN_ID, 'media_index_v1', {signature, uris});
          }
          const ledger =
            (await PluginKVStore.get<SyncedMediaLedger>(SYNC_PLUGIN_ID, SYNCED_MEDIA_LEDGER_KEY)) ??
            {};
          const remoteScope = `${normalizeBaseUrl(config.baseUrl)}|${config.username}|${normalizeRemoteDir(config.remoteDir)}`;
          media = await syncStudioMedia(client.mediaRemote(), uris, onProgress, {
            ledger,
            remoteScope,
            onLedgerChange: async (nextLedger) => {
              await PluginKVStore.set(SYNC_PLUGIN_ID, SYNCED_MEDIA_LEDGER_KEY, nextLedger);
            },
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          media = ' 精听原件未同步完成，请再次手动同步续传。' + detail;
        }
      } else media = ' 音视频原件未传输，两端开启「同步精听音视频」后可手动同步。';
    }
    const finishedAt = nowMs();
    const message = buildResultMessage(push.records, push.files.length, pull.files, pull.records, pull.merge) + media;
    const result: SyncResult = {
      trigger,
      at: finishedAt,
      startedAt,
      finishedAt,
      pushed: push.records,
      uploadedFiles: push.files,
      pulledFiles: pull.files,
      pulledRecords: pull.records,
      applied: pull.merge.applied,
      skipped: pull.merge.skipped,
      message,
      merge: pull.merge,
    };

    await this.saveState({
      lastSyncAt: finishedAt,
      lastResult: {
        at: finishedAt,
        trigger,
        pushed: result.pushed,
        uploadedFiles: result.uploadedFiles,
        pulledFiles: result.pulledFiles,
        pulledRecords: result.pulledRecords,
        applied: result.applied,
        skipped: result.skipped,
        message: result.message,
      },
    });

    if (result.applied > 0) {
      void eventBus.emit('sync:completed', { applied: result.applied, at: finishedAt });
    }

    return result;
  }

  /** 读取并更新同网盘目录下的 devices.json，登记本机身份并返回全部已关联设备 */
  private async syncDeviceRegistryWithClient(
    client: WebDavClient,
    deviceId: string
  ): Promise<LinkedDeviceRecord[]> {
    const profile = await loadLocalDeviceProfile();
    const appVersion =
      typeof Constants.expoConfig?.version === 'string' && Constants.expoConfig.version.trim()
        ? Constants.expoConfig.version.trim()
        : '3.0.5';

    let existing: LinkedDeviceRecord[] = [];
    try {
      const raw = await client.getText(client.fileUrl('devices.json'));
      const parsed = JSON.parse(stripBom(raw)) as { devices?: LinkedDeviceRecord[] } | LinkedDeviceRecord[];
      if (Array.isArray(parsed)) existing = parsed;
      else if (parsed && Array.isArray(parsed.devices)) existing = parsed.devices;
    } catch {
      existing = [];
    }

    const byId = new Map<string, LinkedDeviceRecord>();
    for (const item of existing) {
      if (item && typeof item.deviceId === 'string' && item.deviceId.trim().length > 0) {
        byId.set(item.deviceId, item);
      }
    }

    const now = nowMs();
    byId.set(deviceId, {
      deviceId,
      deviceName: profile.deviceName,
      userNickname: profile.userNickname,
      platform: profile.platform,
      appVersion,
      lastSyncAt: now,
    });

    const merged = Array.from(byId.values()).sort((a, b) => (b.lastSyncAt ?? 0) - (a.lastSyncAt ?? 0));
    await client.putJson(
      'devices.json',
      JSON.stringify({ schemaVersion: 1, updatedAt: now, devices: merged }, null, 2)
    );
    await saveCachedLinkedDevices(merged);
    return merged;
  }

  /** 手动刷新并上报本机设备到网盘 devices.json（供个人中心调用） */
  async refreshLinkedDevices(): Promise<LinkedDeviceRecord[]> {
    const config = await this.loadConfig();
    if (!config.enabled || config.baseUrl.trim().length === 0) {
      throw new SyncError('config', '尚未开启或配置 WebDAV 网盘同步');
    }
    const deviceId = await getDeviceId();
    const client = new WebDavClient(config);
    await client.ensureRemoteDir();
    return this.syncDeviceRegistryWithClient(client, deviceId);
  }

  // --------------------------------------------------------
  // 8.1 推送
  // --------------------------------------------------------

  private async listOpsAfter(sinceSeq: number): Promise<SyncOpLogRow[]> {
    const db = await initDatabase();
    // sync_oplog 仅记录本机产生的写入，不再按 device_id 过滤，彻底杜绝历史外设备 ID 行被静默滞留
    const rows = await db.getAllAsync<SyncOpLogRow>(
      'SELECT * FROM sync_oplog WHERE seq > ? ORDER BY seq ASC LIMIT ?;',
      [sinceSeq, MAX_PUSH_ROWS]
    );
    return rows;
  }

  /**
   * 裁剪已推送的日志，但**保留删除墓碑**（is_deleted = 1）：
   * 删除操作只有墓碑这一份证据，留着才能随 .tansync 离线包传播到另一台设备，
   * 否则"这边删了、那边还在"。墓碑体积极小，数量等于历史删除次数。
   */
  private async prunePushedOps(watermark: number): Promise<void> {
    const db = await initDatabase();
    await db.runAsync('DELETE FROM sync_oplog WHERE seq <= ? AND is_deleted = 0;', [watermark]);
  }

  /** 一次性认领滞留 oplog 并回填本机所有熟悉度/标熟记录与首页揭开快照到增量同步队列 */
  private async ensureUnfamiliarBackfillQueued(deviceId: string): Promise<void> {
    const done = await PluginKVStore.get<boolean>(SYNC_PLUGIN_ID, UNFAMILIAR_BACKFILL_KEY);
    if (done === true) return;
    const state = await this.loadState();
    await withExclusiveTransaction(async (db) => {
      await db.runAsync(
        'UPDATE sync_oplog SET device_id = ? WHERE seq > ? AND device_id != ?;',
        [deviceId, state.lastPushedSeq, deviceId]
      );
      await db.runAsync(
        "UPDATE word_progress SET unfamiliar_updated_at = updated_at WHERE (unfamiliar_count > 0 OR color_tag = 'mastered_green') AND unfamiliar_updated_at = 0;"
      );
      const home = await db.getFirstAsync<{ json_value: string; updated_at: number }>(
        'SELECT json_value, updated_at FROM plugin_kv WHERE plugin_id = ? AND key = ?;',
        [HOME_PROGRESS_PLUGIN_ID, HOME_PROGRESS_KEY]
      );
      if (home) {
        await db.runAsync(
          'INSERT INTO sync_oplog (table_name, record_id, payload_json, is_deleted, device_id, updated_at) VALUES (?, ?, ?, 0, ?, ?);',
          [
            'plugin_kv',
            HOME_PROGRESS_PLUGIN_ID + '::' + HOME_PROGRESS_KEY,
            toJsonString({
              pluginId: HOME_PROGRESS_PLUGIN_ID,
              key: HOME_PROGRESS_KEY,
              value: JSON.parse(home.json_value),
            }),
            deviceId,
            home.updated_at,
          ]
        );
      }
      const rows = await db.getAllAsync<WordProgressRow>(
        "SELECT * FROM word_progress WHERE unfamiliar_count > 0 OR unfamiliar_updated_at > 0 OR color_tag = 'mastered_green';"
      );
      for (const row of rows) {
        const prog = wordProgressRowToProgress(row);
        await db.runAsync(
          'INSERT INTO sync_oplog (table_name, record_id, payload_json, is_deleted, device_id, updated_at) VALUES (?, ?, ?, 0, ?, ?);',
          ['word_progress', row.word_id, toJsonString(prog), deviceId, row.updated_at]
        );
      }
    });
    await PluginKVStore.set(SYNC_PLUGIN_ID, UNFAMILIAR_BACKFILL_KEY, true);
  }

  private async pushChanges(
    client: WebDavClient,
    deviceId: string
  ): Promise<{ records: number; files: string[] }> {
    await this.ensureUnfamiliarBackfillQueued(deviceId);
    const state = await this.loadState();
    const rows = await this.listOpsAfter(state.lastPushedSeq);
    if (rows.length === 0) return { records: 0, files: [] };

    const records = dedupeRows(rows).map((rec) => ({
      ...rec,
      deviceId: rec.deviceId.trim().length > 0 ? rec.deviceId : deviceId,
    }));
    if (records.length === 0) {
      // 全部是内核私密记录（如 WebDAV 密码），直接推进水位，避免每轮重复扫描
      const watermark = rows[rows.length - 1].seq;
      await this.saveState({ lastPushedSeq: watermark });
      await this.prunePushedOps(watermark);
      return { records: 0, files: [] };
    }

    const chunks = chunkArray(records, PUSH_CHUNK_SIZE);
    const files: string[] = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      const stamp = nowMs();
      const suffix = chunks.length > 1 ? '_part' + String(index + 1) : '';
      const fileName = FILE_PREFIX + deviceId + '_' + fileStamp(stamp) + suffix + FILE_SUFFIX;
      const payload: TansyncPackage = {
        magic: 'TANSYNC',
        version: 1,
        kind: 'incremental',
        deviceId,
        createdAt: stamp,
        recordCount: chunk.length,
        records: chunk,
      };
      await client.putJson(fileName, JSON.stringify(payload));
      files.push(fileName);
    }

    const watermark = rows[rows.length - 1].seq;
    await this.saveState({ lastPushedSeq: watermark });
    await this.prunePushedOps(watermark);

    return { records: records.length, files };
  }

  // --------------------------------------------------------
  // 8.2 拉取 + 合并
  // --------------------------------------------------------

  private async pullChanges(
    client: WebDavClient,
    deviceId: string,
    manual = false
  ): Promise<{ files: number; records: number; merge: MergeStats }> {
    const state = await this.loadState();
    const pullReplayDone =
      (await PluginKVStore.get<boolean>(SYNC_PLUGIN_ID, UNFAMILIAR_PULL_REPLAY_KEY)) === true;
    const needsProgressReplay = !pullReplayDone;
    const remoteFiles = await client.listFiles();
    const ownPrefix = FILE_PREFIX + deviceId + '_';

    const peerFiles = remoteFiles
      .filter((file) => file.name.startsWith(FILE_PREFIX) && file.name.endsWith(FILE_SUFFIX))
      .filter((file) => !file.name.startsWith(ownPrefix))
      .sort((a, b) => a.lastModified - b.lastModified);

    const candidates = (
      needsProgressReplay
        ? peerFiles
        : peerFiles.filter((file) => state.appliedFiles[file.name] === undefined)
    ).slice(0, manual || needsProgressReplay ? peerFiles.length : MAX_PULL_FILES);

    const appliedFiles: Record<string, number> = { ...state.appliedFiles };
    const mergeTotal = emptyStats();
    let pulledFiles = 0;
    let pulledRecords = 0;
    let fatal: unknown = null;

    try {
      for (const file of candidates) {
        try {
          const text = await client.getText(file.url);
          const pkg = parsePackage(text);
          if (pkg === null) {
            console.warn('[WebDavSyncEngine] 增量包格式异常，跳过：', file.name);
            continue;
          }
          const wasAlreadyApplied = state.appliedFiles[file.name] !== undefined;
          // 对历史已消费过的远端增量包，仅重放非删除的 word_progress 与首页进度快照，
          // 既补齐因旧版单时间戳丢弃的熟悉度，又绝不复活用户已删除的词书/加餐/精听条目
          const recordsToApply = wasAlreadyApplied
            ? pkg.records.filter(
                (r) =>
                  !r.isDeleted &&
                  (r.tableName === 'word_progress' ||
                    (r.tableName === 'plugin_kv' &&
                      r.recordId === HOME_PROGRESS_PLUGIN_ID + '::' + HOME_PROGRESS_KEY))
              )
            : pkg.records;
          const merge =
            recordsToApply.length > 0 ? await this.applyRecords(recordsToApply) : emptyStats();
          accumulateStats(mergeTotal, merge);
          appliedFiles[file.name] = nowMs();
          pulledFiles += 1;
          pulledRecords += recordsToApply.length;
        } catch (error: unknown) {
          // 单个包坏掉（对端上传中断 / 已被清理）不该拖死整轮同步：记下来继续下一个
          if (fatal === null) fatal = error;
          console.warn('[WebDavSyncEngine] 单个增量包拉取失败，继续处理其余包：', file.name, error);
        }
      }
      if (needsProgressReplay && fatal === null) {
        await PluginKVStore.set(SYNC_PLUGIN_ID, UNFAMILIAR_PULL_REPLAY_KEY, true);
      }
    } finally {
      await this.saveState({ appliedFiles });
    }

    // 一个都没成功，且确实有候选包：把真实错误抛给 UI，避免"同步成功"的假象
    if (pulledFiles === 0 && candidates.length > 0 && fatal !== null) {
      throw fatal instanceof Error
        ? fatal
        : new SyncError('network', '拉取增量包失败：' + String(fatal));
    }

    return { files: pulledFiles, records: pulledRecords, merge: mergeTotal };
  }

  /** 清理「已被本机合并过」且超过保留期的旧增量包（对方未读的包绝不动） */
  private async cleanupRemoteOpLogs(client: WebDavClient, config: WebDavConfig): Promise<void> {
    const state = await this.loadState();
    const deadline = nowMs() - config.remoteRetentionDays * 24 * 60 * 60 * 1000;
    const files = await client.listFiles();
    for (const file of files) {
      if (!file.name.startsWith(FILE_PREFIX) || !file.name.endsWith(FILE_SUFFIX)) continue;
      if (state.appliedFiles[file.name] === undefined) continue;
      const modified = file.lastModified > 0 ? file.lastModified : state.appliedFiles[file.name];
      if (modified >= deadline) continue;
      try {
        await client.deleteFile(file.url);
      } catch (error: unknown) {
        console.warn('[WebDavSyncEngine] 删除旧增量包失败：', file.name, error);
      }
    }
  }

  // --------------------------------------------------------
  // 8.3 事务内 LWW 合并（WebDAV 与 .tansync 导入共用）
  // --------------------------------------------------------

  async applyRecords(records: readonly TansyncRecord[]): Promise<MergeStats> {
    const stats = emptyStats();
    const valid: TansyncRecord[] = [];
    for (const record of records) {
      if (!Number.isFinite(record.updatedAt) || record.updatedAt <= 0) {
        stats.skipped += 1;
        continue;
      }
      valid.push(record);
    }
    if (valid.length === 0) return stats;

    const deduped = dedupeRecords(valid);

    await withExclusiveTransaction(async (db) => {
      for (const record of deduped) {
        try {
          await mergeOneRecord(db, record, stats);
        } catch (error: unknown) {
          stats.skipped += 1;
          console.warn(
            '[WebDavSyncEngine] 单条记录合并失败，已跳过：',
            record.tableName,
            record.recordId,
            error
          );
        }
      }
      if (deduped.some(r => r.tableName === 'plugin_kv' && r.recordId.startsWith(STUDIO_PLUGIN + '::ep'))) {
        await refreshStudioIndex(db);
      }
    });

    return stats;
  }

  // --------------------------------------------------------
  // 8.4 导出 / 导入 .tansync（离线互传）
  // --------------------------------------------------------

  async buildSnapshotPackage(): Promise<TansyncPackage> {
    const deviceId = await getDeviceId();
    const records = await this.buildSnapshotRecords(deviceId);
    const createdAt = nowMs();
    return {
      magic: 'TANSYNC',
      version: 1,
      kind: 'snapshot',
      deviceId,
      createdAt,
      recordCount: records.length,
      records,
    };
  }

  private async buildSnapshotRecords(deviceId: string): Promise<TansyncRecord[]> {
    const db = await initDatabase();
    const records: TansyncRecord[] = [];

    const books = await db.getAllAsync<WordBookRow>('SELECT * FROM word_books ORDER BY id ASC;');
    for (const row of books) {
      records.push({
        tableName: 'word_books',
        recordId: row.id,
        payload: wordBookRowToWordBook(row),
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }

    const words = await db.getAllAsync<WordRow>('SELECT * FROM words ORDER BY id ASC;');
    for (const row of words) {
      records.push({
        tableName: 'words',
        recordId: row.id,
        payload: wordRowToWord(row),
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }

    const lists = await db.getAllAsync<StudyListRow>('SELECT * FROM study_lists ORDER BY id ASC;');
    for (const row of lists) {
      records.push({
        tableName: 'study_lists',
        recordId: row.id,
        payload: studyListRowToStudyList(row),
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }

    const progressRows = await db.getAllAsync<WordProgressRow>(
      'SELECT * FROM word_progress ORDER BY word_id ASC;'
    );
    for (const row of progressRows) {
      records.push({
        tableName: 'word_progress',
        recordId: row.word_id,
        payload: wordProgressRowToProgress(row),
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }

    const extraRows = await db.getAllAsync<ExtraScheduledWordRow>(
      'SELECT * FROM extra_scheduled_words ORDER BY id ASC;'
    );
    for (const row of extraRows) {
      records.push({
        tableName: 'extra_words',
        recordId: row.id,
        payload: extraScheduledWordRowToExtra(row),
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }

    const kvRows = await db.getAllAsync<PluginKVRow>(
      'SELECT * FROM plugin_kv ORDER BY plugin_id ASC, key ASC;'
    );
    for (const row of kvRows) {
      if (isLocalSetting(row.plugin_id, row.key)) continue;
      records.push({
        tableName: 'plugin_kv',
        recordId: row.plugin_id + '::' + row.key,
        payload: {
          pluginId: row.plugin_id,
          key: row.key,
          value: parseJsonValue<unknown>(row.json_value),
          updatedAt: row.updated_at,
        },
        isDeleted: false,
        deviceId,
        updatedAt: row.updated_at,
      });
    }

    // 删除墓碑：离线 .tansync 也要能把「这边删掉的词书 / 额外加词」传播过去，
    // 与同名活记录同时存在时由 applyRecords 的 updatedAt 去重自动裁决。
    const tombstoneRows = await db.getAllAsync<SyncOpLogRow>(
      'SELECT * FROM sync_oplog WHERE is_deleted = 1 ORDER BY updated_at ASC;'
    );
    for (const row of tombstoneRows) {
      const record = rowToRecord(row);
      if (record === null || !shouldSyncRecord(record)) continue;
      records.push({
        tableName: record.tableName,
        recordId: record.recordId,
        payload: record.payload,
        isDeleted: true,
        deviceId: record.deviceId.length > 0 ? record.deviceId : deviceId,
        updatedAt: record.updatedAt,
      });
    }

    return records;
  }

  /** 导出为 .tansync 并拉起系统分享（OPPO 互传 / 蓝牙 / 微信文件传输助手） */
  async exportSnapshotAndShare(): Promise<{ fileName: string; uri: string; records: number }> {
    const pkg = await this.buildSnapshotPackage();
    const fileName = 'TanMiraaSync_' + fileStamp(pkg.createdAt) + '.tansync';
    const file = new File(Paths.cache, fileName);
    try {
      if (!file.exists) {
        file.create({ intermediates: true });
      }
      await file.write(JSON.stringify(pkg));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SyncError('share', '写入 .tansync 文件失败：' + message);
    }

    const available = await Sharing.isAvailableAsync();
    if (!available) {
      throw new SyncError(
        'share',
        '当前设备不支持系统分享。文件已生成在缓存目录：' + file.uri
      );
    }
    await Sharing.shareAsync(file.uri, {
      mimeType: 'application/octet-stream',
      dialogTitle: '发送给另一台安卓（' + fileName + '）',
      UTI: 'public.data',
    });
    return { fileName, uri: file.uri, records: pkg.recordCount };
  }

  /** 选择 .tansync 导入，并按完全相同的 LWW 规则合并 */
  async importFromPicker(): Promise<{
    fileName: string;
    records: number;
    merge: MergeStats;
  } | null> {
    const picked = await DocumentPicker.getDocumentAsync({
      type: '*/*',
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (picked.canceled || picked.assets === null || picked.assets.length === 0) return null;

    const asset = picked.assets[0];
    let text = '';
    try {
      text = await new File(asset.uri).text();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SyncError('import', '读取所选文件失败：' + message);
    }

    const pkg = parsePackage(text);
    if (pkg === null) {
      throw new SyncError(
        'import',
        '这不是有效的 .tansync 同步包（JSON 解析失败或缺少 records 字段）。'
      );
    }
    const merge = await this.applyRecords(pkg.records);
    if (merge.applied > 0) {
      void eventBus.emit('sync:completed', { applied: merge.applied, at: nowMs() });
    }
    return {
      fileName: asset.name.length > 0 ? asset.name : 'imported.tansync',
      records: pkg.records.length,
      merge,
    };
  }

  /** 云盘被误清空时：清空「已合并文件」游标与本地音视频已同步记账，下一次同步会重新核验与拉取 */
  async resetRemoteCursor(): Promise<void> {
    await this.saveState({ appliedFiles: {} });
    await PluginKVStore.set(SYNC_PLUGIN_ID, SYNCED_MEDIA_LEDGER_KEY, {});
  }

  // --------------------------------------------------------
  // 8.5 本地游标读写
  // --------------------------------------------------------

  private async loadState(): Promise<SyncState> {
    if (this.stateCache !== null) return this.stateCache;
    const raw = await PluginKVStore.get<Partial<SyncState>>(SYNC_PLUGIN_ID, STATE_KEY);
    this.stateCache = sanitizeState(raw);
    return this.stateCache;
  }

  private async saveState(patch: Partial<SyncState>): Promise<void> {
    const current = await this.loadState();
    const next: SyncState = {
      lastPushedSeq: patch.lastPushedSeq !== undefined ? patch.lastPushedSeq : current.lastPushedSeq,
      appliedFiles:
        patch.appliedFiles !== undefined ? pruneAppliedFiles(patch.appliedFiles) : current.appliedFiles,
      lastSyncAt: patch.lastSyncAt !== undefined ? patch.lastSyncAt : current.lastSyncAt,
      lastResult: patch.lastResult !== undefined ? patch.lastResult : current.lastResult,
    };
    this.stateCache = next;
    await PluginKVStore.set(SYNC_PLUGIN_ID, STATE_KEY, next);
  }
}

// ==========================================================
// 9. 包内去重 / 过滤 / 文案
// ==========================================================

export function shouldSyncRecord(record: TansyncRecord): boolean {
  if (record.tableName !== 'plugin_kv') return true;
  const payload = asRecord(record.payload);
  if (!payload) return false;
  const pluginId = readString(payload, 'pluginId');
  const key = readString(payload, 'key');
  return !!pluginId && !!key && !isLocalSetting(pluginId, key) &&
    record.recordId === pluginId + '::' + key;
}

function rowToRecord(row: SyncOpLogRow): TansyncRecord | null {
  if (!isSyncTableName(row.table_name)) return null;
  const payload = parseJsonValue<unknown>(row.payload_json);
  if (payload === null) return null;
  return {
    tableName: row.table_name,
    recordId: row.record_id,
    payload,
    isDeleted: row.is_deleted === 1,
    deviceId: row.device_id,
    updatedAt: row.updated_at,
  };
}

function dedupeRows(rows: readonly SyncOpLogRow[]): TansyncRecord[] {
  return dedupeRecords(
    rows
      .map((row) => rowToRecord(row))
      .filter((record): record is TansyncRecord => record !== null && shouldSyncRecord(record))
  );
}

/** 同一 (表, 主键) 按语义规则去重合并（与入库层完全一致，绝不因时间戳较新丢失有效事实） */
export function dedupeRecords(records: readonly TansyncRecord[]): TansyncRecord[] {
  const map = new Map<string, TansyncRecord>();
  for (const record of records) {
    if (!shouldSyncRecord(record)) continue;
    const key = record.tableName + '::' + record.recordId;
    const previous = map.get(key);
    if (previous === undefined) {
      map.set(key, record);
      continue;
    }
    if (record.tableName === 'plugin_kv' && record.recordId === HOME_PROGRESS_PLUGIN_ID + '::' + HOME_PROGRESS_KEY &&
        !record.isDeleted && !previous.isDeleted) {
      const recent = record.updatedAt >= previous.updatedAt ? record : previous;
      const value = mergeHomeRevealedProgressSnapshot(asRecord(previous.payload)?.value, asRecord(record.payload)?.value);
      map.set(key, { ...recent, payload: { ...asRecord(recent.payload), value } });
      continue;
    }
    if (record.tableName === 'plugin_kv' && record.recordId === STARRED_WORDS_PLUGIN_ID + '::' + STARRED_WORDS_KEY &&
        !record.isDeleted && !previous.isDeleted) {
      const recent = record.updatedAt >= previous.updatedAt ? record : previous;
      const value = mergeStarredWordsSnapshot(asRecord(previous.payload)?.value, asRecord(record.payload)?.value);
      map.set(key, { ...recent, payload: { ...asRecord(recent.payload), value } });
      continue;
    }
    if (record.tableName === 'plugin_kv' && record.recordId === ROUND_DISMISSED_PLUGIN_ID + '::' + ROUND_DISMISSED_KEY &&
        !record.isDeleted && !previous.isDeleted) {
      const recent = record.updatedAt >= previous.updatedAt ? record : previous;
      const value = mergeRoundDismissedSnapshot(asRecord(previous.payload)?.value, asRecord(record.payload)?.value);
      map.set(key, { ...recent, payload: { ...asRecord(recent.payload), value } });
      continue;
    }
    if (record.tableName === 'plugin_kv' && record.recordId === QUIZ_HISTORY_PLUGIN_ID + '::' + QUIZ_HISTORY_KEY &&
        !record.isDeleted && !previous.isDeleted) {
      const recent = record.updatedAt >= previous.updatedAt ? record : previous;
      const value = mergeQuizHistorySnapshot(asRecord(previous.payload)?.value, asRecord(record.payload)?.value);
      map.set(key, { ...recent, payload: { ...asRecord(recent.payload), value } });
      continue;
    }
    if (
      record.tableName === 'plugin_kv' &&
      record.recordId.startsWith(PLAN_V2_PLUGIN_ID + '::' + PLAN_V2_PREFIX) &&
      !record.isDeleted &&
      !previous.isDeleted
    ) {
      const recent = record.updatedAt >= previous.updatedAt ? record : previous;
      const planKey = record.recordId.slice((PLAN_V2_PLUGIN_ID + '::').length);
      const value = mergePlanV2ValueByKey(
        planKey,
        asRecord(previous.payload)?.value,
        asRecord(record.payload)?.value
      );
      map.set(key, { ...recent, payload: { ...asRecord(recent.payload), value } });
      continue;
    }
    if (record.tableName === 'word_progress' && !record.isDeleted && !previous.isDeleted) {
      const prevPayload = asRecord(previous.payload);
      const currPayload = asRecord(record.payload);
      if (prevPayload !== null && currPayload !== null) {
        const studyCurrWins =
          record.updatedAt > previous.updatedAt ||
          (record.updatedAt === previous.updatedAt && record.deviceId > previous.deviceId);
        const baseRec = studyCurrWins ? record : previous;
        const basePayload = studyCurrWins ? currPayload : prevPayload;

        const prevColor = coerceColorTag(readString(prevPayload, 'colorTag'));
        const currColor = coerceColorTag(readString(currPayload, 'colorTag'));
        const prevUnfam = extractIncomingUnfamiliarState(prevPayload, previous.updatedAt, prevColor);
        const currUnfam = extractIncomingUnfamiliarState(currPayload, record.updatedAt, currColor);

        const unfamCurrWins = shouldIncomingUnfamiliarWin(
          currUnfam,
          readString(currPayload, 'deviceId') ?? record.deviceId,
          prevUnfam.count,
          prevUnfam.updatedAt,
          readString(prevPayload, 'deviceId') ?? previous.deviceId
        );
        const chosenUnfam = unfamCurrWins ? currUnfam : prevUnfam;

        let mergedColor = coerceColorTag(readString(basePayload, 'colorTag'));
        let mergedCount = chosenUnfam.count;
        let mergedUnfamTs = chosenUnfam.updatedAt;
        const mergedPayload: Record<string, unknown> = { ...basePayload };

        if (mergedColor === 'mastered_green') {
          if (mergedCount > 0 && mergedUnfamTs > baseRec.updatedAt) {
            mergedColor = 'unfamiliar_red';
          } else {
            mergedCount = 0;
            mergedUnfamTs = Math.max(mergedUnfamTs, baseRec.updatedAt);
            mergedPayload.inVocabNotebook = false;
            mergedPayload.nextReviewDate = null;
          }
        } else if (mergedColor === 'unlearned' && mergedCount > 0) {
          mergedColor = 'unfamiliar_red';
        }

        mergedPayload.colorTag = mergedColor;
        if (chosenUnfam.hasExplicitValue || mergedColor === 'mastered_green') {
          mergedPayload.unfamiliarCount = mergedCount;
          mergedPayload.unfamiliarUpdatedAt = mergedUnfamTs;
        }
        map.set(key, { ...baseRec, payload: mergedPayload });
        continue;
      }
    }
    if (
      record.updatedAt > previous.updatedAt ||
      (record.updatedAt === previous.updatedAt && record.deviceId > previous.deviceId)
    ) {
      map.set(key, record);
    }
  }
  const result = Array.from(map.values());
  result.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
    return TABLE_ORDER[a.tableName] - TABLE_ORDER[b.tableName];
  });
  return result;
}

function buildResultMessage(
  pushed: number,
  uploadedFiles: number,
  pulledFiles: number,
  pulledRecords: number,
  merge: MergeStats
): string {
  const parts: string[] = [];
  if (pushed > 0) {
    parts.push('上传 ' + String(pushed) + ' 条增量（' + String(uploadedFiles) + ' 个包）');
  } else {
    parts.push('本机没有新改动');
  }
  if (pulledFiles > 0) {
    parts.push(
      '拉取 ' +
        String(pulledFiles) +
        ' 个增量包 / ' +
        String(pulledRecords) +
        ' 条记录，合并生效 ' +
        String(merge.applied) +
        ' 条（新增 ' +
        String(merge.created) +
        ' · 更新 ' +
        String(merge.updated) +
        ' · 删除 ' +
        String(merge.deleted) +
        '）'
    );
  } else {
    parts.push('云端暂无其他设备的新增量包');
  }
  if (merge.skipped > 0) {
    parts.push('按 LWW 跳过 ' + String(merge.skipped) + ' 条旧记录');
  }
  if (pushed === 0 && pulledFiles === 0) {
    return '两台设备已是最新，无需合并。';
  }
  return parts.join('；') + '。';
}

function fileStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    String(date.getFullYear()) +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    '_' +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds()) +
    '_' +
    pad(date.getMilliseconds(), 3)
  );
}

/** 全局单例：设置页、插件 onInit、事件监听统一使用 */
export const webDavSyncEngine = new WebDavSyncEngine();

export default webDavSyncEngine;
