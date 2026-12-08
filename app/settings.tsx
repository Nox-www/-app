/**
 * app/settings.tsx
 * --------------------------------------------------------
 * 图11 精简设置页（彻底移除账号管理、退出登录及全部冗余商业条目）：
 *   学习设置：单词发音 / 更换词书 / 同步学习数据
 *   内容设置：一键还原导入释义
 *   应用设置：外观主题（炭炭深邃黑 / 纯净极简白 / 跟随系统） / 字体大小 / 学习提醒（软件消息提醒）
 *   其他扩展：AI 接口配置 / skill 入口（查看原文 + 右上角一键导出）
 */

import React, { useEffect, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { listWordBooks } from '@core/database/repositories';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import {
  fontSize,
  radius,
  spacing,
  type FontScaleMode,
  type ThemeMode,
} from '@core/theme/theme';
import { AiCoachSettingsSection } from '@features/ext-ai-coach/AiCoachSettingsSection';
import { SyncSettingsSection } from '@features/ext-sync-settings/SyncSettingsSection';

const THEME_LABELS: Record<ThemeMode, string> = {
  light: '米白薄荷绿',
  dark: '深森夜读黑',
  system: '跟随系统',
};

const FONT_LABELS: Record<FontScaleMode, string> = {
  small: '偏小',
  normal: '标准',
  large: '偏大',
};

export default function SettingsScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const settings = useAppStore((s) => s.settings);
  const setAccent = useAppStore((s) => s.setAccent);
  const setThemeMode = useAppStore((s) => s.setThemeMode);
  const setFontScale = useAppStore((s) => s.setFontScale);
  const setReminder = useAppStore((s) => s.setReminder);
  const resetAllCustomMeanings = useUserContentStore((s) => s.resetAllCustomMeanings);
  const customCount = Object.keys(useUserContentStore((s) => s.customMeanings)).length;

  const [activeBookTitle, setActiveBookTitle] = useState('默认词书');
  const [syncExpanded, setSyncExpanded] = useState(false);
  const [aiExpanded, setAiExpanded] = useState(false);

  useEffect(() => {
    void listWordBooks().then((books) => {
      const matched = books.find((b) => b.id === settings.activeBookId) ?? books[0];
      if (matched) setActiveBookTitle(matched.title);
    });
  }, [settings.activeBookId]);

  const cycleTheme = () => {
    const order: ThemeMode[] = ['dark', 'light', 'system'];
    const next = order[(order.indexOf(settings.themeMode) + 1) % order.length];
    setThemeMode(next);
  };

  const cycleFontScale = () => {
    const order: FontScaleMode[] = ['small', 'normal', 'large'];
    const next = order[(order.indexOf(settings.fontScale) + 1) % order.length];
    setFontScale(next);
  };

  const handleResetMeanings = () => {
    if (customCount === 0) {
      Alert.alert('无需还原', '当前没有自定义修改过的单词释义。');
      return;
    }
    Alert.alert(
      '一键还原导入释义',
      `确定清空已自定义编辑的 ${customCount} 条单词释义，全部恢复为词书原始释义吗？`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '确定还原',
          style: 'destructive',
          onPress: () => {
            void resetAllCustomMeanings();
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* 顶栏 */}
      <View style={[styles.header, { borderBottomColor: theme.divider }]}>
        <Pressable
          style={styles.backBtn}
          hitSlop={8}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/(tabs)/profile');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>设置</Text>
        <View style={styles.backBtn} />
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {/* 学习设置 */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>学习设置</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => setAccent(settings.accent === 'us' ? 'uk' : 'us')}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>单词发音</Text>
            <Text style={[styles.rowValue, { color: theme.textSecondary }]}>
              {settings.accent === 'us' ? '美音' : '英音'}  ›
            </Text>
          </Pressable>

          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => router.push('/(tabs)/books')}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>更换词书</Text>
            <Text style={[styles.rowValue, { color: theme.textSecondary }]} numberOfLines={1}>
              {activeBookTitle}  ›
            </Text>
          </Pressable>

          <Pressable
            style={[styles.row, { borderBottomWidth: syncExpanded ? StyleSheet.hairlineWidth : 0, borderBottomColor: theme.divider }]}
            onPress={() => setSyncExpanded((v) => !v)}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>同步学习数据</Text>
            <Text style={[styles.rowValue, { color: theme.accent }]}>
              {syncExpanded ? '收起 ▲' : 'WebDAV / 本地包 ▼'}
            </Text>
          </Pressable>

          {syncExpanded && (
            <View style={styles.expandedWrap}>
              <SyncSettingsSection />
            </View>
          )}
        </View>

        {/* 内容设置 */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>内容设置</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable style={[styles.row, { borderBottomWidth: 0 }]} onPress={handleResetMeanings}>
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>一键还原导入释义</Text>
            <Text style={[styles.rowValue, { color: theme.textSecondary }]}>
              {customCount > 0 ? `已改 ${customCount} 条` : '默认'}  ›
            </Text>
          </Pressable>
        </View>

        {/* 应用设置 */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>应用设置</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={cycleTheme}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>外观主题</Text>
            <Text style={[styles.rowValue, { color: theme.accent }]}>
              {THEME_LABELS[settings.themeMode]}  ›
            </Text>
          </Pressable>

          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={cycleFontScale}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>字体大小</Text>
            <Text style={[styles.rowValue, { color: theme.textSecondary }]}>
              {FONT_LABELS[settings.fontScale]}  ›
            </Text>
          </Pressable>

          <View style={[styles.row, { borderBottomWidth: 0 }]}>
            <View>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>学习提醒</Text>
              <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                软件消息提醒 · 每日 {settings.reminderTime}
              </Text>
            </View>
            <Switch
              value={settings.reminderEnabled}
              onValueChange={(val) => setReminder(val)}
              trackColor={{ false: theme.sunken, true: theme.accent }}
              thumbColor="#FFFFFF"
            />
          </View>
        </View>

        {/* 其他（AI 接口配置 + skill 入口） */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>其他</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => setAiExpanded((v) => !v)}
          >
            <View>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>统一 AI 接口中心</Text>
              <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                查词 · 妙记 · 对讲机口语 · Miraa 识图与语音一号通用
              </Text>
            </View>
            <Text style={[styles.rowValue, { color: theme.accent }]}>
              {aiExpanded ? '收起 ▲' : '一处配齐 ▼'}
            </Text>
          </Pressable>

          {aiExpanded && (
            <View style={[styles.expandedWrap, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.divider }]}>
              <AiCoachSettingsSection />
            </View>
          )}

          <Pressable
            style={[styles.row, { borderBottomWidth: 0 }]}
            onPress={() => router.push('/skill-viewer')}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>skill 入口</Text>
            <Text style={[styles.rowValue, { color: theme.textSecondary }]}>查看原文 / 导出  ›</Text>
          </Pressable>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backGlyph: {
    fontSize: 30,
    lineHeight: 32,
  },
  headerTitle: {
    fontSize: fontSize.title,
    fontWeight: '600',
  },
  body: {
    paddingHorizontal: spacing.lg,
    paddingBottom: 40,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 18,
    marginBottom: 8,
    marginLeft: 4,
  },
  groupCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 15,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '500',
  },
  rowValue: {
    fontSize: 13,
    maxWidth: 180,
  },
  expandedWrap: {
    padding: 12,
  },
});
