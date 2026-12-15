/**
 * src/core/components/UserCenterSection.tsx
 * --------------------------------------------------------
 * 设置页最底行「个人中心」仓库面板：
 *   - 汇总全部个人数据（已学/词本/熟词/自定义词书/API Key/Skill 档案）
 *   - Skill 自动同步上传云服务器开关 + 云接口地址配置 + 一键立即上传
 *   - 「清除数据」按钮（弹窗显式可选是否同时清除 API Key，默认保留 API Key）
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  clearUserCenterData,
  getUserCenterSummary,
  loadCachedLinkedDevices,
  loadLocalDeviceProfile,
  saveLocalDeviceProfile,
  saveSkillCloudConfig,
  type LinkedDeviceRecord,
  type LocalDeviceProfile,
  type UserCenterSummary,
} from '@core/database/userCenterRepository';
import { webDavSyncEngine } from '@core/sync/WebDavSyncEngine';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { radius } from '@core/theme/theme';
import { hapticSelection, hapticSuccess, parroAlert } from '@core/ui';
import {
  ensureAiCoachSettingsLoaded,
  exportSkillNow,
  loadAiCoachSettings,
  useAiCoachSettingsStore,
} from '@features/ext-ai-coach';

import { LineIcon } from './LineIcon';

export function UserCenterSection() {
  const theme = useAppTheme();
  const refreshToday = useAppStore((s) => s.refreshToday);
  const refreshTomorrowExtraCount = useAppStore((s) => s.refreshTomorrowExtraCount);
  const hydrateUserContent = useUserContentStore((s) => s.hydrate);

  const [summary, setSummary] = useState<UserCenterSummary | null>(null);
  const [deviceProfile, setDeviceProfile] = useState<LocalDeviceProfile | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState('');
  const [deviceNameDraft, setDeviceNameDraft] = useState('');
  const [linkedDevices, setLinkedDevices] = useState<LinkedDeviceRecord[]>([]);
  const [refreshingDevices, setRefreshingDevices] = useState(false);

  const [endpointDraft, setEndpointDraft] = useState('');
  const [tokenDraft, setTokenDraft] = useState('');
  const [syncingSkill, setSyncingSkill] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [alsoClearApiKey, setAlsoClearApiKey] = useState(false);
  const [clearing, setClearing] = useState(false);

  const loadSummary = useCallback(async () => {
    const [data, profile, cachedDevices] = await Promise.all([
      getUserCenterSummary(),
      loadLocalDeviceProfile(),
      loadCachedLinkedDevices(),
    ]);
    setSummary(data);
    setEndpointDraft(data.cloudConfig.customEndpointUrl);
    setTokenDraft(data.cloudConfig.customBearerToken);
    setDeviceProfile(profile);
    setNicknameDraft(profile.userNickname);
    setDeviceNameDraft(profile.deviceName);
    setLinkedDevices(cachedDevices);
  }, []);

  const handleSaveDeviceProfile = async () => {
    hapticSelection();
    const updated = await saveLocalDeviceProfile({
      userNickname: nicknameDraft,
      deviceName: deviceNameDraft,
    });
    setDeviceProfile(updated);
    setNicknameDraft(updated.userNickname);
    setDeviceNameDraft(updated.deviceName);
    setStatusNote('设备名称与昵称已保存，下次网盘同步自动更新到关联设备列表');
  };

  const handleRefreshLinkedDevices = async () => {
    if (refreshingDevices) return;
    hapticSelection();
    setRefreshingDevices(true);
    setStatusNote('正在从 WebDAV 网盘同步已关联设备列表…');
    try {
      await saveLocalDeviceProfile({
        userNickname: nicknameDraft,
        deviceName: deviceNameDraft,
      });
      const devices = await webDavSyncEngine.refreshLinkedDevices();
      setLinkedDevices(devices);
      hapticSuccess();
      setStatusNote(`已同步网盘设备列表，共 ${devices.length} 台关联设备`);
    } catch (err: unknown) {
      setStatusNote(err instanceof Error ? err.message : '刷新设备列表失败');
    } finally {
      setRefreshingDevices(false);
    }
  };

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const handleToggleAutoSync = async (nextVal: boolean) => {
    hapticSelection();
    const updated = await saveSkillCloudConfig({ autoSyncToCloud: nextVal });
    setSummary((prev) => (prev ? { ...prev, cloudConfig: updated } : prev));
    setStatusNote(nextVal ? '已开启额外的自定义云上传' : '已关闭自定义云上传，不影响 WebDAV');
  };

  const handleSaveCloudEndpoint = async () => {
    hapticSelection();
    const updated = await saveSkillCloudConfig({
      customEndpointUrl: endpointDraft,
      customBearerToken: tokenDraft,
    });
    setSummary((prev) => (prev ? { ...prev, cloudConfig: updated } : prev));
    setStatusNote('云服务器地址已保存到个人中心仓库');
  };

  const handleSyncSkillNow = async () => {
    if (syncingSkill) return;
    setSyncingSkill(true);
    setStatusNote('正在生成并同步 Skill 到云服务器…');
    try {
      await saveSkillCloudConfig({
        customEndpointUrl: endpointDraft,
        customBearerToken: tokenDraft,
      });
      const meta = await exportSkillNow({ trigger: 'manual' });
      await loadSummary();
      if (meta?.synced) hapticSuccess();
      setStatusNote(meta?.syncStatus ?? 'Skill 未上传');
    } catch (err: unknown) {
      setStatusNote('同步失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSyncingSkill(false);
    }
  };

  const handleConfirmClear = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      await clearUserCenterData({ clearApiKey: alsoClearApiKey });
      if (alsoClearApiKey) {
        useAiCoachSettingsStore.setState({ loaded: false });
        await ensureAiCoachSettingsLoaded();
        await loadAiCoachSettings();
      }
      await hydrateUserContent();
      await Promise.all([refreshToday(), refreshTomorrowExtraCount(), loadSummary()]);
      setClearModalOpen(false);
      setAlsoClearApiKey(false);
      hapticSuccess();
      parroAlert(
        '数据已清除',
        alsoClearApiKey
          ? '已清空个人中心学习记录、自定义词书与 API Key（内置词库已保留）。'
          : '已清空个人中心学习记录与自定义词书，你的 API Key 已安全保留。'
      );
    } catch (err: unknown) {
      parroAlert('清除失败', err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  return (
    <View style={styles.wrap}>
      {/* 仓库概览 */}
      <View style={[styles.summaryGrid, { backgroundColor: theme.sunken }]}>
        <View style={styles.statCell}>
          <Text style={[styles.statNum, { color: theme.accent }]}>
            {summary?.learnedWords ?? 0}
          </Text>
          <Text style={[styles.statLabel, { color: theme.textSecondary }]}>已学单词</Text>
        </View>
        <View style={styles.statCell}>
          <Text style={[styles.statNum, { color: theme.accent }]}>
            {summary?.notebookWords ?? 0}
          </Text>
          <Text style={[styles.statLabel, { color: theme.textSecondary }]}>词本生词</Text>
        </View>
        <View style={styles.statCell}>
          <Text style={[styles.statNum, { color: theme.accent }]}>
            {summary?.customBooks ?? 0}
          </Text>
          <Text style={[styles.statLabel, { color: theme.textSecondary }]}>自定义词书</Text>
        </View>
      </View>

      {/* 本机身份与同网盘关联设备列表 */}
      <View style={[styles.metaCard, { backgroundColor: theme.sunken, gap: 8 }]}>
        <View style={styles.metaRow}>
          <Text style={[styles.fieldTitle, { color: theme.textPrimary }]}>
            本机身份与关联设备
          </Text>
          <Pressable
            disabled={refreshingDevices}
            onPress={() => void handleRefreshLinkedDevices()}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
          >
            <LineIcon name="refresh-cw" size={12} color={theme.accent} />
            <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>
              {refreshingDevices ? '刷新中…' : '刷新设备'}
            </Text>
          </Pressable>
        </View>
        <Text style={{ color: theme.textTertiary, fontSize: 11, lineHeight: 16 }}>
          多台设备配置同一个 WebDAV 网盘目录即自动归属同一用户（本机 ID：
          {deviceProfile ? deviceProfile.deviceId.slice(0, 8) : '…'}）
        </Text>

        <View style={{ flexDirection: 'row', gap: 8 }}>
          <TextInput
            value={nicknameDraft}
            onChangeText={setNicknameDraft}
            placeholder="用户昵称"
            placeholderTextColor={theme.textTertiary}
            style={[
              styles.input,
              {
                flex: 1,
                backgroundColor: theme.card,
                color: theme.textPrimary,
                borderColor: theme.cardBorder,
              },
            ]}
          />
          <TextInput
            value={deviceNameDraft}
            onChangeText={setDeviceNameDraft}
            placeholder="本机名称（如 主力手机）"
            placeholderTextColor={theme.textTertiary}
            style={[
              styles.input,
              {
                flex: 1.2,
                backgroundColor: theme.card,
                color: theme.textPrimary,
                borderColor: theme.cardBorder,
              },
            ]}
          />
          <Pressable
            onPress={() => void handleSaveDeviceProfile()}
            style={{
              paddingHorizontal: 12,
              borderRadius: radius.md,
              backgroundColor: theme.mint,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Text style={{ color: theme.onMint, fontSize: 12, fontWeight: '700' }}>保存</Text>
          </Pressable>
        </View>

        {linkedDevices.length > 0 ? (
          <View style={{ gap: 6, marginTop: 2 }}>
            {linkedDevices.map((dev) => {
              const isSelf = dev.deviceId === deviceProfile?.deviceId;
              const platformLabel =
                dev.platform === 'android' ? 'Android' : dev.platform === 'ios' ? 'iOS' : 'Web';
              const syncDate =
                dev.lastSyncAt > 0
                  ? new Date(dev.lastSyncAt).toLocaleString('zh-CN', {
                      month: 'numeric',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : '未同步';
              return (
                <View
                  key={dev.deviceId}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    paddingHorizontal: 10,
                    paddingVertical: 7,
                    borderRadius: radius.sm,
                    backgroundColor: theme.card,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: isSelf ? theme.accent : theme.cardBorder,
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text style={{ color: theme.textPrimary, fontSize: 12.5, fontWeight: '700' }}>
                        {dev.deviceName}
                      </Text>
                      {isSelf ? (
                        <View
                          style={{
                            paddingHorizontal: 5,
                            paddingVertical: 1,
                            borderRadius: 999,
                            backgroundColor: theme.mint,
                          }}
                        >
                          <Text style={{ color: theme.onMint, fontSize: 10, fontWeight: '700' }}>
                            本机
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 1 }}>
                      {dev.userNickname} · {platformLabel} · v{dev.appVersion}
                    </Text>
                  </View>
                  <Text style={{ color: theme.textSecondary, fontSize: 11 }}>{syncDate}</Text>
                </View>
              );
            })}
          </View>
        ) : (
          <Text style={{ color: theme.textTertiary, fontSize: 11 }}>
            当前仅显示本机（{deviceProfile?.deviceName ?? '本机'}）；配置 WebDAV 同步一次后即可列出全部同账号设备。
          </Text>
        )}
      </View>

      {/* API Key 与 Skill 状态 */}
      <View style={[styles.metaCard, { backgroundColor: theme.sunken }]}>
        <View style={styles.metaRow}>
          <Text style={[styles.metaKey, { color: theme.textSecondary }]}>API Key 仓库</Text>
          <Text style={[styles.metaVal, { color: theme.textPrimary }]} numberOfLines={1}>
            {summary?.hasApiKey
              ? `${summary.apiProvider} · ${summary.apiKeyMasked}`
              : '未配置（可在上方 AI 中心填写）'}
          </Text>
        </View>
        <View style={styles.metaRow}>
          <Text style={[styles.metaKey, { color: theme.textSecondary }]}>自定义云上传</Text>
          <Text style={[styles.metaVal, { color: theme.textPrimary }]} numberOfLines={1}>
            {summary?.cloudConfig.lastUploadStatus ?? '尚未上传'}
          </Text>
        </View>
      </View>

      {/* Skill 自动上传云服务器设置 */}
      <View style={styles.switchRow}>
        <View style={{ flex: 1, marginRight: 10 }}>
          <Text style={[styles.fieldTitle, { color: theme.textPrimary }]}>
            额外上传 Skill 到自定义云
          </Text>
          <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
            已启用坚果云 WebDAV 时，Skill 会直接上传至网盘同步目录下的 vocab-memory-coach/，无需填写下方地址。此开关只控制额外的自定义云。
          </Text>
        </View>
        <Switch
          value={summary?.cloudConfig.autoSyncToCloud ?? true}
          onValueChange={(v) => void handleToggleAutoSync(v)}
          trackColor={{ false: theme.sunken, true: theme.mint }}
          thumbColor={theme.card}
        />
      </View>

      <TextInput
        value={endpointDraft}
        onChangeText={setEndpointDraft}
        placeholder="自定义云服务器接收地址（可选，如 https://your-server/api/skill）"
        placeholderTextColor={theme.textTertiary}
        autoCapitalize="none"
        autoCorrect={false}
        style={[
          styles.input,
          { backgroundColor: theme.sunken, color: theme.textPrimary, borderColor: theme.cardBorder },
        ]}
      />
      <TextInput
        value={tokenDraft}
        onChangeText={setTokenDraft}
        placeholder="云服务器 Bearer Token（可选）"
        placeholderTextColor={theme.textTertiary}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        style={[
          styles.input,
          { backgroundColor: theme.sunken, color: theme.textPrimary, borderColor: theme.cardBorder },
        ]}
      />

      <View style={styles.actionRow}>
        <Pressable
          style={[styles.secondaryBtn, { backgroundColor: theme.sunken }]}
          onPress={() => void handleSaveCloudEndpoint()}
        >
          <Text style={{ color: theme.textPrimary, fontSize: 12, fontWeight: '600' }}>保存云地址</Text>
        </Pressable>
        <Pressable
          style={[styles.primaryBtn, { backgroundColor: theme.mint }]}
          disabled={syncingSkill}
          onPress={() => void handleSyncSkillNow()}
        >
          {syncingSkill ? (
            <ActivityIndicator size="small" color={theme.onMint} />
          ) : (
            <LineIcon name="upload-cloud" size={14} color={theme.onMint} />
          )}
          <Text style={{ color: theme.onMint, fontSize: 12, fontWeight: '700' }}>
            {syncingSkill ? '上传中…' : '立即同步 Skill'}
          </Text>
        </Pressable>
      </View>

      {statusNote ? (
        <Text style={{ color: theme.accent, fontSize: 12, marginTop: 2 }}>{statusNote}</Text>
      ) : null}

      {/* 清除数据危险区 */}
      <Pressable
        style={[
          styles.dangerBtn,
          {
            backgroundColor: theme.semantic.pink.bg,
            borderColor: theme.semantic.pink.border,
          },
        ]}
        onPress={() => {
          hapticSelection();
          setAlsoClearApiKey(false);
          setClearModalOpen(true);
        }}
      >
        <LineIcon name="trash-2" size={15} color={theme.semantic.pink.fg} />
        <Text style={{ color: theme.semantic.pink.fg, fontSize: 13, fontWeight: '700' }}>
          清除个人数据
        </Text>
      </Pressable>

      {/* 清除数据确认弹窗（显式可选是否清除 API Key） */}
      <Modal
        visible={clearModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setClearModalOpen(false)}
      >
        <Pressable style={styles.modalBackdrop} onPress={() => setClearModalOpen(false)}>
          <Pressable
            style={[
              styles.modalCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => undefined}
          >
            <Text style={[styles.modalTitle, { color: theme.textPrimary }]}>确认清除个人中心数据？</Text>
            <Text style={[styles.modalDesc, { color: theme.textSecondary }]}>
              将清空学习进度、词本、熟知词、收藏夹、自定义词书与 AI 缓存（内置 10,963 词库不会被删除）。
            </Text>

            <Pressable
              style={[
                styles.apiToggleRow,
                { backgroundColor: theme.sunken, borderColor: theme.cardBorder },
              ]}
              onPress={() => {
                hapticSelection();
                setAlsoClearApiKey((v) => !v);
              }}
            >
              <View style={{ flex: 1, marginRight: 10 }}>
                <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '600' }}>
                  同时清除已保存的 API Key
                </Text>
                <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                  {alsoClearApiKey ? '将连同模型 API Key 一并移除' : '默认保留 API Key，清除后无需重填'}
                </Text>
              </View>
              <Switch
                value={alsoClearApiKey}
                onValueChange={setAlsoClearApiKey}
                trackColor={{ false: theme.cardBorder, true: theme.semantic.pink.fg }}
                thumbColor={theme.card}
              />
            </Pressable>

            <View style={styles.modalActions}>
              <Pressable
                style={[styles.modalBtn, { backgroundColor: theme.sunken }]}
                onPress={() => setClearModalOpen(false)}
              >
                <Text style={{ color: theme.textSecondary, fontWeight: '600', fontSize: 13 }}>
                  取消
                </Text>
              </Pressable>
              <Pressable
                style={[styles.modalBtn, { backgroundColor: theme.semantic.pink.fg }]}
                disabled={clearing}
                onPress={() => void handleConfirmClear()}
              >
                <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }}>
                  {clearing ? '清除中…' : '确定清除'}
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: 10,
  },
  summaryGrid: {
    flexDirection: 'row',
    borderRadius: radius.md,
    paddingVertical: 10,
    paddingHorizontal: 8,
  },
  statCell: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
  },
  statNum: {
    fontSize: 18,
    fontWeight: '800',
  },
  statLabel: {
    fontSize: 11,
  },
  metaCard: {
    borderRadius: radius.md,
    padding: 10,
    gap: 6,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  metaKey: {
    fontSize: 12,
    fontWeight: '600',
  },
  metaVal: {
    flex: 1,
    fontSize: 12,
    textAlign: 'right',
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 2,
  },
  fieldTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  input: {
    height: 38,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    fontSize: 12,
  },
  actionRow: {
    flexDirection: 'row',
    gap: 8,
  },
  secondaryBtn: {
    flex: 1,
    height: 36,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtn: {
    flex: 1.3,
    height: 36,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  dangerBtn: {
    marginTop: 4,
    height: 40,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(18, 24, 30, 0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 22,
  },
  modalCard: {
    width: '100%',
    maxWidth: 380,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 12,
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  modalDesc: {
    fontSize: 13,
    lineHeight: 20,
  },
  apiToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 4,
  },
  modalBtn: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: radius.pill,
  },
});
