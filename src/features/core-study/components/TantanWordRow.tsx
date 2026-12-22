/**
 * src/features/core-study/components/TantanWordRow.tsx
 * --------------------------------------------------------
 * Parro 单词行卡片（Web HTTP 鼠标/触控 + Android/iOS 原生全端丝滑左右滑）：
 *   - 改用 PanResponder 驱动 Reanimated translateX（彻底解决 HTTP Web 端无法左右滑问题）
 *   - 左滑：固定从左至右显示「本轮移除」「熟·移除」（「熟·移除」始终在最右侧）
 *       · 轻度左滑：展开两个操作按钮由用户手动选择
 *       · 深度左滑：快捷触发「本轮移除」二次确认弹窗（任何情况下绝不快捷触发「熟·移除」）
 *       · 分组锁定 / 星标生词组期间：隐藏「本轮移除」、禁用深度左滑，仅保留最右侧「熟·移除」手动点击
 *   - 右滑：轻滑露出「标记-1 | 编辑 | 星标」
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
import { hapticSelection, hapticSuccess, hapticWarning, parroAlert } from '@core/ui';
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
  /** 仅播放单词发音，不揭开遮罩、不增加不熟悉度 */
  onPlayOnly: (word: Word) => void;
  /** 仅当英文与中文同时显现时，点击卡片空白处增加不熟悉度 */
  onWordTap: (word: Word) => void;
  onLongPress: (word: Word) => void;
  onIncrementUnfamiliar: (word: Word) => void;
  onDecrementUnfamiliar: (word: Word) => void;
  onEditMeaning: (word: Word) => void;
  onToggleNotebook: (word: Word) => void;
  /** 是否已被标记为星标生词 */
  isStarred?: boolean;
  /** 点击右滑第三项（☆ / ★ 星标）切换星标生词状态 */
  onToggleStar?: (word: Word) => void;
  /** 行唯一侧滑键（分组锁定模式下同一词在原组与星标组分别独立侧滑） */
  swipeKey?: string;
  /** 是否允许「本轮移除」（分组锁定与星标生词组传 false，仅保留最右侧「熟·移除」） */
  allowRoundDismiss?: boolean;
  /** 本轮移除确认完成回调（仅从当前轮次隐藏，不修改熟词/不熟度/星标状态） */
  onRoundDismiss?: (word: Word) => void;
  /** 左滑点击「熟·移除」并确认后的回调：标熟移出列表并重新排列 */
  onMasterAndDismiss: (word: Word) => void;
  /** 若该词属于熟词定期回流回顾（如第 7/15/30 天回归），展示柔和回归提示标签 */
  returnedMilestoneDay?: number | null;
  /** 单行互斥侧滑协调回调 */
  onSwipeActive?: (rowKey: string, closeSelf: () => void) => void;
}

const CIRCLED_NUMS = ['', '①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'] as const;
const ROW_HEIGHT = 66;
const ROW_MARGIN_BOTTOM = 8;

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
  accent,
  customMeaning,
  theme,
  fontScale,
  onRevealOnly,
  onPlayOnly,
  onWordTap,
  onLongPress,
  onIncrementUnfamiliar,
  onDecrementUnfamiliar,
  onEditMeaning,
  onToggleNotebook,
  isStarred,
  onToggleStar,
  swipeKey,
  allowRoundDismiss = true,
  onRoundDismiss,
  onMasterAndDismiss,
  returnedMilestoneDay,
  onSwipeActive,
}: TantanWordRowProps) {
  const [rowWidth, setRowWidth] = useState(340);
  const rowWidthRef = useRef(340);
  const currentOffsetRef = useRef(0);
  const startOffsetRef = useRef(0);
  const rawRightPullRef = useRef(0);
  const lastSwipeEndAtRef = useRef(0);
  const didDragRef = useRef(false);
  const crossedEditMarkerRef = useRef(false);
  const crossedLeftDeepRef = useRef(false);
  const dismissingRef = useRef(false);

  // 右滑三个按钮宽度按卡片宽度自适应（标记-1 | 编辑 | 星标），保证不同设备比例一致
  const actionBtnWidth = Math.round(Math.min(76, Math.max(58, rowWidth * 0.185)));
  const rightActionsWidth = actionBtnWidth * 3;
  const editRightEdge = Math.round(actionBtnWidth * 1.65);
  const rightMetricsRef = useRef({ actionsW: rightActionsWidth, editEnd: editRightEdge });
  rightMetricsRef.current = { actionsW: rightActionsWidth, editEnd: editRightEdge };

  const unfamiliarCount =
    typeof progress?.unfamiliarCount === 'number' ? progress.unfamiliarCount : 0;
  const starred =
    typeof isStarred === 'boolean' ? isStarred : progress?.inVocabNotebook === true;

  // 左滑按钮宽度与深拉阈值：未锁定且非星标词展示「本轮移除 | 熟·移除」，锁定/星标词/星标组仅展示最右侧「熟·移除」
  const canRoundDismiss = allowRoundDismiss && !starred && typeof onRoundDismiss === 'function';
  const leftDualBtnWidth = Math.round(Math.min(92, Math.max(78, rowWidth * 0.235)));
  const leftSingleBtnWidth = Math.round(Math.min(112, Math.max(92, rowWidth * 0.27)));
  const leftSnapWidth = canRoundDismiss ? leftDualBtnWidth * 2 : leftSingleBtnWidth;
  const leftDeepThreshold = Math.max(Math.round(rowWidth * 0.48), leftSnapWidth + 44);
  const leftMetricsRef = useRef({
    canRoundDismiss,
    snapW: leftSnapWidth,
    deepThreshold: leftDeepThreshold,
  });
  leftMetricsRef.current = {
    canRoundDismiss,
    snapW: leftSnapWidth,
    deepThreshold: leftDeepThreshold,
  };

  const translateX = useSharedValue(0);
  const rowHeightSV = useSharedValue(ROW_HEIGHT);
  const rowMarginSV = useSharedValue(ROW_MARGIN_BOTTOM);
  const rowOpacitySV = useSharedValue(1);

  const [swipeDir, setSwipeDir] = useState<'none' | 'right' | 'left'>('none');

  const resolvedSwipeKey = swipeKey ?? word.id;
  const handleStarPress = onToggleStar ?? onToggleNotebook;
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  const meaningText = formatConciseMeaningLine(word.meanings, customMeaning);
  const zhMasked = displayMode === 'mask_zh' && !isRevealed;
  const enMasked = displayMode === 'mask_en' && !isRevealed;
  const bothVisible = !zhMasked && !enMasked;

  const phoneticDisplay = useMemo(() => {
    const raw =
      accent === 'uk'
        ? word.phoneticUk ?? word.phoneticUs
        : word.phoneticUs ?? word.phoneticUk;
    if (!raw || !raw.trim()) return '';
    const trimmed = raw.trim();
    const wrapped = trimmed.startsWith('/') ? trimmed : `/${trimmed}/`;
    return `${accent === 'uk' ? '英' : '美'} ${wrapped}`;
  }, [accent, word.phoneticUk, word.phoneticUs]);

  const resetVisualDir = useCallback(() => {
    currentOffsetRef.current = 0;
    setSwipeDir('none');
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
    onSwipeActive?.(resolvedSwipeKey, closeSwipe);
  }, [closeSwipe, onSwipeActive, resolvedSwipeKey]);

  /** 确认移除后的统一滑出 + 高度收起补位动画 */
  const executeSlideOut = useCallback(
    (kind: 'round' | 'master') => {
      if (dismissingRef.current) return;
      if (kind === 'round' && typeof onRoundDismiss !== 'function') return;
      dismissingRef.current = true;
      hapticSuccess();
      const exitX = -(rowWidthRef.current + 48);
      const onFinish = kind === 'round' ? onRoundDismiss! : onMasterAndDismiss;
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
                if (done) runOnJS(onFinish)(word);
              }
            );
          }
        }
      );
    },
    [onMasterAndDismiss, onRoundDismiss, rowHeightSV, rowMarginSV, rowOpacitySV, translateX, word]
  );

  /** 本轮移除二次确认（轻滑点击「本轮移除」或深度左滑均走此入口） */
  const triggerRoundDismiss = useCallback(() => {
    if (dismissingRef.current || !leftMetricsRef.current.canRoundDismiss) return;
    parroAlert(
      '是否从本轮移除？',
      '该单词将在本轮训练中隐藏，下次计划复习时自动恢复。',
      [
        {
          text: '取消',
          style: 'cancel',
          onPress: () => closeSwipe(),
        },
        {
          text: '确认移除',
          onPress: () => executeSlideOut('round'),
        },
      ]
    );
  }, [closeSwipe, executeSlideOut]);

  /** 熟·移除二次确认（仅允许手动点击最右侧「熟·移除」按钮触发，任何滑动均不直接触发） */
  const triggerMasterSlideOut = useCallback(() => {
    if (dismissingRef.current) return;
    parroAlert(
      '是否标记为熟词并移除？',
      '该单词将被标记为熟词，退出常规复习，后续按照熟词回归设置参与复习。',
      [
        {
          text: '取消',
          style: 'cancel',
          onPress: () => closeSwipe(),
        },
        {
          text: '确认移除',
          style: 'destructive',
          onPress: () => executeSlideOut('master'),
        },
      ]
    );
  }, [closeSwipe, executeSlideOut]);

  // 保留 prop 兼容，不再在右滑深拉时自动标不熟
  void onIncrementUnfamiliar;

  // 用 ref 保持最新回调，避免 PanResponder 频繁重建
  const callbacksRef = useRef({
    notifySwipeActive,
    triggerRoundDismiss,
    closeSwipe,
  });
  callbacksRef.current = {
    notifySwipeActive,
    triggerRoundDismiss,
    closeSwipe,
  };

  useEffect(() => {
    dismissingRef.current = false;
    currentOffsetRef.current = 0;
    translateX.value = 0;
    rowHeightSV.value = ROW_HEIGHT;
    rowMarginSV.value = ROW_MARGIN_BOTTOM;
    rowOpacitySV.value = 1;
    setSwipeDir('none');
  }, [resolvedSwipeKey, rowHeightSV, rowMarginSV, rowOpacitySV, translateX, word.id]);

  // 切换分组锁定状态时自动收起已展开的左滑，防止按钮数量突变错位
  useEffect(() => {
    if (currentOffsetRef.current < 0 && !dismissingRef.current) {
      closeSwipe();
    }
  }, [canRoundDismiss, closeSwipe]);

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
          rawRightPullRef.current = currentOffsetRef.current;
          didDragRef.current = false;
          crossedEditMarkerRef.current =
            currentOffsetRef.current >= rightMetricsRef.current.editEnd;
          crossedLeftDeepRef.current = false;
          callbacksRef.current.notifySwipeActive();
        },
        onPanResponderMove: (_evt, gs) => {
          if (Math.abs(gs.dx) > 6) {
            didDragRef.current = true;
            lastSwipeEndAtRef.current = Date.now();
          }
          const width = Math.max(200, rowWidthRef.current);
          const { actionsW, editEnd } = rightMetricsRef.current;
          const { canRoundDismiss: allowRound, snapW: leftSnapW, deepThreshold } =
            leftMetricsRef.current;
          const rawNext = startOffsetRef.current + gs.dx;
          rawRightPullRef.current = rawNext;

          let next: number;
          if (rawNext > actionsW) {
            // 右滑超出三个按钮区：纯阻尼橡皮筋墙（0.18× 位移，最多再拉出 24px），绝不触发深拉不熟
            const extra = rawNext - actionsW;
            next = Math.min(actionsW + 24, actionsW + extra * 0.18);
          } else if (rawNext > 0) {
            next = rawNext;
          } else if (allowRound) {
            next = Math.max(-width * 0.72, rawNext);
          } else if (rawNext < -leftSnapW) {
            // 分组锁定 / 星标生词组：禁用深度左滑，超出「熟·移除」按钮后纯阻尼限位
            const extra = -leftSnapW - rawNext;
            next = -Math.min(leftSnapW + 20, leftSnapW + extra * 0.18);
          } else {
            next = rawNext;
          }

          currentOffsetRef.current = next;
          translateX.value = next;

          const dir: 'none' | 'right' | 'left' =
            next > 2 ? 'right' : next < -2 ? 'left' : 'none';

          // 右滑越过「编辑」右边界时触发轻震动刻度，提示松手即悬停展开三按钮
          const pastEdit = rawNext >= editEnd;
          if (pastEdit && !crossedEditMarkerRef.current) {
            crossedEditMarkerRef.current = true;
            hapticSelection();
          } else if (!pastEdit && crossedEditMarkerRef.current) {
            crossedEditMarkerRef.current = false;
          }

          // 深度左滑仅在允许「本轮移除」时给出刻度触感反馈，绝不触发「熟·移除」
          const isOverLeftDeep = allowRound && next <= -deepThreshold;
          if (isOverLeftDeep && !crossedLeftDeepRef.current) {
            crossedLeftDeepRef.current = true;
            hapticSelection();
          } else if (!isOverLeftDeep && crossedLeftDeepRef.current) {
            crossedLeftDeepRef.current = false;
          }
          setSwipeDir((prev) => (prev === dir ? prev : dir));
        },
        onPanResponderRelease: (_evt, gs) => {
          if (didDragRef.current || Math.abs(gs.dx) > 6) {
            // 记录拖拽结束时间戳，屏蔽浏览器 mouseup 后自动派发的合成 click 误触发 closeSwipe
            lastSwipeEndAtRef.current = Date.now();
          }
          const { actionsW, editEnd } = rightMetricsRef.current;
          const { canRoundDismiss: allowRound, snapW: leftSnapW, deepThreshold } =
            leftMetricsRef.current;
          const current = currentOffsetRef.current;
          const rawRight = rawRightPullRef.current;

          // 深度左滑：仅在允许本轮移除时快捷触发「本轮移除」二次确认弹窗（绝不触发熟·移除）
          if (allowRound && current <= -deepThreshold) {
            currentOffsetRef.current = -leftSnapW;
            translateX.value = withTiming(-leftSnapW, {
              duration: 160,
              easing: Easing.out(Easing.cubic),
            });
            setSwipeDir('left');
            callbacksRef.current.triggerRoundDismiss();
            return;
          }

          // 若此前已悬停展开右滑，向左回拖超过 24px 即丝滑收起
          if (startOffsetRef.current > 0 && gs.dx < -24) {
            callbacksRef.current.closeSwipe();
            return;
          }

          // 若此前已悬停展开左滑，向右回拖超过 24px 即丝滑收起
          if (startOffsetRef.current < 0 && gs.dx > 24) {
            callbacksRef.current.closeSwipe();
            return;
          }

          // 右滑越过「编辑」右边界（按比例精确对齐三按钮）-> 松手自动悬停展示「标记-1 | 编辑 | 星标」
          if (rawRight >= editEnd) {
            currentOffsetRef.current = actionsW;
            translateX.value = withTiming(actionsW, {
              duration: 180,
              easing: Easing.out(Easing.cubic),
            });
            setSwipeDir('right');
          } else if (current <= -40) {
            // 轻度左滑：悬停展开左滑按钮区，由用户手动点击选择
            currentOffsetRef.current = -leftSnapW;
            translateX.value = withTiming(-leftSnapW, {
              duration: 170,
              easing: Easing.out(Easing.cubic),
            });
            setSwipeDir('left');
          } else {
            callbacksRef.current.closeSwipe();
          }
        },
        onPanResponderTerminate: () => {
          lastSwipeEndAtRef.current = Date.now();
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

  const roundDismissBg = theme.mint;
  const roundDismissFg = theme.onMint;
  const masterDismissBg = theme.semantic.mintGreen.bg;
  const masterDismissFg = theme.semantic.mintGreen.fg;

  const underlayBg =
    swipeDir === 'left'
      ? canRoundDismiss
        ? roundDismissBg
        : masterDismissBg
      : swipeDir === 'right'
        ? theme.swipeStar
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
        if (w > 120) {
          rowWidthRef.current = w;
          setRowWidth((prev) => (Math.abs(prev - w) > 2 ? w : prev));
        }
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
          <View style={styles.classicActionsRow}>
            <Pressable
              style={[styles.classicBtn, { width: actionBtnWidth, backgroundColor: theme.swipeMinus }]}
              onPress={() => {
                closeSwipe();
                onDecrementUnfamiliar(word);
              }}
            >
              <LineIcon name="minus-circle" size={16} color="#FFFFFF" />
              <Text style={styles.classicLabel}>标记-1</Text>
            </Pressable>
            <Pressable
              style={[styles.classicBtn, { width: actionBtnWidth, backgroundColor: theme.swipeEdit }]}
              onPress={() => {
                closeSwipe();
                onEditMeaning(word);
              }}
            >
              <LineIcon name="edit-3" size={16} color="#FFFFFF" />
              <Text style={styles.classicLabel}>编辑</Text>
            </Pressable>
            <Pressable
              accessibilityLabel={starred ? '取消星标生词' : '标记为星标生词'}
              style={[styles.classicBtn, { width: actionBtnWidth, backgroundColor: theme.swipeStar }]}
              onPress={() => {
                hapticSelection();
                closeSwipe();
                handleStarPress(word);
              }}
            >
              <LineIcon name="star" size={16} color="#FFFFFF" filled={starred} />
              <Text style={styles.classicLabel}>{starred ? '已星标' : '星标'}</Text>
            </Pressable>
          </View>
        </View>
      )}

      {swipeDir === 'left' && (
        <View
          style={[
            styles.rightUnderlay,
            { backgroundColor: canRoundDismiss ? roundDismissBg : masterDismissBg },
          ]}
        >
          <View style={styles.leftSwipeActionsRow}>
            {canRoundDismiss ? (
              <Pressable
                accessibilityLabel="本轮移除"
                style={({ pressed }) => [
                  styles.leftSwipeBtn,
                  {
                    width: leftDualBtnWidth,
                    backgroundColor: roundDismissBg,
                    borderRightWidth: StyleSheet.hairlineWidth,
                    borderRightColor: theme.cardBorder,
                    opacity: pressed ? 0.82 : 1,
                  },
                ]}
                onPress={triggerRoundDismiss}
              >
                <LineIcon name="eye-off" size={16} color={roundDismissFg} />
                <Text
                  style={[styles.leftSwipeBtnLabel, { color: roundDismissFg }]}
                  numberOfLines={1}
                >
                  本轮移除
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityLabel="熟·移除"
              style={({ pressed }) => [
                styles.leftSwipeBtn,
                {
                  width: canRoundDismiss ? leftDualBtnWidth : leftSingleBtnWidth,
                  backgroundColor: masterDismissBg,
                  opacity: pressed ? 0.82 : 1,
                },
              ]}
              onPress={triggerMasterSlideOut}
            >
              <LineIcon name="check" size={16} color={masterDismissFg} />
              <Text
                style={[styles.leftSwipeBtnLabel, { color: masterDismissFg }]}
                numberOfLines={1}
              >
                熟·移除
              </Text>
            </Pressable>
          </View>
        </View>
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

        {/* 卡片内容整体点击区：
            - 有任意一侧被遮挡时：点击灰色遮挡块之外的任何区域 -> 只播放单词，不揭开遮罩，不加不熟悉度
            - 单词和中文都显现时：点击单词本体之外的空白区域 -> 增加不熟悉度 */}
        <Pressable
          style={styles.cardBodyPressable}
          onPress={() => {
            if (Date.now() - lastSwipeEndAtRef.current < 320) return;
            if (swipeDir !== 'none') {
              closeSwipe();
              return;
            }
            if (bothVisible) {
              onWordTap(word);
            } else {
              onPlayOnly(word);
            }
          }}
          onLongPress={() => {
            if (Date.now() - lastSwipeEndAtRef.current < 320) return;
            if (swipeDir !== 'none') closeSwipe();
            onLongPress(word);
          }}
          delayLongPress={280}
        >
          {/* 左侧单词列 */}
          <View style={styles.wordCol}>
            {enMasked ? (
              <Pressable
                style={({ pressed }) => [
                  styles.maskPill,
                  { backgroundColor: theme.maskBlock },
                  pressed && { opacity: 0.78 },
                ]}
                onPress={(e) => {
                  e?.stopPropagation?.();
                  if (Date.now() - lastSwipeEndAtRef.current < 320) return;
                  if (swipeDir !== 'none') {
                    closeSwipe();
                    return;
                  }
                  onRevealOnly(word.id);
                }}
                onLongPress={() => {
                  if (Date.now() - lastSwipeEndAtRef.current < 320) return;
                  if (swipeDir !== 'none') closeSwipe();
                  onLongPress(word);
                }}
                delayLongPress={280}
              >
                <Text
                  style={[
                    styles.maskText,
                    { color: theme.textSecondary, fontSize: scaleFont(13, fontScale) },
                  ]}
                >
                  点击显示单词
                </Text>
              </Pressable>
            ) : (
              <Pressable
                style={({ pressed }) => [styles.wordTextHit, pressed && { opacity: 0.7 }]}
                onPress={(e) => {
                  e?.stopPropagation?.();
                  if (Date.now() - lastSwipeEndAtRef.current < 320) return;
                  if (swipeDir !== 'none') {
                    closeSwipe();
                    return;
                  }
                  // 点击单词本体：永远只播放发音，绝不揭开中文遮罩、不增加不熟悉度
                  onPlayOnly(word);
                }}
                onLongPress={() => {
                  if (Date.now() - lastSwipeEndAtRef.current < 320) return;
                  if (swipeDir !== 'none') closeSwipe();
                  onLongPress(word);
                }}
                delayLongPress={280}
              >
                <View style={styles.wordTitleRow}>
                  <Text
                    style={[
                      styles.spelling,
                      {
                        color: theme.textPrimary,
                        fontSize: scaleFont(
                          word.spelling.length >= 16
                            ? 13.5
                            : word.spelling.length >= 13
                              ? 15
                              : word.spelling.length >= 10
                                ? 16.5
                                : 19,
                          fontScale
                        ),
                      },
                    ]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.62}
                  >
                    {word.spelling}
                  </Text>
                  {typeof returnedMilestoneDay === 'number' && returnedMilestoneDay > 0 ? (
                    <View
                      style={[
                        styles.returnBadge,
                        { backgroundColor: theme.semantic.mintGreen.bg },
                      ]}
                    >
                      <Text
                        style={[
                          styles.returnBadgeText,
                          { color: theme.semantic.mintGreen.fg },
                        ]}
                      >
                        {returnedMilestoneDay}天回归
                      </Text>
                    </View>
                  ) : null}
                </View>
                {phoneticDisplay ? (
                  <Text
                    style={[
                      styles.phoneticSub,
                      {
                        color: theme.textTertiary,
                        fontSize: scaleFont(11, fontScale),
                      },
                    ]}
                    numberOfLines={1}
                  >
                    {phoneticDisplay}
                  </Text>
                ) : null}
              </Pressable>
            )}
          </View>

          {/* 右侧释义 / 灰色遮挡区 */}
          <View style={styles.meaningCol}>
            {zhMasked ? (
              <Pressable
                style={({ pressed }) => [
                  styles.maskPill,
                  { backgroundColor: theme.maskBlock },
                  pressed && { opacity: 0.78 },
                ]}
                onPress={(e) => {
                  e?.stopPropagation?.();
                  if (Date.now() - lastSwipeEndAtRef.current < 320) return;
                  if (swipeDir !== 'none') {
                    closeSwipe();
                    return;
                  }
                  // 只有点击中文被遮挡的灰色区域，中文才会显现（不增加不熟悉度）
                  onRevealOnly(word.id);
                }}
                onLongPress={() => {
                  if (Date.now() - lastSwipeEndAtRef.current < 320) return;
                  if (swipeDir !== 'none') closeSwipe();
                  onLongPress(word);
                }}
                delayLongPress={280}
              />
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
          </View>

          {/* 星标标记与不熟悉度角标 */}
          <View style={styles.badgeCol}>
            {starred ? (
              <LineIcon name="star" size={12.5} color={theme.swipeStar} filled />
            ) : null}
            {unfamiliarCount > 0 ? (
              <View style={[styles.badgePill, { backgroundColor: stripColors.bg }]}>
                <Text style={[styles.badgeText, { color: stripColors.text }]}>{badgeText}</Text>
              </View>
            ) : null}
          </View>
        </Pressable>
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
    flexDirection: 'row',
    alignItems: 'stretch',
    justifyContent: 'flex-end',
  },
  leftSwipeActionsRow: {
    flexDirection: 'row',
    height: '100%',
  },
  leftSwipeBtn: {
    height: '100%',
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  leftSwipeBtnLabel: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  returnBadge: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 6,
    flexShrink: 0,
  },
  returnBadgeText: {
    fontSize: 9.5,
    fontWeight: '700',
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
  cardBodyPressable: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    height: '100%',
  },
  wordCol: {
    flex: 1.05,
    height: '100%',
    justifyContent: 'center',
    paddingLeft: 12,
    paddingRight: 8,
  },
  wordTextHit: {
    alignSelf: 'flex-start',
    paddingVertical: 4,
    paddingRight: 6,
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
  phoneticSub: {
    marginTop: 1,
    fontWeight: '400',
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
    gap: 3,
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
