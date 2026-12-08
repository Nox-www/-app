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

interface CoachMessage {
  id: string;
  role: 'user' | 'assistant';
  en: string;
  zh?: string;
  tipZh?: string;
}

interface WeakChip {
  spelling: string;
  count: number;
}

export default function ParroAiCoachScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ focusWord?: string; focusMeaning?: string }>();
  const accent = useAppStore((s) => s.settings.accent);
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);
  const configured = isAiConfigured(aiSettings);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const recorderState = useAudioRecorderState(recorder, 200);

  const [scene, setScene] = useState<SceneKey>('daily');
  const [weakChips, setWeakChips] = useState<WeakChip[]>([]);
  const [messages, setMessages] = useState<CoachMessage[]>([]);
  const [inputMode, setInputMode] = useState<'voice' | 'text'>('voice');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState<string | null>(null);

  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const webRecRef = useRef<any>(null);
  const webTextRef = useRef('');

  const focusWord = typeof params.focusWord === 'string' ? params.focusWord.trim() : '';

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

  useEffect(() => {
    const starterWord = focusWord || weakChips[0]?.spelling;
    const en = starterWord
      ? `Let's practice "${starterWord}" in ${SCENE_META[scene].label} conversation. Can you make a short sentence with it?`
      : `Welcome to Parro! Tap below to speak in English (${SCENE_META[scene].label}).`;
    const zh = starterWord
      ? `用 "${starterWord}" 聊一句近况吧？`
      : `围绕「${SCENE_META[scene].label}」场景开口聊两句英语吧。`;
    setMessages([{ id: 'welcome', role: 'assistant', en, zh }]);
  }, [focusWord, scene, weakChips.length]);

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
          `你是 Parro 英语口语教练，当前场景：${SCENE_META[scene].prompt}。` +
          (focusWord ? `重点练习词："${focusWord}"。` : '') +
          (weakList ? `今日薄弱词：${weakList}。` : '') +
          '只返回一个 JSON：{"replyEn":"1~2句自然英语回复并顺势追问","replyZh":"简短中文译文","tipZh":"若用户有更地道表达则给一句纠错建议（格式：原句 → 更地道），没有可留空"}';

        const history = messages
          .filter((m) => m.id !== 'welcome')
          .slice(-4)
          .map((m) => ({ role: m.role, content: m.en }));

        const res = await client.chatJson<{ replyEn?: string; replyZh?: string; tipZh?: string }>(
          [
            { role: 'system', content: sysPrompt },
            ...history,
            { role: 'user', content: cleaned },
          ],
          { temperature: 0.65, maxTokens: 320 }
        );
        const replyEn = (res.replyEn ?? '').trim() || 'Great try! Could you say a bit more?';
        const aiMsg: CoachMessage = {
          id: 'a_' + Date.now(),
          role: 'assistant',
          en: replyEn,
          zh: (res.replyZh ?? '').trim() || undefined,
          tipZh: (res.tipZh ?? '').trim() || undefined,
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
    [busy, focusWord, messages, scene, speakEn, weakChips]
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
                </View>
              );
            })}

            {busy && (
              <View style={[styles.aiBubble, styles.bubble, { backgroundColor: theme.semantic.lilac.bg }]}>
                <ActivityIndicator size="small" color={theme.semantic.lilac.fg} />
              </View>
            )}
          </ScrollView>

          {hint ? (
            <Text style={[styles.hintText, { color: theme.textSecondary }]}>{hint}</Text>
          ) : null}

          {/* 最多 2 颗快捷追问胶囊：(换个说法) (更难一点)（§5.7） */}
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

          {/* 底部固定高 52px：单一主输入控件 + 语音/键盘切换小圆钮（§5.7） */}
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
                  placeholder="输入英文回复…"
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
        </>
      )}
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
