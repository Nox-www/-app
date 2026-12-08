/**
 * src/features/core-study/components/TantanWordRow.tsx
 * --------------------------------------------------------
 * Parro v3.01 单词行卡片（Web HTTP 鼠标/触控 + Android/iOS 原生全端丝滑左右滑）：
 *   - 改用 PanResponder 驱动 Reanimated translateX（彻底解决 HTTP Web 端无法左右滑问题）
 *   - 左滑（熟）：超过 1/3 宽度自动标熟并将卡片平滑滑出列表，下方单词自动重排
 *   - 右滑（不熟 + 经典三功能）：轻滑 < 1/3 露出「标记-1 | 编辑 | 生词」；超过 1/3 自动标「不熟 +1」并回弹
 *   - 滑动时卡片保持 16px R 角与 1px 边框，底层操作色块无缝铺满，两边框之间 0 空白缝隙
 *   - 全局单行互斥：任一时刻仅允许一个单词行展开
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, {
  Easing,
  FadeIn,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { LineIcon } from '@core/components/LineIcon';
import type { Word, WordStudyProgress } from '@core/contracts/types';
import {
  getUnfamiliarStripColors,
  radius,
  scaleFont,
  type AppTheme,
  type FontScaleMode,
} from '@core/theme/theme';
import { hapticSelection, hapticSuccess, hapticWarning } from '@core/ui';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';

export type RowDisplayMode = 'show_all' | 'mask_zh' | 'mask_en';

export interface TantanWordRowProps {
  index: number;
  word: Word;
  progress: WordStudyProgress | undefined;
  displayMode: RowDisplayMode;
  isRevealed: boolean;
  accent: 'us' | 'uk';
  customMeaning?: string;
  theme: AppTheme;
  fontScale: FontScaleMode;
  onRevealOnly: (wordId: string) => void;
  onWordTap: (word: Word) => void;
  onLongPress: (word: Word) => void;
  onIncrementUnfamiliar: (word: Word) => void;
  onDecrementUnfamiliar: (word: Word) => void;
  onEditMeaning: (word: Word) => void;
  onToggleNotebook: (word: Word) => void;
  /** 左滑标「熟」：滑出列表并重新排列 */
  onMasterAndDismiss: (word: Word) => void;
  /** 单行互斥侧滑协调回调 */
  onSwipeActive?: (wordId: string, closeSelf: () => void) => void;
}

const CIRCLED_NUMS = ['', '①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'] as const;
const ROW_HEIGHT = 60;
const ROW_MARGIN_BOTTOM = 8;
const RIGHT_SNAP_WIDTH = 186;
const LEFT_SNAP_WIDTH = 86;

function formatUnfamiliarBadge(count: number): string {
  if (count <= 0) return '';
  if (count < CIRCLED_NUMS.length) return CIRCLED_NUMS[count];
  return `${count}`;
}

export const TantanWordRow = React.memo(function TantanWordRow({
  word,
  progress,
  displayMode,
  isRevealed,
  customMeaning,
  theme,
  fontScale,
  onRevealOnly,
  onWordTap,
  onLongPress,
  onIncrementUnfamiliar,
  onDecrementUnfamiliar,
  onEditMeaning,
  onToggleNotebook,
  onMasterAndDismiss,
  onSwipeActive,
}: TantanWordRowProps) {
  const rowWidthRef = useRef(340);
  const currentOffsetRef = useRef(0);
  const startOffsetRef = useRef(0);
  const crossedThirdRef = useRef(false);
  const dismissingRef = useRef(false);

  const translateX = useSharedValue(0);
  const rowHeightSV = useSharedValue(ROW_HEIGHT);
  const rowMarginSV = useSharedValue(ROW_MARGIN_BOTTOM);
  const rowOpacitySV = useSharedValue(1);

  const [swipeDir, setSwipeDir] = useState<'none' | 'right' | 'left'>('none');
  const [deepRightUnfamiliar, setDeepRightUnfamiliar] = useState(false);

  const unfamiliarCount =
    typeof progress?.unfamiliarCount === 'number' ? progress.unfamiliarCount : 0;
  const inNotebook = progress?.inVocabNotebook === true;
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  const meaningText = formatConciseMeaningLine(word.meanings, customMeaning);
  const zhMasked = displayMode === 'mask_zh' && !isRevealed;
  const enMasked = displayMode === 'mask_en' && !isRevealed;

  const resetVisualDir = useCallback(() => {
    currentOffsetRef.current = 0;
    setSwipeDir('none');
    setDeepRightUnfamiliar(false);
  }, []);

  const closeSwipe = useCallback(() => {
    if (dismissingRef.current) return;
    currentOffsetRef.current = 0;
    translateX.value = withTiming(
      0,
      { duration: 180, easing: Easing.out(Easing.cubic) },
      (finished) => {
        if (finished) runOnJS(resetVisualDir)();
      }
    );
  }, [resetVisualDir, translateX]);

  const notifySwipeActive = useCallback(() => {
    onSwipeActive?.(word.id, closeSwipe);
  }, [closeSwipe, onSwipeActive, word.id]);

  /** 左滑超过 1/3 或点击「熟」按钮：整张卡片向左滑出列表，随后折叠高度并通知父列表重排 */
  const triggerMasterSlideOut = useCallback(() => {
    if (dismissingRef.current) return;
    dismissingRef.current = true;
    hapticSuccess();
    const exitX = -(rowWidthRef.current + 48);
    translateX.value = withTiming(
      exitX,
      { duration: 210, easing: Easing.out(Easing.cubic) },
      (finished) => {
        if (finished) {
          rowOpacitySV.value = withTiming(0, { duration: 120 });
          rowHeightSV.value = withTiming(0, { duration: 165, easing: Easing.out(Easing.cubic) });
          rowMarginSV.value = withTiming(
            0,
            { duration: 165, easing: Easing.out(Easing.cubic) },
            (done) => {
              if (done) runOnJS(onMasterAndDismiss)(word);
            }
          );
        }
      }
    );
  }, [onMasterAndDismiss, rowHeightSV, rowMarginSV, rowOpacitySV, translateX, word]);

  const triggerUnfamiliarAndReturn = useCallback(() => {
    hapticWarning();
    onIncrementUnfamiliar(word);
    closeSwipe();
  }, [closeSwipe, onIncrementUnfamiliar, word]);

  // 用 ref 保持最新回调，避免 PanResponder 频繁重建
  const callbacksRef = useRef({
    notifySwipeActive,
    triggerMasterSlideOut,
    triggerUnfamiliarAndReturn,
    closeSwipe,
  });
  callbacksRef.current = {
    notifySwipeActive,
    triggerMasterSlideOut,
    triggerUnfamiliarAndReturn,
    closeSwipe,
  };

  useEffect(() => {
    dismissingRef.current = false;
  }, [word.id]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_evt, gs) =>
          !dismissingRef.current &&
          Math.abs(gs.dx) > 7 &&
          Math.abs(gs.dx) > Math.abs(gs.dy) * 1.25,
        onMoveShouldSetPanResponderCapture: (_evt, gs) =>
          !dismissingRef.current &&
          Math.abs(gs.dx) > 9 &&
          Math.abs(gs.dx) > Math.abs(gs.dy) * 1.35,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          startOffsetRef.current = currentOffsetRef.current;
          crossedThirdRef.current = false;
          callbacksRef.current.notifySwipeActive();
        },
        onPanResponderMove: (_evt, gs) => {
          const width = Math.max(200, rowWidthRef.current);
          const third = width / 3;
          const next = Math.max(
            -width * 0.72,
            Math.min(width * 0.68, startOffsetRef.current + gs.dx)
          );
          currentOffsetRef.current = next;
          translateX.value = next;

          const dir: 'none' | 'right' | 'left' =
            next > 2 ? 'right' : next < -2 ? 'left' : 'none';
          const isOverThird = Math.abs(next) >= third;
          if (isOverThird && !crossedThirdRef.current) {
            crossedThirdRef.current = true;
            hapticSelection();
          } else if (!isOverThird && crossedThirdRef.current) {
            crossedThirdRef.current = false;
          }
          setSwipeDir((prev) => (prev === dir ? prev : dir));
          setDeepRightUnfamiliar((prev) => (prev === (next >= third) ? prev : next >= third));
        },
        onPanResponderRelease: () => {
          const width = Math.max(200, rowWidthRef.current);
          const third = width / 3;
          const current = currentOffsetRef.current;

          // 向左滑动超过 1/3 -> 自动标「熟」并滑出列表重排
          if (current <= -third) {
            callbacksRef.current.triggerMasterSlideOut();
            return;
          }
          // 向右滑动超过 1/3 -> 自动标「不熟 +1」并回弹
          if (current >= third) {
            callbacksRef.current.triggerUnfamiliarAndReturn();
            return;
          }

          // 未超过 1/3：轻滑停靠功能区，微滑回弹
          if (current > 44) {
            currentOffsetRef.current = RIGHT_SNAP_WIDTH;
            translateX.value = withTiming(RIGHT_SNAP_WIDTH, {
              duration: 170,
              easing: Easing.out(Easing.cubic),
            });
            setSwipeDir('right');
            setDeepRightUnfamiliar(false);
          } else if (current < -40) {
            currentOffsetRef.current = -LEFT_SNAP_WIDTH;
            translateX.value = withTiming(-LEFT_SNAP_WIDTH, {
              duration: 170,
              easing: Easing.out(Easing.cubic),
            });
            setSwipeDir('left');
            setDeepRightUnfamiliar(false);
          } else {
            callbacksRef.current.closeSwipe();
          }
        },
        onPanResponderTerminate: () => {
          callbacksRef.current.closeSwipe();
        },
      }),
    [translateX]
  );

  const outerAnimStyle = useAnimatedStyle(() => ({
    height: rowHeightSV.value,
    marginBottom: rowMarginSV.value,
    opacity: rowOpacitySV.value,
  }));

  const cardAnimStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const underlayBg =
    swipeDir === 'left'
      ? theme.semantic.mintGreen.bg
      : swipeDir === 'right'
        ? deepRightUnfamiliar
          ? theme.semantic.pink.bg
          : theme.swipeStar
        : theme.card;

  const badgeText = formatUnfamiliarBadge(unfamiliarCount);
  const webDragStyle =
    Platform.OS === 'web'
      ? ({ userSelect: 'none', touchAction: 'pan-y', cursor: 'grab' } as any)
      : undefined;

  return (
    <Animated.View
      onLayout={(e) => {
        const w = e.nativeEvent.layout.width;
        if (w > 120) rowWidthRef.current = w;
      }}
      style={[
        styles.rowOuter,
        outerAnimStyle,
        {
          backgroundColor: underlayBg,
          borderColor: swipeDir === 'none' ? 'transparent' : theme.cardBorder,
        },
      ]}
    >
      {/* ================= 底层操作层（实色铺满，两边框之间 0 空白缝隙） ================= */}
      {swipeDir === 'right' && (
        <View style={styles.leftUnderlay}>
          {deepRightUnfamiliar ? (
            <View style={[styles.deepFeedbackStrip, { backgroundColor: theme.semantic.pink.bg }]}>
              <LineIcon name="plus-circle" size={18} color={theme.semantic.pink.fg} />
              <Text style={[styles.deepLabel, { color: theme.semantic.pink.fg }]}>
                松手标为不熟 +1
              </Text>
            </View>
          ) : (
            <View style={styles.classicActionsRow}>
              <Pressable
                style={[styles.classicBtn, { backgroundColor: theme.swipeMinus }]}
                onPress={() => {
                  closeSwipe();
                  onDecrementUnfamiliar(word);
                }}
              >
                <LineIcon name="minus-circle" size={16} color="#FFFFFF" />
                <Text style={styles.classicLabel}>标记-1</Text>
              </Pressable>
              <Pressable
                style={[styles.classicBtn, { backgroundColor: theme.swipeEdit }]}
                onPress={() => {
                  closeSwipe();
                  onEditMeaning(word);
                }}
              >
                <LineIcon name="edit-3" size={16} color="#FFFFFF" />
                <Text style={styles.classicLabel}>编辑</Text>
              </Pressable>
              <Pressable
                style={[styles.classicBtn, { backgroundColor: theme.swipeStar }]}
                onPress={() => {
                  closeSwipe();
                  onToggleNotebook(word);
                }}
              >
                <LineIcon name="star" size={16} color="#FFFFFF" />
                <Text style={styles.classicLabel}>{inNotebook ? '已生词' : '生词'}</Text>
              </Pressable>
            </View>
          )}
        </View>
      )}

      {swipeDir === 'left' && (
        <Pressable
          style={[styles.rightUnderlay, { backgroundColor: theme.semantic.mintGreen.bg }]}
          onPress={triggerMasterSlideOut}
        >
          <LineIcon name="check" size={18} color={theme.semantic.mintGreen.fg} />
          <Text style={[styles.deepLabel, { color: theme.semantic.mintGreen.fg }]}>熟 · 移出</Text>
        </Pressable>
      )}

      {/* ================= 前景滑动单词卡片（全程保持 16px R 角与 1px 边框） ================= */}
      <Animated.View
        {...panResponder.panHandlers}
        style={[
          styles.card,
          cardAnimStyle,
          webDragStyle,
          {
            backgroundColor: theme.card,
            borderColor: theme.cardBorder,
          },
        ]}
      >
        {/* 左侧 4px 不熟悉度竖条 */}
        <View
          style={[
            styles.unfamiliarBar,
            {
              backgroundColor: unfamiliarCount > 0 ? stripColors.bg : 'transparent',
            },
          ]}
        />

        {/* 单词区：点击发音 + 增加不熟度 */}
        <Pressable
          style={styles.wordCol}
          onPress={() => {
            if (swipeDir !== 'none') {
              closeSwipe();
              return;
            }
            if (enMasked) onRevealOnly(word.id);
            else onWordTap(word);
          }}
          onLongPress={() => {
            if (swipeDir !== 'none') closeSwipe();
            onLongPress(word);
          }}
          delayLongPress={280}
        >
          {enMasked ? (
            <View style={[styles.maskPill, { backgroundColor: theme.maskBlock }]}>
              <Text
                style={[
                  styles.maskText,
                  { color: theme.textSecondary, fontSize: scaleFont(13, fontScale) },
                ]}
              >
                点击显示单词
              </Text>
            </View>
          ) : (
            <View style={styles.wordTitleRow}>
              <Text
                style={[
                  styles.spelling,
                  {
                    color: theme.textPrimary,
                    fontSize: scaleFont(19, fontScale),
                  },
                ]}
                numberOfLines={1}
              >
                {word.spelling}
              </Text>
              {inNotebook ? (
                <LineIcon name="star" size={12} color={theme.semantic.lemon.fg} />
              ) : null}
            </View>
          )}
        </Pressable>

        {/* 释义 / 遮罩区 */}
        <Pressable
          style={({ pressed }) => [styles.meaningCol, pressed && { opacity: 0.78 }]}
          onPress={() => {
            if (swipeDir !== 'none') {
              closeSwipe();
              return;
            }
            if (zhMasked) onRevealOnly(word.id);
            else onWordTap(word);
          }}
          onLongPress={() => {
            if (swipeDir !== 'none') closeSwipe();
            onLongPress(word);
          }}
          delayLongPress={280}
        >
          {zhMasked ? (
            <View style={[styles.maskPill, { backgroundColor: theme.maskBlock }]} />
          ) : (
            <Animated.View entering={FadeIn.duration(180)}>
              <Text
                style={[
                  styles.meaningText,
                  {
                    color: theme.textSecondary,
                    fontSize: scaleFont(14, fontScale),
                  },
                ]}
                numberOfLines={2}
              >
                {meaningText}
              </Text>
            </Animated.View>
          )}
        </Pressable>

        {/* 不熟悉度角标 */}
        <View style={styles.badgeCol}>
          {unfamiliarCount > 0 ? (
            <View style={[styles.badgePill, { backgroundColor: stripColors.bg }]}>
              <Text style={[styles.badgeText, { color: stripColors.text }]}>{badgeText}</Text>
            </View>
          ) : null}
        </View>
      </Animated.View>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  rowOuter: {
    marginHorizontal: 20,
    borderRadius: radius.md,
    overflow: 'hidden',
    position: 'relative',
  },
  leftUnderlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    flexDirection: 'row',
    alignItems: 'stretch',
    justifyContent: 'flex-start',
  },
  classicActionsRow: {
    flexDirection: 'row',
    height: '100%',
  },
  classicBtn: {
    width: 62,
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  classicLabel: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  deepFeedbackStrip: {
    flex: 1,
    height: '100%',
    paddingLeft: 18,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  rightUnderlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    paddingRight: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 6,
  },
  deepLabel: {
    fontSize: 13,
    fontWeight: '700',
  },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    height: ROW_HEIGHT,
    borderRadius: radius.md,
    borderWidth: 1,
    overflow: 'hidden',
  },
  unfamiliarBar: {
    width: 4,
    height: '100%',
  },
  wordCol: {
    flex: 1.05,
    height: '100%',
    justifyContent: 'center',
    paddingLeft: 12,
    paddingRight: 8,
  },
  wordTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  spelling: {
    fontWeight: '700',
    letterSpacing: 0.1,
    flexShrink: 1,
  },
  meaningCol: {
    flex: 1.15,
    height: '100%',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  maskPill: {
    height: 32,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  maskText: {
    fontWeight: '500',
  },
  meaningText: {
    lineHeight: 19,
  },
  badgeCol: {
    width: 34,
    alignItems: 'center',
    justifyContent: 'center',
    paddingRight: 8,
  },
  badgePill: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
});
