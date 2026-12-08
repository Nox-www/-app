/**
 * app/skill-viewer.tsx
 * --------------------------------------------------------
 * 图11「skill 入口」原文预览页：
 *   - 实时渲染外部 AI 记忆教练 SKILL.md 与 learning_state.json 原文
 *   - 右上角配备一键导出/分享图标（Android 调系统分享，Web 直接下载文件）
 *   - 全程跟随双主题（零白屏）
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';
import { loadTodayLearningSnapshot } from '@features/ext-ai-coach/learningSnapshot';
import {
  buildSkillLearningState,
  buildSkillMarkdown,
  exportSkillNow,
} from '@features/ext-ai-coach/SkillAutoExporter';

export default function SkillViewerScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const [tab, setTab] = useState<'md' | 'json'>('md');
  const [loading, setLoading] = useState(true);
  const [skillMd, setSkillMd] = useState('');
  const [stateJson, setStateJson] = useState('');

  const loadContent = useCallback(async () => {
    setLoading(true);
    try {
      const snapshot = await loadTodayLearningSnapshot();
      const state = buildSkillLearningState(snapshot);
      setSkillMd(buildSkillMarkdown(state));
      setStateJson(JSON.stringify(state, null, 2));
    } catch (error: unknown) {
      setSkillMd(`生成 Skill 原文失败：${String(error)}`);
      setStateJson('{}');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadContent();
  }, [loadContent]);

  const handleExport = async () => {
    const content = tab === 'md' ? skillMd : stateJson;
    const filename = tab === 'md' ? 'SKILL.md' : 'learning_state.json';
    try {
      await exportSkillNow({ trigger: 'manual' }).catch(() => undefined);
      if (Platform.OS === 'web' && typeof document !== 'undefined') {
        const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        Alert.alert('已导出', `已下载 ${filename}`);
        return;
      }
      await Share.share({
        title: filename,
        message: content,
      });
    } catch (error: unknown) {
      Alert.alert('导出失败', String(error));
    }
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* 顶栏：< | skill 原文 | 右上角一键导出图标 */}
      <View style={[styles.header, { borderBottomColor: theme.divider }]}>
        <Pressable
          style={styles.iconBtn}
          hitSlop={8}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/settings');
          }}
        >
          <Text style={[styles.backGlyph, { color: theme.textPrimary }]}>‹</Text>
        </Pressable>

        <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>AI Skill 原文</Text>

        <Pressable style={styles.iconBtn} hitSlop={8} onPress={() => void handleExport()}>
          <Text style={[styles.exportIcon, { color: theme.accent }]}>↗</Text>
        </Pressable>
      </View>

      {/* 文件切换 */}
      <View style={[styles.tabRow, { backgroundColor: theme.sunken }]}>
        <Pressable
          style={[styles.tabBtn, tab === 'md' && { backgroundColor: theme.card }]}
          onPress={() => setTab('md')}
        >
          <Text style={{ color: tab === 'md' ? theme.accent : theme.textSecondary, fontWeight: '600' }}>
            SKILL.md
          </Text>
        </Pressable>
        <Pressable
          style={[styles.tabBtn, tab === 'json' && { backgroundColor: theme.card }]}
          onPress={() => setTab('json')}
        >
          <Text style={{ color: tab === 'json' ? theme.accent : theme.textSecondary, fontWeight: '600' }}>
            learning_state.json
          </Text>
        </Pressable>
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.codeScroll}>
          <View style={[styles.codeCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
            <Text
              selectable
              style={[styles.codeText, { color: theme.textPrimary }]}
            >
              {tab === 'md' ? skillMd : stateJson}
            </Text>
          </View>
        </ScrollView>
      )}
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
  headerTitle: {
    fontSize: fontSize.title,
    fontWeight: '600',
  },
  exportIcon: {
    fontSize: 22,
    fontWeight: '700',
  },
  tabRow: {
    flexDirection: 'row',
    margin: spacing.md,
    padding: 3,
    borderRadius: radius.md,
  },
  tabBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: radius.sm,
    alignItems: 'center',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  codeScroll: {
    paddingHorizontal: spacing.md,
    paddingBottom: 32,
  },
  codeCard: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
  },
  codeText: {
    fontSize: 12,
    lineHeight: 19,
    fontFamily: Platform.OS === 'web' ? 'monospace' : undefined,
  },
});
