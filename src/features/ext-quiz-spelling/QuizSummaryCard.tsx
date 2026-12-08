/**
 * 工单 #08 · 文件 ⑨  ——  src/features/ext-quiz-spelling/QuizSummaryCard.tsx
 * --------------------------------------------------------
 * 两种模式共用的「本轮结算卡」：正确率进度条 + 明细行 + 再来一轮 / 返回。
 * 进入本卡前，页面已各自广播过 'session:finished'（触发外部 SKILL.md 与 WebDAV 同步）。
 */

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

export type SummaryTone = 'default' | 'good' | 'bad' | 'accent';

export interface SummaryLine {
  label: string;
  value: string;
  tone: SummaryTone;
}

export interface QuizSummaryCardProps {
  theme: AppTheme;
  title: string;
  headline: string;
  /** 正确率 0~100 */
  accuracy: number;
  lines: ReadonlyArray<SummaryLine>;
  hint?: string;
  retryLabel: string;
  onRetry: () => void;
  onExit: () => void;
}

export function QuizSummaryCard({
  theme,
  title,
  headline,
  accuracy,
  lines,
  hint,
  retryLabel,
  onRetry,
  onExit,
}: QuizSummaryCardProps) {
  const clamped = Math.max(0, Math.min(100, Math.round(accuracy)));
  const barColor = clamped >= 80 ? theme.success : clamped >= 50 ? theme.warning : theme.danger;

  const toneColor = (tone: SummaryTone): string => {
    if (tone === 'good') return theme.success;
    if (tone === 'bad') return theme.danger;
    if (tone === 'accent') return theme.accent;
    return theme.textPrimary;
  };

  return (
    <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
      <Text style={[styles.title, { color: theme.textSecondary }]}>{title}</Text>
      <Text style={[styles.headline, { color: theme.textPrimary }]}>{headline}</Text>

      <View style={[styles.track, { backgroundColor: theme.sunken }]}>
        <View
          style={[styles.fill, { backgroundColor: barColor, width: String(clamped) + '%' }]}
        />
      </View>
      <Text style={[styles.accuracy, { color: barColor }]}>正确率 {String(clamped)}%</Text>

      <View style={[styles.lineBox, { borderTopColor: theme.divider }]}>
        {lines.map((line) => (
          <View key={line.label} style={styles.line}>
            <Text style={[styles.lineLabel, { color: theme.textSecondary }]}>{line.label}</Text>
            <Text style={[styles.lineValue, { color: toneColor(line.tone) }]}>{line.value}</Text>
          </View>
        ))}
      </View>

      {hint !== undefined && hint.length > 0 ? (
        <Text style={[styles.hint, { color: theme.textTertiary }]}>{hint}</Text>
      ) : null}

      <View style={styles.buttonRow}>
        <Pressable
          style={({ pressed }) => [
            styles.button,
            styles.primaryButton,
            { backgroundColor: theme.accent },
            pressed ? styles.pressed : null,
          ]}
          onPress={onRetry}
        >
          <Text style={[styles.primaryText, { color: theme.onAccent }]}>{retryLabel}</Text>
        </Pressable>
        <Pressable
          style={({ pressed }) => [
            styles.button,
            { backgroundColor: theme.sunken },
            pressed ? styles.pressed : null,
          ]}
          onPress={onExit}
        >
          <Text style={[styles.secondaryText, { color: theme.textSecondary }]}>返回</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: radius.xl,
    padding: spacing.xl,
    marginTop: spacing.md,
  },
  title: { fontSize: fontSize.small, fontWeight: '700', letterSpacing: 1 },
  headline: {
    fontSize: fontSize.display,
    fontWeight: '700',
    marginTop: spacing.sm,
    marginBottom: spacing.lg,
  },
  track: { height: 6, borderRadius: radius.pill, overflow: 'hidden' },
  fill: { height: 6, borderRadius: radius.pill },
  accuracy: { fontSize: fontSize.small, fontWeight: '700', marginTop: spacing.sm },
  lineBox: {
    marginTop: spacing.lg,
    paddingTop: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  line: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.xs + 1,
  },
  lineLabel: { fontSize: fontSize.body },
  lineValue: { fontSize: fontSize.body, fontWeight: '700' },
  hint: { fontSize: fontSize.caption, lineHeight: 18, marginTop: spacing.md },
  buttonRow: { flexDirection: 'row', marginTop: spacing.lg },
  button: {
    flex: 1,
    borderRadius: radius.pill,
    paddingVertical: spacing.md,
    alignItems: 'center',
    justifyContent: 'center',
    marginHorizontal: spacing.xs,
  },
  primaryButton: { flex: 1.4 },
  primaryText: { fontSize: fontSize.body, fontWeight: '700' },
  secondaryText: { fontSize: fontSize.body, fontWeight: '600' },
  pressed: { opacity: 0.75, transform: [{ scale: 0.99 }] },
});
