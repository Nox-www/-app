/**
 * src/features/ext-miraa-studio/SentenceExplainSheet.tsx
 * --------------------------------------------------------
 * 精听句子「AI 精讲」可收起/可拖拽底部卡片（与全 App 唯一查词卡片 UnifiedWordSheet 保持统一交互与视觉）：
 *   - 独立背景亮度降暗淡入（轻点遮罩、下滑顶部横条、点右上 ✕ 或物理返回键均可收起隐藏）
 *   - 顶部横条支持实时上下拖动调节高度（约 43% ~ 84% 屏高，轻点一键切换）
 *   - 顶部操作栏：朗读原句 | 收藏本句 | 重新生成 | 关闭
 *   - 内置「继续追问 AI」多轮追问区，无需把长篇解析永久堆在精听正文流中
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Dimensions,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { LineIcon } from '@core/components/LineIcon';
import type { SubtitleCue } from '@core/contracts/types';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius, spacing } from '@core/theme/theme';
import { Skeleton, hapticSelection } from '@core/ui';
import { describeAiError, getAiClient } from '@features/ext-ai-coach';

export interface SentenceExplainSheetProps {
  cue: SubtitleCue | null;
  note: string | null;
  loading: boolean;
  onClose: () => void;
  onRegenerate: (cue: SubtitleCue) => void;
  onListenCue: (cue: SubtitleCue) => void;
  onFavoriteCue: (cue: SubtitleCue) => void;
}

interface FollowUpItem {
  id: string;
  question: string;
  answer: string;
}

export function SentenceExplainSheet({
  cue,
  note,
  loading,
  onClose,
  onRegenerate,
  onListenCue,
  onFavoriteCue,
}: SentenceExplainSheetProps) {
  const theme = useAppTheme();
  const winH = Dimensions.get('window').height;
  const minSheetH = Math.round(Math.max(300, winH * 0.43));
  const maxSheetH = Math.round(Math.max(520, winH * 0.84));
  const defaultOpenH = Math.round(Math.max(380, winH * 0.56));

  const [mounted, setMounted] = useState(false);
  const [renderedCue, setRenderedCue] = useState<SubtitleCue | null>(null);
  const [questionDraft, setQuestionDraft] = useState('');
  const [askingFollowUp, setAskingFollowUp] = useState(false);
  const [followUpsByCueId, setFollowUpsByCueId] = useState<Record<string, FollowUpItem[]>>({});
  const [followUpError, setFollowUpError] = useState<string | null>(null);

  const backdropOpacity = useSharedValue(0);
  const sheetTranslateY = useSharedValue(defaultOpenH);
  const sheetHeightSV = useSharedValue(defaultOpenH);
  const currentHeightRef = useRef(defaultOpenH);
  const dragStartHeightRef = useRef(defaultOpenH);
  const dragMovedRef = useRef(false);

  const activeCue = cue ?? renderedCue;
  const followUps = activeCue ? followUpsByCueId[activeCue.id] ?? [] : [];

  const setSheetHeight = useCallback(
    (h: number, animated = true) => {
      const clamped = Math.round(Math.max(minSheetH, Math.min(maxSheetH, h)));
      currentHeightRef.current = clamped;
      if (animated) {
        sheetHeightSV.value = withTiming(clamped, {
          duration: 210,
          easing: Easing.out(Easing.cubic),
        });
      } else {
        sheetHeightSV.value = clamped;
      }
    },
    [maxSheetH, minSheetH, sheetHeightSV]
  );

  useEffect(() => {
    if (cue !== null) {
      setRenderedCue(cue);
      setMounted(true);
      setFollowUpError(null);
      currentHeightRef.current = defaultOpenH;
      sheetHeightSV.value = defaultOpenH;
      backdropOpacity.value = 0;
      sheetTranslateY.value = 48;
      backdropOpacity.value = withTiming(1, { duration: 170, easing: Easing.out(Easing.quad) });
      sheetTranslateY.value = withTiming(0, { duration: 220, easing: Easing.out(Easing.cubic) });
    } else if (mounted) {
      backdropOpacity.value = withTiming(0, { duration: 150 });
      sheetTranslateY.value = withTiming(
        currentHeightRef.current,
        { duration: 180, easing: Easing.in(Easing.quad) },
        (finished) => {
          if (finished) runOnJS(setMounted)(false);
        }
      );
    }
  }, [backdropOpacity, cue, defaultOpenH, mounted, sheetHeightSV, sheetTranslateY]);

  const handleBarPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_evt, gs) => Math.abs(gs.dy) > 3,
        onPanResponderGrant: () => {
          dragStartHeightRef.current = currentHeightRef.current;
          dragMovedRef.current = false;
        },
        onPanResponderMove: (_evt, gs) => {
          if (Math.abs(gs.dy) > 4) dragMovedRef.current = true;
          const next = Math.max(minSheetH, Math.min(maxSheetH, dragStartHeightRef.current - gs.dy));
          currentHeightRef.current = next;
          sheetHeightSV.value = next;
        },
        onPanResponderRelease: (_evt, gs) => {
          if (!dragMovedRef.current) {
            hapticSelection();
            const mid = (minSheetH + maxSheetH) / 2;
            setSheetHeight(currentHeightRef.current < mid ? maxSheetH : minSheetH, true);
            return;
          }
          if (dragStartHeightRef.current <= minSheetH + 16 && gs.dy > 90) {
            onClose();
            return;
          }
          setSheetHeight(currentHeightRef.current, true);
        },
      }),
    [maxSheetH, minSheetH, onClose, setSheetHeight, sheetHeightSV]
  );

  const backdropAnimStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.value,
  }));

  const sheetAnimStyle = useAnimatedStyle(() => ({
    height: sheetHeightSV.value,
    transform: [{ translateY: sheetTranslateY.value }],
  }));

  const handleAskFollowUp = useCallback(async () => {
    const q = questionDraft.trim();
    if (!activeCue || !q || askingFollowUp) return;
    setAskingFollowUp(true);
    setFollowUpError(null);
    setQuestionDraft('');
    try {
      const client = await getAiClient();
      const answer = await client.chat(
        [
          {
            role: 'system',
            content:
              '你是 Parro 英语精听教练。结合当前英文句子与已有精讲，用简洁清晰的简体中文直接回答用户的追问，控制在 180 字内。',
          },
          {
            role: 'user',
            content: `原句：${activeCue.enText}${note ? `\n已有精讲：${note}` : ''}\n用户追问：${q}`,
          },
        ],
        { temperature: 0.4, maxTokens: 320 }
      );
      setFollowUpsByCueId((prev) => ({
        ...prev,
        [activeCue.id]: [
          ...(prev[activeCue.id] ?? []),
          { id: String(Date.now()), question: q, answer: answer.trim() },
        ],
      }));
    } catch (err: unknown) {
      setFollowUpError(describeAiError(err));
    } finally {
      setAskingFollowUp(false);
    }
  }, [activeCue, askingFollowUp, note, questionDraft]);

  if (!mounted || !activeCue) return null;

  return (
    <Modal
      transparent
      statusBarTranslucent
      visible={mounted}
      animationType="none"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.root}
      >
        <Animated.View style={[styles.backdrop, backdropAnimStyle]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="收起 AI 精讲" />
        </Animated.View>

        <Animated.View
          style={[
            styles.sheet,
            floatingShadow(theme),
            sheetAnimStyle,
            {
              backgroundColor: theme.card,
              borderColor: theme.cardBorder,
            },
          ]}
        >
          {/* 顶部拖拽横条（与查词卡片完全一致） */}
          <View {...handleBarPanResponder.panHandlers} style={styles.handleWrap}>
            <View style={[styles.handleBar, { backgroundColor: theme.divider }]} />
          </View>

          {/* 顶栏：AI 精讲标题 + 朗读 / 收藏 / 重生 / 关闭 */}
          <View style={styles.headerRow}>
            <View style={styles.headerLeft}>
              <View style={[styles.badge, { backgroundColor: theme.semantic.lilac.bg }]}>
                <LineIcon name="message-circle" size={13} color={theme.semantic.lilac.fg} />
                <Text style={[styles.badgeText, { color: theme.semantic.lilac.fg }]}>AI 句子精讲</Text>
              </View>
            </View>

            <View style={styles.headerActions}>
              <Pressable
                hitSlop={6}
                accessibilityLabel="朗读本句"
                style={[styles.iconBtn, { backgroundColor: theme.sunken }]}
                onPress={() => {
                  hapticSelection();
                  onListenCue(activeCue);
                }}
              >
                <LineIcon name="volume-2" size={16} color={theme.accent} />
              </Pressable>

              <Pressable
                hitSlop={6}
                accessibilityLabel="收藏本句"
                style={[styles.iconBtn, { backgroundColor: theme.sunken }]}
                onPress={() => onFavoriteCue(activeCue)}
              >
                <LineIcon name="star" size={16} color={theme.semantic.lemon.fg} />
              </Pressable>

              <Pressable
                hitSlop={6}
                disabled={loading}
                accessibilityLabel="重新生成精讲"
                style={[styles.iconBtn, { backgroundColor: theme.sunken, opacity: loading ? 0.5 : 1 }]}
                onPress={() => {
                  hapticSelection();
                  onRegenerate(activeCue);
                }}
              >
                <LineIcon name="refresh-cw" size={15} color={theme.textSecondary} />
              </Pressable>

              <Pressable
                hitSlop={8}
                accessibilityLabel="关闭精讲"
                style={[styles.iconBtn, { backgroundColor: theme.sunken }]}
                onPress={onClose}
              >
                <LineIcon name="x" size={17} color={theme.textSecondary} />
              </Pressable>
            </View>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            {/* 原句卡片 */}
            <View
              style={[
                styles.sentenceCard,
                { backgroundColor: theme.sunken, borderColor: theme.cardBorder },
              ]}
            >
              <Text style={[styles.enText, { color: theme.textPrimary }]}>{activeCue.enText}</Text>
              {activeCue.zhText ? (
                <Text style={[styles.zhText, { color: theme.textSecondary }]}>{activeCue.zhText}</Text>
              ) : null}
            </View>

            {/* 精讲正文 / 加载骨架 */}
            {loading && !note ? (
              <View style={styles.skeletonGroup}>
                <View style={styles.loadingRow}>
                  <ActivityIndicator size="small" color={theme.accent} />
                  <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                    AI 正在拆解译文、短语结构与连读重音…
                  </Text>
                </View>
                <Skeleton height={16} borderRadius={8} />
                <Skeleton height={16} borderRadius={8} />
                <Skeleton height={16} width="72%" borderRadius={8} />
              </View>
            ) : note ? (
              <View
                style={[
                  styles.noteCard,
                  {
                    backgroundColor: theme.semantic.lilac.bg,
                    borderColor: theme.cardBorder,
                  },
                ]}
              >
                <Text style={[styles.noteText, { color: theme.textPrimary }]}>{note}</Text>
              </View>
            ) : (
              <Text style={{ color: theme.textTertiary, fontSize: 13 }}>
                暂无精讲内容，点击右上角刷新按钮可重新生成。
              </Text>
            )}

            {/* 多轮追问记录 */}
            {followUps.map((item) => (
              <View key={item.id} style={styles.followUpCard}>
                <Text style={[styles.followUpQ, { color: theme.accent }]}>问：{item.question}</Text>
                <View style={[styles.followUpABox, { backgroundColor: theme.sunken }]}>
                  <Text style={[styles.followUpA, { color: theme.textPrimary }]}>{item.answer}</Text>
                </View>
              </View>
            ))}

            {askingFollowUp ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={theme.accent} />
                <Text style={{ color: theme.textSecondary, fontSize: 12 }}>AI 思考中…</Text>
              </View>
            ) : null}

            {followUpError ? (
              <Text style={{ color: theme.danger, fontSize: 12 }}>{followUpError}</Text>
            ) : null}
          </ScrollView>

          {/* 底部继续追问输入框（与查词卡 AI 页一致） */}
          <View style={[styles.inputBar, { borderTopColor: theme.divider }]}>
            <TextInput
              value={questionDraft}
              onChangeText={setQuestionDraft}
              placeholder="针对这句话继续提问（语法 / 搭配 / 连读）…"
              placeholderTextColor={theme.textTertiary}
              returnKeyType="send"
              onSubmitEditing={() => void handleAskFollowUp()}
              style={[
                styles.input,
                {
                  backgroundColor: theme.sunken,
                  color: theme.textPrimary,
                  borderColor: theme.cardBorder,
                },
              ]}
            />
            <Pressable
              disabled={askingFollowUp || !questionDraft.trim()}
              onPress={() => void handleAskFollowUp()}
              style={[
                styles.sendBtn,
                {
                  backgroundColor: theme.accent,
                  opacity: askingFollowUp || !questionDraft.trim() ? 0.45 : 1,
                },
              ]}
            >
              <LineIcon name="arrow-up" size={16} color={theme.onAccent} />
            </Pressable>
          </View>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(15, 23, 42, 0.36)',
  },
  sheet: {
    width: '100%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  handleWrap: {
    alignItems: 'center',
    paddingTop: 10,
    paddingBottom: 6,
  },
  handleBar: {
    width: 40,
    height: 4,
    borderRadius: 2,
  },
  headerRow: {
    paddingHorizontal: 18,
    paddingBottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
  },
  badgeText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 18,
    paddingBottom: spacing.lg,
    gap: 12,
  },
  sentenceCard: {
    padding: 12,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  enText: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '600',
  },
  zhText: {
    fontSize: 13,
    lineHeight: 19,
  },
  skeletonGroup: {
    gap: 10,
    paddingVertical: 6,
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  noteCard: {
    padding: 14,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noteText: {
    fontSize: 14,
    lineHeight: 22,
  },
  followUpCard: {
    gap: 6,
  },
  followUpQ: {
    fontSize: 13,
    fontWeight: '700',
  },
  followUpABox: {
    padding: 12,
    borderRadius: radius.md,
  },
  followUpA: {
    fontSize: 13.5,
    lineHeight: 21,
  },
  inputBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  input: {
    flex: 1,
    height: 38,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    fontSize: 13,
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
