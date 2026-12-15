import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import type { SQLiteDatabase } from 'expo-sqlite';
import type { MediaEpisode } from '../contracts/types';

export const STUDIO_PLUGIN = 'ext-miraa-studio';
const CHUNK = 8 * 1024 * 1024;
const mediaPath = /\/miraa_studio\/media\/(media_[a-z0-9_-]{1,110}\.[a-z0-9]{1,16})$/i;

// Only app-generated basenames can cross devices. Never read arbitrary paths supplied by a peer.
export function localStudioFile(uri: string): File | null {
  if (Platform.OS === 'web' || typeof uri !== 'string' || !uri.startsWith('file://')) return null;
  const name = mediaPath.exec(uri)?.[1];
  if (!name) return null;
  const dir = new Directory(Paths.document, 'miraa_studio', 'media');
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return new File(dir, name);
}

export function isMissingStudioMedia(uri: string): boolean {
  if (Platform.OS === 'web' || !uri || /^https?:/i.test(uri)) return false;
  const file = localStudioFile(uri);
  return !file?.exists || !file.size;
}

// The index is a materialized view. Rebuild it from surviving records, not the latest
// device's (possibly stale) episode_index. SQLite projects only the small summary fields.
export async function refreshStudioIndex(db: SQLiteDatabase): Promise<string[]> {
  const rows = await db.getAllAsync<{
    id: string; title: string; sourceType: string; mediaType: string;
    uri: string; cueCount: number; durationMs: number; createdAt: number; updatedAt: number;
  }>(`SELECT substr(key,4) AS id, json_extract(json_value, '$.title') AS title,
    coalesce(json_extract(json_value, '$.sourceType'),'plain_text') AS sourceType,
    json_extract(json_value, '$.mediaType') AS mediaType,
    json_extract(json_value, '$.localUriOrUrl') AS uri,
    json_array_length(json_value, '$.cues') AS cueCount,
    json_extract(json_value, '$.durationMs') AS durationMs,
    json_extract(json_value, '$.createdAt') AS createdAt, updated_at AS updatedAt
    FROM plugin_kv WHERE plugin_id=? AND key LIKE 'ep:%' AND json_valid(json_value)
    ORDER BY updated_at DESC`, [STUDIO_PLUGIN]);
  const summaries = rows.map(({uri, ...row}) => ({...row, hasMedia: !!uri}));
  await db.runAsync(
    'INSERT OR REPLACE INTO plugin_kv(plugin_id,key,json_value,updated_at) VALUES (?,?,?,?)',
    [STUDIO_PLUGIN,'episode_index',JSON.stringify(summaries), Date.now()]
  );
  return rows.map(r => r.uri).filter(Boolean);
}

// Only merge matching VAD timelines. Explicit SRT, edited and pasted tracks remain LWW.
export function mergedStudioEpisode(latest: MediaEpisode, previous?: MediaEpisode): MediaEpisode {
  if (!latest || typeof latest.localUriOrUrl !== 'string') return latest;
  const file = localStudioFile(latest.localUriOrUrl);
  if (!file) return latest;
  const ep = {...latest, localUriOrUrl: file.uri};
  if (!previous?.cues?.length || !Array.isArray(ep.cues)
    || localStudioFile(previous.localUriOrUrl)?.name !== file.name) return ep;
  const all = [...previous.cues, ...ep.cues];
  if (!all.every(c => /^vad_\d+_/.test(c.id))) return ep;
  const bySegment = new Map<number, typeof all[number]>();
  for (const cue of all) {
    const key = Number(cue.id.split('_')[1]);
    const other = bySegment.get(key);
    if (other && (other.startMs !== cue.startMs || other.endMs !== cue.endMs)) return ep;
    bySegment.set(key, other && other.enText === cue.enText && !cue.zhText
      ? {...cue, zhText: other.zhText} : cue);
  }
  ep.cues = Array.from(bySegment.values()).sort((a,b) => a.startMs - b.startMs)
    .map((c,index) => ({ ...c, index }));
  const total = ep.subtitleProgress?.total ?? previous.subtitleProgress?.total;
  if (total && ep.cues.length > latest.cues.length) {
    const missing = Math.max(0, total - ep.cues.length);
    ep.subtitleProgress = { total, done: ep.cues.length, failed: missing,
      message: missing ? '同步后还有 ' + missing + ' 段待补齐' : '字幕已同步' };
  }
  return ep;
}

export interface MediaRemote {
  prepare(): Promise<void>;
  manifest(name: string): Promise<string | null>;
  publish(name: string, body: string): Promise<void>;
  existingParts(hash: string): Promise<Map<string, number>>;
  read(path: string): Promise<ArrayBuffer>;
  write(path: string, data: ArrayBuffer): Promise<void>;
}

interface Manifest {
  size: number;
  sha256: string;
  chunkBytes: number;
}

function parseManifest(raw: string): Manifest {
  const m = JSON.parse(raw) as Manifest;
  if (!m || !Number.isSafeInteger(m.size) || m.size <= 0 || m.chunkBytes !== CHUNK
    || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error('网盘媒体清单损坏，未覆盖本地文件');
  return m;
}

type Report = (action: string, bytes: number, total: number) => void;

async function upload(remote: MediaRemote, file: File, size: number, sha256: string, report: Report) {
  const parts = await remote.existingParts(sha256);
  const handle = file.open(FileMode.ReadOnly);
  try {
    for (let start = 0; start < size; start += CHUNK) {
      const length = Math.min(CHUNK, size - start);
      const name = start + '.part';
      report('上传', start, size);
      if (parts.get(name) === length) continue;
      handle.offset = start;
      const data = await handle.readBytes(length);
      if (data.byteLength !== length) throw new Error('无法完整读取本机音视频');
      await remote.write(sha256 + '/' + name, data.buffer.slice(data.byteOffset, data.byteOffset + length));
    }
  } finally {
    handle.close();
  }
  // The manifest is the commit point: peers never read unfinished uploads.
  await remote.publish(file.name, JSON.stringify({size, sha256, chunkBytes: CHUNK}));
}

async function download(remote: MediaRemote, file: File, m: Manifest, report: Report) {
  const tmp = new File(Paths.cache, 'parro_sync_' + m.sha256 + '.partial');
  if (tmp.exists && tmp.size > m.size) tmp.delete();
  if (!tmp.exists) tmp.create();
  if (m.size - tmp.size > Paths.availableDiskSpace) throw new Error('本机存储空间不足');
  const handle = tmp.open(FileMode.ReadWrite);
  try {
    const startAt = tmp.size === m.size ? m.size : Math.floor(tmp.size / CHUNK) * CHUNK;
    handle.offset = startAt;
    for (let start = startAt; start < m.size; start += CHUNK) {
      report('下载', start, m.size);
      const bytes = await remote.read(m.sha256 + '/' + start + '.part');
      if (bytes.byteLength !== Math.min(CHUNK, m.size - start)) throw new Error('媒体分片长度异常');
      await handle.writeBytes(new Uint8Array(bytes));
    }
  } finally {
    handle.close();
  }
  if (tmp.size !== m.size || await tmp.digest('SHA-256') !== m.sha256) {
    tmp.delete();
    throw new Error('媒体文件校验失败，未替换原件');
  }
  if (file.exists && file.size) throw new Error('本地已关联音视频，跳过覆盖');
  if (file.exists) file.delete();
  await tmp.move(file);
}

export async function syncStudioMedia(
  remote: MediaRemote, uris: string[], progress?: (message: string) => void
): Promise<string> {
  if (Platform.OS === 'web' || !uris.length) return '';
  const files = new Map<string, File>();
  for (const uri of uris) {
    const file = localStudioFile(uri);
    if (file) files.set(file.name, file);
  }
  if (!files.size) return '';
  await remote.prepare();
  let uploaded = 0, downloaded = 0, waiting = 0, index = 0, conflicts = 0;
  for (const file of files.values()) {
    index++;
    const report: Report = (action, bytes, total) =>
      progress?.(`精听 ${index}/${files.size} · ${action} ${Math.floor(bytes / total * 100)}%`);
    progress?.(`检查精听音视频 ${index}/${files.size}`);
    const raw = await remote.manifest(file.name);
    const manifest = raw === null ? null : parseManifest(raw);
    if (file.exists && file.size > 0) {
      const size = file.size;
      const hash = await file.digest('SHA-256');
      if (!manifest) {
        await upload(remote, file, size, hash, report);
        uploaded++;
      } else if (size !== manifest.size || hash !== manifest.sha256) conflicts++;
    } else if (manifest) {
      await download(remote, file, manifest, report);
      downloaded++;
    } else waiting++;
  }
  return ' 精听原件上传 ' + uploaded + ' 个，下载 ' + downloaded + ' 个。'
    + (waiting ? `${waiting} 个待上传，请先同步有原件的设备。` : '')
    + (conflicts ? `${conflicts} 个同名文件内容不同，已保留两端原件。` : '');
}
