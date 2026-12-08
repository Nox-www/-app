/**
 * app/books.tsx
 * --------------------------------------------------------
 * Parro v3.02 词书计划页：
 *   - 每天固定安排 1 个新学 List，日期连续排列（Day1..DayN），绝不跳日
 *   - 切换在学词书弹窗：列表区固定高度，严格仅显示 4 本词书，超出上下滑动
 *   - 复习节奏支持预设（冲刺阶梯 / 艾宾浩斯）与完全自定义间隔天数（持久化到 PluginKVStore）
 *   - 调整界面实时推算并展示「最高单词日 xxx 个」与「完成计划所需 xxx 日」
 *   - 导入自定义词书新增 Excel (.xlsx) / CSV / TXT 文件导入（第一列单词，第二列可选释义，空则自动取内置词库简易释义）
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
import { useFocusEffect, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import type { StudyList, WordBook } from '@core/contracts/types';
import { pickAndImportExcelWordBook } from '@core/database/excelWordbookImporter';
import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  importWordBookFromText,
  listAllWordProgress,
  listStudyListsByBook,
  listWordBooks,
} from '@core/database/repositories';
import { CORE_PLUGIN_ID } from '@core/database/schema';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';
import { hapticSelection } from '@core/ui';

type SchedulePreset = 'sprint_4' | 'ebbinghaus_5' | 'custom';

interface StoredScheduleConfig {
  preset: SchedulePreset;
  customOffsets: number[];
}

const SCHEDULE_KV_KEY = 'study_plan_schedule_v1';

const PRESET_OFFSETS: Record<Exclude<SchedulePreset, 'custom'>, readonly number[]> = {
  sprint_4: [1, 2, 3, 4],
  ebbinghaus_5: [1, 2, 4, 7, 15],
};

const DEFAULT_CUSTOM_OFFSETS = [1, 2, 4, 7, 15];
const QUICK_ADD_DAYS = [1, 2, 3, 4, 7, 15, 30];

/** 固定显示 4 本词书的高度常量：4 × 62 + 3 × 8 = 272 */
const BOOK_OPTION_HEIGHT = 62;
const BOOK_OPTION_GAP = 8;
const BOOK_LIST_FIXED_HEIGHT = BOOK_OPTION_HEIGHT * 4 + BOOK_OPTION_GAP * 3;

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

function normalizeOffsets(raw: readonly number[]): number[] {
  const uniq = new Set<number>();
  for (const n of raw) {
    if (typeof n === 'number' && Number.isFinite(n)) {
      const v = Math.round(n);
      if (v >= 1 && v <= 180) uniq.add(v);
    }
  }
  return Array.from(uniq).sort((a, b) => a - b);
}

/** 根据某词书的各 List 词数与复习间隔，精确推算「最高单词日」与「完成计划所需天数」 */
function computePlanMetrics(
  bookLists: readonly StudyList[],
  offsets: readonly number[]
): { peakDailyWords: number; totalDays: number } {
  const totalLists = bookLists.length;
  if (totalLists === 0) {
    return { peakDailyWords: 0, totalDays: 0 };
  }
  const maxOffset = offsets.length > 0 ? offsets[offsets.length - 1] : 0;
  const totalDays = totalLists + maxOffset;
  let peakDailyWords = 0;

  for (let day = 1; day <= totalDays; day += 1) {
    let wordsToday = 0;
    if (day <= totalLists) {
      wordsToday += bookLists[day - 1].wordIds.length;
    }
    for (const offset of offsets) {
      const srcDay = day - offset;
      if (srcDay >= 1 && srcDay <= totalLists) {
        wordsToday += bookLists[srcDay - 1].wordIds.length;
      }
    }
    if (wordsToday > peakDailyWords) {
      peakDailyWords = wordsToday;
    }
  }

  return { peakDailyWords, totalDays };
}

export default function StudyPlanScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const settings = useAppStore((s) => s.settings);
  const setActiveBookId = useAppStore((s) => s.setActiveBookId);
  const refreshToday = useAppStore((s) => s.refreshToday);

  const [books, setBooks] = useState<WordBook[]>([]);
  const [lists, setLists] = useState<StudyList[]>([]);
  const [learnedInBook, setLearnedInBook] = useState(0);

  const [preset, setPreset] = useState<SchedulePreset>('sprint_4');
  const [customOffsets, setCustomOffsets] = useState<number[]>(DEFAULT_CUSTOM_OFFSETS);
  const [customDayInput, setCustomDayInput] = useState('');

  const [switcherOpen, setSwitcherOpen] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [importTitle, setImportTitle] = useState('');
  const [importBody, setImportBody] = useState('');
  const [importingExcel, setImportingExcel] = useState(false);

  useEffect(() => {
    void PluginKVStore.get<StoredScheduleConfig>(CORE_PLUGIN_ID, SCHEDULE_KV_KEY).then((saved) => {
      if (!saved || typeof saved !== 'object') return;
      if (
        saved.preset === 'sprint_4' ||
        saved.preset === 'ebbinghaus_5' ||
        saved.preset === 'custom'
      ) {
        setPreset(saved.preset);
      }
      if (Array.isArray(saved.customOffsets)) {
        const cleaned = normalizeOffsets(saved.customOffsets);
        if (cleaned.length > 0) setCustomOffsets(cleaned);
      }
    });
  }, []);

  const persistSchedule = useCallback((nextPreset: SchedulePreset, nextCustom: number[]) => {
    void PluginKVStore.set<StoredScheduleConfig>(CORE_PLUGIN_ID, SCHEDULE_KV_KEY, {
      preset: nextPreset,
      customOffsets: nextCustom,
    }).catch((err: unknown) => {
      console.warn('[books] 保存复习节奏失败：', err);
    });
  }, []);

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

  const reviewOffsets = useMemo(
    () => (preset === 'custom' ? customOffsets : PRESET_OFFSETS[preset]),
    [preset, customOffsets]
  );

  const { matrixRows, totalDays, peakDailyWords } = useMemo(() => {
    const totalLists = lists.length;
    if (totalLists === 0) {
      return { matrixRows: [] as PlanRow[], totalDays: 0, peakDailyWords: 0 };
    }
    const metrics = computePlanMetrics(lists, reviewOffsets);
    const renderDays = Math.min(metrics.totalDays, 60);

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
    return {
      matrixRows: rows,
      totalDays: metrics.totalDays,
      peakDailyWords: metrics.peakDailyWords,
    };
  }, [lists, reviewOffsets]);

  const handleSelectPreset = (next: SchedulePreset) => {
    hapticSelection();
    setPreset(next);
    persistSchedule(next, customOffsets);
  };

  const handleAddCustomDay = (dayVal?: number) => {
    const num =
      typeof dayVal === 'number'
        ? dayVal
        : Number.parseInt(customDayInput.trim(), 10);
    if (!Number.isFinite(num) || num < 1 || num > 180) {
      Alert.alert('天数范围无效', '请输入 1 ~ 180 之间的整数天数');
      return;
    }
    const next = normalizeOffsets([...customOffsets, num]);
    hapticSelection();
    setPreset('custom');
    setCustomOffsets(next);
    setCustomDayInput('');
    persistSchedule('custom', next);
  };

  const handleRemoveCustomDay = (dayVal: number) => {
    const next = customOffsets.filter((d) => d !== dayVal);
    hapticSelection();
    setPreset('custom');
    setCustomOffsets(next);
    persistSchedule('custom', next);
  };

  const handleImportExcel = async () => {
    if (importingExcel) return;
    setImportingExcel(true);
    try {
      const outcome = await pickAndImportExcelWordBook({
        title: importTitle.trim() || undefined,
        wordsPerList: 30,
      });
      if (outcome.cancelled) return;
      setActiveBookId(outcome.result.book.id);
      setImportTitle('');
      setImportBody('');
      setImportOpen(false);
      setSwitcherOpen(false);
      await loadPlan();
      void refreshToday();
      const fillNote =
        outcome.autoFilledCount > 0
          ? `\n其中 ${outcome.autoFilledCount} 词自动补全了内置词库简易释义`
          : '';
      const missNote =
        outcome.unmatchedCount > 0
          ? `\n另有 ${outcome.unmatchedCount} 词未填写释义且词库暂无匹配`
          : '';
      Alert.alert(
        'Excel 导入成功',
        `已创建《${outcome.result.book.title}》，共 ${outcome.result.book.totalWords} 词${fillNote}${missNote}`
      );
    } catch (error: unknown) {
      Alert.alert('导入失败', error instanceof Error ? error.message : String(error));
    } finally {
      setImportingExcel(false);
    }
  };

  const handleImportText = async () => {
    if (!importBody.trim()) {
      Alert.alert('请输入词表内容', '每行一个单词，例如：abandon v. 放弃（不填释义则自动匹配内置词库）');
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
      void refreshToday();
      Alert.alert('导入成功', `已创建《${res.book.title}》，共 ${res.book.totalWords} 词`);
    } catch (error: unknown) {
      Alert.alert('导入失败', error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.pageFrame}>
        {/* 顶栏 */}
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

          <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>词书计划</Text>

          <View style={styles.iconBtn} />
        </View>

        {/* 在学书籍卡片 */}
        <View style={styles.bookSection}>
          <Text style={[styles.bookLabel, { color: theme.textTertiary }]}>在学书籍</Text>
          <View style={styles.bookTitleRow}>
            <Text style={[styles.bookTitle, { color: theme.textPrimary }]} numberOfLines={1}>
              {activeBook?.title ?? '暂无词书'}
            </Text>
            <Pressable
              onPress={() => {
                hapticSelection();
                setSwitcherOpen(true);
              }}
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
              {learnedInBook}/{totalWords} · 最高 {peakDailyWords} 词/日
            </Text>
            <Text style={[styles.progressMeta, { color: theme.textSecondary }]}>
              完成需 {totalDays} 日
            </Text>
          </View>
        </View>

        {/* 计划矩阵表头 */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tableOuterScroll}
        >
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

      {/* 修改/切换在学词书 & 自定义复习节奏弹窗 */}
      <Modal
        visible={switcherOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setSwitcherOpen(false)}
      >
        <Pressable style={styles.sheetOverlay} onPress={() => setSwitcherOpen(false)}>
          <Pressable
            style={[
              styles.sheetCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => undefined}
          >
            <View style={styles.sheetHeaderRow}>
              <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
                切换在学词书 ({books.length})
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
                <Pressable
                  onPress={() => {
                    hapticSelection();
                    setImportOpen(true);
                  }}
                >
                  <Text style={{ color: theme.accent, fontWeight: '600', fontSize: 13 }}>
                    + 导入词书
                  </Text>
                </Pressable>
                <Pressable onPress={() => setSwitcherOpen(false)}>
                  <Text style={{ color: theme.textSecondary, fontWeight: '600', fontSize: 13 }}>
                    完成
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* 固定高度词书切换区：严格仅展示 4 本，超出上下滑动 */}
            <View style={styles.bookListViewport}>
              <ScrollView
                style={{ height: BOOK_LIST_FIXED_HEIGHT }}
                contentContainerStyle={styles.bookListContent}
                showsVerticalScrollIndicator
                nestedScrollEnabled
              >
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
                        hapticSelection();
                        setActiveBookId(book.id);
                      }}
                    >
                      <View style={{ flex: 1, marginRight: 8 }}>
                        <Text
                          style={{
                            color: selected ? theme.accent : theme.textPrimary,
                            fontWeight: '600',
                            fontSize: 14,
                          }}
                          numberOfLines={1}
                        >
                          {book.title}
                        </Text>
                        <Text
                          style={{ color: theme.textSecondary, fontSize: 12, marginTop: 2 }}
                          numberOfLines={1}
                        >
                          共 {book.totalWords} 词 · 每单元 {book.wordsPerList} 词
                        </Text>
                      </View>
                      {selected && (
                        <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 12 }}>
                          当前
                        </Text>
                      )}
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>

            {/* 实时推算卡片：最高单词日 & 完成计划所需天数 */}
            <View
              style={[
                styles.forecastCard,
                {
                  backgroundColor: theme.accentSoft,
                  borderColor: theme.cardBorder,
                },
              ]}
            >
              <View style={styles.forecastCol}>
                <Text style={[styles.forecastLabel, { color: theme.textSecondary }]}>
                  最高单词日
                </Text>
                <Text style={[styles.forecastValue, { color: theme.accent }]}>
                  {peakDailyWords}
                  <Text style={styles.forecastUnit}> 个</Text>
                </Text>
              </View>
              <View style={[styles.forecastDivider, { backgroundColor: theme.cardBorder }]} />
              <View style={styles.forecastCol}>
                <Text style={[styles.forecastLabel, { color: theme.textSecondary }]}>
                  完成计划所需
                </Text>
                <Text style={[styles.forecastValue, { color: theme.accent }]}>
                  {totalDays}
                  <Text style={styles.forecastUnit}> 日</Text>
                </Text>
              </View>
            </View>

            {/* 复习节奏：预设 + 自定义 */}
            <View style={styles.quotaRow}>
              <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '600' }}>
                复习节奏：
              </Text>
              <View style={styles.quotaPills}>
                {(
                  [
                    { key: 'sprint_4', label: '冲刺 (1/2/3/4天)' },
                    { key: 'ebbinghaus_5', label: '艾宾浩斯 (1/2/4/7/15天)' },
                    { key: 'custom', label: '自定义节奏' },
                  ] as const
                ).map((item) => {
                  const active = preset === item.key;
                  return (
                    <Pressable
                      key={item.key}
                      style={[
                        styles.quotaPill,
                        { backgroundColor: active ? theme.accent : theme.sunken },
                      ]}
                      onPress={() => handleSelectPreset(item.key)}
                    >
                      <Text
                        style={{
                          color: active ? theme.onAccent : theme.textPrimary,
                          fontWeight: '600',
                          fontSize: 12,
                        }}
                      >
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {preset === 'custom' && (
                <View style={styles.customScheduleBox}>
                  <View style={styles.customTagWrap}>
                    {customOffsets.length === 0 ? (
                      <Text style={{ color: theme.textTertiary, fontSize: 12 }}>
                        当前无复习列（仅每日新学），可在下方添加间隔天数
                      </Text>
                    ) : (
                      customOffsets.map((d) => (
                        <Pressable
                          key={d}
                          onPress={() => handleRemoveCustomDay(d)}
                          style={[
                            styles.customDayTag,
                            {
                              backgroundColor: theme.sunken,
                              borderColor: theme.cardBorder,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: theme.textPrimary,
                              fontSize: 12,
                              fontWeight: '600',
                            }}
                          >
                            {d}天后
                          </Text>
                          <LineIcon name="x" size={11} color={theme.textTertiary} />
                        </Pressable>
                      ))
                    )}
                  </View>

                  <View style={styles.customAddRow}>
                    <TextInput
                      value={customDayInput}
                      onChangeText={(t) => setCustomDayInput(t.replace(/[^\d]/g, ''))}
                      keyboardType="number-pad"
                      placeholder="输入天数（如 3 / 10 / 30）"
                      placeholderTextColor={theme.textTertiary}
                      style={[
                        styles.customDayInput,
                        {
                          backgroundColor: theme.sunken,
                          color: theme.textPrimary,
                          borderColor: theme.cardBorder,
                        },
                      ]}
                    />
                    <Pressable
                      style={[styles.customAddBtn, { backgroundColor: theme.accent }]}
                      onPress={() => handleAddCustomDay()}
                    >
                      <Text style={{ color: theme.onAccent, fontSize: 12, fontWeight: '700' }}>
                        + 添加
                      </Text>
                    </Pressable>
                  </View>

                  <View style={styles.quickDaysRow}>
                    {QUICK_ADD_DAYS.map((d) => {
                      const added = customOffsets.includes(d);
                      return (
                        <Pressable
                          key={d}
                          onPress={() =>
                            added ? handleRemoveCustomDay(d) : handleAddCustomDay(d)
                          }
                          style={[
                            styles.quickDayChip,
                            {
                              backgroundColor: added ? theme.accentSoft : theme.sunken,
                              borderColor: added ? theme.accent : 'transparent',
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: added ? theme.accent : theme.textSecondary,
                              fontSize: 11,
                              fontWeight: '600',
                            }}
                          >
                            {added ? `${d}天` : `+${d}天`}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              )}
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 导入自定义词书弹窗（支持 Excel .xlsx / CSV 文件导入 + 文本粘贴） */}
      <Modal
        visible={importOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setImportOpen(false)}
      >
        <Pressable style={styles.centerOverlay} onPress={() => setImportOpen(false)}>
          <Pressable
            style={[
              styles.dialog,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => undefined}
          >
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>导入自定义词书</Text>

            <TextInput
              value={importTitle}
              onChangeText={setImportTitle}
              placeholder="词书名称（可选，留空自动使用文件名）"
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

            {/* Excel / CSV 一键导入卡片 */}
            <Pressable
              style={[
                styles.excelImportBtn,
                {
                  backgroundColor: theme.accentSoft,
                  borderColor: theme.cardBorder,
                },
              ]}
              disabled={importingExcel}
              onPress={() => void handleImportExcel()}
            >
              <View style={styles.excelImportHeader}>
                {importingExcel ? (
                  <ActivityIndicator size="small" color={theme.accent} />
                ) : (
                  <LineIcon name="upload" size={16} color={theme.accent} />
                )}
                <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 14 }}>
                  {importingExcel ? '正在解析表格并匹配词库…' : '从 Excel / CSV 文件导入'}
                </Text>
              </View>
              <Text style={{ color: theme.textSecondary, fontSize: 11, lineHeight: 16 }}>
                支持 .xlsx / .csv / .txt · 每行一词，第一列单词，第二列释义（可不填，自动采用内置词库简易释义）
              </Text>
            </Pressable>

            <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 12 }}>
              或直接粘贴文本词表：
            </Text>
            <TextInput
              value={importBody}
              onChangeText={setImportBody}
              multiline
              placeholder={'每行一个词，释义可填可不填：\nabandon v. 放弃\nabstract\nephemeral adj. 短暂的'}
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.textInput,
                {
                  height: 108,
                  marginTop: 6,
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
                <Text style={{ color: theme.onAccent, fontWeight: '600' }}>导入粘贴文本</Text>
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
  headerTitle: {
    fontSize: fontSize.title,
    fontWeight: '600',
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
    paddingBottom: 26,
    borderTopWidth: StyleSheet.hairlineWidth,
    maxWidth: 560,
    width: '100%',
    alignSelf: 'center',
  },
  sheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  bookListViewport: {
    height: BOOK_LIST_FIXED_HEIGHT,
    overflow: 'hidden',
  },
  bookListContent: {
    gap: BOOK_OPTION_GAP,
  },
  bookOption: {
    height: BOOK_OPTION_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  forecastCard: {
    marginTop: 12,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 10,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
  },
  forecastCol: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
  },
  forecastDivider: {
    width: StyleSheet.hairlineWidth,
    height: 30,
  },
  forecastLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  forecastValue: {
    fontSize: 19,
    fontWeight: '800',
  },
  forecastUnit: {
    fontSize: 12,
    fontWeight: '600',
  },
  quotaRow: {
    marginTop: 12,
    gap: 8,
  },
  quotaPills: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  quotaPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.pill,
  },
  customScheduleBox: {
    marginTop: 4,
    gap: 8,
  },
  customTagWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  customDayTag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  customAddRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  customDayInput: {
    flex: 1,
    height: 36,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 13,
  },
  customAddBtn: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickDaysRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  quickDayChip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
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
    maxWidth: 410,
    borderRadius: radius.lg,
    padding: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  excelImportBtn: {
    marginTop: 12,
    borderRadius: radius.md,
    borderWidth: 1,
    padding: 12,
    gap: 6,
  },
  excelImportHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  textInput: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 11,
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
