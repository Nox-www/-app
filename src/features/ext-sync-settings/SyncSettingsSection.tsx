/**
 * 工单 #12 · 文件 ④  ——  src/features/ext-sync-settings/SyncSettingsSection.tsx
 * --------------------------------------------------------
 * 设置页「双机同步」面板（挂载点：settings.section 插槽，零侵入主程序）。
 *
 * 三块内容：
 *   1. WebDAV 连接：服务商快捷预设 + 地址 / 账号 / 应用密码 / 远程目录
 *   2. 同步策略：总开关、背完自动同步、自动清理旧增量包、立即同步
 *   3. 离线互传：导出 / 导入 .tansync（OPPO 互传 · 蓝牙 · 微信文件传输助手）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import { LineIcon } from '@core/components/LineIcon';
import { parroAlert, parroConfirm } from '@core/ui';

import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import type { WebDavConfig } from '@core/sync/WebDavSyncEngine';

import {
  DEFAULT_PRESET_ID,
  WEBDAV_PRESETS,
  findPreset,
  type WebDavPreset,
  type WebDavPresetId,
} from './presets';
import { useSyncSettingsStore, type SyncBusy } from './syncStore';

const BUSY_LABEL: Record<SyncBusy, string> = {
  idle: '',
  hydrate: '读取本机配置…',
  save: '保存中…',
  test: '正在连接 WebDAV…',
  sync: '正在双向同步…',
  export: '正在打包 .tansync…',
  import: '正在导入并按时间戳合并…',
  reset: '正在重置同步游标…',
};

function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '从未同步';
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    String(date.getMonth() + 1) +
    '月' +
    pad(date.getDate()) +
    '日 ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  );
}

function shortenDeviceId(deviceId: string): string {
  if (deviceId.length <= 18) return deviceId.length > 0 ? deviceId : '初始化中…';
  return deviceId.slice(0, 10) + '…' + deviceId.slice(-6);
}

export function SyncSettingsSection() {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const draft = useSyncSettingsStore((state) => state.draft);
  const saved = useSyncSettingsStore((state) => state.saved);
  const deviceId = useSyncSettingsStore((state) => state.deviceId);
  const pendingCount = useSyncSettingsStore((state) => state.pendingCount);
  const lastSyncAt = useSyncSettingsStore((state) => state.lastSyncAt);
  const lastMessage = useSyncSettingsStore((state) => state.lastMessage);
  const mediaProgress = useSyncSettingsStore((state) => state.mediaProgress);
  const errorMessage = useSyncSettingsStore((state) => state.errorMessage);
  const ready = useSyncSettingsStore((state) => state.ready);
  const busy = useSyncSettingsStore((state) => state.busy);

  const hydrate = useSyncSettingsStore((state) => state.hydrate);
  const patchDraft = useSyncSettingsStore((state) => state.patchDraft);
  const save = useSyncSettingsStore((state) => state.save);
  const testConnection = useSyncSettingsStore((state) => state.testConnection);
  const syncNow = useSyncSettingsStore((state) => state.syncNow);
  const exportFile = useSyncSettingsStore((state) => state.exportFile);
  const importFile = useSyncSettingsStore((state) => state.importFile);
  const resetCursor = useSyncSettingsStore((state) => state.resetCursor);

  const [presetId, setPresetId] = useState<WebDavPresetId>(DEFAULT_PRESET_ID);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [syncLocked, setSyncLocked] = useState<boolean>(
    () => saved.baseUrl.trim().length > 0 || saved.password.trim().length > 0
  );
  const hasInitSyncLockRef = useRef(false);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  useEffect(() => {
    if (!ready || hasInitSyncLockRef.current) return;
    hasInitSyncLockRef.current = true;
    setSyncLocked(saved.baseUrl.trim().length > 0 || saved.password.trim().length > 0);
  }, [ready, saved.baseUrl, saved.password]);

  const preset = findPreset(presetId);
  const disabled = busy !== 'idle';
  const inputLocked = disabled || syncLocked;

  const confirmDestructive = useCallback(async (title: string, msg: string): Promise<boolean> => {
    return parroConfirm({
      title,
      message: msg,
      confirmText: '确认继续',
      cancelText: '取消',
      destructive: true,
    });
  }, []);

  const handleSafeSave = useCallback(async () => {
    if (syncLocked) return;
    const hadCreds = saved.baseUrl.trim().length > 0 || saved.password.trim().length > 0;
    const willEraseCreds =
      hadCreds && (draft.baseUrl.trim().length === 0 || draft.password.trim().length === 0);
    if (willEraseCreds) {
      const ok = await confirmDestructive(
        '防误删确认',
        '当前网盘地址或应用密码为空，保存将会清空已存配置。确定要继续吗？'
      );
      if (!ok) return;
    }
    await save();
    if (draft.baseUrl.trim().length > 0 || draft.password.trim().length > 0) {
      setSyncLocked(true);
    }
  }, [confirmDestructive, draft.baseUrl, draft.password, save, saved.baseUrl, saved.password, syncLocked]);

  const handleSafeResetCursor = useCallback(async () => {
    if (syncLocked) {
      parroAlert('已锁定防误删', '网盘配置当前已锁定防误删，如需重置同步游标请先点击右上角「解锁」。');
      return;
    }
    const ok = await confirmDestructive(
      '确认重置同步游标？',
      '重置后将重新从云盘拉取全部历史增量包并按时间戳合并，确定继续吗？'
    );
    if (!ok) return;
    await resetCursor();
  }, [confirmDestructive, resetCursor, syncLocked]);

  const applyPreset = useCallback(
    (target: WebDavPreset) => {
      setPresetId(target.id);
      const patch: Partial<WebDavConfig> = { remoteDir: target.remoteDir };
      if (target.baseUrl !== undefined) patch.baseUrl = target.baseUrl;
      patchDraft(patch);
    },
    [patchDraft]
  );

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.headerText}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Text style={styles.cardTitle}>双机同步 · WebDAV</Text>
            <Pressable
              onPress={() => setSyncLocked((v) => !v)}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 999,
                backgroundColor: syncLocked ? theme.semantic.mintGreen.bg : theme.semantic.lemon.bg,
              }}
            >
              <LineIcon
                name={syncLocked ? 'key' : 'edit-3'}
                size={12}
                color={syncLocked ? theme.semantic.mintGreen.fg : theme.semantic.lemon.fg}
              />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: '700',
                  color: syncLocked ? theme.semantic.mintGreen.fg : theme.semantic.lemon.fg,
                }}
              >
                {syncLocked ? '已防误删锁定 · 解锁' : '编辑中 · 锁定'}
              </Text>
            </Pressable>
          </View>
          <Text style={styles.cardDesc}>
            多台设备共用一个云盘目录，按每条记录的更新时间「最后写入优先」合并，进度一条不丢。
          </Text>
        </View>
        <Switch
          value={draft.enabled}
          disabled={syncLocked}
          onValueChange={(value) => {
            patchDraft({ enabled: value });
          }}
          trackColor={{ false: theme.sunken, true: theme.accent }}
          thumbColor={theme.card}
        />
      </View>

      <View style={styles.chipRow}>
        {WEBDAV_PRESETS.map((item) => {
          const active = item.id === presetId;
          return (
            <Pressable
              key={item.id}
              disabled={inputLocked}
              onPress={() => {
                applyPreset(item);
              }}
              style={[
                styles.chip,
                active
                  ? { backgroundColor: theme.accentSoft, borderColor: theme.accent }
                  : { backgroundColor: theme.sunken, borderColor: 'transparent' },
                syncLocked ? { opacity: 0.65 } : null,
              ]}
            >
              <Text
                style={[styles.chipText, { color: active ? theme.accent : theme.textSecondary }]}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={styles.fieldLabel}>服务器地址</Text>
      <TextInput
        value={draft.baseUrl}
        onChangeText={(value) => {
          patchDraft({ baseUrl: value });
        }}
        placeholder="https://dav.jianguoyun.com/dav/"
        placeholderTextColor={theme.textTertiary}
        editable={!inputLocked}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        keyboardType="url"
        style={[styles.input, syncLocked ? { opacity: 0.72 } : null]}
      />

      <Text style={styles.fieldLabel}>账号</Text>
      <TextInput
        value={draft.username}
        onChangeText={(value) => {
          patchDraft({ username: value });
        }}
        placeholder={preset.accountPlaceholder}
        placeholderTextColor={theme.textTertiary}
        editable={!inputLocked}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        style={[styles.input, syncLocked ? { opacity: 0.72 } : null]}
      />

      <Text style={styles.fieldLabel}>应用密码</Text>
      <View style={styles.passwordRow}>
        <TextInput
          value={draft.password}
          onChangeText={(value) => {
            patchDraft({ password: value });
          }}
          placeholder="坚果云请填「应用密码」，不是登录密码"
          placeholderTextColor={theme.textTertiary}
          editable={!inputLocked}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          secureTextEntry={!passwordVisible}
          style={[styles.input, styles.passwordInput, syncLocked ? { opacity: 0.72 } : null]}
        />
        <Pressable
          onPress={() => {
            setPasswordVisible((previous) => !previous);
          }}
          style={styles.eyeButton}
        >
          <Text style={[styles.eyeText, { color: theme.accent }]}>
            {passwordVisible ? '隐藏' : '显示'}
          </Text>
        </Pressable>
      </View>

      <Text style={styles.fieldLabel}>远程目录</Text>
      <TextInput
        value={draft.remoteDir}
        onChangeText={(value) => {
          patchDraft({ remoteDir: value });
        }}
        placeholder="TanMiraaSync"
        placeholderTextColor={theme.textTertiary}
        editable={!inputLocked}
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        style={[styles.input, syncLocked ? { opacity: 0.72 } : null]}
      />

      <Text style={styles.hintText}>{preset.hint}</Text>

      {Platform.OS !== 'web' && (
        <View style={styles.switchRow}>
          <View style={styles.switchText}>
            <Text style={styles.rowTitle}>同步精听音视频</Text>
            <Text style={styles.rowHint}>
              手动同步时传输全部导入的音视频原件，会占用网盘空间和流量。两端开启后，先在有原件的设备点「立即同步两台设备」，完成后再同步另一台。建议使用 Wi-Fi。
            </Text>
          </View>
          <Switch
            value={draft.syncMedia}
            disabled={disabled}
            onValueChange={syncMedia => patchDraft({ syncMedia })}
            trackColor={{ false: theme.sunken, true: theme.accent }}
            thumbColor={theme.card}
          />
        </View>
      )}

      <View style={styles.switchRow}>
        <View style={styles.switchText}>
          <Text style={styles.rowTitle}>背完一轮自动同步</Text>
          <Text style={styles.rowHint}>背词页发出 session:finished 后静默上传 / 拉取，无需手动点。</Text>
        </View>
        <Switch
          value={draft.autoSyncOnSessionFinish}
          onValueChange={(value) => {
            patchDraft({ autoSyncOnSessionFinish: value });
          }}
          trackColor={{ false: theme.sunken, true: theme.accent }}
          thumbColor={theme.card}
        />
      </View>

      <View style={styles.switchRow}>
        <View style={styles.switchText}>
          <Text style={styles.rowTitle}>自动清理旧增量包</Text>
          <Text style={styles.rowHint}>
            只删除「本机已合并」且超过 {draft.remoteRetentionDays} 天的包，对方未读的绝不动。
          </Text>
        </View>
        <Switch
          value={draft.autoCleanupRemote}
          onValueChange={(value) => {
            patchDraft({ autoCleanupRemote: value });
          }}
          trackColor={{ false: theme.sunken, true: theme.accent }}
          thumbColor={theme.card}
        />
      </View>

      <View style={styles.buttonRow}>
        <Pressable
          onPress={() => {
            void handleSafeSave();
          }}
          disabled={inputLocked}
          style={[
            styles.button,
            styles.outlineButton,
            inputLocked ? styles.buttonDisabled : null,
          ]}
        >
          <Text style={styles.outlineButtonText}>
            {syncLocked ? '已锁定（点上方解锁）' : '保存设置'}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => {
            void testConnection();
          }}
          disabled={disabled}
          style={[
            styles.button,
            styles.outlineButton,
            disabled ? styles.buttonDisabled : null,
          ]}
        >
          <Text style={styles.outlineButtonText}>测试连接</Text>
        </Pressable>
      </View>

      <Pressable
        onPress={() => {
          void syncNow();
        }}
        disabled={disabled}
        style={[
          styles.primaryButton,
          { backgroundColor: disabled ? theme.sunken : theme.accent },
        ]}
      >
        <Text
          style={[
            styles.primaryButtonText,
            { color: disabled ? theme.textTertiary : theme.onAccent },
          ]}
        >
          {busy === 'sync' ? '同步中…' : '立即同步两台设备'}
        </Text>
      </Pressable>

      <View style={styles.statusBox}>
        <View style={styles.statusRow}>
          <Text style={styles.statusLabel}>本机设备</Text>
          <Text style={styles.statusValue}>{shortenDeviceId(deviceId)}</Text>
        </View>
        <View style={styles.statusRow}>
          <Text style={styles.statusLabel}>待上传增量</Text>
          <Text style={styles.statusValue}>{String(pendingCount)} 条</Text>
        </View>
        <View style={styles.statusRow}>
          <Text style={styles.statusLabel}>上次同步</Text>
          <Text style={styles.statusValue}>{formatDateTime(lastSyncAt)}</Text>
        </View>
      </View>

      {busy !== 'idle' ? (
        <View style={styles.busyRow}>
          <ActivityIndicator color={theme.accent} />
          <Text style={styles.busyText}>{busy === 'sync' && mediaProgress ? mediaProgress : BUSY_LABEL[busy]}</Text>
        </View>
      ) : null}

      {errorMessage !== null ? (
        <Text style={[styles.messageText, { color: theme.danger }]}>{errorMessage}</Text>
      ) : null}

      {errorMessage === null && lastMessage.length > 0 ? (
        <Text style={[styles.messageText, { color: theme.textSecondary }]}>{lastMessage}</Text>
      ) : null}

      {!ready && busy === 'idle' ? (
        <Text style={[styles.messageText, { color: theme.textTertiary }]}>
          配置尚未读取成功，退出设置页再进入会自动重试。
        </Text>
      ) : null}

      <View style={styles.divider} />

      <Text style={styles.sectionTitle}>📦 没网也能同步：.tansync 离线互传</Text>
      <Text style={styles.cardDesc}>
        导出后用 OPPO 互传 / 蓝牙 / 微信「文件传输助手」发给另一台手机，在那台点导入即可。
        导入走完全相同的 LWW 合并规则，旧的记录不会覆盖新的。
      </Text>

      <View style={styles.buttonRow}>
        <Pressable
          onPress={() => {
            void exportFile();
          }}
          disabled={disabled}
          style={[
            styles.button,
            styles.outlineButton,
            disabled ? styles.buttonDisabled : null,
          ]}
        >
          <Text style={styles.outlineButtonText}>导出 .tansync</Text>
        </Pressable>
        <Pressable
          onPress={() => {
            void importFile();
          }}
          disabled={disabled}
          style={[
            styles.button,
            styles.outlineButton,
            disabled ? styles.buttonDisabled : null,
          ]}
        >
          <Text style={styles.outlineButtonText}>导入 .tansync</Text>
        </Pressable>
      </View>

      <Text style={styles.footnote}>
        {saved.enabled ? '同步已启用' : '同步未启用'} · 密码仅存本机 plugin_kv，永不随同步包上传
      </Text>

      <Pressable
        onPress={() => {
          void handleSafeResetCursor();
        }}
        disabled={disabled}
      >
        <Text style={styles.linkText}>云盘被清空过？点此重置同步游标，重新拉取全部增量包</Text>
      </Pressable>
    </View>
  );
}

// ==========================================================
// 样式
// ==========================================================

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    card: {
      padding: spacing.lg,
      borderRadius: radius.lg,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      marginTop: spacing.lg,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
    },
    headerText: { flex: 1, marginRight: spacing.md },
    cardTitle: { color: theme.textPrimary, fontSize: fontSize.subhead, fontWeight: '700' },
    cardDesc: {
      color: theme.textSecondary,
      fontSize: fontSize.caption,
      lineHeight: 18,
      marginTop: spacing.xs,
    },
    chipRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      marginTop: spacing.md,
    },
    chip: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs + 2,
      borderRadius: radius.pill,
      borderWidth: 1,
      marginRight: spacing.sm,
      marginBottom: spacing.sm,
    },
    chipText: { fontSize: fontSize.small, fontWeight: '600' },
    fieldLabel: {
      color: theme.textSecondary,
      fontSize: fontSize.caption,
      marginTop: spacing.sm,
      marginBottom: spacing.xs,
    },
    input: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      backgroundColor: theme.sunken,
      borderRadius: radius.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      color: theme.textPrimary,
      fontSize: fontSize.body,
      minHeight: 42,
    },
    passwordRow: { flexDirection: 'row', alignItems: 'center' },
    passwordInput: { flex: 1 },
    eyeButton: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
    eyeText: { fontSize: fontSize.small, fontWeight: '600' },
    hintText: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      lineHeight: 17,
      marginTop: spacing.sm,
    },
    switchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: spacing.md,
    },
    switchText: { flex: 1, marginRight: spacing.md },
    rowTitle: { color: theme.textPrimary, fontSize: fontSize.body },
    rowHint: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      lineHeight: 16,
      marginTop: 2,
    },
    buttonRow: { flexDirection: 'row', marginTop: spacing.md },
    button: {
      flex: 1,
      borderRadius: radius.md,
      paddingVertical: spacing.sm + 2,
      alignItems: 'center',
      justifyContent: 'center',
      marginRight: spacing.sm,
    },
    outlineButton: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      backgroundColor: theme.sunken,
    },
    outlineButtonText: { color: theme.textPrimary, fontSize: fontSize.small, fontWeight: '600' },
    buttonDisabled: { opacity: 0.45 },
    primaryButton: {
      borderRadius: radius.md,
      paddingVertical: spacing.md,
      alignItems: 'center',
      justifyContent: 'center',
      marginTop: spacing.sm,
    },
    primaryButtonText: { fontSize: fontSize.body, fontWeight: '700' },
    statusBox: {
      backgroundColor: theme.sunken,
      borderRadius: radius.md,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      marginTop: spacing.md,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 3,
    },
    statusLabel: { color: theme.textTertiary, fontSize: fontSize.caption },
    statusValue: { color: theme.textSecondary, fontSize: fontSize.caption, fontWeight: '600' },
    busyRow: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.md },
    busyText: { color: theme.textSecondary, fontSize: fontSize.caption, marginLeft: spacing.sm },
    messageText: { fontSize: fontSize.caption, lineHeight: 18, marginTop: spacing.md },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.divider,
      marginVertical: spacing.lg,
    },
    sectionTitle: { color: theme.textPrimary, fontSize: fontSize.body, fontWeight: '700' },
    footnote: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      marginTop: spacing.md,
    },
    linkText: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      textDecorationLine: 'underline',
      marginTop: spacing.md,
    },
  });
}

export default SyncSettingsSection;
