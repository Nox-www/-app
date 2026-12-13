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

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { VideoView } from 'expo-video';

import { LineIcon } from '@core/components/LineIcon';
import type { SubtitleCue, WordTimingToken } from '@core/contracts/types';
import { listAllWordProgress, wordIdForSpelling } from '@core/database/repositories';
import { useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { floatingShadow, radius } from '@core/theme/theme';
import {
  Button,
  CapsuleExpand,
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
}

// ==========================================================
// 进度拖动条
// ==========================================================

function PlayerScrubBar({
  rightLabel,
  progressRatio,
  onScrubToRatio,
}: {
  rightLabel: string;
  progressRatio: number;
  onScrubToRatio: (ratio: number) => void;
}) {
  const theme = useAppTheme();
  const widthRef = useRef(220);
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
      <View
        style={styles.scrubTouchWrap}
        onLayout={(e) => {
          const w = e.nativeEvent.layout.width;
          if (w > 20) widthRef.current = w;
        }}
        {...panResponder.panHandlers}
      >
        <View style={[styles.scrubTrack, { backgroundColor: theme.sunken }]}>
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
      <Text style={[styles.timeText, { color: theme.textSecondary }]}>{rightLabel}</Text>
    </View>
  );
}

// ==========================================================
// 主播放器
// ==========================================================

export function MiraaReaderScreen({ studio, onAttachText }: MiraaReaderScreenProps) {
  const theme = useAppTheme();
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);
  const addFavorite = useUserContentStore((s) => s.addFavorite);

  const { episode, prefs, snapshot } = studio;

  const [captionMode, setCaptionMode] = useState<CaptionMode>(() =>
    prefs.showTranslation ? 'bilingual' : 'en'
  );
  const [loopMode, setLoopMode] = useState<LoopMode>('off');
  const [translating, setTranslating] = useState(false);
  const [blindPeekCueId, setBlindPeekCueId] = useState<string | null>(null);
  const [actionCueId, setActionCueId] = useState<string | null>(null);
  const [aiNotes, setAiNotes] = useState<Record<string, string>>({});
  const [explainingCueId, setExplainingCueId] = useState<string | null>(null);
  const [notebookWordIds, setNotebookWordIds] = useState<Set<string>>(() => new Set());
  const [videoCollapsed, setVideoCollapsed] = useState(false);

  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const cueOffsetsRef = useRef<Map<number, number>>(new Map());

  const isPlaying = snapshot.status === 'playing';
  const totalCues = episode?.cues.length ?? 0;
  const activeCueIdx = Math.max(0, Math.min(snapshot.activeCueIndex, Math.max(0, totalCues - 1)));
  // 暂停状态下点击句子中的单词时同样保持高亮显示
  const activeTokenIndex = snapshot.activeTokenIndex;

  // 三级菜单（播放器）返回二级菜单（素材库）：Android 硬件返回键 + 左边缘右滑手势
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      studio.closeEpisode();
      return true;
    });
    return () => sub.remove();
  }, [studio]);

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
            studio.closeEpisode();
          }
        },
      }),
    [studio]
  );

  // 加载今日待背/生词表，以 lemon 底标出
  useEffect(() => {
    void listAllWordProgress()
      .then((rows) => {
        const ids = new Set<string>();
        for (const r of rows) {
          if (
            r.inVocabNotebook ||
            r.colorTag === 'fuzzy_yellow' ||
            r.colorTag === 'unfamiliar_red' ||
            (r.unfamiliarCount ?? 0) > 0
          ) {
            ids.add(r.wordId);
          }
        }
        setNotebookWordIds(ids);
      })
      .catch(() => undefined);
  }, [episode?.id]);

  // 自动滚屏到当前句
  useEffect(() => {
    if (!prefs.autoScroll || !isPlaying) return;
    const y = cueOffsetsRef.current.get(snapshot.activeCueIndex);
    if (y !== undefined) {
      scrollRef.current?.scrollTo({ y: Math.max(0, y - 90), animated: true });
    }
  }, [isPlaying, prefs.autoScroll, snapshot.activeCueIndex]);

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
        studio.setMode('listen');
        studio.seekToCue(cueIndex);
        return;
      }
      studio.setMode('listen');
      studio.seekToWord(cueIndex, tokenIndex, isPlaying);
    },
    [activeCueIdx, captionMode, isPlaying, studio]
  );

  // 长按单词：弹出全 App 唯一「统一查词卡 Sheet」（释义卡片）
  const handleLongPressWord = useCallback(
    (cue: SubtitleCue, cueIndex: number, token: WordTimingToken) => {
      const word = token.normalizedWord ?? normalizeTokenWord(token.text);
      if (!word) return;
      if (isPlaying) studio.togglePlay();
      hapticSelection();
      openWordSheet({
        word,
        contextSentence: cue.enText,
        contextTranslation: cue.zhText,
        source: 'miraa_subtitle',
        occurrenceCount: countWordOccurrences(word),
        onJumpToContext: () => {
          studio.setMode('listen');
          studio.seekToCue(cueIndex);
        },
      });
    },
    [countWordOccurrences, isPlaying, openWordSheet, studio]
  );

  // 长按句子后的「问 AI」解析
  const handleExplainCue = useCallback(
    async (cue: SubtitleCue) => {
      setActionCueId(null);
      if (explainingCueId) return;
      if (aiNotes[cue.id]) {
        studio.showToast('该句已生成 AI 精讲');
        return;
      }
      setExplainingCueId(cue.id);
      try {
        const client = await getAiClient();
        const note = await client.chat(
          [
            {
              role: 'system',
              content:
                '你是 Parro 精听教练。用 3 行精炼中文解析这句话：1) 地道中文译文；2) 关键短语/语法切分；3) 连读与重音提示。控制在 120 字内。',
            },
            { role: 'user', content: cue.enText },
          ],
          { temperature: 0.5, maxTokens: 240 }
        );
        setAiNotes((prev) => ({ ...prev, [cue.id]: note.trim() }));
      } catch (err: unknown) {
        studio.showToast(describeAiError(err));
      } finally {
        setExplainingCueId(null);
      }
    },
    [aiNotes, explainingCueId, studio]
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
      studio.showToast('已收藏到「我的 → 词本 → 收藏句」');
    },
    [addFavorite, episode?.title, studio]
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

  if (episode === null) return null;

  const hasMediaDuration = snapshot.sourceKind === 'media' && snapshot.durationMs > 0;
  const rightTimeLabel = hasMediaDuration
    ? formatMs(snapshot.durationMs)
    : `${Math.min(activeCueIdx + 1, Math.max(1, totalCues))}/${totalCues}`;
  const progressRatio = hasMediaDuration
    ? snapshot.positionMs / Math.max(1, snapshot.durationMs)
    : totalCues > 1
      ? activeCueIdx / (totalCues - 1)
      : 0;

  const echoActive = studio.echo.cueId !== null;
  const isRecordingEcho = studio.echo.isRecording || studio.recorderState.isRecording;
  const isLocalTrackAligned =
    episode.localUriOrUrl.length === 0 &&
    episode.cues.length > 0 &&
    episode.cues.every(
      (c) =>
        Array.isArray(c.wordTokens) &&
        c.wordTokens.some((t) => typeof t.endMs === 'number' && t.endMs > (t.startMs ?? 0))
    );

  return (
    <SafeAreaView
      {...edgeBackResponder.panHandlers}
      style={[styles.safe, { backgroundColor: theme.bg }]}
      edges={['top']}
    >
      {/* ================= 顶栏固定高 48px：← | 标题 | [英+中 ⌄] ================= */}
      <View style={styles.topBar}>
        <Pressable hitSlop={8} style={styles.topBackBtn} onPress={studio.closeEpisode}>
          <LineIcon name="arrow-left" size={20} color={theme.textPrimary} />
        </Pressable>

        <Text style={[styles.topTitle, { color: theme.textPrimary }]} numberOfLines={1}>
          {episode.title}
        </Text>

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

      {/* 有本地音视频且正在进行本地 VAD 抽轨 + 流式并发生成双语字幕时：实时流式进度横幅 */}
      {episode.localUriOrUrl.length > 0 && studio.generatingSubtitles !== null && (
        <View style={styles.trackSyncBannerWrap}>
          <View
            style={[
              styles.trackSyncBanner,
              {
                backgroundColor: theme.accentSoft,
                borderColor: theme.cardBorder,
              },
            ]}
          >
            <ActivityIndicator size="small" color={theme.accent} />
            <Text
              style={{ color: theme.accent, fontSize: 12, fontWeight: '600', flex: 1 }}
              numberOfLines={1}
            >
              {studio.generatingSubtitles}
            </Text>
          </View>
        </View>
      )}

      {/* 无自带音视频文件时：一键生成永久本地音轨并校准词级同步条 */}
      {episode.localUriOrUrl.length === 0 && totalCues > 0 && prefs.ai.remoteTtsEnabled && (
        <View style={styles.trackSyncBannerWrap}>
          <Pressable
            disabled={studio.preparingTrack !== null}
            onPress={() => {
              hapticSelection();
              void studio.prepareLocalAudioTrack();
            }}
            style={[
              styles.trackSyncBanner,
              {
                backgroundColor: isLocalTrackAligned ? theme.semantic.mintGreen.bg : theme.accentSoft,
                borderColor: isLocalTrackAligned ? theme.semantic.mintGreen.border : theme.cardBorder,
              },
            ]}
          >
            {studio.preparingTrack !== null ? (
              <ActivityIndicator size="small" color={theme.accent} />
            ) : (
              <LineIcon
                name={isLocalTrackAligned ? 'check-circle' : 'download-cloud'}
                size={14}
                color={isLocalTrackAligned ? theme.semantic.mintGreen.fg : theme.accent}
              />
            )}
            <Text
              style={{
                color: isLocalTrackAligned ? theme.semantic.mintGreen.fg : theme.accent,
                fontSize: 12,
                fontWeight: '600',
              }}
              numberOfLines={1}
            >
              {studio.preparingTrack ??
                (isLocalTrackAligned
                  ? '本地音轨已永久缓存并完成词级对齐 · 重开秒播'
                  : '一键生成永久本地音轨并自动校准音画同步')}
            </Text>
          </Pressable>
        </View>
      )}

      {/* 可折叠视频画面（仅视频素材） */}
      {episode.mediaType === 'video' && studio.videoPlayer !== null && (
        <View style={styles.videoSection}>
          {!videoCollapsed && (
            <View style={styles.videoWrap}>
              <VideoView
                player={studio.videoPlayer}
                style={styles.videoView}
                contentFit="contain"
                nativeControls
              />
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

      {/* ================= 字幕流（点句跳播 / 点词查词 / 长按浮出跟读问AI收藏） ================= */}
      {totalCues === 0 ? (
        <View style={styles.emptyBox}>
          <Text style={{ color: theme.textSecondary, fontSize: 14, textAlign: 'center', lineHeight: 22 }}>
            {studio.generatingSubtitles !== null
              ? `${studio.generatingSubtitles}\n前几句识别完成后将即刻刷出，可边播边看双语字幕…`
              : episode.localUriOrUrl.length > 0
                ? '当前音视频尚未生成双语字幕，可由 AI 自动提取本地音轨并按真实声学停顿生成双语字幕。'
                : '当前尚未挂载字幕或正文，粘贴后即可开启逐句精听与点词即查。'}
          </Text>
          {episode.localUriOrUrl.length > 0 && studio.generatingSubtitles === null && (
            <Button
              label="AI 自动生成双语字幕（本地 VAD 精准对齐）"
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
        </View>
      ) : (
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={styles.transcriptScroll}
          showsVerticalScrollIndicator={false}
          onScrollBeginDrag={() => setActionCueId(null)}
        >
          {episode.cues.map((cue, cueIndex) => {
            const isActiveCue = cueIndex === activeCueIdx;
            const isPastCue = cueIndex < activeCueIdx;
            const isBlindHidden = captionMode === 'blind' && blindPeekCueId !== cue.id;
            const showActionBar = actionCueId === cue.id;
            const tokens = cue.wordTokens ?? tokenizeWithSpans(cue.enText).map((s) => s.token);
            const note = aiNotes[cue.id] ?? cue.aiGrammarNote;

            return (
              <View
                key={cue.id}
                onLayout={(e) => cueOffsetsRef.current.set(cueIndex, e.nativeEvent.layout.y)}
              >
                {/* 长按该句时在上方浮出 3 颗等高独立胶囊：(跟读) (问 AI) (收藏) */}
                {showActionBar && (
                  <View style={styles.cueActionRow}>
                    <Pressable
                      hitSlop={4}
                      style={[
                        styles.cueActionPill,
                        floatingShadow(theme),
                        { backgroundColor: theme.mint, borderColor: theme.accent },
                      ]}
                      onPress={() => {
                        setActionCueId(null);
                        void studio.openEcho(cueIndex);
                      }}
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
                      onPress={() => void handleExplainCue(cue)}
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
                      onPress={() => void handleFavoriteCue(cue)}
                    >
                      <LineIcon name="star" size={14} color={theme.semantic.lemon.fg} />
                      <Text style={[styles.cueActionText, { color: theme.textPrimary }]}>收藏</Text>
                    </Pressable>
                  </View>
                )}

                <Pressable
                  onPress={() => {
                    setActionCueId(null);
                    if (captionMode === 'blind') {
                      setBlindPeekCueId((curr) => (curr === cue.id ? null : cue.id));
                    }
                    if (!isActiveCue) {
                      studio.setMode('listen');
                      studio.seekToCue(cueIndex);
                    }
                  }}
                  onLongPress={() => {
                    hapticSelection();
                    setActionCueId((curr) => (curr === cue.id ? null : cue.id));
                  }}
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
                            (norm !== undefined &&
                              (KEY_ACADEMIC_WORDS.has(norm) ||
                                notebookWordIds.has(wordIdForSpelling(norm)))) ||
                            (token.text.includes('[') && token.text.length >= 6);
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
                              onPress={() => handleTapWord(cue, cueIndex, tokenIndex)}
                              onLongPress={() => handleLongPressWord(cue, cueIndex, token)}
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

                    {explainingCueId === cue.id && (
                      <View style={[styles.aiNoteBox, { backgroundColor: theme.semantic.lilac.bg }]}>
                        <ActivityIndicator size="small" color={theme.semantic.lilac.fg} />
                        <Text style={{ color: theme.semantic.lilac.fg, fontSize: 12, marginLeft: 8 }}>
                          AI 正在解析句式与连读…
                        </Text>
                      </View>
                    )}

                    {note ? (
                      <View style={[styles.aiNoteBox, { backgroundColor: theme.semantic.lilac.bg }]}>
                        <Text style={{ color: theme.semantic.lilac.fg, fontSize: 13, lineHeight: 20 }}>
                          {note}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </Pressable>
              </View>
            );
          })}
        </ScrollView>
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
      {totalCues > 0 && (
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
              style={styles.dockBtn}
              onPress={() => {
                hapticSelection();
                studio.prevCue();
              }}
            >
              <LineIcon name="skip-back" size={19} color={theme.textPrimary} />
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
              style={styles.dockBtn}
              onPress={() => {
                hapticSelection();
                studio.nextCue();
              }}
            >
              <LineIcon name="skip-forward" size={19} color={theme.textPrimary} />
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
            rightLabel={rightTimeLabel}
            progressRatio={progressRatio}
            onScrubToRatio={(r) => {
              const targetIdx = Math.min(
                totalCues - 1,
                Math.max(0, Math.round(r * (totalCues - 1)))
              );
              studio.setMode('listen');
              studio.seekToCue(targetIdx);
            }}
          />
        </View>
      )}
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
  trackSyncBannerWrap: {
    paddingHorizontal: 18,
    paddingBottom: 6,
  },
  trackSyncBanner: {
    height: 32,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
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
  collapseChip: {
    height: 26,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  emptyBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  transcriptScroll: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 150,
    gap: 12,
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
  aiNoteBox: {
    marginTop: 10,
    padding: 12,
    borderRadius: radius.md,
    flexDirection: 'row',
    alignItems: 'center',
  },
  echoCapsule: {
    position: 'absolute',
    left: 20,
    right: 20,
    bottom: 112,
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
    position: 'absolute',
    left: 20,
    right: 20,
    bottom: 10,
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
    minWidth: 38,
    textAlign: 'right',
  },
});
