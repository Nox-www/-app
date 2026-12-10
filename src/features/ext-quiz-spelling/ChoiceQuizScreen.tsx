/**
 * src/features/ext-quiz-spelling/ChoiceQuizScreen.tsx
 * --------------------------------------------------------
 * 图7「选择题测试」极简重构页（100% 跟随双主题）：
 *   - 接收图2 传入的 ?direction=en_to_zh（英选汉 4个）或 ?direction=zh_to_en（汉选英 4个）
 *   - 顶栏：< 1/N | [熟] ☆ ⚙
 *   - 顶部可关闭提示条：💡 答题后，可点击其他选项查看答案及长按查词 ✕
 *   - 中间题干 + 4 个圆角大选项框（答题后可点其他选项看对应单词/释义，长按直达图8查词）
 *   - 底栏：左 ( 不熟悉度数字  - ) | 右 [看答案 / 下一题]
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { audioService } from '@core/audio/AudioService';
import type { Word, WordStudyProgress } from '@core/contracts/types';
import {
  adjustWordUnfamiliarCount,
  getOrCreateWordProgress,
  listProgressByWordIds,
  upsertWordProgress,
} from '@core/database/repositories';
import { addDaysToDateKey, todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { getUnfamiliarStripColors, radius, spacing } from '@core/theme/theme';

import { buildAllChoiceOptions, loadQuizData } from './quizData';
import { commitChoiceAnswer, finishQuizSession } from './progressOps';
import type { ChoiceQuizKind, QuizChoiceOption, QuizWordItem } from './types';

export function ChoiceQuizScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ listId?: string; direction?: string; source?: string }>();
  const settings = useAppStore((s) => s.settings);
  const planRevision = useAppStore((s) => s.planRevision);
  const accent = settings.accent;

  const initialKind: ChoiceQuizKind =
    params.direction === 'zh_to_en' ? 'zh_to_en' : 'en_to_zh';

  const [kind, setKind] = useState<ChoiceQuizKind>(initialKind);
  const [items, setItems] = useState<QuizWordItem[]>([]);
  const [pool, setPool] = useState<Word[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, WordStudyProgress>>({});
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(true);

  const [showTip, setShowTip] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectedOptionIds, setInspectedOptionIds] = useState<Record<string, boolean>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    setKind(initialKind);
  }, [initialKind]);

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      try {
        const resolvedSource =
          params.source === 'notebook' || params.source === 'mastered'
            ? params.source
            : params.listId
              ? 'list'
              : 'today';
        const res = await loadQuizData(
          {
            source: resolvedSource,
            listId: params.listId || null,
            limit: null,
          },
          {
            dateKey: todayDateKey(),
            bookId: settings.activeBookId,
            dailyNewListQuota: settings.dailyNewListQuota,
            shuffle: resolvedSource === 'notebook' || resolvedSource === 'mastered',
          }
        );
        if (!alive) return;
        const loadedWords = res.items.map((item) => item.word);
        setItems(res.items);
        setPool(res.distractorPool.length >= 4 ? res.distractorPool : loadedWords);
        const prog = await listProgressByWordIds(loadedWords.map((w) => w.id));
        if (alive) setProgressMap(prog);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [params.listId, params.source, planRevision, settings.activeBookId, settings.dailyNewListQuota]);

  const words = useMemo(() => items.map((item) => item.word), [items]);
  const poolById = useMemo(() => {
    const map = new Map<string, Word>();
    for (const w of pool) map.set(w.id, w);
    for (const w of words) map.set(w.id, w);
    return map;
  }, [pool, words]);

  const allOptions = useMemo(() => {
    if (items.length === 0) return [] as QuizChoiceOption[][];
    return buildAllChoiceOptions(items, pool, kind);
  }, [items, pool, kind]);

  const currentWord = words[index] ?? null;
  const currentOptions = allOptions[index] ?? [];
  const currentProgress = currentWord ? progressMap[currentWord.id] : undefined;
  const unfamiliarCount = currentProgress?.unfamiliarCount ?? 0;
  const isMastered = currentProgress?.colorTag === 'mastered_green';
  const inNotebook = currentProgress?.inVocabNotebook === true;
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  const answered = selectedId !== null;

  useEffect(() => {
    if (currentWord && kind === 'en_to_zh') {
      void audioService.speakWord(currentWord.spelling, accent);
    }
  }, [currentWord, kind, accent]);

  const handleDecrementUnfamiliar = useCallback(() => {
    if (!currentWord) return;
    void adjustWordUnfamiliarCount(currentWord.id, -1).then((updated) => {
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
    });
  }, [currentWord]);

  const handleToggleMastered = useCallback(() => {
    if (!currentWord) return;
    void getOrCreateWordProgress(currentWord.id).then(async (curr) => {
      const becomingMastered = curr.colorTag !== 'mastered_green';
      const next = await upsertWordProgress({
        ...curr,
        colorTag: becomingMastered ? 'mastered_green' : 'known_blue',
        nextReviewDate: becomingMastered ? null : addDaysToDateKey(todayDateKey(), 1),
      });
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: next }));
    });
  }, [currentWord]);

  const handleToggleNotebook = useCallback(() => {
    if (!currentWord) return;
    void getOrCreateWordProgress(currentWord.id).then(async (curr) => {
      const next = await upsertWordProgress({
        ...curr,
        inVocabNotebook: !curr.inVocabNotebook,
      });
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: next }));
    });
  }, [currentWord]);

  const handleOptionPress = async (opt: QuizChoiceOption) => {
    if (!currentWord) return;
    const optWord = poolById.get(opt.id) ?? (opt.isCorrect ? currentWord : undefined);
    if (answered) {
      setInspectedOptionIds((prev) => ({ ...prev, [opt.id]: !prev[opt.id] }));
      if (optWord) void audioService.speakWord(optWord.spelling, accent);
      return;
    }

    setSelectedId(opt.id);
    if (opt.isCorrect) {
      void audioService.playCorrect();
      await commitChoiceAnswer(currentWord.id, true);
    } else {
      void audioService.playWrong();
      await commitChoiceAnswer(currentWord.id, false);
      const updated = await adjustWordUnfamiliarCount(currentWord.id, 1);
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
    }
  };

  const handleRevealOrNext = () => {
    if (!currentWord) return;
    if (!answered) {
      setSelectedId('__revealed__');
      void adjustWordUnfamiliarCount(currentWord.id, 1).then((updated) => {
        setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
      });
      return;
    }
    if (index + 1 < words.length) {
      setIndex((i) => i + 1);
      setSelectedId(null);
      setInspectedOptionIds({});
    } else {
      finishQuizSession(words.length, todayDateKey());
      if (router.canGoBack()) router.back();
      else router.replace('/');
    }
  };

  const phonetic =
    accent === 'uk'
      ? currentWord?.phoneticUk ?? currentWord?.phoneticUs ?? ''
      : currentWord?.phoneticUs ?? currentWord?.phoneticUk ?? '';

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      {/* 顶栏：< 1/N | [熟] ☆ ⚙ */}
      <View style={styles.topBar}>
        <View style={styles.topLeft}>
          <Pressable
            style={styles.iconBtn}
            hitSlop={8}
            onPress={() => {
              if (router.canGoBack()) router.back();
              else router.replace('/');
            }}
          >
            <Text style={[styles.backGlyph, { color: theme.textPrimary }]}>‹</Text>
          </Pressable>
          <Text style={[styles.counter, { color: theme.textSecondary }]}>
            <Text style={{ color: theme.textPrimary, fontWeight: '700' }}>
              {words.length > 0 ? index + 1 : 0}
            </Text>
            /{words.length}
          </Text>
        </View>

        <View style={styles.topRight}>
          <Pressable
            style={[
              styles.smallBadgeBtn,
              {
                borderColor: isMastered ? theme.accent : theme.textSecondary,
                backgroundColor: isMastered ? theme.accentSoft : 'transparent',
              },
            ]}
            onPress={handleToggleMastered}
          >
            <Text style={{ color: isMastered ? theme.accent : theme.textPrimary, fontSize: 12, fontWeight: '600' }}>
              熟
            </Text>
          </Pressable>

          <Pressable style={styles.iconBtn} onPress={handleToggleNotebook}>
            <Text style={{ color: inNotebook ? theme.swipeStar : theme.textPrimary, fontSize: 20 }}>
              {inNotebook ? '★' : '☆'}
            </Text>
          </Pressable>

          <Pressable style={styles.iconBtn} onPress={() => setSettingsOpen(true)}>
            <Text style={{ color: theme.textPrimary, fontSize: 19 }}>⚙</Text>
          </Pressable>
        </View>
      </View>

      {/* 图7 顶部可关闭提示条 */}
      {showTip && (
        <View style={[styles.tipBar, { backgroundColor: theme.card }]}>
          <Text style={[styles.tipText, { color: theme.textSecondary }]} numberOfLines={1}>
            💡 答题后，可点击其他选项查看答案及长按查词
          </Text>
          <Pressable hitSlop={8} onPress={() => setShowTip(false)}>
            <Text style={{ color: theme.textTertiary, fontSize: 14 }}>✕</Text>
          </Pressable>
        </View>
      )}

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : currentWord ? (
        <View style={styles.body}>
          {/* 题干区 */}
          <Pressable
            style={styles.stemBox}
            onPress={() => void audioService.speakWord(currentWord.spelling, accent)}
          >
            {kind === 'en_to_zh' ? (
              <>
                <Text style={[styles.stemWord, { color: theme.textPrimary }]}>
                  {currentWord.spelling}
                </Text>
                {phonetic.length > 0 && (
                  <View style={styles.phoneticRow}>
                    <View style={[styles.accentTag, { backgroundColor: theme.sunken }]}>
                      <Text style={{ color: theme.textSecondary, fontSize: 11 }}>
                        {accent === 'uk' ? '英' : '美'}
                      </Text>
                    </View>
                    <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                      {phonetic}  🔊
                    </Text>
                  </View>
                )}
              </>
            ) : (
              <Text style={[styles.stemZh, { color: theme.textPrimary }]}>
                {currentWord.meanings.map((m) => `${m.pos}${m.zh}`).join('；') || '暂无释义'}
              </Text>
            )}
          </Pressable>

          {/* 4 个大圆角选项框 */}
          <View style={styles.optionsWrap}>
            {currentOptions.map((opt: QuizChoiceOption) => {
              const isSelected = selectedId === opt.id;
              const showRight = answered && opt.isCorrect;
              const showWrong = answered && isSelected && !opt.isCorrect;
              const inspected = Boolean(inspectedOptionIds[opt.id]);
              const optWord = poolById.get(opt.id) ?? (opt.isCorrect ? currentWord : undefined);

              const borderColor = showRight
                ? theme.accent
                : showWrong
                ? theme.danger
                : theme.cardBorder;
              const bgColor = showRight
                ? theme.accentSoft
                : showWrong
                ? theme.mastery.unfamiliar_red.bg
                : theme.card;

              return (
                <Pressable
                  key={opt.id}
                  style={[styles.optionCard, { backgroundColor: bgColor, borderColor }]}
                  onPress={() => void handleOptionPress(opt)}
                  onLongPress={() => {
                    const lookupSpelling = optWord?.spelling ?? currentWord.spelling;
                    router.push({
                      pathname: '/plugin/[route]',
                      params: { route: 'dictionary', word: lookupSpelling },
                    });
                  }}
                >
                  <Text
                    style={[
                      styles.optionLabel,
                      {
                        color: showRight
                          ? theme.accent
                          : showWrong
                          ? theme.danger
                          : theme.textPrimary,
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                  {answered && (inspected || showRight || showWrong) && optWord && (
                    <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4 }}>
                      {kind === 'en_to_zh'
                        ? optWord.spelling
                        : optWord.meanings.map((m) => `${m.pos}${m.zh}`).join('；')}
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : (
        <View style={styles.center}>
          <Text style={{ color: theme.textSecondary }}>暂无可测试的单词</Text>
        </View>
      )}

      {/* 底栏：左 (1 -) | 右 [看答案 / 下一题] */}
      <View style={styles.bottomBar}>
        <View style={[styles.unfamiliarPill, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <View style={[styles.unfamiliarCircle, { backgroundColor: stripColors.bg }]}>
            <Text style={{ color: stripColors.text, fontSize: 12, fontWeight: '700' }}>
              {unfamiliarCount}
            </Text>
          </View>
          <Pressable style={styles.minusBtn} hitSlop={8} onPress={handleDecrementUnfamiliar}>
            <Text style={{ color: theme.textPrimary, fontSize: 18, fontWeight: '600' }}>−</Text>
          </Pressable>
        </View>

        <Pressable
          style={[
            styles.answerBtn,
            { backgroundColor: answered ? theme.accent : theme.card, borderColor: theme.cardBorder },
          ]}
          onPress={handleRevealOrNext}
        >
          <Text
            style={{
              color: answered ? theme.onAccent : theme.accent,
              fontSize: 14,
              fontWeight: '700',
            }}
          >
            {answered ? '下一题' : '看答案'}
          </Text>
        </Pressable>
      </View>

      {/* 模式切换弹窗 */}
      <Modal visible={settingsOpen} transparent animationType="slide" onRequestClose={() => setSettingsOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setSettingsOpen(false)}>
          <Pressable style={[styles.sheetCard, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>选择题模式</Text>
            <View style={styles.pillRow}>
              {(
                [
                  { key: 'en_to_zh', label: '英选汉（4个）' },
                  { key: 'zh_to_en', label: '汉选英（4个）' },
                ] as const
              ).map((opt) => {
                const active = kind === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                    onPress={() => {
                      setKind(opt.key);
                      setSelectedId(null);
                      setInspectedOptionIds({});
                      setSettingsOpen(false);
                    }}
                  >
                    <Text style={{ color: active ? theme.onAccent : theme.textPrimary, fontWeight: '600' }}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
  },
  topLeft: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  topRight: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  iconBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backGlyph: { fontSize: 30, lineHeight: 32 },
  counter: { fontSize: 15 },
  smallBadgeBtn: {
    width: 26,
    height: 26,
    borderRadius: 6,
    borderWidth: 1.2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tipBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: spacing.lg,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radius.md,
  },
  tipText: { fontSize: 12, flex: 1, marginRight: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  body: {
    flex: 1,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: 18,
  },
  stemBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 30,
  },
  stemWord: {
    fontSize: 32,
    fontWeight: '700',
    letterSpacing: 0.3,
  },
  stemZh: {
    fontSize: 22,
    fontWeight: '600',
    textAlign: 'center',
    lineHeight: 32,
  },
  phoneticRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 10,
  },
  accentTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  optionsWrap: {
    gap: 12,
  },
  optionCard: {
    borderRadius: radius.lg,
    borderWidth: 1,
    paddingHorizontal: 18,
    paddingVertical: 18,
  },
  optionLabel: {
    fontSize: 15,
    fontWeight: '500',
    lineHeight: 22,
  },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.xl,
    paddingBottom: 22,
    paddingTop: 10,
  },
  unfamiliarPill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 4,
    gap: 10,
    paddingRight: 14,
  },
  unfamiliarCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  minusBtn: { paddingHorizontal: 4 },
  answerBtn: {
    paddingHorizontal: 22,
    paddingVertical: 11,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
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
  },
  sheetTitle: { fontSize: 16, fontWeight: '700', marginBottom: 14 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  pill: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: radius.pill },
});
