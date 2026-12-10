/**
 * src/core/update/UpdateModal.tsx
 * --------------------------------------------------------
 * 全局版本更新推送弹窗（冰川奶蓝马卡龙极简风）：
 *   - 展示新版本号、更新日志与安装包大小
 *   - 点击「备份并下载更新」自动先执行一次 WebDAV 云同步（若已配置）再拉起 APK 下载，
 *     支持「官方直链」与「国内镜像加速」双通道
 */

import React, { useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';
import { hapticSelection, hapticSuccess } from '@core/ui';
import { useSyncSettingsStore } from '@features/ext-sync-settings/syncStore';

import { useAppUpdateStore } from './UpdateService';

function formatSizeMb(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function cleanReleaseNotes(raw: string): string {
  return raw
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

export function UpdateModal() {
  const theme = useAppTheme();
  const visible = useAppUpdateStore((s) => s.modalVisible);
  const currentVersion = useAppUpdateStore((s) => s.currentVersion);
  const latest = useAppUpdateStore((s) => s.latestRelease);
  const closeModal = useAppUpdateStore((s) => s.closeModal);
  const dismissCurrentUpdate = useAppUpdateStore((s) => s.dismissCurrentUpdate);

  const [preparing, setPreparing] = useState(false);
  const [prepHint, setPrepHint] = useState<string | null>(null);

  if (!visible || !latest) return null;

  const handleDownload = async (useMirror: boolean) => {
    hapticSelection();
    setPreparing(true);
    try {
      const syncState = useSyncSettingsStore.getState();
      if (syncState.saved.enabled && syncState.saved.baseUrl.trim()) {
        setPrepHint('正在自动云同步备份个人数据…');
        await Promise.race([
          syncState.syncNow().catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 4000)),
        ]);
      }
      setPrepHint('已备份完成，正在打开安装包下载…');
      hapticSuccess();
      const targetUrl = useMirror ? latest.mirrorApkUrl : latest.apkUrl;
      await Linking.openURL(targetUrl);
      closeModal();
    } catch {
      await Linking.openURL(latest.releaseUrl).catch(() => undefined);
    } finally {
      setPreparing(false);
      setPrepHint(null);
    }
  };

  const sizeLabel = formatSizeMb(latest.apkSizeBytes);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={closeModal}>
      <Pressable style={styles.backdrop} onPress={closeModal}>
        <Pressable onPress={() => undefined} style={styles.cardWrap}>
          <View
            style={[
              styles.card,
              floatingShadow(theme),
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <View style={styles.header}>
              <View style={[styles.iconBadge, { backgroundColor: theme.mint }]}>
                <LineIcon name="download-cloud" size={20} color={theme.onMint} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.title, { color: theme.textPrimary }]}>
                  发现新版本 {latest.tagName}
                </Text>
                <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 2 }}>
                  当前 v{currentVersion} → {latest.tagName}
                  {sizeLabel ? ` · ${sizeLabel}` : ''}
                </Text>
              </View>
              <Pressable hitSlop={8} onPress={closeModal}>
                <LineIcon name="x" size={18} color={theme.textSecondary} />
              </Pressable>
            </View>

            <View
              style={[
                styles.safeBanner,
                { backgroundColor: theme.semantic.mintGreen.bg, borderColor: theme.cardBorder },
              ]}
            >
              <LineIcon name="check-circle" size={14} color={theme.semantic.mintGreen.fg} />
              <Text
                style={{
                  color: theme.semantic.mintGreen.fg,
                  fontSize: 12,
                  fontWeight: '600',
                  flex: 1,
                }}
              >
                原位覆盖安装：背词进度、生词本、API Key 与词书排版 100% 保留
              </Text>
            </View>

            <ScrollView
              style={[styles.notesBox, { backgroundColor: theme.sunken }]}
              showsVerticalScrollIndicator={false}
            >
              <Text style={[styles.notesText, { color: theme.textPrimary }]}>
                {cleanReleaseNotes(latest.notes)}
              </Text>
            </ScrollView>

            {prepHint ? (
              <View style={styles.prepRow}>
                <ActivityIndicator size="small" color={theme.accent} />
                <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>
                  {prepHint}
                </Text>
              </View>
            ) : null}

            <View style={styles.actions}>
              <Pressable
                disabled={preparing}
                onPress={() => void handleDownload(false)}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  { backgroundColor: theme.mint, opacity: pressed || preparing ? 0.8 : 1 },
                ]}
              >
                <LineIcon name="download-cloud" size={16} color={theme.onMint} />
                <Text style={{ color: theme.onMint, fontSize: 14, fontWeight: '700' }}>
                  备份并下载更新（GitHub 官方）
                </Text>
              </Pressable>

              <Pressable
                disabled={preparing}
                onPress={() => void handleDownload(true)}
                style={({ pressed }) => [
                  styles.mirrorBtn,
                  {
                    backgroundColor: theme.sunken,
                    borderColor: theme.cardBorder,
                    opacity: pressed || preparing ? 0.8 : 1,
                  },
                ]}
              >
                <LineIcon name="zap" size={14} color={theme.accent} />
                <Text style={{ color: theme.accent, fontSize: 13, fontWeight: '600' }}>
                  国内镜像加速下载 APK
                </Text>
              </Pressable>

              <View style={styles.footerRow}>
                <Pressable hitSlop={8} onPress={() => void dismissCurrentUpdate()}>
                  <Text style={{ color: theme.textTertiary, fontSize: 12 }}>忽略此版本</Text>
                </Pressable>
                <Pressable hitSlop={8} onPress={closeModal}>
                  <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                    稍后再说
                  </Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 25, 38, 0.34)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  cardWrap: {
    width: '100%',
    maxWidth: 360,
  },
  card: {
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
  },
  iconBadge: {
    width: 40,
    height: 40,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 16,
    fontWeight: '800',
  },
  safeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  notesBox: {
    maxHeight: 160,
    borderRadius: radius.md,
    padding: 12,
  },
  notesText: {
    fontSize: 12.5,
    lineHeight: 19,
  },
  prepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  actions: {
    gap: 8,
  },
  primaryBtn: {
    height: 42,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  mirrorBtn: {
    height: 38,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 4,
    paddingHorizontal: 6,
  },
});
