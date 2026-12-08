/**
 * src/features/ext-ai-coach/WalkieTalkieCoachPanel.tsx
 * --------------------------------------------------------
 * 方案 A · 对讲机式 AI 语音纠音与情景对话面板（Expo SDK 58 · expo-audio + expo-speech）：
 *   1. 支持内嵌在查词页「纠音」栏（围绕当前查询单词练发音与造句），也支持独立全屏陪练页。
 *   2. 点击开始说话 / 再点发送（或按住说话松开发送）：
 *      - 原生麦克风录音（保留「▶ 回听我的录音」与原声直接对比）
 *      - 自动调用「统一 AI 接口中心」STT 转文字（Web 端额外支持浏览器原生语音识别）
 *      - 结合当前重点词 + 今日薄弱词生成地道口语回复与发音/表达纠错
 *      - 自动语音朗读回复（音量恒定 1.0），默认开启「盲听折叠字幕」，点击可展开中英双语
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  createAudioPlayer,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
  type AudioPlayer,
} from 'expo-audio';
import { useRouter } from 'expo-router';
import * as Speech from 'expo-speech';

import { LineIcon } from '@core/components/LineIcon';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

import { describeAiError } from './AiClient';
import {
  ensureAiCoachSettingsLoaded,
  getAiClient,
  isAiConfigured,
  transcribeSpeechAudio,
  useAiCoachSettingsStore,
} from './aiSettings';
import { loadTodayLearningSnapshot, selectTutorTargets } from './learningSnapshot';

export interface WalkieTalkieCoachPanelProps {
  /** 在查词页「纠音」内嵌时传入当前单词 */
  focusWord?: string;
  focusMeaning?: string;
  /** 是否作为独立全屏路由展示 */
  fullScreen?: boolean;
}

interface VoiceTurn {
  id: string;
  role: 'user' | 'assistant';
  en: string;
  zh?: string;
  tipZh?: string;
  userAudioUri?: string;
  transcriptRevealed: boolean;
}

interface CoachReplyJson {
  replyEn?: string;
  replyZh?: string;
  tipZh?: string;
}

export function WalkieTalkieCoachPanel({
  focusWord,
  focusMeaning,
  fullScreen = false,
}: WalkieTalkieCoachPanelProps) {
  const theme = useAppTheme();
  const router = useRouter();
  const accent = useAppStore((s) => s.settings.accent);
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);
  const configured = isAiConfigured(aiSettings);

  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const recorderState = useAudioRecorderState(recorder, 200);

  const [turns, setTurns] = useState<VoiceTurn[]>([]);
  const [weakWords, setWeakWords] = useState<string[]>([]);
  const [statusHint, setStatusHint] = useState<string | null>(null);
  const [processing, setProcessing] = useState(false);
  const [manualDraft, setManualDraft] = useState('');
  const [speakingTurnId, setSpeakingTurnId] = useState<string | null>(null);

  const replayPlayerRef = useRef<AudioPlayer | null>(null);
  const webRecognitionRef = useRef<any>(null);
  const webTranscriptRef = useRef<string>('');

  useEffect(() => {
    void ensureAiCoachSettingsLoaded();
    void loadTodayLearningSnapshot()
      .then((snap) => {
        const picked = selectTutorTargets(snap, 6).map((t) => t.spelling);
        setWeakWords(picked);
      })
      .catch(() => undefined);

    return () => {
      Speech.stop();
      if (replayPlayerRef.current) {
        try {
          replayPlayerRef.current.pause();
          replayPlayerRef.current.remove();
        } catch {
          // ignore
        }
        replayPlayerRef.current = null;
      }
    };
  }, []);

  // 切换单词时初始化一条轻量引导语
  useEffect(() => {
    const target = focusWord?.trim();
    const welcomeEn = target
      ? `Try saying "${target}" or make a short sentence with "${target}"!`
      : 'Tap the microphone below and speak in English to start our conversation!';
    const welcomeZh = target
      ? `试着读出 “${target}”（${focusMeaning ?? ''}），或用它造个短句跟我对话吧！`
      : '点击下方麦克风直接开口说英语，我会围绕你今日背过的薄弱词陪你对话纠音。';
    setTurns([
      {
        id: 'welcome',
        role: 'assistant',
        en: welcomeEn,
        zh: welcomeZh,
        transcriptRevealed: true,
      },
    ]);
    setStatusHint(null);
  }, [focusWord, focusMeaning]);

  const speakAssistantText = useCallback(
    (turnId: string, text: string) => {
      try {
        Speech.stop();
        setSpeakingTurnId(turnId);
        Speech.speak(text, {
          language: accent === 'uk' ? 'en-GB' : 'en-US',
          rate: 0.95,
          pitch: 1.0,
          volume: 1.0,
          onDone: () => setSpeakingTurnId((curr) => (curr === turnId ? null : curr)),
          onStopped: () => setSpeakingTurnId((curr) => (curr === turnId ? null : curr)),
          onError: () => setSpeakingTurnId((curr) => (curr === turnId ? null : curr)),
        });
      } catch {
        setSpeakingTurnId(null);
      }
    },
    [accent]
  );

  const playUserRecording = useCallback((uri: string) => {
    try {
      Speech.stop();
      if (replayPlayerRef.current) {
        try {
          replayPlayerRef.current.pause();
          replayPlayerRef.current.remove();
        } catch {
          // ignore
        }
      }
      const player = createAudioPlayer({ uri });
      player.volume = 1.0;
      replayPlayerRef.current = player;
      player.play();
    } catch (err: unknown) {
      setStatusHint('回放失败：' + (err instanceof Error ? err.message : String(err)));
    }
  }, []);

  const sendSpokenTextToCoach = useCallback(
    async (userText: string, recordingUri?: string) => {
      const cleaned = userText.trim();
      if (!cleaned) return;

      const userTurn: VoiceTurn = {
        id: 'u_' + String(Date.now()),
        role: 'user',
        en: cleaned,
        userAudioUri: recordingUri,
        transcriptRevealed: true,
      };
      setTurns((prev) => [...prev, userTurn]);
      setProcessing(true);
      setStatusHint(null);

      try {
        const client = await getAiClient();
        const wordContext = focusWord
          ? `当前练习核心词是 "${focusWord}"（${focusMeaning ?? ''}）。`
          : '';
        const weakContext =
          weakWords.length > 0 ? `今日薄弱词包括：${weakWords.join(', ')}。` : '';

        const sysPrompt =
          '你是一位亲切、地道的英语发音与口语对讲教练。' +
          wordContext +
          weakContext +
          '请根据用户的口语发言（语音识别转写文本），严格只输出一个 JSON 对象，格式如下：\n' +
          '{"replyEn":"1~2句自然简短的英文口语回应并顺势追问（尽量自然融入当前核心词或1个今日薄弱词）","replyZh":"对应中文翻译","tipZh":"一句话点评用户的发音易错点或更地道的英文说法（若表达很好则简短夸奖）"}';

        const historyMsgs = turns
          .filter((t) => t.id !== 'welcome')
          .slice(-4)
          .map((t) => ({
            role: t.role,
            content: t.en,
          }));

        const parsed = await client.chatJson<CoachReplyJson>(
          [
            { role: 'system', content: sysPrompt },
            ...historyMsgs,
            { role: 'user', content: cleaned },
          ],
          { temperature: 0.65, maxTokens: 360 }
        );

        const replyEn =
          (parsed.replyEn ?? '').trim() ||
          `Nice try! Could you tell me another situation where you'd use "${focusWord ?? 'that'}"?`;
        const assistantId = 'a_' + String(Date.now());
        const aiTurn: VoiceTurn = {
          id: assistantId,
          role: 'assistant',
          en: replyEn,
          zh: (parsed.replyZh ?? '').trim() || undefined,
          tipZh: (parsed.tipZh ?? '').trim() || undefined,
          // 默认折叠字幕锻炼盲听，点一下即可展开
          transcriptRevealed: false,
        };
        setTurns((prev) => [...prev, aiTurn]);
        speakAssistantText(assistantId, replyEn);
      } catch (err: unknown) {
        setStatusHint(describeAiError(err));
      } finally {
        setProcessing(false);
      }
    },
    [focusMeaning, focusWord, speakAssistantText, turns, weakWords]
  );

  const handleToggleRecording = useCallback(async () => {
    if (processing) return;

    // 正在录音 -> 停止并识别发送
    if (recorderState.isRecording) {
      setProcessing(true);
      setStatusHint('正在识别你的英语发音…');
      try {
        if (webRecognitionRef.current) {
          try {
            webRecognitionRef.current.stop();
          } catch {
            // ignore
          }
        }
        await recorder.stop();
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
        }).catch(() => undefined);

        const recordedUri = recorder.uri ?? undefined;
        let recognizedText = webTranscriptRef.current.trim();
        webTranscriptRef.current = '';

        if (!recognizedText && recordedUri) {
          try {
            recognizedText = await transcribeSpeechAudio(recordedUri);
          } catch (sttErr: unknown) {
            setProcessing(false);
            if (recordedUri) {
              setTurns((prev) => [
                ...prev,
                {
                  id: 'u_raw_' + String(Date.now()),
                  role: 'user',
                  en: '[已录下你的跟读原声，点击下方回听对比]',
                  userAudioUri: recordedUri,
                  transcriptRevealed: true,
                },
              ]);
            }
            setStatusHint(describeAiError(sttErr));
            return;
          }
        }

        if (!recognizedText) {
          setProcessing(false);
          setStatusHint('未听清语音，请靠近麦克风再试一次，或用下方输入框发送。');
          return;
        }

        await sendSpokenTextToCoach(recognizedText, recordedUri);
      } catch (err: unknown) {
        setProcessing(false);
        setStatusHint('录音结束异常：' + (err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    // 未在录音 -> 请求权限并启动对讲录音
    try {
      Speech.stop();
      setStatusHint(null);
      webTranscriptRef.current = '';

      if (Platform.OS === 'web' && typeof window !== 'undefined') {
        const SpeechRec =
          (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        if (SpeechRec) {
          const rec = new SpeechRec();
          rec.lang = accent === 'uk' ? 'en-GB' : 'en-US';
          rec.interimResults = true;
          rec.onresult = (ev: any) => {
            let text = '';
            for (let i = 0; i < ev.results.length; i += 1) {
              text += ev.results[i][0]?.transcript ?? '';
            }
            webTranscriptRef.current = text;
          };
          try {
            rec.start();
            webRecognitionRef.current = rec;
          } catch {
            // ignore browser SpeechRecognition start error, fallback to recorder
          }
        }
      }

      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        setStatusHint('需要麦克风权限才能进行语音对讲纠音，请在系统设置中允许录音。');
        return;
      }

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
      }).catch(() => undefined);

      await recorder.prepareToRecordAsync();
      recorder.record();
      setStatusHint('正在聆听… 读出单词或英文句子后，再点一下麦克风即可发送');
    } catch (err: unknown) {
      setStatusHint('启动麦克风失败：' + (err instanceof Error ? err.message : String(err)));
    }
  }, [accent, processing, recorder, recorderState.isRecording, sendSpokenTextToCoach]);

  const toggleRevealTurn = (id: string) => {
    setTurns((prev) =>
      prev.map((t) => (t.id === id ? { ...t, transcriptRevealed: !t.transcriptRevealed } : t))
    );
  };

  const body = (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.card,
          borderColor: theme.cardBorder,
          flex: fullScreen ? 1 : undefined,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <LineIcon name="mic" size={16} color={theme.accent} />
            <Text style={[styles.title, { color: theme.accent }]}>
              对讲机口语对话与真声纠音
            </Text>
          </View>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
            {focusWord
              ? `围绕 "${focusWord}" 开口跟读或造句，AI 语音回应 + 盲听字幕`
              : '结合今日薄弱词真人感语音互聊，先盲听再看字幕'}
          </Text>
        </View>
        {!configured && (
          <Pressable
            style={[styles.cfgChip, { backgroundColor: theme.accentSoft, flexDirection: 'row', alignItems: 'center', gap: 2 }]}
            onPress={() => router.push('/settings')}
          >
            <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>配置 AI</Text>
            <LineIcon name="chevron-right" size={13} color={theme.accent} />
          </Pressable>
        )}
      </View>

      {/* 对话气泡区 */}
      <View style={styles.turnsWrap}>
        {turns.map((turn) => {
          const isUser = turn.role === 'user';
          return (
            <View
              key={turn.id}
              style={[
                styles.bubble,
                isUser
                  ? [styles.userBubble, { backgroundColor: theme.accentSoft, borderColor: theme.accent }]
                  : [styles.aiBubble, { backgroundColor: theme.sunken, borderColor: theme.cardBorder }],
              ]}
            >
              {isUser ? (
                <>
                  <Text style={[styles.bubbleEn, { color: theme.textPrimary }]}>{turn.en}</Text>
                  {turn.userAudioUri ? (
                    <Pressable
                      style={[styles.replayChip, { backgroundColor: theme.card, flexDirection: 'row', alignItems: 'center', gap: 5 }]}
                      onPress={() => playUserRecording(turn.userAudioUri!)}
                    >
                      <LineIcon name="play" size={12} color={theme.accent} />
                      <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>
                        回听我的原声
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              ) : (
                <>
                  <View style={styles.aiTopActions}>
                    <Pressable
                      style={[styles.audioBtn, { backgroundColor: theme.card, flexDirection: 'row', alignItems: 'center', gap: 5 }]}
                      onPress={() => speakAssistantText(turn.id, turn.en)}
                    >
                      <LineIcon name="volume-2" size={13} color={theme.accent} />
                      <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>
                        {speakingTurnId === turn.id ? '朗读中…' : '播放外教语音'}
                      </Text>
                    </Pressable>

                    {turn.id !== 'welcome' && (
                      <Pressable
                        hitSlop={6}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
                        onPress={() => toggleRevealTurn(turn.id)}
                      >
                        <LineIcon
                          name={turn.transcriptRevealed ? 'eye-off' : 'eye'}
                          size={13}
                          color={theme.textSecondary}
                        />
                        <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
                          {turn.transcriptRevealed ? '隐藏字幕盲听' : '展开盲听字幕'}
                        </Text>
                      </Pressable>
                    )}
                  </View>

                  {turn.transcriptRevealed ? (
                    <>
                      <Text style={[styles.bubbleEn, { color: theme.textPrimary, marginTop: 8 }]}>
                        {turn.en}
                      </Text>
                      {turn.zh ? (
                        <Text style={[styles.bubbleZh, { color: theme.textSecondary }]}>
                          {turn.zh}
                        </Text>
                      ) : null}
                    </>
                  ) : (
                    <Pressable
                      style={[styles.blindMask, { backgroundColor: theme.maskBlock, flexDirection: 'row', justifyContent: 'center', gap: 6 }]}
                      onPress={() => toggleRevealTurn(turn.id)}
                    >
                      <LineIcon name="headphones" size={14} color={theme.textSecondary} />
                      <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '500' }}>
                        盲听训练中 · 点击揭开中英字幕
                      </Text>
                    </Pressable>
                  )}

                  {turn.tipZh ? (
                    <View style={[styles.tipBox, { backgroundColor: theme.highlightYellow, borderColor: theme.cardBorder, flexDirection: 'row', alignItems: 'flex-start', gap: 6 }]}>
                      <LineIcon name="feather" size={13} color={theme.highlightYellowText} style={{ marginTop: 2 }} />
                      <Text style={{ color: theme.highlightYellowText, fontSize: 12, lineHeight: 18, flex: 1 }}>
                        纠音/表达点评：{turn.tipZh}
                      </Text>
                    </View>
                  ) : null}
                </>
              )}
            </View>
          );
        })}
      </View>

      {statusHint ? (
        <Text
          style={[
            styles.statusText,
            { color: recorderState.isRecording ? theme.accent : theme.textSecondary },
          ]}
        >
          {statusHint}
        </Text>
      ) : null}

      {/* 核心对讲机大按钮 */}
      <Pressable
        accessibilityRole="button"
        disabled={processing}
        style={({ pressed }) => [
          styles.pttButton,
          {
            backgroundColor: recorderState.isRecording
              ? theme.danger
              : theme.accent,
            opacity: processing ? 0.7 : pressed ? 0.88 : 1,
            transform: [{ scale: pressed ? 0.97 : 1 }],
          },
        ]}
        onPress={() => void handleToggleRecording()}
      >
        {processing ? (
          <View style={styles.pttRow}>
            <ActivityIndicator size="small" color={theme.onAccent} />
            <Text style={[styles.pttLabel, { color: theme.onAccent }]}>AI 正在思考并合成语音…</Text>
          </View>
        ) : recorderState.isRecording ? (
          <View style={styles.pttRow}>
            <LineIcon name="square" size={15} color="#FFFFFF" />
            <Text style={[styles.pttLabel, { color: '#FFFFFF' }]}>
              说完了，点击发送（{Math.max(1, Math.round((recorderState.durationMillis ?? 0) / 1000))}s）
            </Text>
          </View>
        ) : (
          <View style={styles.pttRow}>
            <LineIcon name="mic" size={16} color={theme.onAccent} />
            <Text style={[styles.pttLabel, { color: theme.onAccent }]}>
              点击开口说英语（对讲纠音）
            </Text>
          </View>
        )}
      </Pressable>

      {/* 静音/文字辅助输入栏（兼容键盘自带语音输入与无 STT 接口降级） */}
      <View style={styles.textFallbackRow}>
        <TextInput
          value={manualDraft}
          onChangeText={setManualDraft}
          placeholder="不方便出声时，也可直接输入英文句子发送…"
          placeholderTextColor={theme.textTertiary}
          returnKeyType="send"
          onSubmitEditing={() => {
            const t = manualDraft.trim();
            if (t) {
              setManualDraft('');
              void sendSpokenTextToCoach(t);
            }
          }}
          style={[
            styles.fallbackInput,
            { backgroundColor: theme.sunken, color: theme.textPrimary, borderColor: theme.cardBorder },
          ]}
        />
        <Pressable
          disabled={!manualDraft.trim() || processing}
          style={[
            styles.fallbackSendBtn,
            {
              backgroundColor: manualDraft.trim() ? theme.accentSoft : theme.sunken,
              borderColor: manualDraft.trim() ? theme.accent : theme.cardBorder,
            },
          ]}
          onPress={() => {
            const t = manualDraft.trim();
            if (t) {
              setManualDraft('');
              void sendSpokenTextToCoach(t);
            }
          }}
        >
          <Text
            style={{
              color: manualDraft.trim() ? theme.accent : theme.textTertiary,
              fontWeight: '700',
              fontSize: 13,
            }}
          >
            发送
          </Text>
        </Pressable>
      </View>
    </View>
  );

  if (!fullScreen) return body;

  return (
    <View style={[styles.fullPage, { backgroundColor: theme.bg }]}>
      <View style={[styles.fullHeader, { borderBottomColor: theme.divider }]}>
        <Pressable
          style={styles.backBtn}
          hitSlop={8}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>
        <Text style={{ color: theme.textPrimary, fontSize: fontSize.title, fontWeight: '700' }}>
          对讲口语陪练
        </Text>
        <Pressable
          style={styles.backBtn}
          hitSlop={8}
          onPress={() => router.push('/settings')}
        >
          <LineIcon name="settings" size={18} color={theme.textSecondary} />
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.md, paddingBottom: 36 }}>
        {body}
      </ScrollView>
    </View>
  );
}

export function WalkieTalkieTutorRoute() {
  return <WalkieTalkieCoachPanel fullScreen />;
}

const styles = StyleSheet.create({
  fullPage: { flex: 1 },
  fullHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  card: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  title: {
    fontSize: 14,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 12,
    marginTop: 4,
    lineHeight: 17,
  },
  cfgChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  turnsWrap: {
    marginTop: 14,
    gap: 10,
  },
  bubble: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  userBubble: {
    alignSelf: 'flex-end',
    maxWidth: '90%',
  },
  aiBubble: {
    alignSelf: 'stretch',
  },
  aiTopActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  audioBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  replayChip: {
    alignSelf: 'flex-start',
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  blindMask: {
    marginTop: 10,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    alignItems: 'center',
  },
  bubbleEn: {
    fontSize: 14,
    lineHeight: 21,
    fontWeight: '500',
  },
  bubbleZh: {
    fontSize: 12,
    lineHeight: 18,
    marginTop: 4,
  },
  tipBox: {
    marginTop: 8,
    padding: 8,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusText: {
    fontSize: 12,
    lineHeight: 18,
    marginTop: 10,
    textAlign: 'center',
  },
  pttButton: {
    marginTop: 14,
    height: 48,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  pttRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pttLabel: {
    fontSize: 15,
    fontWeight: '700',
  },
  textFallbackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 10,
  },
  fallbackInput: {
    flex: 1,
    height: 38,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    fontSize: 13,
    paddingVertical: 0,
  },
  fallbackSendBtn: {
    height: 38,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
