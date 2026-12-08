/**
 * app/(tabs)/books.tsx
 * --------------------------------------------------------
 * 图4「学习计划」页（严格对齐炭炭原版逻辑与视觉排版）：
 *   - 每天固定安排 1 个新学 List，日期连续排列（Day1..DayN），绝不跳日
 *   - 默认采用与原版图一致的连续阶梯复习列：日期 | 新学 | 1天后 | 2天后 | 3天后 | 4天后
 *     （也可在修改面板切换为标准艾宾浩斯 1/2/4/7/15天，同样连续不跳日）
 *   - 宽屏 Web 自动居中限宽（maxWidth: 560），手机端全宽紧凑对齐，字号清晰易读
 *   - Day1 整行带高亮底条 + 青色下划线，点击任意 Day 可直达首界面对应天
 */

import React, { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import type { StudyList, WordBook } from '@core/contracts/types';
import {
  importWordBookFromText,
  listAllWordProgress,
  listStudyListsByBook,
  listWordBooks,
} from '@core/database/repositories';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

type SchedulePreset = 'sprint_4' | 'ebbinghaus_5';

const SCHEDULE_PRESETS: Record<
  SchedulePreset,
  { label: string; offsets: readonly number[] }
> = {
  sprint_4: { label: '冲刺阶梯（1/2/3/4天后）', offsets: [1, 2, 3, 4] },
  ebbinghaus_5: { label: '艾宾浩斯（1/2/4/7/15天后）', offsets: [1, 2, 4, 7, 15] },
};

interface PlanRow {
  day: number;
  newLabel: string;
  reviews: string[];
}

function formatListShortLabel(list: StudyList, idx: number): string {
  const numMatch = list.title.match(/\d+/);
  if (numMatch) {
    return `List${Number.parseInt(numMatch[0], 10)}`;
  }
  return `List${idx + 1}`;
}

export default function StudyPlanScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const settings = useAppStore((s) => s.settings);
  const setActiveBookId = useAppStore((s) => s.setActiveBookId);

  const [books, setBooks] = useState<WordBook[]>([]);
  const [lists, setLists] = useState<StudyList[]>([]);
  const [learnedInBook, setLearnedInBook] = useState(0);
  const [preset, setPreset] = useState<SchedulePreset>('sprint_4');
  const [switcherOpen, setSwitcherOpen] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [importTitle, setImportTitle] = useState('');
  const [importBody, setImportBody] = useState('');

  const loadPlan = useCallback(async () => {
    const [allBooks, allProg] = await Promise.all([
      listWordBooks(),
      listAllWordProgress(),
    ]);
    setBooks(allBooks);
    const active =
      allBooks.find((b) => b.id === settings.activeBookId) ?? allBooks[0] ?? null;
    if (!active) {
      setLists([]);
      setLearnedInBook(0);
      return;
    }
    const bookLists = await listStudyListsByBook(active.id);
    setLists(bookLists);

    const progMap = new Map(allProg.map((p) => [p.wordId, p]));
    const wordSet = new Set<string>();
    let learned = 0;
    for (const l of bookLists) {
      for (const wid of l.wordIds) {
        if (wordSet.has(wid)) continue;
        wordSet.add(wid);
        const p = progMap.get(wid);
        if (
          p &&
          (p.colorTag !== 'unlearned' ||
            p.totalReviewCount > 0 ||
            (p.unfamiliarCount ?? 0) > 0)
        ) {
          learned += 1;
        }
      }
    }
    setLearnedInBook(learned);
  }, [settings.activeBookId]);

  useFocusEffect(
    useCallback(() => {
      void loadPlan();
    }, [loadPlan])
  );

  const activeBook = useMemo(
    () => books.find((b) => b.id === settings.activeBookId) ?? books[0] ?? null,
    [books, settings.activeBookId]
  );

  const totalWords = activeBook?.totalWords ?? 0;
  const pct =
    totalWords > 0
      ? Math.min(100, Math.round((learnedInBook / totalWords) * 100))
      : 0;

  const reviewOffsets = SCHEDULE_PRESETS[preset].offsets;

  /**
   * 严格按原版图逻辑生成连续不跳日的学习计划矩阵：
   *   - 每天新学 1 个 List（Day1 -> List1, Day2 -> List2...）
   *   - 每个 List 在学习后的 offset 天依次出现在对应复习列
   *   - 总天数 = lists.length + maxOffset，从 Day1 连续排到 Day(totalDays)，永不跳日
   */
  const { matrixRows, totalDays } = useMemo(() => {
    const totalLists = lists.length;
    if (totalLists === 0) {
      return { matrixRows: [] as PlanRow[], totalDays: 0 };
    }
    const maxOffset = reviewOffsets[reviewOffsets.length - 1];
    const computedTotalDays = totalLists + maxOffset;
    const renderDays = Math.min(computedTotalDays, 60);

    const labelForNewDay = (d: number): string => {
      if (d < 1 || d > totalLists) return '';
      return formatListShortLabel(lists[d - 1], d - 1);
    };

    const rows: PlanRow[] = [];
    for (let day = 1; day <= renderDays; day += 1) {
      rows.push({
        day,
        newLabel: labelForNewDay(day),
        reviews: reviewOffsets.map((offset) => labelForNewDay(day - offset)),
      });
    }
    return { matrixRows: rows, totalDays: computedTotalDays };
  }, [lists, reviewOffsets]);

  const handleImportText = async () => {
    if (!importBody.trim()) {
      Alert.alert('请输入词表内容', '每行一个单词，例如：abandon v. 放弃');
      return;
    }
    try {
      const res = await importWordBookFromText(importBody, {
        title: importTitle.trim() || `自定义词书 ${new Date().toLocaleDateString()}`,
        category: 'custom',
        wordsPerList: 30,
      });
      setActiveBookId(res.book.id);
      setImportTitle('');
      setImportBody('');
      setImportOpen(false);
      setSwitcherOpen(false);
      await loadPlan();
      Alert.alert('导入成功', `已创建《${res.book.title}》，共 ${res.insertedWordCount} 词`);
    } catch (error: unknown) {
      Alert.alert('导入失败', String(error));
    }
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.pageFrame}>
        {/* 顶栏：< | 学习计划 | 右上角青色 PDF */}
        <View style={styles.header}>
          <Pressable
            style={styles.iconBtn}
            hitSlop={8}
            onPress={() => {
              if (router.canGoBack()) router.back();
              else router.replace('/');
            }}
          >
            <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
          </Pressable>

          <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>学习计划</Text>

          <Pressable
            style={styles.pdfBtn}
            hitSlop={8}
            onPress={() =>
              router.push({
                pathname: '/plugin/[route]',
                params: { route: 'pdf-export' },
              })
            }
          >
            <Text style={[styles.pdfText, { color: theme.accent }]}>PDF</Text>
          </Pressable>
        </View>

        {/* 在学书籍卡片（严格还原原版比例与间距） */}
        <View style={styles.bookSection}>
          <Text style={[styles.bookLabel, { color: theme.textTertiary }]}>在学书籍</Text>
          <View style={styles.bookTitleRow}>
            <Text style={[styles.bookTitle, { color: theme.textPrimary }]} numberOfLines={1}>
              {activeBook?.title ?? '暂无词书'}
            </Text>
            <Pressable
              onPress={() => setSwitcherOpen(true)}
              hitSlop={8}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}
            >
              <Text style={[styles.modifyText, { color: theme.textSecondary }]}>修改</Text>
              <LineIcon name="chevron-right" size={16} color={theme.textSecondary} />
            </Pressable>
          </View>

          <View style={[styles.progressTrack, { backgroundColor: theme.sunken }]}>
            <View
              style={[
                styles.progressFill,
                { backgroundColor: theme.accent, width: `${pct}%` },
              ]}
            />
          </View>

          <View style={styles.progressMetaRow}>
            <Text style={[styles.progressMeta, { color: theme.textSecondary }]}>
              {learnedInBook}/{totalWords}
            </Text>
            <Text style={[styles.progressMeta, { color: theme.textSecondary }]}>
              剩余 {totalDays} 天
            </Text>
          </View>
        </View>

        {/* 计划矩阵表头（上下分割线，紧凑清晰） */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tableOuterScroll}>
          <View style={styles.tableInner}>
            <View
              style={[
                styles.tableHeader,
                {
                  borderTopColor: theme.divider,
                  borderBottomColor: theme.divider,
                  backgroundColor: theme.bg,
                },
              ]}
            >
              <Text style={[styles.colDate, styles.thText, { color: theme.textSecondary }]}>
                日期
              </Text>
              <Text style={[styles.colCell, styles.thText, { color: theme.textSecondary }]}>
                新学
              </Text>
              {reviewOffsets.map((d) => (
                <Text
                  key={d}
                  style={[styles.colCell, styles.thText, { color: theme.textSecondary }]}
                >
                  {d}天后
                </Text>
              ))}
            </View>

            {/* 计划矩阵主体（连续 Day1..DayN，不跳日） */}
            <ScrollView contentContainerStyle={styles.tableBody}>
              {matrixRows.map((row) => {
                const isCurrent = row.day === 1;
                return (
                  <Pressable
                    key={row.day}
                    style={[
                      styles.tableRow,
                      isCurrent && { backgroundColor: theme.card },
                    ]}
                    onPress={() =>
                      router.replace({
                        pathname: '/',
                        params: { dayOffset: String(row.day - 1) },
                      })
                    }
                  >
                    <View style={styles.colDate}>
                      <Text
                        style={[
                          styles.dayCellText,
                          { color: isCurrent ? theme.accent : theme.textPrimary },
                          isCurrent && {
                            borderBottomWidth: 2,
                            borderBottomColor: theme.accent,
                          },
                        ]}
                      >
                        Day{row.day}
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.colCell,
                        styles.cellText,
                        { color: row.newLabel ? theme.textSecondary : 'transparent' },
                      ]}
                      numberOfLines={1}
                    >
                      {row.newLabel || '-'}
                    </Text>
                    {row.reviews.map((rev, idx) => (
                      <Text
                        key={idx}
                        style={[
                          styles.colCell,
                          styles.cellText,
                          { color: rev ? theme.textSecondary : 'transparent' },
                        ]}
                        numberOfLines={1}
                      >
                        {rev || '-'}
                      </Text>
                    ))}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </ScrollView>
      </View>

      {/* 修改/切换词书与复习节奏弹窗 */}
      <Modal
        visible={switcherOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setSwitcherOpen(false)}
      >
        <Pressable style={styles.sheetOverlay} onPress={() => setSwitcherOpen(false)}>
          <Pressable
            style={[styles.sheetCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
            onPress={() => undefined}
          >
            <View style={styles.sheetHeaderRow}>
              <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>切换在学词书</Text>
              <Pressable onPress={() => setImportOpen(true)}>
                <Text style={{ color: theme.accent, fontWeight: '600', fontSize: 13 }}>
                  + 导入自定义词书
                </Text>
              </Pressable>
            </View>

            {books.map((book) => {
              const selected = book.id === activeBook?.id;
              return (
                <Pressable
                  key={book.id}
                  style={[
                    styles.bookOption,
                    {
                      backgroundColor: selected ? theme.accentSoft : theme.sunken,
                      borderColor: selected ? theme.accent : 'transparent',
                    },
                  ]}
                  onPress={() => {
                    setActiveBookId(book.id);
                    setSwitcherOpen(false);
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text
                      style={{
                        color: selected ? theme.accent : theme.textPrimary,
                        fontWeight: '600',
                        fontSize: 15,
                      }}
                    >
                      {book.title}
                    </Text>
                    <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 2 }}>
                      共 {book.totalWords} 词 · 每单元 {book.wordsPerList} 词
                    </Text>
                  </View>
                  {selected && (
                    <Text style={{ color: theme.accent, fontWeight: '700' }}>当前</Text>
                  )}
                </Pressable>
              );
            })}

            <View style={styles.quotaRow}>
              <Text style={{ color: theme.textSecondary, fontSize: 13 }}>复习节奏模板：</Text>
              <View style={styles.quotaPills}>
                {(['sprint_4', 'ebbinghaus_5'] as const).map((key) => {
                  const active = preset === key;
                  return (
                    <Pressable
                      key={key}
                      style={[
                        styles.quotaPill,
                        { backgroundColor: active ? theme.accent : theme.sunken },
                      ]}
                      onPress={() => setPreset(key)}
                    >
                      <Text
                        style={{
                          color: active ? theme.onAccent : theme.textPrimary,
                          fontWeight: '600',
                          fontSize: 12,
                        }}
                      >
                        {SCHEDULE_PRESETS[key].label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 导入自定义词书弹窗 */}
      <Modal
        visible={importOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setImportOpen(false)}
      >
        <Pressable style={styles.centerOverlay} onPress={() => setImportOpen(false)}>
          <Pressable
            style={[styles.dialog, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
            onPress={() => undefined}
          >
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>导入自定义词书</Text>
            <TextInput
              value={importTitle}
              onChangeText={setImportTitle}
              placeholder="词书名称（例如：四级考前冲刺核心500词）"
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.textInput,
                {
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />
            <TextInput
              value={importBody}
              onChangeText={setImportBody}
              multiline
              placeholder={'每行一个词，支持“单词 释义”格式：\nabandon v.放弃\nabstract adj.抽象的'}
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.textInput,
                {
                  height: 120,
                  marginTop: 10,
                  textAlignVertical: 'top',
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />
            <View style={styles.dialogActions}>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.sunken }]}
                onPress={() => setImportOpen(false)}
              >
                <Text style={{ color: theme.textSecondary }}>取消</Text>
              </Pressable>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.accent }]}
                onPress={() => void handleImportText()}
              >
                <Text style={{ color: theme.onAccent, fontWeight: '600' }}>导入并启用</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  pageFrame: {
    flex: 1,
    width: '100%',
    maxWidth: 560,
    alignSelf: 'center',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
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
  headerTitle: {
    fontSize: fontSize.title,
    fontWeight: '600',
  },
  pdfBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  pdfText: {
    fontSize: 16,
    fontWeight: '700',
  },
  bookSection: {
    paddingHorizontal: spacing.lg,
    paddingTop: 10,
    paddingBottom: 18,
  },
  bookLabel: {
    fontSize: 13,
    marginBottom: 8,
  },
  bookTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  bookTitle: {
    fontSize: 19,
    fontWeight: '600',
    flex: 1,
    marginRight: 10,
  },
  modifyText: {
    fontSize: 15,
  },
  progressTrack: {
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  progressMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 10,
  },
  progressMeta: {
    fontSize: 13,
  },
  tableOuterScroll: {
    flexGrow: 1,
  },
  tableInner: {
    flex: 1,
    minWidth: '100%',
  },
  tableHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  thText: {
    fontSize: 14,
    fontWeight: '500',
  },
  tableBody: {
    paddingBottom: 32,
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: 15,
  },
  colDate: {
    width: 68,
    alignItems: 'flex-start',
  },
  colCell: {
    width: 62,
    textAlign: 'center',
  },
  dayCellText: {
    fontSize: 15,
    fontWeight: '600',
    paddingBottom: 2,
  },
  cellText: {
    fontSize: 14,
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
    maxWidth: 560,
    width: '100%',
    alignSelf: 'center',
  },
  sheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  bookOption: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    borderRadius: radius.md,
    borderWidth: 1,
    marginBottom: 10,
  },
  quotaRow: {
    marginTop: 10,
    gap: 8,
  },
  quotaPills: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  quotaPill: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radius.pill,
  },
  centerOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  dialog: {
    width: '100%',
    maxWidth: 400,
    borderRadius: radius.lg,
    padding: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  textInput: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 14,
    marginTop: 10,
  },
  dialogActions: {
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
});
