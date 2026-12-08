/**
 * src/features/core-study/components/TantanWordRow.tsx
 * --------------------------------------------------------
 * Parro V3.2 高密度「WordRow」单词行（§1.3、§3.1、§5.2）：
 *   - 固定高 60px，首屏轻松展示 8~10 行
 *   - 左侧 4px 不熟悉度竖条（浅樱粉 #FDE8EE → 玫瑰莓果 #C95B78）+ 轻巧角标数字，绝不给整行染色
 *   - 点右侧遮罩块：180ms 淡入揭开释义并朗读发音
 *   - 左滑过阈值：不熟 +1（露出 pink 樱粉底 + 轻震动，松手立即生效并回弹）
 *   - 右滑过阈值：标记已掌握（露出 mintGreen 薄荷绿底 + 成功震动，松手生效）
 *   - 长按整行：打开全 App 唯一「统一查词卡 Sheet」
 *   - 单行互斥侧滑 + 外层统一圆角裁剪（零上下 R 角缺口）
 */

import React, { useCallback, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Swipeable, {
  type SwipeableMethods,
} from 'react-native-gesture-handler/ReanimatedSwipeable';
import Animated, { FadeIn } from 'react-native-reanimated';

import { LineIcon } from '@core/components/LineIcon';
import type { Word, WordStudyProgress } from '@core/contracts/types';
import {
  getUnfamiliarStripColors,
  radius,
  scaleFont,
  spacing,
  type AppTheme,
  type FontScaleMode,
} from '@core/theme/theme';
import { hapticSuccess, hapticWarning } from '@core/ui';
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
  onToggleMastered: (word: Word) => void;
  /** 单行互斥侧滑协调回调 */
  onSwipeActive?: (wordId: string, closeSelf: () => void) => void;
}

const CIRCLED_NUMS = ['', '①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'] as const;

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
  onToggleMastered,
  onSwipeActive,
}: TantanWordRowProps) {
  const swipeRef = useRef<SwipeableMethods | null>(null);

  const unfamiliarCount =
    typeof progress?.unfamiliarCount === 'number' ? progress.unfamiliarCount : 0;
  const isMastered = progress?.colorTag === 'mastered_green';
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  const meaningText = formatConciseMeaningLine(word.meanings, customMeaning);
  const zhMasked = displayMode === 'mask_zh' && !isRevealed;
  const enMasked = displayMode === 'mask_en' && !isRevealed;

  const closeSwipe = useCallback(() => {
    swipeRef.current?.close();
  }, []);

  const notifySwipeActive = useCallback(() => {
    onSwipeActive?.(word.id, closeSwipe);
  }, [closeSwipe, onSwipeActive, word.id]);

  /** 右滑露出左侧：标记已掌握（mintGreen） */
  const renderLeftActions = () => (
    <View style={[styles.swipeAction, { backgroundColor: theme.semantic.mintGreen.bg }]}>
      <LineIcon
        name={isMastered ? 'rotate-ccw' : 'check'}
        size={18}
        color={theme.semantic.mintGreen.fg}
      />
      <Text style={[styles.swipeLabel, { color: theme.semantic.mintGreen.fg }]}>
        {isMastered ? '取消熟' : '已掌握'}
      </Text>
    </View>
  );

  /** 左滑露出右侧：不熟 +1（pink 浅樱粉） */
  const renderRightActions = () => (
    <View style={[styles.swipeAction, { backgroundColor: theme.semantic.pink.bg }]}>
      <LineIcon name="plus" size={18} color={theme.semantic.pink.fg} />
      <Text style={[styles.swipeLabel, { color: theme.semantic.pink.fg }]}>不熟 +1</Text>
    </View>
  );

  const handleSwipeOpen = useCallback(
    (direction: 'left' | 'right') => {
      // RNGH ReanimatedSwipeable：
      // direction === 'right' 表示用户向右滑打开了左侧 renderLeftActions -> 标记已掌握
      // direction === 'left' 表示用户向左滑打开了右侧 renderRightActions -> 不熟 +1
      if (direction === 'right') {
        hapticSuccess();
        onToggleMastered(word);
      } else {
        hapticWarning();
        onIncrementUnfamiliar(word);
      }
      swipeRef.current?.close();
    },
    [onIncrementUnfamiliar, onToggleMastered, word]
  );

  const badgeText = formatUnfamiliarBadge(unfamiliarCount);

  return (
    <View
      style={[
        styles.rowOuter,
        {
          borderColor: theme.cardBorder,
          backgroundColor: theme.card,
        },
      ]}
    >
      <Swipeable
        ref={swipeRef}
        containerStyle={styles.swipeContainer}
        childrenContainerStyle={{ backgroundColor: theme.card }}
        renderLeftActions={renderLeftActions}
        renderRightActions={renderRightActions}
        onSwipeableOpenStartDrag={notifySwipeActive}
        onSwipeableWillOpen={notifySwipeActive}
        onSwipeableOpen={handleSwipeOpen}
        leftThreshold={52}
        rightThreshold={52}
        overshootLeft={false}
        overshootRight={false}
        friction={1.7}
      >
        <View
          style={[
            styles.card,
            {
              backgroundColor: theme.card,
              opacity: isMastered ? 0.52 : 1,
            },
          ]}
        >
          {/* 左侧 4px 不熟悉度竖条（浅樱粉 -> 玫瑰莓果，绝不染整行） */}
          <View
            style={[
              styles.unfamiliarBar,
              {
                backgroundColor:
                  unfamiliarCount > 0
                    ? stripColors.bg
                    : isMastered
                      ? theme.semantic.mintGreen.bg
                      : 'transparent',
              },
            ]}
          />

          {/* 左侧单词区 */}
          <Pressable
            style={styles.wordCol}
            onPress={() => {
              if (enMasked) {
                onRevealOnly(word.id);
              } else {
                onWordTap(word);
              }
            }}
            onLongPress={() => onLongPress(word)}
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
                  点此显示单词
                </Text>
              </View>
            ) : (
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
            )}
          </Pressable>

          {/* 右侧释义 / 遮罩区 */}
          <Pressable
            style={({ pressed }) => [styles.meaningCol, pressed && { opacity: 0.78 }]}
            onPress={() => {
              if (zhMasked) {
                onRevealOnly(word.id);
              } else {
                onWordTap(word);
              }
            }}
            onLongPress={() => onLongPress(word)}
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

          {/* 最右侧不熟悉度轻巧角标数字 */}
          <View style={styles.badgeCol}>
            {unfamiliarCount > 0 ? (
              <View style={[styles.badgePill, { backgroundColor: stripColors.bg }]}>
                <Text style={[styles.badgeText, { color: stripColors.text }]}>{badgeText}</Text>
              </View>
            ) : isMastered ? (
              <LineIcon name="check" size={14} color={theme.semantic.mintGreen.fg} />
            ) : null}
          </View>
        </View>
      </Swipeable>
    </View>
  );
});

const styles = StyleSheet.create({
  rowOuter: {
    marginHorizontal: 20,
    marginBottom: 8,
    height: 60,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  swipeContainer: {
    width: '100%',
    height: 60,
    overflow: 'hidden',
  },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 60,
    borderRadius: 0,
    borderWidth: 0,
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
  spelling: {
    fontWeight: '700',
    letterSpacing: 0.1,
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
  swipeAction: {
    width: 96,
    height: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  swipeLabel: {
    fontSize: 13,
    fontWeight: '700',
  },
});
