/**
 * 插件 · ext-pdf-export · 文件 ③ —— src/features/ext-pdf-export/PdfExportScreen.tsx
 * --------------------------------------------------------
 * PDF 导出页（app/plugin/[route].tsx 按 path = 'pdf-export' 渲染，无 props）。
 * 路由参数：?source=list|notebook&listId=xxx
 *
 * 支持数据源：生词本 / 任意 StudyList（页面内可切换）
 * 支持模板：完整背诵版 / 遮英文默写版 / 遮中文自测版
 * 支持动作：生成并分享 / 生成并打印 / 仅生成（看页数）
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import type { StudyList, Word } from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  getStudyListById,
  getWordsByIds,
  listAllStudyLists,
  listVocabNotebookProgress,
} from '@core/database/repositories';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

import {
  generatePdfFile,
  printPdfHtml,
  sharePdfFile,
  type GeneratedPdf,
} from './generator';
import { PDF_TEMPLATES, type PdfTemplateId } from './templates';

export const PDF_EXPORT_PLUGIN_ID = 'ext-pdf-export';
const LAST_TEMPLATE_KEY = 'last_template';

type ExportSource = 'list' | 'notebook';

function firstParam(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return '';
}

function orderWordsByIds(wordIds: readonly string[], words: readonly Word[]): Word[] {
  const byId = new Map<string, Word>();
  for (const word of words) byId.set(word.id, word);
  const ordered: Word[] = [];
  for (const id of wordIds) {
    const word = byId.get(id);
    if (word !== undefined) ordered.push(word);
  }
  return ordered;
}

function isTemplateId(value: unknown): value is PdfTemplateId {
  return value === 'full' || value === 'mask_en' || value === 'mask_zh';
}

export function PdfExportScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const initialSource: ExportSource = firstParam(params.source) === 'notebook' ? 'notebook' : 'list';
  const initialListId = firstParam(params.listId).trim();

  const [source, setSource] = useState<ExportSource>(initialSource);
  const [lists, setLists] = useState<StudyList[]>([]);
  const [selectedListId, setSelectedListId] = useState<string>(initialListId);
  const [template, setTemplate] = useState<PdfTemplateId>('full');
  const [words, setWords] = useState<Word[]>([]);
  const [title, setTitle] = useState<string>('单词表');
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<boolean>(false);
  const [message, setMessage] = useState<string | null>(null);
  const [generated, setGenerated] = useState<GeneratedPdf | null>(null);

  // ---------- 初始化：全部 List + 上次模板 ----------
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [allLists, lastTemplate] = await Promise.all([
          listAllStudyLists(),
          PluginKVStore.get<unknown>(PDF_EXPORT_PLUGIN_ID, LAST_TEMPLATE_KEY),
        ]);
        if (cancelled) return;
        setLists(allLists);
        if (isTemplateId(lastTemplate)) setTemplate(lastTemplate);
        setSelectedListId((prev) => {
          if (prev.length > 0) return prev;
          return allLists.length > 0 ? allLists[0].id : '';
        });
      } catch (error: unknown) {
        if (cancelled) return;
        setMessage(error instanceof Error ? error.message : '读取 List 失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ---------- 按数据源装载单词 ----------
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setGenerated(null);
      try {
        if (source === 'notebook') {
          const progress = await listVocabNotebookProgress(1000);
          const loaded = await getWordsByIds(progress.map((item) => item.wordId));
          if (cancelled) return;
          setWords(loaded);
          setTitle('生词本');
        } else {
          if (selectedListId.length === 0) {
            if (cancelled) return;
            setWords([]);
            setTitle('单词表');
            setLoading(false);
            return;
          }
          const list = await getStudyListById(selectedListId);
          if (list === null) {
            if (cancelled) return;
            setWords([]);
            setTitle('单词表');
            setMessage('未找到对应的 List');
            setLoading(false);
            return;
          }
          const loaded = orderWordsByIds(list.wordIds, await getWordsByIds(list.wordIds));
          if (cancelled) return;
          setWords(loaded);
          setTitle(list.title);
        }
      } catch (error: unknown) {
        if (cancelled) return;
        setWords([]);
        setMessage(error instanceof Error ? error.message : '装载单词失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, selectedListId]);

  const chooseTemplate = useCallback((next: PdfTemplateId) => {
    setTemplate(next);
    setGenerated(null);
    void PluginKVStore.set(PDF_EXPORT_PLUGIN_ID, LAST_TEMPLATE_KEY, next).catch(
      (error: unknown) => {
        console.warn('[ext-pdf-export] 记录模板偏好失败：', error);
      }
    );
  }, []);

  const subtitle = source === 'notebook' ? '生词本' : 'List';

  const handleGenerate = useCallback(async (): Promise<GeneratedPdf | null> => {
    try {
      setBusy(true);
      setMessage(null);
      const pdf = await generatePdfFile({
        title,
        subtitle,
        words,
        template,
        dateLabel: todayDateKey(),
      });
      setGenerated(pdf);
      setMessage('已生成 PDF：共 ' + String(pdf.pageCount) + ' 页 · ' + String(words.length) + ' 词');
      return pdf;
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : '生成 PDF 失败');
      return null;
    } finally {
      setBusy(false);
    }
  }, [subtitle, template, title, words]);

  const handleShare = useCallback(() => {
    void (async () => {
      const pdf = generated !== null ? generated : await handleGenerate();
      if (pdf === null) return;
      try {
        setBusy(true);
        const outcome = await sharePdfFile(pdf.uri, title + ' · ' + String(words.length) + ' 词');
        if (outcome === 'unavailable') {
          setMessage('当前设备不支持系统分享，可改用「打印」。');
        }
      } catch (error: unknown) {
        setMessage(error instanceof Error ? error.message : '分享失败');
      } finally {
        setBusy(false);
      }
    })();
  }, [generated, handleGenerate, title, words.length]);

  const handlePrint = useCallback(() => {
    void (async () => {
      const pdf = generated !== null ? generated : await handleGenerate();
      if (pdf === null) return;
      try {
        setBusy(true);
        await printPdfHtml(pdf.html);
      } catch (error: unknown) {
        setMessage(error instanceof Error ? error.message : '打印失败');
      } finally {
        setBusy(false);
      }
    })();
  }, [generated, handleGenerate]);

  const handleClose = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/');
    }
  }, [router]);

  return (
    <View style={styles.page}>
      <View style={styles.header}>
        <View style={styles.headerTextBox}>
          <Text style={styles.title}>🖨 导出打印 PDF</Text>
          <Text style={styles.subtitle}>双栏 A4 · 炭炭同款排版</Text>
        </View>
        <Pressable onPress={handleClose} hitSlop={8} style={styles.closeButton}>
          <Text style={styles.closeText}>✕</Text>
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* ---------- 数据源 ---------- */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>数据源</Text>
          <View style={styles.chipRow}>
            <Pressable
              onPress={() => setSource('notebook')}
              style={[styles.chip, source === 'notebook' ? styles.chipActive : null]}
            >
              <Text style={[styles.chipText, source === 'notebook' ? styles.chipTextActive : null]}>
                生词本
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setSource('list')}
              style={[styles.chip, source === 'list' ? styles.chipActive : null]}
            >
              <Text style={[styles.chipText, source === 'list' ? styles.chipTextActive : null]}>
                任意 List
              </Text>
            </Pressable>
          </View>

          {source === 'list' ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.listPicker}
              contentContainerStyle={styles.listPickerContent}
            >
              {lists.map((list) => {
                const active = list.id === selectedListId;
                return (
                  <Pressable
                    key={list.id}
                    onPress={() => setSelectedListId(list.id)}
                    style={[styles.listChip, active ? styles.chipActive : null]}
                  >
                    <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>
                      {list.title}（{String(list.wordIds.length)}）
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          <Text style={styles.summaryText}>
            {loading
              ? '正在装载单词…'
              : '当前：' + title + ' · 共 ' + String(words.length) + ' 词'}
          </Text>
        </View>

        {/* ---------- 模板 ---------- */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>排版模板</Text>
          {PDF_TEMPLATES.map((item) => {
            const active = item.id === template;
            return (
              <Pressable
                key={item.id}
                onPress={() => chooseTemplate(item.id)}
                style={[styles.templateRow, active ? styles.templateRowActive : null]}
              >
                <View style={styles.templateTextBox}>
                  <Text style={[styles.templateName, active ? styles.templateNameActive : null]}>
                    {item.name}
                  </Text>
                  <Text style={styles.templateDesc}>{item.desc}</Text>
                </View>
                <Text style={[styles.radio, active ? styles.radioActive : null]}>
                  {active ? '●' : '○'}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* ---------- 动作 ---------- */}
        <View style={styles.actionRow}>
          <Pressable
            onPress={handleShare}
            disabled={busy || loading || words.length === 0}
            style={[
              styles.primaryButton,
              busy || loading || words.length === 0 ? styles.buttonDisabled : null,
            ]}
          >
            <Text style={styles.primaryButtonText}>生成并分享 PDF</Text>
          </Pressable>
        </View>

        <View style={styles.actionRow}>
          <Pressable
            onPress={handlePrint}
            disabled={busy || loading || words.length === 0}
            style={[
              styles.secondaryButton,
              busy || loading || words.length === 0 ? styles.buttonDisabled : null,
            ]}
          >
            <Text style={styles.secondaryButtonText}>生成并打印</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              void handleGenerate();
            }}
            disabled={busy || loading || words.length === 0}
            style={[
              styles.secondaryButton,
              busy || loading || words.length === 0 ? styles.buttonDisabled : null,
            ]}
          >
            <Text style={styles.secondaryButtonText}>仅生成</Text>
          </Pressable>
        </View>

        {busy ? (
          <View style={styles.busyRow}>
            <ActivityIndicator color={theme.accent} />
            <Text style={styles.busyText}>处理中…</Text>
          </View>
        ) : null}

        {message !== null ? <Text style={styles.messageText}>{message}</Text> : null}

        {generated !== null ? (
          <Text style={styles.uriText} numberOfLines={2}>
            文件位置：{generated.uri}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    page: {
      flex: 1,
      backgroundColor: theme.bg,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.lg,
      paddingBottom: spacing.md,
    },
    headerTextBox: {
      flex: 1,
    },
    title: {
      color: theme.textPrimary,
      fontSize: fontSize.title,
      fontWeight: '700',
    },
    subtitle: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginTop: 2,
    },
    closeButton: {
      width: 30,
      height: 30,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.sunken,
    },
    closeText: {
      color: theme.textSecondary,
      fontSize: fontSize.body,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.xxl,
    },
    card: {
      backgroundColor: theme.card,
      borderRadius: radius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      padding: spacing.lg,
      marginBottom: spacing.lg,
    },
    sectionTitle: {
      color: theme.textSecondary,
      fontSize: fontSize.caption,
      fontWeight: '700',
      letterSpacing: 0.6,
      marginBottom: spacing.sm,
    },
    chipRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
    },
    chip: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
      marginRight: spacing.sm,
      marginBottom: spacing.sm,
    },
    chipActive: {
      backgroundColor: theme.accent,
    },
    chipText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      fontWeight: '600',
    },
    chipTextActive: {
      color: theme.onAccent,
    },
    listPicker: {
      marginTop: spacing.xs,
      flexGrow: 0,
    },
    listPickerContent: {
      paddingRight: spacing.lg,
    },
    listChip: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
      marginRight: spacing.sm,
    },
    summaryText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginTop: spacing.md,
    },
    templateRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      marginBottom: spacing.sm,
    },
    templateRowActive: {
      backgroundColor: theme.accentSoft,
    },
    templateTextBox: {
      flex: 1,
    },
    templateName: {
      color: theme.textPrimary,
      fontSize: fontSize.subhead,
      fontWeight: '600',
    },
    templateNameActive: {
      color: theme.accent,
    },
    templateDesc: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      marginTop: 2,
    },
    radio: {
      color: theme.textTertiary,
      fontSize: fontSize.subhead,
      marginLeft: spacing.sm,
    },
    radioActive: {
      color: theme.accent,
    },
    actionRow: {
      flexDirection: 'row',
      marginBottom: spacing.md,
    },
    primaryButton: {
      flex: 1,
      paddingVertical: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.accent,
      alignItems: 'center',
    },
    primaryButtonText: {
      color: theme.onAccent,
      fontSize: fontSize.subhead,
      fontWeight: '700',
    },
    secondaryButton: {
      flex: 1,
      paddingVertical: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      alignItems: 'center',
      marginRight: spacing.sm,
    },
    secondaryButtonText: {
      color: theme.textPrimary,
      fontSize: fontSize.body,
      fontWeight: '600',
    },
    buttonDisabled: {
      opacity: 0.45,
    },
    busyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginTop: spacing.sm,
    },
    busyText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginLeft: spacing.sm,
    },
    messageText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginTop: spacing.sm,
      lineHeight: 19,
    },
    uriText: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      marginTop: spacing.xs,
    },
  });
}
