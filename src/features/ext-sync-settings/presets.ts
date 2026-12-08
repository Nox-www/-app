/**
 * 工单 #12 · 文件 ②  ——  src/features/ext-sync-settings/presets.ts
 * --------------------------------------------------------
 * 三家主流 WebDAV 服务的填表向导（只是"填表提示"，同步内核完全服务商无关）。
 *
 * 注意：只有坚果云的地址是全网统一的，可以直接一键填入；
 * Nextcloud / Alist 的地址里带着用户自己的域名与用户名，硬填反而会把人带偏，
 * 所以这两种只切换提示文案与账号占位符，不覆盖用户已输入的地址。
 */

export type WebDavPresetId = 'jianguoyun' | 'nextcloud' | 'alist';

export interface WebDavPreset {
  id: WebDavPresetId;
  label: string;
  /** 固定地址（仅坚果云有）；为空表示需要用户自己填 */
  baseUrl?: string;
  /** 建议的远程目录 */
  remoteDir: string;
  /** 账号输入框的占位符 */
  accountPlaceholder: string;
  /** 这个服务商最容易踩的坑 */
  hint: string;
}

export const WEBDAV_PRESETS: readonly WebDavPreset[] = [
  {
    id: 'jianguoyun',
    label: '坚果云',
    baseUrl: 'https://dav.jianguoyun.com/dav/',
    remoteDir: 'TanMiraaSync',
    accountPlaceholder: '坚果云注册邮箱',
    hint:
      '坚果云：网页版 → 账户信息 → 安全选项 → 添加应用密码。这里必须填「应用密码」，用登录密码会一直 401。免费版每月 1GB 上传流量，增量包很小，够用。',
  },
  {
    id: 'nextcloud',
    label: 'Nextcloud',
    remoteDir: 'TanMiraaSync',
    accountPlaceholder: 'Nextcloud 用户名',
    hint:
      'Nextcloud：地址必须带到用户根目录，形如 https://你的域名/remote.php/dav/files/你的用户名/ 。只填域名会 404。',
  },
  {
    id: 'alist',
    label: 'Alist',
    remoteDir: 'TanMiraaSync',
    accountPlaceholder: 'Alist 用户名（游客可留空）',
    hint:
      'Alist：地址形如 http://192.168.1.10:5244/dav/ 。局域网 http 地址在部分安卓版本会被明文流量策略拦截，连不上就换成 https 或反向代理域名。',
  },
] as const;

export const DEFAULT_PRESET_ID: WebDavPresetId = 'jianguoyun';

export function findPreset(id: WebDavPresetId): WebDavPreset {
  const found = WEBDAV_PRESETS.find((preset) => preset.id === id);
  return found !== undefined ? found : WEBDAV_PRESETS[0];
}
