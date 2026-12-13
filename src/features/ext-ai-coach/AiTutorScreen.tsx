/**
 * 插件 · ext-ai-coach · AiTutorScreen.tsx
 * --------------------------------------------------------
 * 内置全英文 AI 口语陪练页（路由 /plugin/ai-tutor，首页 quickActions 有入口）。
 *
 * 体验设计：
 *   1. 打开即用：本地生成一句 0 成本的英文开场（不烧 token），用户先开口。
 *   2. 之后每轮由 AI 外教围绕「今日刚背词 + 拼错词 + 模糊词」自然提问，
 *      并在 JSON 里附带 corrections（顺手纠错）与 newWords（对话新词）。
 *   3. 每个对话新词都有「＋」按钮：一键加入「明日额外待背池」（source = ai_tutor），
 *      同时刷新首页横幅计数。
 *   4. 会话按日期缓存在 plugin_kv，中途退出再回来继续聊。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { useRouter } from 'expo-router';

import { audioService } from '@core/audio/AudioService';
import { parroAlert } from '@core/ui';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import {
  addExtraWordForDate,
  getWordBySpelling,
  tomorrowKey,
  wordIdForSpelling,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

import { describeAiError } from './AiClient';
import {
  ensureAiCoachSettingsLoaded,
  isAiConfigured,
  useAiCoachSettingsStore,
} from './aiSettings';
import {
  buildTutorSystemPrompt,
  createTutorSession,
  loadTutorSession,
  makeTutorAssistantMessage,
  makeTutorUserMessage,
  pruneOldTutorSessions,
  requestTutorTurn,
  saveTutorSession,
} from './aiTutorService';
import { loadTodayLearningSnapshot, selectTutorTargets } from './learningSnapshot';
import type {
  AiTutorMessage,
  AiTutorNewWord,
  AiTutorSession,
  TutorTargetWord,
} from './types';

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return hh + ':' + mm;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function AiTutorScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const settings = useAiCoachSettingsStore((state) => state.settings);
  const settingsLoaded = useAiCoachSettingsStore((state) => state.loaded);
  const configured = isAiConfigured(settings);

  const [session, setSession] = useState<AiTutorSession | null>(null);
  const [targets, setTargets] = useState<TutorTargetWord[]>([]);
  const [profile, setProfile] = useState<UserProficiencyProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const sessionRef = useRef<AiTutorSession | null>(null);
  const mountedRef = useRef(true);

  // ------------------------------------------------------
  // 1. 初始化：读今日快照 + 恢复/新建今日会话
  // ------------------------------------------------------
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    void (async () => {
      setLoading(true);
      try {
        await ensureAiCoachSettingsLoaded();
        const snapshot = await loadTodayLearningSnapshot();
        void pruneOldTutorSessions();

        const picked = selectTutorTargets(snapshot);
        const existing = await loadTutorSession(snapshot.date);
        const next =
          existing !== null ? existing : createTutorSession(picked, snapshot.date);
        if (existing === null) {
          await saveTutorSession(next);
        }

        if (!mountedRef.current || cancelled) return;
        setProfile(snapshot.profile);
        setTargets(existing !== null && existing.targets.length > 0 ? existing.targets : picked);
        setSession(next);
        sessionRef.current = next;
      } catch (caught: unknown) {
        if (!mountedRef.current || cancelled) return;
        setError('加载今日学习数据失败：' + errorText(caught));
      } finally {
        if (!mountedRef.current || cancelled) return;
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    const timer = setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 100);
    return () => {
      clearTimeout(timer);
    };
  }, [session?.messages.length, busy]);

  // ------------------------------------------------------
  // 2. 发送一轮对话
  // ------------------------------------------------------
  const send = useCallback(
    async (raw?: string) => {
      const text = (raw ?? input).trim();
      const current = session;
      if (current === null || text.length === 0 || busy) return;

      if (!isAiConfigured(useAiCoachSettingsStore.getState().settings)) {
        setError('还没有配置 AI 模型。请到「我的 / 设置 → 🤖 AI 教练」填写 BaseURL、Model 与 API Key。');
        return;
      }
      if (profile === null) {
        setError('学习画像还没加载好，稍等一秒再试。');
        return;
      }

      const userMessage = makeTutorUserMessage(text);
      const baseMessages = current.messages;
      const optimistic: AiTutorSession = {
        ...current,
        messages: [...baseMessages, userMessage],
        updatedAt: Date.now(),
      };

      setSession(optimistic);
      sessionRef.current = optimistic;
      setInput('');
      setBusy(true);
      setError(null);

      try {
        await saveTutorSession(optimistic);
        const systemPrompt = buildTutorSystemPrompt(
          profile,
          current.targets.length > 0 ? current.targets : targets,
          current.date
        );
        const payload = await requestTutorTurn(systemPrompt, baseMessages, text);
        const assistant = makeTutorAssistantMessage(payload);
        const next: AiTutorSession = {
          ...optimistic,
          messages: [...optimistic.messages, assistant],
          updatedAt: Date.now(),
        };
        if (!mountedRef.current) return;
        setSession(next);
        sessionRef.current = next;
        await saveTutorSession(next);
      } catch (caught: unknown) {
        if (!mountedRef.current) return;
        // 回滚到发送前：问题退回输入框，用户改网络后可以直接再发
        setSession(current);
        sessionRef.current = current;
        setInput(text);
        setError(describeAiError(caught));
        try {
          await saveTutorSession(current);
        } catch {
          // 回滚落盘失败也不影响内存态
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [session, input, busy, profile, targets]
  );

  // ------------------------------------------------------
  // 3. 对话新词 -> 明日额外待背池
  // ------------------------------------------------------
  const addNewWord = useCallback(async (newWord: AiTutorNewWord, context: string) => {
    const current = sessionRef.current;
    if (current === null) return;
    const key = newWord.word.toLowerCase();
    if (current.addedSpellings.includes(key)) return;

    try {
      const existing = await getWordBySpelling(newWord.word);
      const targetDate = tomorrowKey();

      if (existing !== null) {
        await addExtraWordForDate(newWord.word, targetDate, 'ai_tutor', context, newWord.zh);
      } else {
        const wordObject: Word = {
          id: wordIdForSpelling(newWord.word),
          spelling: newWord.word,
          meanings: newWord.zh.length > 0 ? [{ pos: '', zh: newWord.zh }] : [],
          updatedAt: Date.now(),
        };
        await addExtraWordForDate(wordObject, targetDate, 'ai_tutor', context, newWord.zh);
      }

      const next: AiTutorSession = {
        ...current,
        addedSpellings: [...current.addedSpellings, key],
        updatedAt: Date.now(),
      };
      setSession(next);
      sessionRef.current = next;
      await saveTutorSession(next);

      void eventBus.emit('word:addedToExtraTomorrow', {
        wordId: existing !== null ? existing.id : wordIdForSpelling(newWord.word),
        targetDate,
        source: 'ai_tutor',
      });
      void useAppStore.getState().refreshTomorrowExtraCount();

      setNotice('“' + newWord.word + '” 已加入明日加餐池');
      setTimeout(() => {
        if (mountedRef.current) setNotice(null);
      }, 2400);
    } catch (caught: unknown) {
      setError('加入明日额外待背池失败：' + errorText(caught));
    }
  }, []);

  // ------------------------------------------------------
  // 4. 重新开始 / 发音
  // ------------------------------------------------------
  const resetSession = useCallback(() => {
    const current = sessionRef.current;
    if (current === null) return;
    parroAlert(
      '重新开始今日对话？',
      '会清空今天的陪练记录；已经加入「明日额外待背池」的单词不受影响。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '重新开始',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              const next = createTutorSession(
                targets.length > 0 ? targets : current.targets,
                current.date
              );
              setSession(next);
              sessionRef.current = next;
              setError(null);
              setInput('');
              await saveTutorSession(next);
            })();
          },
        },
      ]
    );
  }, [targets]);

  const speakTarget = useCallback((target: TutorTargetWord) => {
    const accent = useAppStore.getState().settings.accent;
    void audioService.speakWord(target.spelling, accent);
  }, []);

  // ------------------------------------------------------
  // 5. 单条消息渲染
  // ------------------------------------------------------
  const renderMessage = (message: AiTutorMessage) => {
    const isUser = message.role === 'user';
    return (
      <View key={message.id} style={isUser ? styles.userWrap : styles.aiWrap}>
        <View style={isUser ? styles.userBubble : styles.aiBubble}>
          {!isUser ? (
            <Text style={styles.aiLabel}>COACH TAN · {formatClock(message.createdAt)}</Text>
          ) : null}
          <Text style={isUser ? styles.userText : styles.aiText}>{message.content}</Text>

          {!isUser && message.corrections !== undefined && message.corrections.length > 0 ? (
            <View style={styles.correctionBox}>
              <Text style={styles.correctionTitle}>✍️ 顺手纠错</Text>
              {message.corrections.map((correction, index) => (
                <View key={correction.original + '_' + String(index)} style={styles.correctionItem}>
                  <View style={styles.correctionLine}>
                    <Text style={styles.correctionOriginal}>{correction.original}</Text>
                    <Text style={styles.correctionArrow}>→</Text>
                    <Text style={styles.correctionBetter}>{correction.better}</Text>
                  </View>
                  {correction.whyZh.length > 0 ? (
                    <Text style={styles.correctionWhy}>{correction.whyZh}</Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {!isUser && message.newWords !== undefined && message.newWords.length > 0 ? (
            <View style={styles.newWordsWrap}>
              <Text style={styles.newWordsLabel}>对话新词</Text>
              <View style={styles.newWordsChips}>
                {message.newWords.map((newWord) => {
                  const added =
                    session !== null && session.addedSpellings.includes(newWord.word.toLowerCase());
                  return (
                    <Pressable
                      key={newWord.word}
                      accessibilityRole="button"
                      disabled={added}
                      onPress={() => {
                        void addNewWord(newWord, message.content);
                      }}
                      style={[styles.newWordChip, added ? styles.newWordChipAdded : null]}
                    >
                      <Text style={[styles.newWordText, added ? styles.newWordTextAdded : null]}>
                        {added ? '✓ ' : '＋ '}
                        {newWord.word}
                        {newWord.zh.length > 0 ? ' · ' + newWord.zh : ''}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}
        </View>
      </View>
    );
  };

  // ------------------------------------------------------
  // 6. 渲染
  // ------------------------------------------------------
  const canSend = configured && profile !== null && input.trim().length > 0 && !busy;

  return (
    <View>
      <View style={styles.heroCard}>
        <View style={styles.heroTopRow}>
          <View style={styles.heroText}>
            <Text style={styles.kicker}>全英文 · 今日刚背词 + 易错词</Text>
            <Text style={styles.title}>🎙️ AI 口语陪练</Text>
          </View>
          {session !== null ? (
            <View style={styles.dateBadge}>
              <Text style={styles.dateBadgeText}>{session.date}</Text>
            </View>
          ) : null}
        </View>
        <Text style={styles.desc}>
          Coach Tan 会围绕你今天刚背的词和拼错过的词自然提问，顺手 recast 你的表达。
          点上面的词可以先听发音。
        </Text>

        {targets.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.targetScroll}
            contentContainerStyle={styles.targetContent}
            keyboardShouldPersistTaps="handled"
          >
            {targets.map((target) => (
              <Pressable
                key={target.wordId.length > 0 ? target.wordId : target.spelling}
                accessibilityRole="button"
                onPress={() => {
                  speakTarget(target);
                }}
                style={styles.targetChip}
              >
                <Text style={styles.targetWord}>{target.spelling}</Text>
                <Text style={styles.targetReason}>{target.reason}</Text>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}

        {notice !== null ? <Text style={styles.notice}>✓ {notice}</Text> : null}
      </View>

      {settingsLoaded && !configured ? (
        <View style={styles.setupCard}>
          <Text style={styles.setupTitle}>还差一步：配置 AI 模型</Text>
          <Text style={styles.setupHint}>
            在「我的 / 设置 → 🤖 AI 教练」填好 BaseURL、Model 与 API Key，保存后回到这里即可开练。
          </Text>
          <Pressable
            accessibilityRole="button"
            style={styles.primaryButton}
            onPress={() => {
              router.push('/profile');
            }}
          >
            <Text style={styles.primaryButtonText}>去设置</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.chatCard}>
        <View style={styles.chatHead}>
          <Text style={styles.chatTitle}>今日对话</Text>
          {session !== null ? (
            <Pressable accessibilityRole="button" onPress={resetSession}>
              <Text style={styles.resetText}>重新开始</Text>
            </Pressable>
          ) : null}
        </View>

        {loading ? (
          <View style={styles.centerBox}>
            <ActivityIndicator color={theme.accent} />
            <Text style={styles.centerText}>正在整理今天的词…</Text>
          </View>
        ) : null}

        {!loading && session !== null ? (
          <ScrollView
            ref={scrollRef}
            style={styles.messages}
            nestedScrollEnabled
            keyboardShouldPersistTaps="handled"
            onContentSizeChange={() => {
              scrollRef.current?.scrollToEnd({ animated: true });
            }}
          >
            {session.messages.map((message) => renderMessage(message))}
            {busy ? (
              <View style={styles.typingRow}>
                <ActivityIndicator size="small" color={theme.accent} />
                <Text style={styles.typingText}>Coach Tan is typing…</Text>
              </View>
            ) : null}
          </ScrollView>
        ) : null}

        {error !== null ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}

        <View style={styles.inputRow}>
          <TextInput
            value={input}
            onChangeText={setInput}
            editable={!busy && configured}
            placeholder={
              configured ? '用英文回答…（也可以问某个词怎么用）' : '配置 API 后才能对话'
            }
            placeholderTextColor={theme.textTertiary}
            style={styles.input}
            multiline
            maxLength={800}
            autoCorrect={false}
            autoCapitalize="sentences"
          />
          <Pressable
            accessibilityRole="button"
            disabled={!canSend}
            style={[styles.sendButton, !canSend ? styles.sendButtonDisabled : null]}
            onPress={() => {
              void send();
            }}
          >
            {busy ? (
              <ActivityIndicator size="small" color={theme.onAccent} />
            ) : (
              <Text style={styles.sendText}>发送</Text>
            )}
          </Pressable>
        </View>

        <Text style={styles.footnote}>
          纠错只在关键处出现；对话中新词点「＋」即可塞进「明日额外待背池」，不受每日新词配额限制。
        </Text>
      </View>
    </View>
  );
}

// ==========================================================
// 样式
// ==========================================================

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    heroCard: {
      padding: spacing.lg,
      borderRadius: radius.lg,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
    },
    heroTopRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
    },
    heroText: { flex: 1, paddingRight: spacing.md },
    kicker: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      letterSpacing: 0.3,
    },
    title: {
      fontSize: fontSize.headline,
      fontWeight: '800',
      color: theme.textPrimary,
      marginTop: 2,
    },
    dateBadge: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 3,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
    },
    dateBadgeText: {
      fontSize: fontSize.caption,
      color: theme.textSecondary,
      fontWeight: '600',
    },
    desc: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      lineHeight: 19,
      marginTop: spacing.sm,
    },
    targetScroll: { marginTop: spacing.md },
    targetContent: { paddingRight: spacing.md },
    targetChip: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radius.md,
      backgroundColor: theme.accentSoft,
      marginRight: 6,
      minWidth: 78,
    },
    targetWord: {
      fontSize: fontSize.body,
      fontWeight: '700',
      color: theme.accent,
    },
    targetReason: {
      fontSize: fontSize.caption,
      color: theme.textSecondary,
      marginTop: 1,
    },
    notice: {
      marginTop: spacing.sm,
      fontSize: fontSize.small,
      color: theme.success,
      fontWeight: '600',
    },
    setupCard: {
      marginTop: spacing.md,
      padding: spacing.lg,
      borderRadius: radius.lg,
      backgroundColor: theme.mastery.fuzzy_yellow.bg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.mastery.fuzzy_yellow.border,
    },
    setupTitle: {
      fontSize: fontSize.subhead,
      fontWeight: '700',
      color: theme.textPrimary,
    },
    setupHint: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      lineHeight: 19,
      marginTop: spacing.xs,
    },
    primaryButton: {
      alignSelf: 'flex-start',
      marginTop: spacing.md,
      paddingHorizontal: spacing.xl,
      paddingVertical: spacing.sm + 2,
      borderRadius: radius.pill,
      backgroundColor: theme.accent,
    },
    primaryButtonText: {
      fontSize: fontSize.body,
      fontWeight: '700',
      color: theme.onAccent,
    },
    chatCard: {
      marginTop: spacing.md,
      padding: spacing.lg,
      borderRadius: radius.lg,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
    },
    chatHead: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    chatTitle: {
      fontSize: fontSize.subhead,
      fontWeight: '700',
      color: theme.textPrimary,
    },
    resetText: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      fontWeight: '600',
    },
    centerBox: {
      paddingVertical: spacing.xl,
      alignItems: 'center',
    },
    centerText: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      marginTop: spacing.sm,
    },
    messages: { marginTop: spacing.md, maxHeight: 420 },
    userWrap: { alignItems: 'flex-end', marginBottom: spacing.sm },
    aiWrap: { alignItems: 'flex-start', marginBottom: spacing.sm },
    userBubble: {
      maxWidth: '88%',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: 14,
      borderBottomRightRadius: 4,
      backgroundColor: theme.accent,
    },
    aiBubble: {
      maxWidth: '94%',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: 14,
      borderBottomLeftRadius: 4,
      backgroundColor: theme.sunken,
    },
    userText: {
      fontSize: fontSize.body,
      lineHeight: 21,
      color: theme.onAccent,
    },
    aiText: {
      fontSize: fontSize.body,
      lineHeight: 22,
      color: theme.textPrimary,
    },
    aiLabel: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      marginBottom: 3,
      letterSpacing: 0.4,
    },
    correctionBox: {
      marginTop: spacing.sm,
      padding: spacing.sm,
      borderRadius: radius.sm,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
    },
    correctionTitle: {
      fontSize: fontSize.caption,
      fontWeight: '700',
      color: theme.warning,
      marginBottom: 4,
    },
    correctionItem: { marginTop: 4 },
    correctionLine: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
    },
    correctionOriginal: {
      fontSize: fontSize.small,
      color: theme.textTertiary,
      textDecorationLine: 'line-through',
    },
    correctionArrow: {
      fontSize: fontSize.small,
      color: theme.textTertiary,
      marginHorizontal: 4,
    },
    correctionBetter: {
      fontSize: fontSize.small,
      color: theme.success,
      fontWeight: '700',
      flexShrink: 1,
    },
    correctionWhy: {
      fontSize: fontSize.caption,
      color: theme.textSecondary,
      lineHeight: 16,
      marginTop: 2,
    },
    newWordsWrap: {
      marginTop: spacing.sm,
      paddingTop: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.divider,
    },
    newWordsLabel: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      marginBottom: 4,
    },
    newWordsChips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
    },
    newWordChip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 4,
      borderRadius: radius.pill,
      backgroundColor: theme.accentSoft,
      marginRight: 5,
      marginBottom: 5,
    },
    newWordChipAdded: {
      backgroundColor: theme.mastery.mastered_green.bg,
    },
    newWordText: {
      fontSize: fontSize.caption,
      color: theme.accent,
      fontWeight: '700',
    },
    newWordTextAdded: {
      color: theme.mastery.mastered_green.fg,
    },
    typingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: spacing.xs,
    },
    typingText: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      marginLeft: spacing.xs + 2,
    },
    errorBox: {
      marginTop: spacing.sm,
      padding: spacing.sm,
      borderRadius: radius.sm,
      backgroundColor: theme.mastery.unfamiliar_red.bg,
    },
    errorText: {
      fontSize: fontSize.small,
      color: theme.mastery.unfamiliar_red.fg,
      lineHeight: 19,
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      marginTop: spacing.md,
    },
    input: {
      flex: 1,
      minHeight: 44,
      maxHeight: 120,
      paddingHorizontal: spacing.md,
      paddingTop: 10,
      paddingBottom: 10,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      color: theme.textPrimary,
      fontSize: fontSize.body,
      lineHeight: 20,
    },
    sendButton: {
      marginLeft: spacing.sm,
      minWidth: 64,
      minHeight: 44,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sendButtonDisabled: { opacity: 0.45 },
    sendText: {
      fontSize: fontSize.small,
      fontWeight: '700',
      color: theme.onAccent,
    },
    footnote: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      lineHeight: 16,
      marginTop: spacing.sm,
    },
  });
}

export default AiTutorScreen;
