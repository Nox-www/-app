/**
 * src/features/ext-miraa-studio/MiraaReaderScreen.tsx
 * --------------------------------------------------------
 * Miraa 沉浸式精听阅读器（全软件统一「日系文具感 · 米白薄荷绿」）：
 *   - 顶栏：线条返回键 | 文件标题 | 右上从右往左第 2 个「双语字幕开关」（真正可开关，无译文时自动调用统一 AI 批量翻译并落库！）| 设置键
 *   - 正文流：大字号、宽行距、大量留白的大圆角卡片段落，无重阴影；
 *            重点词汇以「淡黄圆角色块」高亮，当前朗读词以「淡绿/薄荷圆角色块」高亮；
 *            原生支持日文假名注音（漢字[かんじ] 或 漢字(かんじ)）ruby 排版
 *   - 三段式点词交互：
 *       ① 短按第 1 下：薄荷色块柔和选中，不打断播放
 *       ② 短按第 2 下同一词：播放态精准跳播；静默态单独发音并轻浮简明释义
 *       ③ 长按任意词：弹出双主题查词抽屉 + 一键连原句加入明日额外单词
 *   - 底部胶囊形悬浮播放控制栏（极简线条图标，无重阴影）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { VideoView } from 'expo-video';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type {
  SubtitleCue,
  UserProficiencyProfile,
  Word,
  WordTimingToken,
} from '@core/contracts/types';
import {
  addExtraWordForDate,
  listAllWordProgress,
  tomorrowKey,
  wordIdForSpelling,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import { SlotRenderer } from '@core/plugin-system/SlotRenderer';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { radius } from '@core/theme/theme';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';
import {
  DEFAULT_USER_PROFILE,
  buildUserProficiencyProfile,
  formatPhonetic,
} from '@features/core-study';
import {
  describeAiError,
  getAiClient,
  isAiConfigured,
  useAiCoachSettingsStore,
} from '@features/ext-ai-coach';
import {
  DictionaryPanel,
  entryToWordObject,
  lookupDictionaryEntry,
  type DictEntry,
} from '@features/ext-dictionary';

import { getMiraaPalette, type MiraaPalette } from './MiraaStudioScreen';
import { formatMs, normalizeTokenWord, tokenizeWithSpans } from './textUtils';
import type { EchoStep } from './types';
import type { MiraaStudioController } from './useMiraaStudio';

const RATE_OPTIONS = [0.75, 1, 1.25, 1.5] as const;
const ECHO_STEPS = ['① 听原声', '② 看解析', '③ 模仿录音', '④ 对比回放'] as const;
const BRIEF_BAR_MS = 4500;

/** 常见高频学术/进阶重点词集合（自动呈现淡黄圆角色块，同时叠加用户生词本词汇） */
const KEY_ACADEMIC_WORDS = new Set([
  'vital',
  'sustainable',
  'pragmatic',
  'perspective',
  'prioritizing',
  'prioritize',
  'essential',
  'eliminating',
  'eliminate',
  'trivial',
  'distractions',
  'distraction',
  'balanced',
  'routine',
  'management',
  'template',
  'solution',
  'progress',
  'argue',
  'endlessly',
  'ephemeral',
  'resilient',
  'ubiquitous',
  'significant',
  'substantial',
  'consequence',
  'phenomenon',
  'inevitable',
  'strategy',
  'efficient',
]);

export interface MiraaReaderScreenProps {
  studio: MiraaStudioController;
  onOpenSettings: () => void;
  onAttachText: () => void;
}

interface SelectedRef {
  cueIndex: number;
  tokenIndex: number;
}

interface BriefBar {
  word: string;
  phonetic: string | null;
  text: string;
  loading: boolean;
}

interface WordDrawer {
  word: string;
  cue: SubtitleCue;
  entry: DictEntry | null;
  loading: boolean;
  adding: boolean;
  added: boolean;
}

interface RubyPart {
  base: string;
  reading?: string;
}

/** 解析日文假名注音，如 `毎朝[まいあさ]` 或 `新鮮(しんせん)` */
const RUBY_REGEX = /([\u3400-\u9fff々〆ヵヶ]+)[\[（(]([\u3040-\u30ffー]+)[\]）)]/g;

function parseRubyParts(text: string): RubyPart[] | null {
  RUBY_REGEX.lastIndex = 0;
  if (!RUBY_REGEX.test(text)) return null;
  RUBY_REGEX.lastIndex = 0;
  const parts: RubyPart[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null = RUBY_REGEX.exec(text);
  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push({ base: text.slice(lastIndex, match.index) });
    }
    parts.push({ base: match[1], reading: match[2] });
    lastIndex = match.index + match[0].length;
    match = RUBY_REGEX.exec(text);
  }
  if (lastIndex < text.length) {
    parts.push({ base: text.slice(lastIndex) });
  }
  return parts;
}

// ==========================================================
// WordToken：支持淡黄重点词高亮、淡绿朗读高亮、日文假名注音
// ==========================================================

interface WordTokenProps {
  cueIndex: number;
  tokenIndex: number;
  text: string;
  isWord: boolean;
  isKeyWord: boolean;
  selected: boolean;
  active: boolean;
  pal: MiraaPalette;
  onPress: (cueIndex: number, tokenIndex: number) => void;
  onLongPress: (cueIndex: number, tokenIndex: number) => void;
}

const WordToken = React.memo(
  function WordToken(props: WordTokenProps) {
    const {
      cueIndex,
      tokenIndex,
      text,
      isWord,
      isKeyWord,
      selected,
      active,
      pal,
      onPress,
      onLongPress,
    } = props;

    const rubyParts = useMemo(() => parseRubyParts(text), [text]);
    const hasRuby = rubyParts !== null;
    const interactive = isWord || hasRuby;

    if (!interactive) {
      return (
        <View style={styles.punctWrap}>
          <Text style={[styles.wordText, { color: pal.textPrimary }]}>{text}</Text>
        </View>
      );
    }

    // 淡黄圆角色块（重点词/注音词）vs 淡薄荷绿圆角色块（当前朗读词/选中词）
    let bgColor = 'transparent';
    let borderColor = 'transparent';
    let textColor = pal.textPrimary;

    if (active) {
      bgColor = pal.accentSoft;
      borderColor = pal.accent;
      textColor = pal.accent;
    } else if (selected) {
      bgColor = pal.limeBtn;
      borderColor = pal.accent;
      textColor = pal.onLime;
    } else if (isKeyWord) {
      bgColor = pal.highlightYellow;
      textColor = pal.highlightYellowText;
    }

    return (
      <Pressable
        hitSlop={3}
        onPress={() => onPress(cueIndex, tokenIndex)}
        onLongPress={() => onLongPress(cueIndex, tokenIndex)}
        style={[
          styles.tokenBox,
          hasRuby && styles.tokenRubyBox,
          {
            backgroundColor: bgColor,
            borderColor,
          },
        ]}
      >
        {hasRuby && rubyParts ? (
          <View style={styles.rubyInlineRow}>
            {rubyParts.map((part, idx) =>
              part.reading ? (
                <View key={idx} style={styles.rubyColumn}>
                  <Text style={[styles.furiganaText, { color: pal.accent }]}>
                    {part.reading}
                  </Text>
                  <Text style={[styles.wordText, styles.rubyBaseText, { color: textColor }]}>
                    {part.base}
                  </Text>
                </View>
              ) : (
                <Text
                  key={idx}
                  style={[styles.wordText, styles.rubyBaseText, { color: textColor }]}
                >
                  {part.base}
                </Text>
              )
            )}
          </View>
        ) : (
          <Text style={[styles.wordText, { color: textColor }]}>{text}</Text>
        )}
      </Pressable>
    );
  },
  (prev, next) =>
    prev.text === next.text &&
    prev.isWord === next.isWord &&
    prev.isKeyWord === next.isKeyWord &&
    prev.selected === next.selected &&
    prev.active === next.active &&
    prev.pal === next.pal &&
    prev.onPress === next.onPress &&
    prev.onLongPress === next.onLongPress
);

// ==========================================================
// CueCard：大圆角轻盈卡片段落（大字号、宽行距、大量留白）
// ==========================================================

interface CueCardProps {
  cue: SubtitleCue;
  cueIndex: number;
  isActiveCue: boolean;
  activeTokenIndex: number;
  selected: SelectedRef | null;
  showTranslation: boolean;
  notebookWordIds: ReadonlySet<string>;
  aiNote: string | undefined;
  pal: MiraaPalette;
  onTokenPress: (cueIndex: number, tokenIndex: number) => void;
  onTokenLongPress: (cueIndex: number, tokenIndex: number) => void;
  onPlayCue: (cueIndex: number) => void;
  onLayoutY: (cueIndex: number, y: number) => void;
}

const CueCard = React.memo(function CueCard(props: CueCardProps) {
  const {
    cue,
    cueIndex,
    isActiveCue,
    activeTokenIndex,
    selected,
    showTranslation,
    notebookWordIds,
    aiNote,
    pal,
    onTokenPress,
    onTokenLongPress,
    onPlayCue,
    onLayoutY,
  } = props;

  const tokens: WordTimingToken[] = useMemo(() => {
    if (cue.wordTokens !== undefined && cue.wordTokens.length > 0) return cue.wordTokens;
    return tokenizeWithSpans(cue.enText).map((span) => span.token);
  }, [cue]);

  return (
    <Pressable
      onLayout={(event) => onLayoutY(cueIndex, event.nativeEvent.layout.y)}
      onPress={() => {
        if (!isActiveCue) onPlayCue(cueIndex);
      }}
      style={[
        styles.cueBlock,
        {
          backgroundColor: isActiveCue ? pal.cardBg : 'transparent',
          borderColor: isActiveCue ? pal.accent : 'transparent',
        },
      ]}
    >
      <View style={styles.wordsFlow}>
        {tokens.map((token, tokenIndex) => {
          const norm = token.normalizedWord;
          const isWord = norm !== undefined;
          const isSel =
            selected !== null &&
            selected.cueIndex === cueIndex &&
            selected.tokenIndex === tokenIndex;
          const isAct = isActiveCue && activeTokenIndex === tokenIndex;
          const isKeyWord =
            (norm !== undefined &&
              (KEY_ACADEMIC_WORDS.has(norm) || notebookWordIds.has(wordIdForSpelling(norm)))) ||
            // 日文句中带假名注音的长汉字词也以柔和淡黄标出重点感
            (token.text.includes('[') && token.text.length >= 6);

          return (
            <WordToken
              key={String(tokenIndex)}
              cueIndex={cueIndex}
              tokenIndex={tokenIndex}
              text={token.text}
              isWord={isWord}
              isKeyWord={isKeyWord}
              selected={isSel}
              active={isAct}
              pal={pal}
              onPress={onTokenPress}
              onLongPress={onTokenLongPress}
            />
          );
        })}
      </View>

      {showTranslation && cue.zhText !== undefined && cue.zhText.length > 0 && (
        <Text style={[styles.zhParagraph, { color: pal.textSecondary }]}>{cue.zhText}</Text>
      )}

      {aiNote ? (
        <View style={[styles.aiNoteBox, { backgroundColor: pal.cardInner, borderColor: pal.divider }]}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
            <LineIcon name="feather" size={13} color={pal.accent} />
            <Text style={{ color: pal.accent, fontSize: 12, fontWeight: '700' }}>
              AI 句子语法与发音连读精讲
            </Text>
          </View>
          <Text style={{ color: pal.textPrimary, fontSize: 13, lineHeight: 21 }}>{aiNote}</Text>
        </View>
      ) : null}
    </Pressable>
  );
});

// ==========================================================
// 底部播放进度拖动条
// ==========================================================

function PlayerScrubBar(props: {
  leftLabel: string;
  rightLabel: string;
  progressRatio: number;
  pal: MiraaPalette;
  onScrubToRatio: (ratio: number) => void;
}) {
  const { leftLabel, rightLabel, progressRatio, pal, onScrubToRatio } = props;
  const widthRef = useRef(240);
  const startRatioRef = useRef(0);
  const [draggingRatio, setDraggingRatio] = useState<number | null>(null);

  const shownRatio = Math.min(1, Math.max(0, draggingRatio ?? progressRatio));

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (evt) => {
          const w = Math.max(1, widthRef.current);
          const r = Math.min(1, Math.max(0, evt.nativeEvent.locationX / w));
          startRatioRef.current = r;
          setDraggingRatio(r);
        },
        onPanResponderMove: (_evt, gs) => {
          const w = Math.max(1, widthRef.current);
          const r = Math.min(1, Math.max(0, startRatioRef.current + gs.dx / w));
          setDraggingRatio(r);
        },
        onPanResponderRelease: (_evt, gs) => {
          const w = Math.max(1, widthRef.current);
          const r = Math.min(1, Math.max(0, startRatioRef.current + gs.dx / w));
          setDraggingRatio(null);
          onScrubToRatio(r);
        },
      }),
    [onScrubToRatio]
  );

  return (
    <View style={styles.scrubRow}>
      <Text style={[styles.timeText, { color: pal.textSecondary }]}>{leftLabel}</Text>
      <View
        style={styles.scrubTouchWrap}
        onLayout={(e) => {
          const w = e.nativeEvent.layout.width;
          if (w > 20) widthRef.current = w;
        }}
        {...panResponder.panHandlers}
      >
        <View style={[styles.scrubTrack, { backgroundColor: pal.cardInner }]}>
          <View
            style={[
              styles.scrubFill,
              { backgroundColor: pal.accent, width: `${shownRatio * 100}%` },
            ]}
          />
        </View>
        <View
          pointerEvents="none"
          style={[
            styles.scrubThumb,
            {
              backgroundColor: pal.cardBg,
              borderColor: pal.accent,
              left: `${shownRatio * 100}%`,
            },
          ]}
        />
      </View>
      <Text style={[styles.timeText, { color: pal.textSecondary, textAlign: 'right' }]}>
        {rightLabel}
      </Text>
    </View>
  );
}

// ==========================================================
// 主阅读精听页
// ==========================================================

export function MiraaReaderScreen({ studio, onOpenSettings, onAttachText }: MiraaReaderScreenProps) {
  const theme = useAppTheme();
  const pal = useMemo(() => getMiraaPalette(theme), [theme]);
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);

  const { episode, prefs, snapshot } = studio;

  const [selected, setSelected] = useState<SelectedRef | null>(null);
  const [brief, setBrief] = useState<BriefBar | null>(null);
  const [drawer, setDrawer] = useState<WordDrawer | null>(null);
  const [deepVisible, setDeepVisible] = useState(false);
  const [profile, setProfile] = useState<UserProficiencyProfile>(DEFAULT_USER_PROFILE);
  const [aiNotes, setAiNotes] = useState<Record<string, string>>({});
  const [explainingCue, setExplainingCue] = useState(false);
  const [translatingBilingual, setTranslatingBilingual] = useState(false);
  const [notebookWordIds, setNotebookWordIds] = useState<Set<string>>(() => new Set());

  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const cueOffsetsRef = useRef<Map<number, number>>(new Map());
  const briefTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const briefRequestRef = useRef(0);
  const drawerRequestRef = useRef(0);

  const isPlaying = snapshot.status === 'playing';
  const listenMode = prefs.mode === 'listen' || isPlaying;

  // 加载用户生词本与模糊词 ID，自动以淡黄圆角色块在正文中高亮
  useEffect(() => {
    void listAllWordProgress()
      .then((rows) => {
        const ids = new Set<string>();
        for (const r of rows) {
          if (
            r.inVocabNotebook ||
            r.colorTag === 'fuzzy_yellow' ||
            r.colorTag === 'unfamiliar_red'
          ) {
            ids.add(r.wordId);
          }
        }
        setNotebookWordIds(ids);
      })
      .catch(() => undefined);
  }, [episode?.id]);

  const latestRef = useRef({
    studio,
    episode,
    prefs,
    selected,
    listeningActive: isPlaying,
    snapshot,
  });
  latestRef.current = {
    studio,
    episode,
    prefs,
    selected,
    listeningActive: isPlaying,
    snapshot,
  };

  // 自动滚动到当前句
  useEffect(() => {
    if (!prefs.autoScroll || !isPlaying) return;
    const y = cueOffsetsRef.current.get(snapshot.activeCueIndex);
    if (y !== undefined) {
      scrollRef.current?.scrollTo({ y: Math.max(0, y - 80), animated: true });
    }
  }, [snapshot.activeCueIndex, isPlaying, prefs.autoScroll]);

  useEffect(() => {
    return () => {
      if (briefTimerRef.current !== null) clearTimeout(briefTimerRef.current);
    };
  }, []);

  const onLayoutY = useCallback((cueIndex: number, y: number) => {
    cueOffsetsRef.current.set(cueIndex, y);
  }, []);

  /**
   * 顶栏右上从右往左第 2 个图标：真正可用的双语字幕开关！
   *   1) 若当前篇目已有中文译文：立即开启 / 关闭双语字幕并弹出明确提示
   *   2) 若当前篇目尚无任何中文译文：自动调用「统一 AI 接口中心」批量生成精准中文译文并落库显示！
   */
  const handleToggleBilingual = useCallback(async () => {
    if (!episode || translatingBilingual) return;
    const hasAnyZh = episode.cues.some((c) => (c.zhText ?? '').trim().length > 0);

    if (hasAnyZh) {
      const nextShow = !prefs.showTranslation;
      studio.updatePrefs({ showTranslation: nextShow });
      studio.showToast(nextShow ? '已开启双语字幕' : '已关闭双语字幕');
      return;
    }

    if (episode.cues.length === 0) {
      studio.toggleTranslation();
      studio.showToast('当前篇目尚未挂载字幕文本');
      return;
    }

    if (!isAiConfigured(aiSettings)) {
      const nextShow = !prefs.showTranslation;
      studio.updatePrefs({ showTranslation: nextShow });
      studio.showToast('本篇不含内置中文译文，前往设置配置 AI 可一键自动翻译');
      return;
    }

    setTranslatingBilingual(true);
    studio.showToast('正在为本篇自动生成双语字幕…');
    try {
      const client = await getAiClient();
      const sourceLines = episode.cues.map((c, i) => `${i + 1}. ${c.enText}`).join('\n');
      const result = await client.chatJson<{ translations?: string[] }>(
        [
          {
            role: 'system',
            content:
              '你是专业语言翻译助手。请将用户输入的多句外语逐句翻译为自然流畅的简体中文。严格只返回 JSON 对象：{"translations":["第1句中文","第2句中文",...]}，数组长度必须与原句条数完全一致。',
          },
          { role: 'user', content: sourceLines },
        ],
        { temperature: 0.3, maxTokens: 1200 }
      );
      const list = Array.isArray(result.translations) ? result.translations : [];
      if (list.length === 0) {
        studio.showToast('AI 未返回有效译文，请稍后重试');
        return;
      }
      const nextCues: SubtitleCue[] = episode.cues.map((c, idx) => ({
        ...c,
        zhText: typeof list[idx] === 'string' && list[idx].trim().length > 0
          ? list[idx].trim()
          : c.zhText,
      }));
      await studio.updateEpisodeCues(nextCues);
      studio.updatePrefs({ showTranslation: true });
      studio.showToast('双语字幕已自动生成并开启');
    } catch (err: unknown) {
      studio.showToast(describeAiError(err));
    } finally {
      setTranslatingBilingual(false);
    }
  }, [aiSettings, episode, prefs.showTranslation, studio, translatingBilingual]);

  const showBriefBar = useCallback((word: string) => {
    const requestId = briefRequestRef.current + 1;
    briefRequestRef.current = requestId;
    if (briefTimerRef.current !== null) clearTimeout(briefTimerRef.current);
    setBrief({ word, phonetic: null, text: '', loading: true });
    briefTimerRef.current = setTimeout(() => {
      if (briefRequestRef.current === requestId) setBrief(null);
    }, BRIEF_BAR_MS);

    void (async () => {
      try {
        const result = await lookupDictionaryEntry(word);
        if (briefRequestRef.current !== requestId) return;
        const entry = result.entry;
        const meaningText = formatConciseMeaningLine(entry.meanings);
        setBrief({
          word,
          phonetic: entry.phoneticUs ?? entry.phoneticUk,
          text: meaningText,
          loading: false,
        });
      } catch {
        if (briefRequestRef.current !== requestId) return;
        setBrief({ word, phonetic: null, text: '长按单词可查看完整词典', loading: false });
      }
    })();
  }, []);

  const openDrawer = useCallback((cueIndex: number, tokenIndex: number) => {
    const state = latestRef.current;
    const ep = state.episode;
    if (ep === null) return;
    const cue = ep.cues[cueIndex];
    if (cue === undefined) return;
    const tokens = cue.wordTokens ?? tokenizeWithSpans(cue.enText).map((span) => span.token);
    const token = tokens[tokenIndex];
    const word = token?.normalizedWord ?? normalizeTokenWord(token?.text ?? '');
    if (word === undefined || word.length === 0) return;

    const requestId = drawerRequestRef.current + 1;
    drawerRequestRef.current = requestId;
    setSelected({ cueIndex, tokenIndex });
    setDrawer({ word, cue, entry: null, loading: true, adding: false, added: false });

    void (async () => {
      try {
        const result = await lookupDictionaryEntry(word);
        if (drawerRequestRef.current === requestId) {
          setDrawer((previous) =>
            previous !== null && previous.word === word
              ? { ...previous, entry: result.entry, loading: false }
              : previous
          );
        }
      } catch {
        if (drawerRequestRef.current === requestId) {
          setDrawer((previous) =>
            previous !== null && previous.word === word ? { ...previous, loading: false } : previous
          );
        }
      }
    })();

    void buildUserProficiencyProfile()
      .then((loaded) => setProfile(loaded))
      .catch(() => undefined);
  }, []);

  const closeDrawer = useCallback(() => {
    drawerRequestRef.current += 1;
    setDrawer(null);
  }, []);

  const onTokenPress = useCallback(
    (cueIndex: number, tokenIndex: number) => {
      const state = latestRef.current;
      const current = state.selected;
      const isSecondTapOnSame =
        current !== null && current.cueIndex === cueIndex && current.tokenIndex === tokenIndex;

      if (!isSecondTapOnSame) {
        setSelected({ cueIndex, tokenIndex });
        return;
      }

      if (state.listeningActive) {
        state.studio.seekToWord(cueIndex, tokenIndex);
        setSelected(null);
        return;
      }

      const ep = state.episode;
      const cue = ep !== null ? ep.cues[cueIndex] : undefined;
      if (cue === undefined) return;
      const tokens = cue.wordTokens ?? tokenizeWithSpans(cue.enText).map((span) => span.token);
      const token = tokens[tokenIndex];
      const word = token?.normalizedWord ?? normalizeTokenWord(token?.text ?? '');
      if (word === undefined || word.length === 0) return;
      void audioService.speakWord(word, state.prefs.accent);
      showBriefBar(word);
    },
    [showBriefBar]
  );

  const onTokenLongPress = useCallback(
    (cueIndex: number, tokenIndex: number) => {
      openDrawer(cueIndex, tokenIndex);
    },
    [openDrawer]
  );

  const onPlayCue = useCallback((cueIndex: number) => {
    setSelected(null);
    if (latestRef.current.prefs.mode !== 'listen') {
      latestRef.current.studio.setMode('listen');
    }
    latestRef.current.studio.seekToCue(cueIndex);
  }, []);

  const handlePlayToggle = useCallback(() => {
    if (prefs.mode !== 'listen') {
      studio.setMode('listen');
    }
    studio.togglePlay();
  }, [prefs.mode, studio]);

  const cycleRate = useCallback(() => {
    const idx = RATE_OPTIONS.indexOf(prefs.rate as (typeof RATE_OPTIONS)[number]);
    const next = RATE_OPTIONS[(idx + 1) % RATE_OPTIONS.length];
    studio.setRate(next);
    studio.showToast(`播放倍速：${next}x`);
  }, [prefs.rate, studio]);

  const handleExplainCurrentCue = useCallback(async () => {
    if (!episode || episode.cues.length === 0 || explainingCue) return;
    const activeCue =
      episode.cues[Math.max(0, Math.min(snapshot.activeCueIndex, episode.cues.length - 1))];
    if (!activeCue) return;
    if (aiNotes[activeCue.id]) {
      studio.showToast('当前句已生成 AI 精讲（见句末卡片）');
      return;
    }
    setExplainingCue(true);
    try {
      const client = await getAiClient();
      const note = await client.chat(
        [
          {
            role: 'system',
            content:
              '你是 Miraa 精听语言教练。请用 3 行精炼中文解析这句话：1) 中文直译与地道译；2) 核心短语/语法结构切分；3) 发音连读与重音提示。控制在 120 字内。',
          },
          { role: 'user', content: activeCue.enText },
        ],
        { temperature: 0.5, maxTokens: 260 }
      );
      setAiNotes((prev) => ({ ...prev, [activeCue.id]: note.trim() }));
    } catch (err: unknown) {
      studio.showToast(describeAiError(err));
    } finally {
      setExplainingCue(false);
    }
  }, [aiNotes, episode, explainingCue, snapshot.activeCueIndex, studio]);

  const addToTomorrow = useCallback(() => {
    if (drawer === null || drawer.adding || drawer.added) return;
    setDrawer({ ...drawer, adding: true });
    void (async () => {
      try {
        const targetDate = tomorrowKey();
        const wordInput: Word | string =
          drawer.entry !== null ? entryToWordObject(drawer.entry) : drawer.word;
        const added = await addExtraWordForDate(
          wordInput,
          targetDate,
          'miraa_subtitle',
          drawer.cue.enText,
          drawer.cue.zhText
        );
        await eventBus.emit('word:addedToExtraTomorrow', {
          wordId: added.wordId,
          targetDate,
          source: 'miraa_subtitle',
        });
        void useAppStore.getState().refreshTomorrowExtraCount();
        setDrawer((previous) =>
          previous !== null ? { ...previous, adding: false, added: true } : previous
        );
        studio.showToast(`「${drawer.word}」已同步到「我的内容 → 明日额外单词」`);
      } catch (error: unknown) {
        setDrawer((previous) => (previous !== null ? { ...previous, adding: false } : previous));
        studio.showToast('加入失败：' + (error instanceof Error ? error.message : String(error)));
      }
    })();
  }, [drawer, studio]);

  const drawerWordObject: Word | null = useMemo(() => {
    if (drawer === null) return null;
    if (drawer.entry !== null) return entryToWordObject(drawer.entry);
    return {
      id: wordIdForSpelling(drawer.word),
      spelling: drawer.word,
      meanings: [],
      updatedAt: Date.now(),
    };
  }, [drawer]);

  if (episode === null) return null;

  const totalCues = episode.cues.length;
  const activeCueIdx = Math.max(0, Math.min(snapshot.activeCueIndex, Math.max(0, totalCues - 1)));
  const echoCue = studio.echo.cueIndex >= 0 ? episode.cues[studio.echo.cueIndex] : undefined;
  const activeTokenIndex = isPlaying ? snapshot.activeTokenIndex : -1;
  const hasAnyZh = episode.cues.some((c) => (c.zhText ?? '').trim().length > 0);
  const bilingualActive = prefs.showTranslation && hasAnyZh;

  const hasMediaDuration = snapshot.sourceKind === 'media' && snapshot.durationMs > 0;
  const leftTimeLabel = hasMediaDuration
    ? formatMs(snapshot.positionMs)
    : `${Math.min(activeCueIdx + 1, Math.max(1, totalCues))}句`;
  const rightTimeLabel = hasMediaDuration ? formatMs(snapshot.durationMs) : `共${totalCues}句`;
  const progressRatio = hasMediaDuration
    ? snapshot.positionMs / Math.max(1, snapshot.durationMs)
    : totalCues > 1
      ? activeCueIdx / (totalCues - 1)
      : 0;

  return (
    <View style={[styles.root, { backgroundColor: pal.pageBg }]}>
      {/* ================= 顶栏：返回 | 标题 | 双语字幕开关（真正可用！）| 设置 ================= */}
      <View style={[styles.topBar, { borderBottomColor: pal.divider }]}>
        <Pressable hitSlop={10} style={styles.topIconBtn} onPress={studio.closeEpisode}>
          <LineIcon name="arrow-left" size={21} color={pal.textPrimary} />
        </Pressable>

        <Text style={[styles.topTitle, { color: pal.textPrimary }]} numberOfLines={1}>
          {episode.title}
        </Text>

        <View style={styles.topRightRow}>
          {/* 右上角从右往左第 2 个图标：双语字幕开关 */}
          <Pressable
            accessibilityLabel="开启或关闭双语字幕"
            hitSlop={8}
            disabled={translatingBilingual}
            style={[
              styles.bilingualBtn,
              {
                backgroundColor: bilingualActive ? pal.accentSoft : 'transparent',
                borderColor: bilingualActive ? pal.accent : pal.divider,
              },
            ]}
            onPress={() => void handleToggleBilingual()}
          >
            {translatingBilingual ? (
              <ActivityIndicator size="small" color={pal.accent} />
            ) : (
              <View style={styles.captionIconInner}>
                <View
                  style={[
                    styles.captionLineLong,
                    { backgroundColor: bilingualActive ? pal.accent : pal.textSecondary },
                  ]}
                />
                <View
                  style={[
                    styles.captionLineShort,
                    {
                      backgroundColor: bilingualActive ? pal.accent : pal.textTertiary,
                      opacity: bilingualActive ? 1 : 0.45,
                    },
                  ]}
                />
              </View>
            )}
          </Pressable>

          <Pressable hitSlop={8} style={styles.topIconBtn} onPress={onOpenSettings}>
            <LineIcon name="sliders" size={19} color={pal.textSecondary} />
          </Pressable>
        </View>
      </View>

      {/* 视频画面（仅视频素材展示） */}
      {episode.mediaType === 'video' && studio.videoPlayer !== null && (
        <View style={styles.videoWrap}>
          <VideoView
            player={studio.videoPlayer}
            style={styles.videoView}
            contentFit="contain"
            nativeControls
          />
        </View>
      )}

      {/* ================= 逐句双语阅读流（大字号、宽行距、大量留白） ================= */}
      {totalCues === 0 ? (
        <View style={styles.emptyBox}>
          <Text
            style={{
              color: pal.textSecondary,
              fontSize: 14,
              textAlign: 'center',
              lineHeight: 22,
            }}
          >
            当前音视频尚未挂载字幕或正文，粘贴后即可开启逐句双语精听。
          </Text>
          <Pressable
            style={[styles.attachBtn, { backgroundColor: pal.limeBtn }]}
            onPress={onAttachText}
          >
            <LineIcon name="edit-3" size={15} color={pal.onLime} />
            <Text style={{ color: pal.onLime, fontWeight: '700', fontSize: 14 }}>
              粘贴正文 / SRT 字幕
            </Text>
          </Pressable>
        </View>
      ) : (
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={styles.transcriptScroll}
          showsVerticalScrollIndicator={false}
        >
          {episode.cues.map((cue, cueIndex) => {
            const isActiveCue = listenMode && cueIndex === activeCueIdx;
            return (
              <CueCard
                key={cue.id}
                cue={cue}
                cueIndex={cueIndex}
                isActiveCue={isActiveCue}
                activeTokenIndex={isActiveCue ? activeTokenIndex : -1}
                selected={selected}
                showTranslation={prefs.showTranslation}
                notebookWordIds={notebookWordIds}
                aiNote={aiNotes[cue.id] ?? cue.aiGrammarNote}
                pal={pal}
                onTokenPress={onTokenPress}
                onTokenLongPress={onTokenLongPress}
                onPlayCue={onPlayCue}
                onLayoutY={onLayoutY}
              />
            );
          })}
        </ScrollView>
      )}

      {/* 轻浮简明查词条（无重阴影） */}
      {brief !== null && (
        <View
          style={[
            styles.briefToast,
            { backgroundColor: pal.cardBg, borderColor: pal.divider },
          ]}
        >
          <Text style={{ color: pal.accent, fontWeight: '800', fontSize: 15 }}>{brief.word}</Text>
          {brief.phonetic ? (
            <Text style={{ color: pal.textTertiary, fontSize: 12 }}>
              {formatPhonetic(brief.phonetic)}
            </Text>
          ) : null}
          {brief.loading ? (
            <ActivityIndicator size="small" color={pal.accent} />
          ) : (
            <Text style={{ color: pal.textPrimary, fontSize: 13, flex: 1 }} numberOfLines={1}>
              {brief.text}
            </Text>
          )}
        </View>
      )}

      {/* ================= 底部胶囊形播放控制栏（极简线条图标，无重阴影） ================= */}
      {totalCues > 0 && (
        <View
          style={[
            styles.floatingPlayerCard,
            { backgroundColor: pal.dockBg, borderColor: pal.dockBorder },
          ]}
        >
          <PlayerScrubBar
            leftLabel={leftTimeLabel}
            rightLabel={rightTimeLabel}
            progressRatio={progressRatio}
            pal={pal}
            onScrubToRatio={(r) => {
              const targetIdx = Math.min(
                totalCues - 1,
                Math.max(0, Math.round(r * (totalCues - 1)))
              );
              onPlayCue(targetIdx);
            }}
          />

          <View style={styles.controlsRow}>
            {/* 1. 滚屏跟随 */}
            <Pressable
              accessibilityLabel="自动滚屏跟随"
              hitSlop={8}
              style={[
                styles.ctrlIconBtn,
                prefs.autoScroll && { backgroundColor: pal.accentSoft },
              ]}
              onPress={() => {
                const next = !prefs.autoScroll;
                studio.updatePrefs({ autoScroll: next });
                studio.showToast(next ? '已开启字幕自动跟随' : '已关闭自动滚屏');
              }}
            >
              <LineIcon
                name="navigation"
                size={18}
                color={prefs.autoScroll ? pal.accent : pal.textSecondary}
              />
            </Pressable>

            {/* 2. AI 当前句精讲 */}
            <Pressable
              accessibilityLabel="AI解析当前句"
              hitSlop={8}
              style={styles.ctrlIconBtn}
              onPress={() => void handleExplainCurrentCue()}
            >
              {explainingCue ? (
                <ActivityIndicator size="small" color={pal.accent} />
              ) : (
                <LineIcon name="message-circle" size={19} color={pal.textPrimary} />
              )}
            </Pressable>

            {/* 3. 单句重听 */}
            <Pressable
              accessibilityLabel="重播当前句"
              hitSlop={8}
              style={styles.ctrlIconBtn}
              onPress={() => onPlayCue(activeCueIdx)}
            >
              <LineIcon name="repeat" size={18} color={pal.textPrimary} />
            </Pressable>

            {/* 4. 倍速薄荷胶囊 */}
            <Pressable
              accessibilityLabel="切换播放倍速"
              hitSlop={8}
              style={[styles.speedPillBtn, { backgroundColor: pal.accentSoft }]}
              onPress={cycleRate}
            >
              <Text style={{ color: pal.accent, fontSize: 12, fontWeight: '800' }}>
                {prefs.rate}x
              </Text>
            </Pressable>

            {/* 5. 播放 / 暂停 */}
            <Pressable
              accessibilityLabel={isPlaying ? '暂停' : '播放'}
              hitSlop={8}
              style={styles.ctrlIconBtn}
              onPress={handlePlayToggle}
            >
              {snapshot.ttsPreparing ? (
                <ActivityIndicator size="small" color={pal.accent} />
              ) : (
                <LineIcon name={isPlaying ? 'pause' : 'play'} size={21} color={pal.textPrimary} />
              )}
            </Pressable>

            {/* 6. 薄荷绿胶囊 Echo 逐句跟读录音 */}
            <Pressable
              accessibilityLabel="当前句回声跟读"
              style={({ pressed }) => [
                styles.echoSquareBtn,
                {
                  backgroundColor: pal.limeBtn,
                  transform: [{ scale: pressed ? 0.94 : 1 }],
                },
              ]}
              onPress={() => {
                setSelected(null);
                void studio.openEcho(activeCueIdx);
              }}
            >
              <LineIcon name="mic" size={19} color={pal.onLime} />
            </Pressable>
          </View>
        </View>
      )}

      {/* ================= 长按查词半屏抽屉 ================= */}
      <Modal visible={drawer !== null} transparent animationType="slide" onRequestClose={closeDrawer}>
        <Pressable style={styles.modalBackdrop} onPress={closeDrawer}>
          <Pressable
            style={[
              styles.drawerCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => undefined}
          >
            {drawer !== null && (
              <>
                <View style={styles.drawerHeader}>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.drawerWord, { color: theme.accent }]}>{drawer.word}</Text>
                    {drawer.entry && (drawer.entry.phoneticUs || drawer.entry.phoneticUk) && (
                      <View style={styles.phoneticRow}>
                        {drawer.entry.phoneticUs && (
                          <Pressable
                            style={[styles.phoneticChip, { backgroundColor: theme.sunken }]}
                            onPress={() => void audioService.speakWord(drawer.word, 'us')}
                          >
                            <Text style={{ color: theme.textSecondary, fontSize: 12 }}>
                              美 {formatPhonetic(drawer.entry.phoneticUs)}
                            </Text>
                            <LineIcon name="volume-2" size={12} color={theme.accent} />
                          </Pressable>
                        )}
                        {drawer.entry.phoneticUk && (
                          <Pressable
                            style={[styles.phoneticChip, { backgroundColor: theme.sunken }]}
                            onPress={() => void audioService.speakWord(drawer.word, 'uk')}
                          >
                            <Text style={{ color: theme.textSecondary, fontSize: 12 }}>
                              英 {formatPhonetic(drawer.entry.phoneticUk)}
                            </Text>
                            <LineIcon name="volume-2" size={12} color={theme.accent} />
                          </Pressable>
                        )}
                      </View>
                    )}
                  </View>
                  <Pressable hitSlop={8} onPress={closeDrawer}>
                    <LineIcon name="x" size={19} color={theme.textSecondary} />
                  </Pressable>
                </View>

                <ScrollView style={styles.drawerBody} showsVerticalScrollIndicator={false}>
                  {drawer.loading ? (
                    <View style={{ paddingVertical: 18, alignItems: 'center' }}>
                      <ActivityIndicator color={theme.accent} />
                    </View>
                  ) : (drawer.entry?.meanings ?? []).length > 0 ? (
                    (drawer.entry?.meanings ?? []).map((m, idx) => (
                      <Text
                        key={idx}
                        style={{
                          color: theme.textPrimary,
                          fontSize: 15,
                          lineHeight: 22,
                          marginBottom: 4,
                        }}
                      >
                        <Text style={{ color: theme.accent, fontWeight: '700' }}>{m.pos} </Text>
                        {m.zh}
                      </Text>
                    ))
                  ) : (
                    <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                      暂无简明释义，可点击下方完整词典详查。
                    </Text>
                  )}

                  <View style={[styles.contextBox, { backgroundColor: theme.sunken }]}>
                    <Text style={{ color: theme.textPrimary, fontSize: 13, lineHeight: 20 }}>
                      {drawer.cue.enText}
                    </Text>
                    {drawer.cue.zhText ? (
                      <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4 }}>
                        {drawer.cue.zhText}
                      </Text>
                    ) : null}
                  </View>

                  {drawerWordObject !== null && (
                    <View style={{ marginTop: 12 }}>
                      <SlotRenderer
                        name="wordDetail.bottomSection"
                        context={{ word: drawerWordObject, profile }}
                      />
                    </View>
                  )}
                </ScrollView>

                <View style={styles.drawerActions}>
                  <Pressable
                    style={[styles.secondaryActionBtn, { backgroundColor: theme.sunken }]}
                    onPress={() => setDeepVisible(true)}
                  >
                    <LineIcon name="book-open" size={14} color={theme.textPrimary} />
                    <Text style={{ color: theme.textPrimary, fontWeight: '600', fontSize: 13 }}>
                      完整词典
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[
                      styles.primaryActionBtn,
                      { backgroundColor: drawer.added ? theme.success : theme.accent },
                    ]}
                    onPress={addToTomorrow}
                    disabled={drawer.adding || drawer.added}
                  >
                    <LineIcon
                      name={drawer.added ? 'check' : 'plus'}
                      size={14}
                      color={theme.onAccent}
                    />
                    <Text style={{ color: theme.onAccent, fontWeight: '700', fontSize: 13 }}>
                      {drawer.added
                        ? '已加入明日额外词'
                        : drawer.adding
                          ? '加入中…'
                          : '加入明日额外单词'}
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </Pressable>
        </Pressable>
      </Modal>

      {/* 深度词典弹窗 */}
      <Modal visible={deepVisible} animationType="slide" onRequestClose={() => setDeepVisible(false)}>
        <View style={{ flex: 1, backgroundColor: theme.bg }}>
          {drawer !== null && (
            <DictionaryPanel
              word={drawer.word}
              variant="full"
              onClose={() => setDeepVisible(false)}
            />
          )}
        </View>
      </Modal>

      {/* Echo 回声跟读四步弹窗 */}
      <Modal
        visible={studio.echo.cueId !== null}
        transparent
        animationType="slide"
        onRequestClose={studio.closeEcho}
      >
        <Pressable style={styles.modalBackdrop} onPress={studio.closeEcho}>
          <Pressable
            style={[
              styles.drawerCard,
              { backgroundColor: pal.cardBg, borderColor: pal.divider },
            ]}
            onPress={() => undefined}
          >
            <View style={styles.drawerHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <LineIcon name="mic" size={18} color={pal.accent} />
                <Text style={{ color: pal.textPrimary, fontSize: 17, fontWeight: '700' }}>
                  Echo 逐句回声跟读
                </Text>
              </View>
              <Pressable hitSlop={8} onPress={studio.closeEcho}>
                <LineIcon name="x" size={19} color={pal.textSecondary} />
              </Pressable>
            </View>

            {echoCue !== undefined && (
              <ScrollView style={{ maxHeight: 420 }}>
                <View style={styles.echoStepsRow}>
                  {ECHO_STEPS.map((label, index) => {
                    const active = studio.echo.step === index;
                    return (
                      <Pressable
                        key={label}
                        style={[
                          styles.echoStepPill,
                          { backgroundColor: active ? pal.limeBtn : pal.cardInner },
                        ]}
                        onPress={() => studio.echoGotoStep(index as EchoStep)}
                      >
                        <Text
                          style={{
                            color: active ? pal.onLime : pal.textSecondary,
                            fontSize: 11,
                            fontWeight: active ? '800' : '600',
                          }}
                        >
                          {label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                <Text
                  style={{
                    color: pal.textPrimary,
                    fontSize: 18,
                    fontWeight: '700',
                    lineHeight: 28,
                    marginVertical: 14,
                  }}
                >
                  {echoCue.enText}
                </Text>
                {echoCue.zhText ? (
                  <Text style={{ color: pal.textSecondary, fontSize: 14, marginBottom: 14 }}>
                    {echoCue.zhText}
                  </Text>
                ) : null}

                {studio.echo.step === 0 && (
                  <Pressable
                    style={[styles.echoMainBtn, { backgroundColor: pal.limeBtn }]}
                    onPress={studio.echoListen}
                  >
                    <LineIcon name="play" size={15} color={pal.onLime} />
                    <Text style={{ color: pal.onLime, fontWeight: '700', fontSize: 15 }}>
                      第 1 步：专注盲听本句原声
                    </Text>
                  </Pressable>
                )}

                {studio.echo.step === 1 && (
                  <Text
                    style={{
                      color: pal.textSecondary,
                      fontSize: 13,
                      lineHeight: 21,
                      marginBottom: 12,
                    }}
                  >
                    看清意群切分、重音与连读位置，在心里默念回响一遍，准备开口模仿。
                  </Text>
                )}

                {studio.echo.step === 2 &&
                  (studio.echo.isRecording || studio.recorderState.isRecording ? (
                    <Pressable
                      style={[styles.echoMainBtn, { backgroundColor: theme.danger }]}
                      onPress={studio.echoStopRecording}
                    >
                      <LineIcon name="square" size={14} color="#FFFFFF" />
                      <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15 }}>
                        停止录音（{formatMs(studio.recorderState.durationMillis)}）
                      </Text>
                    </Pressable>
                  ) : (
                    <Pressable
                      style={[styles.echoMainBtn, { backgroundColor: pal.limeBtn }]}
                      onPress={studio.echoStartRecording}
                    >
                      <LineIcon name="mic" size={15} color={pal.onLime} />
                      <Text style={{ color: pal.onLime, fontWeight: '700', fontSize: 15 }}>
                        开始录制我的跟读
                      </Text>
                    </Pressable>
                  ))}

                {studio.echo.step === 3 && (
                  <View style={{ gap: 10 }}>
                    <Pressable
                      style={[styles.echoMainBtn, { backgroundColor: pal.limeBtn }]}
                      onPress={studio.echoCompare}
                      disabled={studio.echo.isComparing}
                    >
                      <LineIcon name="repeat" size={15} color={pal.onLime} />
                      <Text style={{ color: pal.onLime, fontWeight: '700', fontSize: 15 }}>
                        {studio.echo.isComparing ? '正在对比回放…' : '原声 → 我的录音 连续对比'}
                      </Text>
                    </Pressable>
                    {studio.echo.recordingUri !== null && (
                      <Pressable
                        style={[styles.echoSubBtn, { backgroundColor: pal.cardInner }]}
                        onPress={studio.echoPlayMine}
                      >
                        <LineIcon name="play" size={14} color={pal.textPrimary} />
                        <Text style={{ color: pal.textPrimary, fontWeight: '600', fontSize: 14 }}>
                          单独听我的录音
                        </Text>
                      </Pressable>
                    )}
                    <View style={styles.scoreRow}>
                      {[60, 75, 85, 95].map((sc) => (
                        <Pressable
                          key={sc}
                          style={[styles.scoreChip, { backgroundColor: pal.accentSoft }]}
                          onPress={() => studio.echoScore(sc)}
                        >
                          <Text style={{ color: pal.accent, fontWeight: '700', fontSize: 13 }}>
                            自评 {sc}分
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  </View>
                )}

                <Pressable
                  style={[styles.echoSubBtn, { backgroundColor: pal.cardInner, marginTop: 12 }]}
                  onPress={() => {
                    if (studio.echo.step < 3) {
                      studio.echoGotoStep((studio.echo.step + 1) as EchoStep);
                    } else {
                      studio.closeEcho();
                    }
                  }}
                >
                  <Text style={{ color: pal.textPrimary, fontWeight: '600', fontSize: 14 }}>
                    {studio.echo.step < 3 ? '下一步' : '完成跟读'}
                  </Text>
                  {studio.echo.step < 3 && (
                    <LineIcon name="arrow-right" size={14} color={pal.textPrimary} />
                  )}
                </Pressable>
              </ScrollView>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  topIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topTitle: {
    flex: 1,
    fontSize: 17,
    fontWeight: '700',
    marginLeft: 2,
  },
  topRightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  bilingualBtn: {
    width: 36,
    height: 32,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  captionIconInner: {
    width: 18,
    gap: 3.5,
  },
  captionLineLong: {
    height: 2,
    width: '100%',
    borderRadius: 1,
  },
  captionLineShort: {
    height: 2,
    width: '68%',
    borderRadius: 1,
  },
  videoWrap: {
    marginHorizontal: 16,
    marginTop: 8,
    marginBottom: 8,
    borderRadius: 18,
    overflow: 'hidden',
    backgroundColor: '#000',
  },
  videoView: {
    width: '100%',
    height: 196,
  },
  transcriptScroll: {
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 180,
    gap: 18,
  },
  cueBlock: {
    paddingHorizontal: 18,
    paddingVertical: 18,
    borderRadius: 22,
    borderWidth: 1,
  },
  wordsFlow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    columnGap: 6,
    rowGap: 10,
  },
  tokenBox: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 9,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  tokenRubyBox: {
    paddingVertical: 3,
  },
  rubyInlineRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  rubyColumn: {
    alignItems: 'center',
  },
  furiganaText: {
    fontSize: 10,
    lineHeight: 13,
    fontWeight: '600',
    marginBottom: 1,
  },
  rubyBaseText: {
    lineHeight: 26,
  },
  punctWrap: {
    marginLeft: -4,
    paddingBottom: 3,
  },
  wordText: {
    fontSize: 20,
    lineHeight: 30,
    fontWeight: '700',
    letterSpacing: 0.15,
  },
  zhParagraph: {
    fontSize: 15,
    lineHeight: 24,
    marginTop: 12,
    paddingHorizontal: 4,
  },
  aiNoteBox: {
    marginTop: 14,
    padding: 13,
    borderRadius: 16,
    borderWidth: 1,
  },
  emptyBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  attachBtn: {
    marginTop: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: radius.pill,
  },
  briefToast: {
    position: 'absolute',
    left: 18,
    right: 18,
    bottom: 144,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 18,
    borderWidth: 1,
  },
  floatingPlayerCard: {
    position: 'absolute',
    left: 14,
    right: 14,
    bottom: 14,
    borderRadius: 30,
    borderWidth: 1,
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 14,
  },
  scrubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  timeText: {
    fontSize: 12,
    fontWeight: '600',
    minWidth: 38,
  },
  scrubTouchWrap: {
    flex: 1,
    height: 26,
    justifyContent: 'center',
    position: 'relative',
  },
  scrubTrack: {
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
  },
  scrubFill: {
    height: '100%',
    borderRadius: 3,
  },
  scrubThumb: {
    position: 'absolute',
    top: 4,
    marginLeft: -9,
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2.5,
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 10,
  },
  ctrlIconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  speedPillBtn: {
    minWidth: 44,
    height: 32,
    paddingHorizontal: 10,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  echoSquareBtn: {
    width: 52,
    height: 44,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(20, 28, 22, 0.38)',
    justifyContent: 'flex-end',
  },
  drawerCard: {
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderTopWidth: 1,
    padding: 20,
    paddingBottom: 30,
    maxHeight: '84%',
  },
  drawerHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  drawerWord: {
    fontSize: 24,
    fontWeight: '700',
  },
  phoneticRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 6,
  },
  phoneticChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  drawerBody: {
    marginBottom: 14,
  },
  contextBox: {
    marginTop: 12,
    padding: 13,
    borderRadius: 14,
  },
  drawerActions: {
    flexDirection: 'row',
    gap: 10,
  },
  secondaryActionBtn: {
    flex: 1,
    height: 44,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  primaryActionBtn: {
    flex: 1.4,
    height: 44,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  echoStepsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  echoStepPill: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: radius.pill,
  },
  echoMainBtn: {
    height: 46,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  echoSubBtn: {
    height: 42,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  scoreRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
  },
  scoreChip: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 12,
    alignItems: 'center',
  },
});
