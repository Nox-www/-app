/**
 * app/(tabs)/profile.tsx
 * --------------------------------------------------------
 * Parro V3.5 「我的」极简主页：
 *   - 顶部大卡片「当前词书进度」：
 *       · 左侧自适应进度圆环（含百分比数字）+ 当前词书名 / 当前单元 / 本书已学比例 + 右侧「换词书 ›」
 *       · 三列核心卡：本书已学 / 坚持天数 / 本书词数
 *       · 本书四色掌握度分布条（● 熟知 / ● 认识 / ● 模糊 / ● 不熟 一一对应）
 *       · 卡片底部大目标总进度条（如 英语4级总目标 29 / 4500，点击可前往「设置」调整大目标）
 *   - 2 个马卡龙入口格：[词书计划] / [词本]
 *   - 单行「设置 ›」（有新版本时展示徽标） + 底部 WebDAV 轻量同步行
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import {
  listAllWordProgress,
  listStudyListsByBook,
  listWordBooks,
} from '@core/database/repositories';
import { loadStarredWordMap } from '@core/database/starredWords';
import { eventBus } from '@core/event-bus/EventBus';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import {
  collectFullDayCheckInDates,
  computeConsecutiveStreakDays,
  formatDayPillLabel,
} from '@core/scheduler/bookPlanCalendar';
import {
  collectAllBooksDayCheckInDates,
  loadOrMigrateBookPlan,
} from '@core/scheduler/flexiblePlanRepository';
import { loadActiveReviewOffsets } from '@core/scheduler/reviewScheduleConfig';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { hslToHex, radius } from '@core/theme/theme';
import { Card, hapticSelection } from '@core/ui';
import { useAppUpdateStore } from '@core/update/UpdateService';
import {
  listQuizHistoryRecords,
  subscribeQuizHistory,
} from '@features/ext-quiz-center';
import { useSyncSettingsStore } from '@features/ext-sync-settings/syncStore';

function formatRelativeSync(ts: number): string {
  if (!ts || ts <= 0) return '尚未同步';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

/**
 * 自适应双色进度圆环（含居中百分比）：
 *   - 12 点钟方向起点，严格按逆时针积累进度，两端带平滑半圆形圆帽
 *   - 轨底与进度色均随当前主题背景动态自适应
 */
function AdaptiveProgressRing({
  pct,
  label,
  size = 58,
  stroke = 5.5,
}: {
  pct: number;
  label: string;
  size?: number;
  stroke?: number;
}) {
  const theme = useAppTheme();
  const clamped = Math.max(0, Math.min(100, pct));
  const half = size / 2;

  const trackColor =
    theme.mode === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(15, 23, 42, 0.12)';
  const arcColor =
    theme.mode === 'dark'
      ? hslToHex(theme.hue, 52, 72)
      : hslToHex(theme.hue, 58, 38);

  const leftSweepDeg = Math.min(clamped, 50) * 3.6;
  const leftRotate = 45 - leftSweepDeg;

  const rightSweepDeg = clamped > 50 ? ((clamped - 50) / 50) * 180 : 0;
  const rightRotate = 45 - rightSweepDeg;

  const centerR = (size - stroke) / 2;
  const theta = (clamped / 100) * Math.PI * 2;
  const startCapLeft = half - stroke / 2;
  const startCapTop = half - centerR - stroke / 2;
  const endCapLeft = half - centerR * Math.sin(theta) - stroke / 2;
  const endCapTop = half - centerR * Math.cos(theta) - stroke / 2;

  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <View
        style={{
          position: 'absolute',
          width: size,
          height: size,
          borderRadius: half,
          borderWidth: stroke,
          borderColor: trackColor,
        }}
      />

      {clamped > 0 && (
        <View
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: half,
            height: size,
            overflow: 'hidden',
          }}
        >
          <View
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: size,
              height: size,
              borderRadius: half,
              borderWidth: stroke,
              borderColor: 'transparent',
              borderTopColor: arcColor,
              borderRightColor: arcColor,
              transform: [{ rotate: `${leftRotate}deg` }],
            }}
          />
        </View>
      )}

      {clamped > 50 && (
        <View
          style={{
            position: 'absolute',
            top: 0,
            right: 0,
            width: half,
            height: size,
            overflow: 'hidden',
          }}
        >
          <View
            style={{
              position: 'absolute',
              top: 0,
              right: 0,
              width: size,
              height: size,
              borderRadius: half,
              borderWidth: stroke,
              borderColor: 'transparent',
              borderBottomColor: arcColor,
              borderLeftColor: arcColor,
              transform: [{ rotate: `${rightRotate}deg` }],
            }}
          />
        </View>
      )}

      {clamped > 0 && clamped < 100 && (
        <>
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: startCapLeft,
              top: startCapTop,
              width: stroke,
              height: stroke,
              borderRadius: stroke / 2,
              backgroundColor: arcColor,
            }}
          />
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: endCapLeft,
              top: endCapTop,
              width: stroke,
              height: stroke,
              borderRadius: stroke / 2,
              backgroundColor: arcColor,
            }}
          />
        </>
      )}

      <Text
        style={{
          color: theme.textPrimary,
          fontSize: 12,
          fontWeight: '800',
          letterSpacing: -0.3,
        }}
        numberOfLines={1}
      >
        {label}
      </Text>
    </View>
  );
}

export default function ParroProfileScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const activeBookId = useAppStore((s) => s.settings.activeBookId);
  const dailyNewListQuota = useAppStore((s) => s.settings.dailyNewListQuota);
  const planRevision = useAppStore((s) => s.planRevision);
  const tomorrowExtraCount = useAppStore((s) => s.tomorrowExtraCount);
  const targetVocabGoal = useAppStore((s) => s.settings.targetVocabGoal);

  const syncHydrate = useSyncSettingsStore((s) => s.hydrate);
  const syncNow = useSyncSettingsStore((s) => s.syncNow);
  const lastSyncAt = useSyncSettingsStore((s) => s.lastSyncAt);
  const syncBusy = useSyncSettingsStore((s) => s.busy);
  const syncSaved = useSyncSettingsStore((s) => s.saved);
  const hasAppUpdate = useAppUpdateStore((s) => s.hasUpdate);
  const latestTag = useAppUpdateStore((s) => s.latestRelease?.tagName ?? null);

  const [activeBookTitle, setActiveBookTitle] = useState('未选择词书');
  const [currentDayLabel, setCurrentDayLabel] = useState('Day 1');
  const [bookTotalWords, setBookTotalWords] = useState(0);
  const [bookLearnedCount, setBookLearnedCount] = useState(0);
  const [totalLearnedCount, setTotalLearnedCount] = useState(0);
  const [notebookCount, setNotebookCount] = useState(0);
  const [checkedInDaysCount, setCheckedInDaysCount] = useState(0);
  const [consecutiveStreakDays, setConsecutiveStreakDays] = useState(0);
  const [quizHistoryCount, setQuizHistoryCount] = useState(0);
  const [latestQuizErrPct, setLatestQuizErrPct] = useState<number | null>(null);
  const [bookMasteryDist, setBookMasteryDist] = useState({
    mastered: 0,
    known: 0,
    fuzzy: 0,
    unfamiliar: 0,
  });

  const [syncRefreshTick, setSyncRefreshTick] = useState(0);

  useEffect(() => {
    void syncHydrate();
    const unsubSync = eventBus.on('sync:completed', () => {
      setSyncRefreshTick((t) => t + 1);
    });
    const unsubQuiz = subscribeQuizHistory(() => {
      setSyncRefreshTick((t) => t + 1);
    });
    return () => {
      unsubSync();
      unsubQuiz();
    };
  }, [syncHydrate]);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      void (async () => {
        try {
          const [allProgress, allBooks, reviewOffsets, starredMap, quizRecords] = await Promise.all([
            listAllWordProgress(),
            listWordBooks(),
            loadActiveReviewOffsets(),
            loadStarredWordMap(true),
            listQuizHistoryRecords('desc', true).catch(() => []),
          ]);

          const activeBook =
            allBooks.find((b) => b.id === activeBookId) ?? allBooks[0] ?? null;
          const bookLists = activeBook
            ? await listStudyListsByBook(activeBook.id)
            : [];

          const bookWordIdSet = new Set<string>();
          for (const l of bookLists) {
            for (const wid of l.wordIds) bookWordIdSet.add(wid);
          }

          let globalLearned = 0;
          let bMastered = 0;
          let bKnown = 0;
          let bFuzzy = 0;
          let bUnfamiliar = 0;
          const countedLearnedIds = new Set<string>();

          for (const p of allProgress) {
            let bucket: 'mastered' | 'known' | 'fuzzy' | 'unfamiliar' | null = null;
            if (p.colorTag === 'mastered_green') {
              bucket = 'mastered';
            } else if (p.colorTag === 'known_blue') {
              bucket = 'known';
            } else if (p.colorTag === 'fuzzy_yellow') {
              bucket = 'fuzzy';
            } else if (
              p.colorTag === 'unfamiliar_red' ||
              (p.unfamiliarCount ?? 0) > 0 ||
              starredMap[p.wordId] === true
            ) {
              bucket = 'unfamiliar';
            } else if (p.totalReviewCount > 0) {
              bucket = 'known';
            }

            if (bucket !== null) {
              countedLearnedIds.add(p.wordId);
              globalLearned += 1;
              if (bookWordIdSet.has(p.wordId)) {
                if (bucket === 'mastered') bMastered += 1;
                else if (bucket === 'known') bKnown += 1;
                else if (bucket === 'fuzzy') bFuzzy += 1;
                else bUnfamiliar += 1;
              }
            }
          }

          // 已星标但尚未产生 word_progress 行的词同样计入已学单词（与词本「已学单词」口径一致）
          for (const wid of Object.keys(starredMap)) {
            if (!starredMap[wid] || countedLearnedIds.has(wid)) continue;
            countedLearnedIds.add(wid);
            globalLearned += 1;
            if (bookWordIdSet.has(wid)) {
              bUnfamiliar += 1;
            }
          }

          const nb = globalLearned;

          const todayLimit = todayDateKey();
          let activeDayLabel = 'Day 1';
          let activeBookDayDates: Record<string, string> = {};
          if (activeBook) {
            const loaded = await loadOrMigrateBookPlan({
              bookId: activeBook.id,
              lists: bookLists,
              reviewIntervals: reviewOffsets,
              dailyNewListQuota,
              todayKey: todayLimit,
              activateTodayIfNeeded: false,
            });
            activeBookDayDates = loaded.completedDayDates;
            activeDayLabel = formatDayPillLabel(
              loaded.activeDay,
              loaded.completedDayDates[String(loaded.activeDay)]
            );
          }

          const allBookDayDates = await collectAllBooksDayCheckInDates();
          if (activeBook) {
            allBookDayDates[activeBook.id] = {
              ...(allBookDayDates[activeBook.id] ?? {}),
              ...activeBookDayDates,
            };
          }
          const fullDayCheckInDates = collectFullDayCheckInDates(allBookDayDates, todayLimit);
          const streak = computeConsecutiveStreakDays(fullDayCheckInDates, todayLimit);

          if (!alive) return;
          const bookTotal =
            bookWordIdSet.size > 0
              ? bookWordIdSet.size
              : activeBook?.totalWords ?? 0;
          const bookLearned = bMastered + bKnown + bFuzzy + bUnfamiliar;

          setActiveBookTitle(activeBook?.title ?? '未选择词书');
          setCurrentDayLabel(activeDayLabel);
          setBookTotalWords(bookTotal);
          setBookLearnedCount(bookLearned);
          setTotalLearnedCount(globalLearned);
          setNotebookCount(nb);
          setCheckedInDaysCount(fullDayCheckInDates.length);
          setConsecutiveStreakDays(streak);
          setQuizHistoryCount(quizRecords.length);
          setLatestQuizErrPct(
            quizRecords.length > 0 ? quizRecords[0].metrics.weightedErrorPct : null
          );
          setBookMasteryDist({
            mastered: bMastered,
            known: bKnown,
            fuzzy: bFuzzy,
            unfamiliar: bUnfamiliar,
          });
        } catch {
          // ignore
        }
      })();
      return () => {
        alive = false;
      };
    }, [activeBookId, dailyNewListQuota, planRevision, syncRefreshTick])
  );

  const bookRawPct =
    bookTotalWords > 0
      ? Math.min(100, (bookLearnedCount / bookTotalWords) * 100)
      : 0;
  const bookPctLabel =
    bookRawPct === 0
      ? '0%'
      : bookRawPct < 1
        ? `${bookRawPct.toFixed(1)}%`
        : `${Math.round(bookRawPct)}%`;

  const goalPct =
    targetVocabGoal.count > 0
      ? Math.min(100, (totalLearnedCount / targetVocabGoal.count) * 100)
      : 0;

  const syncConfigured = Boolean(syncSaved.enabled && syncSaved.baseUrl.trim());
  const [syncTip, setSyncTip] = useState<string | null>(null);

  const handleSyncPress = async () => {
    hapticSelection();
    if (!syncConfigured) {
      router.push({ pathname: '/settings', params: { expand: 'sync' } });
      return;
    }
    setSyncTip(null);
    await syncNow();
    const { errorMessage, lastMessage } = useSyncSettingsStore.getState();
    if (errorMessage) {
      setSyncTip(errorMessage);
    } else if (lastMessage) {
      setSyncTip(lastMessage);
      setTimeout(() => setSyncTip((curr) => (curr === lastMessage ? null : curr)), 3200);
    }
  };

  const segments = [
    { key: 'mastered', label: '熟知', count: bookMasteryDist.mastered, color: theme.swipeMaster },
    { key: 'known', label: '认识', count: bookMasteryDist.known, color: theme.swipeEdit },
    { key: 'fuzzy', label: '模糊', count: bookMasteryDist.fuzzy, color: theme.swipeStar },
    { key: 'unfamiliar', label: '不熟', count: bookMasteryDist.unfamiliar, color: theme.swipeMinus },
  ] as const;

  const hasBookMastery =
    bookMasteryDist.mastered +
      bookMasteryDist.known +
      bookMasteryDist.fuzzy +
      bookMasteryDist.unfamiliar >
    0;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      <View style={styles.topBar}>
        <Text style={[styles.pageTitle, { color: theme.textPrimary }]}>我的</Text>
      </View>

      <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
        {/* 顶部大卡片：当前词书进度 + 三列统计 + 四色掌握度 + 底部大目标条 */}
        <Card style={styles.heroCard}>
          <Text style={[styles.cardSectionTitle, { color: theme.textPrimary }]}>
            当前词书进度
          </Text>

          <View style={styles.heroTop}>
            <AdaptiveProgressRing pct={bookRawPct} label={bookPctLabel} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.brandName, { color: theme.textPrimary }]}>当前词书</Text>
              <Text
                style={{ color: theme.textSecondary, fontSize: 12.5, marginTop: 2 }}
                numberOfLines={1}
              >
                {activeBookTitle} · {currentDayLabel}
              </Text>
              <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 1 }}>
                已学 {bookLearnedCount} / {bookTotalWords} 词
              </Text>
            </View>
            <Pressable
              hitSlop={8}
              style={styles.switchBookBtn}
              onPress={() => {
                hapticSelection();
                router.push('/books');
              }}
            >
              <Text style={{ color: theme.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
                换词书
              </Text>
              <LineIcon name="chevron-right" size={14} color={theme.textSecondary} />
            </Pressable>
          </View>

          <View style={styles.statsRow}>
            <View style={[styles.statBox, { backgroundColor: theme.sunken }]}>
              <Text style={[styles.statVal, { color: theme.textPrimary }]}>
                {bookLearnedCount}
              </Text>
              <Text style={[styles.statLabel, { color: theme.textSecondary }]}>本书已学</Text>
            </View>
            <View style={[styles.statBox, { backgroundColor: theme.semantic.peach.bg }]}>
              <Text style={[styles.statVal, { color: theme.semantic.peach.fg }]}>
                {checkedInDaysCount}天
              </Text>
              <Text style={[styles.statLabel, { color: theme.semantic.peach.fg }]}>
                {consecutiveStreakDays > 0 ? `打卡 · 连续${consecutiveStreakDays}天` : '打卡天数'}
              </Text>
            </View>
            <View style={[styles.statBox, { backgroundColor: theme.accentSoft }]}>
              <Text style={[styles.statVal, { color: theme.textPrimary }]}>
                {bookTotalWords}
              </Text>
              <Text style={[styles.statLabel, { color: theme.textSecondary }]}>本书词数</Text>
            </View>
          </View>

          {/* 四色记忆掌握度分布条（色块与下方圆点图例严格一一对应，总和严格等于本书已学） */}
          <View style={{ marginTop: 12, gap: 7 }}>
            <View
              style={{
                height: 6,
                borderRadius: 999,
                backgroundColor: theme.sunken,
                flexDirection: 'row',
                overflow: 'hidden',
                gap: 1.5,
              }}
            >
              {hasBookMastery
                ? segments.map((seg) =>
                    seg.count > 0 ? (
                      <View
                        key={seg.key}
                        style={{
                          flex: seg.count,
                          backgroundColor: seg.color,
                        }}
                      />
                    ) : null
                  )
                : null}
            </View>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              {segments.map((seg) => (
                <View key={seg.key} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                  <View
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 3.5,
                      backgroundColor: seg.color,
                    }}
                  />
                  <Text style={{ fontSize: 11, color: theme.textSecondary, fontWeight: '500' }}>
                    {seg.label} {seg.count}
                  </Text>
                </View>
              ))}
            </View>
          </View>

          {/* 大目标总进度条（仅点击「XX总目标」文字跳转「设置 → 学习」调整大目标词汇量） */}
          <View style={[styles.goalBarWrap, { borderTopColor: theme.divider }]}>
            <View style={styles.goalBarHeader}>
              <Pressable
                onPress={() => {
                  hapticSelection();
                  router.push('/settings');
                }}
              >
                <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '700' }}>
                  {targetVocabGoal.label}总目标
                </Text>
              </Pressable>
              <Text style={{ color: theme.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
                {totalLearnedCount} / {targetVocabGoal.count}
              </Text>
            </View>
            <View style={[styles.goalTrack, { backgroundColor: theme.sunken }]}>
              <View
                style={[
                  styles.goalFill,
                  {
                    backgroundColor: theme.accent,
                    width:
                      totalLearnedCount > 0
                        ? `${Math.max(2.5, goalPct)}%`
                        : '0%',
                  },
                ]}
              />
            </View>
          </View>
        </Card>

        {/* 2×2 四个等大功能卡片：[词书计划] [词本] / [测验] [设置] */}
        <View style={styles.twoGrid}>
          <Pressable
            style={({ pressed }) => [
              styles.entryCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => {
              hapticSelection();
              router.push('/books');
            }}
          >
            <View style={[styles.entryIcon, { backgroundColor: theme.mint }]}>
              <LineIcon name="book-open" size={20} color={theme.onMint} />
            </View>
            <Text style={[styles.entryTitle, { color: theme.textPrimary }]}>词书计划</Text>
            <Text style={[styles.entrySub, { color: theme.textSecondary }]} numberOfLines={1}>
              切换词书 · 复习日程
            </Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.entryCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => {
              hapticSelection();
              router.push('/my-content');
            }}
          >
            <View style={[styles.entryIcon, { backgroundColor: theme.semantic.lemon.bg }]}>
              <LineIcon name="bookmark" size={20} color={theme.semantic.lemon.fg} />
            </View>
            <Text style={[styles.entryTitle, { color: theme.textPrimary }]}>词本</Text>
            <Text style={[styles.entrySub, { color: theme.textSecondary }]} numberOfLines={1}>
              {notebookCount} 已学 · {tomorrowExtraCount} 加餐
            </Text>
          </Pressable>
        </View>

        <View style={styles.twoGrid}>
          <Pressable
            accessibilityLabel="测验"
            style={({ pressed }) => [
              styles.entryCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => {
              hapticSelection();
              router.push('/quiz-center');
            }}
          >
            <View style={[styles.entryIcon, { backgroundColor: theme.semantic.pink.bg }]}>
              <LineIcon name="edit-3" size={20} color={theme.semantic.pink.fg} />
            </View>
            <Text style={[styles.entryTitle, { color: theme.textPrimary }]}>测验</Text>
            <Text style={[styles.entrySub, { color: theme.textSecondary }]} numberOfLines={1}>
              {quizHistoryCount > 0
                ? `${quizHistoryCount} 次记录${latestQuizErrPct !== null ? ` · 近错 ${latestQuizErrPct}%` : ''}`
                : '专练 · 历史 · 诊断考'}
            </Text>
          </Pressable>

          <Pressable
            accessibilityLabel="设置"
            style={({ pressed }) => [
              styles.entryCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => {
              hapticSelection();
              router.push('/settings');
            }}
          >
            <View style={styles.entryTopRow}>
              <View style={[styles.entryIcon, { backgroundColor: theme.sunken }]}>
                <LineIcon name="sliders" size={20} color={theme.accent} />
              </View>
              {hasAppUpdate ? (
                <View
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    borderRadius: 999,
                    backgroundColor: theme.semantic.pink.bg,
                  }}
                >
                  <Text style={{ color: theme.semantic.pink.fg, fontSize: 10, fontWeight: '700' }}>
                    新版 {latestTag ?? ''}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text style={[styles.entryTitle, { color: theme.textPrimary }]}>设置</Text>
            <Text style={[styles.entrySub, { color: theme.textSecondary }]} numberOfLines={1}>
              主题 · 发音 · AI 与备份
            </Text>
          </Pressable>
        </View>

        {/* 底部轻量同步状态行 */}
        <Pressable
          style={styles.syncRow}
          disabled={syncBusy === 'sync'}
          onPress={() => void handleSyncPress()}
        >
          {syncBusy === 'sync' ? (
            <ActivityIndicator size="small" color={theme.accent} />
          ) : (
            <>
              <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                {syncConfigured
                  ? lastSyncAt > 0
                    ? `已同步 · ${formatRelativeSync(lastSyncAt)}`
                    : '网盘已配置 · 点击立即同步'
                  : '未配置网盘 · 点击去设置同步'}
              </Text>
              <LineIcon
                name={syncConfigured ? 'refresh-cw' : 'cloud'}
                size={14}
                color={theme.accent}
              />
            </>
          )}
        </Pressable>
        {syncTip ? (
          <Text
            style={{
              color: theme.textSecondary,
              fontSize: 12,
              textAlign: 'center',
              paddingHorizontal: 12,
              lineHeight: 18,
            }}
          >
            {syncTip}
          </Text>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 44,
    paddingHorizontal: 20,
    justifyContent: 'center',
  },
  pageTitle: {
    fontSize: 24,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  body: {
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 28,
    gap: 14,
  },
  heroCard: {
    padding: 18,
  },
  cardSectionTitle: {
    fontSize: 15,
    fontWeight: '800',
    marginBottom: 12,
  },
  heroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginBottom: 16,
  },
  brandName: {
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: -0.2,
  },
  switchBookBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingVertical: 4,
    paddingLeft: 6,
  },
  statsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  statBox: {
    flex: 1,
    borderRadius: radius.md,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statVal: {
    fontSize: 18,
    fontWeight: '800',
  },
  statLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 3,
  },
  goalBarWrap: {
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 7,
  },
  goalBarHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  goalTrack: {
    height: 4.5,
    borderRadius: 999,
    overflow: 'hidden',
  },
  goalFill: {
    height: '100%',
    borderRadius: 999,
  },
  twoGrid: {
    flexDirection: 'row',
    gap: 12,
  },
  entryCard: {
    flex: 1,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 6,
  },
  entryTopRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 6,
  },
  entryIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  entryTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  entrySub: {
    fontSize: 12,
  },
  settingsRow: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  settingsLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
  },
  settingsIconBox: {
    width: 38,
    height: 38,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  syncRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
  },
});
