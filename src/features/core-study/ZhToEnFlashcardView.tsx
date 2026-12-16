/**
 * src/features/core-study/ZhToEnFlashcardView.tsx
 * --------------------------------------------------------
 * Parro v3.02 日系文具感双向 3D 旋转闪卡（中文模式：看中文想英文；英文模式：看英文想中文）：
 *   - 统一连续 3D 角度共享值 angle（以手机屏幕水平朝上为基准，12点=朝上，3点=右侧）：
 *       · 点击卡片右侧：始终顺时针 +180° 翻转（右缘压入，12→3→6）
 *       · 点击卡片左侧：始终逆时针 -180° 翻转（左缘压入，12→9→6）
 *       · 切换「中文/英文」模式：顺时针 +180° 翻转到对应语言面
 *       · 点击「洗牌」：保留当前语言方向，切换到新顺序的首张卡片
 *   - 正反严格等大（固定 376px 舞台，绝不因背面内容撑高跳动）
 *   - 英文模式下英文面严格隐藏中文释义，防止透题
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { LineIcon } from '@core/components/LineIcon';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import { getOrCreateWordProgress, upsertWordProgress } from '@core/database/repositories';
import { SlotRenderer } from '@core/plugin-system/SlotRenderer';
import { useUserContentStore } from '@core/state/userContentStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { hapticSelection } from '@core/ui';
import { conciseWordMeanings, formatConciseMeaningLine } from '@core/utils/conciseMeaning';

import { useStudyPrefsStore } from './studyPrefs';
import {
  FLASHCARD_BUTTON_OPTIONS,
  formatPhonetic,
  joinSyllables,
  sourceLabel,
} from './studyHelpers';
import type { FeedbackMap, SessionWordItem, StudyFeedback } from './types';

export type FlashcardFrontMode = 'zh' | 'en';

const FLIP_DURATION_MS = 380;
const SHUFFLE_SPIN_MS = 600;
const CARD_OUT_MS = 140;
const CARD_IN_MS = 190;

const ABSOLUTE_FILL = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
} as const;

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
  onSpeak: (word: Word) => void;
  onFeedback: (item: SessionWordItem, feedback: StudyFeedback) => void;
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
  onSpeak,
  onFeedback,
  onOpenDetail,
}: ZhToEnFlashcardViewProps) {
  const autoSpeakOnFlip = useStudyPrefsStore((state) => state.autoSpeakOnFlip);

  const [displayItems, setDisplayItems] = useState<SessionWordItem[]>(items);
  const [index, setIndex] = useState(0);
  const [visibleSide, setVisibleSide] = useState<'zh' | 'en'>(cardMode);
  const [expandedOpen, setExpandedOpen] = useState(false);

  // 连续角度（度）：偶数×180° = 中文面朝上，奇数×180° = 英文面朝上
  const initialAngle = cardMode === 'en' ? 180 : 0;
  const angle = useSharedValue(initialAngle);
  const angleRef = useRef(initialAngle);
  const cardOpacity = useSharedValue(1);
  const cardSlide = useSharedValue(0);

  const advancingRef = useRef(false);
  const prevShuffleSeqRef = useRef(shuffleSeq);
  const prevModeSwitchSeqRef = useRef(modeSwitchSeq);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const handledShuffleItemsRef = useRef<SessionWordItem[] | null>(null);

  const swapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const favorites = useUserContentStore((s) => s.favorites);
  const addFavorite = useUserContentStore((s) => s.addFavorite);
  const removeFavorite = useUserContentStore((s) => s.removeFavorite);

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
      if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
    };
  }, []);

  // 响应「洗牌」：顺时针 360° 旋转一圈，并在旋转背面瞬间换入洗牌后第一个单词，严格保持当前所选「中文 / 英文」正面方向
  useEffect(() => {
    if (shuffleSeq === prevShuffleSeqRef.current) return;
    prevShuffleSeqRef.current = shuffleSeq;
    handledShuffleItemsRef.current = itemsRef.current;
    if (swapTimerRef.current) clearTimeout(swapTimerRef.current);
    setExpandedOpen(false);
    advancingRef.current = false;

    if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
    const nextList = itemsRef.current;
    setDisplayItems(nextList);
    setIndex(0);
    // Lock the chosen face while the order changes. A Y-axis spin exposes the answer.
    const front = cardMode === 'en' ? 180 : 0;
    angleRef.current = front;
    angle.value = front;
    setVisibleSide(cardMode);
    cardOpacity.value = 0.65;
    cardSlide.value = 12;
    cardOpacity.value = withTiming(1, { duration: CARD_IN_MS });
    cardSlide.value = withTiming(0, { duration: CARD_IN_MS });
    if (cardMode === 'en' && autoSpeakOnFlip && nextList[0]) onSpeak(nextList[0].word);
  }, [shuffleSeq, angle, cardMode, autoSpeakOnFlip, onSpeak]);

  // 响应「中文 ↔ 英文」模式切换：始终顺时针 +180° 旋转切到目标语言面
  useEffect(() => {
    if (modeSwitchSeq === prevModeSwitchSeqRef.current) return;
    prevModeSwitchSeqRef.current = modeSwitchSeq;
    if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
    advancingRef.current = false;
    cardOpacity.value = 1;
    cardSlide.value = 0;
    setExpandedOpen(false);

    const currentlyZh = isZhFacingAngle(angleRef.current);
    const wantZh = cardMode === 'zh';
    // 目标面与当前可见面不同 -> 顺时针 +180°；若恰好已在目标面 -> 顺时针 +360° 保持目标面朝上
    const delta = currentlyZh !== wantZh ? 180 : 360;
    const target = angleRef.current + delta;
    angleRef.current = target;
    setVisibleSide(cardMode);

    angle.value = withTiming(target, {
      duration: delta === 180 ? FLIP_DURATION_MS : SHUFFLE_SPIN_MS,
      easing: Easing.inOut(Easing.cubic),
    });

    if (cardMode === 'en' && autoSpeakOnFlip) {
      const curr = displayItems[index];
      if (curr) onSpeak(curr.word);
    }
  }, [modeSwitchSeq, cardMode, angle, autoSpeakOnFlip, displayItems, index, onSpeak]);

  // 切换单元/词表（非洗牌触发）时直接同步
  useEffect(() => {
    if (handledShuffleItemsRef.current === items) return;
    setDisplayItems(items);
    setIndex(0);
    setExpandedOpen(false);
    const resetAngle = cardMode === 'en' ? 180 : 0;
    angleRef.current = resetAngle;
    angle.value = resetAngle;
    setVisibleSide(cardMode);
    cardOpacity.value = 1;
    cardSlide.value = 0;
    advancingRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  const current: SessionWordItem | null =
    index >= 0 && index < displayItems.length ? displayItems[index] : null;

  // 点击左侧 = 始终逆时针 (-180°)，点击右侧 = 始终顺时针 (+180°)
  const handleSidePress = useCallback(
    (side: 'left' | 'right') => {
      if (current === null) return;
      hapticSelection();
      const delta = side === 'right' ? 180 : -180;
      const target = angleRef.current + delta;
      angleRef.current = target;
      const nextSide: 'zh' | 'en' = isZhFacingAngle(target) ? 'zh' : 'en';
      setVisibleSide(nextSide);

      angle.value = withTiming(target, {
        duration: FLIP_DURATION_MS,
        easing: Easing.inOut(Easing.cubic),
      });

      if (nextSide === 'en' && autoSpeakOnFlip) {
        onSpeak(current.word);
      }
    },
    [current, angle, autoSpeakOnFlip, onSpeak]
  );

  const handleFeedback = useCallback(
    (feedback: StudyFeedback) => {
      if (current === null || advancingRef.current) return;
      advancingRef.current = true;
      setExpandedOpen(false);
      onFeedback(current, feedback);

      const direction = feedback === 'unfamiliar' || feedback === 'fuzzy' ? -1 : 1;
      cardOpacity.value = withTiming(0, { duration: CARD_OUT_MS });
      cardSlide.value = withTiming(direction * 40, { duration: CARD_OUT_MS });

      if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = setTimeout(() => {
        const nextIdx = index + 1;
        const resetAngle = cardMode === 'en' ? 180 : 0;
        angleRef.current = resetAngle;
        angle.value = resetAngle;
        setVisibleSide(cardMode);
        setIndex(nextIdx);

        cardSlide.value = -direction * 24;
        cardOpacity.value = withTiming(1, { duration: CARD_IN_MS });
        cardSlide.value = withTiming(0, {
          duration: CARD_IN_MS,
          easing: Easing.out(Easing.cubic),
        });

        if (cardMode === 'en' && autoSpeakOnFlip) {
          const nextItem = displayItems[nextIdx];
          if (nextItem) onSpeak(nextItem.word);
        }

        advanceTimerRef.current = setTimeout(() => {
          advancingRef.current = false;
        }, CARD_IN_MS);
      }, CARD_OUT_MS);
    },
    [
      current,
      onFeedback,
      cardOpacity,
      cardSlide,
      index,
      cardMode,
      angle,
      autoSpeakOnFlip,
      displayItems,
      onSpeak,
    ]
  );

  const stageAnimStyle = useAnimatedStyle(() => ({
    opacity: cardOpacity.value,
    transform: [{ translateX: cardSlide.value }],
  }));

  const zhFaceAnimStyle = useAnimatedStyle(() => {
    const rad = (angle.value * Math.PI) / 180;
    return {
      transform: [{ perspective: 1200 }, { rotateY: `${angle.value}deg` }],
      opacity: Math.cos(rad) >= 0 ? 1 : 0,
    };
  });

  const enFaceAnimStyle = useAnimatedStyle(() => {
    const deg = angle.value + 180;
    const rad = (deg * Math.PI) / 180;
    return {
      transform: [{ perspective: 1200 }, { rotateY: `${deg}deg` }],
      opacity: Math.cos(rad) >= 0 ? 1 : 0,
    };
  });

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

  // 中文模式下英文（反面）展示最少 1 行补充；英文模式下英文（正面）不展示中文防止透题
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

      {/* 居中固定比例卡片舞台：正反两面严格保持 100% 等大 */}
      <View style={styles.stageWrap}>
        <Animated.View style={[styles.stage, stageAnimStyle]}>
          {/* ================= 中文面（angle = 偶数×180°） ================= */}
          <Animated.View
            pointerEvents={visibleSide === 'zh' ? 'auto' : 'none'}
            style={[
              styles.face,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
              zhFaceAnimStyle,
            ]}
          >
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

                {currentFeedback !== undefined ? (
                  <Text pointerEvents="none" style={[styles.markedTag, { color: theme.textTertiary }]}>
                    已标记
                  </Text>
                ) : null}
              </View>

              <View style={styles.centerBlock} pointerEvents={cardMode === 'en' ? 'box-none' : 'none'}>
                {cardMode === 'en' && (
                  <Text pointerEvents="none" numberOfLines={1} adjustsFontSizeToFit
                    style={[styles.backSpelling, { color: theme.textPrimary, marginBottom: 14 }]}>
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
                <LineIcon name="rotate-ccw" size={12} color={theme.textTertiary} />
                <Text style={[styles.flipHint, { color: theme.textTertiary }]}>
                  点左逆转 · 点右顺转
                </Text>
                <LineIcon name="rotate-cw" size={12} color={theme.textTertiary} />
              </View>
            </View>
          </Animated.View>

          {/* ================= 英文面（angle = 奇数×180°） ================= */}
          <Animated.View
            pointerEvents={visibleSide === 'en' ? 'auto' : 'none'}
            style={[
              styles.face,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
              enFaceAnimStyle,
            ]}
          >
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

                {currentFeedback !== undefined ? (
                  <Text pointerEvents="none" style={[styles.markedTag, { color: theme.textTertiary }]}>
                    已标记
                  </Text>
                ) : null}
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
                <LineIcon name="rotate-ccw" size={12} color={theme.textTertiary} />
                <Text style={[styles.flipHint, { color: theme.textTertiary }]}>
                  点左逆转 · 点右顺转
                </Text>
                <LineIcon name="rotate-cw" size={12} color={theme.textTertiary} />
              </View>
            </View>
          </Animated.View>
        </Animated.View>
      </View>

      {/* 底部四个手感反馈按钮 */}
      <View style={styles.buttonRow}>
        {FLASHCARD_BUTTON_OPTIONS.map((option) => {
          const palette = theme.mastery[option.colorTag];
          return (
            <Pressable
              key={option.feedback}
              style={({ pressed }) => [
                styles.feedbackButton,
                { backgroundColor: palette.bg, borderColor: palette.border },
                pressed && { opacity: 0.78, transform: [{ scale: 0.97 }] },
              ]}
              onPress={() => handleFeedback(option.feedback)}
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
    paddingVertical: spacing.md,
  },
  stage: {
    width: '100%',
    height: 376,
    maxHeight: '100%',
  },
  face: {
    ...ABSOLUTE_FILL,
    borderWidth: 1,
    borderRadius: radius.xl,
    backfaceVisibility: 'hidden',
    overflow: 'hidden',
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
  expandPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: radius.pill,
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
  },
  flipHint: { fontSize: 12 },

  buttonRow: {
    flexDirection: 'row',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
    gap: 8,
  },
  feedbackButton: {
    flex: 1,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  feedbackLabel: { fontSize: 13, fontWeight: '700' },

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
  openDictBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 44,
    borderRadius: radius.pill,
    marginTop: 6,
  },
});
