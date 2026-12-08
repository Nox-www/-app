/**
 * 工单 #08 · 文件 ⑧  ——  src/features/ext-quiz-spelling/Controls.tsx
 * --------------------------------------------------------
 * 插件内部通用小控件（与核心设置区同一套视觉语言：凹陷分段槽 + 卡片浮起选中态）：
 *   - SegmentRow  多档位切换（音节提示档位 / 输入方式 / 互选题型）
 *   - SwitchRow   二值开关（按键音 / 自动判分 / 自动发音 / 乱序）
 * 纯受控组件，状态一律由 quizPrefs 持有并持久化到 plugin_kv。
 */

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
}

export interface SegmentRowProps<T extends string> {
  theme: AppTheme;
  label: string;
  hint?: string;
  options: ReadonlyArray<SegmentOption<T>>;
  value: T;
  disabled?: boolean;
  onChange: (value: T) => void;
}

export function SegmentRow<T extends string>({
  theme,
  label,
  hint,
  options,
  value,
  disabled = false,
  onChange,
}: SegmentRowProps<T>) {
  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>{label}</Text>
        {hint !== undefined && hint.length > 0 ? (
          <Text style={[styles.rowHint, { color: theme.textTertiary }]}>{hint}</Text>
        ) : null}
      </View>
      <View style={[styles.segment, { backgroundColor: theme.sunken }]}>
        {options.map((option) => {
          const active = option.value === value;
          return (
            <Pressable
              key={option.value}
              disabled={disabled}
              style={[
                styles.segmentItem,
                active
                  ? { backgroundColor: theme.card, borderColor: theme.cardBorder }
                  : styles.segmentItemIdle,
                disabled ? styles.disabled : null,
              ]}
              onPress={() => {
                onChange(option.value);
              }}
            >
              <Text
                style={[
                  styles.segmentText,
                  { color: active ? theme.textPrimary : theme.textSecondary },
                  active ? styles.segmentTextActive : null,
                ]}
                numberOfLines={1}
              >
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export interface SwitchRowProps {
  theme: AppTheme;
  label: string;
  hint?: string;
  value: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}

export function SwitchRow({
  theme,
  label,
  hint,
  value,
  disabled = false,
  onChange,
}: SwitchRowProps) {
  const options: ReadonlyArray<{ next: boolean; text: string }> = [
    { next: true, text: '开' },
    { next: false, text: '关' },
  ];

  return (
    <View style={styles.row}>
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>{label}</Text>
        {hint !== undefined && hint.length > 0 ? (
          <Text style={[styles.rowHint, { color: theme.textTertiary }]}>{hint}</Text>
        ) : null}
      </View>
      <View style={[styles.segment, { backgroundColor: theme.sunken }]}>
        {options.map((option) => {
          const active = option.next === value;
          return (
            <Pressable
              key={option.text}
              disabled={disabled}
              style={[
                styles.segmentItem,
                active
                  ? { backgroundColor: theme.card, borderColor: theme.cardBorder }
                  : styles.segmentItemIdle,
                disabled ? styles.disabled : null,
              ]}
              onPress={() => {
                onChange(option.next);
              }}
            >
              <Text
                style={[
                  styles.segmentText,
                  { color: active ? theme.textPrimary : theme.textSecondary },
                  active ? styles.segmentTextActive : null,
                ]}
              >
                {option.text}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.sm - 2,
  },
  rowText: { flex: 1, marginRight: spacing.md },
  rowTitle: { fontSize: fontSize.body },
  rowHint: { fontSize: fontSize.caption, marginTop: 2, lineHeight: 15 },
  segment: { flexDirection: 'row', borderRadius: radius.sm, padding: 3 },
  segmentItem: {
    paddingHorizontal: spacing.md - 2,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.sm - 2,
    borderWidth: 1,
  },
  segmentItemIdle: { borderColor: 'transparent' },
  segmentText: { fontSize: fontSize.small },
  segmentTextActive: { fontWeight: '700' },
  disabled: { opacity: 0.45 },
});
