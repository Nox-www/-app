/**
 * 工单 #12 · 文件 ⑥  ——  src/core/sync/index.ts
 * --------------------------------------------------------
 * 同步内核统一出口（其它模块只从这里 import，别直接摸内部文件）。
 */

export {
  WebDavSyncEngine,
  webDavSyncEngine,
  SyncError,
  DEFAULT_WEBDAV_CONFIG,
  DEFAULT_REMOTE_DIR,
  SYNC_PLUGIN_ID,
  base64Encode,
  normalizeBaseUrl,
  normalizeRemoteDir,
  parsePackage,
  parsePropfind,
  sanitizeConfig,
} from './WebDavSyncEngine';

export type {
  MergeStats,
  RemoteFile,
  SyncErrorCode,
  SyncResult,
  SyncRunSummary,
  SyncState,
  SyncTableName,
  SyncTrigger,
  TansyncPackage,
  TansyncRecord,
  WebDavConfig,
} from './WebDavSyncEngine';

export { webDavSyncEngine as default } from './WebDavSyncEngine';
