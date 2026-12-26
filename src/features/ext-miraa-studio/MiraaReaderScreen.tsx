/**
 * src/features/ext-miraa-studio/MiraaReaderScreen.tsx
 * --------------------------------------------------------
 * Parro V3.2 精听 · 播放器（strictly §5.5）：
 *   - 顶栏固定高 48px：← 返回 | 标题 | 右侧 [英+中 ⌄] 向左浮层弹出 (英) (英+中) (盲听)
 *       （选「英+中」且篇目无译文时，自动调用统一 AI 批量翻译并落库！）
 *   - 字幕流：已播句 textTertiary；当前句 title + accentSoft + 左侧 3px 强调竖条；
 *             今日待背词/生词用 lemon 底标出；当前朗读词用 mint 底标出；支持日文假名注音
 *   - 零手势冲突交互：点句子跳播、点词暂停并打开全 App 唯一「统一查词卡 Sheet」、
 *                     长按句子浮出 (跟读) (问 AI) (收藏) 3 颗等高胶囊（无左右滑切句！）
 *   - 固定高度悬浮播放坞（5 键）：⟲（向上弹出关/单句/全文）| ◀◀ | ▶ (mint主钮) | ▶▶ | 1.0x（向上弹出倍速）
 *   - 点 (跟读) 在播放坞正上方浮出等高「跟读状态胶囊」（原音 → 录音 → 回放对比），不弹大窗
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from 'expo-router';
import { VideoView } from 'expo-video';

import { LineIcon } from '@core/components/LineIcon';
import type { SubtitleCue, WordTimingToken } from '@core/contracts/types';
import { listAllWordProgress, getWordsByIds, normalizeSpellingKey } from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import { useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { floatingShadow, radius, type AppTheme } from '@core/theme/theme';
import {
  Button,
  CapsuleExpand,
  ToastBanner,
  hapticImpactMedium,
  hapticSelection,
  hapticSuccess,
  useWordSheetStore,
  type CapsuleExpandOption,
} from '@core/ui';
import {
  describeAiError,
  getAiClient,
  isAiConfigured,
  useAiCoachSettingsStore,
} from '@features/ext-ai-coach';

import { ReaderProgress } from './ReaderProgress';
import { SentenceExplainSheet } from './SentenceExplainSheet';
import { formatMs, normalizeTokenWord, tokenizeWithSpans } from './textUtils';
import type { MiraaStudioController } from './useMiraaStudio';

const RATE_OPTIONS = [0.75, 1.0, 1.25, 1.5] as const;

type CaptionMode = 'en' | 'bilingual' | 'blind';
type LoopMode = 'off' | 'single' | 'all';

const CAPTION_LABELS: Record<CaptionMode, string> = {
  en: '英',
  bilingual: '英+中',
  blind: '盲听',
};

const KEY_ACADEMIC_WORDS = new Set([
  'existing',
  'stack',
  'habit',
  'consistent',
  'routine',
  'routines',
  'sustainable',
  'progress',
  'willpower',
  'pragmatic',
  'perspective',
  'eliminating',
  'trivial',
  'distractions',
  'effortless',
  'vital',
  'essential',
  'solution',
  'ephemeral',
  'resilient',
  'ubiquitous',
]);

interface RubyPart {
  base: string;
  reading?: string;
}

const RUBY_REGEX = /([\u3400-\u9fff々〆ヵヶ]+)[\[（(]([\u3040-\u30ffー]+)[\]）)]/g;

function parseRubyParts(text: string): RubyPart[] | null {
  RUBY_REGEX.lastIndex = 0;
  if (!RUBY_REGEX.test(text)) return null;
  RUBY_REGEX.lastIndex = 0;
  const parts: RubyPart[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null = RUBY_REGEX.exec(text);
  while (match !== null) {
    if (match.index > lastIndex) parts.push({ base: text.slice(lastIndex, match.index) });
    parts.push({ base: match[1], reading: match[2] });
    lastIndex = match.index + match[0].length;
    match = RUBY_REGEX.exec(text);
  }
  if (lastIndex < text.length) parts.push({ base: text.slice(lastIndex) });
  return parts;
}

export interface MiraaReaderScreenProps {
  studio: MiraaStudioController;
  onAttachText: () => void;
  /** 可选自定义返回回调（用于触发卡片缩放收起动画后再关闭） */
  onRequestClose?: () => void;
}

// ==========================================================
// 单句记忆化渲染组件（搭配 FlatList 虚拟化，彻底消除 18 分钟长视频首屏卡顿与每词重绘）
// ==========================================================

interface MiraaCueItemProps {
  cue: SubtitleCue;
  cueIndex: number;
  isActiveCue: boolean;
  isPastCue: boolean;
  activeTokenIndex: number;
  captionMode: CaptionMode;
  isBlindHidden: boolean;
  showActionBar: boolean;
  note: string | undefined;
  isExplaining: boolean;
  unfamiliarWordIds: Set<string>;
  theme: AppTheme;
  onPressCue: (cue: SubtitleCue, cueIndex: number, isActiveCue: boolean) => void;
  onLongPressCue: (cueId: string) => void;
  onTapWord: (cue: SubtitleCue, cueIndex: number, tokenIndex: number) => void;
  onLongPressWord: (cue: SubtitleCue, cueIndex: number, token: WordTimingToken) => void;
  onEchoCue: (cueIndex: number) => void;
  onExplainCue: (cue: SubtitleCue) => void;
  onFavoriteCue: (cue: SubtitleCue) => void;
}

const MiraaCueItem = React.memo(function MiraaCueItem({
  cue,
  cueIndex,
  isActiveCue,
  isPastCue,
  activeTokenIndex,
  captionMode,
  isBlindHidden,
  showActionBar,
  note,
  isExplaining,
  unfamiliarWordIds,
  theme,
  onPressCue,
  onLongPressCue,
  onTapWord,
  onLongPressWord,
  onEchoCue,
  onExplainCue,
  onFavoriteCue,
}: MiraaCueItemProps) {
  const tokens = useMemo(
    () => cue.wordTokens ?? tokenizeWithSpans(cue.enText).map((s) => s.token),
    [cue.enText, cue.wordTokens]
  );

  return (
    <View style={styles.cueItemWrap}>
      {showActionBar && (
        <View style={styles.cueActionRow}>
          <Pressable
            hitSlop={4}
            style={[
              styles.cueActionPill,
              floatingShadow(theme),
              { backgroundColor: theme.mint, borderColor: theme.accent },
            ]}
            onPress={() => onEchoCue(cueIndex)}
          >
            <LineIcon name="mic" size={14} color={theme.onMint} />
            <Text style={[styles.cueActionText, { color: theme.onMint }]}>跟读</Text>
          </Pressable>

          <Pressable
            hitSlop={4}
            style={[
              styles.cueActionPill,
              floatingShadow(theme),
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => onExplainCue(cue)}
          >
            <LineIcon name="message-circle" size={14} color={theme.accent} />
            <Text style={[styles.cueActionText, { color: theme.textPrimary }]}>问 AI</Text>
          </Pressable>

          <Pressable
            hitSlop={4}
            style={[
              styles.cueActionPill,
              floatingShadow(theme),
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
            onPress={() => onFavoriteCue(cue)}
          >
            <LineIcon name="star" size={14} color={theme.semantic.lemon.fg} />
            <Text style={[styles.cueActionText, { color: theme.textPrimary }]}>收藏</Text>
          </Pressable>
        </View>
      )}

      <Pressable
        onPress={() => onPressCue(cue, cueIndex, isActiveCue)}
        onLongPress={() => onLongPressCue(cue.id)}
        delayLongPress={260}
        style={[
          styles.cueCard,
          isActiveCue && {
            backgroundColor: theme.accentSoft,
          },
        ]}
      >
        {isActiveCue && (
          <View style={[styles.activeCueBar, { backgroundColor: theme.accent }]} />
        )}

        <View style={styles.cueInner}>
          {isBlindHidden ? (
            <View style={[styles.blindBar, { backgroundColor: theme.sunken }]}>
              <LineIcon name="headphones" size={14} color={theme.textTertiary} />
              <Text style={{ color: theme.textTertiary, fontSize: 13 }}>
                盲听中 · 轻点偷看本句
              </Text>
            </View>
          ) : (
            <View style={styles.wordsFlow}>
              {tokens.map((token, tokenIndex) => {
                const norm = token.normalizedWord;
                const isActWord = isActiveCue && activeTokenIndex === tokenIndex;
                const isKeyWord =
                  norm !== undefined && unfamiliarWordIds.has(normalizeSpellingKey(norm));
                const rubyParts = parseRubyParts(token.text);

                let bg = 'transparent';
                let fg = isActiveCue
                  ? theme.textPrimary
                  : isPastCue
                    ? theme.textTertiary
                    : theme.textSecondary;

                if (isActWord) {
                  bg = theme.mint;
                  fg = theme.onMint;
                } else if (isKeyWord) {
                  bg = theme.semantic.lemon.bg;
                  fg = theme.semantic.lemon.fg;
                }

                return (
                  <Pressable
                    key={String(tokenIndex)}
                    hitSlop={2}
                    onPress={() => onTapWord(cue, cueIndex, tokenIndex)}
                    onLongPress={() => onLongPressWord(cue, cueIndex, token)}
                    delayLongPress={260}
                    style={[
                      styles.tokenPill,
                      { backgroundColor: bg },
                    ]}
                  >
                    {rubyParts ? (
                      <View style={styles.rubyRow}>
                        {rubyParts.map((part, pIdx) =>
                          part.reading ? (
                            <View key={pIdx} style={styles.rubyCol}>
                              <Text style={[styles.furigana, { color: theme.accent }]}>
                                {part.reading}
                              </Text>
                              <Text
                                style={[
                                  styles.wordText,
                                  isActiveCue && styles.wordTextActive,
                                  { color: fg },
                                ]}
                              >
                                {part.base}
                              </Text>
                            </View>
                          ) : (
                            <Text
                              key={pIdx}
                              style={[
                                styles.wordText,
                                isActiveCue && styles.wordTextActive,
                                { color: fg },
                              ]}
                            >
                              {part.base}
                            </Text>
                          )
                        )}
                      </View>
                    ) : (
                      <Text
                        style={[
                          styles.wordText,
                          isActiveCue && styles.wordTextActive,
                          { color: fg },
                        ]}
                      >
                        {token.text}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </View>
          )}

          {captionMode === 'bilingual' && cue.zhText ? (
            <Text
              style={[
                styles.zhText,
                { color: isPastCue ? theme.textTertiary : theme.textSecondary },
              ]}
            >
              {cue.zhText}
            </Text>
          ) : null}

          {note || isExplaining ? (
            <Pressable
              hitSlop={4}
              style={[
                styles.aiNoteChip,
                {
                  backgroundColor: theme.semantic.lilac.bg,
                  borderColor: theme.cardBorder,
                },
              ]}
              onPress={() => onExplainCue(cue)}
            >
              {isExplaining ? (
                <ActivityIndicator size="small" color={theme.semantic.lilac.fg} />
              ) : (
                <LineIcon name="message-circle" size={12} color={theme.semantic.lilac.fg} />
              )}
              <Text style={[styles.aiNoteChipText, { color: theme.semantic.lilac.fg }]}>
                {isExplaining ? '正在生成 AI 精讲…' : '查看 AI 精讲'}
              </Text>
              <LineIcon name="chevron-right" size={12} color={theme.semantic.lilac.fg} />
            </Pressable>
          ) : null}
        </View>
      </Pressable>
    </View>
  );
});

// ==========================================================
// 进度拖动条
// ==========================================================

function PlayerScrubBar({
  durationMs,
  cueLabel,
  progressRatio,
  onScrubToRatio,
}: {
  durationMs: number;
  cueLabel: string;
  progressRatio: number;
  onScrubToRatio: (ratio: number) => void;
}) {
  const theme = useAppTheme();
  const widthRef = useRef(220);
  const startRatioRef = useRef(0);
  const [draggingRatio, setDraggingRatio] = useState<number | null>(null);

  const shownRatio = Math.min(1, Math.max(0, draggingRatio ?? progressRatio));

  const seekRef = useRef(onScrubToRatio);
  seekRef.current = onScrubToRatio;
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
          seekRef.current(r);
        },
        onPanResponderTerminate: () => setDraggingRatio(null),
      }),
    []
  );

  return (
    <View style={styles.scrubRow}>
      <Text maxFontSizeMultiplier={1.2} numberOfLines={1} style={[styles.timeText, { color: theme.textSecondary }]}>
        {durationMs > 0
          ? formatMs(Math.round(shownRatio * durationMs)) + ' / ' + formatMs(durationMs)
          : cueLabel}
      </Text>
      <View
        style={styles.scrubTouchWrap}
        onLayout={(e) => {
          const w = e.nativeEvent.layout.width;
          if (w > 20) widthRef.current = w;
        }}
        {...panResponder.panHandlers}
      >
        <View pointerEvents="none" style={[styles.scrubTrack, { backgroundColor: theme.sunken }]}>
          <View
            style={[
              styles.scrubFill,
              { backgroundColor: theme.accent, width: `${shownRatio * 100}%` },
            ]}
          />
        </View>
        <View
          pointerEvents="none"
          style={[
            styles.scrubThumb,
            {
              backgroundColor: theme.card,
              borderColor: theme.accent,
              left: `${shownRatio * 100}%`,
            },
          ]}
        />
      </View>
    </View>
  );
}

// ==========================================================
// 主播放器
// ==========================================================

export function MiraaReaderScreen({ studio, onAttachText, onRequestClose }: MiraaReaderScreenProps) {
  const theme = useAppTheme();
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);
  const addFavorite = useUserContentStore((s) => s.addFavorite);

  const { episode, prefs, snapshot, videoPlayer, syncVideoPlayer, restoredUiState } = studio;
  const {
    registerReaderUiSnapshotGetter, setMode, seekToCue, seekToWord, togglePlay,
    updateEpisodeCues, openEcho, showToast,
  } = studio;
  const navigation = useNavigation();
  useLayoutEffect(() => {
    navigation.setOptions({ tabBarStyle: { display: 'none' } });
    return () => navigation.setOptions({ tabBarStyle: undefined });
  }, [navigation]);

  const pendingVideoSeekMsRef = useRef<number>(restoredUiState?.positionMs ?? 0);
  useEffect(() => {
    pendingVideoSeekMsRef.current = restoredUiState?.positionMs ?? 0;
  }, [episode?.id, restoredUiState?.positionMs]);

  // Keep the time display in sync with native video controls and fullscreen seeks,
  // and re-apply saved playback position on sourceLoad so ExoPlayer never resets to 0:00.
  useLayoutEffect(() => {
    if (!videoPlayer) return;
    const originalInterval = videoPlayer.timeUpdateEventInterval;
    const applyPendingSeek = () => {
      const targetMs = pendingVideoSeekMsRef.current;
      if (targetMs > 0) {
        pendingVideoSeekMsRef.current = 0;
        try {
          videoPlayer.currentTime = targetMs / 1000;
        } catch {
          // ignore
        }
      }
    };
    const onPlaying = videoPlayer.addListener('playingChange', ({ isPlaying }) => syncVideoPlayer(isPlaying));
    const onLoad = videoPlayer.addListener('sourceLoad', () => {
      applyPendingSeek();
      syncVideoPlayer(videoPlayer.playing);
    });
    const onTime = videoPlayer.addListener('timeUpdate', () => {
      if (!videoPlayer.playing) syncVideoPlayer(false);
    });
    videoPlayer.timeUpdateEventInterval = 0.5;
    if (videoPlayer.status === 'readyToPlay') {
      applyPendingSeek();
    }
    syncVideoPlayer(videoPlayer.playing);
    return () => {
      try {
        onPlaying.remove();
        onLoad.remove();
        onTime.remove();
        videoPlayer.timeUpdateEventInterval = originalInterval;
      } catch {
        // Closing the episode can release the native player before React unmounts this view.
      }
    };
  }, [videoPlayer, syncVideoPlayer]);

  const [captionMode, setCaptionMode] = useState<CaptionMode>(() =>
    restoredUiState?.captionMode ?? (prefs.showTranslation ? 'bilingual' : 'en')
  );
  const [loopMode, setLoopMode] = useState<LoopMode>(() => restoredUiState?.loopMode ?? 'off');
  const [translating, setTranslating] = useState(false);
  const [blindPeekCueId, setBlindPeekCueId] = useState<string | null>(null);
  const [actionCueId, setActionCueId] = useState<string | null>(null);
  const [aiNotes, setAiNotes] = useState<Record<string, string>>({});
  const [explainingCueId, setExplainingCueId] = useState<string | null>(null);
  /** 当前在底部卡片式弹窗中查看的「AI 句子精讲」（关闭即可彻底隐藏，不长期占用字幕流） */
  const [explainSheetCue, setExplainSheetCue] = useState<SubtitleCue | null>(null);
  const [unfamiliarWordIds, setUnfamiliarWordIds] = useState<Set<string>>(() => new Set());
  const [videoCollapsed, setVideoCollapsed] = useState<boolean>(() => Boolean(restoredUiState?.videoCollapsed));

  // 当切换文章时同步还原该篇上次退出时的 UI 状态
  useEffect(() => {
    setCaptionMode(restoredUiState?.captionMode ?? (prefs.showTranslation ? 'bilingual' : 'en'));
    setLoopMode(restoredUiState?.loopMode ?? 'off');
    setVideoCollapsed(Boolean(restoredUiState?.videoCollapsed));
    setActionCueId(null);
    setBlindPeekCueId(null);
  }, [episode?.id, prefs.showTranslation, restoredUiState?.captionMode, restoredUiState?.loopMode, restoredUiState?.videoCollapsed]);

  const listRef = useRef<FlatList<SubtitleCue> | null>(null);
  const liveScrollOffsetYRef = useRef<number>(restoredUiState?.scrollOffsetY ?? 0);
  const topVisibleCueIndexRef = useRef<number>(
    restoredUiState?.topVisibleCueIndex ??
      (restoredUiState && restoredUiState.activeCueIndex > 0
        ? Math.max(0, restoredUiState.activeCueIndex - 1)
        : 0)
  );
  const viewableCueSetRef = useRef<Set<number>>(new Set());
  const initialScrollRestoredForEpRef = useRef<string | null>(null);
  const prevPlayedCueIdxRef = useRef<number>(snapshot.activeCueIndex);
  const wasPlayingRef = useRef<boolean>(false);

  // 向总控注册实时界面状态采集器：返回上一级或切后台时，1:1 完整保留离开时的阅读画面
  const uiStateRefs = useRef({ captionMode, loopMode, videoCollapsed });
  uiStateRefs.current = { captionMode, loopMode, videoCollapsed };
  useEffect(() => {
    registerReaderUiSnapshotGetter(() => ({
      topVisibleCueIndex: topVisibleCueIndexRef.current,
      scrollOffsetY: Math.max(0, Math.round(liveScrollOffsetYRef.current)),
      videoCollapsed: uiStateRefs.current.videoCollapsed,
      captionMode: uiStateRefs.current.captionMode,
      loopMode: uiStateRefs.current.loopMode,
    }));
    return () => {
      registerReaderUiSnapshotGetter(null);
    };
  }, [registerReaderUiSnapshotGetter]);

  const isPlaying = snapshot.status === 'playing';
  const totalCues = episode?.cues.length ?? 0;
  const activeCueIdx = Math.max(0, Math.min(snapshot.activeCueIndex, Math.max(0, totalCues - 1)));
  // 暂停状态下点击句子中的单词时同样保持高亮显示
  const activeTokenIndex = snapshot.activeTokenIndex;

  // 精听二级页（播放器）返回素材库：优先走卡片收起动画回调，否则直接关闭
  const handleBackClose = useCallback(() => {
    if (onRequestClose) onRequestClose();
    else studio.closeEpisode();
  }, [onRequestClose, studio]);

  const closeEpisodeRef = useRef(handleBackClose);
  closeEpisodeRef.current = handleBackClose;
  const actionCueIdRef = useRef(actionCueId);
  actionCueIdRef.current = actionCueId;
  const explainSheetCueRef = useRef(explainSheetCue);
  explainSheetCueRef.current = explainSheetCue;

  const viewabilityConfigRef = useRef({ itemVisiblePercentThreshold: 25 });
  const handleViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: Array<{ index?: number | null }> }) => {
      const nextSet = new Set<number>();
      let minIdx = Number.POSITIVE_INFINITY;
      for (const item of viewableItems) {
        if (typeof item.index === 'number') {
          nextSet.add(item.index);
          if (item.index < minIdx) minIdx = item.index;
        }
      }
      viewableCueSetRef.current = nextSet;
      if (Number.isFinite(minIdx)) {
        topVisibleCueIndexRef.current = minIdx;
      }
    }
  ).current;

  const handleTranscriptScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    liveScrollOffsetYRef.current = Math.max(0, e.nativeEvent.contentOffset.y);
  }, []);

  /**
   * 进入篇目时立刻将虚拟化 FlatList 定位到上次退出时的准确位置（0ms 无跳转动画），
   * 彻底告别「进度已在 3 分钟、打开却停在第 1 段，点开始后又猛滚到底部」的割裂感。
   */
  const attemptRestoreInitialScroll = useCallback(() => {
    if (!episode || episode.cues.length === 0) return;
    if (initialScrollRestoredForEpRef.current === episode.id) return;
    const savedTop =
      typeof restoredUiState?.topVisibleCueIndex === 'number'
        ? Math.max(0, Math.min(restoredUiState.topVisibleCueIndex, episode.cues.length - 1))
        : restoredUiState && restoredUiState.activeCueIndex > 0
          ? Math.max(0, Math.min(restoredUiState.activeCueIndex - 1, episode.cues.length - 1))
          : 0;
    const savedOffsetY =
      typeof restoredUiState?.scrollOffsetY === 'number' && restoredUiState.scrollOffsetY > 0
        ? restoredUiState.scrollOffsetY
        : 0;

    initialScrollRestoredForEpRef.current = episode.id;
    topVisibleCueIndexRef.current = savedTop;
    liveScrollOffsetYRef.current = savedOffsetY;

    if (savedTop === 0 && savedOffsetY <= 4) return;
    requestAnimationFrame(() => {
      const list = listRef.current;
      if (!list) return;
      if (savedOffsetY > 4) {
        list.scrollToOffset({ offset: savedOffsetY, animated: false });
      }
      if (savedTop > 0) {
        try {
          list.scrollToIndex({ index: savedTop, viewPosition: 0.04, animated: false });
        } catch {
          // onScrollToIndexFailed 会自动接力定位
        }
      }
    });
  }, [episode, restoredUiState]);

  useEffect(() => {
    initialScrollRestoredForEpRef.current = null;
  }, [episode?.id]);

  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        if (explainSheetCueRef.current !== null) {
          setExplainSheetCue(null);
          return true;
        }
        const sheet = useWordSheetStore.getState();
        if (sheet.payload !== null) {
          sheet.closeWordSheet();
          return true;
        }
        if (actionCueIdRef.current !== null) {
          setActionCueId(null);
          return true;
        }
        closeEpisodeRef.current();
        return true;
      });
      return () => sub.remove();
    }, [])
  );

  const edgeBackResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (evt, gs) =>
          evt.nativeEvent.pageX < 42 &&
          gs.dx > 14 &&
          Math.abs(gs.dx) > Math.abs(gs.dy) * 1.5,
        onPanResponderRelease: (_evt, gs) => {
          if (gs.dx > 56 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.4) {
            hapticSelection();
            closeEpisodeRef.current();
          }
        },
      }),
    []
  );

  // 仅加载用户明确标记过「不熟悉度 > 0」的未标熟单词，在精听中用淡黄底高亮
  const reloadUnfamiliarHighlights = useCallback(() => {
    void listAllWordProgress()
      .then(async (rows) => {
        const ids = rows.filter(r => r.colorTag !== 'mastered_green' && (r.unfamiliarCount ?? 0) > 0)
          .map(r => r.wordId);
        const marked = await getWordsByIds(ids);
        setUnfamiliarWordIds(new Set(marked.map(w => normalizeSpellingKey(w.spelling))));
      })
      .catch(() => undefined);
  }, []);

  // 聚焦会覆盖首次挂载，避免同时查询两遍生词库。
  useFocusEffect(
    useCallback(() => {
      reloadUnfamiliarHighlights();
    }, [episode?.id, reloadUnfamiliarHighlights])
  );

  useEffect(() => {
    const unsubReviewed = eventBus.on('word:reviewed', () => reloadUnfamiliarHighlights());
    const unsubSynced = eventBus.on('sync:completed', () => reloadUnfamiliarHighlights());
    return () => {
      unsubReviewed();
      unsubSynced();
    };
  }, [reloadUnfamiliarHighlights]);

  // 播放自动跟屏：仅在播放过程中切换到新句、或当前播报句不在屏幕可视区时平滑居中，
  // 避免刚进入就已在目标句附近时点播放被强行大幅度拉动
  useEffect(() => {
    const justStartedPlaying = isPlaying && !wasPlayingRef.current;
    wasPlayingRef.current = isPlaying;
    if (!prefs.autoScroll || !isPlaying || totalCues === 0) return;

    const targetIdx = Math.max(0, Math.min(snapshot.activeCueIndex, totalCues - 1));
    const cueChanged = targetIdx !== prevPlayedCueIdxRef.current;
    prevPlayedCueIdxRef.current = targetIdx;

    if (justStartedPlaying && viewableCueSetRef.current.has(targetIdx)) {
      return;
    }
    if (!cueChanged && viewableCueSetRef.current.has(targetIdx)) {
      return;
    }
    try {
      listRef.current?.scrollToIndex({
        index: targetIdx,
        viewPosition: 0.28,
        animated: true,
      });
    } catch {
      // 由 onScrollToIndexFailed 兜底
    }
  }, [isPlaying, prefs.autoScroll, snapshot.activeCueIndex, totalCues]);

  // 切换字幕模式：(英) / (英+中) / (盲听)
  const handleSelectCaptionMode = useCallback(
    async (next: CaptionMode) => {
      setCaptionMode(next);
      setBlindPeekCueId(null);
      if (next === 'en') {
        studio.updatePrefs({ showTranslation: false });
        studio.showToast('已切换为纯外语字幕');
        return;
      }
      if (next === 'blind') {
        studio.updatePrefs({ showTranslation: false });
        studio.showToast('盲听模式：轻点任意句可临时偷看');
        return;
      }

      // 切换为「英+中」：若已有译文直接开启，否则自动调用统一 AI 批量翻译落库
      studio.updatePrefs({ showTranslation: true });
      if (!episode || episode.cues.length === 0) return;
      if (studio.subtitleProgress?.active) return;
      const hasAnyZh = episode.cues.some((c) => (c.zhText ?? '').trim().length > 0);
      if (hasAnyZh) {
        studio.showToast('已开启双语字幕');
        return;
      }
      if (!isAiConfigured(aiSettings)) {
        studio.showToast('本篇暂无内置译文，可在设置配置 AI 自动翻译');
        return;
      }
      setTranslating(true);
      studio.showToast('正在为本篇自动生成双语字幕…');
      try {
        const client = await getAiClient();
        const sourceLines = episode.cues.map((c, i) => `${i + 1}. ${c.enText}`).join('\n');
        const res = await client.chatJson<{ translations?: string[] }>(
          [
            {
              role: 'system',
              content:
                '你是专业翻译助手。将多句外语逐句译成自然简体中文。只返回 JSON：{"translations":["第1句","第2句",...]}，长度与原句完全一致。',
            },
            { role: 'user', content: sourceLines },
          ],
          { temperature: 0.3, maxTokens: 1200 }
        );
        const list = Array.isArray(res.translations) ? res.translations : [];
        if (list.length > 0) {
          const nextCues: SubtitleCue[] = episode.cues.map((c, idx) => ({
            ...c,
            zhText:
              typeof list[idx] === 'string' && list[idx].trim().length > 0
                ? list[idx].trim()
                : c.zhText,
          }));
          await studio.updateEpisodeCues(nextCues);
          studio.showToast('双语字幕已自动生成');
        }
      } catch (err: unknown) {
        studio.showToast(describeAiError(err));
      } finally {
        setTranslating(false);
      }
    },
    [aiSettings, episode, studio]
  );

  // 统计单词在当前精听素材中的出现次数
  const countWordOccurrences = useCallback(
    (normWord: string): number => {
      if (!episode) return 1;
      let count = 0;
      const target = normWord.toLowerCase();
      for (const cue of episode.cues) {
        const tokens = cue.wordTokens ?? tokenizeWithSpans(cue.enText).map((s) => s.token);
        for (const t of tokens) {
          if ((t.normalizedWord ?? '').toLowerCase() === target) count += 1;
        }
      }
      return Math.max(1, count);
    },
    [episode]
  );

  // 单击单词：
  //   - 非当前高亮句：仅选中/切换到该句子
  //   - 当前高亮句：直接高亮该单词并跳到该词音频位置（播放中则从该词续播；暂停则仅高亮不播放）
  const handleTapWord = useCallback(
    (cue: SubtitleCue, cueIndex: number, tokenIndex: number) => {
      setActionCueId(null);
      hapticSelection();
      if (captionMode === 'blind') {
        setBlindPeekCueId((curr) => (curr === cue.id ? null : cue.id));
      }
      if (cueIndex !== activeCueIdx) {
        setMode('listen');
        seekToCue(cueIndex);
        return;
      }
      setMode('listen');
      seekToWord(cueIndex, tokenIndex, isPlaying);
    },
    [activeCueIdx, captionMode, isPlaying, seekToCue, seekToWord, setMode]
  );

  // 长按单词：弹出全 App 唯一「统一查词卡 Sheet」（释义卡片）
  const handleLongPressWord = useCallback(
    (cue: SubtitleCue, cueIndex: number, token: WordTimingToken) => {
      const word = token.normalizedWord ?? normalizeTokenWord(token.text);
      if (!word) return;
      if (isPlaying) togglePlay();
      hapticSelection();
      openWordSheet({
        word,
        contextSentence: cue.enText,
        contextTranslation: cue.zhText,
        source: 'miraa_subtitle',
        occurrenceCount: countWordOccurrences(word),
        onJumpToContext: () => {
          setMode('listen');
          seekToCue(cueIndex);
        },
      });
    },
    [countWordOccurrences, isPlaying, openWordSheet, seekToCue, setMode, togglePlay]
  );

  // 长按句子后的「问 AI」解析：以查词卡片式可收起底部 Sheet 弹出展示，并落库到 cue.aiGrammarNote 方便随时再次打开
  const handleExplainCue = useCallback(
    async (cue: SubtitleCue, forceRegenerate = false) => {
      setActionCueId(null);
      if (isPlaying) togglePlay();
      setExplainSheetCue(cue);

      const existing = aiNotes[cue.id] ?? cue.aiGrammarNote;
      if (!forceRegenerate && existing && existing.trim().length > 0) {
        return;
      }
      if (explainingCueId) return;
      setExplainingCueId(cue.id);
      try {
        const client = await getAiClient();
        const note = (
          await client.chat(
            [
              {
                role: 'system',
                content:
                  '你是 Parro 精听教练。用 3 行精炼中文解析这句话：1) 地道中文译文；2) 关键短语/语法切分；3) 连读与重音提示。控制在 150 字内。',
              },
              { role: 'user', content: cue.enText },
            ],
            { temperature: 0.5, maxTokens: 280 }
          )
        ).trim();
        setAiNotes((prev) => ({ ...prev, [cue.id]: note }));
        if (episode) {
          const nextCues = episode.cues.map((c) =>
            c.id === cue.id ? { ...c, aiGrammarNote: note } : c
          );
          void updateEpisodeCues(nextCues);
        }
      } catch (err: unknown) {
        showToast(describeAiError(err));
      } finally {
        setExplainingCueId(null);
      }
    },
    [aiNotes, episode, explainingCueId, isPlaying, showToast, togglePlay, updateEpisodeCues]
  );

  const handleFavoriteCue = useCallback(
    async (cue: SubtitleCue) => {
      setActionCueId(null);
      hapticSuccess();
      await addFavorite({
        wordId: `cue_${cue.id}`,
        spelling: episode?.title ?? '精听金句',
        kind: 'sentence',
        title: '精听收藏句',
        content: cue.enText,
        translation: cue.zhText,
      });
      showToast('已收藏到「我的 → 词本 → 收藏句」');
    },
    [addFavorite, episode?.title, showToast]
  );

  // 胶囊选项：顶栏字幕模式
  const captionOptions = useMemo<CapsuleExpandOption[]>(
    () =>
      (['en', 'bilingual', 'blind'] as const).map((m) => ({
        id: m,
        label: CAPTION_LABELS[m],
        active: captionMode === m,
        onPress: () => void handleSelectCaptionMode(m),
      })),
    [captionMode, handleSelectCaptionMode]
  );

  // 胶囊选项：播放坞 循环（关 / 单句 / 全文），真正驱动底层引擎循环模式
  const loopOptions = useMemo<CapsuleExpandOption[]>(
    () => [
      {
        id: 'off',
        label: '顺序',
        active: loopMode === 'off',
        onPress: () => {
          setLoopMode('off');
          studio.setLoopMode('off');
          studio.showToast('顺序播放');
        },
      },
      {
        id: 'single',
        label: '单句',
        active: loopMode === 'single',
        onPress: () => {
          setLoopMode('single');
          studio.setLoopMode('single');
          studio.showToast('已开启单句循环');
        },
      },
      {
        id: 'all',
        label: '全文',
        active: loopMode === 'all',
        onPress: () => {
          setLoopMode('all');
          studio.setLoopMode('all');
          studio.showToast('已开启全文循环');
        },
      },
    ],
    [loopMode, studio]
  );

  // 胶囊选项：播放坞 倍速（全部统一三位数 x.xx x，胶囊尺寸完全一致）
  const rateOptions = useMemo<CapsuleExpandOption[]>(
    () =>
      RATE_OPTIONS.map((r) => {
        const label = `${r.toFixed(2)}x`;
        return {
          id: String(r),
          label,
          active: Math.abs(prefs.rate - r) < 0.01,
          onPress: () => {
            studio.setRate(r);
            studio.showToast(`播放倍速：${label}`);
          },
        };
      }),
    [prefs.rate, studio]
  );

  const handlePressCueCard = useCallback(
    (cue: SubtitleCue, cueIndex: number, isActiveCue: boolean) => {
      setActionCueId(null);
      if (captionMode === 'blind') {
        setBlindPeekCueId((curr) => (curr === cue.id ? null : cue.id));
      }
      if (!isActiveCue) {
        setMode('listen');
        seekToCue(cueIndex);
      }
    },
    [captionMode, seekToCue, setMode]
  );

  const handleLongPressCueCard = useCallback((cueId: string) => {
    hapticSelection();
    setActionCueId((curr) => (curr === cueId ? null : cueId));
  }, []);

  const handleEchoCueCard = useCallback(
    (cueIndex: number) => {
      setActionCueId(null);
      void openEcho(cueIndex);
    },
    [openEcho]
  );

  const renderCueItem = useCallback(
    ({ item: cue, index: cueIndex }: { item: SubtitleCue; index: number }) => {
      const isActiveCue = cueIndex === activeCueIdx;
      const isPastCue = cueIndex < activeCueIdx;
      const isBlindHidden = captionMode === 'blind' && blindPeekCueId !== cue.id;
      const showActionBar = actionCueId === cue.id;
      const note = aiNotes[cue.id] ?? cue.aiGrammarNote;
      return (
        <MiraaCueItem
          cue={cue}
          cueIndex={cueIndex}
          isActiveCue={isActiveCue}
          isPastCue={isPastCue}
          activeTokenIndex={isActiveCue ? activeTokenIndex : -1}
          captionMode={captionMode}
          isBlindHidden={isBlindHidden}
          showActionBar={showActionBar}
          note={note}
          isExplaining={explainingCueId === cue.id}
          unfamiliarWordIds={unfamiliarWordIds}
          theme={theme}
          onPressCue={handlePressCueCard}
          onLongPressCue={handleLongPressCueCard}
          onTapWord={handleTapWord}
          onLongPressWord={handleLongPressWord}
          onEchoCue={handleEchoCueCard}
          onExplainCue={handleExplainCue}
          onFavoriteCue={handleFavoriteCue}
        />
      );
    },
    [
      actionCueId,
      activeCueIdx,
      activeTokenIndex,
      aiNotes,
      blindPeekCueId,
      captionMode,
      explainingCueId,
      handleEchoCueCard,
      handleExplainCue,
      handleFavoriteCue,
      handleLongPressCueCard,
      handleLongPressWord,
      handlePressCueCard,
      handleTapWord,
      theme,
      unfamiliarWordIds,
    ]
  );

  if (episode === null) return null;

  const hasMediaDuration = snapshot.sourceKind === 'media' && snapshot.durationMs > 0;
  const cueLabel = snapshot.sourceKind === 'media'
    ? formatMs(snapshot.positionMs) + ' / --:--'
    : (totalCues ? activeCueIdx + 1 : 0) + ' / ' + totalCues;
  const progressRatio = hasMediaDuration
    ? snapshot.positionMs / Math.max(1, snapshot.durationMs)
    : totalCues > 1
      ? activeCueIdx / (totalCues - 1)
      : 0;

  const echoActive = studio.echo.cueId !== null;
  const isRecordingEcho = studio.echo.isRecording || studio.recorderState.isRecording;
  const isLocalTrackAligned = studio.localTrackReady;

  return (
    <SafeAreaView
      {...edgeBackResponder.panHandlers}
      style={[styles.safe, { backgroundColor: theme.bg }]}
      edges={['top', 'bottom', 'left', 'right']}
    >
      {/* ================= 顶栏固定高 48px：← | 标题 | [英+中 ⌄] ================= */}
      <View style={styles.topBar}>
        <Pressable hitSlop={8} style={styles.topBackBtn} onPress={handleBackClose}>
          <LineIcon name="arrow-left" size={20} color={theme.textPrimary} />
        </Pressable>

        <Text style={[styles.topTitle, { color: theme.textPrimary }]} numberOfLines={1}>
          {episode.title}
        </Text>

        <ReaderProgress studio={studio} aligned={isLocalTrackAligned} translating={translating} />
        <CapsuleExpand
          direction="down"
          dropdownWidth={126}
          options={captionOptions}
          renderTrigger={({ open, toggle }) => (
            <Pressable
              hitSlop={4}
              disabled={translating}
              onPress={toggle}
              style={[
                styles.captionPill,
                {
                  backgroundColor: open ? theme.mint : theme.sunken,
                  borderColor: open ? theme.accent : 'transparent',
                },
              ]}
            >
              {translating ? (
                <ActivityIndicator size="small" color={theme.accent} />
              ) : (
                <>
                  <Text
                    style={[
                      styles.captionPillText,
                      { color: open ? theme.onMint : theme.textSecondary },
                    ]}
                  >
                    {CAPTION_LABELS[captionMode]}
                  </Text>
                  <LineIcon
                    name={open ? 'chevron-up' : 'chevron-down'}
                    size={13}
                    color={open ? theme.onMint : theme.textSecondary}
                  />
                </>
              )}
            </Pressable>
          )}
        />
      </View>

      {/* 可折叠视频画面（进入首帧即固定占位，避免视频延迟挂载把正文往下顶跳） */}
      {episode.mediaType === 'video' && episode.localUriOrUrl.length > 0 && (
        <View style={styles.videoSection}>
          {!videoCollapsed && (
            <View style={styles.videoWrap}>
              {studio.videoPlayer !== null ? (
                <VideoView
                  player={studio.videoPlayer}
                  style={styles.videoView}
                  contentFit="contain"
                  nativeControls
                />
              ) : (
                <View style={[styles.videoView, styles.videoPlaceholder]}>
                  <ActivityIndicator size="small" color="#FFFFFF" />
                </View>
              )}
            </View>
          )}
          <Pressable
            style={[styles.collapseChip, { backgroundColor: theme.sunken }]}
            onPress={() => setVideoCollapsed((v) => !v)}
          >
            <LineIcon
              name={videoCollapsed ? 'chevron-down' : 'chevron-up'}
              size={14}
              color={theme.textSecondary}
            />
            <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>
              {videoCollapsed ? '展开视频画面' : '折叠视频'}
            </Text>
          </Pressable>
        </View>
      )}

      {/* ================= 虚拟化字幕流（零卡顿首屏 + 1:1 离开位置还原） ================= */}
      {totalCues === 0 ? (
        <ScrollView contentContainerStyle={styles.emptyBox}>
          <Text style={{ color: theme.textSecondary, fontSize: 14, textAlign: 'center', lineHeight: 22 }}>
            {studio.subtitleProgress?.active
              ? '正在生成字幕，轻点右上方圆环查看进度。'
              : episode.localUriOrUrl.length > 0
                ? '当前音视频尚未生成双语字幕，可由 AI 自动提取本地音轨并按真实声学停顿生成双语字幕。'
                : '当前尚未挂载字幕或正文，粘贴后即可开启逐句精听与点词即查。'}
          </Text>
          {episode.localUriOrUrl.length > 0 && !studio.subtitleProgress?.active && (
            <Button
              label="AI 自动生成双语字幕"
              icon="zap"
              onPress={() => void studio.generateAiSubtitlesForEpisode()}
              style={{ marginTop: 16 }}
            />
          )}
          <Button
            label="粘贴正文 / SRT 字幕"
            icon="edit-3"
            variant={episode.localUriOrUrl.length > 0 ? 'secondary' : 'primary'}
            onPress={onAttachText}
            style={{ marginTop: 12 }}
          />
        </ScrollView>
      ) : (
        <FlatList
          key={episode.id}
          ref={listRef}
          data={episode.cues}
          keyExtractor={(item) => item.id}
          renderItem={renderCueItem}
          contentContainerStyle={styles.transcriptScroll}
          showsVerticalScrollIndicator={false}
          initialNumToRender={8}
          maxToRenderPerBatch={5}
          updateCellsBatchingPeriod={40}
          windowSize={7}
          removeClippedSubviews={Platform.OS === 'android'}
          scrollEventThrottle={64}
          onScroll={handleTranscriptScroll}
          onScrollBeginDrag={() => setActionCueId(null)}
          onLayout={attemptRestoreInitialScroll}
          onContentSizeChange={attemptRestoreInitialScroll}
          viewabilityConfig={viewabilityConfigRef.current}
          onViewableItemsChanged={handleViewableItemsChanged}
          onScrollToIndexFailed={(info) => {
            const approxOffset = Math.max(0, info.averageItemLength * info.index);
            listRef.current?.scrollToOffset({ offset: approxOffset, animated: false });
            setTimeout(() => {
              try {
                listRef.current?.scrollToIndex({
                  index: Math.min(info.index, Math.max(0, episode.cues.length - 1)),
                  viewPosition: 0.08,
                  animated: false,
                });
              } catch {
                // ignore
              }
            }, 60);
          }}
        />
      )}

      {/* ================= 跟读状态浮层胶囊（播放坞正上方，等高轻盈，不弹大窗 — §5.5） ================= */}
      {echoActive && (
        <View
          style={[
            styles.echoCapsule,
            floatingShadow(theme),
            { backgroundColor: theme.card, borderColor: theme.cardBorder },
          ]}
        >
          <Pressable
            hitSlop={4}
            style={[styles.echoBtn, { backgroundColor: theme.sunken }]}
            onPress={studio.echoListen}
          >
            <LineIcon name="volume-2" size={14} color={theme.accent} />
            <Text style={[styles.echoBtnText, { color: theme.textPrimary }]}>原音</Text>
          </Pressable>

          <Pressable
            hitSlop={4}
            style={[
              styles.echoBtn,
              {
                backgroundColor: isRecordingEcho ? theme.semantic.pink.bg : theme.mint,
              },
            ]}
            onPress={() => {
              hapticImpactMedium();
              if (isRecordingEcho) studio.echoStopRecording();
              else studio.echoStartRecording();
            }}
          >
            <LineIcon
              name={isRecordingEcho ? 'square' : 'mic'}
              size={14}
              color={isRecordingEcho ? theme.semantic.pink.fg : theme.onMint}
            />
            <Text
              style={[
                styles.echoBtnText,
                { color: isRecordingEcho ? theme.semantic.pink.fg : theme.onMint },
              ]}
            >
              {isRecordingEcho ? `停止 ${formatMs(studio.recorderState.durationMillis)}` : '录音'}
            </Text>
          </Pressable>

          {studio.echo.recordingUri ? (
            <Pressable
              hitSlop={4}
              style={[styles.echoBtn, { backgroundColor: theme.semantic.mintGreen.bg }]}
              onPress={studio.echoCompare}
            >
              <LineIcon name="repeat" size={14} color={theme.semantic.mintGreen.fg} />
              <Text style={[styles.echoBtnText, { color: theme.semantic.mintGreen.fg }]}>对比</Text>
            </Pressable>
          ) : null}

          <Pressable hitSlop={8} style={styles.echoClose} onPress={studio.closeEcho}>
            <LineIcon name="x" size={16} color={theme.textSecondary} />
          </Pressable>
        </View>
      )}

      {/* ================= 固定高度悬浮播放坞（5 键 + 进度条，向上浮层外展胶囊） ================= */}
      {(totalCues > 0 || snapshot.sourceKind === 'media') && (
        <View
          style={[
            styles.playerDock,
            floatingShadow(theme),
            {
              backgroundColor: theme.glassBg,
              borderColor: theme.mode === 'dark' ? theme.cardBorder : theme.glassBorder,
            },
          ]}
        >
          <View style={styles.controlsRow}>
            {/* 1. 循环（与倍速完全等大的 64×34 胶囊，向上弹出统一尺寸选项） */}
            <CapsuleExpand
              direction="up"
              capsuleHeight={34}
              uniformOptionWidth={64}
              options={loopOptions}
              renderTrigger={({ open, toggle }) => (
                <Pressable
                  hitSlop={6}
                  onPress={toggle}
                  style={[
                    styles.uniformDockPill,
                    {
                      backgroundColor:
                        open || loopMode !== 'off' ? theme.mint : theme.sunken,
                    },
                  ]}
                >
                  <LineIcon
                    name="repeat"
                    size={14}
                    color={loopMode !== 'off' || open ? theme.onMint : theme.textSecondary}
                  />
                  <Text
                    style={{
                      color: loopMode !== 'off' || open ? theme.onMint : theme.textSecondary,
                      fontSize: 11,
                      fontWeight: '700',
                    }}
                  >
                    {loopMode === 'single' ? '单句' : loopMode === 'all' ? '全文' : '顺序'}
                  </Text>
                </Pressable>
              )}
            />

            {/* 2. 上一句 */}
            <Pressable
              hitSlop={6}
              disabled={!totalCues}
              style={styles.dockBtn}
              onPress={() => {
                hapticSelection();
                studio.prevCue();
              }}
            >
              <LineIcon name="skip-back" size={19} color={totalCues ? theme.textPrimary : theme.textTertiary} />
            </Pressable>

            {/* 3. 主播放 / 暂停（mint 浅马卡龙底 + onMint 深色图标） */}
            <Pressable
              hitSlop={4}
              style={({ pressed }) => [
                styles.playMainBtn,
                {
                  backgroundColor: theme.mint,
                  transform: [{ scale: pressed ? 0.94 : 1 }],
                },
              ]}
              onPress={() => {
                hapticSelection();
                if (prefs.mode !== 'listen') studio.setMode('listen');
                studio.togglePlay();
              }}
            >
              {snapshot.ttsPreparing ? (
                <ActivityIndicator size="small" color={theme.onMint} />
              ) : (
                <LineIcon name={isPlaying ? 'pause' : 'play'} size={20} color={theme.onMint} />
              )}
            </Pressable>

            {/* 4. 下一句 */}
            <Pressable
              hitSlop={6}
              disabled={!totalCues}
              style={styles.dockBtn}
              onPress={() => {
                hapticSelection();
                studio.nextCue();
              }}
            >
              <LineIcon name="skip-forward" size={19} color={totalCues ? theme.textPrimary : theme.textTertiary} />
            </Pressable>

            {/* 5. 倍速（与循环完全等大的 64×34 胶囊，三位数 x.xx x，向上弹出统一尺寸选项） */}
            <CapsuleExpand
              direction="up"
              capsuleHeight={34}
              uniformOptionWidth={64}
              options={rateOptions}
              renderTrigger={({ open, toggle }) => (
                <Pressable
                  hitSlop={6}
                  onPress={toggle}
                  style={[
                    styles.uniformDockPill,
                    { backgroundColor: open ? theme.mint : theme.sunken },
                  ]}
                >
                  <Text
                    style={{
                      color: open ? theme.onMint : theme.textPrimary,
                      fontSize: 12,
                      fontWeight: '700',
                    }}
                  >
                    {prefs.rate.toFixed(2)}x
                  </Text>
                </Pressable>
              )}
            />
          </View>

          <PlayerScrubBar
            durationMs={hasMediaDuration ? snapshot.durationMs : 0}
            cueLabel={cueLabel}
            progressRatio={progressRatio}
            onScrubToRatio={(r) => {
              if (prefs.mode !== 'listen') studio.setMode('listen');
              if (hasMediaDuration) studio.seekToTime(r * snapshot.durationMs);
              else if (totalCues) studio.seekToCue(Math.round(r * (totalCues - 1)));
            }}
          />
        </View>
      )}
      <SentenceExplainSheet
        cue={explainSheetCue}
        note={explainSheetCue ? (aiNotes[explainSheetCue.id] ?? explainSheetCue.aiGrammarNote ?? null) : null}
        loading={explainSheetCue !== null && explainingCueId === explainSheetCue.id}
        onClose={() => setExplainSheetCue(null)}
        onRegenerate={(targetCue) => void handleExplainCue(targetCue, true)}
        onListenCue={(targetCue) => {
          const idx = episode.cues.findIndex((c) => c.id === targetCue.id);
          if (idx >= 0) {
            studio.setMode('listen');
            void studio.openEcho(idx);
          }
        }}
        onFavoriteCue={(targetCue) => void handleFavoriteCue(targetCue)}
      />
      <ToastBanner message={studio.toast} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, width: '100%', maxWidth: '100%', overflow: 'hidden' },
  topBar: {
    height: 48,
    width: '100%',
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  topBackBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topTitle: {
    flex: 1,
    fontSize: 17,
    fontWeight: '700',
  },
  captionPill: {
    height: 34,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  captionPillText: {
    fontSize: 13,
    fontWeight: '600',
  },
  videoSection: {
    paddingHorizontal: 20,
    paddingBottom: 6,
    alignItems: 'center',
  },
  videoWrap: {
    width: '100%',
    borderRadius: radius.md,
    overflow: 'hidden',
    backgroundColor: '#000',
    marginBottom: 6,
  },
  videoView: {
    width: '100%',
    height: 184,
  },
  videoPlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#111822',
  },
  collapseChip: {
    height: 26,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  emptyBox: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  transcriptScroll: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 20,
  },
  cueItemWrap: {
    marginBottom: 12,
  },
  cueActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 6,
    paddingLeft: 4,
  },
  cueActionPill: {
    height: 36,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  cueActionText: {
    fontSize: 13,
    fontWeight: '600',
  },
  cueCard: {
    borderRadius: radius.lg,
    flexDirection: 'row',
    overflow: 'hidden',
    paddingVertical: 14,
    paddingRight: 14,
    paddingLeft: 12,
  },
  activeCueBar: {
    width: 3,
    borderRadius: 2,
    marginRight: 10,
  },
  cueInner: {
    flex: 1,
  },
  wordsFlow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    columnGap: 4,
    rowGap: 6,
  },
  tokenPill: {
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 8,
  },
  wordText: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '500',
  },
  wordTextActive: {
    fontSize: 19,
    lineHeight: 27,
    fontWeight: '700',
  },
  rubyRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  rubyCol: {
    alignItems: 'center',
  },
  furigana: {
    fontSize: 10,
    lineHeight: 13,
    fontWeight: '600',
  },
  zhText: {
    fontSize: 13,
    lineHeight: 20,
    marginTop: 8,
    paddingHorizontal: 3,
  },
  blindBar: {
    height: 38,
    borderRadius: radius.md,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  aiNoteChip: {
    marginTop: 8,
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  aiNoteChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  echoCapsule: {
    marginHorizontal: 20,
    marginTop: 6,
    height: 46,
    borderRadius: radius.pill,
    borderWidth: 1,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  echoBtn: {
    flex: 1,
    height: 34,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  echoBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  echoClose: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playerDock: {
    marginHorizontal: 16,
    marginTop: 8,
    marginBottom: 10,
    height: 94,
    borderRadius: radius.xl,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 10,
    justifyContent: 'space-between',
  },
  controlsRow: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  dockBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playMainBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  uniformDockPill: {
    width: 64,
    height: 34,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  ratePill: {
    height: 34,
    width: 64,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scrubRow: {
    paddingRight: 7,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  scrubTouchWrap: {
    flex: 1,
    height: 22,
    justifyContent: 'center',
    position: 'relative',
  },
  scrubTrack: {
    height: 4,
    borderRadius: 2,
    overflow: 'hidden',
  },
  scrubFill: {
    height: '100%',
    borderRadius: 2,
  },
  scrubThumb: {
    position: 'absolute',
    top: 4,
    marginLeft: -7,
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 2,
  },
  timeText: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
});
