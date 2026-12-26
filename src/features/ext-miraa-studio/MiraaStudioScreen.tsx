/**
 * src/features/ext-miraa-studio/MiraaStudioScreen.tsx
 * --------------------------------------------------------
 * Parro V3.2 精听 · 素材库（§5.4）：
 *   - 顶栏固定高 48px：左「精听」，右 [＋] 向左浮层弹出 3 颗独立 36px 胶囊 (媒体) (文档) (粘贴)
 *   - 筛选胶囊 [全部 ⌄] 向右浮层弹出 (全部) (视频) (音频) (文章)
 *   - 「继续收听」卡片 + 两列马卡龙柔和色块封面网格（长按删除）
 *   - 全程复用全局 useAppTheme() 冰川奶蓝马卡龙动态主题与唯一合法导入预览 Sheet
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useFocusEffect, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon, type LineIconName } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius, spacing, type AppTheme } from '@core/theme/theme';
import {
  Button,
  CapsuleExpand,
  EmptyState,
  ToastBanner,
  computeFlipCardTransform,
  hapticSelection,
  usePortal,
  type CardRect,
  type CapsuleExpandOption,
} from '@core/ui';

import { MiraaReaderScreen } from './MiraaReaderScreen';
import { formatMs } from './textUtils';
import type { EpisodeSummary } from './types';
import { useMiraaStudio } from './useMiraaStudio';

export interface MiraaPalette {
  pageBg: string;
  cardBg: string;
  cardInner: string;
  dockBg: string;
  dockBorder: string;
  accent: string;
  accentSoft: string;
  limeBtn: string;
  onLime: string;
  highlightYellow: string;
  highlightYellowText: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  divider: string;
  videoThumbBg: string;
}

export function getMiraaPalette(theme: AppTheme): MiraaPalette {
  return {
    pageBg: theme.bg,
    cardBg: theme.card,
    cardInner: theme.sunken,
    dockBg: theme.glassBg,
    dockBorder: theme.mode === 'dark' ? theme.cardBorder : theme.glassBorder,
    accent: theme.accent,
    accentSoft: theme.accentSoft,
    limeBtn: theme.mint,
    onLime: theme.onMint,
    highlightYellow: theme.semantic.lemon.bg,
    highlightYellowText: theme.semantic.lemon.fg,
    textPrimary: theme.textPrimary,
    textSecondary: theme.textSecondary,
    textTertiary: theme.textTertiary,
    divider: theme.cardBorder,
    videoThumbBg: theme.mode === 'dark' ? '#101820' : '#1E3448',
  };
}

const DEMO_ESSAY_TITLE = 'Habit Stacking · 习惯叠加精听';
const DEMO_ESSAY_TEXT = [
  'You can stack a new habit on top of an existing one.',
  '你可以把一个新习惯叠加在已有的旧习惯之上。',
  '',
  'Listen to the whole passage first, then tap any word to inspect its meaning.',
  '先完整盲听一遍全文，然后轻点任意单词即可随时查词。',
  '',
  'Small consistent routines lead to sustainable progress without overwhelming willpower.',
  '微小而稳定的日常习惯能带来可持续的进步，而不会过度消耗意志力。',
  '',
  'From a pragmatic perspective, eliminating trivial distractions makes deep focus effortless.',
  '从务实的角度来看，排除琐碎干扰能让深度专注变得自然而轻松。',
].join('\n');

const DEMO_JP_TITLE = '朝の習慣（日文假名注音）';
const DEMO_JP_TEXT = [
  '毎朝[まいあさ] 早[はや] く 起[お] きて、 新鮮[しんせん] な 空気[くうき] を 吸[す] います。',
  '每天清晨早起，呼吸清新的空气。',
  '',
  '静[しず] かな 部屋[へや] で 言葉[ことば] を 少[すこ] しずつ 覚[おぼ] える 時間[じかん] が 好[す] きです。',
  '我喜欢在安静的房间里一点一点记单词的时光。',
].join('\n');

type FilterKind = 'all' | 'video' | 'audio' | 'article';

const FILTER_LABELS: Record<FilterKind, string> = {
  all: '全部',
  video: '视频',
  audio: '音频',
  article: '文章',
};

function matchesFilter(ep: EpisodeSummary, filter: FilterKind): boolean {
  if (filter === 'all') return true;
  const isVideo = ep.mediaType === 'video' || ep.sourceType === 'video';
  if (filter === 'video') return isVideo;
  if (filter === 'audio') return ep.sourceType === 'audio' && !isVideo;
  return ep.sourceType !== 'video' && ep.sourceType !== 'audio';
}

function coverIconFor(ep: EpisodeSummary): LineIconName {
  if (ep.mediaType === 'video' || ep.sourceType === 'video') return 'film';
  if (ep.sourceType === 'audio') return 'headphones';
  if (ep.sourceType === 'image_ocr') return 'image';
  return 'file-text';
}

type CardVisual = { isContinue: boolean; coverBg: string; coverFg: string };

interface EpisodeCardProps {
  item: EpisodeSummary;
  visual: CardVisual;
  theme: AppTheme;
}

// 素材库和展开层复用同一份封面和标题，长标题的行数和起始位置也保持一致。
function EpisodeCardBody({ item, visual, theme }: EpisodeCardProps) {
  const meta = item.durationMs > 0 ? formatMs(item.durationMs) : `${item.cueCount} 句`;
  if (visual.isContinue) {
    return (
      <>
        <View style={styles.continueLeft}>
          <Text style={[styles.continueLabel, { color: theme.accent }]}>继续收听</Text>
          <Text style={[styles.continueTitle, { color: theme.textPrimary }]} numberOfLines={1}>
            {item.title}
          </Text>
          <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4 }}>
            {item.durationMs > 0 ? meta : `${meta}精听`}
          </Text>
        </View>
        <View style={[styles.continuePlay, { backgroundColor: visual.coverBg }]}>
          <LineIcon name="play" size={18} color={visual.coverFg} />
        </View>
      </>
    );
  }
  return (
    <>
      <View style={[styles.coverBlock, { backgroundColor: visual.coverBg }]}>
        <LineIcon name={coverIconFor(item)} size={22} color={visual.coverFg} />
        <Text style={[styles.coverMeta, { color: visual.coverFg }]}>{meta}</Text>
      </View>
      <Text style={[styles.cardTitle, { color: theme.textPrimary }]} numberOfLines={2}>
        {item.title}
      </Text>
    </>
  );
}

interface ZoomProps extends EpisodeCardProps {
  rect: CardRect;
  hostWidth: number;
  hostHeight: number;
  progress: SharedValue<number>;
  opacity: SharedValue<number>;
  onReady: () => void;
}

/** 在根浮层上展开，底部导航栏的显隐不会改变动画的坐标系。 */
function EpisodeCardZoom({
  item, visual, theme, rect, hostWidth, hostHeight, progress, opacity, onReady,
}: ZoomProps) {
  const { startTx, startTy, startSx, startSy } = computeFlipCardTransform(
    rect, { width: hostWidth, height: hostHeight }
  );
  const previewScale = Math.min(1.65, hostWidth / rect.width, hostHeight / rect.height);
  const layer = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const dim = useAnimatedStyle(() => ({ opacity: progress.value * 0.24 }));
  const surface = useAnimatedStyle(() => {
    const remaining = 1 - progress.value;
    return {
      borderRadius: radius.lg * remaining,
      transform: [
        { translateX: startTx * remaining },
        { translateY: startTy * remaining },
        { scaleX: 1 - (1 - startSx) * remaining },
        { scaleY: 1 - (1 - startSy) * remaining },
      ],
    };
  });
  // 纸面按宽高分别展开，封面和文字等比放大，避免文字被纵向拉长。
  const preview = useAnimatedStyle(() => {
    const remaining = 1 - progress.value;
    return {
      transform: [
        { translateX: startTx * remaining },
        { translateY: startTy * remaining },
        { scale: 1 + (previewScale - 1) * progress.value },
      ],
    };
  });

  return (
    <Animated.View style={[styles.zoomOverlay, layer]} onLayout={onReady}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.zoomDim, dim]} />
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: theme.card }, surface]} />
      <Animated.View
        renderToHardwareTextureAndroid
        style={[
          visual.isContinue ? styles.continueCard : styles.gridCard,
          { width: rect.width, height: rect.height, borderColor: 'transparent' },
          preview,
        ]}
      >
        <EpisodeCardBody item={item} visual={visual} theme={theme} />
      </Animated.View>
    </Animated.View>
  );
}

interface ReaderZoom {
  close: () => void;
  reveal: () => void;
}

export function MiraaStudioScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const studio = useMiraaStudio();

  const [filter, setFilter] = useState<FilterKind>('all');
  const [pasteVisible, setPasteVisible] = useState(false);
  const [pastePurpose, setPastePurpose] = useState<'import' | 'attach'>('import');
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteBody, setPasteBody] = useState('');

  // 长按素材卡片弹出的统一马卡龙「修改名称 / 删除素材」弹窗状态
  const [manageTarget, setManageTarget] = useState<EpisodeSummary | null>(null);
  const [manageTitleDraft, setManageTitleDraft] = useState('');

  // 选择媒体/文档文件后弹出的「命名并选择导入模式」弹窗草稿
  const [importTitleDraft, setImportTitleDraft] = useState('');

  const portal = usePortal();
  const zoomKey = React.useId();
  const cardViewRefs = useRef<Record<string, React.ComponentRef<typeof View> | null>>({});
  const zoomRef = useRef<ReaderZoom | null>(null);
  const libraryHeight = useRef<number | undefined>(undefined);
  const [lockedHeight, setLockedHeight] = useState<number>();
  const measurementRef = useRef(0);
  const [readerContentMounted, setReaderContentMounted] = useState(true);
  const progress = useSharedValue(0);
  const opacity = useSharedValue(1);
  const { episode, pendingImport, openEpisode, closeEpisode, showToast } = studio;

  useEffect(() => () => {
    measurementRef.current++;
    zoomRef.current = null;
    cancelAnimation(progress);
    cancelAnimation(opacity);
    portal.unmount(zoomKey);
  }, [opacity, portal, progress, zoomKey]);

  const handleOpenEpisodeFromCard = useCallback(
    (item: EpisodeSummary, cardKey: string, visual: CardVisual) => {
      if (zoomRef.current) return;
      hapticSelection();
      const node = cardViewRefs.current[cardKey];
      const request = ++measurementRef.current;
      if (!node) {
        void openEpisode(item.id).catch(() => showToast('打开素材失败，请重试'));
        return;
      }

      portal.measureAnchor(node, ({ x, y, width, height, hostWidth, hostHeight }) => {
        if (request !== measurementRef.current || zoomRef.current) return;
        if (width <= 0 || height <= 0 || hostWidth <= 0 || hostHeight <= 0) {
          void openEpisode(item.id).catch(() => showToast('打开素材失败，请重试'));
          return;
        }

        let phase: 'measured' | 'opening' | 'expanded' | 'revealing' | 'reading' | 'closing' = 'measured';
        const isCurrent = () => zoomRef.current === zoom;
        const mountCover = (onReady: () => void) => {
          portal.mount(zoomKey, (
            <EpisodeCardZoom
              item={item}
              visual={visual}
              theme={theme}
              rect={{ x, y, width, height }}
              hostWidth={hostWidth}
              hostHeight={hostHeight}
              progress={progress}
              opacity={opacity}
              onReady={onReady}
            />
          ));
        };

        const finishClose = () => {
          if (!isCurrent()) return;
          portal.unmount(zoomKey);
          zoomRef.current = null;
          setLockedHeight(undefined);
          setReaderContentMounted(true);
        };
        const collapse = () => {
          if (!isCurrent()) return;
          // 先以不透明封面遮住阅读器，再恢复底栏并缩回素材卡片。
          closeEpisode();
          progress.value = withTiming(0, {
            duration: 285,
            easing: Easing.bezier(0.35, 0, 0.2, 1),
          }, (finished) => {
            if (finished) scheduleOnRN(finishClose);
          });
        };
        const finishReveal = () => {
          if (!isCurrent() || phase !== 'revealing') return;
          phase = 'reading';
          portal.unmount(zoomKey);
        };
        const zoom: ReaderZoom = {
          close() {
            if (!isCurrent() || phase === 'closing') return;
            const needsCover = phase === 'reading';
            const revealing = phase === 'revealing';
            phase = 'closing';
            let covering = false;
            const coverReader = () => {
              if (!isCurrent() || covering) return;
              covering = true;
              opacity.value = withTiming(1, { duration: 90 }, (finished) => {
                if (finished) scheduleOnRN(collapse);
              });
            };
            if (needsCover) mountCover(coverReader);
            else if (revealing) coverReader();
            else collapse();
          },
          reveal() {
            if (!isCurrent() || phase !== 'expanded') return;
            phase = 'revealing';
            opacity.value = withTiming(0, { duration: 145, easing: Easing.out(Easing.quad) }, (finished) => {
              if (finished) scheduleOnRN(finishReveal);
            });
          },
        };

        const finishExpand = () => {
          if (!isCurrent() || phase !== 'opening') return;
          phase = 'expanded';
          setReaderContentMounted(true);
        };
        zoomRef.current = zoom;
        // 阅读器隐藏底栏时，保留原列表高度，避免滚到底部的卡片在返回时错位。
        setLockedHeight(libraryHeight.current);
        progress.value = 0;
        opacity.value = 1;
        setReaderContentMounted(false);
        mountCover(() => {
          if (!isCurrent() || phase !== 'measured') return;
          phase = 'opening';
          progress.value = withTiming(1, {
            duration: 365,
            easing: Easing.bezier(0.28, 0.06, 0.18, 1),
          }, (finished) => {
            if (finished) scheduleOnRN(finishExpand);
          });
          // 封面首帧已经布局，再读缓存或 SQLite。正文等展开完成才会挂载。
          requestAnimationFrame(() => {
            if (!isCurrent() || phase === 'closing') return;
            void openEpisode(item.id).then((opened) => {
              if (!isCurrent() || phase === 'closing') return;
              if (!opened) zoom.close();
            }).catch(() => {
              if (!isCurrent() || phase === 'closing') return;
              showToast('打开素材失败，请重试');
              zoom.close();
            });
          });
        });
      }, { includeScrollOffset: true });
    },
    [closeEpisode, opacity, openEpisode, portal, progress, showToast, theme, zoomKey]
  );

  const handleAnimatedCloseEpisode = useCallback(() => {
    if (zoomRef.current) zoomRef.current.close();
    else closeEpisode();
  }, [closeEpisode]);

  const revealReader = useCallback(() => zoomRef.current?.reveal(), []);

  // Android 侧边返回统一兜底：优先关闭打开的弹窗或以缩回动画关闭精听二级页，否则切回首页「背词」而非直接退出应用
  const backStateRef = useRef({
    episode,
    pendingImport,
    pasteVisible,
    manageTarget,
    closeEpisode: handleAnimatedCloseEpisode,
    cancelPendingImport: studio.cancelPendingImport,
  });
  backStateRef.current = {
    episode,
    pendingImport,
    pasteVisible,
    manageTarget,
    closeEpisode: handleAnimatedCloseEpisode,
    cancelPendingImport: studio.cancelPendingImport,
  };

  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        const s = backStateRef.current;
        if (s.pasteVisible) {
          setPasteVisible(false);
          return true;
        }
        if (s.manageTarget !== null) {
          setManageTarget(null);
          return true;
        }
        if (s.pendingImport !== null) {
          s.cancelPendingImport();
          return true;
        }
        if (zoomRef.current || s.episode !== null) {
          s.closeEpisode();
          return true;
        }
        measurementRef.current++;
        router.navigate('/(tabs)');
        return true;
      });
      return () => sub.remove();
    }, [router])
  );

  React.useEffect(() => {
    if (pendingImport) {
      setImportTitleDraft(pendingImport.defaultTitle);
    }
  }, [pendingImport]);

  const openPaste = useCallback((purpose: 'import' | 'attach') => {
    setPastePurpose(purpose);
    setPasteTitle('');
    setPasteBody('');
    setPasteVisible(true);
  }, []);

  const submitPaste = useCallback(() => {
    const body = pasteBody.trim();
    if (body.length === 0) {
      studio.showToast('请先粘贴外语正文、双语文本或 SRT/VTT 字幕');
      return;
    }
    setPasteVisible(false);
    if (pastePurpose === 'import') studio.importText(pasteTitle, body);
    else void studio.attachText(body);
  }, [pasteBody, pastePurpose, pasteTitle, studio]);

  const openManageModal = useCallback((item: EpisodeSummary) => {
    hapticSelection();
    setManageTarget(item);
    setManageTitleDraft(item.title);
  }, []);

  // 顶栏右上 [＋] 向左浮层弹出 3 颗独立胶囊：(媒体) (文档) (粘贴)（§5.4）
  const importOptions = useMemo<CapsuleExpandOption[]>(
    () => [
      {
        id: 'media',
        label: '媒体',
        icon: 'film',
        onPress: () => studio.importMedia(),
      },
      {
        id: 'doc',
        label: '文档',
        icon: 'file-text',
        onPress: () => studio.importDocument(),
      },
      {
        id: 'paste',
        label: '粘贴',
        icon: 'edit-3',
        onPress: () => openPaste('import'),
      },
    ],
    [openPaste, studio]
  );

  // [全部 ⌄] 向右浮层弹出筛选胶囊
  const filterOptions = useMemo<CapsuleExpandOption[]>(
    () =>
      (['all', 'video', 'audio', 'article'] as const).map((k) => ({
        id: k,
        label: FILTER_LABELS[k],
        active: filter === k,
        onPress: () => setFilter(k),
      })),
    [filter]
  );

  const filteredEpisodes = useMemo(
    () => studio.episodes.filter((ep) => matchesFilter(ep, filter)),
    [filter, studio.episodes]
  );

  const recentEpisode = filteredEpisodes[0] ?? null;

  const coverTones = useMemo(
    () => [
      { bg: theme.mint, fg: theme.onMint },
      { bg: theme.semantic.pink.bg, fg: theme.semantic.pink.fg },
      { bg: theme.semantic.mintGreen.bg, fg: theme.semantic.mintGreen.fg },
      { bg: theme.semantic.lemon.bg, fg: theme.semantic.lemon.fg },
      { bg: theme.semantic.lilac.bg, fg: theme.semantic.lilac.fg },
      { bg: theme.semantic.peach.bg, fg: theme.semantic.peach.fg },
    ],
    [theme]
  );

  // 播放时钟和展开状态更新时，复用素材网格，避免重新渲染所有封面。
  const libraryCards = useMemo(() => (
    <>
      {/* 继续收听卡片 */}
      {recentEpisode && (
        <View
          ref={(node) => {
            cardViewRefs.current['continue'] = node;
          }}
          collapsable={false}
        >
          <Pressable
            style={({ pressed }) => [
              styles.continueCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.98 : 1 }],
              },
            ]}
            onPress={() =>
              handleOpenEpisodeFromCard(recentEpisode, 'continue', {
                isContinue: true,
                coverBg: theme.mint,
                coverFg: theme.onMint,
              })
            }
            onLongPress={() => openManageModal(recentEpisode)}
          >
            <EpisodeCardBody
              item={recentEpisode}
              theme={theme}
              visual={{ isContinue: true, coverBg: theme.mint, coverFg: theme.onMint }}
            />
          </Pressable>
        </View>
      )}

      {/* 两列马卡龙色块封面网格 */}
      <View style={styles.grid}>
        {filteredEpisodes.map((item, idx) => {
          const tone = coverTones[idx % coverTones.length];
          const cardKey = `grid_${item.id}`;
          return (
            <View
              key={item.id}
              ref={(node) => {
                cardViewRefs.current[cardKey] = node;
              }}
              collapsable={false}
              style={styles.gridCardWrap}
            >
              <Pressable
                style={({ pressed }) => [
                  styles.gridCard,
                  {
                    backgroundColor: theme.card,
                    borderColor: theme.cardBorder,
                    transform: [{ scale: pressed ? 0.96 : 1 }],
                  },
                ]}
                onPress={() =>
                  handleOpenEpisodeFromCard(item, cardKey, {
                    isContinue: false,
                    coverBg: tone.bg,
                    coverFg: tone.fg,
                  })
                }
                onLongPress={() => openManageModal(item)}
              >
                <EpisodeCardBody
                  item={item}
                  theme={theme}
                  visual={{ isContinue: false, coverBg: tone.bg, coverFg: tone.fg }}
                />
              </Pressable>
            </View>
          );
        })}
      </View>
    </>
  ), [coverTones, filteredEpisodes, handleOpenEpisodeFromCard, openManageModal, recentEpisode, theme]);

  return (
    <View style={[styles.safe, { backgroundColor: theme.bg }]}>
    <View
      pointerEvents={episode !== null ? 'none' : 'auto'}
      style={lockedHeight ? { height: lockedHeight } : styles.safe}
      onLayout={(event) => { libraryHeight.current = event.nativeEvent.layout.height; }}
      importantForAccessibility={episode !== null ? 'no-hide-descendants' : 'auto'}
    >
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      {/* 顶栏固定高 48px：精听 | [＋] 向左浮层弹出 (媒体) (文档) (粘贴) */}
      <View style={styles.topBar}>
        <Text style={[styles.pageTitle, { color: theme.textPrimary }]}>精听</Text>

        <CapsuleExpand
          direction="left"
          capsuleHeight={36}
          options={importOptions}
          renderTrigger={({ open, toggle }) => (
            <Pressable
              hitSlop={4}
              onPress={toggle}
              accessibilityLabel="导入精听素材"
              style={({ pressed }) => [
                styles.plusPill,
                {
                  backgroundColor: theme.mint,
                  transform: [{ scale: pressed ? 0.95 : 1 }],
                },
              ]}
            >
              <LineIcon name={open ? 'x' : 'plus'} size={18} color={theme.onMint} />
            </Pressable>
          )}
        />
      </View>

      {/* 筛选行固定高 40px：[全部 ⌄] 向右浮层弹出 */}
      <View style={styles.filterBar}>
        <CapsuleExpand
          direction="down"
          dropdownWidth={128}
          options={filterOptions}
          renderTrigger={({ open, toggle }) => (
            <Pressable
              hitSlop={4}
              onPress={toggle}
              style={[
                styles.filterPill,
                {
                  backgroundColor: open ? theme.mint : theme.sunken,
                  borderColor: open ? theme.accent : 'transparent',
                },
              ]}
            >
              <Text
                style={[
                  styles.filterText,
                  { color: open ? theme.onMint : theme.textSecondary },
                ]}
              >
                {FILTER_LABELS[filter]}
              </Text>
              <LineIcon
                name={open ? 'chevron-up' : 'chevron-down'}
                size={14}
                color={open ? theme.onMint : theme.textSecondary}
              />
            </Pressable>
          )}
        />
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollBody}
        showsVerticalScrollIndicator={false}
      >
        {filteredEpisodes.length === 0 ? (
          <View style={{ gap: 12 }}>
            <EmptyState
              icon="headphones"
              title="还没有精听素材"
              description="点右上角「＋」导入音视频、PDF/Word 或粘贴双语文本，也可以先载入内置示例体验。"
              actionLabel="载入英文双语示例"
              onAction={() => studio.importText(DEMO_ESSAY_TITLE, DEMO_ESSAY_TEXT)}
              tone="sky"
            />
            <Button
              label="载入日文假名注音示例"
              icon="book-open"
              variant="secondary"
              onPress={() => studio.importText(DEMO_JP_TITLE, DEMO_JP_TEXT)}
            />
          </View>
        ) : (
          libraryCards
        )}
      </ScrollView>

      {/* 长按素材卡片弹出的马卡龙「修改名称 / 删除素材」弹窗 */}
      <Modal
        visible={manageTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setManageTarget(null)}
      >
        <Pressable style={styles.sheetBackdrop} onPress={() => setManageTarget(null)}>
          <Pressable
            onPress={() => undefined}
            style={[
              styles.sheetCard,
              floatingShadow(theme),
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                maxWidth: 360,
                width: '100%',
                alignSelf: 'center',
                borderRadius: radius.xl,
                marginBottom: 'auto',
                marginTop: 'auto',
              },
            ]}
          >
            <View style={styles.sheetHead}>
              <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>管理精听素材</Text>
              <Pressable hitSlop={8} onPress={() => setManageTarget(null)}>
                <LineIcon name="x" size={19} color={theme.textSecondary} />
              </Pressable>
            </View>

            <Text style={{ color: theme.textSecondary, fontSize: 12, marginBottom: 6 }}>
              修改素材名称
            </Text>
            <TextInput
              value={manageTitleDraft}
              onChangeText={setManageTitleDraft}
              placeholder="输入素材名称"
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.input,
                {
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />

            <View style={{ gap: 10, marginTop: 4 }}>
              <Pressable
                onPress={() => {
                  if (!manageTarget) return;
                  const id = manageTarget.id;
                  const nextTitle = manageTitleDraft;
                  setManageTarget(null);
                  void studio.renameEpisode(id, nextTitle);
                }}
                style={({ pressed }) => [
                  {
                    height: 42,
                    borderRadius: radius.pill,
                    backgroundColor: theme.mint,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6,
                    opacity: pressed ? 0.85 : 1,
                  },
                ]}
              >
                <LineIcon name="check" size={16} color={theme.onMint} />
                <Text style={{ color: theme.onMint, fontSize: 14, fontWeight: '700' }}>
                  保存名称
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  if (!manageTarget) return;
                  const id = manageTarget.id;
                  setManageTarget(null);
                  setTimeout(() => studio.removeEpisode(id), 40);
                }}
                style={({ pressed }) => [
                  {
                    height: 40,
                    borderRadius: radius.pill,
                    backgroundColor: theme.semantic.pink.bg,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6,
                    opacity: pressed ? 0.85 : 1,
                  },
                ]}
              >
                <LineIcon name="trash-2" size={15} color={theme.semantic.pink.fg} />
                <Text style={{ color: theme.semantic.pink.fg, fontSize: 13.5, fontWeight: '700' }}>
                  删除该素材
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 导入媒体 / 文档时弹出的命名与 AI 双语字幕模式选择弹窗 */}
      <Modal
        visible={pendingImport !== null}
        transparent
        animationType="fade"
        onRequestClose={studio.cancelPendingImport}
      >
        <Pressable style={styles.sheetBackdrop} onPress={studio.cancelPendingImport}>
          <Pressable
            onPress={() => undefined}
            style={[
              styles.sheetCard,
              floatingShadow(theme),
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                maxWidth: 372,
                width: '100%',
                alignSelf: 'center',
                borderRadius: radius.xl,
                marginBottom: 'auto',
                marginTop: 'auto',
              },
            ]}
          >
            <View style={styles.sheetHead}>
              <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
                {pendingImport?.kind === 'media' ? '命名并导入音视频' : '命名并导入文档'}
              </Text>
              <Pressable hitSlop={8} onPress={studio.cancelPendingImport}>
                <LineIcon name="x" size={19} color={theme.textSecondary} />
              </Pressable>
            </View>

            <Text
              style={{ color: theme.textTertiary, fontSize: 11.5, marginBottom: 8 }}
              numberOfLines={1}
            >
              已选文件：{pendingImport?.asset.name ?? ''}
            </Text>

            <TextInput
              value={importTitleDraft}
              onChangeText={setImportTitleDraft}
              placeholder="输入精听素材标题"
              placeholderTextColor={theme.textTertiary}
              style={[
                styles.input,
                {
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />

            {pendingImport?.kind === 'media' ? (
              <View style={{ gap: 9, marginTop: 4 }}>
                <Pressable
                  onPress={() =>
                    void studio.confirmPendingImport({
                      title: importTitleDraft,
                      subtitleMode: 'ai_vad',
                    })
                  }
                  style={({ pressed }) => [
                    {
                      height: 44,
                      borderRadius: radius.pill,
                      backgroundColor: theme.mint,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 7,
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <LineIcon name="zap" size={15} color={theme.onMint} />
                  <Text style={{ color: theme.onMint, fontSize: 13.5, fontWeight: '700' }}>
                    导入并用 AI 生成双语字幕（推荐）
                  </Text>
                </Pressable>

                <Pressable
                  onPress={() =>
                    void studio.confirmPendingImport({
                      title: importTitleDraft,
                      subtitleMode: 'srt_file',
                    })
                  }
                  style={({ pressed }) => [
                    {
                      height: 40,
                      borderRadius: radius.pill,
                      backgroundColor: theme.sunken,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: theme.cardBorder,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <LineIcon name="file-text" size={14} color={theme.accent} />
                  <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '600' }}>
                    导入并选择本地 SRT / VTT 字幕
                  </Text>
                </Pressable>

                <Pressable
                  onPress={() =>
                    void studio.confirmPendingImport({
                      title: importTitleDraft,
                      subtitleMode: 'none',
                    })
                  }
                  style={{ alignItems: 'center', paddingVertical: 6 }}
                >
                  <Text style={{ color: theme.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
                    仅导入音视频（稍后再配字幕）
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
                <Pressable
                  onPress={studio.cancelPendingImport}
                  style={({ pressed }) => [
                    {
                      flex: 1,
                      height: 40,
                      borderRadius: radius.pill,
                      backgroundColor: theme.sunken,
                      alignItems: 'center',
                      justifyContent: 'center',
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.textSecondary, fontSize: 13.5, fontWeight: '600' }}>
                    取消
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() =>
                    void studio.confirmPendingImport({
                      title: importTitleDraft,
                    })
                  }
                  style={({ pressed }) => [
                    {
                      flex: 1.4,
                      height: 40,
                      borderRadius: radius.pill,
                      backgroundColor: theme.mint,
                      alignItems: 'center',
                      justifyContent: 'center',
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.onMint, fontSize: 13.5, fontWeight: '700' }}>
                    确认导入
                  </Text>
                </Pressable>
              </View>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
    </View>

    {readerContentMounted && episode !== null && (
      <View
        style={[styles.readerOverlay, { backgroundColor: theme.bg }]}
        onLayout={revealReader}
      >
        <MiraaReaderScreen
          studio={studio}
          onAttachText={() => openPaste('attach')}
          onRequestClose={handleAnimatedCloseEpisode}
        />
      </View>
    )}

    <PasteSheet
      visible={pasteVisible}
      purpose={pastePurpose}
      title={pasteTitle}
      body={pasteBody}
      onTitleChange={setPasteTitle}
      onBodyChange={setPasteBody}
      onSubmit={submitPaste}
      onClose={() => setPasteVisible(false)}
    />
    <ImportOverlay message={studio.importing} />
    <ToastBanner message={studio.toast} />
    </View>
  );
}

// ==========================================================
// 导入内容预览 Sheet（§3.3 全 App 仅有的 2 个合法 Sheet 之一）
// ==========================================================

function PasteSheet(props: {
  visible: boolean;
  purpose: 'import' | 'attach';
  title: string;
  body: string;
  onTitleChange: (value: string) => void;
  onBodyChange: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const theme = useAppTheme();
  return (
    <Modal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <Pressable style={styles.sheetBackdrop} onPress={props.onClose}>
        <Pressable
          style={[
            styles.sheetCard,
            floatingShadow(theme),
            { backgroundColor: theme.card, borderColor: theme.cardBorder },
          ]}
          onPress={() => undefined}
        >
          <View style={styles.sheetHead}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
              {props.purpose === 'import' ? '粘贴正文 / 双语字幕' : '挂载本篇字幕正文'}
            </Text>
            <Pressable hitSlop={8} onPress={props.onClose}>
              <LineIcon name="x" size={20} color={theme.textSecondary} />
            </Pressable>
          </View>

          {props.purpose === 'import' && (
            <TextInput
              style={[
                styles.input,
                {
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
              placeholder="标题（可选，如：TED 演讲 / 日文随笔）"
              placeholderTextColor={theme.textTertiary}
              value={props.title}
              onChangeText={props.onTitleChange}
            />
          )}

          <TextInput
            style={[
              styles.input,
              styles.pasteArea,
              {
                backgroundColor: theme.sunken,
                color: theme.textPrimary,
                borderColor: theme.cardBorder,
              },
            ]}
            placeholder={'支持：\n1) 英文/日文 + 下一行中文译文\n2) 日文假名注音：漢字[かんじ]\n3) SRT / VTT 字幕'}
            placeholderTextColor={theme.textTertiary}
            value={props.body}
            onChangeText={props.onBodyChange}
            multiline
            textAlignVertical="top"
          />

          <Button label="导入并开始精听" onPress={props.onSubmit} />
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function ImportOverlay({ message }: { message: string | null }) {
  const theme = useAppTheme();
  if (message === null) return null;
  return (
    <Modal visible transparent animationType="fade">
      <View style={styles.overlayCenter}>
        <View
          style={[
            styles.overlayBox,
            { backgroundColor: theme.card, borderColor: theme.cardBorder },
          ]}
        >
          <ActivityIndicator size="small" color={theme.accent} />
          <Text style={{ color: theme.textPrimary, fontSize: 14, marginTop: 10, fontWeight: '600' }}>
            {message}
          </Text>
        </View>
      </View>
    </Modal>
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
  plusPill: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterBar: {
    height: 40,
    paddingHorizontal: 20,
    justifyContent: 'center',
  },
  filterPill: {
    height: 34,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
  },
  filterText: {
    fontSize: 13,
    fontWeight: '600',
  },
  scrollBody: {
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 28,
    gap: 16,
  },
  continueCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  continueLeft: {
    flex: 1,
  },
  continueLabel: {
    fontSize: 12,
    fontWeight: '700',
    marginBottom: 4,
  },
  continueTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  continuePlay: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  grid: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 12,
  },
  gridCardWrap: {
    width: '48%',
  },
  gridCard: {
    width: '100%',
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  readerOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
    overflow: 'hidden',
  },
  zoomOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  zoomDim: { backgroundColor: '#0F1C28' },
  coverBlock: {
    height: 92,
    borderRadius: radius.md,
    padding: 12,
    justifyContent: 'space-between',
  },
  coverMeta: {
    fontSize: 12,
    fontWeight: '700',
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: '700',
    lineHeight: 20,
    marginTop: 10,
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(19, 26, 32, 0.28)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: 20,
    paddingBottom: 32,
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  sheetTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  input: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14,
    marginBottom: 12,
  },
  pasteArea: {
    minHeight: 150,
  },
  overlayCenter: {
    flex: 1,
    backgroundColor: 'rgba(19, 26, 32, 0.28)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  overlayBox: {
    paddingHorizontal: 24,
    paddingVertical: 18,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
});
