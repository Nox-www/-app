/**
 * app/(tabs)/profile.tsx
 * --------------------------------------------------------
 * 图3 个人中心页（严格按用户确认项 A2）：
 *   - 顶栏：< 返回首界面 | 右上 ✨ 一键切换深/浅主题 + ⚙️ 进入图11设置页
 *   - 居中极简头像与昵称 `~`
 *   - 清爽四宫格（彻底移除炭币、装备解锁、客服）：
 *       1. 我的内容（进图12）
 *       2. 明日额外加词（快捷弹窗批量加词）
 *       3. AI 口语陪练（进 AI 外教）
 *       4. 百宝箱（收纳词书管理、PDF 导出、Miraa 阅读器、Skill 入口）
 *   - 底部：同步数据：上次时间 🔄（点击一键同步）
 */

import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';
import { useSyncSettingsStore } from '@features/ext-sync-settings/syncStore';

function formatRelativeSync(ts: number): string {
  if (!ts || ts <= 0) return '尚未同步';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}天前`;
}

export default function PersonalCenterScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const toggleLightDarkTheme = useAppStore((s) => s.toggleLightDarkTheme);
  const tomorrowExtraCount = useAppStore((s) => s.tomorrowExtraCount);
  const addExtraWordsForTomorrow = useAppStore((s) => s.addExtraWordsForTomorrow);

  const syncHydrate = useSyncSettingsStore((s) => s.hydrate);
  const syncNow = useSyncSettingsStore((s) => s.syncNow);
  const lastSyncAt = useSyncSettingsStore((s) => s.lastSyncAt);
  const syncBusy = useSyncSettingsStore((s) => s.busy);
  const syncSaved = useSyncSettingsStore((s) => s.saved);

  const [extraModalOpen, setExtraModalOpen] = useState(false);
  const [extraDraft, setExtraDraft] = useState('');
  const [toolboxOpen, setToolboxOpen] = useState(false);

  useEffect(() => {
    void syncHydrate();
  }, [syncHydrate]);

  const handleAddExtra = async () => {
    const added = await addExtraWordsForTomorrow(extraDraft);
    if (added <= 0) {
      Alert.alert('未识别到有效英文单词', '支持单个输入或换行/逗号批量粘贴英文单词。');
      return;
    }
    setExtraDraft('');
    setExtraModalOpen(false);
    Alert.alert('已加入明日额外待背池', `成功添加 ${added} 个单词，不受每日固定配额限制。`);
  };

  const handleSyncPress = async () => {
    if (!syncSaved.enabled || !syncSaved.baseUrl.trim()) {
      router.push('/settings');
      return;
    }
    await syncNow();
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* 顶栏：< 返回 | 右上 切换主题 + 进入设置（纯线条图标） */}
      <View style={styles.topBar}>
        <Pressable
          style={styles.iconBtn}
          hitSlop={8}
          onPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace('/');
            }
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>

        <View style={styles.topRightIcons}>
          <Pressable style={styles.iconBtn} hitSlop={8} onPress={toggleLightDarkTheme}>
            <LineIcon
              name={theme.mode === 'dark' ? 'sun' : 'moon'}
              size={20}
              color={theme.accent}
            />
          </Pressable>
          <Pressable
            style={styles.iconBtn}
            hitSlop={8}
            onPress={() => router.push('/settings')}
          >
            <LineIcon name="settings" size={20} color={theme.textPrimary} />
          </Pressable>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollBody}>
        {/* 居中极简头像与昵称 */}
        <View style={styles.avatarSection}>
          <View
            style={[
              styles.avatarCircle,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <LineIcon name="book-open" size={30} color={theme.accent} />
          </View>
          <Text style={[styles.nickname, { color: theme.textPrimary }]}>炭语精听</Text>
        </View>

        {/* 清爽四宫格（纯线条图标 + 柔和薄荷绿/淡黄圆角色块） */}
        <View style={styles.grid}>
          <Pressable
            style={({ pressed }) => [
              styles.gridCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => router.push('/my-content')}
          >
            <View style={[styles.gridIconBox, { backgroundColor: theme.accentSoft }]}>
              <LineIcon name="file-text" size={22} color={theme.accent} />
            </View>
            <Text style={[styles.gridTitle, { color: theme.textPrimary }]}>我的内容</Text>
            <Text style={[styles.gridSub, { color: theme.textSecondary }]}>
              {tomorrowExtraCount > 0
                ? `含明日额外 ${tomorrowExtraCount} 词`
                : '已学 · 待学 · 明日额外词'}
            </Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.gridCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() =>
              router.push({
                pathname: '/plugin/[route]',
                params: { route: 'ai-tutor' },
              })
            }
          >
            <View style={[styles.gridIconBox, { backgroundColor: theme.highlightYellow }]}>
              <LineIcon name="mic" size={22} color={theme.highlightYellowText} />
            </View>
            <Text style={[styles.gridTitle, { color: theme.textPrimary }]}>对讲口语陪练</Text>
            <Text style={[styles.gridSub, { color: theme.textSecondary }]}>
              开口跟读 · 真声纠音对话
            </Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.gridCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => router.push('/skill-viewer')}
          >
            <View style={[styles.gridIconBox, { backgroundColor: theme.sunken }]}>
              <LineIcon name="code" size={22} color={theme.accent} />
            </View>
            <Text style={[styles.gridTitle, { color: theme.textPrimary }]}>AI Skill 原文</Text>
            <Text style={[styles.gridSub, { color: theme.textSecondary }]}>导出给外部语音 AI</Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.gridCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => setToolboxOpen(true)}
          >
            <View style={[styles.gridIconBox, { backgroundColor: theme.accentSoft }]}>
              <LineIcon name="grid" size={22} color={theme.accent} />
            </View>
            <Text style={[styles.gridTitle, { color: theme.textPrimary }]}>百宝箱</Text>
            <Text style={[styles.gridSub, { color: theme.textSecondary }]}>词书导入 · 插件工具</Text>
          </Pressable>
        </View>
      </ScrollView>

      {/* 底部：同步数据状态栏 */}
      <Pressable
        style={styles.syncFooter}
        onPress={() => void handleSyncPress()}
        disabled={syncBusy === 'sync'}
      >
        {syncBusy === 'sync' ? (
          <ActivityIndicator size="small" color={theme.accent} />
        ) : (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <LineIcon name="refresh-cw" size={13} color={theme.textSecondary} />
            <Text style={[styles.syncText, { color: theme.textSecondary }]}>
              同步数据：{formatRelativeSync(lastSyncAt)}
            </Text>
          </View>
        )}
      </Pressable>

      {/* 明日额外加词弹窗 */}
      <Modal
        visible={extraModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setExtraModalOpen(false)}
      >
        <Pressable style={styles.overlay} onPress={() => setExtraModalOpen(false)}>
          <Pressable
            style={[styles.dialog, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
            onPress={() => undefined}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 6 }}>
              <LineIcon name="plus-circle" size={17} color={theme.accent} />
              <Text style={[styles.dialogTitle, { color: theme.textPrimary, marginBottom: 0 }]}>
                加入明日额外待背词池
              </Text>
            </View>
            <Text style={[styles.dialogHint, { color: theme.textSecondary }]}>
              直接输入或粘贴多个英文单词（空格、换行或逗号隔开），自动去重并排入明日计划。
            </Text>
            <TextInput
              value={extraDraft}
              onChangeText={setExtraDraft}
              multiline
              placeholder="例如：ephemeral, ubiquitous, pragmatic"
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.input,
                {
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />
            <View style={styles.dialogRow}>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.sunken }]}
                onPress={() => setExtraModalOpen(false)}
              >
                <Text style={{ color: theme.textSecondary }}>取消</Text>
              </Pressable>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.accent }]}
                onPress={() => void handleAddExtra()}
              >
                <Text style={{ color: theme.onAccent, fontWeight: '600' }}>加入明日计划</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 百宝箱弹窗 */}
      <Modal
        visible={toolboxOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setToolboxOpen(false)}
      >
        <Pressable style={styles.sheetOverlay} onPress={() => setToolboxOpen(false)}>
          <Pressable
            style={[styles.sheetCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
            onPress={() => undefined}
          >
            <Text style={[styles.dialogTitle, { color: theme.textPrimary }]}>百宝箱</Text>
            {(
              [
                { icon: 'book', label: '词书导入与学习计划', action: () => router.push('/(tabs)/books') },
                {
                  icon: 'printer',
                  label: '导出双栏词表 PDF',
                  action: () =>
                    router.push({ pathname: '/plugin/[route]', params: { route: 'pdf-export' } }),
                },
                {
                  icon: 'headphones',
                  label: 'Miraa 全媒介精听阅读',
                  action: () =>
                    router.push({ pathname: '/plugin/[route]', params: { route: 'miraa' } }),
                },
                {
                  icon: 'code',
                  label: '查看 / 导出外部 AI Skill 原文',
                  action: () => router.push('/skill-viewer'),
                },
              ] as const
            ).map((item) => (
              <Pressable
                key={item.label}
                style={[styles.toolRow, { backgroundColor: theme.sunken }]}
                onPress={() => {
                  setToolboxOpen(false);
                  item.action();
                }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <LineIcon name={item.icon} size={17} color={theme.accent} />
                  <Text style={{ color: theme.textPrimary, fontSize: 15, fontWeight: '500' }}>
                    {item.label}
                  </Text>
                </View>
                <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
              </Pressable>
            ))}
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: 10,
  },
  iconBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backGlyph: {
    fontSize: 30,
    lineHeight: 32,
  },
  topRightIcons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  topRightGlyph: {
    fontSize: 21,
  },
  scrollBody: {
    flexGrow: 1,
    paddingHorizontal: spacing.lg,
    paddingTop: 18,
  },
  avatarSection: {
    alignItems: 'center',
    marginBottom: 36,
  },
  avatarCircle: {
    width: 82,
    height: 82,
    borderRadius: 41,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarEmoji: {
    fontSize: 34,
  },
  nickname: {
    marginTop: 12,
    fontSize: 18,
    fontWeight: '600',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 12,
  },
  gridCard: {
    width: '48%',
    minHeight: 144,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.md,
  },
  gridIconBox: {
    width: 52,
    height: 52,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  gridIcon: {
    fontSize: 24,
  },
  gridTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  gridSub: {
    marginTop: 4,
    fontSize: 11,
  },
  syncFooter: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 18,
  },
  syncText: {
    fontSize: fontSize.small,
  },
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  sheetOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 20,
    paddingBottom: 32,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  dialog: {
    width: '100%',
    maxWidth: 400,
    borderRadius: radius.lg,
    padding: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dialogTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 10,
  },
  dialogHint: {
    fontSize: 12,
    lineHeight: 18,
    marginBottom: 12,
  },
  input: {
    minHeight: 86,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 14,
    textAlignVertical: 'top',
  },
  dialogRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 14,
  },
  dialogBtn: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radius.md,
  },
  toolRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: radius.md,
    marginBottom: 10,
  },
});
