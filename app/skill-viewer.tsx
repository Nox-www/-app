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
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';
import { parroAlert } from '@core/ui';
import {
  buildRichSkillLearningState,
  buildSkillMarkdown,
  exportSkillNow,
  importExternalAiBackflowToTomorrow,
} from '@features/ext-ai-coach/SkillAutoExporter';

export default function SkillViewerScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const [tab, setTab] = useState<'md' | 'json'>('md');
  const [loading, setLoading] = useState(true);
  const [skillMd, setSkillMd] = useState('');
  const [stateJson, setStateJson] = useState('');
  const [backflowInput, setBackflowInput] = useState('');
  const [importingBackflow, setImportingBackflow] = useState(false);
  const [backflowStatus, setBackflowStatus] = useState<string | null>(null);

  const loadContent = useCallback(async () => {
    setLoading(true);
    try {
      const state = await buildRichSkillLearningState();
      setSkillMd(buildSkillMarkdown(state));
      setStateJson(JSON.stringify(state, null, 2));
    } catch (error: unknown) {
      setSkillMd(`生成 Skill 原文失败：${String(error)}`);
      setStateJson('{}');
    } finally {
      setLoading(false);
    }
  }, []);

  const handleCopyAll = async () => {
    const content = tab === 'md' ? skillMd : stateJson;
    const label = tab === 'md' ? 'SKILL.md' : 'learning_state.json';
    try {
      if (
        Platform.OS === 'web' &&
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(content);
        setBackflowStatus(`已复制 ${label}（${content.length} 字），可直接发给豆包 / ChatGPT / Gemini / Claude。`);
      } else {
        await Share.share({ title: label, message: content });
        setBackflowStatus(`已调起分享 ${label}（${content.length} 字），可复制或直接发送给外部 AI。`);
      }
    } catch (error: unknown) {
      parroAlert('复制失败', String(error));
    }
  };

  const handleImportBackflow = async () => {
    if (!backflowInput.trim()) return;
    setImportingBackflow(true);
    setBackflowStatus(null);
    try {
      const res = await importExternalAiBackflowToTomorrow(backflowInput);
      if (res.added.length === 0) {
        setBackflowStatus('未识别到有效英文单词，请粘贴含 PARRO_TOMORROW: word1, word2 或英文词表的文本。');
      } else {
        setBackflowInput('');
        setBackflowStatus(`已加入明日背词计划（${res.targetDate}）共 ${res.added.length} 词：${res.added.join(', ')}`);
        void loadContent();
      }
    } catch (error: unknown) {
      setBackflowStatus(`导入失败：${String(error)}`);
    } finally {
      setImportingBackflow(false);
    }
  };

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
        parroAlert('已导出', `已下载 ${filename}`);
        return;
      }
      await Share.share({
        title: filename,
        message: content,
      });
    } catch (error: unknown) {
      parroAlert('导出失败', String(error));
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

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <Pressable
            style={[styles.copyPill, { backgroundColor: theme.accentSoft }]}
            hitSlop={6}
            onPress={() => void handleCopyAll()}
          >
            <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>复制</Text>
          </Pressable>
          <Pressable style={styles.iconBtn} hitSlop={8} onPress={() => void handleExport()}>
            <Text style={[styles.exportIcon, { color: theme.accent }]}>↗</Text>
          </Pressable>
        </View>
      </View>

      {/* 外部 AI 推荐词一键回流明日计划 */}
      <View style={[styles.backflowCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
        <Text style={[styles.backflowTitle, { color: theme.textPrimary }]}>
          导入外部 AI 推荐词 → 明日背词计划
        </Text>
        <Text style={[styles.backflowHint, { color: theme.textSecondary }]}>
          粘贴豆包 / ChatGPT / Gemini 输出的 PARRO_TOMORROW: ... 或任意英文词表，自动加入明天加餐池
        </Text>
        <View style={styles.backflowRow}>
          <TextInput
            value={backflowInput}
            onChangeText={setBackflowInput}
            placeholder="例如：PARRO_TOMORROW: ubiquitous, mitigate, pragmatic"
            placeholderTextColor={theme.textTertiary}
            style={[
              styles.backflowInput,
              {
                backgroundColor: theme.sunken,
                color: theme.textPrimary,
                borderColor: theme.cardBorder,
              },
            ]}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Pressable
            disabled={importingBackflow || !backflowInput.trim()}
            onPress={() => void handleImportBackflow()}
            style={[
              styles.backflowBtn,
              {
                backgroundColor: theme.accent,
                opacity: importingBackflow || !backflowInput.trim() ? 0.5 : 1,
              },
            ]}
          >
            <Text style={{ color: theme.onAccent, fontSize: 13, fontWeight: '600' }}>
              {importingBackflow ? '导入中' : '加入明日'}
            </Text>
          </Pressable>
        </View>
        {backflowStatus ? (
          <Text style={[styles.backflowStatus, { color: theme.accent }]}>{backflowStatus}</Text>
        ) : null}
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
  copyPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  backflowCard: {
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
    padding: 12,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  backflowTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  backflowHint: {
    fontSize: 11,
    marginTop: 2,
    marginBottom: 8,
    lineHeight: 16,
  },
  backflowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  backflowInput: {
    flex: 1,
    minHeight: 38,
    maxHeight: 72,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 12,
  },
  backflowBtn: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backflowStatus: {
    fontSize: 12,
    marginTop: 6,
    lineHeight: 17,
  },
});
