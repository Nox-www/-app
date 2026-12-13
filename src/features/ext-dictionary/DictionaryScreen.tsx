/**
 * src/features/ext-dictionary/DictionaryScreen.tsx
 * --------------------------------------------------------
 * 图8「三栏五源开源词典查词页」（Apple HIG 视觉与交互全面重塑）：
 *   1. 未查词 / 正在输入新词时：自动隐藏「词典 | 妙记 | 纠音」三栏，展示全量 3000+ 词库浏览器级实时猜测联想下拉候选 + 最近查词历史
 *   2. 二级胶囊（默认 | AI | ECDICT | WordNet | Wiktionary）：彻底修复固定高度裁切文字下半截问题
 *   3. 「妙记」栏：由统一 AI 自动生成（词根结构拆解 + 画面/谐音秒记 + 易混串记 + 助记金句），支持一键收藏与换脑洞重写
 *   4. 「纠音」栏：同一份真人原声 MP3 保调同音量无级拖动倍速滑块（0.50x ~ 1.50x） + 方案 A 对讲机式口语纠音对话
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import Animated, { FadeIn } from 'react-native-reanimated';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import {
  addExtraWordForDate,
  getOrCreateWordProgress,
  searchWordsAutocomplete,
  tomorrowKey,
  upsertWordProgress,
  wordIdForSpelling,
} from '@core/database/repositories';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { radius, spacing } from '@core/theme/theme';
import { parroAlert } from '@core/ui';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';
import {
  UniversalAiWordCard,
  WalkieTalkieCoachPanel,
  describeAiError,
  getAiClient,
  isAiConfigured,
  useAiCoachSettingsStore,
} from '@features/ext-ai-coach';

import { DICTIONARY_PLUGIN_ID } from './dictCache';
import { entryToWordObject, lookupDictionaryEntry } from './dictService';
import type { DictEntry } from './types';

type PrimaryTab = 'dict' | 'mnemonic' | 'pronounce';
type SourcePill = 'default' | 'ai' | 'ecdict' | 'wordnet' | 'wiktionary';

const AI_QUICK_TAGS = [
  '例句',
  '助记',
  '词根',
  '词源',
  '搭配',
  '同义词',
  '形近词',
  '替换',
  '单词新解',
  '派生词',
] as const;

const SPEED_TICKS = [0.5, 0.65, 0.8, 1.0, 1.25, 1.5] as const;
const MIN_RATE = 0.5;
const MAX_RATE = 1.5;

const RECENT_HISTORY_KEY = 'recent_search_words_v1';
const AI_MNEMONIC_KEY_PREFIX = 'ai_mnemonic_v1_';

interface AiMnemonicPayload {
  structure: string;
  vividHook: string;
  confusables: string;
  sampleEn: string;
  sampleZh: string;
  generatedAt: number;
}

const DEFAULT_PROFILE: UserProficiencyProfile = {
  targetLevel: 'cet6',
  estimatedVocabSize: 4500,
  masteredSampleWords: [],
  recentWeakWords: [],
  preferredAiProvider: 'siliconflow',
};

function firstParam(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return '';
}

function clampRate(val: number): number {
  const clamped = Math.min(MAX_RATE, Math.max(MIN_RATE, val));
  return Math.round(clamped * 20) / 20;
}

// ==========================================================
// 无级拖动倍速滑块组件（Apple HIG Sliders 规范）
// ==========================================================

interface SpeedSliderProps {
  rate: number;
  onChange: (nextRate: number) => void;
  onRelease: (finalRate: number) => void;
  accentColor: string;
  trackBg: string;
  textColor: string;
  subColor: string;
}

function PlaybackSpeedSlider({
  rate,
  onChange,
  onRelease,
  accentColor,
  trackBg,
  textColor,
  subColor,
}: SpeedSliderProps) {
  const trackWidthRef = useRef(260);
  const startRatioRef = useRef(0);
  const latestRateRef = useRef(rate);
  latestRateRef.current = rate;

  const ratio = Math.min(1, Math.max(0, (rate - MIN_RATE) / (MAX_RATE - MIN_RATE)));

  const ratioToRate = (r: number): number => {
    const bounded = Math.min(1, Math.max(0, r));
    return clampRate(MIN_RATE + bounded * (MAX_RATE - MIN_RATE));
  };

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (evt) => {
          const width = Math.max(1, trackWidthRef.current);
          const x = evt.nativeEvent.locationX;
          const nextRatio = Math.min(1, Math.max(0, x / width));
          startRatioRef.current = nextRatio;
          const next = ratioToRate(nextRatio);
          latestRateRef.current = next;
          onChange(next);
        },
        onPanResponderMove: (_evt, gestureState) => {
          const width = Math.max(1, trackWidthRef.current);
          const nextRatio = startRatioRef.current + gestureState.dx / width;
          const next = ratioToRate(nextRatio);
          if (next !== latestRateRef.current) {
            latestRateRef.current = next;
            onChange(next);
          }
        },
        onPanResponderRelease: () => {
          onRelease(latestRateRef.current);
        },
      }),
    [onChange, onRelease]
  );

  return (
    <View style={styles.sliderBlock}>
      <View style={styles.sliderLabelRow}>
        <Text style={{ color: subColor, fontSize: 13, fontWeight: '500' }}>
          拖动滑块调节原声倍速（音量恒定）
        </Text>
        <View style={[styles.rateBadge, { backgroundColor: accentColor }]}>
          <Text style={styles.rateBadgeText}>{rate.toFixed(2).replace(/0$/, '')}x</Text>
        </View>
      </View>

      <View
        style={styles.sliderTouchArea}
        onLayout={(e) => {
          const w = e.nativeEvent.layout.width;
          if (w > 20) trackWidthRef.current = w;
        }}
        {...panResponder.panHandlers}
      >
        <View style={[styles.sliderTrack, { backgroundColor: trackBg }]}>
          <View
            style={[
              styles.sliderFill,
              { backgroundColor: accentColor, width: `${ratio * 100}%` },
            ]}
          />
        </View>
        <View
          pointerEvents="none"
          style={[
            styles.sliderThumb,
            {
              left: `${ratio * 100}%`,
              borderColor: accentColor,
            },
          ]}
        />
      </View>

      <View style={styles.tickRow}>
        {SPEED_TICKS.map((tick) => {
          const active = Math.abs(rate - tick) < 0.02;
          return (
            <Pressable
              key={tick}
              hitSlop={6}
              style={[
                styles.tickChip,
                {
                  backgroundColor: active ? accentColor : trackBg,
                },
              ]}
              onPress={() => {
                onChange(tick);
                onRelease(tick);
              }}
            >
              <Text
                style={{
                  color: active ? '#FFFFFF' : textColor,
                  fontSize: 12,
                  fontWeight: active ? '700' : '500',
                }}
              >
                {tick}x
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

// ==========================================================
// 主查词页
// ==========================================================

export function DictionaryScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams();
  const accent = useAppStore((s) => s.settings.accent);
  const refreshTomorrowExtraCount = useAppStore((s) => s.refreshTomorrowExtraCount);
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);
  const aiConfigured = isAiConfigured(aiSettings);

  const customMeanings = useUserContentStore((s) => s.customMeanings);
  const setCustomMeaning = useUserContentStore((s) => s.setCustomMeaning);
  const favorites = useUserContentStore((s) => s.favorites);
  const addFavorite = useUserContentStore((s) => s.addFavorite);
  const removeFavorite = useUserContentStore((s) => s.removeFavorite);
  const isFavorited = useUserContentStore((s) => s.isFavorited);

  const initialWord = firstParam(params.word).trim();
  const [query, setQuery] = useState(initialWord);
  const [activeWord, setActiveWord] = useState(initialWord);
  const [entry, setEntry] = useState<DictEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [inNotebook, setInNotebook] = useState(false);

  // 搜索实时联想候选状态
  const [isSearchingMode, setIsSearchingMode] = useState(initialWord.length === 0);
  const [suggestions, setSuggestions] = useState<Word[]>([]);
  const [recentWords, setRecentWords] = useState<string[]>([]);

  const [primaryTab, setPrimaryTab] = useState<PrimaryTab>('dict');
  const [sourcePill, setSourcePill] = useState<SourcePill>('default');
  const [selectedAiTag, setSelectedAiTag] = useState<string>('例句');

  // 自定义编辑释义弹窗
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editDraft, setEditDraft] = useState('');

  // AI 自动生成妙记状态
  const [aiMnemonic, setAiMnemonic] = useState<AiMnemonicPayload | null>(null);
  const [mnemonicLoading, setMnemonicLoading] = useState(false);
  const [mnemonicError, setMnemonicError] = useState<string | null>(null);
  const [showCustomNoteBox, setShowCustomNoteBox] = useState(false);
  const [newMnemonicDraft, setNewMnemonicDraft] = useState('');

  // 纠音倍速滑块状态（默认 0.65x 慢速跟读，可自由拖到 0.5x ~ 1.5x）
  const [playbackRate, setPlaybackRate] = useState(0.65);
  const [pronounceAccent, setPronounceAccent] = useState<'us' | 'uk'>(accent);

  // 加载最近查词记录
  useEffect(() => {
    void PluginKVStore.get<string[]>(DICTIONARY_PLUGIN_ID, RECENT_HISTORY_KEY)
      .then((list) => {
        if (Array.isArray(list)) setRecentWords(list.slice(0, 12));
      })
      .catch(() => undefined);
  }, []);

  const saveRecentWord = useCallback((word: string) => {
    const clean = word.trim().toLowerCase();
    if (!clean) return;
    setRecentWords((prev) => {
      const next = [clean, ...prev.filter((w) => w.toLowerCase() !== clean)].slice(0, 12);
      void PluginKVStore.set(DICTIONARY_PLUGIN_ID, RECENT_HISTORY_KEY, next).catch(() => undefined);
      return next;
    });
  }, []);

  // 输入变化时实时从 3000+ 全量词库猜测候选词
  useEffect(() => {
    const trimmed = query.trim();
    if (!isSearchingMode || trimmed.length === 0) {
      setSuggestions([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchWordsAutocomplete(trimmed, 18).then((items) => {
        if (!cancelled) setSuggestions(items);
      });
    }, 35);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, isSearchingMode]);

  const runLookup = useCallback(
    async (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      Keyboard.dismiss();
      setQuery(trimmed);
      setActiveWord(trimmed);
      setIsSearchingMode(false);
      setSuggestions([]);
      setLoading(true);
      setErrorMsg(null);
      setAiMnemonic(null);
      setMnemonicError(null);
      try {
        const res = await lookupDictionaryEntry(trimmed);
        setEntry(res.entry);
        saveRecentWord(res.entry.word);
        const wid = wordIdForSpelling(res.entry.word);
        const prog = await getOrCreateWordProgress(wid);
        setInNotebook(prog.inVocabNotebook);
      } catch (err: unknown) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [saveRecentWord]
  );

  useEffect(() => {
    if (initialWord.length > 0) {
      void runLookup(initialWord);
    }
  }, [initialWord, runLookup]);

  const wordObj = useMemo(() => (entry ? entryToWordObject(entry) : null), [entry]);
  const currentWordId = wordObj?.id ?? (activeWord ? wordIdForSpelling(activeWord) : '');

  const customMeaning = currentWordId ? customMeanings[currentWordId] : undefined;
  const briefMeaning = useMemo(() => {
    if (customMeaning && customMeaning.trim().length > 0) return customMeaning.trim();
    if (!entry || entry.meanings.length === 0) return '暂无释义';
    return formatConciseMeaningLine(entry.meanings);
  }, [customMeaning, entry]);

  const wordFavorites = useMemo(
    () => favorites.filter((f) => f.wordId === currentWordId),
    [favorites, currentWordId]
  );

  // AI 自动回答妙记
  const generateAiMnemonic = useCallback(
    async (forceRegenerate = false) => {
      if (!entry || !currentWordId) return;
      const cacheKey = AI_MNEMONIC_KEY_PREFIX + currentWordId;
      if (!forceRegenerate) {
        const cached = await PluginKVStore.get<AiMnemonicPayload>(DICTIONARY_PLUGIN_ID, cacheKey);
        if (cached && cached.vividHook) {
          setAiMnemonic(cached);
          return;
        }
      }
      if (!aiConfigured) return;

      setMnemonicLoading(true);
      setMnemonicError(null);
      try {
        const client = await getAiClient();
        const prompt =
          `请为英语单词 "${entry.word}"（常见义：${briefMeaning}）设计一套超好记的中文助记方案。` +
          '严格只输出一个 JSON 对象，不要输出任何额外解释：\n' +
          '{"structure":"词根词缀或音节拼写拆解（一句话讲透）",' +
          '"vividHook":"画面联想或谐音秒记口诀（生动有画面感，让人看一遍忘不掉）",' +
          '"confusables":"2~3个形近词或同根派生词一句话串记对比",' +
          '"sampleEn":"一句简短好记的高频地道英文例句",' +
          '"sampleZh":"例句中文翻译"}';
        const res = await client.chatJson<Partial<AiMnemonicPayload>>(
          [
            { role: 'system', content: '你是顶级的英语词汇记忆大师，擅长词根拆解、画面联想与串记口诀。只返回合法 JSON。' },
            { role: 'user', content: prompt },
          ],
          { temperature: forceRegenerate ? 0.85 : 0.65, maxTokens: 450 }
        );
        const payload: AiMnemonicPayload = {
          structure: (res.structure ?? '').trim() || entry.rootAffix || '按音节自然拼读拆分记忆',
          vividHook: (res.vividHook ?? '').trim() || `将 ${entry.word} 结合核心画面「${briefMeaning}」联想记忆`,
          confusables: (res.confusables ?? '').trim() || '注意结合语境区分近义表达',
          sampleEn: (res.sampleEn ?? '').trim(),
          sampleZh: (res.sampleZh ?? '').trim(),
          generatedAt: Date.now(),
        };
        setAiMnemonic(payload);
        await PluginKVStore.set(DICTIONARY_PLUGIN_ID, cacheKey, payload);
      } catch (err: unknown) {
        setMnemonicError(describeAiError(err));
      } finally {
        setMnemonicLoading(false);
      }
    },
    [aiConfigured, briefMeaning, currentWordId, entry]
  );

  // 切换到「妙记」栏时，AI 自动回答！
  useEffect(() => {
    if (primaryTab === 'mnemonic' && entry && !aiMnemonic && !mnemonicLoading) {
      void generateAiMnemonic(false);
    }
  }, [aiMnemonic, entry, generateAiMnemonic, mnemonicLoading, primaryTab]);

  const handleToggleNotebook = async () => {
    if (!currentWordId) return;
    const curr = await getOrCreateWordProgress(currentWordId);
    const next = await upsertWordProgress({
      ...curr,
      inVocabNotebook: !curr.inVocabNotebook,
    });
    setInNotebook(next.inVocabNotebook);
  };

  const handleAddToTomorrowExtra = async () => {
    if (!entry) return;
    await addExtraWordForDate(entry.word, tomorrowKey(), 'manual');
    await refreshTomorrowExtraCount();
    parroAlert('已加入明日额外单词', `“${entry.word}” 已同步至「我的内容 → 明日额外单词」`);
  };

  const handleCollectSnippet = async (
    kind: 'mnemonic' | 'sentence' | 'ai_note',
    title: string,
    content: string,
    translation?: string
  ) => {
    if (!currentWordId || !activeWord) return;
    await addFavorite({
      wordId: currentWordId,
      spelling: activeWord,
      kind,
      title,
      content,
      translation,
    });
    parroAlert('已收藏', '已收入「我的内容 → 我的收藏」');
  };

  const handleSaveCustomMnemonic = async () => {
    const text = newMnemonicDraft.trim();
    if (!text || !currentWordId) return;
    await addFavorite({
      wordId: currentWordId,
      spelling: activeWord,
      kind: 'mnemonic',
      title: '个人助记笔记',
      content: text,
    });
    setNewMnemonicDraft('');
    setShowCustomNoteBox(false);
  };

  const handleClose = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  // 是否展示完整词条（只有已查出单词且不处于正在重新输入猜测状态时，才显示词头与三栏！）
  const showEntryView = entry !== null && !isSearchingMode && !loading;

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      {/* ================= 顶栏搜索框 + 取消 ================= */}
      <View style={styles.searchBarRow}>
        <View
          style={[
            styles.searchInputBox,
            {
              backgroundColor: theme.card,
              borderColor: isSearchingMode ? theme.accent : theme.cardBorder,
            },
          ]}
        >
          <LineIcon name="search" size={16} color={theme.textTertiary} style={{ marginRight: 8 }} />
          <TextInput
            value={query}
            onChangeText={(txt) => {
              setQuery(txt);
              setIsSearchingMode(true);
            }}
            onFocus={() => {
              if (!entry) setIsSearchingMode(true);
            }}
            autoFocus={initialWord.length === 0}
            placeholder="输入英文单词实时猜测查词…"
            placeholderTextColor={theme.textTertiary}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onSubmitEditing={() => void runLookup(query)}
            style={[styles.searchInput, { color: theme.textPrimary }]}
          />
          {query.length > 0 && (
            <Pressable
              hitSlop={8}
              onPress={() => {
                setQuery('');
                setEntry(null);
                setActiveWord('');
                setIsSearchingMode(true);
              }}
            >
              <LineIcon name="x" size={16} color={theme.textTertiary} />
            </Pressable>
          )}
        </View>
        <Pressable hitSlop={8} onPress={handleClose}>
          <Text style={[styles.cancelText, { color: theme.accent }]}>取消</Text>
        </Pressable>
      </View>

      {/* ================= 状态 ①：未查词 / 正在输入 -> 隐藏三栏，展示网页式全词库实时猜测候选 ================= */}
      {!showEntryView && !loading && !errorMsg && (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.suggestionScroll}
        >
          {query.trim().length > 0 ? (
            <Animated.View entering={FadeIn.duration(140)}>
              <View
                style={[
                  styles.suggestionCard,
                  { backgroundColor: theme.card, borderColor: theme.cardBorder },
                ]}
              >
                {suggestions.map((item, idx) => {
                  const lowerWord = item.spelling.toLowerCase();
                  const lowerQuery = query.trim().toLowerCase();
                  const isPrefix = lowerWord.startsWith(lowerQuery);
                  return (
                    <Pressable
                      key={item.id}
                      style={({ pressed }) => [
                        styles.suggestionRow,
                        {
                          borderBottomWidth:
                            idx === suggestions.length - 1 ? StyleSheet.hairlineWidth : StyleSheet.hairlineWidth,
                          borderBottomColor: theme.divider,
                          backgroundColor: pressed ? theme.sunken : 'transparent',
                        },
                      ]}
                      onPress={() => void runLookup(item.spelling)}
                    >
                      <View style={styles.suggestionLeft}>
                        {isPrefix ? (
                          <Text style={[styles.suggestionWord, { color: theme.textPrimary }]}>
                            <Text style={{ color: theme.accent, fontWeight: '800' }}>
                              {item.spelling.slice(0, lowerQuery.length)}
                            </Text>
                            {item.spelling.slice(lowerQuery.length)}
                          </Text>
                        ) : (
                          <Text style={[styles.suggestionWord, { color: theme.textPrimary }]}>
                            {item.spelling}
                          </Text>
                        )}
                        {item.phoneticUs ? (
                          <Text style={{ color: theme.textTertiary, fontSize: 11, marginLeft: 6 }}>
                            /{item.phoneticUs}/
                          </Text>
                        ) : null}
                      </View>
                      <Text
                        style={[styles.suggestionMeaning, { color: theme.textSecondary }]}
                        numberOfLines={1}
                      >
                        {formatConciseMeaningLine(item.meanings)}
                      </Text>
                    </Pressable>
                  );
                })}

                {/* 兜底直查按钮：词库外超纲生僻词也能直接在线检索 */}
                <Pressable
                  style={({ pressed }) => [
                    styles.directLookupRow,
                    { backgroundColor: pressed ? theme.accentSoft : 'transparent' },
                  ]}
                  onPress={() => void runLookup(query)}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <LineIcon name="search" size={14} color={theme.accent} />
                    <Text style={{ color: theme.accent, fontSize: 14, fontWeight: '700' }}>
                      直接检索 “{query.trim()}” 完整在线词典
                    </Text>
                    <LineIcon name="chevron-right" size={15} color={theme.accent} />
                  </View>
                </Pressable>
              </View>
            </Animated.View>
          ) : (
            /* 空输入框状态：仅展示清爽的最近查词与高频推荐，绝不露出空荡荡的三栏 */
            <Animated.View entering={FadeIn.duration(180)} style={styles.emptySearchWrap}>
              {recentWords.length > 0 && (
                <View style={styles.historyBlock}>
                  <View style={styles.historyHeader}>
                    <Text style={[styles.historyTitle, { color: theme.textSecondary }]}>
                      最近查词
                    </Text>
                    <Pressable
                      hitSlop={8}
                      onPress={() => {
                        setRecentWords([]);
                        void PluginKVStore.set(DICTIONARY_PLUGIN_ID, RECENT_HISTORY_KEY, []);
                      }}
                    >
                      <Text style={{ color: theme.textTertiary, fontSize: 12 }}>清空</Text>
                    </Pressable>
                  </View>
                  <View style={styles.chipWrap}>
                    {recentWords.map((w) => (
                      <Pressable
                        key={w}
                        style={[
                          styles.historyChip,
                          { backgroundColor: theme.card, borderColor: theme.cardBorder },
                        ]}
                        onPress={() => void runLookup(w)}
                      >
                        <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '500' }}>
                          {w}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              )}

              <View style={styles.historyBlock}>
                <Text style={[styles.historyTitle, { color: theme.textSecondary }]}>
                  试一试高频词
                </Text>
                <View style={styles.chipWrap}>
                  {['problem', 'ephemeral', 'pragmatic', 'resilient', 'sustainable', 'ubiquitous'].map(
                    (w) => (
                      <Pressable
                        key={w}
                        style={[
                          styles.historyChip,
                          { backgroundColor: theme.card, borderColor: theme.cardBorder },
                        ]}
                        onPress={() => void runLookup(w)}
                      >
                        <Text style={{ color: theme.accent, fontSize: 13, fontWeight: '600' }}>
                          {w}
                        </Text>
                      </Pressable>
                    )
                  )}
                </View>
              </View>
            </Animated.View>
          )}
        </ScrollView>
      )}

      {/* ================= 加载中 / 错误提示 ================= */}
      {loading && (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
          <Text style={{ color: theme.textSecondary, marginTop: 10 }}>正在检索权威词库…</Text>
        </View>
      )}

      {!loading && errorMsg && (
        <View style={styles.center}>
          <Text style={{ color: theme.danger }}>{errorMsg}</Text>
        </View>
      )}

      {/* ================= 状态 ②：已查出单词 -> 展示词头摘要 + 三栏（词典 | 妙记 | 纠音） ================= */}
      {showEntryView && entry && (
        <Animated.View entering={FadeIn.duration(180)} style={styles.flexOne}>
          {/* 词头摘要卡 */}
          <View style={[styles.headCard, { backgroundColor: theme.card, borderBottomColor: theme.divider }]}>
            <View style={styles.headTopRow}>
              <Text style={[styles.headWord, { color: theme.accent }]}>{entry.word}</Text>
              <View style={styles.headRightActions}>
                <Pressable
                  style={[styles.extraMiniBtn, { backgroundColor: theme.fireSoft }]}
                  onPress={() => void handleAddToTomorrowExtra()}
                >
                  <Text style={{ color: theme.fire, fontSize: 12, fontWeight: '700' }}>
                    + 明日额外
                  </Text>
                </Pressable>
                <Pressable hitSlop={8} onPress={() => void handleToggleNotebook()}>
                  <LineIcon
                    name="star"
                    size={21}
                    filled={inNotebook}
                    color={inNotebook ? theme.swipeStar : theme.textTertiary}
                  />
                </Pressable>
              </View>
            </View>

            <View style={styles.phoneticBar}>
              <Pressable
                style={[styles.phoneticChip, { backgroundColor: theme.sunken, flexDirection: 'row', alignItems: 'center', gap: 5 }]}
                onPress={() => void audioService.speakWord(entry.word, 'us', 1.0)}
              >
                <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '500' }}>
                  美 /{entry.phoneticUs ?? ''}/
                </Text>
                <LineIcon name="volume-2" size={13} color={theme.accent} />
              </Pressable>
              <Pressable
                style={[styles.phoneticChip, { backgroundColor: theme.sunken, flexDirection: 'row', alignItems: 'center', gap: 5 }]}
                onPress={() => void audioService.speakWord(entry.word, 'uk', 1.0)}
              >
                <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '500' }}>
                  英 /{entry.phoneticUk ?? entry.phoneticUs ?? ''}/
                </Text>
                <LineIcon name="volume-2" size={13} color={theme.accent} />
              </Pressable>
            </View>

            <View style={styles.headMeaningRow}>
              <Text style={[styles.headMeaning, { color: theme.textPrimary }]} numberOfLines={2}>
                {briefMeaning}
              </Text>
              <Pressable
                hitSlop={8}
                onPress={() => {
                  setEditDraft(briefMeaning);
                  setEditModalOpen(true);
                }}
              >
                <LineIcon name="edit-3" size={16} color={theme.textSecondary} />
              </Pressable>
            </View>
          </View>

          {/* 一级栏：词典 | 妙记 | 纠音 */}
          <View style={[styles.primaryTabs, { borderBottomColor: theme.divider, backgroundColor: theme.bg }]}>
            {(
              [
                { key: 'dict', label: '词典' },
                { key: 'mnemonic', label: '妙记' },
                { key: 'pronounce', label: '纠音' },
              ] as const
            ).map((t) => {
              const active = primaryTab === t.key;
              return (
                <Pressable
                  key={t.key}
                  style={[
                    styles.primaryTabBtn,
                    active && { borderBottomWidth: 2.5, borderBottomColor: theme.accent },
                  ]}
                  onPress={() => setPrimaryTab(t.key)}
                >
                  <Text
                    style={{
                      color: active ? theme.textPrimary : theme.textSecondary,
                      fontWeight: active ? '700' : '500',
                      fontSize: 15,
                    }}
                  >
                    {t.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* ===== Tab 1：词典 ===== */}
          {primaryTab === 'dict' ? (
            <View style={styles.flexOne}>
              {/* 二级胶囊栏（外层 View flexGrow: 0 + 充足高度，彻底根治文字下半截被切！） */}
              <View style={[styles.pillBarOuter, { borderBottomColor: theme.divider }]}>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.pillBar}
                >
                  {(
                    [
                      { key: 'default', label: '默认' },
                      { key: 'ai', label: 'AI' },
                      { key: 'ecdict', label: 'ECDICT' },
                      { key: 'wordnet', label: 'WordNet' },
                      { key: 'wiktionary', label: 'Wiktionary' },
                    ] as const
                  ).map((pill) => {
                    const active = sourcePill === pill.key;
                    return (
                      <Pressable
                        key={pill.key}
                        style={[
                          styles.sourcePill,
                          {
                            backgroundColor: active ? theme.accentSoft : theme.sunken,
                            borderColor: active ? theme.accent : 'transparent',
                          },
                        ]}
                        onPress={() => setSourcePill(pill.key)}
                      >
                        <Text
                          style={[
                            styles.sourcePillText,
                            {
                              color: active ? theme.accent : theme.textSecondary,
                              fontWeight: active ? '700' : '500',
                            },
                          ]}
                        >
                          {pill.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>

              <ScrollView contentContainerStyle={styles.contentScroll}>
                {sourcePill === 'default' && (
                  <Animated.View entering={FadeIn.duration(150)} style={{ gap: 12 }}>
                    <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                      <Text style={[styles.dictSourceHeader, { color: theme.accent }]}>
                        核心高频简明释义
                      </Text>
                      {entry.meanings.length > 0 ? (
                        entry.meanings.map((m, idx) => (
                          <Text key={idx} style={[styles.defLine, { color: theme.textPrimary }]}>
                            {m.pos ? (
                              <Text style={{ color: theme.accent, fontWeight: '700' }}>{m.pos} </Text>
                            ) : null}
                            {m.zh}
                          </Text>
                        ))
                      ) : (
                        <Text style={{ color: theme.textSecondary }}>暂无简明释义</Text>
                      )}
                    </View>

                    <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                      <Text style={[styles.dictSourceHeader, { color: theme.accent }]}>
                        WordNet (Princeton) · 权威英英释义
                      </Text>
                      {entry.englishDefs.length > 0 ? (
                        entry.englishDefs.slice(0, 5).map((def, idx) => (
                          <View key={idx} style={[styles.defBlock, { borderBottomColor: theme.divider }]}>
                            <Text style={[styles.defLine, { color: theme.textPrimary }]}>
                              {idx + 1}. {def.pos ? `[${def.pos}] ` : ''}
                              {def.text}
                            </Text>
                            {def.example && (
                              <View style={styles.exampleRow}>
                                <Text style={[styles.exampleText, { color: theme.textSecondary }]}>
                                  “{def.example}”
                                </Text>
                                <Pressable
                                  hitSlop={8}
                                  onPress={() =>
                                    void handleCollectSnippet('sentence', 'WordNet 例句', def.example ?? '')
                                  }
                                >
                                  <LineIcon
                                    name="star"
                                    size={15}
                                    filled={isFavorited(currentWordId, def.example)}
                                    color={isFavorited(currentWordId, def.example) ? theme.swipeStar : theme.textTertiary}
                                  />
                                </Pressable>
                              </View>
                            )}
                          </View>
                        ))
                      ) : (
                        <Text style={{ color: theme.textSecondary }}>当前离线词条暂无英英释义，联网后自动补全。</Text>
                      )}
                    </View>

                    {entry.examples.length > 0 && (
                      <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                        <Text style={[styles.dictSourceHeader, { color: theme.accent }]}>
                          权威双语例句
                        </Text>
                        {entry.examples.slice(0, 4).map((ex, idx) => (
                          <View key={idx} style={[styles.defBlock, { borderBottomColor: theme.divider }]}>
                            <View style={styles.exampleRow}>
                              <Text style={[styles.defLine, { color: theme.textPrimary, flex: 1 }]}>
                                {ex.en}
                              </Text>
                              <Pressable
                                hitSlop={8}
                                onPress={() =>
                                  void handleCollectSnippet('sentence', '双语例句卡', ex.en, ex.zh ?? undefined)
                                }
                              >
                                <LineIcon
                                  name="star"
                                  size={15}
                                  filled={isFavorited(currentWordId, ex.en)}
                                  color={isFavorited(currentWordId, ex.en) ? theme.swipeStar : theme.textTertiary}
                                />
                              </Pressable>
                            </View>
                            {ex.zh ? (
                              <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4 }}>
                                {ex.zh}
                              </Text>
                            ) : null}
                          </View>
                        ))}
                      </View>
                    )}
                  </Animated.View>
                )}

                {sourcePill === 'ai' && wordObj && (
                  <Animated.View entering={FadeIn.duration(150)} style={{ gap: 12 }}>
                    <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                      <Text style={[styles.dictSourceHeader, { color: theme.accent }]}>
                        AI 深度解析维度
                      </Text>
                      <View style={styles.aiTagGrid}>
                        {AI_QUICK_TAGS.map((tag) => {
                          const active = selectedAiTag === tag;
                          return (
                            <Pressable
                              key={tag}
                              style={[
                                styles.aiTagChip,
                                { backgroundColor: active ? theme.accent : theme.sunken },
                              ]}
                              onPress={() => setSelectedAiTag(tag)}
                            >
                              <Text
                                style={{
                                  color: active ? theme.onAccent : theme.textPrimary,
                                  fontSize: 12,
                                  fontWeight: '600',
                                }}
                              >
                                {tag}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>

                    <UniversalAiWordCard
                      word={wordObj}
                      profile={DEFAULT_PROFILE}
                      contextSentence={`重点展开维度：${selectedAiTag}`}
                      compact
                    />
                  </Animated.View>
                )}

                {sourcePill === 'ecdict' && (
                  <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                    <Text style={[styles.dictSourceHeader, { color: theme.accent }]}>
                      ECDICT（开源英汉词典）
                    </Text>
                    {entry.examTags.length > 0 && (
                      <View style={styles.tagRow}>
                        {entry.examTags.map((t) => (
                          <View key={t} style={[styles.examBadge, { backgroundColor: theme.sunken }]}>
                            <Text style={{ color: theme.textSecondary, fontSize: 11 }}>{t}</Text>
                          </View>
                        ))}
                      </View>
                    )}
                    {entry.meanings.map((m, i) => (
                      <Text key={i} style={[styles.defLine, { color: theme.textPrimary }]}>
                        {m.pos} {m.zh}
                      </Text>
                    ))}
                    {entry.forms.length > 0 && (
                      <View style={{ marginTop: 12 }}>
                        <Text style={{ color: theme.textSecondary, fontSize: 12, marginBottom: 4 }}>
                          词形变化
                        </Text>
                        <Text style={{ color: theme.textPrimary, fontSize: 13 }}>
                          {entry.forms.map((f) => `${f.label}: ${f.value}`).join('  ·  ')}
                        </Text>
                      </View>
                    )}
                  </View>
                )}

                {sourcePill === 'wordnet' && (
                  <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                    <Text style={[styles.dictSourceHeader, { color: theme.accent }]}>
                      WordNet (Princeton University)
                    </Text>
                    {entry.englishDefs.length > 0 ? (
                      entry.englishDefs.map((def, i) => (
                        <View key={i} style={[styles.defBlock, { borderBottomColor: theme.divider }]}>
                          <Text style={[styles.defLine, { color: theme.textPrimary }]}>
                            {i + 1}. {def.pos ? `(${def.pos}) ` : ''}
                            {def.text}
                          </Text>
                          {def.example && (
                            <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4 }}>
                              例：{def.example}
                            </Text>
                          )}
                        </View>
                      ))
                    ) : (
                      <Text style={{ color: theme.textSecondary }}>暂无 WordNet 英文释义</Text>
                    )}
                  </View>
                )}

                {sourcePill === 'wiktionary' && (
                  <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                    <Text style={[styles.dictSourceHeader, { color: theme.accent }]}>
                      Wiktionary（词源与高频短语搭配）
                    </Text>
                    {(entry.rootAffix || entry.etymology) && (
                      <Text style={[styles.defLine, { color: theme.textPrimary, marginBottom: 8 }]}>
                        词源：{entry.rootAffix ?? entry.etymology}
                      </Text>
                    )}
                    {entry.phrases.length > 0 ? (
                      entry.phrases.slice(0, 10).map((p, i) => (
                        <View key={i} style={[styles.defBlock, { borderBottomColor: theme.divider }]}>
                          <Text style={{ color: theme.accent, fontWeight: '600', fontSize: 14 }}>
                            {p.en}
                          </Text>
                          <Text style={{ color: theme.textSecondary, fontSize: 13, marginTop: 2 }}>
                            {p.zh}
                          </Text>
                        </View>
                      ))
                    ) : (
                      <Text style={{ color: theme.textSecondary }}>
                        暂无扩展短语，可在 [AI] 栏点击「搭配」即时生成。
                      </Text>
                    )}
                  </View>
                )}
              </ScrollView>
            </View>
          ) : primaryTab === 'mnemonic' ? (
            /* ===== Tab 2：妙记（由统一 AI 自动回答！） ===== */
            <ScrollView contentContainerStyle={styles.contentScroll}>
              <Animated.View entering={FadeIn.duration(160)} style={{ gap: 12 }}>
                <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                  <View style={styles.mnemonicHeaderRow}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <LineIcon name="feather" size={15} color={theme.accent} />
                      <Text style={[styles.dictSourceHeader, { color: theme.accent, marginBottom: 0 }]}>
                        AI 智能妙记 · {entry.word}
                      </Text>
                    </View>
                    {aiConfigured && (
                      <Pressable
                        disabled={mnemonicLoading}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
                        onPress={() => void generateAiMnemonic(true)}
                      >
                        <LineIcon name="refresh-cw" size={13} color={theme.accent} />
                        <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>
                          {mnemonicLoading ? '生成中…' : '换个脑洞'}
                        </Text>
                      </Pressable>
                    )}
                  </View>

                  {!aiConfigured ? (
                    <View style={{ marginTop: 12 }}>
                      {entry.rootAffix ? (
                        <Text style={[styles.defLine, { color: theme.textPrimary, marginBottom: 10 }]}>
                          基础词根：{entry.rootAffix}
                        </Text>
                      ) : null}
                      <Text style={{ color: theme.textSecondary, fontSize: 13, lineHeight: 20 }}>
                        配置一次 API Key 后，点开「妙记」会自动由 AI 为你拆解词根、谐音联想与串记口诀。
                      </Text>
                      <Pressable
                        style={[styles.primaryBtn, { backgroundColor: theme.accent, flexDirection: 'row', justifyContent: 'center', gap: 4 }]}
                        onPress={() => router.push('/settings')}
                      >
                        <Text style={{ color: theme.onAccent, fontWeight: '700' }}>
                          前往「统一 AI 接口中心」一键开启
                        </Text>
                        <LineIcon name="chevron-right" size={15} color={theme.onAccent} />
                      </Pressable>
                    </View>
                  ) : mnemonicLoading ? (
                    <View style={{ paddingVertical: 28, alignItems: 'center' }}>
                      <ActivityIndicator color={theme.accent} />
                      <Text style={{ color: theme.textSecondary, fontSize: 13, marginTop: 10 }}>
                        AI 正在为 “{entry.word}” 构思词根与秒记口诀…
                      </Text>
                    </View>
                  ) : mnemonicError ? (
                    <View style={{ marginTop: 12 }}>
                      <Text style={{ color: theme.danger, fontSize: 13, lineHeight: 19 }}>
                        {mnemonicError}
                      </Text>
                      <Pressable
                        style={[styles.primaryBtn, { backgroundColor: theme.accent }]}
                        onPress={() => void generateAiMnemonic(true)}
                      >
                        <Text style={{ color: theme.onAccent, fontWeight: '700' }}>重试生成</Text>
                      </Pressable>
                    </View>
                  ) : aiMnemonic ? (
                    <View style={{ marginTop: 14, gap: 12 }}>
                      <View style={[styles.mnemonicSubBox, { backgroundColor: theme.sunken }]}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                          <LineIcon name="layers" size={13} color={theme.accent} />
                          <Text style={[styles.mnemonicSubLabel, { color: theme.accent, marginBottom: 0 }]}>
                            结构 / 词根拆解
                          </Text>
                        </View>
                        <Text style={[styles.defLine, { color: theme.textPrimary }]}>
                          {aiMnemonic.structure}
                        </Text>
                      </View>

                      <View style={[styles.mnemonicSubBox, { backgroundColor: theme.highlightYellow }]}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                          <LineIcon name="zap" size={13} color={theme.highlightYellowText} />
                          <Text style={[styles.mnemonicSubLabel, { color: theme.highlightYellowText, marginBottom: 0 }]}>
                            一秒记住（联想 / 谐音口诀）
                          </Text>
                        </View>
                        <Text style={[styles.defLine, { color: theme.highlightYellowText, fontWeight: '600' }]}>
                          {aiMnemonic.vividHook}
                        </Text>
                      </View>

                      <View style={[styles.mnemonicSubBox, { backgroundColor: theme.sunken }]}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                          <LineIcon name="link" size={13} color={theme.accent} />
                          <Text style={[styles.mnemonicSubLabel, { color: theme.accent, marginBottom: 0 }]}>
                            同族与易混串记
                          </Text>
                        </View>
                        <Text style={[styles.defLine, { color: theme.textPrimary }]}>
                          {aiMnemonic.confusables}
                        </Text>
                      </View>

                      {aiMnemonic.sampleEn.length > 0 && (
                        <View style={[styles.mnemonicSubBox, { backgroundColor: theme.accentSoft }]}>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                            <LineIcon name="message-square" size={13} color={theme.accent} />
                            <Text style={[styles.mnemonicSubLabel, { color: theme.accent, marginBottom: 0 }]}>
                              助记金句
                            </Text>
                          </View>
                          <Text style={[styles.defLine, { color: theme.textPrimary }]}>
                            {aiMnemonic.sampleEn}
                          </Text>
                          {aiMnemonic.sampleZh.length > 0 && (
                            <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4 }}>
                              {aiMnemonic.sampleZh}
                            </Text>
                          )}
                        </View>
                      )}

                      <Pressable
                        style={[
                          styles.primaryBtn,
                          {
                            backgroundColor: theme.accentSoft,
                            borderWidth: 1,
                            borderColor: theme.accent,
                            flexDirection: 'row',
                            justifyContent: 'center',
                            gap: 6,
                          },
                        ]}
                        onPress={() =>
                          void handleCollectSnippet(
                            'mnemonic',
                            'AI 妙记',
                            `【拆解】${aiMnemonic.structure}\n【口诀】${aiMnemonic.vividHook}\n【串记】${aiMnemonic.confusables}`
                          )
                        }
                      >
                        <LineIcon name="star" size={15} color={theme.accent} />
                        <Text style={{ color: theme.accent, fontWeight: '700' }}>
                          收藏这条 AI 妙记
                        </Text>
                      </Pressable>
                    </View>
                  ) : null}
                </View>

                {/* 已收藏的本词妙记 + 可折叠个人补充笔记 */}
                {wordFavorites.map((fav) => (
                  <View
                    key={fav.id}
                    style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
                  >
                    <View style={styles.favRowHeader}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                        <LineIcon name="bookmark" size={13} color={theme.accent} />
                        <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 13 }}>
                          {fav.title}
                        </Text>
                      </View>
                      <Pressable onPress={() => void removeFavorite(fav.id)}>
                        <Text style={{ color: theme.danger, fontSize: 12 }}>删除</Text>
                      </Pressable>
                    </View>
                    <Text style={[styles.defLine, { color: theme.textPrimary }]}>{fav.content}</Text>
                  </View>
                ))}

                {!showCustomNoteBox ? (
                  <Pressable
                    style={{ alignSelf: 'center', paddingVertical: 8 }}
                    onPress={() => setShowCustomNoteBox(true)}
                  >
                    <Text style={{ color: theme.textTertiary, fontSize: 12 }}>
                      + 补充一条我自己的助记笔记
                    </Text>
                  </Pressable>
                ) : (
                  <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                    <TextInput
                      value={newMnemonicDraft}
                      onChangeText={setNewMnemonicDraft}
                      multiline
                      placeholder={`补充你对 ${entry.word} 的私人记忆点…`}
                      placeholderTextColor={theme.textTertiary}
                      style={[
                        styles.mnemonicInput,
                        { backgroundColor: theme.sunken, color: theme.textPrimary, borderColor: theme.cardBorder },
                      ]}
                    />
                    <Pressable
                      style={[styles.primaryBtn, { backgroundColor: theme.accent }]}
                      onPress={() => void handleSaveCustomMnemonic()}
                    >
                      <Text style={{ color: theme.onAccent, fontWeight: '700' }}>保存个人笔记</Text>
                    </Pressable>
                  </View>
                )}
              </Animated.View>
            </ScrollView>
          ) : (
            /* ===== Tab 3：纠音（同音量真·变速滑块 + 对讲机式口语对话） ===== */
            <ScrollView contentContainerStyle={styles.contentScroll}>
              <Animated.View entering={FadeIn.duration(160)} style={{ gap: 14 }}>
                <View style={[styles.sectionCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
                  <Text style={[styles.dictSourceHeader, { color: theme.accent }]}>
                    标准真人原声与无级变速跟读
                  </Text>
                  <Text style={[styles.pronounceWord, { color: theme.textPrimary }]}>{entry.word}</Text>
                  <Text style={{ color: theme.textSecondary, textAlign: 'center', marginTop: 6, fontSize: 14 }}>
                    {pronounceAccent === 'uk'
                      ? `英 /${entry.phoneticUk ?? entry.phoneticUs ?? ''}/`
                      : `美 /${entry.phoneticUs ?? ''}/`}
                  </Text>

                  {entry.syllables.length > 0 && (
                    <Text style={{ color: theme.accent, textAlign: 'center', marginTop: 8, fontSize: 15, fontWeight: '600' }}>
                      音节拆分：{entry.syllables.join(' · ')}
                    </Text>
                  )}

                  <View style={styles.pronounceBtns}>
                    <Pressable
                      style={[
                        styles.pronounceBtn,
                        {
                          backgroundColor: pronounceAccent === 'us' ? theme.accent : theme.sunken,
                          flexDirection: 'row',
                          justifyContent: 'center',
                          gap: 6,
                        },
                      ]}
                      onPress={() => {
                        setPronounceAccent('us');
                        void audioService.speakWord(entry.word, 'us', 1.0);
                      }}
                    >
                      <LineIcon
                        name="volume-2"
                        size={15}
                        color={pronounceAccent === 'us' ? theme.onAccent : theme.textPrimary}
                      />
                      <Text
                        style={{
                          color: pronounceAccent === 'us' ? theme.onAccent : theme.textPrimary,
                          fontWeight: '700',
                        }}
                      >
                        美音原声 (1.0x)
                      </Text>
                    </Pressable>
                    <Pressable
                      style={[
                        styles.pronounceBtn,
                        {
                          backgroundColor: pronounceAccent === 'uk' ? theme.accent : theme.sunken,
                          flexDirection: 'row',
                          justifyContent: 'center',
                          gap: 6,
                        },
                      ]}
                      onPress={() => {
                        setPronounceAccent('uk');
                        void audioService.speakWord(entry.word, 'uk', 1.0);
                      }}
                    >
                      <LineIcon
                        name="volume-2"
                        size={15}
                        color={pronounceAccent === 'uk' ? theme.onAccent : theme.textPrimary}
                      />
                      <Text
                        style={{
                          color: pronounceAccent === 'uk' ? theme.onAccent : theme.textPrimary,
                          fontWeight: '700',
                        }}
                      >
                        英音原声 (1.0x)
                      </Text>
                    </Pressable>
                  </View>

                  {/* 无级拖动倍速滑块（与上方原声共用同一份真人 MP3，100% 音量恒定 + 保调真变速！） */}
                  <PlaybackSpeedSlider
                    rate={playbackRate}
                    accentColor={theme.accent}
                    trackBg={theme.sunken}
                    textColor={theme.textPrimary}
                    subColor={theme.textSecondary}
                    onChange={(nextRate) => {
                      setPlaybackRate(nextRate);
                      audioService.setActivePlaybackRate(nextRate);
                    }}
                    onRelease={(finalRate) => {
                      void audioService.speakWord(entry.word, pronounceAccent, finalRate);
                    }}
                  />

                  <Pressable
                    style={({ pressed }) => [
                      styles.slowBtn,
                      {
                        backgroundColor: theme.accentSoft,
                        borderColor: theme.accent,
                        opacity: pressed ? 0.82 : 1,
                        flexDirection: 'row',
                        justifyContent: 'center',
                        gap: 6,
                      },
                    ]}
                    onPress={() =>
                      void audioService.speakWord(entry.word, pronounceAccent, playbackRate)
                    }
                  >
                    <LineIcon name="play" size={14} color={theme.accent} />
                    <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 14 }}>
                      按 {playbackRate.toFixed(2).replace(/0$/, '')}x 倍速播放{pronounceAccent === 'uk' ? '英音' : '美音'}原声
                    </Text>
                  </Pressable>
                </View>

                {/* 方案 A · 对讲机式口语对话与纠音 */}
                <WalkieTalkieCoachPanel
                  focusWord={entry.word}
                  focusMeaning={briefMeaning}
                />
              </Animated.View>
            </ScrollView>
          )}
        </Animated.View>
      )}

      {/* 自定义释义弹窗 */}
      <Modal
        visible={editModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setEditModalOpen(false)}
      >
        <Pressable style={styles.centerOverlay} onPress={() => setEditModalOpen(false)}>
          <Pressable
            style={[styles.dialogCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
            onPress={() => undefined}
          >
            <Text style={{ color: theme.textPrimary, fontSize: 16, fontWeight: '700', marginBottom: 10 }}>
              编辑释义 · {activeWord}
            </Text>
            <TextInput
              value={editDraft}
              onChangeText={setEditDraft}
              multiline
              style={[
                styles.mnemonicInput,
                { backgroundColor: theme.sunken, color: theme.textPrimary, borderColor: theme.cardBorder },
              ]}
            />
            <View style={styles.dialogRow}>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.sunken }]}
                onPress={() => setEditModalOpen(false)}
              >
                <Text style={{ color: theme.textSecondary }}>取消</Text>
              </Pressable>
              <Pressable
                style={[styles.dialogBtn, { backgroundColor: theme.accent }]}
                onPress={() => {
                  if (currentWordId) {
                    void setCustomMeaning(currentWordId, editDraft);
                  }
                  setEditModalOpen(false);
                }}
              >
                <Text style={{ color: theme.onAccent, fontWeight: '700' }}>保存</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  flexOne: { flex: 1 },
  searchBarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    gap: 12,
  },
  searchInputBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.pill,
    borderWidth: 1,
    paddingHorizontal: 14,
    height: 42,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 0,
  },
  cancelText: { fontSize: 15, fontWeight: '600' },
  suggestionScroll: {
    paddingHorizontal: spacing.md,
    paddingBottom: 32,
  },
  suggestionCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  suggestionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 12,
  },
  suggestionLeft: {
    flexDirection: 'row',
    alignItems: 'baseline',
    flexShrink: 0,
  },
  suggestionWord: {
    fontSize: 16,
    fontWeight: '600',
  },
  suggestionMeaning: {
    flex: 1,
    fontSize: 13,
    textAlign: 'right',
  },
  directLookupRow: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    alignItems: 'center',
  },
  emptySearchWrap: {
    paddingTop: 12,
    gap: 22,
  },
  historyBlock: {
    gap: 10,
  },
  historyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  historyTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  historyChip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  headCard: {
    paddingHorizontal: spacing.lg,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  extraMiniBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  headWord: { fontSize: 25, fontWeight: '700', letterSpacing: -0.3 },
  phoneticBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 8,
  },
  phoneticChip: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  headMeaningRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
    gap: 10,
  },
  headMeaning: { fontSize: 15, lineHeight: 21, flex: 1, fontWeight: '500' },
  primaryTabs: {
    flexDirection: 'row',
    paddingHorizontal: spacing.lg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 32,
  },
  primaryTabBtn: {
    paddingVertical: 12,
  },
  pillBarOuter: {
    flexGrow: 0,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pillBar: {
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    gap: 8,
    alignItems: 'center',
  },
  sourcePill: {
    minHeight: 34,
    paddingHorizontal: 15,
    paddingVertical: 7,
    borderRadius: radius.pill,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sourcePillText: {
    fontSize: 13,
    lineHeight: 18,
    includeFontPadding: false,
  },
  contentScroll: {
    padding: spacing.md,
    paddingBottom: 44,
    gap: 12,
  },
  sectionCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
  },
  dictSourceHeader: {
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 10,
  },
  mnemonicHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  mnemonicSubBox: {
    padding: 12,
    borderRadius: radius.md,
  },
  mnemonicSubLabel: {
    fontSize: 12,
    fontWeight: '700',
    marginBottom: 4,
  },
  defBlock: {
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  defLine: {
    fontSize: 14,
    lineHeight: 22,
  },
  exampleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    marginTop: 4,
  },
  exampleText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
    fontStyle: 'italic',
  },
  aiTagGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  aiTagChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.sm,
  },
  tagRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 10,
  },
  examBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.sm,
  },
  mnemonicInput: {
    minHeight: 84,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    fontSize: 14,
    textAlignVertical: 'top',
  },
  primaryBtn: {
    marginTop: 12,
    paddingVertical: 12,
    borderRadius: radius.pill,
    alignItems: 'center',
  },
  favRowHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  pronounceWord: {
    fontSize: 28,
    fontWeight: '700',
    textAlign: 'center',
    marginTop: 6,
  },
  pronounceBtns: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 16,
  },
  pronounceBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: radius.md,
    alignItems: 'center',
  },
  sliderBlock: {
    marginTop: 18,
  },
  sliderLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  rateBadge: {
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: radius.pill,
  },
  rateBadgeText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  sliderTouchArea: {
    height: 36,
    justifyContent: 'center',
    position: 'relative',
  },
  sliderTrack: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  sliderFill: {
    height: '100%',
    borderRadius: 3,
  },
  sliderThumb: {
    position: 'absolute',
    top: 6,
    marginLeft: -12,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: '#FFFFFF',
    borderWidth: 2.5,
  },
  tickRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 8,
    gap: 6,
  },
  tickChip: {
    flex: 1,
    paddingVertical: 6,
    borderRadius: radius.pill,
    alignItems: 'center',
  },
  slowBtn: {
    marginTop: 14,
    paddingVertical: 12,
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: 'center',
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  centerOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  dialogCard: {
    width: '100%',
    maxWidth: 400,
    borderRadius: radius.lg,
    padding: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dialogRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 12,
  },
  dialogBtn: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: radius.md,
  },
});
