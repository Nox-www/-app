/**
 * app/quiz-center.tsx
 * --------------------------------------------------------
 * Parro「我的 → 测验」统一测验中心：
 *   - 上半区：6 大测验范围（AI 推荐 / 全部已学单词 / 指定 List / 熟知词 / 星标词 / 按不熟度排行）
 *       · 点选任一项可配置参数并选择「闪卡」「拼写测验」「选择测验」
 *   - 中区：「历史测验」大卡片（默认直览前 3 次，卡片内支持滚动查看更多；点击大框进入完整历史页，单击单条进分析报告页）
 *   - 下区：「测验错误百分比」趋势曲线图大卡片（横轴时间、纵轴百分比、可点选节点跳转报告）
 *   - 底部居中突出按钮：「综合诊断考」（比普通 6 项测验更正式，接入外部 AI 框架组卷）
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon, type LineIconName } from '@core/components/LineIcon';
import type { StudyList } from '@core/contracts/types';
import {
  listAllWordProgress,
  listStudyListsByBook,
  listWordBooks,
} from '@core/database/repositories';
import { loadStarredWordMap } from '@core/database/starredWords';
import { eventBus } from '@core/event-bus/EventBus';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';
import { ToastBanner, hapticSelection } from '@core/ui';
import {
  ErrorRateTrendChart,
  buildRecommendedQuizDeck,
  formatQuizSessionTitle,
  getExternalQuizAiStatus,
  listQuizHistoryRecords,
  subscribeQuizHistory,
  type ExternalQuizAiStatusSummary,
  type QuizSessionRecord,
} from '@features/ext-quiz-center';

type ScopeOptionKey =
  | 'ai_recommend'
  | 'notebook'
  | 'list'
  | 'mastered'
  | 'starred'
  | 'unfamiliar_rank';

export default function QuizCenterScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const activeBookId = useAppStore((s) => s.settings.activeBookId);

  const [counts, setCounts] = useState({
    learned: 0,
    mastered: 0,
    starred: 0,
    unfamiliar: 0,
  });
  const [bookTitle, setBookTitle] = useState('当前词书');
  const [bookLists, setBookLists] = useState<StudyList[]>([]);
  const [records, setRecords] = useState<QuizSessionRecord[]>([]);
  const [aiStatus, setAiStatus] = useState<ExternalQuizAiStatusSummary>({
    ready: false,
    mode: 'unconfigured',
    displayName: '外部 AI 助教',
  });
  const [refreshTick, setRefreshTick] = useState(0);

  // 范围配置与模式选择 Sheet
  const [activeScope, setActiveScope] = useState<ScopeOptionKey | null>(null);
  const [selectedListId, setSelectedListId] = useState<string>('');
  const [aiTargetCount, setAiTargetCount] = useState<number>(30);
  const [rankLimit, setRankLimit] = useState<number | null>(30);
  const [rankKeepOrder, setRankKeepOrder] = useState<boolean>(true);
  const [launching, setLaunching] = useState(false);

  // 底部居中「综合诊断考」弹窗
  const [diagSheetOpen, setDiagSheetOpen] = useState(false);
  const [diagMode, setDiagMode] = useState<'spelling' | 'choice'>('spelling');
  const [diagCount, setDiagCount] = useState<number>(40);

  const [toast, setToast] = useState<string | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 2200);
  }, []);

  useEffect(() => {
    const unsubHistory = subscribeQuizHistory(() => setRefreshTick((t) => t + 1));
    const unsubSync = eventBus.on('sync:completed', () => setRefreshTick((t) => t + 1));
    return () => {
      unsubHistory();
      unsubSync();
    };
  }, []);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      void (async () => {
        try {
          const [allProg, starredMap, books, historyList, extStatus] = await Promise.all([
            listAllWordProgress(),
            loadStarredWordMap(true),
            listWordBooks(),
            listQuizHistoryRecords('desc', true),
            getExternalQuizAiStatus(),
          ]);
          const activeBook = books.find((b) => b.id === activeBookId) ?? books[0] ?? null;
          const lists = activeBook ? await listStudyListsByBook(activeBook.id) : [];

          const learnedSet = new Set<string>();
          let mastered = 0;
          let unfamiliar = 0;
          for (const p of allProg) {
            if (p.colorTag === 'mastered_green') {
              mastered += 1;
              learnedSet.add(p.wordId);
            } else if (
              p.colorTag !== 'unlearned' ||
              p.totalReviewCount > 0 ||
              (p.unfamiliarCount ?? 0) > 0
            ) {
              learnedSet.add(p.wordId);
            }
            if ((p.unfamiliarCount ?? 0) > 0 && p.colorTag !== 'mastered_green') {
              unfamiliar += 1;
            }
          }
          const starredKeys = Object.keys(starredMap).filter((k) => starredMap[k] === true);
          for (const wid of starredKeys) learnedSet.add(wid);

          if (!alive) return;
          setCounts({
            learned: learnedSet.size,
            mastered,
            starred: starredKeys.length,
            unfamiliar,
          });
          setBookTitle(activeBook?.title ?? '当前词书');
          setBookLists(lists);
          setSelectedListId((prev) =>
            prev && lists.some((l) => l.id === prev) ? prev : lists[0]?.id ?? ''
          );
          setRecords(historyList);
          setAiStatus(extStatus);
        } catch {
          // ignore
        }
      })();
      return () => {
        alive = false;
      };
    }, [activeBookId, refreshTick])
  );

  const scopeCards: Array<{
    key: ScopeOptionKey;
    title: string;
    sub: string;
    icon: LineIconName;
    iconBg: string;
    iconFg: string;
  }> = [
    {
      key: 'ai_recommend',
      title: 'AI 推荐',
      sub: aiStatus.ready
        ? `${aiStatus.displayName} · 秒开`
        : '薄弱词精选 · 可接任意 AI',
      icon: 'cpu',
      iconBg: theme.mint,
      iconFg: theme.onMint,
    },
    {
      key: 'notebook',
      title: '全部已学单词',
      sub: `共 ${counts.learned} 词`,
      icon: 'layers',
      iconBg: theme.accentSoft,
      iconFg: theme.accent,
    },
    {
      key: 'list',
      title: '指定 List',
      sub: `${bookTitle} · ${bookLists.length} 组`,
      icon: 'list',
      iconBg: theme.semantic.mintGreen.bg,
      iconFg: theme.semantic.mintGreen.fg,
    },
    {
      key: 'mastered',
      title: '熟知词',
      sub: `共 ${counts.mastered} 词`,
      icon: 'award',
      iconBg: theme.semantic.peach.bg,
      iconFg: theme.semantic.peach.fg,
    },
    {
      key: 'starred',
      title: '星标词',
      sub: `共 ${counts.starred} 词`,
      icon: 'star',
      iconBg: theme.semantic.lemon.bg,
      iconFg: theme.semantic.lemon.fg,
    },
    {
      key: 'unfamiliar_rank',
      title: '按不熟度排行',
      sub: `不熟词 ${counts.unfamiliar} 个`,
      icon: 'zap',
      iconBg: theme.semantic.pink.bg,
      iconFg: theme.semantic.pink.fg,
    },
  ];

  const handleLaunchMode = async (mode: 'flashcard' | 'spelling' | 'choice') => {
    if (!activeScope || launching) return;
    hapticSelection();

    if (activeScope === 'notebook' && counts.learned === 0) {
      showToast('还没有已学单词，先去首页背几个词吧');
      return;
    }
    if (activeScope === 'mastered' && counts.mastered === 0) {
      showToast('还没有熟知词');
      return;
    }
    if (activeScope === 'starred' && counts.starred === 0) {
      showToast('还没有星标单词');
      return;
    }
    if (activeScope === 'unfamiliar_rank' && counts.unfamiliar === 0) {
      showToast('当前没有标记不熟的单词');
      return;
    }
    if (activeScope === 'list' && !selectedListId) {
      showToast('请先选择一个 List');
      return;
    }

    setLaunching(true);
    try {
      if (activeScope === 'ai_recommend') {
        const deck = await buildRecommendedQuizDeck({
          purpose: 'ai_recommend',
          bookId: activeBookId,
          targetCount: aiTargetCount,
          latestRecord: records[0] ?? null,
        });
        if (deck.wordIds.length === 0) {
          showToast('暂无可推荐的单词');
          return;
        }
        setActiveScope(null);
        if (mode === 'flashcard') {
          router.push({
            pathname: '/study/session',
            params: {
              mode: 'zh_to_en_flashcard',
              wordIds: deck.wordIds.join(','),
              unitLabel: 'AI 推荐',
            },
          });
        } else {
          router.push({
            pathname: '/study/quiz',
            params: {
              tab: mode,
              source: 'custom',
              originKind: 'ai_recommend',
              sourceLabel: 'AI 推荐',
              wordIds: deck.wordIds.join(','),
              includeMastered: '1',
            },
          });
        }
        return;
      }

      if (activeScope === 'list') {
        const listObj = bookLists.find((l) => l.id === selectedListId);
        const listLabel = listObj?.title || '指定 List';
        setActiveScope(null);
        if (mode === 'flashcard') {
          router.push({
            pathname: '/study/session',
            params: {
              mode: 'zh_to_en_flashcard',
              listId: selectedListId,
              unitLabel: listLabel,
            },
          });
        } else {
          router.push({
            pathname: '/study/quiz',
            params: {
              tab: mode,
              source: 'list',
              originKind: 'list',
              listId: selectedListId,
              sourceLabel: listLabel,
            },
          });
        }
        return;
      }

      if (activeScope === 'unfamiliar_rank') {
        setActiveScope(null);
        if (mode === 'flashcard') {
          router.push({
            pathname: '/study/session',
            params: {
              mode: 'zh_to_en_flashcard',
              source: 'unfamiliar_rank',
              limit: rankLimit ? String(rankLimit) : '',
              unitLabel: '按不熟度排行',
            },
          });
        } else {
          router.push({
            pathname: '/study/quiz',
            params: {
              tab: mode,
              source: 'unfamiliar_rank',
              originKind: 'unfamiliar_rank',
              sourceLabel: rankLimit ? `不熟度 Top ${rankLimit}` : '按不熟度排行',
              limit: rankLimit ? String(rankLimit) : '',
              keepOrder: rankKeepOrder ? '1' : '0',
            },
          });
        }
        return;
      }

      // notebook / mastered / starred
      const labelMap: Record<'notebook' | 'mastered' | 'starred', string> = {
        notebook: '全部已学单词',
        mastered: '熟知词',
        starred: '星标词',
      };
      const picked = activeScope;
      setActiveScope(null);
      if (mode === 'flashcard') {
        router.push({
          pathname: '/study/session',
          params: {
            mode: 'zh_to_en_flashcard',
            source: picked,
            unitLabel: labelMap[picked],
          },
        });
      } else {
        router.push({
          pathname: '/study/quiz',
          params: {
            tab: mode,
            source: picked,
            originKind: picked,
            sourceLabel: labelMap[picked],
          },
        });
      }
    } finally {
      setLaunching(false);
    }
  };

  const handleStartDiagnostic = async () => {
    if (launching) return;
    hapticSelection();
    setLaunching(true);
    try {
      const deck = await buildRecommendedQuizDeck({
        purpose: 'diagnostic',
        bookId: activeBookId,
        targetCount: diagCount,
        latestRecord: records[0] ?? null,
      });
      if (deck.wordIds.length === 0) {
        showToast('词库为空，暂无法发起综合诊断考');
        return;
      }
      setDiagSheetOpen(false);
      router.push({
        pathname: '/study/quiz',
        params: {
          tab: diagMode,
          quizKind: 'diagnostic',
          source: 'custom',
          originKind: 'diagnostic',
          sourceLabel: '综合诊断考',
          wordIds: deck.wordIds.join(','),
          includeMastered: '1',
        },
      });
    } finally {
      setLaunching(false);
    }
  };

  const scopeTitleMap: Record<ScopeOptionKey, string> = {
    ai_recommend: 'AI 推荐',
    notebook: '全部已学单词',
    list: '选择 List',
    mastered: '熟知词',
    starred: '星标词',
    unfamiliar_rank: '按不熟度排行',
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Pressable
          hitSlop={8}
          style={styles.backBtn}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/(tabs)/profile');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>
        <Text style={[styles.pageTitle, { color: theme.textPrimary }]}>测验</Text>
        <View style={styles.backBtn} />
      </View>

      <ScrollView
        contentContainerStyle={styles.body}
        showsVerticalScrollIndicator={false}
      >
        {/* 1. 六大测验范围 */}
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionHeading, { color: theme.textSecondary }]}>选择范围开始练习</Text>
          <View style={styles.scopeGrid}>
            {scopeCards.map((card) => (
              <Pressable
                key={card.key}
                accessibilityLabel={card.title}
                onPress={() => {
                  hapticSelection();
                  setActiveScope(card.key);
                }}
                style={({ pressed }) => [
                  styles.scopeCard,
                  {
                    backgroundColor: theme.card,
                    borderColor: theme.cardBorder,
                    transform: [{ scale: pressed ? 0.97 : 1 }],
                  },
                ]}
              >
                <View style={[styles.scopeIconBox, { backgroundColor: card.iconBg }]}>
                  <LineIcon
                    name={card.icon}
                    size={18}
                    color={card.iconFg}
                    filled={card.icon === 'star'}
                  />
                </View>
                <Text style={[styles.scopeTitle, { color: theme.textPrimary }]} numberOfLines={1}>
                  {card.title}
                </Text>
                <Text style={[styles.scopeSub, { color: theme.textSecondary }]} numberOfLines={1}>
                  {card.sub}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>

        {/* 2. 历史测验大卡片（直接展示前 3 次，超过 3 次支持卡片内滚动；点击头部/底部进入完整历史列表页） */}
        <View
          style={[
            styles.historyCard,
            { backgroundColor: theme.card, borderColor: theme.cardBorder },
          ]}
        >
          <Pressable
            accessibilityLabel="进入历史测验"
            onPress={() => {
              hapticSelection();
              router.push('/quiz-history');
            }}
            style={({ pressed }) => [styles.historyHeader, { opacity: pressed ? 0.75 : 1 }]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <LineIcon name="clock" size={16} color={theme.accent} />
              <Text style={[styles.historyTitle, { color: theme.textPrimary }]}>历史测验</Text>
              <View style={[styles.countChip, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '700' }}>
                  {records.length} 次
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
              <Text style={{ color: theme.accent, fontSize: 12.5, fontWeight: '600' }}>
                全部历史
              </Text>
              <LineIcon name="chevron-right" size={15} color={theme.accent} />
            </View>
          </Pressable>

          {records.length === 0 ? (
            <Pressable
              onPress={() => {
                hapticSelection();
                router.push('/quiz-history');
              }}
              style={[styles.emptyHistoryBox, { backgroundColor: theme.sunken }]}
            >
              <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '600' }}>
                暂无测验历史
              </Text>
              <Text style={{ color: theme.textTertiary, fontSize: 11.5, marginTop: 3 }}>
                完成任意拼写测验、选择测验或综合诊断考后会自动生成分析报告
              </Text>
            </Pressable>
          ) : (
            <ScrollView
              nestedScrollEnabled
              showsVerticalScrollIndicator={records.length > 3}
              style={records.length > 3 ? styles.historyScrollBox : undefined}
              contentContainerStyle={{ gap: 8 }}
            >
              {records.map((rec) => {
                const err = rec.metrics.weightedErrorPct;
                const errColor =
                  err <= 15 ? theme.success : err <= 40 ? theme.warning : theme.danger;
                return (
                  <Pressable
                    key={rec.id}
                    onPress={() => {
                      hapticSelection();
                      router.push({ pathname: '/quiz-report', params: { id: rec.id } });
                    }}
                    style={({ pressed }) => [
                      styles.historyItem,
                      {
                        backgroundColor: theme.sunken,
                        opacity: pressed ? 0.78 : 1,
                      },
                    ]}
                  >
                    <View style={{ flex: 1, gap: 3 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <Text
                          style={{ color: theme.textPrimary, fontSize: 13.5, fontWeight: '700' }}
                          numberOfLines={1}
                        >
                          {formatQuizSessionTitle(rec)}
                        </Text>
                        {rec.quizKind === 'diagnostic' ? (
                          <View
                            style={[
                              styles.diagMiniBadge,
                              { backgroundColor: theme.semantic.lemon.bg },
                            ]}
                          >
                            <Text style={{ color: theme.semantic.lemon.fg, fontSize: 10, fontWeight: '700' }}>
                              诊断考
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={{ color: theme.textSecondary, fontSize: 11.5 }} numberOfLines={1}>
                        {rec.sourceLabel} · {rec.mode === 'spelling' ? '拼写' : '选择'} ·{' '}
                        {rec.metrics.totalWords}词 · {rec.metrics.roundCount}轮
                      </Text>
                    </View>
                    <View style={{ alignItems: 'flex-end', gap: 1 }}>
                      <Text style={{ color: errColor, fontSize: 15, fontWeight: '800' }}>
                        {err}%
                      </Text>
                      <Text style={{ color: theme.textTertiary, fontSize: 10 }}>综合错误率</Text>
                    </View>
                    <LineIcon name="chevron-right" size={14} color={theme.textTertiary} />
                  </Pressable>
                );
              })}
            </ScrollView>
          )}
        </View>

        {/* 3. 「测验错误百分比」趋势曲线图 */}
        <ErrorRateTrendChart
          records={records}
          onOpenReport={(id) => router.push({ pathname: '/quiz-report', params: { id } })}
        />
      </ScrollView>

      {/* 底部居中重点测验按钮：「综合诊断考」 */}
      <View pointerEvents="box-none" style={styles.floatingDock}>
        <Pressable
          accessibilityLabel="综合诊断考"
          onPress={() => {
            hapticSelection();
            setDiagSheetOpen(true);
          }}
          style={({ pressed }) => [
            styles.diagnosticBtn,
            floatingShadow(theme),
            {
              backgroundColor: theme.accent,
              transform: [{ scale: pressed ? 0.96 : 1 }],
            },
          ]}
        >
          <LineIcon name="award" size={18} color={theme.onAccent} />
          <Text style={[styles.diagnosticBtnText, { color: theme.onAccent }]}>综合诊断考</Text>
          <View
            style={[
              styles.diagnosticPillTag,
              { backgroundColor: 'rgba(255,255,255,0.22)' },
            ]}
          >
            <Text style={{ color: theme.onAccent, fontSize: 10.5, fontWeight: '800' }}>AI</Text>
          </View>
        </Pressable>
      </View>

      {/* 6 项范围点击后的配置 + 闪卡 / 拼写 / 选择 Modal */}
      <Modal
        visible={activeScope !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setActiveScope(null)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setActiveScope(null)} />
          <View
            style={[
              styles.sheetCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
                {activeScope ? scopeTitleMap[activeScope] : ''}
              </Text>
              <Pressable hitSlop={8} onPress={() => setActiveScope(null)}>
                <LineIcon name="x" size={18} color={theme.textSecondary} />
              </Pressable>
            </View>

            {activeScope === 'ai_recommend' ? (
              <View style={{ gap: 10 }}>
                <Text style={{ color: theme.textSecondary, fontSize: 12.5, lineHeight: 19 }}>
                  {aiStatus.ready
                    ? `开考前优先载入「${aiStatus.displayName}」预计算或上次报告推荐词（零等待秒开），离线或不足词数时由本地智能弱词算法自动补齐。`
                    : '结合近期测验错词、高不熟度与星标词智能组卷；在设置里接入任意外部 AI（Webhook Bot 或 OpenAI 兼容接口）后会自动同步其推荐词表。'}
                </Text>
                <View style={styles.chipRow}>
                  {[20, 30, 50].map((n) => {
                    const active = aiTargetCount === n;
                    return (
                      <Pressable
                        key={n}
                        onPress={() => setAiTargetCount(n)}
                        style={[
                          styles.optionChip,
                          {
                            backgroundColor: active ? theme.mint : theme.sunken,
                            borderColor: active ? theme.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.onMint : theme.textPrimary,
                            fontSize: 13,
                            fontWeight: '700',
                          }}
                        >
                          {n} 词
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : activeScope === 'list' ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: theme.textSecondary, fontSize: 12.5 }}>
                  从「{bookTitle}」中选择要训练的 List：
                </Text>
                <ScrollView
                  style={{ maxHeight: 196 }}
                  contentContainerStyle={styles.listChipGrid}
                  showsVerticalScrollIndicator={false}
                >
                  {bookLists.map((list, idx) => {
                    const active = selectedListId === list.id;
                    const studied = Boolean(list.firstStudiedDate);
                    return (
                      <Pressable
                        key={list.id}
                        onPress={() => {
                          hapticSelection();
                          setSelectedListId(list.id);
                        }}
                        style={[
                          styles.listChip,
                          {
                            backgroundColor: active ? theme.mint : theme.sunken,
                            borderColor: active ? theme.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.onMint : theme.textPrimary,
                            fontSize: 12.5,
                            fontWeight: '700',
                          }}
                          numberOfLines={1}
                        >
                          List {idx + 1}
                        </Text>
                        <Text
                          style={{
                            color: active ? theme.onMint : theme.textTertiary,
                            fontSize: 10.5,
                          }}
                        >
                          {list.wordIds.length}词{studied ? ' · 已学' : ''}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>
            ) : activeScope === 'unfamiliar_rank' ? (
              <View style={{ gap: 10 }}>
                <Text style={{ color: theme.textSecondary, fontSize: 12.5 }}>
                  按不熟度从高到低抽取薄弱词（当前共 {counts.unfamiliar} 个不熟词）：
                </Text>
                <View style={styles.chipRow}>
                  {([20, 50, 100, null] as Array<number | null>).map((n) => {
                    const active = rankLimit === n;
                    return (
                      <Pressable
                        key={String(n)}
                        onPress={() => setRankLimit(n)}
                        style={[
                          styles.optionChip,
                          {
                            backgroundColor: active ? theme.mint : theme.sunken,
                            borderColor: active ? theme.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.onMint : theme.textPrimary,
                            fontSize: 12.5,
                            fontWeight: '700',
                          }}
                        >
                          {n === null ? '全部' : `Top ${n}`}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <View style={styles.chipRow}>
                  {[
                    { keep: true, label: '按不熟度从高到低' },
                    { keep: false, label: '随机打乱顺序' },
                  ].map((opt) => {
                    const active = rankKeepOrder === opt.keep;
                    return (
                      <Pressable
                        key={String(opt.keep)}
                        onPress={() => setRankKeepOrder(opt.keep)}
                        style={[
                          styles.optionChip,
                          {
                            backgroundColor: active ? theme.mint : theme.sunken,
                            borderColor: active ? theme.accent : 'transparent',
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.onMint : theme.textPrimary,
                            fontSize: 12,
                            fontWeight: '600',
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : (
              <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                选择训练方式（测验完成后自动生成分析报告并计入错误率趋势）：
              </Text>
            )}

            <View style={styles.modeBtnCol}>
              <Pressable
                disabled={launching}
                onPress={() => void handleLaunchMode('spelling')}
                style={({ pressed }) => [
                  styles.modeBtnPrimary,
                  { backgroundColor: theme.accent, opacity: pressed || launching ? 0.82 : 1 },
                ]}
              >
                {launching ? (
                  <ActivityIndicator size="small" color={theme.onAccent} />
                ) : (
                  <LineIcon name="edit-3" size={16} color={theme.onAccent} />
                )}
                <Text style={{ color: theme.onAccent, fontSize: 14.5, fontWeight: '800' }}>
                  单词拼写测验
                </Text>
              </Pressable>

              <View style={styles.modeBtnRow}>
                <Pressable
                  disabled={launching}
                  onPress={() => void handleLaunchMode('choice')}
                  style={({ pressed }) => [
                    styles.modeBtnSub,
                    {
                      backgroundColor: theme.sunken,
                      opacity: pressed || launching ? 0.78 : 1,
                    },
                  ]}
                >
                  <LineIcon name="check-circle" size={15} color={theme.accent} />
                  <Text style={{ color: theme.textPrimary, fontSize: 13.5, fontWeight: '700' }}>
                    选择测验
                  </Text>
                </Pressable>

                <Pressable
                  disabled={launching}
                  onPress={() => void handleLaunchMode('flashcard')}
                  style={({ pressed }) => [
                    styles.modeBtnSub,
                    {
                      backgroundColor: theme.sunken,
                      opacity: pressed || launching ? 0.78 : 1,
                    },
                  ]}
                >
                  <LineIcon name="layers" size={15} color={theme.accent} />
                  <Text style={{ color: theme.textPrimary, fontSize: 13.5, fontWeight: '700' }}>
                    闪卡复习
                  </Text>
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      </Modal>

      {/* 「综合诊断考」配置弹窗 */}
      <Modal
        visible={diagSheetOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setDiagSheetOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setDiagSheetOpen(false)} />
          <View
            style={[
              styles.sheetCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <View style={styles.sheetHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
                <LineIcon name="award" size={19} color={theme.accent} />
                <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>综合诊断考</Text>
              </View>
              <Pressable hitSlop={8} onPress={() => setDiagSheetOpen(false)}>
                <LineIcon name="x" size={18} color={theme.textSecondary} />
              </Pressable>
            </View>

            <Text style={{ color: theme.textSecondary, fontSize: 12.5, lineHeight: 19 }}>
              {aiStatus.ready
                ? `正式阶段验收：开考前优先载入「${aiStatus.displayName}」推荐词（零等待），结合近期错词、高不熟度、星标词与少量熟知词抽检组卷，考完自动交由外部 AI 生成深度诊断报告。`
                : '正式阶段验收：综合你近期历史错词、高不熟度词、星标词，并抽取少量熟知词防假掌握，考完自动生成完整诊断报告并在曲线图高亮标注。'}
            </Text>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.textPrimary, fontSize: 12.5, fontWeight: '700' }}>
                考核题型
              </Text>
              <View style={styles.chipRow}>
                {(
                  [
                    { key: 'spelling', label: '拼写默写（推荐）' },
                    { key: 'choice', label: '四选一互选' },
                  ] as const
                ).map((opt) => {
                  const active = diagMode === opt.key;
                  return (
                    <Pressable
                      key={opt.key}
                      onPress={() => setDiagMode(opt.key)}
                      style={[
                        styles.optionChip,
                        {
                          backgroundColor: active ? theme.mint : theme.sunken,
                          borderColor: active ? theme.accent : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.onMint : theme.textPrimary,
                          fontSize: 12.5,
                          fontWeight: '700',
                        }}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.textPrimary, fontSize: 12.5, fontWeight: '700' }}>
                诊断题量
              </Text>
              <View style={styles.chipRow}>
                {[30, 40, 60, 100].map((n) => {
                  const active = diagCount === n;
                  return (
                    <Pressable
                      key={n}
                      onPress={() => setDiagCount(n)}
                      style={[
                        styles.optionChip,
                        {
                          backgroundColor: active ? theme.mint : theme.sunken,
                          borderColor: active ? theme.accent : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.onMint : theme.textPrimary,
                          fontSize: 12.5,
                          fontWeight: '700',
                        }}
                      >
                        {n} 词
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <Pressable
              disabled={launching}
              onPress={() => void handleStartDiagnostic()}
              style={({ pressed }) => [
                styles.modeBtnPrimary,
                { backgroundColor: theme.accent, opacity: pressed || launching ? 0.85 : 1 },
              ]}
            >
              {launching ? (
                <ActivityIndicator size="small" color={theme.onAccent} />
              ) : (
                <LineIcon name="award" size={16} color={theme.onAccent} />
              )}
              <Text style={{ color: theme.onAccent, fontSize: 14.5, fontWeight: '800' }}>
                开始综合诊断考
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <ToastBanner message={toast} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 46,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  backBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pageTitle: {
    fontSize: 17,
    fontWeight: '800',
  },
  body: {
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 96,
    gap: 14,
  },
  sectionBlock: {
    gap: 8,
  },
  sectionHeading: {
    fontSize: 12.5,
    fontWeight: '700',
    paddingLeft: 2,
  },
  scopeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  scopeCard: {
    width: '48.2%',
    flexGrow: 1,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 5,
  },
  scopeIconBox: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  scopeTitle: {
    fontSize: 14.5,
    fontWeight: '700',
  },
  scopeSub: {
    fontSize: 11.5,
  },
  historyCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 15,
    gap: 10,
  },
  historyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  historyTitle: {
    fontSize: 15,
    fontWeight: '800',
  },
  countChip: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  emptyHistoryBox: {
    borderRadius: radius.md,
    paddingVertical: 18,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  historyScrollBox: {
    maxHeight: 222,
  },
  historyItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: radius.md,
  },
  diagMiniBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: radius.pill,
  },
  floatingDock: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  diagnosticBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 48,
    paddingHorizontal: 26,
    borderRadius: radius.pill,
  },
  diagnosticBtnText: {
    fontSize: 15.5,
    fontWeight: '800',
    letterSpacing: 0.2,
  },
  diagnosticPillTag: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: radius.pill,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.48)',
    alignItems: 'center',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheetCard: {
    width: '100%',
    maxWidth: 440,
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 14,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sheetTitle: {
    fontSize: 16.5,
    fontWeight: '800',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  optionChip: {
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  listChipGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  listChip: {
    width: '31%',
    borderRadius: radius.md,
    borderWidth: 1,
    paddingVertical: 8,
    paddingHorizontal: 8,
    alignItems: 'center',
    gap: 2,
  },
  modeBtnCol: {
    gap: 10,
    marginTop: 2,
  },
  modeBtnPrimary: {
    height: 45,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  modeBtnRow: {
    flexDirection: 'row',
    gap: 10,
  },
  modeBtnSub: {
    flex: 1,
    height: 42,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
});
