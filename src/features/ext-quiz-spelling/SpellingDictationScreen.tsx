/**
 * src/features/ext-quiz-spelling/SpellingDictationScreen.tsx
 * --------------------------------------------------------
 * 图6「单词拼写」极简重构页（100% 跟随双主题）：
 *   - 顶栏：< 1/N | 右侧 [熟] ☆ ⚙
 *   - 中部：青色光标横线输入 + 下方词性释义 + 可选音节格提示
 *   - 底栏：左 ( 不熟悉度数字  - ) | 正中圆形音频播放键（按一下播发音） | 右 ✓ 校验提交
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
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

import { LetterKeyboard } from './LetterKeyboard';
import { loadQuizData } from './quizData';
import { useQuizPrefsStore } from './quizPrefs';
import { commitSpellingResult, finishQuizSession, recordSpellingError } from './progressOps';
import { compareSpelling, normalizeSpellingInput } from './spellingUtils';

export function SpellingDictationScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ listId?: string; source?: string }>();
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
  const [verdict, setVerdict] = useState<'idle' | 'correct' | 'wrong'>('idle');
  const [hadErrorOnWord, setHadErrorOnWord] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const inputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);

  useEffect(() => {
    void hydratePrefs();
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
        setWords(loadedWords);
        const prog = await listProgressByWordIds(loadedWords.map((w) => w.id));
        if (alive) setProgressMap(prog);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [hydratePrefs, params.listId, params.source, planRevision, settings.activeBookId, settings.dailyNewListQuota]);

  const currentWord = words[index] ?? null;
  const currentProgress = currentWord ? progressMap[currentWord.id] : undefined;
  const unfamiliarCount = currentProgress?.unfamiliarCount ?? 0;
  const isMastered = currentProgress?.colorTag === 'mastered_green';
  const inNotebook = currentProgress?.inVocabNotebook === true;
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  useEffect(() => {
    if (currentWord) {
      void audioService.speakWord(currentWord.spelling, accent);
    }
  }, [currentWord, accent]);

  const playCurrentAudio = useCallback(() => {
    if (!currentWord) return;
    void audioService.speakWord(currentWord.spelling, accent);
  }, [accent, currentWord]);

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

  const advanceNext = useCallback(() => {
    if (index + 1 < words.length) {
      setIndex((i) => i + 1);
      setInput('');
      setVerdict('idle');
      setHadErrorOnWord(false);
    } else {
      finishQuizSession(words.length, todayDateKey());
      if (router.canGoBack()) router.back();
      else router.replace('/');
    }
  }, [index, router, words.length]);

  const handleSubmit = useCallback(async () => {
    if (!currentWord) return;
    const cleaned = normalizeSpellingInput(input);
    const isOk = compareSpelling(cleaned, currentWord.spelling);

    if (isOk) {
      setVerdict('correct');
      void audioService.playCorrect();
      await commitSpellingResult(currentWord.id, 'correct', hadErrorOnWord ? 1 : 0);
      setTimeout(() => {
        advanceNext();
      }, 750);
    } else {
      setVerdict('wrong');
      setHadErrorOnWord(true);
      void audioService.playWrong();
      await recordSpellingError(currentWord.id, cleaned);
      const updated = await adjustWordUnfamiliarCount(currentWord.id, 1);
      setProgressMap((prev) => ({ ...prev, [currentWord.id]: updated }));
      setTimeout(() => {
        setInput('');
        setVerdict('idle');
      }, 900);
    }
  }, [advanceNext, currentWord, hadErrorOnWord, input]);

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: theme.bg }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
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

      {/* 中部横线光标输入 + 中文释义 */}
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : currentWord ? (
        <View style={styles.center}>
          <View style={[styles.inputUnderlineWrap, { borderBottomColor: verdict === 'wrong' ? theme.danger : verdict === 'correct' ? theme.success : theme.divider }]}>
            <TextInput
              ref={inputRef}
              value={input}
              onChangeText={(txt) => {
                setInput(txt);
                if (verdict !== 'idle') setVerdict('idle');
              }}
              showSoftInputOnFocus={inputMode === 'system'}
              autoFocus={inputMode === 'system'}
              autoCapitalize="none"
              autoCorrect={false}
              selectionColor={theme.accent}
              placeholder=" "
              onSubmitEditing={() => void handleSubmit()}
              style={[
                styles.spellingInput,
                {
                  color:
                    verdict === 'wrong'
                      ? theme.danger
                      : verdict === 'correct'
                      ? theme.success
                      : theme.textPrimary,
                },
              ]}
            />
          </View>

          {verdict === 'wrong' && (
            <Text style={[styles.answerHint, { color: theme.danger }]}>
              正确拼写：{currentWord.spelling}
            </Text>
          )}

          <Text style={[styles.meaningText, { color: theme.textPrimary }]}>
            {currentWord.meanings.map((m) => `${m.pos}${m.zh}`).join('；') || '暂无释义'}
          </Text>
        </View>
      ) : (
        <View style={styles.center}>
          <Text style={{ color: theme.textSecondary }}>暂无拼写词表</Text>
        </View>
      )}

      {/* 底栏：左 (1 -) | 中 圆形音频键(按一下播放音频) | 右 ✓ 提交 */}
      <View style={styles.bottomRow}>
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
          style={[styles.audioCircleBtn, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
          onPress={playCurrentAudio}
        >
          <Text style={{ color: theme.textPrimary, fontSize: 22 }}>🔊</Text>
        </Pressable>

        <Pressable
          style={[styles.checkCircleBtn, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
          onPress={() => void handleSubmit()}
        >
          <Text style={{ color: theme.accent, fontSize: 20, fontWeight: '700' }}>✓</Text>
        </Pressable>
      </View>

      {/* 若选择内置字母键盘则在底部渲染 */}
      {inputMode === 'builtin' && currentWord && (
        <View style={styles.keyboardWrap}>
          <LetterKeyboard
            theme={theme}
            disabled={verdict === 'correct'}
            canSubmit={input.trim().length > 0}
            onPressLetter={(ch) => {
              void audioService.playKeyTap(ch);
              setInput((prev) => prev + ch);
            }}
            onPressSpace={() => setInput((prev) => prev + ' ')}
            onPressBackspace={() => setInput((prev) => prev.slice(0, -1))}
            onSubmit={() => void handleSubmit()}
          />
        </View>
      )}

      {/* 设置弹窗 */}
      <Modal visible={settingsOpen} transparent animationType="slide" onRequestClose={() => setSettingsOpen(false)}>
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
    borderBottomWidth: 1.5,
    paddingBottom: 6,
    alignItems: 'center',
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
});
