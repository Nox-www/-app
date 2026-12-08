/**
 * src/features/core-study/ZhToEnFlashcardView.tsx
 * --------------------------------------------------------
 * 日系文具感「汉→英」正反等大翻转闪卡（米白纸感 + 薄荷绿/深绿点缀 + 纯线条图标）：
 *   - 正反严格等大（固定统一卡片容器，绝不因背面内容撑高跳动）
 *   - 正面：大字号极简居中展示精简中文释义与词性
 *   - 背面：仅展示英文拼写 + 线条发音钮 + 音标 + 最少 1 行补充信息（音节/词根或简义）
 *   - 点击「放大卡片」线条图标（maximize-2）：弹出完整大卡片，展示来源原句、AI 妙记、i+1 例句与追问
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { LineIcon } from '@core/components/LineIcon';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import { SlotRenderer } from '@core/plugin-system/SlotRenderer';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { conciseWordMeanings } from '@core/utils/conciseMeaning';

import { useStudyPrefsStore } from './studyPrefs';
import {
  FLASHCARD_BUTTON_OPTIONS,
  formatPhonetic,
  joinSyllables,
  sourceLabel,
} from './studyHelpers';
import type { FeedbackMap, SessionWordItem, StudyFeedback } from './types';

const FLIP_DURATION_MS = 380;
const CARD_OUT_MS = 140;
const CARD_IN_MS = 190;

const ABSOLUTE_FILL = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
} as const;

export interface ZhToEnFlashcardViewProps {
  theme: AppTheme;
  items: SessionWordItem[];
  feedbackById: FeedbackMap;
  profile: UserProficiencyProfile;
  onSpeak: (word: Word) => void;
  onFeedback: (item: SessionWordItem, feedback: StudyFeedback) => void;
  onOpenDetail: (item: SessionWordItem) => void;
}

export function ZhToEnFlashcardView({
  theme,
  items,
  feedbackById,
  profile,
  onSpeak,
  onFeedback,
  onOpenDetail,
}: ZhToEnFlashcardViewProps) {
  const autoSpeakOnFlip = useStudyPrefsStore((state) => state.autoSpeakOnFlip);

  const [index, setIndex] = useState(0);
  const [isFlipped, setIsFlipped] = useState(false);
  const [expandedOpen, setExpandedOpen] = useState(false);

  const flip = useRef(new Animated.Value(0)).current;
  const cardOpacity = useRef(new Animated.Value(1)).current;
  const cardSlide = useRef(new Animated.Value(0)).current;
  const advancingRef = useRef(false);

  const current: SessionWordItem | null = index >= 0 && index < items.length ? items[index] : null;

  useEffect(() => {
    setIndex(0);
    setIsFlipped(false);
    setExpandedOpen(false);
    flip.setValue(0);
    cardOpacity.setValue(1);
    cardSlide.setValue(0);
    advancingRef.current = false;
  }, [items, flip, cardOpacity, cardSlide]);

  const flipTo = useCallback(
    (next: boolean) => {
      setIsFlipped(next);
      Animated.timing(flip, {
        toValue: next ? 1 : 0,
        duration: FLIP_DURATION_MS,
        easing: Easing.inOut(Easing.cubic),
        useNativeDriver: true,
      }).start();
    },
    [flip]
  );

  const handleCardPress = useCallback(() => {
    if (current === null) return;
    const next = !isFlipped;
    flipTo(next);
    if (next && autoSpeakOnFlip) {
      onSpeak(current.word);
    }
  }, [current, isFlipped, flipTo, autoSpeakOnFlip, onSpeak]);

  const handleFeedback = useCallback(
    (feedback: StudyFeedback) => {
      if (current === null || advancingRef.current) return;
      advancingRef.current = true;
      setExpandedOpen(false);
      onFeedback(current, feedback);

      const direction = feedback === 'unfamiliar' || feedback === 'fuzzy' ? -1 : 1;
      Animated.parallel([
        Animated.timing(cardOpacity, {
          toValue: 0,
          duration: CARD_OUT_MS,
          useNativeDriver: true,
        }),
        Animated.timing(cardSlide, {
          toValue: direction * 40,
          duration: CARD_OUT_MS,
          useNativeDriver: true,
        }),
      ]).start(() => {
        flip.setValue(0);
        setIsFlipped(false);
        setIndex((prev) => prev + 1);
        cardSlide.setValue(-direction * 24);
        Animated.parallel([
          Animated.timing(cardOpacity, {
            toValue: 1,
            duration: CARD_IN_MS,
            useNativeDriver: true,
          }),
          Animated.timing(cardSlide, {
            toValue: 0,
            duration: CARD_IN_MS,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }),
        ]).start(() => {
          advancingRef.current = false;
        });
      });
    },
    [current, onFeedback, cardOpacity, cardSlide, flip]
  );

  const frontRotateY = flip.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '180deg'],
  });
  const backRotateY = flip.interpolate({
    inputRange: [0, 1],
    outputRange: ['180deg', '360deg'],
  });

  const total = items.length;
  const doneCount = total > 0 ? Math.min(index, total) : 0;
  const progressPercent = total > 0 ? Math.round((doneCount / total) * 100) : 0;

  if (current === null) {
    return (
      <View style={styles.container}>
        <View style={[styles.doneCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <View style={[styles.doneIconCircle, { backgroundColor: theme.accentSoft }]}>
            <LineIcon name="check" size={26} color={theme.accent} />
          </View>
          <Text style={[styles.doneTitle, { color: theme.textPrimary }]}>
            {total === 0 ? '今天没有需要背的单词' : '本组闪卡已全部完成'}
          </Text>
          <Text style={[styles.doneHint, { color: theme.textSecondary }]}>
            {total === 0
              ? '去学习计划切换词书，或在我的内容里添加明日额外单词。'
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
  const currentFeedback = feedbackById[current.key];

  // 背面仅保留最少 1 行核心补充信息，保证正反卡片大小 100% 一致
  const minimalBackSupplement =
    current.word.rootAffix && current.word.rootAffix.trim().length > 0
      ? current.word.rootAffix.trim()
      : syllables
        ? `音节 · ${syllables}`
        : frontMeanings.map((m) => (m.pos ? `${m.pos} ${m.zh}` : m.zh)).join('；');

  return (
    <View style={styles.container}>
      {/* 顶部极简进度条 */}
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

      {/* 居中固定比例卡片舞台：正反两面严格保持 100% 等大 */}
      <View style={styles.stageWrap}>
        <Animated.View
          style={[
            styles.stage,
            { opacity: cardOpacity, transform: [{ translateX: cardSlide }] },
          ]}
        >
          {/* ================= 正面：极简中文释义 ================= */}
          <Animated.View
            pointerEvents={isFlipped ? 'none' : 'auto'}
            style={[
              styles.face,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
              { transform: [{ perspective: 1200 }, { rotateY: frontRotateY }] },
            ]}
          >
            <Pressable style={styles.faceInner} onPress={handleCardPress}>
              <View style={styles.faceTop}>
                <View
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
                  <Text style={[styles.markedTag, { color: theme.textTertiary }]}>已标记</Text>
                ) : null}
              </View>

              <View style={styles.centerBlock}>
                {frontMeanings.length === 0 ? (
                  <Text style={[styles.frontMeaning, { color: theme.textPrimary }]}>暂无释义</Text>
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

              <View style={styles.bottomHintRow}>
                <LineIcon name="rotate-cw" size={13} color={theme.textTertiary} />
                <Text style={[styles.flipHint, { color: theme.textTertiary }]}>
                  轻点翻转查看英文
                </Text>
              </View>
            </Pressable>
          </Animated.View>

          {/* ================= 反面：英文 + 音标 + 最少 1 行补充 + 放大详情钮 ================= */}
          <Animated.View
            pointerEvents={isFlipped ? 'auto' : 'none'}
            style={[
              styles.face,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
              { transform: [{ perspective: 1200 }, { rotateY: backRotateY }] },
            ]}
          >
            <Pressable style={styles.faceInner} onPress={handleCardPress}>
              <View style={styles.faceTop}>
                <View style={[styles.sourceBadge, { backgroundColor: theme.accentSoft }]}>
                  <Text style={[styles.sourceTag, { color: theme.accent }]}>
                    {sourceLabel(current)}
                  </Text>
                </View>

                <Pressable
                  accessibilityLabel="放大卡片查看完整解析"
                  hitSlop={10}
                  style={[styles.expandPillBtn, { backgroundColor: theme.sunken }]}
                  onPress={() => setExpandedOpen(true)}
                >
                  <LineIcon name="maximize-2" size={13} color={theme.accent} />
                  <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>
                    放大详情
                  </Text>
                </Pressable>
              </View>

              <View style={styles.centerBlock}>
                <View style={styles.backTitleRow}>
                  <Text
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
                  <Text style={[styles.phoneticLine, { color: theme.textSecondary }]}>
                    {[usPhonetic ? `美 ${usPhonetic}` : '', ukPhonetic ? `英 ${ukPhonetic}` : '']
                      .filter(Boolean)
                      .join('  ·  ')}
                  </Text>
                )}

                {/* 最少补充信息胶囊（严格单行，保证正反尺寸 100% 一致） */}
                {minimalBackSupplement.length > 0 && (
                  <Pressable
                    style={[styles.minimalSupplementPill, { backgroundColor: theme.highlightYellow }]}
                    onPress={() => setExpandedOpen(true)}
                  >
                    <Text
                      style={{ color: theme.highlightYellowText, fontSize: 13, fontWeight: '500' }}
                      numberOfLines={1}
                    >
                      {minimalBackSupplement}
                    </Text>
                  </Pressable>
                )}
              </View>

              <Pressable
                style={styles.bottomHintRow}
                hitSlop={8}
                onPress={() => setExpandedOpen(true)}
              >
                <LineIcon name="maximize-2" size={13} color={theme.accent} />
                <Text style={[styles.flipHint, { color: theme.accent, fontWeight: '600' }]}>
                  点击放大卡片查看 AI 妙记与例句
                </Text>
              </Pressable>
            </Pressable>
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

              <Pressable
                accessibilityLabel="收起大卡片"
                hitSlop={10}
                style={[styles.closeCircleBtn, { backgroundColor: theme.sunken }]}
                onPress={() => setExpandedOpen(false)}
              >
                <LineIcon name="minimize-2" size={16} color={theme.textSecondary} />
              </Pressable>
            </View>

            <ScrollView
              contentContainerStyle={styles.expandedScroll}
              showsVerticalScrollIndicator={false}
            >
              {/* 完整简明释义 */}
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
                  <Text style={{ color: theme.highlightYellowText, fontSize: 12, fontWeight: '700', marginBottom: 4 }}>
                    来源语境原句
                  </Text>
                  <Text style={{ color: theme.textPrimary, fontSize: 14, lineHeight: 21 }}>
                    {contextSentence}
                  </Text>
                </View>
              )}

              {/* 完整 AI 妙记 / 搭配 / i+1 例句 / 继续追问 */}
              <SlotRenderer
                name="wordDetail.bottomSection"
                context={{ word: current.word, profile }}
              />

              <Pressable
                style={[styles.openDictBtn, { backgroundColor: theme.accentSoft }]}
                onPress={() => {
                  setExpandedOpen(false);
                  onOpenDetail(current);
                }}
              >
                <LineIcon name="book-open" size={15} color={theme.accent} />
                <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 13 }}>
                  打开完整词典与纠音页
                </Text>
              </Pressable>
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
