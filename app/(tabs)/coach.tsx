/**
 * app/(tabs)/coach.tsx
 * --------------------------------------------------------
 * Parro V3.2 一级 Tab「AI 教练」（strictly §4.2、§5.7）：
 *   - 顶栏固定高 48px：左「AI 教练」，右 [日常 ⌄] 向左浮层弹出 (日常) (面试) (雅思) (旅行)（无右上 ⚙）
 *   - 今日薄弱词横滑胶囊（点任意词打开全 App 唯一统一查词卡 Sheet）
 *   - lilac AI 气泡 + mint 用户气泡 + 最多 2 颗快捷追问胶囊 (换个说法) (更难一点)
 *   - 底部固定高 52px 单一主输入控件：默认 mint「点击/按住说话」+ 右侧 [⌨] 原地同高切换文字框
 *   - 未配置 AI 模型时展示 lilac 空状态卡 + 唯一按钮「去配置 AI 模型」
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ScrollViewInstance,
} from 'react-native';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from 'expo-audio';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Speech from 'expo-speech';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import {
  addExtraWordForDate,
  adjustWordUnfamiliarCount,
  getOrCreateWordProgress,
  tomorrowKey,
  upsertWordProgress,
  wordIdForSpelling,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { radius, spacing } from '@core/theme/theme';
import {
  CapsuleExpand,
  EmptyState,
  hapticImpactMedium,
  hapticSelection,
  useWordSheetStore,
  type CapsuleExpandOption,
} from '@core/ui';
import {
  describeAiError,
  ensureAiCoachSettingsLoaded,
  getAiClient,
  isAiConfigured,
  loadTodayLearningSnapshot,
  selectTutorTargets,
  useAiCoachSettingsStore,
} from '@features/ext-ai-coach';
import { transcribeSpeechAudio } from '@features/ext-ai-coach/aiSettings';

type SceneKey = 'daily' | 'interview' | 'ielts' | 'travel';

const SCENE_META: Record<SceneKey, { label: string; prompt: string }> = {
  daily: { label: '日常', prompt: '日常轻松英语闲聊场景' },
  interview: { label: '面试', prompt: '英文职场与求职面试场景' },
  ielts: { label: '雅思', prompt: '雅思口语 Part 2/3 考官互动场景' },
  travel: { label: '旅行', prompt: '海外自由行机场、酒店与点餐场景' },
};

const WELCOME_GREETINGS = [
  '你有什么想问的',
  '今天想先聊聊哪个单词或句子？',
  '发一句英语，我来帮你润色和接话',
  '想用今天背的词练一段对话吗？',
  '有拿不准的表达，直接问我就好',
] as const;

interface CoachAgentAction {
  type: 'add_tomorrow' | 'add_notebook' | 'mark_unfamiliar';
  word: string;
  reason?: string;
}

interface CoachMessage {
  id: string;
  role: 'user' | 'assistant';
  en: string;
  zh?: string;
  tipZh?: string;
  executedActions?: CoachAgentAction[];
}

interface WeakChip {
  spelling: string;
  count: number;
}

export default function ParroAiCoachScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{
    focusWord?: string;
    focusMeaning?: string;
    prefillWord?: string;
    prefillNonce?: string;
  }>();
  const accent = useAppStore((s) => s.settings.accent);
  const refreshTomorrowExtraCount = useAppStore((s) => s.refreshTomorrowExtraCount);
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);
  const configured = isAiConfigured(aiSettings);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const recorderState = useAudioRecorderState(recorder, 200);

  const [scene, setScene] = useState<SceneKey>('daily');
  const [weakChips, setWeakChips] = useState<WeakChip[]>([]);
  const [messages, setMessages] = useState<CoachMessage[]>([]);
  const [inputMode, setInputMode] = useState<'voice' | 'text'>('text');
  const [draft, setDraft] = useState('');
  const [greetingIdx, setGreetingIdx] = useState(0);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState<string | null>(null);

  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const webRecRef = useRef<any>(null);
  const webTextRef = useRef('');

  const focusWord = typeof params.focusWord === 'string' ? params.focusWord.trim() : '';
  const prefillWord = typeof params.prefillWord === 'string' ? params.prefillWord.trim() : '';
  const prefillNonce = typeof params.prefillNonce === 'string' ? params.prefillNonce : '';

  // 从查词卡片点击「问 AI >」跳转过来时，自动切到文字输入并在输入框预填该单词
  useEffect(() => {
    if (prefillWord.length > 0) {
      setInputMode('text');
      setDraft(prefillWord);
    }
  }, [prefillWord, prefillNonce]);

  // 键盘弹起时实时抬升输入框及其上方快捷胶囊，避免键盘遮挡任何交互内容
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const showEv = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEv = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const subShow = Keyboard.addListener(showEv, (e) => {
      setKeyboardHeight(e.endCoordinates?.height ?? 0);
      setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 80);
    });
    const subHide = Keyboard.addListener(hideEv, () => {
      setKeyboardHeight(0);
    });
    return () => {
      subShow.remove();
      subHide.remove();
    };
  }, []);

  useEffect(() => {
    void ensureAiCoachSettingsLoaded();
    void loadTodayLearningSnapshot()
      .then((snap) => {
        const picked = selectTutorTargets(snap, 8).map((t) => ({
          spelling: t.spelling,
          count: 1,
        }));
        setWeakChips(picked);
      })
      .catch(() => undefined);

    return () => {
      Speech.stop();
    };
  }, []);

  // 仅包含欢迎气泡时，定时自动轮换几条预生成开场白（也可点击开场气泡立即切换）
  useEffect(() => {
    setMessages((prev) => {
      const greeting = WELCOME_GREETINGS[greetingIdx];
      if (prev.length === 0 || (prev.length === 1 && prev[0].id === 'welcome')) {
        return [{ id: 'welcome', role: 'assistant', en: greeting }];
      }
      return prev;
    });
  }, [greetingIdx, scene]);

  useEffect(() => {
    const timer = setInterval(() => {
      setGreetingIdx((idx) => (idx + 1) % WELCOME_GREETINGS.length);
    }, 5500);
    return () => clearInterval(timer);
  }, []);

  const speakEn = useCallback(
    (text: string) => {
      try {
        Speech.stop();
        Speech.speak(text, {
          language: accent === 'uk' ? 'en-GB' : 'en-US',
          rate: 0.95,
          volume: 1.0,
        });
      } catch {
        // ignore
      }
    },
    [accent]
  );

  const sendMessage = useCallback(
    async (text: string) => {
      const cleaned = text.trim();
      if (!cleaned || busy) return;

      const userMsg: CoachMessage = { id: 'u_' + Date.now(), role: 'user', en: cleaned };
      setMessages((prev) => [...prev, userMsg]);
      setBusy(true);
      setHint(null);
      setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 60);

      try {
        const client = await getAiClient();
        const weakList = weakChips.map((w) => w.spelling).slice(0, 6).join(', ');
        const sysPrompt =
          `你是嵌入在 Parro 背词软件里的智能英语学习 Agent 教练，当前场景：${SCENE_META[scene].prompt}。` +
          (focusWord ? `重点练习词："${focusWord}"。` : '') +
          (weakList ? `用户今日薄弱词：${weakList}。` : '') +
          '你拥有直接操作软件学习计划的权限：\n' +
          '1) 当对话中发现用户对某个英文单词理解不准、用错、表示不会/遗忘时，自动把该词放入 actions 数组（type: "add_tomorrow"）加入明日背词计划，并在回复中指出；\n' +
          '2) 当用户主动要求把某些单词加入明天计划、加入词本或标记不熟时，立即在 actions 中输出对应动作。\n' +
          '只返回一个合法 JSON：' +
          '{"replyEn":"1~2句自然英语回复（如用户用中文提问可用简洁双语回应）","replyZh":"简短中文译文或中文说明","tipZh":"若用户有理解偏差或更地道表达，给一句纠错建议，没有可留空","actions":[{"type":"add_tomorrow"|"add_notebook"|"mark_unfamiliar","word":"纯英文单词原形","reason":"简短中文原因"}]}';

        const history = messages
          .filter((m) => m.id !== 'welcome')
          .slice(-4)
          .map((m) => ({ role: m.role, content: m.en }));

        const res = await client.chatJson<{
          replyEn?: string;
          replyZh?: string;
          tipZh?: string;
          actions?: Array<{ type?: string; word?: string; reason?: string }>;
        }>(
          [
            { role: 'system', content: sysPrompt },
            ...history,
            { role: 'user', content: cleaned },
          ],
          { temperature: 0.6, maxTokens: 460 }
        );

        // 执行 Agent 工具调用：真正写入 SQLite 明日计划 / 词本 / 不熟度
        const executedActions: CoachAgentAction[] = [];
        const rawActions = Array.isArray(res.actions) ? res.actions : [];
        const seenActionKeys = new Set<string>();
        let touchedTomorrow = false;

        for (const act of rawActions.slice(0, 8)) {
          const w = typeof act?.word === 'string' ? act.word.trim().replace(/^[^A-Za-z]+|[^A-Za-z'-]+$/g, '') : '';
          const type = act?.type;
          if (!w || !/^[A-Za-z][A-Za-z' -]{0,36}$/.test(w)) continue;
          if (type !== 'add_tomorrow' && type !== 'add_notebook' && type !== 'mark_unfamiliar') continue;
          const dedupeKey = `${type}:${w.toLowerCase()}`;
          if (seenActionKeys.has(dedupeKey)) continue;
          seenActionKeys.add(dedupeKey);

          try {
            if (type === 'add_tomorrow') {
              const targetDate = tomorrowKey();
              const added = await addExtraWordForDate(w, targetDate, 'ai_tutor', cleaned);
              await eventBus.emit('word:addedToExtraTomorrow', {
                wordId: added.wordId,
                targetDate,
                source: 'ai_tutor',
              });
              touchedTomorrow = true;
            } else if (type === 'add_notebook') {
              const wid = wordIdForSpelling(w);
              const curr = await getOrCreateWordProgress(wid);
              await upsertWordProgress({ ...curr, inVocabNotebook: true });
            } else if (type === 'mark_unfamiliar') {
              const wid = wordIdForSpelling(w);
              await adjustWordUnfamiliarCount(wid, 1);
            }
            executedActions.push({
              type,
              word: w,
              reason: typeof act.reason === 'string' ? act.reason.trim() : undefined,
            });
          } catch (actErr: unknown) {
            console.warn('[coach-agent] 执行动作失败：', actErr);
          }
        }
        if (touchedTomorrow) {
          void refreshTomorrowExtraCount();
        }

        const replyEn = (res.replyEn ?? '').trim() || 'Great try! Could you say a bit more?';
        const aiMsg: CoachMessage = {
          id: 'a_' + Date.now(),
          role: 'assistant',
          en: replyEn,
          zh: (res.replyZh ?? '').trim() || undefined,
          tipZh: (res.tipZh ?? '').trim() || undefined,
          executedActions: executedActions.length > 0 ? executedActions : undefined,
        };
        setMessages((prev) => [...prev, aiMsg]);
        speakEn(replyEn);
        setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 80);
      } catch (err: unknown) {
        setHint(describeAiError(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, focusWord, messages, refreshTomorrowExtraCount, scene, speakEn, weakChips]
  );

  const handleToggleVoice = useCallback(async () => {
    if (busy) return;
    if (recorderState.isRecording) {
      setBusy(true);
      setHint('正在识别语音…');
      try {
        if (webRecRef.current) {
          try {
            webRecRef.current.stop();
          } catch {
            // ignore
          }
        }
        await recorder.stop();
        await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(
          () => undefined
        );
        let recognized = webTextRef.current.trim();
        webTextRef.current = '';
        if (!recognized && recorder.uri) {
          recognized = await transcribeSpeechAudio(recorder.uri);
        }
        if (!recognized) {
          setBusy(false);
          setHint('未听清语音，请靠近麦克风重试或点右侧键盘输入');
          return;
        }
        setBusy(false);
        await sendMessage(recognized);
      } catch (err: unknown) {
        setBusy(false);
        setHint(describeAiError(err));
      }
      return;
    }

    try {
      hapticImpactMedium();
      Speech.stop();
      setHint(null);
      webTextRef.current = '';

      if (Platform.OS === 'web' && typeof window !== 'undefined') {
        const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        if (SR) {
          const rec = new SR();
          rec.lang = accent === 'uk' ? 'en-GB' : 'en-US';
          rec.interimResults = true;
          rec.onresult = (ev: any) => {
            let txt = '';
            for (let i = 0; i < ev.results.length; i += 1) {
              txt += ev.results[i][0]?.transcript ?? '';
            }
            webTextRef.current = txt;
          };
          try {
            rec.start();
            webRecRef.current = rec;
          } catch {
            // fallback
          }
        }
      }

      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        setHint('需要麦克风权限才能语音对话');
        return;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true }).catch(
        () => undefined
      );
      await recorder.prepareToRecordAsync();
      recorder.record();
    } catch (err: unknown) {
      setHint('启动录音失败：' + (err instanceof Error ? err.message : String(err)));
    }
  }, [accent, busy, recorder, recorderState.isRecording, sendMessage]);

  const sceneOptions = useMemo<CapsuleExpandOption[]>(
    () =>
      (['daily', 'interview', 'ielts', 'travel'] as const).map((k) => ({
        id: k,
        label: SCENE_META[k].label,
        active: scene === k,
        onPress: () => setScene(k),
      })),
    [scene]
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 8 : 0}
      >
      {/* 顶栏固定高 48px：AI 教练 | [日常 ⌄] 向左浮层弹出（严禁放右上 ⚙ — §4.2） */}
      <View style={styles.topBar}>
        <Text style={[styles.pageTitle, { color: theme.textPrimary }]}>AI 教练</Text>

        <CapsuleExpand
          direction="down"
          dropdownWidth={124}
          options={sceneOptions}
          renderTrigger={({ open, toggle }) => (
            <Pressable
              hitSlop={4}
              onPress={toggle}
              style={[
                styles.scenePill,
                {
                  backgroundColor: open ? theme.mint : theme.sunken,
                  borderColor: open ? theme.accent : 'transparent',
                },
              ]}
            >
              <Text
                style={{
                  color: open ? theme.onMint : theme.textSecondary,
                  fontSize: 13,
                  fontWeight: '600',
                }}
              >
                {SCENE_META[scene].label}
              </Text>
              <LineIcon
                name={open ? 'chevron-up' : 'chevron-down'}
                size={13}
                color={open ? theme.onMint : theme.textSecondary}
              />
            </Pressable>
          )}
        />
      </View>

      {/* 今日薄弱词横滑胶囊（点击直接打开统一查词卡 Sheet） */}
      {weakChips.length > 0 && (
        <View style={styles.weakBar}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.weakScroll}
          >
            {weakChips.map((item) => (
              <Pressable
                key={item.spelling}
                hitSlop={4}
                style={[
                  styles.weakChip,
                  {
                    backgroundColor: theme.semantic.lemon.bg,
                    borderColor: theme.semantic.lemon.border,
                  },
                ]}
                onPress={() => {
                  hapticSelection();
                  openWordSheet({ word: item.spelling, source: 'ai_tutor' });
                }}
              >
                <Text style={{ color: theme.semantic.lemon.fg, fontSize: 13, fontWeight: '600' }}>
                  {item.spelling}
                </Text>
                {item.count > 1 ? (
                  <Text style={{ color: theme.semantic.lemon.fg, fontSize: 11, opacity: 0.75 }}>
                    ×{item.count}
                  </Text>
                ) : null}
              </Pressable>
            ))}
          </ScrollView>
        </View>
      )}

      {/* 未配置 AI 模型时：lilac 空状态卡 + 唯一按钮「去配置 AI 模型」（§5.7） */}
      {!configured ? (
        <View style={styles.unconfiguredWrap}>
          <EmptyState
            icon="message-circle"
            title="连接你的 AI 口语教练"
            description="在「我的 → 设置」填一次 API Key，即可围绕今日薄弱词开启语音与文字情景陪练。"
            actionLabel="去配置 AI 模型"
            onAction={() => router.push('/settings')}
            tone="lilac"
          />
        </View>
      ) : (
        <>
          <ScrollView
            ref={scrollRef}
            style={styles.chatScroll}
            contentContainerStyle={styles.chatContent}
            showsVerticalScrollIndicator={false}
          >
            {messages.map((msg) => {
              const isUser = msg.role === 'user';
              return (
                <View key={msg.id} style={{ gap: 6 }}>
                  <Pressable
                    onPress={() => {
                      if (msg.id === 'welcome') {
                        hapticSelection();
                        setGreetingIdx((idx) => (idx + 1) % WELCOME_GREETINGS.length);
                        return;
                      }
                      if (!isUser) speakEn(msg.en);
                    }}
                    style={[
                      styles.bubble,
                      isUser
                        ? [styles.userBubble, { backgroundColor: theme.mint }]
                        : [styles.aiBubble, { backgroundColor: theme.semantic.lilac.bg }],
                    ]}
                  >
                    <Text
                      style={[
                        styles.bubbleEn,
                        { color: isUser ? theme.onMint : theme.semantic.lilac.fg },
                      ]}
                    >
                      {msg.en}
                    </Text>
                    {msg.zh ? (
                      <Text
                        style={[
                          styles.bubbleZh,
                          { color: isUser ? theme.onMint : theme.semantic.lilac.fg, opacity: 0.78 },
                        ]}
                      >
                        {msg.zh}
                      </Text>
                    ) : null}
                  </Pressable>

                  {msg.tipZh ? (
                    <View
                      style={[
                        styles.tipPill,
                        { backgroundColor: theme.card, borderColor: theme.cardBorder },
                      ]}
                    >
                      <Text style={{ color: theme.textSecondary, fontSize: 12, lineHeight: 18 }}>
                        顺手纠错：{msg.tipZh}
                      </Text>
                    </View>
                  ) : null}

                  {msg.executedActions && msg.executedActions.length > 0 ? (
                    <View style={styles.agentActionsWrap}>
                      {msg.executedActions.map((act, idx) => {
                        const verb =
                          act.type === 'add_tomorrow'
                            ? '已加入明日计划'
                            : act.type === 'add_notebook'
                              ? '已加入词本'
                              : '已标不熟 +1';
                        return (
                          <Pressable
                            key={`${act.type}_${act.word}_${idx}`}
                            onPress={() => {
                              hapticSelection();
                              openWordSheet({ word: act.word, source: 'ai_tutor' });
                            }}
                            style={[
                              styles.agentActionPill,
                              {
                                backgroundColor: theme.semantic.mintGreen.bg,
                                borderColor: theme.semantic.mintGreen.border,
                              },
                            ]}
                          >
                            <LineIcon
                              name="check-circle"
                              size={13}
                              color={theme.semantic.mintGreen.fg}
                            />
                            <Text
                              style={{
                                color: theme.semantic.mintGreen.fg,
                                fontSize: 12,
                                fontWeight: '600',
                                flexShrink: 1,
                              }}
                            >
                              {verb}：{act.word}
                              {act.reason ? `（${act.reason}）` : ''}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              );
            })}

            {busy && (
              <View style={[styles.aiBubble, styles.bubble, { backgroundColor: theme.semantic.lilac.bg }]}>
                <ActivityIndicator size="small" color={theme.semantic.lilac.fg} />
              </View>
            )}
          </ScrollView>

          {/* 底部悬浮输入区（键盘弹起时整体随键盘同步抬升，快捷追问与换句提示始终浮在键盘之上） */}
          <View
            style={{
              paddingBottom:
                Platform.OS === 'android' && keyboardHeight > 0 ? 8 : 6,
            }}
          >
            {hint ? (
              <Text style={[styles.hintText, { color: theme.textSecondary }]}>{hint}</Text>
            ) : null}

            {/* 快捷追问胶囊：(换个说法) (更难一点) */}
            <View style={styles.quickRow}>
              <Pressable
                hitSlop={4}
                disabled={busy}
                style={[styles.quickPill, { backgroundColor: theme.sunken }]}
                onPress={() => void sendMessage('Could you rephrase that in another natural way?')}
              >
                <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '600' }}>
                  换个说法
                </Text>
              </Pressable>
              <Pressable
                hitSlop={4}
                disabled={busy}
                style={[styles.quickPill, { backgroundColor: theme.sunken }]}
                onPress={() => void sendMessage('Make the next question a bit more challenging.')}
              >
                <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '600' }}>
                  更难一点
                </Text>
              </Pressable>
            </View>

            {/* 底部固定高 52px：单一主输入控件 + 语音/键盘切换小圆钮 */}
            <View style={styles.inputBar}>
              {inputMode === 'voice' ? (
                <Pressable
                  disabled={busy}
                  onPress={() => void handleToggleVoice()}
                  style={({ pressed }) => [
                    styles.voiceMainBtn,
                    {
                      backgroundColor: recorderState.isRecording
                        ? theme.semantic.pink.bg
                        : theme.mint,
                      transform: [{ scale: pressed ? 0.97 : 1 }],
                    },
                  ]}
                >
                  <LineIcon
                    name={recorderState.isRecording ? 'square' : 'mic'}
                    size={17}
                    color={recorderState.isRecording ? theme.semantic.pink.fg : theme.onMint}
                  />
                  <Text
                    style={[
                      styles.voiceBtnText,
                      { color: recorderState.isRecording ? theme.semantic.pink.fg : theme.onMint },
                    ]}
                  >
                    {recorderState.isRecording
                      ? `说完了，点此发送 (${Math.max(1, Math.round((recorderState.durationMillis ?? 0) / 1000))}s)`
                      : '点击说话'}
                  </Text>
                </Pressable>
              ) : (
                <View
                  style={[
                    styles.textInputWrap,
                    { backgroundColor: theme.sunken, borderColor: theme.cardBorder },
                  ]}
                >
                  <TextInput
                    value={draft}
                    onChangeText={setDraft}
                    placeholder=""
                    placeholderTextColor={theme.textTertiary}
                    returnKeyType="send"
                    onSubmitEditing={() => {
                      const t = draft.trim();
                      if (t) {
                        setDraft('');
                        void sendMessage(t);
                      }
                    }}
                    style={[styles.textInput, { color: theme.textPrimary }]}
                  />
                  {draft.trim().length > 0 && (
                    <Pressable
                      hitSlop={6}
                      onPress={() => {
                        const t = draft.trim();
                        if (t) {
                          setDraft('');
                          void sendMessage(t);
                        }
                      }}
                    >
                      <LineIcon name="send" size={16} color={theme.accent} />
                    </Pressable>
                  )}
                </View>
              )}

              <Pressable
                hitSlop={4}
                style={[styles.modeCircleBtn, { backgroundColor: theme.sunken }]}
                onPress={() => {
                  hapticSelection();
                  setInputMode((m) => (m === 'voice' ? 'text' : 'voice'));
                }}
                accessibilityLabel={inputMode === 'voice' ? '切换文字输入' : '切换语音输入'}
              >
                <LineIcon
                  name={inputMode === 'voice' ? 'edit-3' : 'mic'}
                  size={18}
                  color={theme.textSecondary}
                />
              </Pressable>
            </View>
          </View>
        </>
      )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 48,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  pageTitle: {
    fontSize: 24,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  scenePill: {
    height: 34,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  weakBar: {
    height: 44,
    justifyContent: 'center',
  },
  weakScroll: {
    paddingHorizontal: 20,
    gap: 8,
    alignItems: 'center',
  },
  weakChip: {
    height: 32,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  unconfiguredWrap: {
    flex: 1,
    padding: 20,
    justifyContent: 'center',
  },
  chatScroll: { flex: 1 },
  chatContent: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    gap: 12,
  },
  bubble: {
    maxWidth: '86%',
    borderRadius: radius.lg,
    paddingHorizontal: 15,
    paddingVertical: 12,
  },
  aiBubble: {
    alignSelf: 'flex-start',
  },
  userBubble: {
    alignSelf: 'flex-end',
  },
  bubbleEn: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '500',
  },
  bubbleZh: {
    fontSize: 12,
    lineHeight: 18,
    marginTop: 4,
  },
  tipPill: {
    alignSelf: 'flex-start',
    maxWidth: '86%',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  agentActionsWrap: {
    alignSelf: 'flex-start',
    maxWidth: '90%',
    gap: 6,
  },
  agentActionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  hintText: {
    textAlign: 'center',
    fontSize: 12,
    paddingHorizontal: 20,
    marginBottom: 4,
  },
  quickRow: {
    flexDirection: 'row',
    paddingHorizontal: 20,
    gap: 8,
    paddingBottom: 6,
  },
  quickPill: {
    height: 32,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputBar: {
    height: 52,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  voiceMainBtn: {
    flex: 1,
    height: 42,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  voiceBtnText: {
    fontSize: 14,
    fontWeight: '700',
  },
  textInputWrap: {
    flex: 1,
    height: 42,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 15,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  textInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
  modeCircleBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
