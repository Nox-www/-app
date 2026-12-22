/**
 * 插件 · ext-ai-coach · UniversalAiWordCard.tsx
 * --------------------------------------------------------
 * 全 App 通用「AI 深度查词助记 + 继续提问」卡片。
 *
 * 挂载点只有一个：wordDetail.bottomSection。
 * 但核心已经把这个插槽埋进了：
 *   汉翻英闪卡背面 / 列表长按详情 / 内置词典面板 / Miraa 阅读器查词抽屉
 * 所以本组件天然在四个查词场景同时生效，零侵入。
 *
 * 能力：
 *   1. 统一 5 栏高颜值卡片（详细释义 / 一秒妙记 / 高频搭配 / i+1 例句 / 易混秒辨）
 *   2. 优先读 plugin_kv 缓存（0 延迟）；未命中支持 SSE 流式渐进展示（首段 ~1s 出字）并缓存
 *   3. 右上角 🔄 重新生成
 *   4. 底部常驻「💬 继续提问」：快捷追问胶囊 + 自由输入 + 多轮上下文
 *      追问笔记按 word.id 缓存，下次点开还在，随双机同步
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
  type TextStyle,
} from 'react-native';
import { useRouter } from 'expo-router';

import {
  buildWordFollowUpMessages,
  QUICK_FOLLOW_UP_PROMPTS,
  type UnifiedAiWordLookupResult,
  type WordFollowUpMessage,
} from '@core/ai-skills/wordLookupSkill';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { parroAlert } from '@core/ui';

import { describeAiError } from './AiClient';
import {
  getAiClient,
  isAiConfigured,
  useAiCoachSettingsStore,
} from './aiSettings';
import type { AiWordCardCacheRecord } from './types';
import {
  clearFollowUpHistory,
  generateWordCard,
  readCachedWordCard,
  readFollowUpHistory,
  readWordContextHint,
  saveFollowUpHistory,
} from './wordCardCache';

export interface UniversalAiWordCardProps {
  word: Word;
  profile: UserProficiencyProfile;
  /** 可选：宿主若有原句（Miraa 字幕 / 阅读器段落），传进来可显著提升解析与追问质量 */
  contextSentence?: string;
  /** 可选：紧凑模式（去掉顶部外边距） */
  compact?: boolean;
}

const LEVEL_LABELS: Record<string, string> = {
  cet4: '四级',
  cet6: '六级',
  kaoyan: '考研',
  ielts_toefl: '雅思/托福',
};

function levelLabel(level: string): string {
  return LEVEL_LABELS[level] ?? level;
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (date.toDateString() === now.toDateString()) return hh + ':' + mm;
  return (
    String(date.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(date.getDate()).padStart(2, '0') +
    ' ' +
    hh +
    ':' +
    mm
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface HighlightedSentenceProps {
  text: string;
  words: readonly string[];
  style: TextStyle;
  highlightStyle: TextStyle;
}

/** 把例句中复现的已学词高亮出来（RN Text 嵌套，无需富文本依赖） */
function HighlightedSentence({ text, words, style, highlightStyle }: HighlightedSentenceProps) {
  const usableWords = words.map((word) => word.trim()).filter((word) => word.length >= 2);
  if (usableWords.length === 0) {
    return <Text style={style}>{text}</Text>;
  }

  const pattern = new RegExp('\\b(' + usableWords.map(escapeRegExp).join('|') + ')\\b', 'gi');
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null = pattern.exec(text);
  let key = 0;

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    nodes.push(
      <Text key={'hl_' + String(key)} style={highlightStyle}>
        {match[0]}
      </Text>
    );
    key += 1;
    lastIndex = match.index + match[0].length;
    if (match[0].length === 0) pattern.lastIndex += 1;
    match = pattern.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return <Text style={style}>{nodes}</Text>;
}

function makeMessageId(prefix: 'u' | 'a'): string {
  return (
    prefix +
    '_' +
    Date.now().toString(36) +
    '_' +
    Math.random().toString(36).slice(2, 7)
  );
}

export function UniversalAiWordCard({
  word,
  profile,
  contextSentence,
  compact = false,
}: UniversalAiWordCardProps) {
  const theme = useAppTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const settings = useAiCoachSettingsStore((state) => state.settings);
  const settingsLoaded = useAiCoachSettingsStore((state) => state.loaded);
  const configured = isAiConfigured(settings);

  const [record, setRecord] = useState<AiWordCardCacheRecord | null>(null);
  const [streamingPartial, setStreamingPartial] =
    useState<Partial<UnifiedAiWordLookupResult> | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [history, setHistory] = useState<WordFollowUpMessage[]>([]);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [input, setInput] = useState('');
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [contextHint, setContextHint] = useState<string | undefined>(undefined);

  const wordSeqRef = useRef(0);
  const genSeqRef = useRef(0);
  const askSeqRef = useRef(0);
  const autoTriedRef = useRef<string>('');
  const recordRef = useRef<AiWordCardCacheRecord | null>(null);
  const historyRef = useRef<WordFollowUpMessage[]>([]);
  const scrollRef = useRef<ScrollViewInstance | null>(null);

  const effectiveContext =
    contextSentence !== undefined && contextSentence.trim().length > 0
      ? contextSentence.trim()
      : contextHint;

  // ------------------------------------------------------
  // 1. 切词：读缓存 + 追问笔记 + 语境提示
  // ------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    const wordSeq = ++wordSeqRef.current;
    genSeqRef.current += 1;
    askSeqRef.current += 1;

    setHydrated(false);
    setRecord(null);
    setStreamingPartial(null);
    recordRef.current = null;
    setError(null);
    setLoading(false);
    setAsking(false);
    setAskError(null);
    setFollowUpOpen(false);
    setInput('');
    setHistory([]);
    historyRef.current = [];
    setContextHint(undefined);

    void (async () => {
      try {
        const [cached, savedHistory, hint] = await Promise.all([
          readCachedWordCard(word.id),
          readFollowUpHistory(word.id),
          readWordContextHint(word.id),
        ]);
        if (cancelled || wordSeq !== wordSeqRef.current) return;
        if (cached !== null) {
          setRecord(cached);
          recordRef.current = cached;
        }
        setHistory(savedHistory);
        historyRef.current = savedHistory;
        setContextHint(hint);
      } catch (caught: unknown) {
        console.warn('[ext-ai-coach] 加载词卡缓存失败：', caught);
      } finally {
        if (!cancelled && wordSeq === wordSeqRef.current) setHydrated(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [word.id, word.spelling, profile.targetLevel]);

  // ------------------------------------------------------
  // 2. 生成 / 重新生成
  // ------------------------------------------------------
  const generate = useCallback(
    async (force: boolean) => {
      const genSeq = ++genSeqRef.current;
      setLoading(true);
      setStreamingPartial(null);
      setError(null);
      try {
        const result = await generateWordCard(word, profile, {
          force,
          contextSentence: effectiveContext,
          onPartial: (partial) => {
            if (genSeq !== genSeqRef.current) return;
            setStreamingPartial(partial);
          },
        });
        if (genSeq !== genSeqRef.current) return;
        const nextRecord: AiWordCardCacheRecord = {
          wordId: result.wordId,
          spelling: result.spelling,
          result,
          cachedAt: Date.now(),
        };
        setStreamingPartial(null);
        setRecord(nextRecord);
        recordRef.current = nextRecord;
      } catch (caught: unknown) {
        if (genSeq !== genSeqRef.current) return;
        setStreamingPartial(null);
        setError(describeAiError(caught));
      } finally {
        if (genSeq === genSeqRef.current) setLoading(false);
      }
    },
    [word, profile, effectiveContext]
  );

  // 未命中缓存时：按设置自动生成（同一词同一水平只自动尝试一次，避免报错后死循环）
  useEffect(() => {
    if (!hydrated || record !== null || loading) return;
    if (!settingsLoaded || !settings.autoGenerateCard) return;
    if (!isAiConfigured(settings)) return;
    const autoKey = word.id + '|' + profile.targetLevel;
    if (autoTriedRef.current === autoKey) return;
    autoTriedRef.current = autoKey;
    void generate(false);
  }, [
    hydrated,
    record,
    loading,
    settingsLoaded,
    settings.autoGenerateCard,
    settings.baseUrl,
    settings.model,
    settings.apiKey,
    word.id,
    profile.targetLevel,
    generate,
  ]);

  // ------------------------------------------------------
  // 3. 继续提问（多轮上下文 + 按 word.id 持久化）
  // ------------------------------------------------------
  const sendFollowUp = useCallback(
    async (rawQuestion: string) => {
      const question = rawQuestion.trim();
      if (question.length === 0 || asking) return;

      const currentSettings = useAiCoachSettingsStore.getState().settings;
      if (!isAiConfigured(currentSettings)) {
        setFollowUpOpen(true);
        setAskError(
          '还没有配置 AI 模型。请到「我的 / 设置 → 🤖 AI 教练」填写 BaseURL、Model 与 API Key。'
        );
        return;
      }

      const askSeq = ++askSeqRef.current;
      const userMessage: WordFollowUpMessage = {
        id: makeMessageId('u'),
        role: 'user',
        content: question,
        createdAt: Date.now(),
      };
      const baseHistory = historyRef.current;
      const optimistic = [...baseHistory, userMessage];

      historyRef.current = optimistic;
      setHistory(optimistic);
      setInput('');
      setAskError(null);
      setAsking(true);

      // 先把用户问题落盘，防止中途退出丢笔记
      try {
        await saveFollowUpHistory(word, optimistic);
      } catch (caught: unknown) {
        console.warn('[ext-ai-coach] 追问问题落盘失败：', caught);
      }

      try {
        const client = await getAiClient();
        const messages = buildWordFollowUpMessages(
          word,
          profile,
          recordRef.current !== null ? recordRef.current.result : null,
          baseHistory,
          question,
          effectiveContext
        );
        const answer = await client.chat(messages, {
          maxTokens: 900,
          timeoutMs: 45000,
        });
        if (askSeq !== askSeqRef.current) return;

        const assistantMessage: WordFollowUpMessage = {
          id: makeMessageId('a'),
          role: 'assistant',
          content: answer.trim(),
          createdAt: Date.now(),
        };
        const merged = [...optimistic, assistantMessage];
        historyRef.current = merged;
        setHistory(merged);
        await saveFollowUpHistory(word, merged);
      } catch (caught: unknown) {
        if (askSeq !== askSeqRef.current) return;
        setAskError(describeAiError(caught));
      } finally {
        if (askSeq === askSeqRef.current) setAsking(false);
      }
    },
    [word, profile, effectiveContext, asking]
  );

  const handleClearHistory = useCallback(() => {
    parroAlert(
      '清空这个单词的追问笔记？',
      '只删除追问对话，不影响已经缓存的 AI 词卡，也不影响学习进度。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清空',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              await clearFollowUpHistory(word.id);
              historyRef.current = [];
              setHistory([]);
              setAskError(null);
            })();
          },
        },
      ]
    );
  }, [word.id]);

  useEffect(() => {
    if (!followUpOpen) return undefined;
    const timer = setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 90);
    return () => {
      clearTimeout(timer);
    };
  }, [history, asking, followUpOpen]);

  // ------------------------------------------------------
  // 4. 渲染
  // ------------------------------------------------------
  const result: UnifiedAiWordLookupResult | null = record !== null ? record.result : null;
  const displayResult: Partial<UnifiedAiWordLookupResult> | null =
    streamingPartial !== null ? streamingPartial : result;
  const isStreamingLive = loading && streamingPartial !== null;
  const level = levelLabel(profile.targetLevel);
  const cachedLevelStale =
    result !== null && result.targetLevel.length > 0 && result.targetLevel !== profile.targetLevel;

  return (
    <View style={[styles.card, compact ? styles.cardCompact : null]}>
      <View style={styles.headerRow}>
        <View style={styles.headerText}>
          <Text style={styles.kicker}>AI 深度查词 · {level}</Text>
          <View style={styles.wordRow}>
            <Text style={styles.wordText}>{word.spelling}</Text>
            {word.phoneticUs !== undefined && word.phoneticUs.length > 0 ? (
              <Text style={styles.phonetic}>{word.phoneticUs}</Text>
            ) : null}
          </View>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重新生成 AI 词卡"
          disabled={loading}
          onPress={() => {
            void generate(true);
          }}
          style={[styles.regenButton, loading ? styles.disabled : null]}
        >
          {loading ? (
            <ActivityIndicator size="small" color={theme.accent} />
          ) : (
            <Text style={styles.regenIcon}>🔄</Text>
          )}
          <Text style={styles.regenText}>{loading ? '生成中' : '重新生成'}</Text>
        </Pressable>
      </View>

      {cachedLevelStale ? (
        <View style={styles.levelHint}>
          <Text style={styles.levelHintText}>
            这张卡片是按「{levelLabel(result !== null ? result.targetLevel : '')}
            」水平生成的；你现在主攻「{level}」，点右上角 🔄 可按新水平重写。
          </Text>
        </View>
      ) : null}

      {loading && record !== null && !isStreamingLive ? (
        <View style={styles.refreshRow}>
          <ActivityIndicator size="small" color={theme.accent} />
          <Text style={styles.refreshText}>正在按最新要求重写，旧卡片先留着看…</Text>
        </View>
      ) : null}

      {displayResult === null && loading ? (
        <View style={styles.loadingBox}>
          <View style={styles.loadingTitleRow}>
            <ActivityIndicator color={theme.accent} />
            <Text style={styles.loadingText}>AI 教练正在极速拆解「{word.spelling}」…</Text>
          </View>
          <View style={styles.skeleton}>
            <View style={[styles.skeletonLine, styles.skeletonW90]} />
            <View style={[styles.skeletonLine, styles.skeletonW75]} />
            <View style={[styles.skeletonLine, styles.skeletonW85]} />
            <View style={[styles.skeletonLine, styles.skeletonW60]} />
          </View>
          <Text style={styles.loadingHint}>首次生成约 2~5 秒（流式实时显示），完成后永久缓存。</Text>
        </View>
      ) : null}

      {displayResult === null && !loading ? (
        <View style={styles.emptyBox}>
          <Text style={styles.emptyIcon}>🧠</Text>
          <Text style={styles.emptyTitle}>还没有这个词的深度卡片</Text>
          <Text style={styles.emptyHint}>
            {configured
              ? '生成一次后自动缓存：下次翻到这张卡 0 延迟展示，双机同步也能带走。'
              : '先到「我的 / 设置 → 统一 AI 接口中心」填好 BaseURL、Model 与 API Key，再回来一键生成。'}
          </Text>
          {configured ? (
            <Pressable
              accessibilityRole="button"
              style={styles.primaryButton}
              onPress={() => {
                void generate(false);
              }}
            >
              <Text style={styles.primaryButtonText}>✨ 生成 AI 深度解析</Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              style={styles.secondaryButton}
              onPress={() => {
                router.push('/settings');
              }}
            >
              <Text style={styles.secondaryButtonText}>去设置 API</Text>
            </Pressable>
          )}
        </View>
      ) : null}

      {error !== null ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorTitle}>生成失败</Text>
          <Text style={styles.errorText}>{error}</Text>
          <Pressable
            accessibilityRole="button"
            style={styles.errorRetry}
            onPress={() => {
              void generate(true);
            }}
          >
            <Text style={styles.errorRetryText}>再试一次</Text>
          </Pressable>
        </View>
      ) : null}

      {displayResult !== null ? (
        <View style={styles.content}>
          {/* 详细释义（优先展示 AI 生成的多词性深度释义与引申义，旧缓存自动回退完整词典释义） */}
          {(() => {
            const detailList =
              displayResult.detailedMeanings && displayResult.detailedMeanings.length > 0
                ? displayResult.detailedMeanings
                : word.meanings;
            if (detailList.length === 0) return null;
            return (
              <View style={styles.section}>
                <View style={styles.sectionHead}>
                  <Text style={styles.sectionTitle}>详细释义</Text>
                  <Text style={styles.sectionHint}>多词性精解 · 引申与熟词僻义</Text>
                </View>
                <View style={styles.sunkenBox}>
                  {detailList.map((m, idx) => (
                    <Text
                      key={`${m.pos}_${idx}`}
                      style={[
                        styles.bodyText,
                        idx > 0 ? { marginTop: 6 } : null,
                      ]}
                    >
                      {m.pos ? (
                        <Text style={{ color: theme.accent, fontWeight: '700' }}>
                          {m.pos}{' '}
                        </Text>
                      ) : null}
                      {m.zh}
                    </Text>
                  ))}
                </View>
              </View>
            );
          })()}

          {displayResult.aiMnemonic ? (
            <View style={styles.section}>
              <View style={styles.sectionHead}>
                <Text style={styles.sectionIcon}>💡</Text>
                <Text style={styles.sectionTitle}>一秒妙记</Text>
                <Text style={styles.sectionHint}>词根拆解 / 谐音联想</Text>
              </View>
              <View style={styles.sunkenBox}>
                <Text style={styles.bodyText}>{displayResult.aiMnemonic}</Text>
              </View>
            </View>
          ) : null}

          {(!isStreamingLive || (displayResult.collocations && displayResult.collocations.length > 0)) ? (
            <View style={styles.section}>
              <View style={styles.sectionHead}>
                <Text style={styles.sectionIcon}>🔗</Text>
                <Text style={styles.sectionTitle}>高频搭配</Text>
                <Text style={styles.sectionHint}>写作 / 口语直接搬</Text>
              </View>
              <View style={styles.sunkenBox}>
                {!displayResult.collocations || displayResult.collocations.length === 0 ? (
                  <Text style={styles.mutedText}>本次未返回搭配，可点 🔄 重新生成。</Text>
                ) : (
                  displayResult.collocations.map((collocation, index) => {
                    const stackVertical =
                      collocation.en.length + collocation.zh.length > 20 ||
                      collocation.zh.length > 9 ||
                      collocation.en.length > 16;
                    return (
                      <View
                        key={collocation.en + '_' + String(index)}
                        style={[
                          stackVertical ? styles.colloRowStacked : styles.colloRow,
                          index > 0 ? styles.colloRowDivider : null,
                        ]}
                      >
                        <Text style={stackVertical ? styles.colloEnStacked : styles.colloEn}>
                          {collocation.en}
                        </Text>
                        {collocation.zh.length > 0 ? (
                          <Text style={stackVertical ? styles.colloZhStacked : styles.colloZh}>
                            {collocation.zh}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })
                )}
              </View>
            </View>
          ) : null}

          {(!isStreamingLive || (displayResult.iPlusOneSentences && displayResult.iPlusOneSentences.length > 0)) ? (
            <View style={styles.section}>
              <View style={styles.sectionHead}>
                <Text style={styles.sectionIcon}>🪜</Text>
                <Text style={styles.sectionTitle}>i+1 能力适配例句</Text>
                <Text style={styles.sectionHint}>按{level}难度 · 已学词高亮</Text>
              </View>
              <View style={styles.sunkenBox}>
                {!displayResult.iPlusOneSentences || displayResult.iPlusOneSentences.length === 0 ? (
                  <Text style={styles.mutedText}>本次未返回例句，可点 🔄 重新生成。</Text>
                ) : (
                  displayResult.iPlusOneSentences.map((sentence, index) => (
                    <View
                      key={sentence.en.slice(0, 24) + '_' + String(index)}
                      style={[styles.sentenceBlock, index > 0 ? styles.sentenceBlockSpaced : null]}
                    >
                      <HighlightedSentence
                        text={sentence.en}
                        words={sentence.reusedLearnedWords}
                        style={styles.sentenceEn}
                        highlightStyle={styles.sentenceHighlight}
                      />
                      <Text style={styles.sentenceZh}>
                        {sentence.zh.trim().length > 0
                          ? sentence.zh
                          : '（暂无中文译文，点击右上角刷新可补全）'}
                      </Text>
                      {sentence.reusedLearnedWords.length > 0 ? (
                        <View style={styles.reuseRow}>
                          <Text style={styles.reuseLabel}>复现已学</Text>
                          {sentence.reusedLearnedWords.map((reused, reusedIndex) => (
                            <View
                              key={reused + '_' + String(reusedIndex)}
                              style={styles.reuseChip}
                            >
                              <Text style={styles.reuseChipText}>{reused}</Text>
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  ))
                )}
              </View>
            </View>
          ) : null}

          {(!isStreamingLive || (displayResult.confusableCompare && displayResult.confusableCompare.length > 0)) ? (
            <View style={[styles.section, styles.confusableSection]}>
              <View style={styles.sectionHead}>
                <Text style={styles.sectionIcon}>⚖️</Text>
                <Text style={styles.sectionTitle}>易混秒辨</Text>
                <Text style={styles.sectionHint}>形近 / 近义 / 派生</Text>
              </View>
              <Text style={styles.confusableText}>
                {displayResult.confusableCompare && displayResult.confusableCompare.length > 0
                  ? displayResult.confusableCompare
                  : '本次未返回易混辨析。'}
              </Text>
            </View>
          ) : null}

          {isStreamingLive ? (
            <View style={styles.refreshRow}>
              <ActivityIndicator size="small" color={theme.accent} />
              <Text style={styles.refreshText}>正在继续生成剩余栏目…</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.followUpDivider} />

      <Pressable
        accessibilityRole="button"
        style={styles.followUpToggle}
        onPress={() => {
          setFollowUpOpen((open) => !open);
        }}
      >
        <Text style={styles.followUpToggleText}>💬 继续提问</Text>
        <View style={styles.followUpRight}>
          {history.length > 0 ? (
            <View style={styles.historyBadge}>
              <Text style={styles.historyBadgeText}>{history.length} 条笔记</Text>
            </View>
          ) : null}
          <Text style={styles.chevron}>{followUpOpen ? '▴' : '▾'}</Text>
        </View>
      </Pressable>

      {followUpOpen ? (
        <View style={styles.followUpBody}>
          <View style={styles.pillsWrap}>
            {QUICK_FOLLOW_UP_PROMPTS.map((item) => (
              <Pressable
                key={item.label}
                accessibilityRole="button"
                disabled={asking}
                style={[styles.pill, asking ? styles.disabled : null]}
                onPress={() => {
                  void sendFollowUp(item.prompt);
                }}
              >
                <Text style={styles.pillText}>{item.label}</Text>
              </Pressable>
            ))}
          </View>

          {history.length > 0 ? (
            <ScrollView
              ref={scrollRef}
              style={styles.messagesBox}
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              onContentSizeChange={() => {
                scrollRef.current?.scrollToEnd({ animated: true });
              }}
            >
              {history.map((message) => (
                <View
                  key={message.id}
                  style={message.role === 'user' ? styles.userBubbleWrap : styles.aiBubbleWrap}
                >
                  <View style={message.role === 'user' ? styles.userBubble : styles.aiBubble}>
                    {message.role === 'assistant' ? (
                      <Text style={styles.aiLabel}>AI 教练 · {formatClock(message.createdAt)}</Text>
                    ) : null}
                    <Text style={message.role === 'user' ? styles.userText : styles.aiText}>
                      {message.content.replace(/\*\*(.+?)\*\*/g, '$1')}
                    </Text>
                  </View>
                </View>
              ))}
              {asking ? (
                <View style={styles.askingRow}>
                  <ActivityIndicator size="small" color={theme.accent} />
                  <Text style={styles.askingText}>AI 教练正在回答…</Text>
                </View>
              ) : null}
            </ScrollView>
          ) : (
            <Text style={styles.followUpHint}>
              点上方胶囊，或直接输入问题。追问会按单词保存成笔记，下次打开还在。
            </Text>
          )}

          {askError !== null ? <Text style={styles.askError}>{askError}</Text> : null}

          <View style={styles.inputRow}>
            <TextInput
              value={input}
              onChangeText={setInput}
              editable={!asking}
              placeholder={'继续追问「' + word.spelling + '」…'}
              placeholderTextColor={theme.textTertiary}
              style={styles.input}
              multiline
              maxLength={500}
              autoCorrect={false}
              autoCapitalize="sentences"
            />
            <Pressable
              accessibilityRole="button"
              disabled={asking || input.trim().length === 0}
              style={[
                styles.sendButton,
                asking || input.trim().length === 0 ? styles.sendButtonDisabled : null,
              ]}
              onPress={() => {
                void sendFollowUp(input);
              }}
            >
              {asking ? (
                <ActivityIndicator size="small" color={theme.onAccent} />
              ) : (
                <Text style={styles.sendText}>发送</Text>
              )}
            </Pressable>
          </View>

          <View style={styles.followUpFooterRow}>
            <Text style={styles.footnote}>追问笔记按单词缓存在本机，随双机同步。</Text>
            {history.length > 0 ? (
              <Pressable accessibilityRole="button" onPress={handleClearHistory}>
                <Text style={styles.clearText}>清空</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

// ==========================================================
// 样式
// ==========================================================

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    card: {
      marginTop: spacing.lg,
      padding: spacing.lg,
      borderRadius: radius.lg,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
    },
    cardCompact: { marginTop: 0 },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
    },
    headerText: { flex: 1, paddingRight: spacing.md },
    kicker: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      letterSpacing: 0.4,
    },
    wordRow: {
      flexDirection: 'row',
      alignItems: 'baseline',
      flexWrap: 'wrap',
      marginTop: 2,
    },
    wordText: {
      fontSize: fontSize.headline,
      fontWeight: '800',
      color: theme.textPrimary,
    },
    phonetic: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      marginLeft: spacing.sm,
    },
    regenButton: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.sm + 2,
      paddingVertical: 6,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
    },
    regenIcon: { fontSize: fontSize.small },
    regenText: {
      fontSize: fontSize.caption,
      color: theme.textSecondary,
      marginLeft: 4,
      fontWeight: '600',
    },
    disabled: { opacity: 0.5 },
    levelHint: {
      marginTop: spacing.sm,
      padding: spacing.sm,
      borderRadius: radius.sm,
      backgroundColor: theme.mastery.fuzzy_yellow.bg,
    },
    levelHintText: {
      fontSize: fontSize.caption,
      color: theme.mastery.fuzzy_yellow.fg,
      lineHeight: 17,
    },
    refreshRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginTop: spacing.sm,
    },
    refreshText: {
      fontSize: fontSize.caption,
      color: theme.textSecondary,
      marginLeft: spacing.xs + 2,
    },
    loadingBox: {
      marginTop: spacing.md,
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
    },
    loadingTitleRow: { flexDirection: 'row', alignItems: 'center' },
    loadingText: {
      fontSize: fontSize.body,
      color: theme.textPrimary,
      marginLeft: spacing.sm,
      fontWeight: '600',
      flexShrink: 1,
    },
    skeleton: { marginTop: spacing.md },
    skeletonLine: {
      height: 10,
      borderRadius: 5,
      backgroundColor: theme.cardBorder,
      marginBottom: spacing.sm,
      opacity: 0.7,
    },
    skeletonW90: { width: '90%' },
    skeletonW75: { width: '75%' },
    skeletonW85: { width: '85%' },
    skeletonW60: { width: '60%' },
    loadingHint: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      marginTop: spacing.xs,
    },
    emptyBox: {
      marginTop: spacing.md,
      paddingVertical: spacing.lg,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      alignItems: 'center',
    },
    emptyIcon: { fontSize: 26 },
    emptyTitle: {
      fontSize: fontSize.subhead,
      fontWeight: '700',
      color: theme.textPrimary,
      marginTop: spacing.xs,
    },
    emptyHint: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      lineHeight: 19,
      textAlign: 'center',
      marginTop: spacing.xs,
    },
    primaryButton: {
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
    secondaryButton: {
      marginTop: spacing.md,
      paddingHorizontal: spacing.xl,
      paddingVertical: spacing.sm + 2,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.accent,
    },
    secondaryButtonText: {
      fontSize: fontSize.body,
      fontWeight: '600',
      color: theme.accent,
    },
    errorBox: {
      marginTop: spacing.md,
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.mastery.unfamiliar_red.bg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.mastery.unfamiliar_red.border,
    },
    errorTitle: {
      fontSize: fontSize.small,
      fontWeight: '700',
      color: theme.mastery.unfamiliar_red.fg,
    },
    errorText: {
      fontSize: fontSize.small,
      color: theme.mastery.unfamiliar_red.fg,
      lineHeight: 19,
      marginTop: 4,
    },
    errorRetry: {
      alignSelf: 'flex-start',
      marginTop: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radius.pill,
      backgroundColor: theme.card,
    },
    errorRetryText: {
      fontSize: fontSize.caption,
      fontWeight: '700',
      color: theme.mastery.unfamiliar_red.fg,
    },
    content: { marginTop: spacing.sm },
    section: { marginTop: spacing.md },
    sectionHead: {
      flexDirection: 'row',
      alignItems: 'center',
      marginBottom: 6,
    },
    sectionIcon: { fontSize: fontSize.body, marginRight: 6 },
    sectionTitle: {
      fontSize: fontSize.body,
      fontWeight: '700',
      color: theme.textPrimary,
    },
    sectionHint: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      marginLeft: spacing.sm,
      flexShrink: 1,
    },
    coreBox: {
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.accentSoft,
    },
    coreText: {
      fontSize: fontSize.subhead,
      lineHeight: 24,
      fontWeight: '600',
      color: theme.textPrimary,
    },
    sunkenBox: {
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
    },
    bodyText: {
      fontSize: fontSize.body,
      lineHeight: 22,
      color: theme.textPrimary,
    },
    mutedText: {
      fontSize: fontSize.small,
      color: theme.textTertiary,
      lineHeight: 19,
    },
    colloRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 6,
      gap: spacing.sm,
    },
    colloRowStacked: {
      flexDirection: 'column',
      alignItems: 'flex-start',
      paddingVertical: 7,
      gap: 3,
    },
    colloRowDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.divider,
    },
    colloEn: {
      flexShrink: 0,
      fontSize: fontSize.body,
      fontWeight: '600',
      color: theme.accent,
      lineHeight: 21,
    },
    colloEnStacked: {
      width: '100%',
      fontSize: fontSize.body,
      fontWeight: '600',
      color: theme.accent,
      lineHeight: 21,
    },
    colloZh: {
      flexShrink: 1,
      marginLeft: spacing.sm,
      fontSize: fontSize.small,
      color: theme.textSecondary,
      textAlign: 'right',
      lineHeight: 20,
    },
    colloZhStacked: {
      width: '100%',
      fontSize: fontSize.small,
      color: theme.textSecondary,
      textAlign: 'left',
      lineHeight: 20,
    },
    sentenceBlock: {
      paddingLeft: spacing.sm,
      borderLeftWidth: 2,
      borderLeftColor: theme.accent,
    },
    sentenceBlockSpaced: { marginTop: spacing.md },
    sentenceEn: {
      fontSize: fontSize.body,
      lineHeight: 23,
      color: theme.textPrimary,
    },
    sentenceHighlight: {
      backgroundColor: theme.mastery.known_blue.bg,
      color: theme.mastery.known_blue.fg,
      fontWeight: '700',
    },
    sentenceZh: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      lineHeight: 19,
      marginTop: 3,
    },
    reuseRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      marginTop: 5,
    },
    reuseLabel: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      marginRight: 4,
    },
    reuseChip: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: radius.pill,
      backgroundColor: theme.mastery.known_blue.bg,
      marginRight: 4,
      marginTop: 2,
    },
    reuseChipText: {
      fontSize: fontSize.caption,
      color: theme.mastery.known_blue.fg,
      fontWeight: '600',
    },
    confusableSection: {
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.mastery.fuzzy_yellow.bg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.mastery.fuzzy_yellow.border,
    },
    confusableText: {
      fontSize: fontSize.body,
      lineHeight: 22,
      color: theme.mastery.fuzzy_yellow.fg,
    },
    followUpDivider: {
      marginTop: spacing.lg,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.divider,
    },
    followUpToggle: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingTop: spacing.md,
      paddingBottom: spacing.xs,
    },
    followUpToggleText: {
      fontSize: fontSize.body,
      fontWeight: '700',
      color: theme.accent,
    },
    followUpRight: { flexDirection: 'row', alignItems: 'center' },
    historyBadge: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: radius.pill,
      backgroundColor: theme.accentSoft,
      marginRight: spacing.sm,
    },
    historyBadgeText: {
      fontSize: fontSize.caption,
      color: theme.accent,
      fontWeight: '600',
    },
    chevron: { fontSize: fontSize.small, color: theme.textTertiary },
    followUpBody: { marginTop: spacing.xs },
    pillsWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      marginTop: spacing.xs,
    },
    pill: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radius.pill,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      marginRight: 6,
      marginBottom: 6,
    },
    pillText: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      fontWeight: '600',
    },
    followUpHint: {
      fontSize: fontSize.small,
      color: theme.textTertiary,
      lineHeight: 19,
      marginTop: spacing.xs,
    },
    messagesBox: { marginTop: spacing.sm, maxHeight: 300 },
    userBubbleWrap: { alignItems: 'flex-end', marginBottom: spacing.sm },
    aiBubbleWrap: { alignItems: 'flex-start', marginBottom: spacing.sm },
    userBubble: {
      maxWidth: '88%',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: 14,
      borderBottomRightRadius: 4,
      backgroundColor: theme.accent,
    },
    aiBubble: {
      maxWidth: '92%',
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
    },
    askingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: spacing.xs,
    },
    askingText: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      marginLeft: spacing.xs + 2,
    },
    askError: {
      fontSize: fontSize.small,
      color: theme.danger,
      lineHeight: 19,
      marginTop: spacing.xs,
    },
    inputRow: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      marginTop: spacing.sm,
    },
    input: {
      flex: 1,
      minHeight: 42,
      maxHeight: 110,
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
      minHeight: 42,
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
    followUpFooterRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: spacing.sm,
    },
    footnote: {
      flex: 1,
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      lineHeight: 16,
    },
    clearText: {
      fontSize: fontSize.caption,
      color: theme.danger,
      marginLeft: spacing.sm,
      fontWeight: '600',
    },
  });
}

export default UniversalAiWordCard;
