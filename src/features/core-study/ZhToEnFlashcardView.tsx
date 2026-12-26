/**
 * src/features/core-study/ZhToEnFlashcardView.tsx
 * --------------------------------------------------------
 * Parro 物理 3D 悬浮闪卡（同步透视阴影 + 360° 渐进阻力悬浮 + 滑动/点击翻转 + 方向飞出与撤回）：
 *   1. 双面硬卡在固定柔光下向背景板投影，切卡后新卡从正中浮现。
 *   2. 360° 悬浮把玩与滑动翻转：
 *        - 按住卡片任意方向拖动：实时 3D rotateX/rotateY 俯仰与旋转 + 非线性渐进阻力（越近极限越难掰）
 *          + 卡片悬浮微抬升 + 随倾斜角度变化的哑光明暗；
 *        - 水平拖动跨过临界角（±46°）触发一次清脆过档震动，松手顺势翻转 180° 至另一面；
 *        - 未达临界角松手，卡片自动弹性归位回正；
 *        - 轻点卡片左侧逆时针 -180° 翻转，轻点右侧顺时针 +180° 翻转。
 *   3. 按钮驱动切卡与专属物理飞出：
 *        - 底部主排 3 键：不认识（左滑出）/ 模糊（左滑出）/ 认识（右滑出）；
 *        - 底部按钮左上方：「‹ 上一张」支持随时撤回上一张（含熟词移除的真实回滚与反向飞入还原）；
 *        - 底部按钮右上方靠右：缩小圆形「熟」按钮，点击后弹出确认弹窗，确认后向上滑出移除。
 *   4. 未翻转自动翻面保护：点击任意反馈按钮（含确认后的「熟」）时，若当前卡片尚未被翻转过，
 *      自动翻面展示背面并停顿 1 秒，再按对应方向滑出切到下一张。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { LineIcon } from '@core/components/LineIcon';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import { SlotRenderer } from '@core/plugin-system/SlotRenderer';
import { useUserContentStore } from '@core/state/userContentStore';
import { floatingShadow, fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import {
  hapticConfirm,
  hapticKeyAction,
  hapticKeyTap,
  hapticSelection,
  parroAlert,
} from '@core/ui';
import { conciseWordMeanings, formatConciseMeaningLine } from '@core/utils/conciseMeaning';

import {
  UNFLIPPED_AUTO_FLIP_PAUSE_MS,
  computeFlashcardPlanes,
  computeHoverTransform,
  exitDirectionForFeedback,
  resolveDragFlipDirection,
  type CardExitDirection,
} from './flashcardPhysics';
import { FlashcardGroundShadow } from './FlashcardGroundShadow';
import { useStudyPrefsStore } from './studyPrefs';
import {
  FLASHCARD_BUTTON_OPTIONS,
  formatPhonetic,
  joinSyllables,
  sourceLabel,
} from './studyHelpers';
import type { FeedbackMap, SessionWordItem, StudyFeedback } from './types';

export type FlashcardFrontMode = 'zh' | 'en';

export interface FlashcardUndoRequest {
  seq: number;
  targetIndex: number;
  fromDirection: CardExitDirection;
}

const FLIP_DURATION_MS = 270;
const SHUFFLE_SPIN_MS = 500;
const CARD_EXIT_MS = 225;

// 刚性硬卡专用高刚度近临界阻尼弹簧：回弹干脆利落、无果冻软晃感
const SPRING_RESTORE = {
  damping: 32,
  stiffness: 420,
  mass: 0.72,
};

const SPRING_FLIP = {
  damping: 29,
  stiffness: 340,
  mass: 0.74,
};

const ABSOLUTE_FILL = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
} as const;

const PRIMARY_FEEDBACK_OPTIONS = FLASHCARD_BUTTON_OPTIONS.filter(
  (opt) => opt.feedback !== 'mastered'
);

const STAMP_LABELS: Record<StudyFeedback, string> = {
  unfamiliar: '不认识',
  fuzzy: '模糊',
  know: '认识',
  mastered: '熟词移除',
};

function isZhFacingAngle(deg: number): boolean {
  const mod = ((Math.round(deg) % 360) + 360) % 360;
  return mod < 90 || mod >= 270;
}

export interface ZhToEnFlashcardViewProps {
  theme: AppTheme;
  items: SessionWordItem[];
  feedbackById: FeedbackMap;
  profile: UserProficiencyProfile;
  cardMode?: FlashcardFrontMode;
  modeSwitchSeq?: number;
  shuffleSeq?: number;
  hideProgressBar?: boolean;
  /** 是否允许返回上一张卡片（由外层历史栈控制） */
  canGoPrevious?: boolean;
  /** 外层撤回完成后下发的反向飞入恢复指令 */
  undoRequest?: FlashcardUndoRequest | null;
  onSpeak: (word: Word) => void;
  onFeedback: (item: SessionWordItem, feedback: StudyFeedback, itemIndex: number) => void;
  onUndoPrevious?: () => void;
  onOpenDetail: (item: SessionWordItem) => void;
}

export function ZhToEnFlashcardView({
  theme,
  items,
  feedbackById,
  profile,
  cardMode = 'zh',
  modeSwitchSeq = 0,
  shuffleSeq = 0,
  hideProgressBar = false,
  canGoPrevious = false,
  undoRequest = null,
  onSpeak,
  onFeedback,
  onUndoPrevious,
  onOpenDetail: _onOpenDetail,
}: ZhToEnFlashcardViewProps) {
  const autoSpeakOnFlip = useStudyPrefsStore((state) => state.autoSpeakOnFlip);

  const [displayItems, setDisplayItems] = useState<SessionWordItem[]>(items);
  const [index, setIndex] = useState(0);
  const [visibleSide, setVisibleSide] = useState<'zh' | 'en'>(cardMode);
  const [hasFlippedCurrent, setHasFlippedCurrent] = useState(false);
  const [autoFlipStatusText, setAutoFlipStatusText] = useState<string | null>(null);
  const [exitingFeedback, setExitingFeedback] = useState<StudyFeedback | null>(null);
  const [expandedOpen, setExpandedOpen] = useState(false);

  // 连续 3D 旋转角（度）：偶数×180° = 中文面朝上，奇数×180° = 英文面朝上
  const initialAngle = cardMode === 'en' ? 180 : 0;
  const angle = useSharedValue(initialAngle);
  const baseAngleRef = useRef(initialAngle);

  // 360° 悬浮姿态共享值
  const tiltX = useSharedValue(0);
  const rollZ = useSharedValue(0);
  const hoverX = useSharedValue(0);
  const hoverY = useSharedValue(0);
  const hoverScale = useSharedValue(1);

  // 方向滑出共享值
  const exitX = useSharedValue(0);
  const exitY = useSharedValue(0);
  const exitRotZ = useSharedValue(0);
  const exitScale = useSharedValue(1);
  const cardOpacity = useSharedValue(1);

  const cardWidthRef = useRef(320);
  const [deckSize, setDeckSize] = useState({ width: 0, height: 0 });
  const hasFlippedRef = useRef(false);
  const advancingRef = useRef(false);
  const draggingRef = useRef(false);
  const crossedThresholdRef = useRef(false);
  const prevShuffleSeqRef = useRef(shuffleSeq);
  const prevModeSwitchSeqRef = useRef(modeSwitchSeq);
  const prevUndoSeqRef = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const handledShuffleItemsRef = useRef<SessionWordItem[] | null>(null);
  const currentRef = useRef<SessionWordItem | null>(null);
  const autoSpeakRef = useRef(autoSpeakOnFlip);
  autoSpeakRef.current = autoSpeakOnFlip;
  const onSpeakRef = useRef(onSpeak);
  onSpeakRef.current = onSpeak;

  const swapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoFlipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const favorites = useUserContentStore((s) => s.favorites);
  const addFavorite = useUserContentStore((s) => s.addFavorite);
  const removeFavorite = useUserContentStore((s) => s.removeFavorite);

  const clearPendingTimers = useCallback(() => {
    if (swapTimerRef.current) {
      clearTimeout(swapTimerRef.current);
      swapTimerRef.current = null;
    }
    if (autoFlipTimerRef.current) {
      clearTimeout(autoFlipTimerRef.current);
      autoFlipTimerRef.current = null;
    }
    if (advanceTimerRef.current) {
      clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }, []);

  const resetHoverImmediate = useCallback(() => {
    tiltX.value = 0;
    rollZ.value = 0;
    hoverX.value = 0;
    hoverY.value = 0;
    hoverScale.value = 1;
  }, [hoverScale, hoverX, hoverY, rollZ, tiltX]);

  const springHoverBackToRest = useCallback(() => {
    tiltX.value = withSpring(0, SPRING_RESTORE);
    rollZ.value = withSpring(0, SPRING_RESTORE);
    hoverX.value = withSpring(0, SPRING_RESTORE);
    hoverY.value = withSpring(0, SPRING_RESTORE);
    hoverScale.value = withSpring(1, SPRING_RESTORE);
  }, [hoverScale, hoverX, hoverY, rollZ, tiltX]);

  const currentWordForBookmark = displayItems[index]?.word ?? null;
  const savedCardFavorite = useMemo(
    () =>
      currentWordForBookmark
        ? favorites.find(
            (f) => f.wordId === currentWordForBookmark.id && f.title === '收藏单词'
          ) ?? null
        : null,
    [currentWordForBookmark, favorites]
  );
  const expandedBookmarked = savedCardFavorite !== null;

  const handleToggleExpandedStar = useCallback(async () => {
    if (!currentWordForBookmark) return;
    hapticSelection();
    if (savedCardFavorite) {
      await removeFavorite(savedCardFavorite.id);
      return;
    }
    const concise = formatConciseMeaningLine(currentWordForBookmark.meanings);
    await addFavorite({
      wordId: currentWordForBookmark.id,
      spelling: currentWordForBookmark.spelling,
      kind: 'ai_note',
      title: '收藏单词',
      content: concise || currentWordForBookmark.spelling,
    });
  }, [addFavorite, currentWordForBookmark, removeFavorite, savedCardFavorite]);

  useEffect(() => {
    return () => {
      clearPendingTimers();
    };
  }, [clearPendingTimers]);

  // 响应「洗牌」：卡片顺时针 360° 翻转，在 180° 侧面瞬间切入新的洗牌单词，落回正面仍保持当前语言面
  useEffect(() => {
    if (shuffleSeq === prevShuffleSeqRef.current) return;
    prevShuffleSeqRef.current = shuffleSeq;
    handledShuffleItemsRef.current = itemsRef.current;
    clearPendingTimers();
    setExpandedOpen(false);
    setAutoFlipStatusText(null);
    setExitingFeedback(null);
    advancingRef.current = false;
    hasFlippedRef.current = false;
    setHasFlippedCurrent(false);
    resetHoverImmediate();
    exitX.value = 0;
    exitY.value = 0;
    exitRotZ.value = 0;
    exitScale.value = 1;
    cardOpacity.value = 1;

    const nextList = itemsRef.current;
    const currentlyZh = isZhFacingAngle(baseAngleRef.current);
    const wantZh = cardMode === 'zh';
    const delta = currentlyZh === wantZh ? 360 : 540;
    const target = baseAngleRef.current + delta;
    baseAngleRef.current = target;
    setVisibleSide(cardMode);

    angle.value = withTiming(target, {
      duration: SHUFFLE_SPIN_MS,
      easing: Easing.inOut(Easing.cubic),
    });
    hoverScale.value = withSequence(
      withTiming(1.035, { duration: SHUFFLE_SPIN_MS / 2, easing: Easing.out(Easing.quad) }),
      withTiming(1, { duration: SHUFFLE_SPIN_MS / 2, easing: Easing.inOut(Easing.quad) })
    );

    swapTimerRef.current = setTimeout(() => {
      swapTimerRef.current = null;
      setDisplayItems(nextList);
      setIndex(0);
      if (cardMode === 'en' && autoSpeakRef.current && nextList[0]) {
        onSpeakRef.current(nextList[0].word);
      }
    }, Math.round(SHUFFLE_SPIN_MS * 0.5));
  }, [
    shuffleSeq,
    angle,
    cardMode,
    clearPendingTimers,
    resetHoverImmediate,
    exitX,
    exitY,
    exitRotZ,
    exitScale,
    cardOpacity,
    hoverScale,
  ]);

  // 响应「中文 ↔ 英文」模式切换：顺时针 +180° 翻转到目标面
  useEffect(() => {
    if (modeSwitchSeq === prevModeSwitchSeqRef.current) return;
    prevModeSwitchSeqRef.current = modeSwitchSeq;
    clearPendingTimers();
    advancingRef.current = false;
    setAutoFlipStatusText(null);
    setExitingFeedback(null);
    setExpandedOpen(false);
    resetHoverImmediate();
    exitX.value = 0;
    exitY.value = 0;
    exitRotZ.value = 0;
    exitScale.value = 1;
    cardOpacity.value = 1;

    const currentlyZh = isZhFacingAngle(baseAngleRef.current);
    const wantZh = cardMode === 'zh';
    const delta = currentlyZh !== wantZh ? 180 : 360;
    const target = baseAngleRef.current + delta;
    baseAngleRef.current = target;
    setVisibleSide(cardMode);
    hasFlippedRef.current = false;
    setHasFlippedCurrent(false);

    angle.value = withTiming(target, {
      duration: delta === 180 ? FLIP_DURATION_MS : SHUFFLE_SPIN_MS,
      easing: Easing.inOut(Easing.cubic),
    });

    if (cardMode === 'en' && autoSpeakOnFlip) {
      const curr = displayItems[index];
      if (curr) onSpeak(curr.word);
    }
  }, [
    modeSwitchSeq,
    cardMode,
    angle,
    autoSpeakOnFlip,
    displayItems,
    index,
    onSpeak,
    clearPendingTimers,
    resetHoverImmediate,
    exitX,
    exitY,
    exitRotZ,
    exitScale,
    cardOpacity,
  ]);

  // 响应外层「返回上一张（含撤回熟词移除）」：从卡片原本飞出的方向反向飞回桌面
  useEffect(() => {
    if (!undoRequest || undoRequest.seq === prevUndoSeqRef.current) return;
    prevUndoSeqRef.current = undoRequest.seq;
    clearPendingTimers();
    advancingRef.current = false;
    setExpandedOpen(false);
    setAutoFlipStatusText(null);
    setExitingFeedback(null);
    resetHoverImmediate();

    const safeIdx = Math.max(0, Math.min(undoRequest.targetIndex, Math.max(0, displayItems.length - 1)));
    const resetAngle = cardMode === 'en' ? 180 : 0;
    baseAngleRef.current = resetAngle;
    angle.value = resetAngle;
    setVisibleSide(cardMode);
    hasFlippedRef.current = false;
    setHasFlippedCurrent(false);
    setIndex(safeIdx);

    // 反向起点（左出左回 / 右出右回 / 上出上回）
    const startX =
      undoRequest.fromDirection === 'left'
        ? -300
        : undoRequest.fromDirection === 'right'
          ? 300
          : 0;
    const startY = undoRequest.fromDirection === 'up' ? -340 : 18;
    const startRot =
      undoRequest.fromDirection === 'left'
        ? -10
        : undoRequest.fromDirection === 'right'
          ? 10
          : 0;

    exitX.value = startX;
    exitY.value = startY;
    exitRotZ.value = startRot;
    exitScale.value = undoRequest.fromDirection === 'up' ? 0.92 : 0.97;
    cardOpacity.value = 0.25;

    exitX.value = withSpring(0, SPRING_FLIP);
    exitY.value = withSpring(0, SPRING_FLIP);
    exitRotZ.value = withSpring(0, SPRING_FLIP);
    exitScale.value = withSpring(1, SPRING_FLIP);
    cardOpacity.value = withTiming(1, { duration: 220 });
  }, [
    undoRequest,
    clearPendingTimers,
    resetHoverImmediate,
    displayItems.length,
    cardMode,
    angle,
    exitX,
    exitY,
    exitRotZ,
    exitScale,
    cardOpacity,
  ]);

  // 切换单元/词表（非洗牌触发）时重置
  useEffect(() => {
    if (handledShuffleItemsRef.current === items) return;
    clearPendingTimers();
    setDisplayItems(items);
    setIndex(0);
    setExpandedOpen(false);
    setAutoFlipStatusText(null);
    setExitingFeedback(null);
    const resetAngle = cardMode === 'en' ? 180 : 0;
    baseAngleRef.current = resetAngle;
    angle.value = resetAngle;
    setVisibleSide(cardMode);
    hasFlippedRef.current = false;
    setHasFlippedCurrent(false);
    resetHoverImmediate();
    exitX.value = 0;
    exitY.value = 0;
    exitRotZ.value = 0;
    exitScale.value = 1;
    cardOpacity.value = 1;
    advancingRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  const current: SessionWordItem | null =
    index >= 0 && index < displayItems.length ? displayItems[index] : null;
  currentRef.current = current;

  const commitFlipByDirection = useCallback(
    (direction: 1 | -1, useSpringMotion = true) => {
      const targetItem = currentRef.current;
      if (targetItem === null) return;
      const target = baseAngleRef.current + direction * 180;
      baseAngleRef.current = target;
      const nextSide: 'zh' | 'en' = isZhFacingAngle(target) ? 'zh' : 'en';
      setVisibleSide(nextSide);
      hasFlippedRef.current = true;
      setHasFlippedCurrent(true);

      if (useSpringMotion) {
        angle.value = withSpring(target, SPRING_FLIP);
      } else {
        angle.value = withTiming(target, {
          duration: FLIP_DURATION_MS,
          easing: Easing.inOut(Easing.cubic),
        });
      }

      if (nextSide === 'en' && autoSpeakRef.current) {
        onSpeakRef.current(targetItem.word);
      }
    },
    [angle]
  );

  // 点击左侧逆时针 (-180°)，点击右侧顺时针 (+180°)
  const handleSidePress = useCallback(
    (side: 'left' | 'right') => {
      if (currentRef.current === null || advancingRef.current || draggingRef.current) return;
      hapticSelection();
      commitFlipByDirection(side === 'right' ? 1 : -1, false);
    },
    [commitFlipByDirection]
  );

  // 360° 悬浮卡片手势（非线性渐进阻力 + 跨阈值自动翻转 + 未达阈值弹性回正）
  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_evt, gs) => {
          if (advancingRef.current || currentRef.current === null) return false;
          return Math.hypot(gs.dx, gs.dy) > 7;
        },
        onPanResponderGrant: () => {
          draggingRef.current = true;
          crossedThresholdRef.current = false;
        },
        onPanResponderMove: (_evt, gs) => {
          if (advancingRef.current) return;
          const sample = computeHoverTransform(gs.dx, gs.dy, cardWidthRef.current);
          angle.value = baseAngleRef.current + sample.dragRotateYDeg;
          tiltX.value = sample.tiltRotateXDeg;
          rollZ.value = sample.rollRotateZDeg;
          hoverX.value = sample.hoverTranslateX;
          hoverY.value = sample.hoverTranslateY;
          hoverScale.value = sample.hoverScale;

          if (sample.crossedFlipThreshold && !crossedThresholdRef.current) {
            crossedThresholdRef.current = true;
            hapticKeyTap();
          } else if (!sample.crossedFlipThreshold && crossedThresholdRef.current) {
            crossedThresholdRef.current = false;
          }
        },
        onPanResponderRelease: (_evt, gs) => {
          draggingRef.current = false;
          crossedThresholdRef.current = false;
          if (advancingRef.current) {
            springHoverBackToRest();
            return;
          }
          const sample = computeHoverTransform(gs.dx, gs.dy, cardWidthRef.current);
          const flipDir = resolveDragFlipDirection(sample.dragRotateYDeg, gs.vx);
          springHoverBackToRest();
          if (flipDir !== 0) {
            hapticKeyAction();
            commitFlipByDirection(flipDir, true);
          } else {
            angle.value = withSpring(baseAngleRef.current, SPRING_RESTORE);
          }
        },
        onPanResponderTerminate: () => {
          draggingRef.current = false;
          crossedThresholdRef.current = false;
          springHoverBackToRest();
          angle.value = withSpring(baseAngleRef.current, SPRING_RESTORE);
        },
      }),
    [
      angle,
      commitFlipByDirection,
      hoverScale,
      hoverX,
      hoverY,
      rollZ,
      springHoverBackToRest,
      tiltX,
    ]
  );

  // 执行物理方向飞出，新卡从正中浮现
  const runDirectionalExit = useCallback(
    (targetItem: SessionWordItem, feedback: StudyFeedback, targetIndex: number) => {
      const dir = exitDirectionForFeedback(feedback);
      setAutoFlipStatusText(null);
      setExitingFeedback(feedback);
      resetHoverImmediate();

      if (feedback === 'mastered') hapticConfirm();
      else hapticKeyAction();

      // 主卡按对应方向物理滑出（不熟/模糊向左，认识向右，熟词向上）
      const outX = dir === 'left' ? -390 : dir === 'right' ? 390 : 0;
      const outY = dir === 'up' ? -470 : 24;
      const outRot = dir === 'left' ? -13 : dir === 'right' ? 13 : 0;
      const outScale = dir === 'up' ? 0.9 : 0.96;

      exitX.value = withTiming(outX, { duration: CARD_EXIT_MS, easing: Easing.in(Easing.cubic) });
      exitY.value = withTiming(outY, { duration: CARD_EXIT_MS, easing: Easing.in(Easing.cubic) });
      exitRotZ.value = withTiming(outRot, { duration: CARD_EXIT_MS, easing: Easing.in(Easing.cubic) });
      exitScale.value = withTiming(outScale, { duration: CARD_EXIT_MS, easing: Easing.in(Easing.cubic) });
      cardOpacity.value = withTiming(0, { duration: CARD_EXIT_MS });

      onFeedback(targetItem, feedback, targetIndex);

      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = setTimeout(() => {
        const nextIdx = targetIndex + 1;
        const resetAngle = cardMode === 'en' ? 180 : 0;
        baseAngleRef.current = resetAngle;
        angle.value = resetAngle;
        setVisibleSide(cardMode);
        hasFlippedRef.current = false;
        setHasFlippedCurrent(false);
        setExitingFeedback(null);
        setIndex(nextIdx);

        // 方案 A：新硬卡从正中柔和抬升并清脆落位
        exitX.value = 0;
        exitY.value = 16;
        exitRotZ.value = 0;
        exitScale.value = 0.9;
        cardOpacity.value = 0;
        cardOpacity.value = withTiming(1, { duration: 185, easing: Easing.out(Easing.quad) });
        exitY.value = withSpring(0, SPRING_RESTORE);
        exitScale.value = withSpring(1, SPRING_RESTORE);

        if (cardMode === 'en' && autoSpeakOnFlip) {
          const nextItem = displayItems[nextIdx];
          if (nextItem) onSpeak(nextItem.word);
        }

        advancingRef.current = false;
      }, CARD_EXIT_MS);
    },
    [
      angle,
      autoSpeakOnFlip,
      cardMode,
      cardOpacity,
      displayItems,
      exitRotZ,
      exitScale,
      exitX,
      exitY,
      onFeedback,
      onSpeak,
      resetHoverImmediate,
    ]
  );

  // 点击任意反馈按钮（含确认后的「熟」）：未翻面时先自动翻面并停顿 1s，再按对应方向滑出
  const triggerFeedback = useCallback(
    (feedback: StudyFeedback) => {
      if (current === null || advancingRef.current) return;
      advancingRef.current = true;
      setExpandedOpen(false);
      springHoverBackToRest();

      const targetItem = current;
      const targetIndex = index;

      if (!hasFlippedRef.current) {
        hapticSelection();
        commitFlipByDirection(1, false);
        setAutoFlipStatusText(
          feedback === 'mastered'
            ? '已翻面核对 · 1 秒后向上移出熟词'
            : `已翻面核对 · 1 秒后归入「${STAMP_LABELS[feedback]}」`
        );
        if (autoFlipTimerRef.current) clearTimeout(autoFlipTimerRef.current);
        autoFlipTimerRef.current = setTimeout(() => {
          autoFlipTimerRef.current = null;
          runDirectionalExit(targetItem, feedback, targetIndex);
        }, UNFLIPPED_AUTO_FLIP_PAUSE_MS);
        return;
      }

      runDirectionalExit(targetItem, feedback, targetIndex);
    },
    [commitFlipByDirection, current, index, runDirectionalExit, springHoverBackToRest]
  );

  // 点击右下角上方圆形「熟」按钮：必须弹窗确认，确认后才执行（未翻面同样先翻面停 1s，再向上滑出）
  const handlePressMasteredCircle = useCallback(() => {
    if (current === null || advancingRef.current) return;
    hapticSelection();
    parroAlert(
      '是否标记为熟词并移除？',
      `「${current.word.spelling}」将被标记为熟词并向上移出当前闪卡，后续按熟词回归设置参与复习（点「上一张」可随时撤回）。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '确认移除',
          onPress: () => {
            triggerFeedback('mastered');
          },
        },
      ]
    );
  }, [current, triggerFeedback]);

  const handlePressUndoPrevious = useCallback(() => {
    if (!canGoPrevious || !onUndoPrevious) return;
    hapticSelection();
    clearPendingTimers();
    advancingRef.current = false;
    setAutoFlipStatusText(null);
    setExitingFeedback(null);
    onUndoPrevious();
  }, [canGoPrevious, clearPendingTimers, onUndoPrevious]);

  // 卡面与影子一起平移和进出场，只有卡片本身做相机透视旋转。
  const stageAnimStyle = useAnimatedStyle(() => ({
    opacity: cardOpacity.value,
    transform: [
      { translateX: exitX.value + hoverX.value },
      { translateY: exitY.value + hoverY.value },
      { scale: exitScale.value * hoverScale.value },
    ],
  }));
  const planes = useDerivedValue(() =>
    computeFlashcardPlanes(angle.value, tiltX.value, exitRotZ.value + rollZ.value)
  );

  const zhFaceAnimStyle = useAnimatedStyle(() => planes.value.zh);
  const enFaceAnimStyle = useAnimatedStyle(() => planes.value.en);
  const matteShadeStyle = useAnimatedStyle(() => planes.value.matte);

  const total = displayItems.length;
  const doneCount = total > 0 ? Math.min(index, total) : 0;
  const progressPercent = total > 0 ? Math.round((doneCount / total) * 100) : 0;

  if (current === null) {
    return (
      <View style={styles.container}>
        <View
          style={[
            styles.doneCard,
            { backgroundColor: theme.card, borderColor: theme.cardBorder },
          ]}
        >
          <View style={[styles.doneIconCircle, { backgroundColor: theme.accentSoft }]}>
            <LineIcon name="check" size={26} color={theme.accent} />
          </View>
          <Text style={[styles.doneTitle, { color: theme.textPrimary }]}>
            {total === 0 ? '今天没有需要背的单词' : '本组闪卡已全部完成'}
          </Text>
          <Text style={[styles.doneHint, { color: theme.textSecondary }]}>
            {total === 0
              ? '去词书计划切换词书，或在我的内容里添加明日额外单词。'
              : `共 ${total} 词已记录反馈，复习节奏已同步更新。`}
          </Text>
        </View>
      </View>
    );
  }

  const frontMeanings = conciseWordMeanings(current.word.meanings, 2, 2);
  const syllables = joinSyllables(current.word);
  const usPhonetic =
    current.word.phoneticUs !== undefined ? formatPhonetic(current.word.phoneticUs) : null;
  const ukPhonetic =
    current.word.phoneticUk !== undefined ? formatPhonetic(current.word.phoneticUk) : null;
  const contextSentence =
    current.extra !== null && current.extra.contextSentence !== undefined
      ? current.extra.contextSentence
      : null;
  const currentFeedback = feedbackById[current.word.id] ?? feedbackById[current.key];
  const masteredPalette = theme.mastery.mastered_green;

  const minimalEnSupplement =
    cardMode === 'zh'
      ? current.word.rootAffix && current.word.rootAffix.trim().length > 0
        ? current.word.rootAffix.trim()
        : syllables
          ? `音节 · ${syllables}`
          : frontMeanings.map((m) => (m.pos ? `${m.pos} ${m.zh}` : m.zh)).join('；')
      : syllables
        ? `音节 · ${syllables}`
        : '';

  const exitStampPalette = exitingFeedback
    ? theme.mastery[
        exitingFeedback === 'mastered'
          ? 'mastered_green'
          : exitingFeedback === 'know'
            ? 'known_blue'
            : exitingFeedback === 'fuzzy'
              ? 'fuzzy_yellow'
              : 'unfamiliar_red'
      ]
    : null;

  return (
    <View style={styles.container}>
      {!hideProgressBar && (
        <View style={styles.progressRow}>
          <View style={[styles.progressTrack, { backgroundColor: theme.sunken }]}>
            <View
              style={[
                styles.progressFill,
                { backgroundColor: theme.accent, width: `${progressPercent}%` },
              ]}
            />
          </View>
          <Text style={[styles.progressText, { color: theme.textTertiary }]}>
            {Math.min(index + 1, total)} / {total}
          </Text>
        </View>
      )}

      <View style={styles.stageWrap}>
        <View
          style={styles.deckContainer}
          onLayout={({ nativeEvent: { layout: { width, height } } }) => {
            if (width > 180) cardWidthRef.current = width;
            setDeckSize({ width, height });
          }}
        >
          <Animated.View
            {...panResponder.panHandlers}
            style={[styles.stage, stageAnimStyle]}
          >
            {deckSize.width > 0 && deckSize.height > 0 && (
              <FlashcardGroundShadow
                width={deckSize.width}
                height={deckSize.height}
                dark={theme.mode === 'dark'}
                angle={angle}
                tiltX={tiltX}
                rollZ={rollZ}
                exitRotZ={exitRotZ}
                hoverScale={hoverScale}
              />
            )}
            {/* ================= 中文面（angle = 偶数×180°） ================= */}
            <Animated.View
              pointerEvents={visibleSide === 'zh' ? 'auto' : 'none'}
              style={[
                styles.face,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.mode === 'dark' ? '#364659' : '#D5E0EC',
                },
                zhFaceAnimStyle,
              ]}
            >
              {/* 哑光硬卡平面受光变化层 */}
              <Animated.View
                pointerEvents="none"
                style={[styles.matteShadeOverlay, matteShadeStyle]}
              />

              {/* 底层左右分半点击区：左侧逆时针 -180° | 右侧顺时针 +180° */}
              <View style={styles.splitTapUnderlay}>
                <Pressable
                  accessibilityLabel="逆时针翻转卡片"
                  style={styles.splitHalf}
                  onPress={() => handleSidePress('left')}
                />
                <Pressable
                  accessibilityLabel="顺时针翻转卡片"
                  style={styles.splitHalf}
                  onPress={() => handleSidePress('right')}
                />
              </View>

              <View style={styles.faceInner} pointerEvents="box-none">
                <View style={styles.faceTop} pointerEvents="box-none">
                  <View
                    pointerEvents="none"
                    style={[
                      styles.sourceBadge,
                      {
                        backgroundColor:
                          current.source === 'extra_word'
                            ? theme.highlightYellow
                            : theme.accentSoft,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.sourceTag,
                        {
                          color:
                            current.source === 'extra_word'
                              ? theme.highlightYellowText
                              : theme.accent,
                        },
                      ]}
                    >
                      {sourceLabel(current)}
                    </Text>
                  </View>

                  {exitingFeedback && exitStampPalette ? (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.exitStamp,
                        {
                          backgroundColor: exitStampPalette.bg,
                          borderColor: exitStampPalette.border,
                        },
                      ]}
                    >
                      <Text style={{ color: exitStampPalette.fg, fontSize: 12, fontWeight: '800' }}>
                        {STAMP_LABELS[exitingFeedback]}
                      </Text>
                    </View>
                  ) : currentFeedback !== undefined ? (
                    <Text pointerEvents="none" style={[styles.markedTag, { color: theme.textTertiary }]}>
                      已标记
                    </Text>
                  ) : (
                    <Text pointerEvents="none" style={[styles.sideTag, { color: theme.textTertiary }]}>
                      {hasFlippedCurrent ? '已翻面' : '正面'}
                    </Text>
                  )}
                </View>

                <View style={styles.centerBlock} pointerEvents={cardMode === 'en' ? 'box-none' : 'none'}>
                  {cardMode === 'en' && (
                    <Text
                      pointerEvents="none"
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      style={[styles.backSpelling, { color: theme.textPrimary, marginBottom: 14 }]}
                    >
                      {current.word.spelling}
                    </Text>
                  )}
                  {frontMeanings.length === 0 ? (
                    <Text style={[styles.frontMeaning, { color: theme.textPrimary }]}>暂无释义</Text>
                  ) : cardMode === 'en' ? (
                    <Pressable
                      accessibilityLabel="点击黄色释义放大查看详情"
                      style={[styles.minimalSupplementPill, { backgroundColor: theme.highlightYellow }]}
                      onPress={() => setExpandedOpen(true)}
                    >
                      <Text
                        style={{
                          color: theme.highlightYellowText,
                          fontSize: 15,
                          fontWeight: '600',
                          textAlign: 'center',
                        }}
                        numberOfLines={2}
                      >
                        {frontMeanings
                          .map((m) => (m.pos.trim() ? `${m.pos.trim()} ${m.zh}` : m.zh))
                          .join('；')}
                      </Text>
                    </Pressable>
                  ) : (
                    frontMeanings.map((meaning, idx) => (
                      <View key={idx} style={styles.frontMeaningBlock}>
                        {meaning.pos.trim().length > 0 ? (
                          <Text style={[styles.frontPos, { color: theme.accent }]}>
                            {meaning.pos}
                          </Text>
                        ) : null}
                        <Text
                          style={[styles.frontMeaning, { color: theme.textPrimary }]}
                          numberOfLines={2}
                        >
                          {meaning.zh}
                        </Text>
                      </View>
                    ))
                  )}
                </View>

                <View style={styles.bottomHintRow} pointerEvents="none">
                  {autoFlipStatusText ? (
                    <View style={[styles.autoFlipPill, { backgroundColor: theme.accentSoft }]}>
                      <Text style={{ color: theme.accent, fontSize: 11.5, fontWeight: '700' }}>
                        {autoFlipStatusText}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            </Animated.View>

            {/* ================= 英文面（angle = 奇数×180°） ================= */}
            <Animated.View
              pointerEvents={visibleSide === 'en' ? 'auto' : 'none'}
              style={[
                styles.face,
                {
                  backgroundColor: theme.card,
                  borderColor: theme.mode === 'dark' ? '#364659' : '#D5E0EC',
                },
                enFaceAnimStyle,
              ]}
            >
              {/* 哑光硬卡平面受光变化层 */}
              <Animated.View
                pointerEvents="none"
                style={[styles.matteShadeOverlay, matteShadeStyle]}
              />

              {/* 底层左右分半点击区：左侧逆时针 -180° | 右侧顺时针 +180° */}
              <View style={styles.splitTapUnderlay}>
                <Pressable
                  accessibilityLabel="逆时针翻转卡片"
                  style={styles.splitHalf}
                  onPress={() => handleSidePress('left')}
                />
                <Pressable
                  accessibilityLabel="顺时针翻转卡片"
                  style={styles.splitHalf}
                  onPress={() => handleSidePress('right')}
                />
              </View>

              <View style={styles.faceInner} pointerEvents="box-none">
                <View style={styles.faceTop} pointerEvents="box-none">
                  <View
                    pointerEvents="none"
                    style={[styles.sourceBadge, { backgroundColor: theme.accentSoft }]}
                  >
                    <Text style={[styles.sourceTag, { color: theme.accent }]}>
                      {sourceLabel(current)}
                    </Text>
                  </View>

                  {exitingFeedback && exitStampPalette ? (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.exitStamp,
                        {
                          backgroundColor: exitStampPalette.bg,
                          borderColor: exitStampPalette.border,
                        },
                      ]}
                    >
                      <Text style={{ color: exitStampPalette.fg, fontSize: 12, fontWeight: '800' }}>
                        {STAMP_LABELS[exitingFeedback]}
                      </Text>
                    </View>
                  ) : currentFeedback !== undefined ? (
                    <Text pointerEvents="none" style={[styles.markedTag, { color: theme.textTertiary }]}>
                      已标记
                    </Text>
                  ) : (
                    <Text pointerEvents="none" style={[styles.sideTag, { color: theme.textTertiary }]}>
                      {hasFlippedCurrent ? '已翻面' : '正面'}
                    </Text>
                  )}
                </View>

                <View style={styles.centerBlock} pointerEvents="box-none">
                  <View style={styles.backTitleRow} pointerEvents="box-none">
                    <Text
                      pointerEvents="none"
                      style={[styles.backSpelling, { color: theme.textPrimary }]}
                      numberOfLines={1}
                      adjustsFontSizeToFit
                    >
                      {current.word.spelling}
                    </Text>
                    <Pressable
                      hitSlop={10}
                      style={[styles.speakerCircle, { backgroundColor: theme.accentSoft }]}
                      onPress={() => onSpeak(current.word)}
                    >
                      <LineIcon name="volume-2" size={17} color={theme.accent} />
                    </Pressable>
                  </View>

                  {(usPhonetic || ukPhonetic) && (
                    <Text pointerEvents="none" style={[styles.phoneticLine, { color: theme.textSecondary }]}>
                      {[usPhonetic ? `美 ${usPhonetic}` : '', ukPhonetic ? `英 ${ukPhonetic}` : '']
                        .filter(Boolean)
                        .join('  ·  ')}
                    </Text>
                  )}

                  {minimalEnSupplement.length > 0 && (
                    <Pressable
                      accessibilityLabel="点击黄色释义放大查看详情"
                      style={[styles.minimalSupplementPill, { backgroundColor: theme.highlightYellow }]}
                      onPress={() => setExpandedOpen(true)}
                    >
                      <Text
                        style={{
                          color: theme.highlightYellowText,
                          fontSize: 13,
                          fontWeight: '500',
                        }}
                        numberOfLines={1}
                      >
                        {minimalEnSupplement}
                      </Text>
                    </Pressable>
                  )}
                </View>

                <View style={styles.bottomHintRow} pointerEvents="none">
                  {autoFlipStatusText ? (
                    <View style={[styles.autoFlipPill, { backgroundColor: theme.accentSoft }]}>
                      <Text style={{ color: theme.accent, fontSize: 11.5, fontWeight: '700' }}>
                        {autoFlipStatusText}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            </Animated.View>
          </Animated.View>
        </View>
      </View>

      {/* ================= 底部按钮上方左右辅助栏：左「‹ 上一张」 | 右圆形「熟」按钮 ================= */}
      <View style={styles.auxActionRow}>
        {canGoPrevious && onUndoPrevious ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回上一张卡片"
            hitSlop={6}
            onPress={handlePressUndoPrevious}
            style={({ pressed }) => [
              styles.prevCardPill,
              floatingShadow(theme),
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                opacity: pressed ? 0.72 : 1,
              },
            ]}
          >
            <LineIcon name="chevron-left" size={15} color={theme.accent} />
            <Text style={{ color: theme.accent, fontSize: 12.5, fontWeight: '700' }}>
              上一张
            </Text>
          </Pressable>
        ) : (
          <View />
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="标记为熟词并移除"
          hitSlop={6}
          onPress={handlePressMasteredCircle}
          style={({ pressed }) => [
            styles.masteredCircleBtn,
            floatingShadow(theme),
            {
              backgroundColor: masteredPalette.bg,
              borderColor: masteredPalette.border,
              transform: [{ scale: pressed ? 0.93 : 1 }],
            },
          ]}
        >
          <Text style={[styles.masteredCircleLabel, { color: masteredPalette.fg }]}>熟</Text>
        </Pressable>
      </View>

      {/* ================= 底部 3 枚主反馈按钮：不认识(左出) | 模糊(左出) | 认识(右出) ================= */}
      <View style={styles.buttonRow}>
        {PRIMARY_FEEDBACK_OPTIONS.map((option) => {
          const palette = theme.mastery[option.colorTag];
          return (
            <Pressable
              key={option.feedback}
              style={({ pressed }) => [
                styles.feedbackButton,
                { backgroundColor: palette.bg, borderColor: palette.border },
                pressed && { opacity: 0.78, transform: [{ scale: 0.97 }] },
              ]}
              onPress={() => triggerFeedback(option.feedback)}
            >
              <Text
                style={[styles.feedbackLabel, { color: palette.fg }]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.8}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* ================= 放大后的完整详情大卡片弹窗 ================= */}
      <Modal
        visible={expandedOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setExpandedOpen(false)}
      >
        <View style={styles.expandBackdrop}>
          <View
            style={[
              styles.expandedCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <View style={[styles.expandedHeader, { borderBottomColor: theme.divider }]}>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Text style={[styles.expandedWord, { color: theme.textPrimary }]}>
                    {current.word.spelling}
                  </Text>
                  <Pressable
                    hitSlop={8}
                    style={[styles.speakerCircle, { backgroundColor: theme.accentSoft }]}
                    onPress={() => onSpeak(current.word)}
                  >
                    <LineIcon name="volume-2" size={16} color={theme.accent} />
                  </Pressable>
                </View>
                {(usPhonetic || ukPhonetic) && (
                  <Text style={{ color: theme.textSecondary, fontSize: 13, marginTop: 4 }}>
                    {[usPhonetic ? `美 ${usPhonetic}` : '', ukPhonetic ? `英 ${ukPhonetic}` : '']
                      .filter(Boolean)
                      .join('  ·  ')}
                  </Text>
                )}
              </View>

              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Pressable
                  accessibilityLabel={expandedBookmarked ? '取消收藏' : '收藏到我的收藏'}
                  hitSlop={10}
                  style={[styles.closeCircleBtn, { backgroundColor: theme.sunken }]}
                  onPress={() => void handleToggleExpandedStar()}
                >
                  <LineIcon
                    name="bookmark"
                    size={16}
                    filled={expandedBookmarked}
                    color={expandedBookmarked ? theme.accent : theme.textSecondary}
                  />
                </Pressable>
                <Pressable
                  accessibilityLabel="收起大卡片"
                  hitSlop={10}
                  style={[styles.closeCircleBtn, { backgroundColor: theme.sunken }]}
                  onPress={() => setExpandedOpen(false)}
                >
                  <LineIcon name="minimize-2" size={16} color={theme.textSecondary} />
                </Pressable>
              </View>
            </View>

            <ScrollView
              contentContainerStyle={styles.expandedScroll}
              showsVerticalScrollIndicator={false}
            >
              <View style={[styles.infoPanel, { backgroundColor: theme.sunken }]}>
                {frontMeanings.map((m, idx) => (
                  <Text key={idx} style={{ color: theme.textPrimary, fontSize: 15, lineHeight: 23 }}>
                    {m.pos ? (
                      <Text style={{ color: theme.accent, fontWeight: '700' }}>{m.pos} </Text>
                    ) : null}
                    {m.zh}
                  </Text>
                ))}
                {syllables ? (
                  <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 6 }}>
                    音节拆分：{syllables}
                  </Text>
                ) : null}
                {current.word.rootAffix ? (
                  <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 4 }}>
                    词根词缀：{current.word.rootAffix}
                  </Text>
                ) : null}
              </View>

              {contextSentence !== null && (
                <View style={[styles.infoPanel, { backgroundColor: theme.highlightYellow }]}>
                  <Text
                    style={{
                      color: theme.highlightYellowText,
                      fontSize: 12,
                      fontWeight: '700',
                      marginBottom: 4,
                    }}
                  >
                    来源语境原句
                  </Text>
                  <Text style={{ color: theme.textPrimary, fontSize: 14, lineHeight: 21 }}>
                    {contextSentence}
                  </Text>
                </View>
              )}

              <SlotRenderer
                name="wordDetail.bottomSection"
                context={{ word: current.word, profile }}
              />
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  progressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
  },
  progressTrack: {
    flex: 1,
    height: 4,
    borderRadius: radius.pill,
    overflow: 'hidden',
    marginRight: spacing.md,
  },
  progressFill: { height: 4, borderRadius: radius.pill },
  progressText: { fontSize: fontSize.caption, minWidth: 44, textAlign: 'right' },

  stageWrap: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.md,
  },
  deckContainer: {
    width: '100%',
    height: 382,
    maxHeight: '100%',
    position: 'relative',
  },
  stage: {
    ...ABSOLUTE_FILL,
  },
  face: {
    ...ABSOLUTE_FILL,
    borderWidth: 1.5,
    borderRadius: 18,
    backfaceVisibility: 'hidden',
    overflow: 'hidden',
  },
  matteShadeOverlay: {
    ...ABSOLUTE_FILL,
    backgroundColor: '#0E1F33',
  },
  splitTapUnderlay: {
    ...ABSOLUTE_FILL,
    flexDirection: 'row',
  },
  splitHalf: {
    flex: 1,
  },
  faceInner: {
    flex: 1,
    padding: spacing.xl,
    justifyContent: 'space-between',
  },
  faceTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sourceBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  sourceTag: { fontSize: 11, fontWeight: '700' },
  markedTag: { fontSize: 12 },
  sideTag: { fontSize: 11.5, fontWeight: '600' },
  exitStamp: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1,
  },

  centerBlock: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  frontMeaningBlock: { alignItems: 'center', marginBottom: 14 },
  frontPos: { fontSize: 13, fontWeight: '700', marginBottom: 4, letterSpacing: 0.4 },
  frontMeaning: {
    fontSize: 28,
    fontWeight: '700',
    textAlign: 'center',
    lineHeight: 38,
  },

  backTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  backSpelling: {
    fontSize: 32,
    fontWeight: '700',
    letterSpacing: 0.2,
    textAlign: 'center',
    flexShrink: 1,
  },
  speakerCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  phoneticLine: {
    fontSize: 14,
    marginTop: 10,
    textAlign: 'center',
  },
  minimalSupplementPill: {
    marginTop: 18,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: radius.md,
    maxWidth: '94%',
  },

  bottomHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 4,
    minHeight: 28,
  },
  flipHint: { fontSize: 11.5 },
  autoFlipPill: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },

  auxActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    marginBottom: 10,
    minHeight: 44,
  },
  prevCardPill: {
    height: 38,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  masteredCircleBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1.2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  masteredCircleLabel: {
    fontSize: 14,
    fontWeight: '800',
  },

  buttonRow: {
    flexDirection: 'row',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
    gap: 10,
  },
  feedbackButton: {
    flex: 1,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  feedbackLabel: { fontSize: 14, fontWeight: '700' },

  doneCard: {
    margin: spacing.lg,
    borderWidth: 1,
    borderRadius: radius.xl,
    padding: spacing.xl,
    alignItems: 'center',
  },
  doneIconCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  doneTitle: { fontSize: fontSize.title, fontWeight: '700', marginBottom: spacing.sm },
  doneHint: { fontSize: fontSize.small, lineHeight: 21, textAlign: 'center' },

  expandBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(18, 24, 19, 0.52)',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xl,
  },
  expandedCard: {
    flex: 1,
    maxHeight: '86%',
    borderRadius: radius.xl,
    borderWidth: 1,
    overflow: 'hidden',
  },
  expandedHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  expandedWord: {
    fontSize: 26,
    fontWeight: '700',
  },
  closeCircleBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  expandedScroll: {
    padding: spacing.lg,
    gap: 12,
    paddingBottom: 28,
  },
  infoPanel: {
    borderRadius: radius.md,
    padding: 14,
  },
});
