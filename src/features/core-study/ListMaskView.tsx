/**
 * 工单 #05 · 文件 ⑦  ——  src/features/core-study/ListMaskView.tsx
 * --------------------------------------------------------
 * 模式 A：炭炭经典列表遮挡模式
 *
 *   - 极简紧凑列表：左「喇叭 + 英文 + 音标」，右「词性 + 中文释义」
 *   - 顶部遮挡控制栏：[遮中文] [遮英文] [全显] [乱序]
 *   - 被遮挡区域显示柔和磨砂条 / 深灰色块，轻点单独揭开或合上该行
 *   - 防误触：点喇叭永远只发音；点单词文本默认也只发音（可在设置里切换为「揭开」）
 *   - 右滑 = 认识(蓝)，左滑 = 生词(红)；右侧四色小圆点可一键标记
 *     认识(蓝) / 模糊(黄) / 生词(红，自动进生词本) / 熟词(绿，划掉剔除)
 *   - 长按任意行 -> 父级弹出详情菜单（含 wordItem.longPressMenu 插槽）
 *
 * 动画只用 React Native 内置 Animated + PanResponder（不依赖 reanimated/worklets）。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  FlatList,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';

import { LineIcon } from '@core/components/LineIcon';
import type { Word } from '@core/contracts/types';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

import { useStudyPrefsStore, type TapWordAction } from './studyPrefs';
import {
  LIST_DOT_OPTIONS,
  MASK_OPTIONS,
  feedbackColorTag,
  joinMeanings,
  maskBlockColor,
  maskBlockHighlight,
  pickPhonetic,
  shuffleCopy,
  sourceLabel,
} from './studyHelpers';
import type {
  FeedbackMap,
  MaskMode,
  ProgressMap,
  SessionWordItem,
  StudyFeedback,
} from './types';

const SWIPE_THRESHOLD = 76;
const SWIPE_RESISTANCE = 0.55;

/** 绝对定位铺满（RN 0.88 类型不再暴露 StyleSheet.absoluteFillObject） */
const ABSOLUTE_FILL = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
} as const;

export interface ListMaskViewProps {
  theme: AppTheme;
  items: SessionWordItem[];
  progressById: ProgressMap;
  feedbackById: FeedbackMap;
  accent: 'us' | 'uk';
  onSpeak: (word: Word) => void;
  onFeedback: (item: SessionWordItem, feedback: StudyFeedback) => void;
  onOpenDetail: (item: SessionWordItem) => void;
}

// ==========================================================
// 1. 遮挡块（柔和磨砂条 / 深灰色块）
// ==========================================================

interface MaskBlockProps {
  theme: AppTheme;
  lines?: number;
}

function MaskBlock({ theme, lines = 1 }: MaskBlockProps) {
  return (
    <View style={styles.maskGroup}>
      {Array.from({ length: lines }).map((_, index) => (
        <View
          key={index}
          style={[
            styles.maskBlock,
            {
              backgroundColor: maskBlockColor(theme),
              borderColor: maskBlockHighlight(theme),
              width: index === 0 ? '100%' : '62%',
            },
          ]}
        />
      ))}
    </View>
  );
}

// ==========================================================
// 2. 单行
// ==========================================================

interface MaskRowProps {
  item: SessionWordItem;
  theme: AppTheme;
  maskMode: MaskMode;
  revealed: boolean;
  feedback: StudyFeedback | undefined;
  accent: 'us' | 'uk';
  tapWordAction: TapWordAction;
  onToggleReveal: (key: string) => void;
  onSpeak: (word: Word) => void;
  onFeedback: (item: SessionWordItem, feedback: StudyFeedback) => void;
  onOpenDetail: (item: SessionWordItem) => void;
}

const MaskRow = React.memo(function MaskRow({
  item,
  theme,
  maskMode,
  revealed,
  feedback,
  accent,
  tapWordAction,
  onToggleReveal,
  onSpeak,
  onFeedback,
  onOpenDetail,
}: MaskRowProps) {
  const translateX = useRef(new Animated.Value(0)).current;

  // 手势闭包只创建一次，回调通过 ref 取最新值
  const latest = useRef({ item, onFeedback });
  latest.current = { item, onFeedback };

  const springBack = useCallback(() => {
    Animated.spring(translateX, {
      toValue: 0,
      useNativeDriver: true,
      bounciness: 6,
      speed: 18,
    }).start();
  }, [translateX]);

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_evt, gesture) =>
        Math.abs(gesture.dx) > 12 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.4,
      onPanResponderMove: (_evt, gesture) => {
        translateX.setValue(gesture.dx * SWIPE_RESISTANCE);
      },
      onPanResponderRelease: (_evt, gesture) => {
        if (gesture.dx > SWIPE_THRESHOLD) {
          Animated.timing(translateX, { toValue: 0, duration: 160, useNativeDriver: true }).start();
          latest.current.onFeedback(latest.current.item, 'know');
          return;
        }
        if (gesture.dx < -SWIPE_THRESHOLD) {
          Animated.timing(translateX, { toValue: 0, duration: 160, useNativeDriver: true }).start();
          latest.current.onFeedback(latest.current.item, 'unfamiliar');
          return;
        }
        springBack();
      },
      onPanResponderTerminate: () => {
        springBack();
      },
    })
  ).current;

  const rightHintOpacity = translateX.interpolate({
    inputRange: [0, SWIPE_THRESHOLD],
    outputRange: [0, 1],
    extrapolate: 'clamp',
  });
  const leftHintOpacity = translateX.interpolate({
    inputRange: [-SWIPE_THRESHOLD, 0],
    outputRange: [1, 0],
    extrapolate: 'clamp',
  });

  const maskEn = maskMode === 'mask_en' && !revealed;
  const maskZh = maskMode === 'mask_zh' && !revealed;
  const isMastered = feedback === 'mastered';

  const palette = feedback !== undefined ? theme.mastery[feedbackColorTag(feedback)] : null;
  const phonetic = pickPhonetic(item.word, accent);
  const meaningText = joinMeanings(item.word.meanings);

  const handleWordTap = useCallback(() => {
    // 正在被遮挡时，轻点遮挡块 = 揭开 / 合上（不受防误触设置影响）
    if (maskMode === 'mask_en' && !revealed) {
      onToggleReveal(item.key);
      return;
    }
    if (tapWordAction === 'toggle_reveal') {
      onToggleReveal(item.key);
      return;
    }
    // 默认：只发音，绝不误改熟练度
    onSpeak(item.word);
  }, [maskMode, revealed, tapWordAction, onToggleReveal, onSpeak, item]);

  const handleMeaningTap = useCallback(() => {
    if (maskMode === 'show_all') return;
    onToggleReveal(item.key);
  }, [maskMode, onToggleReveal, item.key]);

  const handleLongPress = useCallback(() => {
    onOpenDetail(item);
  }, [onOpenDetail, item]);

  return (
    <View style={styles.rowShell}>
      {/* 滑动底色提示：右滑=认识，左滑=生词 */}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.swipeUnderlay,
          styles.swipeUnderlayRight,
          { backgroundColor: theme.mastery.known_blue.bg, opacity: rightHintOpacity },
        ]}
      >
        <Text style={[styles.swipeUnderlayText, { color: theme.mastery.known_blue.fg }]}>
          认识
        </Text>
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.swipeUnderlay,
          styles.swipeUnderlayLeft,
          { backgroundColor: theme.mastery.unfamiliar_red.bg, opacity: leftHintOpacity },
        ]}
      >
        <Text style={[styles.swipeUnderlayText, { color: theme.mastery.unfamiliar_red.fg }]}>
          生词
        </Text>
      </Animated.View>

      <Animated.View
        {...panResponder.panHandlers}
        style={[
          styles.row,
          {
            backgroundColor: theme.card,
            borderColor: theme.cardBorder,
            transform: [{ translateX }],
          },
          isMastered ? styles.rowMastered : null,
        ]}
      >
        <View
          style={[
            styles.rowAccent,
            { backgroundColor: palette !== null ? palette.fg : 'transparent' },
          ]}
        />

        {/* 左：喇叭 + 英文 + 音标 */}
        <View style={styles.leftCol}>
          <Pressable
            hitSlop={10}
            style={styles.speakerButton}
            onPress={() => {
              onSpeak(item.word);
            }}
          >
            <LineIcon name="volume-2" size={16} color={theme.textTertiary} />
          </Pressable>

          <Pressable
            style={styles.wordBox}
            onPress={handleWordTap}
            onLongPress={handleLongPress}
            delayLongPress={300}
          >
            {maskEn ? (
              <MaskBlock theme={theme} />
            ) : (
              <>
                <View style={styles.spellingRow}>
                  <Text
                    style={[
                      styles.spelling,
                      { color: theme.textPrimary },
                      isMastered ? styles.strikethrough : null,
                    ]}
                    numberOfLines={1}
                  >
                    {item.word.spelling}
                  </Text>
                  {item.source === 'extra_word' ? (
                    <Text style={[styles.sourceBadge, { color: theme.fire }]}>
                      {sourceLabel(item)}
                    </Text>
                  ) : null}
                </View>
                {phonetic !== null ? (
                  <Text style={[styles.phonetic, { color: theme.textTertiary }]} numberOfLines={1}>
                    {phonetic}
                  </Text>
                ) : null}
              </>
            )}
          </Pressable>
        </View>

        {/* 右：词性 + 中文释义 */}
        <Pressable
          style={styles.rightCol}
          onPress={handleMeaningTap}
          onLongPress={handleLongPress}
          delayLongPress={300}
        >
          {maskZh ? (
            <MaskBlock theme={theme} lines={2} />
          ) : (
            <Text
              style={[
                styles.meaning,
                { color: theme.textSecondary },
                isMastered ? styles.strikethrough : null,
              ]}
              numberOfLines={2}
            >
              {meaningText}
            </Text>
          )}
        </Pressable>

        {/* 最右：四色极简小圆点 */}
        <View style={styles.dotsCol}>
          {LIST_DOT_OPTIONS.map((option) => {
            const dotPalette = theme.mastery[option.colorTag];
            const active = feedback === option.feedback;
            return (
              <Pressable
                key={option.feedback}
                hitSlop={6}
                accessibilityLabel={option.shortLabel}
                style={styles.dotHit}
                onPress={() => {
                  onFeedback(item, option.feedback);
                }}
              >
                <View
                  style={[
                    styles.dot,
                    {
                      backgroundColor: active ? dotPalette.fg : dotPalette.bg,
                      borderColor: active ? dotPalette.fg : dotPalette.border,
                    },
                    active ? styles.dotActive : null,
                  ]}
                />
              </Pressable>
            );
          })}
        </View>
      </Animated.View>
    </View>
  );
});

// ==========================================================
// 3. 列表主体
// ==========================================================

export function ListMaskView({
  theme,
  items,
  progressById,
  feedbackById,
  accent,
  onSpeak,
  onFeedback,
  onOpenDetail,
}: ListMaskViewProps) {
  const maskMode = useStudyPrefsStore((state) => state.maskMode);
  const setMaskMode = useStudyPrefsStore((state) => state.setMaskMode);
  const tapWordAction = useStudyPrefsStore((state) => state.tapWordAction);

  const [isShuffled, setIsShuffled] = useState(false);
  const [shuffledItems, setShuffledItems] = useState<SessionWordItem[]>([]);
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});

  // 切换遮挡档位时，收起所有手动揭开的行
  useEffect(() => {
    setRevealedKeys({});
  }, [maskMode]);

  // 会话词条变化（重新装载）时复位乱序
  useEffect(() => {
    setIsShuffled(false);
    setShuffledItems([]);
    setRevealedKeys({});
  }, [items]);

  const data = isShuffled ? shuffledItems : items;

  const toggleShuffle = useCallback(() => {
    if (isShuffled) {
      setIsShuffled(false);
      return;
    }
    setShuffledItems(shuffleCopy(items));
    setIsShuffled(true);
  }, [isShuffled, items]);

  const toggleReveal = useCallback((key: string) => {
    setRevealedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<SessionWordItem>) => (
      <MaskRow
        item={item}
        theme={theme}
        maskMode={maskMode}
        revealed={revealedKeys[item.key] === true}
        feedback={feedbackById[item.key]}
        accent={accent}
        tapWordAction={tapWordAction}
        onToggleReveal={toggleReveal}
        onSpeak={onSpeak}
        onFeedback={onFeedback}
        onOpenDetail={onOpenDetail}
      />
    ),
    [
      theme,
      maskMode,
      revealedKeys,
      feedbackById,
      accent,
      tapWordAction,
      toggleReveal,
      onSpeak,
      onFeedback,
      onOpenDetail,
    ]
  );

  const markedCount = useMemo(
    () => items.filter((item) => feedbackById[item.key] !== undefined).length,
    [items, feedbackById]
  );

  // progressById 只用于「已标记过」的旧进度提示（本次会话已标记的以 feedback 为准）
  const previousTagCount = useMemo(() => {
    let count = 0;
    for (const item of items) {
      if (feedbackById[item.key] !== undefined) continue;
      const progress = progressById[item.word.id];
      if (progress !== undefined && progress.colorTag !== 'unlearned') count += 1;
    }
    return count;
  }, [items, feedbackById, progressById]);

  return (
    <View style={styles.container}>
      {/* 顶部遮挡控制栏 */}
      <View style={styles.controlBar}>
        <View style={[styles.segment, { backgroundColor: theme.sunken }]}>
          {MASK_OPTIONS.map((option) => {
            const active = maskMode === option.mode;
            return (
              <Pressable
                key={option.mode}
                style={[
                  styles.segmentItem,
                  active
                    ? { backgroundColor: theme.card, borderColor: theme.cardBorder }
                    : styles.segmentItemIdle,
                ]}
                onPress={() => {
                  setMaskMode(option.mode);
                }}
              >
                <Text
                  style={[
                    styles.segmentText,
                    { color: active ? theme.textPrimary : theme.textSecondary },
                    active ? styles.segmentTextActive : null,
                  ]}
                >
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Pressable
          style={[
            styles.shuffleButton,
            { borderColor: theme.cardBorder, backgroundColor: theme.card },
            isShuffled ? { backgroundColor: theme.accentSoft, borderColor: theme.accent } : null,
          ]}
          onPress={toggleShuffle}
        >
          <Text
            style={[
              styles.shuffleText,
              { color: isShuffled ? theme.accent : theme.textSecondary },
              isShuffled ? styles.segmentTextActive : null,
            ]}
          >
            乱序
          </Text>
        </Pressable>
      </View>

      {/* 极简手势提示 */}
      <View style={styles.hintRow}>
        <Text style={[styles.hintText, { color: theme.textTertiary }]} numberOfLines={1}>
          右滑 认识 · 左滑 生词 · 轻点遮挡块揭开 · 长按看详情
        </Text>
        <Text style={[styles.hintCount, { color: theme.textTertiary }]}>
          {markedCount}/{items.length}
          {previousTagCount > 0 ? ' · 旧进度 ' + String(previousTagCount) : ''}
        </Text>
      </View>

      <FlatList
        data={data}
        keyExtractor={(item) => item.key}
        renderItem={renderItem}
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
        initialNumToRender={12}
        windowSize={9}
        removeClippedSubviews={false}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Text style={[styles.emptyText, { color: theme.textTertiary }]}>
              今天没有需要背的单词。
            </Text>
          </View>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },

  controlBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  segment: {
    flex: 1,
    flexDirection: 'row',
    borderRadius: radius.md,
    padding: 3,
    marginRight: spacing.sm,
  },
  segmentItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.sm - 2,
    borderRadius: radius.sm,
    borderWidth: 1,
  },
  segmentItemIdle: { borderColor: 'transparent' },
  segmentText: { fontSize: fontSize.small },
  segmentTextActive: { fontWeight: '700' },
  shuffleButton: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm - 2,
    borderRadius: radius.sm,
    borderWidth: 1,
  },
  shuffleText: { fontSize: fontSize.small },

  hintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm,
  },
  hintText: { fontSize: fontSize.caption, flexShrink: 1, marginRight: spacing.sm },
  hintCount: { fontSize: fontSize.caption },

  listContent: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xxl,
  },
  emptyBox: { paddingVertical: spacing.xxl, alignItems: 'center' },
  emptyText: { fontSize: fontSize.small },

  rowShell: {
    marginBottom: spacing.sm - 2,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  swipeUnderlay: {
    ...ABSOLUTE_FILL,
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  swipeUnderlayRight: { alignItems: 'flex-start' },
  swipeUnderlayLeft: { alignItems: 'flex-end' },
  swipeUnderlayText: { fontSize: fontSize.small, fontWeight: '700' },

  row: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: radius.md,
    paddingVertical: spacing.sm + 2,
    paddingRight: spacing.xs,
    paddingLeft: 0,
    minHeight: 54,
  },
  rowMastered: { opacity: 0.45 },
  rowAccent: {
    width: 3,
    alignSelf: 'stretch',
    borderTopLeftRadius: radius.md,
    borderBottomLeftRadius: radius.md,
    marginRight: spacing.sm,
  },

  leftCol: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '42%',
    paddingRight: spacing.sm,
  },
  speakerButton: {
    width: 26,
    height: 26,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 2,
  },
  speakerIcon: { fontSize: 14 },
  wordBox: { flex: 1, justifyContent: 'center' },
  spellingRow: { flexDirection: 'row', alignItems: 'center' },
  spelling: { fontSize: fontSize.subhead, fontWeight: '600', flexShrink: 1 },
  sourceBadge: { fontSize: fontSize.caption, marginLeft: spacing.xs, fontWeight: '700' },
  phonetic: { fontSize: fontSize.caption, marginTop: 1 },

  rightCol: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
  },
  meaning: { fontSize: fontSize.body, lineHeight: 19 },
  strikethrough: { textDecorationLine: 'line-through' },

  dotsCol: {
    width: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dotHit: {
    paddingVertical: 3,
    paddingHorizontal: 6,
  },
  dot: {
    width: 9,
    height: 9,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  dotActive: { transform: [{ scale: 1.25 }] },

  maskGroup: { justifyContent: 'center' },
  maskBlock: {
    height: 15,
    borderRadius: radius.sm,
    borderWidth: 1,
    marginVertical: 2,
  },
});
