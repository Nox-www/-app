/**
 * src/features/ext-quiz-spelling/SpellingDictationScreen.tsx
 * --------------------------------------------------------
 * 图6「单词拼写」极简重构页（100% 跟随双主题）：
 *   - 顶栏：< 1/N | 右侧 [熟] ☆ ⚙
 *   - 中部：青色光标横线输入 + 下方词性释义 + 可选音节格提示
 *   - 底栏：左 ( 不熟悉度数字  - ) | 正中圆形音频播放键（按一下播发音） | 右 ✓ 校验提交
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { Word, WordStudyProgress } from '@core/contracts/types';
import {
  adjustWordUnfamiliarCount,
  getOrCreateWordProgress,
  listProgressByWordIds,
  upsertWordProgress,
} from '@core/database/repositories';
import { addDaysToDateKey, todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { getUnfamiliarStripColors, radius, spacing } from '@core/theme/theme';
import { hapticSelection, parroAlert } from '@core/ui';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';

import { LetterKeyboard } from './LetterKeyboard';
import { loadQuizData, shuffleCopy } from './quizData';
import { useQuizPrefsStore } from './quizPrefs';
import { commitSpellingResult, finishQuizSession, recordSpellingError } from './progressOps';
import {
  compareSpelling,
  normalizeSpellingInput,
  resolveSyllables,
} from './spellingUtils';

export function SpellingDictationScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{
    listId?: string;
    source?: string;
    wordIds?: string;
    includeMastered?: string;
  }>();
  const settings = useAppStore((s) => s.settings);
  const planRevision = useAppStore((s) => s.planRevision);
  const accent = settings.accent;

  const inputMode = useQuizPrefsStore((s) => s.inputMode);
  const setInputMode = useQuizPrefsStore((s) => s.setInputMode);
  const hydratePrefs = useQuizPrefsStore((s) => s.hydrate);

  const [words, setWords] = useState<Word[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, WordStudyProgress>>({});
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(true);

  const [input, setInput] = useState('');
  const [lastCheckedInput, setLastCheckedInput] = useState('');
  const [verdict, setVerdict] = useState<'idle' | 'correct' | 'wrong'>('idle');
  const [hadErrorOnWord, setHadErrorOnWord] = useState(false);
  const [roundNumber, setRoundNumber] = useState(1);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const favorites = useUserContentStore((s) => s.favorites);
  const addFavorite = useUserContentStore((s) => s.addFavorite);
  const removeFavorite = useUserContentStore((s) => s.removeFavorite);

  // 每轮错词集合 + 本轮已扣过不熟度的词集合（确保单轮测验内同一词最多只累计 1 次不熟悉度）
  const penalizedInRoundRef = useRef<Set<string>>(new Set());
  const roundWrongWordsRef = useRef<Word[]>([]);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);

  const clearAdvanceTimer = useCallback(() => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearAdvanceTimer();
    };
  }, [clearAdvanceTimer]);

  useEffect(() => {
    void hydratePrefs();
    let alive = true;
    (async () => {
      setLoading(true);
      penalizedInRoundRef.current.clear();
      roundWrongWordsRef.current = [];
      setRoundNumber(1);
      setIndex(0);
      setInput('');
      setLastCheckedInput('');
      setVerdict('idle');
      setHadErrorOnWord(false);
      try {
        const customIds =
          typeof params.wordIds === 'string' && params.wordIds.trim().length > 0
            ? params.wordIds
                .split(',')
                .map((s) => s.trim())
                .filter((s) => s.length > 0)
            : null;
        const resolvedSource =
          customIds && customIds.length > 0
            ? 'custom'
            : params.source === 'notebook' ||
                params.source === 'mastered' ||
                params.source === 'starred' ||
                params.source === 'learned'
              ? params.source
              : params.listId
                ? 'list'
                : 'today';
        const res = await loadQuizData(
          {
            source: resolvedSource,
            listId: params.listId || null,
            wordIds: customIds,
            includeMastered: params.includeMastered === '1',
            limit: null,
          },
          {
            dateKey: todayDateKey(),
            bookId: settings.activeBookId,
            dailyNewListQuota: settings.dailyNewListQuota,
            // 强制每次测验随机打乱顺序，同一单元每次均不一样
            shuffle: true,
          }
        );
        if (!alive) return;
        const loadedWords = shuffleCopy(res.items.map((item) => item.word));
        setWords(loadedWords);
        const prog = await listProgressByWordIds(loadedWords.map((w) => w.id));
        if (alive) setProgressMap(prog);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
      clearAdvanceTimer();
    };
  }, [
    clearAdvanceTimer,
    hydratePrefs,
    params.includeMastered,
    params.listId,
    params.source,
    params.wordIds,
    planRevision,
    settings.activeBookId,
    settings.dailyNewListQuota,
  ]);

  const currentWord = words[index] ?? null;
  const currentProgress = currentWord ? progressMap[currentWord.id] : undefined;
  const unfamiliarCount = currentProgress?.unfamiliarCount ?? 0;
  const isMastered = currentProgress?.colorTag === 'mastered_green';
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  const savedWordFav = useMemo(
    () =>
      currentWord
        ? favorites.find((f) => f.wordId === currentWord.id && f.title === '收藏单词') ?? null
        : null,
    [currentWord, favorites]
  );
  const isBookmarked = savedWordFav !== null;

  const currentSyllables = useMemo(() => {
    if (!currentWord) return [] as string[];
    const syl = resolveSyllables(currentWord);
    return syl.length > 0 ? syl : [currentWord.spelling];
  }, [currentWord]);

  // 首次拼写时不自动播放音频，仅在用户主动点击下方音频提示按钮时才播放
  const playCurrentAudio = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
    void audioService.speakWord(currentWord.spelling, accent);
  }, [accent, currentWord]);

  const handleDecrementUnfamiliar = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
    void adjustWordUnfamiliarCount(currentWord.id, -1).then((updated) => {
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
    });
  }, [currentWord]);

  const handleToggleMastered = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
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

  const handleToggleBookmark = useCallback(() => {
    if (!currentWord) return;
    hapticSelection();
    if (savedWordFav) {
      void removeFavorite(savedWordFav.id);
      return;
    }
    const meaningSummary = formatConciseMeaningLine(currentWord.meanings);
    void addFavorite({
      wordId: currentWord.id,
      spelling: currentWord.spelling,
      kind: 'ai_note',
      title: '收藏单词',
      content: meaningSummary || currentWord.spelling,
    });
  }, [addFavorite, currentWord, removeFavorite, savedWordFav]);

  const goExit = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const startRetryWrongRound = useCallback((wrongWords: Word[]) => {
    const nextDeck = shuffleCopy(wrongWords);
    penalizedInRoundRef.current.clear();
    roundWrongWordsRef.current = [];
    setWords(nextDeck);
    setRoundNumber((r) => r + 1);
    setIndex(0);
    setInput('');
    setLastCheckedInput('');
    setVerdict('idle');
    setHadErrorOnWord(false);
  }, []);

  const advanceNext = useCallback(() => {
    clearAdvanceTimer();
    if (index + 1 < words.length) {
      setIndex((i) => i + 1);
      setInput('');
      setLastCheckedInput('');
      setVerdict('idle');
      setHadErrorOnWord(false);
      setTimeout(() => {
        if (inputMode === 'system') inputRef.current?.focus();
      }, 60);
    } else {
      finishQuizSession(words.length, todayDateKey());
      const wrongList = roundWrongWordsRef.current.slice();
      if (wrongList.length > 0) {
        parroAlert(
          `第 ${roundNumber} 轮拼写已完成`,
          `本轮共有 ${wrongList.length} 个拼错的单词。是否开启下一轮，把刚刚的错词重新随机拼写一遍？`,
          [
            { text: '退出', style: 'cancel', onPress: goExit },
            {
              text: '重拼错词',
              style: 'default',
              onPress: () => startRetryWrongRound(wrongList),
            },
          ]
        );
      } else {
        parroAlert('恭喜全部完成！', '本轮所有单词均已拼写正确！', [
          { text: '返回', style: 'default', onPress: goExit },
        ]);
      }
    }
  }, [clearAdvanceTimer, goExit, index, inputMode, roundNumber, startRetryWrongRound, words.length]);

  const handleSubmit = useCallback(async () => {
    if (!currentWord) return;
    if (verdict === 'correct') {
      advanceNext();
      return;
    }
    const cleaned = normalizeSpellingInput(input);
    // compareSpelling(标准答案, 用户输入) 返回对象，必须取 .isCorrect 才是真正的判分结果
    const isOk = compareSpelling(currentWord.spelling, cleaned).isCorrect;

    // 每次检查无论正确与否，都会播报该单词标准发音
    void audioService.speakWord(currentWord.spelling, accent);

    if (isOk) {
      clearAdvanceTimer();
      setVerdict('correct');
      setLastCheckedInput(input);
      void audioService.playCorrect();
      await commitSpellingResult(currentWord.id, 'correct', hadErrorOnWord ? 1 : 0);
      advanceTimerRef.current = setTimeout(() => {
        advanceNext();
      }, 750);
    } else {
      // 检查到拼写错误：标红对比并强制重新拼写，不自动跳转
      setVerdict('wrong');
      setLastCheckedInput(input);
      setInput('');
      setHadErrorOnWord(true);
      void audioService.playWrong();
      await recordSpellingError(currentWord.id, cleaned);
      // 一轮测验中每个单词即使多次拼错也仅累计 1 次不熟悉度
      if (!penalizedInRoundRef.current.has(currentWord.id)) {
        penalizedInRoundRef.current.add(currentWord.id);
        roundWrongWordsRef.current.push(currentWord);
        const updated = await adjustWordUnfamiliarCount(currentWord.id, 1);
        setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
      }
      setTimeout(() => {
        if (inputMode === 'system') inputRef.current?.focus();
      }, 40);
    }
  }, [accent, advanceNext, clearAdvanceTimer, currentWord, hadErrorOnWord, input, inputMode, verdict]);

  /** 手动点击「下一个」：跳转前先做检查并播报音频，随后跳转下一词 */
  const handleManualNext = useCallback(async () => {
    if (!currentWord) return;
    hapticSelection();
    if (verdict === 'correct') {
      advanceNext();
      return;
    }

    const cleaned = normalizeSpellingInput(input);
    const isOk = compareSpelling(currentWord.spelling, cleaned).isCorrect;

    // 跳转前统一执行检查，无论正确与否都播放标准发音
    void audioService.speakWord(currentWord.spelling, accent);
    if (isOk) {
      await commitSpellingResult(currentWord.id, 'correct', hadErrorOnWord ? 1 : 0);
    } else {
      if (verdict === 'idle' || cleaned.length > 0) {
        await recordSpellingError(currentWord.id, cleaned);
      }
      if (!penalizedInRoundRef.current.has(currentWord.id)) {
        penalizedInRoundRef.current.add(currentWord.id);
        roundWrongWordsRef.current.push(currentWord);
        const updated = await adjustWordUnfamiliarCount(currentWord.id, 1);
        setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
      }
    }
    advanceNext();
  }, [accent, advanceNext, currentWord, hadErrorOnWord, input, verdict]);

  // 图4样式：逐音节比对用户输入与目标单词（对字深色、错字珊瑚红、缺失珊瑚红下划线、音节间青蓝圆点 ·）
  const renderSyllableDiffRow = () => {
    const typedChars = Array.from(normalizeSpellingInput(lastCheckedInput).replace(/\s+/g, ''));
    let cursor = 0;
    const nodes: React.ReactNode[] = [];
    const dotColor = '#26B5C8';
    const errColor = '#E6536C';

    currentSyllables.forEach((syl, sIdx) => {
      if (sIdx > 0) {
        nodes.push(
          <Text key={`dot_${sIdx}`} style={[styles.syllableDot, { color: dotColor }]}>
            ·
          </Text>
        );
      }
      const sylChars = Array.from(syl);
      const renderedChars: React.ReactNode[] = [];
      let missingCount = 0;

      for (let cIdx = 0; cIdx < sylChars.length; cIdx += 1) {
        const expected = sylChars[cIdx].toLowerCase();
        const actual = typedChars[cursor];
        cursor += 1;
        if (actual === undefined) {
          missingCount += 1;
        } else {
          if (missingCount > 0) {
            renderedChars.push(
              <View
                key={`miss_${sIdx}_${cIdx}`}
                style={[styles.missingSlot, { width: Math.max(14, missingCount * 14), borderBottomColor: errColor }]}
              />
            );
            missingCount = 0;
          }
          const matched = actual.toLowerCase() === expected;
          renderedChars.push(
            <Text
              key={`ch_${sIdx}_${cIdx}`}
              style={[styles.diffChar, { color: matched ? theme.textPrimary : errColor }]}
            >
              {actual}
            </Text>
          );
        }
      }
      if (missingCount > 0) {
        renderedChars.push(
          <View
            key={`miss_tail_${sIdx}`}
            style={[styles.missingSlot, { width: Math.max(16, missingCount * 15), borderBottomColor: errColor }]}
          />
        );
      }
      nodes.push(
        <View key={`syl_${sIdx}`} style={styles.diffSyllableGroup}>
          {renderedChars}
        </View>
      );
    });

    if (cursor < typedChars.length) {
      nodes.push(
        <Text key="extra_tail" style={[styles.diffChar, { color: errColor }]}>
          {typedChars.slice(cursor).join('')}
        </Text>
      );
    }

    return <View style={styles.diffRow}>{nodes}</View>;
  };

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: theme.bg }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* 子顶栏（已去除重复返回键）：1/N | 右侧 [熟] 书签 ⚙ */}
      <View style={styles.topBar}>
        <View style={styles.topLeft}>
          <Text style={[styles.counter, { color: theme.textSecondary }]}>
            <Text style={{ color: theme.textPrimary, fontWeight: '700' }}>
              {words.length > 0 ? index + 1 : 0}
            </Text>
            /{words.length}
          </Text>
          {roundNumber > 1 ? (
            <View style={[styles.roundBadge, { backgroundColor: theme.semantic.peach.bg }]}>
              <Text style={{ color: theme.semantic.peach.fg, fontSize: 11, fontWeight: '700' }}>
                第 {roundNumber} 轮错词
              </Text>
            </View>
          ) : null}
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

          <Pressable style={styles.iconBtn} onPress={handleToggleBookmark}>
            <LineIcon
              name="bookmark"
              size={18}
              filled={isBookmarked}
              color={isBookmarked ? theme.accent : theme.textPrimary}
            />
          </Pressable>

          <Pressable style={styles.iconBtn} onPress={() => setSettingsOpen(true)}>
            <LineIcon name="sliders" size={18} color={theme.textPrimary} />
          </Pressable>
        </View>
      </View>

      {/* 中部：单行原位拼写输入；拼错时原行展示红字音节比对 + 下方音节答案，开始重拼即恢复原单行输入 */}
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : currentWord ? (
        <Pressable
          style={styles.center}
          onPress={() => {
            if (inputMode === 'system') inputRef.current?.focus();
          }}
        >
          <View
            style={[
              styles.inputUnderlineWrap,
              {
                borderBottomColor:
                  verdict === 'correct' ? theme.success : theme.divider,
              },
            ]}
          >
            {verdict === 'wrong' && input.length === 0 ? (
              <View pointerEvents="none" style={styles.diffOverlay}>
                {renderSyllableDiffRow()}
              </View>
            ) : verdict === 'correct' ? (
              <View pointerEvents="none" style={styles.diffOverlay}>
                <Text style={[styles.syllableAnswer, { color: theme.success }]}>
                  {currentSyllables.join('·')}
                </Text>
              </View>
            ) : null}

            <TextInput
              ref={inputRef}
              value={verdict === 'correct' ? '' : input}
              onChangeText={(txt) => {
                setInput(txt);
                if (verdict !== 'idle' && txt.length > 0) {
                  setVerdict('idle');
                }
              }}
              caretHidden={verdict !== 'idle' && input.length === 0}
              showSoftInputOnFocus={inputMode === 'system'}
              autoFocus={inputMode === 'system'}
              autoCapitalize="none"
              autoCorrect={false}
              selectionColor={theme.accent}
              placeholder=" "
              placeholderTextColor="transparent"
              returnKeyType="done"
              onSubmitEditing={() => void handleSubmit()}
              style={[
                styles.spellingInput,
                Platform.OS === 'web' ? ({ outlineStyle: 'none' } as object) : null,
                {
                  color:
                    verdict !== 'idle' && input.length === 0
                      ? 'transparent'
                      : theme.textPrimary,
                },
              ]}
            />
          </View>

          {verdict === 'wrong' && input.length === 0 ? (
            <Text style={[styles.syllableAnswerBelow, { color: theme.textPrimary }]}>
              {currentSyllables.join('·')}
            </Text>
          ) : null}

          <Text style={[styles.meaningText, { color: theme.textPrimary }]}>
            {currentWord.meanings.map((m) => `${m.pos}${m.zh}`).join('；') || '暂无释义'}
          </Text>
        </Pressable>
      ) : (
        <View style={styles.center}>
          <Text style={{ color: theme.textSecondary }}>暂无拼写词表</Text>
        </View>
      )}

      {/* 底栏：左 ( 不熟悉度  - ) | 正中圆形音频提示键（仅点击才播音） | 右单键合并（检查 ✓ / 错后未重拼时变为 下一个 ›） */}
      <View style={styles.bottomRow}>
        <View style={[styles.unfamiliarPill, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <View style={[styles.unfamiliarCircle, { backgroundColor: stripColors.bg }]}>
            <Text style={{ color: stripColors.text, fontSize: 12, fontWeight: '700' }}>
              {unfamiliarCount}
            </Text>
          </View>
          <Pressable style={styles.minusBtn} hitSlop={8} onPress={handleDecrementUnfamiliar}>
            <LineIcon name="minus" size={16} color={theme.textPrimary} />
          </Pressable>
        </View>

        <Pressable
          style={[styles.audioCircleBtn, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
          onPress={playCurrentAudio}
        >
          <LineIcon name="volume-2" size={21} color={theme.accent} />
        </Pressable>

        {verdict === 'wrong' && input.length === 0 ? (
          <Pressable
            style={[
              styles.mergedNextBtn,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => void handleManualNext()}
          >
            <Text style={{ color: theme.accent, fontSize: 13.5, fontWeight: '700' }}>
              下一个
            </Text>
            <LineIcon name="chevron-right" size={15} color={theme.accent} />
          </Pressable>
        ) : (
          <Pressable
            style={[
              styles.checkCircleBtn,
              {
                backgroundColor:
                  verdict === 'correct' ? 'rgba(46,184,138,0.14)' : theme.card,
                borderColor:
                  verdict === 'correct' ? theme.success : theme.cardBorder,
              },
            ]}
            onPress={() => void handleSubmit()}
          >
            <LineIcon
              name="check"
              size={20}
              color={verdict === 'correct' ? theme.success : theme.accent}
            />
          </Pressable>
        )}
      </View>

      {/* 若选择内置字母键盘则在底部渲染 */}
      {inputMode === 'builtin' && currentWord && (
        <View style={styles.keyboardWrap}>
          <LetterKeyboard
            theme={theme}
            disabled={verdict === 'correct'}
            canSubmit
            submitLabel={verdict === 'wrong' && input.length === 0 ? '下一个 ›' : '检查 ✓'}
            onPressLetter={(ch) => {
              void audioService.playKeyTap(ch);
              if (verdict !== 'idle') setVerdict('idle');
              setInput((prev) => prev + ch);
            }}
            onPressSpace={() => {
              if (verdict !== 'idle') setVerdict('idle');
              setInput((prev) => prev + ' ');
            }}
            onPressBackspace={() => setInput((prev) => prev.slice(0, -1))}
            onSubmit={() => {
              if (verdict === 'wrong' && input.length === 0) {
                void handleManualNext();
              } else {
                void handleSubmit();
              }
            }}
          />
        </View>
      )}

      {/* 设置弹窗 */}
      <Modal visible={settingsOpen} transparent animationType="fade" onRequestClose={() => setSettingsOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setSettingsOpen(false)}>
          <Pressable style={[styles.sheetCard, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>拼写输入方式</Text>
            <View style={styles.pillRow}>
              {(
                [
                  { key: 'system', label: '系统键盘 / 手写笔' },
                  { key: 'builtin', label: '内置 A-Z 按键音键盘' },
                ] as const
              ).map((opt) => {
                const active = inputMode === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                    onPress={() => {
                      setInputMode(opt.key);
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
    </KeyboardAvoidingView>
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
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  inputUnderlineWrap: {
    width: '100%',
    minHeight: 50,
    justifyContent: 'center',
    borderBottomWidth: 1.5,
    paddingBottom: 6,
    alignItems: 'center',
    position: 'relative',
  },
  diffOverlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spellingInput: {
    width: '100%',
    fontSize: 30,
    fontWeight: '600',
    textAlign: 'center',
    paddingVertical: 6,
  },
  answerHint: {
    marginTop: 10,
    fontSize: 15,
    fontWeight: '600',
  },
  meaningText: {
    marginTop: 22,
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
  },
  bottomRow: {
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
  audioCircleBtn: {
    width: 52,
    height: 52,
    borderRadius: 26,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkCircleBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mergedNextBtn: {
    height: 44,
    paddingHorizontal: 14,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  keyboardWrap: {
    paddingHorizontal: spacing.sm,
    paddingBottom: 8,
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
  roundBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: radius.pill,
  },
  diffBlock: {
    width: '100%',
    alignItems: 'center',
    marginBottom: 14,
    gap: 12,
  },
  diffRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    justifyContent: 'center',
    gap: 3,
  },
  diffSyllableGroup: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  diffChar: {
    fontSize: 30,
    fontWeight: '600',
    letterSpacing: 0.5,
    lineHeight: 36,
  },
  syllableDot: {
    fontSize: 28,
    fontWeight: '800',
    marginHorizontal: 3,
    lineHeight: 36,
  },
  missingSlot: {
    height: 30,
    borderBottomWidth: 2.5,
    marginHorizontal: 2,
    marginBottom: 4,
  },
  diffDivider: {
    width: '82%',
    height: StyleSheet.hairlineWidth,
  },
  syllableAnswer: {
    fontSize: 30,
    fontWeight: '700',
    letterSpacing: 0.6,
    textAlign: 'center',
  },
  syllableAnswerBelow: {
    marginTop: 14,
    fontSize: 30,
    fontWeight: '700',
    letterSpacing: 0.6,
    textAlign: 'center',
  },
});
