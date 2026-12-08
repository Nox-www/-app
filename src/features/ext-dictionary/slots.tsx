/**
 * 插件 · ext-dictionary · 文件 ⑪ —— src/features/ext-dictionary/slots.tsx
 * --------------------------------------------------------
 * 三个插槽组件（零侵入挂载）：
 *   wordItem.longPressMenu  -> 「📖 深度词典详查」（先关菜单，再拉起统一词典面板）
 *   home.quickActions       -> 「🔍 随手查词典」（输入任意单词即可拉起词典 + AI 面板）
 *   settings.section        -> ECDICT 离线包导入 / 缓存清理
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';

import type { DailyTaskBundle, Word } from '@core/contracts/types';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

import { clearDictionaryCache, countCachedEntries } from './dictCache';
import {
  clearEcdictPack,
  importEcdictPack,
  readEcdictIndex,
  type EcdictIndex,
} from './ecdictPack';

const DICTIONARY_ROUTE = '/plugin/dictionary';

// ==========================================================
// 1. 长按菜单项：📖 深度词典详查
// ==========================================================

export function DictionaryLongPressMenuItem({
  word,
  onClose,
}: {
  word: Word;
  onClose: () => void;
}) {
  const theme = useAppTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const open = useCallback(() => {
    // 先收起长按菜单（避免 Modal 叠 Modal 导致面板被卸载），再拉起词典面板
    onClose();
    router.push({
      pathname: DICTIONARY_ROUTE,
      params: { word: word.spelling, tab: 'core' },
    });
  }, [onClose, router, word.spelling]);

  return (
    <Pressable onPress={open} style={styles.menuRow} accessibilityRole="button">
      <Text style={styles.menuIcon}>📖</Text>
      <View style={styles.menuTextBox}>
        <Text style={styles.menuTitle}>深度词典详查</Text>
        <Text style={styles.menuSub}>内置权威词典 · 柯林斯 / 例句 / 短语 / AI 妙记</Text>
      </View>
      <Text style={styles.menuArrow}>›</Text>
    </Pressable>
  );
}

// ==========================================================
// 2. 首页快捷入口：🔍 随手查词典
// ==========================================================

export function DictionaryQuickAction(_props: { todayBundle: DailyTaskBundle | null }) {
  const theme = useAppTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const open = useCallback(() => {
    router.push({ pathname: DICTIONARY_ROUTE, params: { word: '', tab: 'core' } });
  }, [router]);

  return (
    <Pressable onPress={open} style={styles.quickChip} accessibilityRole="button">
      <Text style={styles.quickIcon}>🔍</Text>
      <Text style={styles.quickText}>随手查词典</Text>
    </Pressable>
  );
}

// ==========================================================
// 3. 设置页扩展区：离线包导入 + 缓存管理
// ==========================================================

export function DictionarySettingsSection(_props: Record<string, never>) {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const [index, setIndex] = useState<EcdictIndex | null>(null);
  const [cacheCount, setCacheCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(() => {
    void (async () => {
      const [packIndex, cached] = await Promise.all([readEcdictIndex(), countCachedEntries()]);
      setIndex(packIndex);
      setCacheCount(cached);
    })();
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const handleImport = useCallback(() => {
    void (async () => {
      try {
        setBusy(true);
        setMessage(null);

        const picked = await DocumentPicker.getDocumentAsync({
          type: 'application/json',
          copyToCacheDirectory: true,
          multiple: false,
        });
        if (picked.canceled || picked.assets === null || picked.assets.length === 0) {
          setBusy(false);
          return;
        }

        const asset = picked.assets[0];
        setMessage('正在读取 ' + asset.name + ' …');
        const file = new File(asset.uri);
        const raw: unknown = await file.json();

        setMessage('正在导入离线包，请勿关闭页面…');
        const imported = await importEcdictPack(raw, asset.name, (progress) => {
          setMessage(
            '导入中 ' +
              String(progress.doneWords) +
              ' / ' +
              String(progress.totalWords) +
              ' 词（分片 ' +
              String(progress.doneChunks) +
              '/' +
              String(progress.totalChunks) +
              '）'
          );
        });

        setIndex(imported);
        setMessage('导入完成：' + String(imported.total) + ' 词，断网也能秒查。');
      } catch (error: unknown) {
        setMessage(error instanceof Error ? error.message : '导入失败，请检查 JSON 格式');
      } finally {
        setBusy(false);
        refresh();
      }
    })();
  }, [refresh]);

  const handleClearCache = useCallback(() => {
    void (async () => {
      setBusy(true);
      const removed = await clearDictionaryCache();
      setMessage('已清除 ' + String(removed) + ' 条词典详情缓存（离线包保留）。');
      setBusy(false);
      refresh();
    })();
  }, [refresh]);

  const handleRemovePack = useCallback(() => {
    void (async () => {
      setBusy(true);
      await clearEcdictPack();
      setMessage('离线包已卸载。');
      setBusy(false);
      refresh();
    })();
  }, [refresh]);

  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>📖 内置权威词典</Text>
      <Text style={styles.cardDesc}>
        离线优先：本地词表 → ECDICT 离线包 → 在线结构化抓取并永久缓存。
      </Text>

      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>离线包</Text>
        <Text style={styles.infoValue}>
          {index !== null
            ? index.sourceName +
              ' · ' +
              String(index.total) +
              ' 词 · ' +
              String(index.chunks.length) +
              ' 分片'
            : '未导入'}
        </Text>
      </View>
      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>详情缓存</Text>
        <Text style={styles.infoValue}>{String(cacheCount)} 词</Text>
      </View>

      <View style={styles.buttonRow}>
        <Pressable
          onPress={handleImport}
          disabled={busy}
          style={[styles.button, styles.primaryButton, busy ? styles.buttonDisabled : null]}
        >
          <Text style={styles.primaryButtonText}>导入 ECDICT 离线包</Text>
        </Pressable>
      </View>

      <View style={styles.buttonRow}>
        <Pressable onPress={handleClearCache} disabled={busy} style={styles.button}>
          <Text style={styles.buttonText}>清空详情缓存</Text>
        </Pressable>
        <Pressable
          onPress={handleRemovePack}
          disabled={busy || index === null}
          style={[styles.button, busy || index === null ? styles.buttonDisabled : null]}
        >
          <Text style={styles.buttonText}>卸载离线包</Text>
        </Pressable>
      </View>

      {busy ? (
        <View style={styles.busyRow}>
          <ActivityIndicator color={theme.accent} />
          <Text style={styles.busyText}>处理中…</Text>
        </View>
      ) : null}

      {message !== null ? <Text style={styles.messageText}>{message}</Text> : null}
    </View>
  );
}

// ==========================================================
// 样式
// ==========================================================

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    menuRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      marginBottom: spacing.sm,
    },
    menuIcon: {
      fontSize: fontSize.title,
      marginRight: spacing.md,
    },
    menuTextBox: {
      flex: 1,
    },
    menuTitle: {
      color: theme.textPrimary,
      fontSize: fontSize.subhead,
      fontWeight: '600',
    },
    menuSub: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      marginTop: 2,
    },
    menuArrow: {
      color: theme.textTertiary,
      fontSize: fontSize.title,
      marginLeft: spacing.sm,
    },
    quickChip: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: theme.accentSoft,
      marginRight: spacing.sm,
      marginBottom: spacing.sm,
    },
    quickIcon: {
      fontSize: fontSize.body,
      marginRight: spacing.xs,
    },
    quickText: {
      color: theme.accent,
      fontSize: fontSize.small,
      fontWeight: '600',
    },
    card: {
      padding: spacing.lg,
      borderRadius: radius.lg,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      marginTop: spacing.lg,
    },
    cardTitle: {
      color: theme.textPrimary,
      fontSize: fontSize.subhead,
      fontWeight: '700',
    },
    cardDesc: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginTop: spacing.xs,
      lineHeight: 19,
    },
    infoRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginTop: spacing.md,
    },
    infoLabel: {
      color: theme.textTertiary,
      fontSize: fontSize.small,
    },
    infoValue: {
      color: theme.textPrimary,
      fontSize: fontSize.small,
      fontWeight: '600',
      flexShrink: 1,
      marginLeft: spacing.md,
    },
    buttonRow: {
      flexDirection: 'row',
      marginTop: spacing.md,
    },
    button: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
      marginRight: spacing.sm,
    },
    primaryButton: {
      backgroundColor: theme.accent,
      flex: 1,
      alignItems: 'center',
    },
    buttonDisabled: {
      opacity: 0.45,
    },
    buttonText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      fontWeight: '600',
    },
    primaryButtonText: {
      color: theme.onAccent,
      fontSize: fontSize.body,
      fontWeight: '700',
    },
    busyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginTop: spacing.md,
    },
    busyText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginLeft: spacing.sm,
    },
    messageText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginTop: spacing.md,
      lineHeight: 19,
    },
  });
}
