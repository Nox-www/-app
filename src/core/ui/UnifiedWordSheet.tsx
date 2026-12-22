/**
 * src/core/ui/UnifiedWordSheet.tsx
 * --------------------------------------------------------
 * Parro v3.03 全 App 唯一「统一查词卡 Sheet」：
 *   - 独立背景亮度降暗淡入（绝不随卡片从下往上推阴影蒙版）
 *   - 顶部横条支持实时上下拖动拉伸高度（最小约 42% 屏高，最大约 84% 屏高，轻点亦可一键切换）
 *   - 词头过长自动缩小字号，绝不截断成 abando...
 *   - 首次打开即展示完整词典释义（多词性精炼排布）与 1~3 条经典双语例句（不再切换 AI 后突变）
 *   - 原地锁定行高自定义编辑释义 + 一键收藏 + 加入明日背词 + 问 AI（自动预填该单词到输入框）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Dimensions,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { create } from 'zustand';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { UserProficiencyProfile, Word, WordMeaning } from '@core/contracts/types';
import {
  addExtraWordForDate,
  getOrCreateWordProgress,
  tomorrowKey,
  upsertWordProgress,
  wordIdForSpelling,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { floatingShadow, radius, spacing } from '@core/theme/theme';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';
import {
  buildUserProficiencyProfile,
  formatPhonetic,
  getCachedUserProficiencyProfile,
} from '@features/core-study';
import {
  UniversalAiWordCard,
  getAiClient,
  isAiConfigured,
  prefetchWordCard,
  useAiCoachSettingsStore,
} from '@features/ext-ai-coach';
import {
  entryToWordObject,
  lookupDictionaryEntry,
  lookupDictionaryEntryFastLocal,
  type DictEntry,
} from '@features/ext-dictionary';

import { hapticSelection, hapticSuccess } from './haptics';
import { Button, Segmented, Skeleton } from './primitives';

export interface WordSheetPayload {
  word: string;
  wordObj?: Word;
  contextSentence?: string;
  contextTranslation?: string;
  source?: 'manual' | 'miraa_subtitle' | 'ai_tutor';
  occurrenceCount?: number;
  onJumpToContext?: () => void;
}

interface WordSheetStore {
  payload: WordSheetPayload | null;
  openWordSheet: (payload: WordSheetPayload) => void;
  closeWordSheet: () => void;
}

export const useWordSheetStore = create<WordSheetStore>()((set) => ({
  payload: null,
  openWordSheet: (payload) => set({ payload }),
  closeWordSheet: () => set({ payload: null }),
}));

function adaptiveWordTitleSize(word: string): number {
  const len = word.trim().length;
  if (len >= 16) return 16;
  if (len >= 13) return 18;
  if (len >= 10) return 20;
  return 22;
}

export function UnifiedWordSheetHost() {
  const theme = useAppTheme();
  const accent = useAppStore((s) => s.settings.accent);
  const refreshTomorrowExtraCount = useAppStore((s) => s.refreshTomorrowExtraCount);
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);

  const customMeanings = useUserContentStore((s) => s.customMeanings);
  const setCustomMeaning = useUserContentStore((s) => s.setCustomMeaning);
  const favorites = useUserContentStore((s) => s.favorites);
  const addFavorite = useUserContentStore((s) => s.addFavorite);
  const removeFavorite = useUserContentStore((s) => s.removeFavorite);

  const payload = useWordSheetStore((s) => s.payload);
  const closeWordSheet = useWordSheetStore((s) => s.closeWordSheet);

  const winH = Dimensions.get('window').height;
  const minSheetH = Math.round(Math.max(300, winH * 0.43));
  const maxSheetH = Math.round(Math.max(520, winH * 0.84));
  const defaultOpenH = Math.round(Math.max(360, winH * 0.54));

  const [mounted, setMounted] = useState(false);
  const [renderedPayload, setRenderedPayload] = useState<WordSheetPayload | null>(null);
  const [tab, setTab] = useState<'dict' | 'ai'>('dict');
  const [entry, setEntry] = useState<DictEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [examplesRefreshing, setExamplesRefreshing] = useState(false);
  const [inNotebook, setInNotebook] = useState(false);
  const [addedTomorrow, setAddedTomorrow] = useState(false);
  const [profile, setProfile] = useState<UserProficiencyProfile>(() =>
    getCachedUserProficiencyProfile()
  );

  const [inlineEditing, setInlineEditing] = useState(false);
  const [inlineDraft, setInlineDraft] = useState('');
  const [translatedExampleMap, setTranslatedExampleMap] = useState<Record<string, string>>({});

  // 独立背景降暗透明度 + 独立卡片位移 & 可拖拽高度
  const backdropOpacity = useSharedValue(0);
  const sheetTranslateY = useSharedValue(defaultOpenH);
  const sheetHeightSV = useSharedValue(defaultOpenH);
  const currentHeightRef = useRef(defaultOpenH);
  const dragStartHeightRef = useRef(defaultOpenH);
  const dragMovedRef = useRef(false);

  const activePayload = payload ?? renderedPayload;
  const spelling = activePayload?.word.trim() ?? '';
  const wordId = activePayload?.wordObj?.id ?? (spelling ? wordIdForSpelling(spelling) : '');

  const setSheetHeight = useCallback(
    (h: number, animated = true) => {
      const clamped = Math.round(Math.max(minSheetH, Math.min(maxSheetH, h)));
      currentHeightRef.current = clamped;
      if (animated) {
        sheetHeightSV.value = withTiming(clamped, {
          duration: 210,
          easing: Easing.out(Easing.cubic),
        });
      } else {
        sheetHeightSV.value = clamped;
      }
    },
    [maxSheetH, minSheetH, sheetHeightSV]
  );

  // 打开 / 关闭独立动效（背景原地亮度降暗淡入，卡片独立平滑进出）
  useEffect(() => {
    if (payload !== null) {
      setRenderedPayload(payload);
      setMounted(true);
      currentHeightRef.current = defaultOpenH;
      sheetHeightSV.value = defaultOpenH;
      backdropOpacity.value = 0;
      sheetTranslateY.value = 48;
      backdropOpacity.value = withTiming(1, { duration: 170, easing: Easing.out(Easing.quad) });
      sheetTranslateY.value = withTiming(0, { duration: 220, easing: Easing.out(Easing.cubic) });
    } else if (mounted) {
      backdropOpacity.value = withTiming(0, { duration: 150 });
      sheetTranslateY.value = withTiming(
        currentHeightRef.current,
        { duration: 180, easing: Easing.in(Easing.quad) },
        (finished) => {
          if (finished) runOnJS(setMounted)(false);
        }
      );
    }
  }, [backdropOpacity, defaultOpenH, mounted, payload, sheetHeightSV, sheetTranslateY]);

  useEffect(() => {
    if (!payload || !spelling) {
      setEntry(null);
      setInlineEditing(false);
      setLoading(false);
      setExamplesRefreshing(false);
      return;
    }
    let cancelled = false;
    setTab('dict');
    setAddedTomorrow(false);
    setInlineEditing(false);
    // 若已传入 wordObj，立刻 0 延迟展示本地释义与音标，绝不挡在 3 条骨架屏上
    const hasImmediateWord = Boolean(payload.wordObj && payload.wordObj.meanings.length > 0);
    setLoading(!hasImmediateWord);
    setExamplesRefreshing(true);

    void (async () => {
      try {
        // 第 1 阶段（<5ms）：纯本地秒开（SQLite + ECDICT + 本地缓存）
        const [fastEntry, prog] = await Promise.all([
          lookupDictionaryEntryFastLocal(spelling),
          getOrCreateWordProgress(wordId),
        ]);
        if (cancelled) return;
        setEntry(fastEntry);
        setInNotebook(prog.inVocabNotebook);
        setLoading(false);

        // 第 2 阶段（后台静默流式补全）：已有完整词典例句时直接跳过网络等待
        if (fastEntry.examples.length >= 2 && fastEntry.meanings.length >= 2) {
          setExamplesRefreshing(false);
          return;
        }
        const onlineRes = await lookupDictionaryEntry(spelling);
        if (!cancelled) {
          setEntry(onlineRes.entry);
        }
      } catch {
        if (!cancelled) setLoading(false);
      } finally {
        if (!cancelled) {
          setLoading(false);
          setExamplesRefreshing(false);
        }
      }
    })();

    let prewarmTimer: ReturnType<typeof setTimeout> | null = null;
    void buildUserProficiencyProfile()
      .then((loaded) => {
        if (cancelled) return;
        setProfile(loaded);
        // 打开查词卡 400ms 后后台静默预热 AI 词卡（已缓存 0 消耗），切到「AI 解析」时秒开或已流式出字
        if (aiSettings.autoGenerateCard && isAiConfigured(aiSettings)) {
          prewarmTimer = setTimeout(() => {
            if (cancelled) return;
            const targetWord: Word = payload.wordObj ?? {
              id: wordId,
              spelling,
              meanings: [],
              updatedAt: Date.now(),
            };
            prefetchWordCard(targetWord, loaded, payload.contextSentence);
          }, 400);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      if (prewarmTimer !== null) clearTimeout(prewarmTimer);
    };
  }, [aiSettings, payload, spelling, wordId]);

  // 顶部横条上下拖动控制卡片高度（最小 minSheetH ~43%，最大 maxSheetH ~84%）
  const handleBarPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_evt, gs) => Math.abs(gs.dy) > 3,
        onPanResponderGrant: () => {
          dragStartHeightRef.current = currentHeightRef.current;
          dragMovedRef.current = false;
        },
        onPanResponderMove: (_evt, gs) => {
          if (Math.abs(gs.dy) > 4) dragMovedRef.current = true;
          const next = Math.max(minSheetH, Math.min(maxSheetH, dragStartHeightRef.current - gs.dy));
          currentHeightRef.current = next;
          sheetHeightSV.value = next;
        },
        onPanResponderRelease: (_evt, gs) => {
          if (!dragMovedRef.current) {
            hapticSelection();
            const mid = (minSheetH + maxSheetH) / 2;
            setSheetHeight(currentHeightRef.current < mid ? maxSheetH : minSheetH, true);
            return;
          }
          // 若在最低位置继续用力下拉则关闭卡片
          if (dragStartHeightRef.current <= minSheetH + 16 && gs.dy > 90) {
            closeWordSheet();
            return;
          }
          // 保持用户松手时的精细高度（自动夹紧在 [minSheetH, maxSheetH] 内）
          setSheetHeight(currentHeightRef.current, true);
        },
      }),
    [closeWordSheet, maxSheetH, minSheetH, setSheetHeight, sheetHeightSV]
  );

  const backdropAnimStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.value,
  }));

  const sheetAnimStyle = useAnimatedStyle(() => ({
    height: sheetHeightSV.value,
    transform: [{ translateY: sheetTranslateY.value }],
  }));

  const wordObj: Word | null = useMemo(() => {
    if (!activePayload || !spelling) return null;
    if (entry) return entryToWordObject(entry);
    if (activePayload.wordObj) return activePayload.wordObj;
    return {
      id: wordId,
      spelling,
      meanings: [],
      updatedAt: Date.now(),
    };
  }, [activePayload, entry, spelling, wordId]);

  // 完整词典释义列表（与词典页保持完全一致的多词性详尽释义）
  const dictMeanings = useMemo<WordMeaning[]>(() => {
    if (entry && entry.meanings.length > 0) return entry.meanings.slice(0, 8);
    if (activePayload?.wordObj && activePayload.wordObj.meanings.length > 0) {
      return activePayload.wordObj.meanings.slice(0, 8);
    }
    return [];
  }, [activePayload?.wordObj, entry]);

  const briefMeaning = useMemo(() => {
    const custom = wordId ? customMeanings[wordId] : undefined;
    if (custom && custom.trim().length > 0) return custom.trim();
    if (dictMeanings.length > 0) return formatConciseMeaningLine(dictMeanings);
    return '暂无简明释义';
  }, [customMeanings, dictMeanings, wordId]);

  const hasCustomMeaning = Boolean(wordId && customMeanings[wordId]?.trim());

  const savedWordFavorite = useMemo(
    () => favorites.find((f) => f.wordId === wordId && f.title === '收藏单词') ?? null,
    [favorites, wordId]
  );
  const isWordBookmarked = savedWordFavorite !== null;

  const handleToggleStar = useCallback(async () => {
    if (!wordId || !spelling) return;
    hapticSelection();
    if (savedWordFavorite) {
      await removeFavorite(savedWordFavorite.id);
      return;
    }
    const meaningSummary = formatConciseMeaningLine(
      dictMeanings,
      customMeanings[wordId]
    );
    await addFavorite({
      wordId,
      spelling,
      kind: 'ai_note',
      title: '收藏单词',
      content: meaningSummary || spelling,
    });
    hapticSuccess();
  }, [addFavorite, customMeanings, dictMeanings, removeFavorite, savedWordFavorite, spelling, wordId]);

  const handleAddTomorrow = useCallback(async () => {
    if (!activePayload || !spelling || addedTomorrow) return;
    const targetDate = tomorrowKey();
    const input: Word | string = wordObj ?? spelling;
    const added = await addExtraWordForDate(
      input,
      targetDate,
      activePayload.source ?? 'manual',
      activePayload.contextSentence,
      activePayload.contextTranslation
    );
    await eventBus.emit('word:addedToExtraTomorrow', {
      wordId: added.wordId,
      targetDate,
      source: activePayload.source ?? 'manual',
    });
    await refreshTomorrowExtraCount();
    hapticSuccess();
    setAddedTomorrow(true);
  }, [activePayload, addedTomorrow, refreshTomorrowExtraCount, spelling, wordObj]);

  const handleSaveInlineMeaning = useCallback(() => {
    if (wordId && inlineDraft.trim().length > 0) {
      void setCustomMeaning(wordId, inlineDraft.trim());
    }
    setInlineEditing(false);
  }, [inlineDraft, setCustomMeaning, wordId]);

  const phoneticText =
    accent === 'uk'
      ? entry?.phoneticUk ??
        entry?.phoneticUs ??
        activePayload?.wordObj?.phoneticUk ??
        activePayload?.wordObj?.phoneticUs
      : entry?.phoneticUs ??
        entry?.phoneticUk ??
        activePayload?.wordObj?.phoneticUs ??
        activePayload?.wordObj?.phoneticUk;

  // 严格展示 1~3 条最经典双语例句：优先带中文译文的例句；缺译文且配了 AI 时自动补全中文
  const classicExamples = useMemo(() => {
    if (!entry || entry.examples.length === 0) return [];
    const withZh = entry.examples.filter((ex) => typeof ex.zh === 'string' && ex.zh.trim().length > 0);
    const withoutZh = entry.examples.filter((ex) => !ex.zh || ex.zh.trim().length === 0);
    const picked = [...withZh, ...withoutZh].slice(0, 3);
    return picked.map((ex) => ({
      en: ex.en,
      zh: ex.zh?.trim() || translatedExampleMap[ex.en] || '',
    }));
  }, [entry, translatedExampleMap]);

  useEffect(() => {
    if (!entry || classicExamples.length === 0) return;
    const missing = classicExamples.filter((ex) => !ex.zh && !translatedExampleMap[ex.en]);
    if (missing.length === 0) return;
    let alive = true;
    void (async () => {
      // 1. 若已配置 AI，优先一次批量精准翻译全部例句
      if (isAiConfigured(aiSettings)) {
        try {
          const client = await getAiClient();
          const res = await client.chatJson<{ translations?: string[] }>(
            [
              {
                role: 'system',
                content:
                  '将每条英文例句译成自然简练的简体中文。只返回 JSON：{"translations":["译文1",...]}，长度与输入严格一致。',
              },
              {
                role: 'user',
                content: missing.map((m, i) => `${i + 1}. ${m.en}`).join('\n'),
              },
            ],
            { temperature: 0.2, maxTokens: 240, responseFormatJson: true }
          );
          const list = Array.isArray(res.translations) ? res.translations : [];
          if (alive && list.length > 0) {
            setTranslatedExampleMap((prev) => {
              const next = { ...prev };
              missing.forEach((m, idx) => {
                if (typeof list[idx] === 'string' && list[idx].trim().length > 0) {
                  next[m.en] = list[idx].trim();
                }
              });
              return next;
            });
            return;
          }
        } catch {
          // 降级到免费公开翻译接口
        }
      }

      // 2. 未配 AI Key 时走免费公开跨域翻译接口（MyMemory），保证所有例句都能显示自然中文
      await Promise.all(
        missing.map(async (item) => {
          try {
            const resp = await fetch(
              'https://api.mymemory.translated.net/get?q=' +
                encodeURIComponent(item.en) +
                '&langpair=en|zh-CN'
            );
            if (!resp.ok) return;
            const data = (await resp.json()) as {
              responseData?: { translatedText?: string };
            };
            const zh = data?.responseData?.translatedText?.trim();
            if (alive && zh && zh.length > 0) {
              setTranslatedExampleMap((prev) => ({ ...prev, [item.en]: zh }));
            }
          } catch {
            // 静默兜底
          }
        })
      );
    })();
    return () => {
      alive = false;
    };
  }, [aiSettings, classicExamples, entry, translatedExampleMap]);

  if (!mounted) return null;

  return (
    <Modal visible={mounted} transparent animationType="none" onRequestClose={closeWordSheet}>
      <View style={styles.rootOverlay}>
        {/* 背景原地平滑降暗，绝不随底部卡片上推阴影 */}
        <Animated.View style={[styles.backdropDim, backdropAnimStyle]}>
          <Pressable style={styles.dismissArea} onPress={closeWordSheet} />
        </Animated.View>

        <Animated.View
          style={[
            styles.sheet,
            floatingShadow(theme),
            sheetAnimStyle,
            {
              backgroundColor: theme.card,
              borderColor: theme.cardBorder,
            },
          ]}
        >
          {/* 顶部可拉伸横条：上下拖动实时调整高度，轻点快速切换最小/最大 */}
          <View {...handleBarPanResponder.panHandlers} style={styles.handleHit}>
            <View style={[styles.handleBar, { backgroundColor: theme.cardBorder }]} />
          </View>

          {activePayload !== null && (
            <>
              {/* 词头：单词（自动缩字防截断）+ 发音/音标 + 收藏 ☆ + 关闭 */}
              <View style={styles.headRow}>
                <View style={styles.headLeft}>
                  <Text
                    style={[
                      styles.wordTitle,
                      {
                        color: theme.textPrimary,
                        fontSize: adaptiveWordTitleSize(spelling),
                      },
                    ]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.62}
                  >
                    {spelling}
                  </Text>
                  <Pressable
                    hitSlop={6}
                    style={[styles.phoneticBtn, { backgroundColor: theme.sunken }]}
                    onPress={() => {
                      hapticSelection();
                      void audioService.speakWord(spelling, accent, 1.0);
                    }}
                  >
                    <LineIcon name="volume-2" size={14} color={theme.accent} />
                    {phoneticText ? (
                      <Text
                        style={[styles.phoneticText, { color: theme.textSecondary }]}
                        numberOfLines={1}
                      >
                        {formatPhonetic(phoneticText)}
                      </Text>
                    ) : null}
                  </Pressable>
                </View>

                <View style={styles.headRight}>
                  <Pressable hitSlop={8} style={styles.iconBtn} onPress={() => void handleToggleStar()}>
                    <LineIcon
                      name="bookmark"
                      size={19}
                      filled={isWordBookmarked}
                      color={isWordBookmarked ? theme.accent : theme.textTertiary}
                    />
                  </Pressable>
                  <Pressable hitSlop={8} style={styles.iconBtn} onPress={closeWordSheet}>
                    <LineIcon name="x" size={20} color={theme.textSecondary} />
                  </Pressable>
                </View>
              </View>

              {/* 2 段 Segmented：释义与例句 | AI 解析（切换保持当前弹窗高度，由用户拖动横条自行调节） */}
              <Segmented
                value={tab}
                onChange={(next) => {
                  setTab(next);
                }}
                options={[
                  { value: 'dict', label: '释义与例句' },
                  { value: 'ai', label: 'AI 解析' },
                ]}
                style={{ marginBottom: spacing.md }}
              />

              <ScrollView showsVerticalScrollIndicator={false} style={styles.bodyScroll}>
                {tab === 'dict' ? (
                  loading ? (
                    <View style={{ gap: 10, paddingVertical: 8 }}>
                      <Skeleton width="76%" height={18} />
                      <Skeleton width="92%" height={14} />
                      <Skeleton width="64%" height={14} />
                    </View>
                  ) : (
                    <View style={{ gap: spacing.md, paddingBottom: 10 }}>
                      {/* 词典完整简明释义区（首次打开即完整展示多词性，点右侧笔可原地编辑自定义释义） */}
                      <View
                        style={[
                          styles.meaningCard,
                          {
                            backgroundColor: theme.sunken,
                            borderColor: inlineEditing ? theme.accent : 'transparent',
                          },
                        ]}
                      >
                        {inlineEditing ? (
                          <View style={styles.inlineEditRow}>
                            <TextInput
                              value={inlineDraft}
                              onChangeText={setInlineDraft}
                              autoFocus
                              returnKeyType="done"
                              onSubmitEditing={handleSaveInlineMeaning}
                              onBlur={handleSaveInlineMeaning}
                              style={[styles.inlineInput, { color: theme.textPrimary }]}
                            />
                            <Pressable hitSlop={6} onPress={handleSaveInlineMeaning}>
                              <LineIcon name="check" size={16} color={theme.accent} />
                            </Pressable>
                          </View>
                        ) : (
                          <Pressable
                            style={styles.meaningListPress}
                            onPress={() => {
                              setInlineDraft(briefMeaning);
                              setInlineEditing(true);
                            }}
                          >
                            <View style={{ flex: 1, gap: 4 }}>
                              {hasCustomMeaning || dictMeanings.length === 0 ? (
                                <Text style={[styles.meaningMain, { color: theme.textPrimary }]}>
                                  {briefMeaning}
                                </Text>
                              ) : (
                                dictMeanings.map((m, idx) => (
                                  <Text
                                    key={idx}
                                    style={[styles.meaningLine, { color: theme.textPrimary }]}
                                  >
                                    {m.pos ? (
                                      <Text style={{ color: theme.accent, fontWeight: '700' }}>
                                        {m.pos}{' '}
                                      </Text>
                                    ) : null}
                                    {m.zh}
                                  </Text>
                                ))
                              )}
                            </View>
                            <LineIcon name="edit-3" size={15} color={theme.textSecondary} />
                          </Pressable>
                        )}
                      </View>

                      {/* 精听原句出现提示 */}
                      {activePayload.contextSentence ? (
                        <Pressable
                          style={[styles.contextCard, { backgroundColor: theme.accentSoft }]}
                          onPress={() => {
                            if (activePayload.onJumpToContext) {
                              closeWordSheet();
                              activePayload.onJumpToContext();
                            }
                          }}
                        >
                          <Text style={[styles.contextEn, { color: theme.textPrimary }]}>
                            {activePayload.contextSentence}
                          </Text>
                          {activePayload.contextTranslation ? (
                            <Text style={[styles.contextZh, { color: theme.textSecondary }]}>
                              {activePayload.contextTranslation}
                            </Text>
                          ) : null}
                          {activePayload.occurrenceCount && activePayload.occurrenceCount > 0 ? (
                            <View style={styles.contextLinkRow}>
                              <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>
                                在当前精听素材中出现 {activePayload.occurrenceCount} 次
                              </Text>
                              <LineIcon name="arrow-right" size={13} color={theme.accent} />
                            </View>
                          ) : null}
                        </Pressable>
                      ) : null}

                      {/* 1~3 条最经典双语例句（全部强制展示中文译文） */}
                      {classicExamples.length > 0 ? (
                        <View style={{ gap: 10 }}>
                          {classicExamples.map((ex, i) => (
                            <View
                              key={i}
                              style={[styles.exampleBox, { borderLeftColor: theme.mint }]}
                            >
                              <Text style={{ color: theme.textPrimary, fontSize: 14, lineHeight: 20 }}>
                                {ex.en}
                              </Text>
                              <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 3 }}>
                                {ex.zh || '（译文加载中…）'}
                              </Text>
                            </View>
                          ))}
                        </View>
                      ) : examplesRefreshing ? (
                        <Text style={{ color: theme.textTertiary, fontSize: 12 }}>
                          正在补全经典双语例句…
                        </Text>
                      ) : null}
                    </View>
                  )
                ) : (
                  wordObj !== null && (
                    <UniversalAiWordCard
                      word={wordObj}
                      profile={profile}
                      contextSentence={activePayload.contextSentence}
                      compact
                    />
                  )
                )}
              </ScrollView>

              {/* 底部单行动作栏：+加入明日背词（已删除问 AI 入口，深问集中在上方「AI 解析 → 继续提问」） */}
              <View style={[styles.footerRow, { borderTopColor: theme.divider }]}>
                <Button
                  label={addedTomorrow ? '已加入明日背词' : '加入明日背词'}
                  icon={addedTomorrow ? 'check' : 'plus'}
                  variant={addedTomorrow ? 'success' : 'primary'}
                  size="sm"
                  disabled={addedTomorrow}
                  onPress={() => void handleAddTomorrow()}
                  style={{ flex: 1 }}
                />
              </View>
            </>
          )}
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  rootOverlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdropDim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(18, 24, 30, 0.34)',
  },
  dismissArea: {
    flex: 1,
  },
  sheet: {
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingBottom: 24,
  },
  handleHit: {
    alignItems: 'center',
    paddingVertical: 11,
  },
  handleBar: {
    width: 40,
    height: 4,
    borderRadius: 2,
  },
  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
    gap: 8,
  },
  headLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
  },
  wordTitle: {
    fontWeight: '800',
    flexShrink: 1,
  },
  phoneticBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    height: 28,
    borderRadius: radius.pill,
    flexShrink: 0,
  },
  phoneticText: {
    fontSize: 12,
    fontWeight: '500',
  },
  headRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  iconBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bodyScroll: {
    flex: 1,
  },
  meaningCard: {
    borderRadius: radius.md,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  inlineEditRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  meaningListPress: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  inlineInput: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 0,
  },
  meaningMain: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '500',
  },
  meaningLine: {
    fontSize: 14,
    lineHeight: 21,
  },
  contextCard: {
    padding: 14,
    borderRadius: radius.md,
  },
  contextEn: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
  },
  contextZh: {
    fontSize: 12,
    lineHeight: 18,
    marginTop: 4,
  },
  contextLinkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 8,
  },
  exampleBox: {
    paddingLeft: 12,
    borderLeftWidth: 3,
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingTop: 12,
    marginTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  askAiLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 8,
    height: 36,
  },
});
