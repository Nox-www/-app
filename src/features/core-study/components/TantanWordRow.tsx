/**
 * src/features/core-study/components/TantanWordRow.tsx
 * --------------------------------------------------------
 * 日系文具米白薄荷绿单词行卡片（单行互斥侧滑 + 连续无缺口 R 角 + 纯线条图标）：
 *   - 全局单行互斥：滑动任意一行时，自动平滑收起其它已展开的单词行
 *   - 连续无缝圆角：外层统一大圆角裁剪（borderRadius: 20, overflow: 'hidden'），
 *     内层卡片与侧滑操作区采用 0px 内拼接圆角，彻底消除滑动时上下 R 角缺口！
 *   - 左侧 20+ 级柔和珊瑚红不熟悉度竖条 + 纯线条图标（零表情包）
 */

import React, { useCallback, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Swipeable, { type SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable';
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
  onDecrementUnfamiliar: (word: Word) => void;
  onEditMeaning: (word: Word) => void;
  onToggleNotebook: (word: Word) => void;
  onToggleMastered: (word: Word) => void;
  /** 单行互斥侧滑协调回调：本行开始滑动时通知父级关闭上一行 */
  onSwipeActive?: (wordId: string, closeSelf: () => void) => void;
}

export const TantanWordRow = React.memo(function TantanWordRow({
  index,
  word,
  progress,
  displayMode,
  isRevealed,
  accent,
  customMeaning,
  theme,
  fontScale,
  onRevealOnly,
  onWordTap,
  onLongPress,
  onDecrementUnfamiliar,
  onEditMeaning,
  onToggleNotebook,
  onToggleMastered,
  onSwipeActive,
}: TantanWordRowProps) {
  const swipeRef = useRef<SwipeableMethods | null>(null);

  const unfamiliarCount =
    typeof progress?.unfamiliarCount === 'number' ? progress.unfamiliarCount : 0;
  const inNotebook = progress?.inVocabNotebook === true;
  const isMastered = progress?.colorTag === 'mastered_green';
  const stripColors = getUnfamiliarStripColors(unfamiliarCount, theme.mode);

  const phonetic =
    accent === 'uk'
      ? word.phoneticUk ?? word.phoneticUs ?? ''
      : word.phoneticUs ?? word.phoneticUk ?? '';
  const accentLabel = accent === 'uk' ? '英' : '美';
  const meaningText = formatConciseMeaningLine(word.meanings, customMeaning);

  const zhMasked = displayMode === 'mask_zh' && !isRevealed;
  const enMasked = displayMode === 'mask_en' && !isRevealed;

  const closeSwipe = useCallback(() => {
    swipeRef.current?.close();
  }, []);

  const notifySwipeActive = useCallback(() => {
    onSwipeActive?.(word.id, closeSwipe);
  }, [closeSwipe, onSwipeActive, word.id]);

  /** 向右滑出左侧连续三色操作区（标记-1 / 编辑 / 生词） */
  const renderLeftActions = () => (
    <View style={styles.leftActionsWrap}>
      <Pressable
        style={[styles.swipeBtn, { backgroundColor: theme.swipeMinus }]}
        onPress={() => {
          closeSwipe();
          onDecrementUnfamiliar(word);
        }}
      >
        <LineIcon name="minus-circle" size={17} color="#FFFFFF" />
        <Text style={styles.swipeLabel}>标记-1</Text>
      </Pressable>
      <Pressable
        style={[styles.swipeBtn, { backgroundColor: theme.swipeEdit }]}
        onPress={() => {
          closeSwipe();
          onEditMeaning(word);
        }}
      >
        <LineIcon name="edit-3" size={17} color="#FFFFFF" />
        <Text style={styles.swipeLabel}>编辑</Text>
      </Pressable>
      <Pressable
        style={[styles.swipeBtn, { backgroundColor: theme.swipeStar }]}
        onPress={() => {
          closeSwipe();
          onToggleNotebook(word);
        }}
      >
        <LineIcon name="star" size={17} color="#FFFFFF" />
        <Text style={styles.swipeLabel}>{inNotebook ? '已生词' : '生词'}</Text>
      </Pressable>
    </View>
  );

  /** 向左滑出右侧连续「熟知」区 */
  const renderRightActions = () => (
    <View style={styles.rightActionsWrap}>
      <Pressable
        style={[styles.swipeMasterBtn, { backgroundColor: theme.swipeMaster }]}
        onPress={() => {
          closeSwipe();
          onToggleMastered(word);
        }}
      >
        <LineIcon name={isMastered ? 'rotate-ccw' : 'check-circle'} size={17} color="#FFFFFF" />
        <Text style={styles.swipeLabel}>{isMastered ? '取消熟' : '熟知'}</Text>
      </Pressable>
    </View>
  );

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
        overshootLeft={false}
        overshootRight={false}
        friction={1.8}
      >
        <View
          style={[
            styles.card,
            {
              backgroundColor: theme.card,
              opacity: isMastered ? 0.56 : 1,
            },
          ]}
        >
          {/* 左侧 20+ 级柔和红度序号竖条（与外层 R 角完全贴合） */}
          <Pressable
            style={[styles.indexStrip, { backgroundColor: stripColors.bg }]}
            onPress={() => onWordTap(word)}
            onLongPress={() => onLongPress(word)}
          >
            <Text style={[styles.indexText, { color: stripColors.text }]}>
              {index + 1}
            </Text>
          </Pressable>

          {/* 左侧单词与音标区 */}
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
          >
            {enMasked ? (
              <View style={[styles.maskPill, { backgroundColor: theme.maskBlock }]}>
                <Text
                  style={[
                    styles.maskText,
                    { color: theme.textSecondary, fontSize: scaleFont(13, fontScale) },
                  ]}
                >
                  点击显示
                </Text>
              </View>
            ) : (
              <>
                <View style={styles.wordTitleRow}>
                  <Text
                    style={[
                      styles.spelling,
                      {
                        color: theme.textPrimary,
                        fontSize: scaleFont(18, fontScale),
                      },
                    ]}
                    numberOfLines={1}
                  >
                    {word.spelling}
                  </Text>
                  {inNotebook && (
                    <LineIcon name="star" size={13} color={theme.swipeStar} />
                  )}
                </View>
                {phonetic.length > 0 && (
                  <Text
                    style={[
                      styles.phonetic,
                      {
                        color: theme.textTertiary,
                        fontSize: scaleFont(12, fontScale),
                      },
                    ]}
                    numberOfLines={1}
                  >
                    {accentLabel} /{phonetic}/
                  </Text>
                )}
              </>
            )}
          </Pressable>

          {/* 右侧中文释义 / 点击显示遮罩区 */}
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
          >
            {zhMasked ? (
              <View style={[styles.maskPill, { backgroundColor: theme.maskBlock }]}>
                <Text
                  style={[
                    styles.maskText,
                    { color: theme.textSecondary, fontSize: scaleFont(13, fontScale) },
                  ]}
                >
                  点击显示
                </Text>
              </View>
            ) : (
              <Animated.View entering={FadeIn.duration(170)}>
                <Text
                  style={[
                    styles.meaningText,
                    {
                      color: theme.textPrimary,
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
        </View>
      </Swipeable>
    </View>
  );
});

const styles = StyleSheet.create({
  rowOuter: {
    marginHorizontal: spacing.md,
    marginBottom: 10,
    borderRadius: radius.lg,
    borderWidth: 1,
    overflow: 'hidden',
  },
  swipeContainer: {
    width: '100%',
    overflow: 'hidden',
  },
  card: {
    flexDirection: 'row',
    alignItems: 'stretch',
    minHeight: 74,
    borderRadius: 0,
    borderWidth: 0,
  },
  indexStrip: {
    width: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  indexText: {
    fontSize: 11,
    fontWeight: '600',
  },
  wordCol: {
    flex: 1.05,
    justifyContent: 'center',
    paddingVertical: 12,
    paddingLeft: 14,
    paddingRight: 8,
  },
  wordTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  spelling: {
    fontWeight: '600',
    letterSpacing: 0.15,
  },
  phonetic: {
    marginTop: 4,
  },
  meaningCol: {
    flex: 1.15,
    justifyContent: 'center',
    paddingVertical: 10,
    paddingRight: 12,
    paddingLeft: 4,
  },
  maskPill: {
    flex: 1,
    minHeight: 46,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  maskText: {
    fontWeight: '500',
  },
  meaningText: {
    lineHeight: 20,
  },
  leftActionsWrap: {
    flexDirection: 'row',
    alignItems: 'stretch',
    height: '100%',
  },
  rightActionsWrap: {
    flexDirection: 'row',
    alignItems: 'stretch',
    height: '100%',
  },
  swipeBtn: {
    width: 66,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  swipeMasterBtn: {
    width: 78,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  swipeLabel: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '600',
  },
});
