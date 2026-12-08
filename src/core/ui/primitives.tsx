/**
 * src/core/ui/primitives.tsx
 * --------------------------------------------------------
 * Parro V3.2 核心基础组件库（§3.1）：
 *   Txt / Chip / Button / Card / Segmented / EmptyState / Skeleton / ToastBanner
 * 全部严格遵循「粉质轻表面」原则（选中态与主按钮用 mint + onMint，普通卡片零阴影）。
 */

import React from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';

import { LineIcon, type LineIconName } from '@core/components/LineIcon';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import {
  floatingShadow,
  radius,
  scaleFont,
  spacing,
  typography,
  type TypographyVariant,
} from '@core/theme/theme';

import { hapticSelection } from './haptics';

// ---------- Txt ----------

export interface TxtProps extends TextProps {
  variant?: TypographyVariant;
  color?: string;
  align?: TextStyle['textAlign'];
}

export function Txt({
  variant = 'body',
  color,
  align,
  style,
  children,
  ...rest
}: TxtProps) {
  const theme = useAppTheme();
  const fontScale = useAppStore((s) => s.settings.fontScale);
  const spec = typography[variant];
  const scaledSize = scaleFont(spec.fontSize, fontScale);
  const scaledLine = Math.round((spec.lineHeight / spec.fontSize) * scaledSize);

  return (
    <Text
      style={[
        {
          fontSize: scaledSize,
          lineHeight: scaledLine,
          fontWeight: spec.fontWeight,
          color: color ?? theme.textPrimary,
          textAlign: align,
        },
        style,
      ]}
      {...rest}
    >
      {children}
    </Text>
  );
}

// ---------- Chip（固定高 36，选中态 mint + onMint） ----------

export interface ChipProps {
  label: string;
  icon?: LineIconName;
  rightIcon?: LineIconName;
  active?: boolean;
  height?: number;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
}

export function Chip({
  label,
  icon,
  rightIcon,
  active = false,
  height = 36,
  onPress,
  style,
}: ChipProps) {
  const theme = useAppTheme();
  const bg = active ? theme.mint : theme.sunken;
  const fg = active ? theme.onMint : theme.textSecondary;

  return (
    <Pressable
      hitSlop={4}
      onPress={() => {
        if (onPress) {
          hapticSelection();
          onPress();
        }
      }}
      style={({ pressed }) => [
        styles.chip,
        {
          height,
          backgroundColor: bg,
          borderColor: active ? theme.accent : 'transparent',
          transform: [{ scale: pressed ? 0.97 : 1 }],
        },
        style,
      ]}
    >
      {icon ? <LineIcon name={icon} size={16} color={fg} /> : null}
      <Text style={[styles.chipLabel, { color: fg }]} numberOfLines={1}>
        {label}
      </Text>
      {rightIcon ? <LineIcon name={rightIcon} size={14} color={fg} /> : null}
    </Pressable>
  );
}

// ---------- Button（高 48 / 36，primary = mint + onMint） ----------

export interface ButtonProps {
  label: string;
  icon?: LineIconName;
  variant?: 'primary' | 'secondary' | 'success' | 'danger' | 'ghost';
  size?: 'md' | 'sm';
  disabled?: boolean;
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
}

export function Button({
  label,
  icon,
  variant = 'primary',
  size = 'md',
  disabled = false,
  onPress,
  style,
}: ButtonProps) {
  const theme = useAppTheme();
  const h = size === 'sm' ? 36 : 48;

  let bg = theme.mint;
  let fg = theme.onMint;
  if (variant === 'secondary') {
    bg = theme.sunken;
    fg = theme.textPrimary;
  } else if (variant === 'success') {
    bg = theme.semantic.mintGreen.bg;
    fg = theme.semantic.mintGreen.fg;
  } else if (variant === 'danger') {
    bg = theme.semantic.pink.bg;
    fg = theme.semantic.pink.fg;
  } else if (variant === 'ghost') {
    bg = 'transparent';
    fg = theme.accent;
  }

  return (
    <Pressable
      disabled={disabled}
      hitSlop={4}
      onPress={() => {
        if (onPress && !disabled) {
          hapticSelection();
          onPress();
        }
      }}
      style={({ pressed }) => [
        styles.button,
        {
          height: h,
          backgroundColor: bg,
          opacity: disabled ? 0.55 : 1,
          transform: [{ scale: pressed && !disabled ? 0.97 : 1 }],
        },
        style,
      ]}
    >
      {icon ? <LineIcon name={icon} size={size === 'sm' ? 15 : 18} color={fg} /> : null}
      <Text
        style={[
          styles.buttonLabel,
          { color: fg, fontSize: size === 'sm' ? 13 : 15 },
        ]}
        numberOfLines={1}
      >
        {label}
      </Text>
    </Pressable>
  );
}

// ---------- Card（普通卡片零阴影，圆角 24，内边距 16） ----------

export function Card({
  children,
  style,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useAppTheme();
  return (
    <View
      style={[
        styles.card,
        { backgroundColor: theme.card, borderColor: theme.cardBorder },
        style,
      ]}
    >
      {children}
    </View>
  );
}

// ---------- Segmented（固定高 36，sunken 底槽 + card 滑块） ----------

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  style,
}: {
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (next: T) => void;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useAppTheme();
  return (
    <View style={[styles.segTrack, { backgroundColor: theme.sunken }, style]}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <Pressable
            key={opt.value}
            style={[
              styles.segItem,
              active && { backgroundColor: theme.card, borderColor: theme.cardBorder, borderWidth: StyleSheet.hairlineWidth },
            ]}
            onPress={() => {
              if (!active) {
                hapticSelection();
                onChange(opt.value);
              }
            }}
          >
            <Text
              style={[
                styles.segLabel,
                {
                  color: active ? theme.textPrimary : theme.textSecondary,
                  fontWeight: active ? '700' : '500',
                },
              ]}
              numberOfLines={1}
            >
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// ---------- EmptyState（马卡龙柔和空状态） ----------

export function EmptyState({
  icon,
  title,
  description,
  actionLabel,
  onAction,
  tone = 'lilac',
}: {
  icon: LineIconName;
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  tone?: 'lilac' | 'sky' | 'peach';
}) {
  const theme = useAppTheme();
  const badgeBg =
    tone === 'lilac'
      ? theme.semantic.lilac.bg
      : tone === 'peach'
        ? theme.semantic.peach.bg
        : theme.accentSoft;
  const badgeFg =
    tone === 'lilac'
      ? theme.semantic.lilac.fg
      : tone === 'peach'
        ? theme.semantic.peach.fg
        : theme.accent;

  return (
    <Card style={styles.emptyCard}>
      <View style={[styles.emptyIconBox, { backgroundColor: badgeBg }]}>
        <LineIcon name={icon} size={22} color={badgeFg} />
      </View>
      <Txt variant="subhead" align="center" style={{ marginTop: spacing.md }}>
        {title}
      </Txt>
      {description ? (
        <Txt variant="small" color={theme.textSecondary} align="center" style={{ marginTop: 6 }}>
          {description}
        </Txt>
      ) : null}
      {actionLabel && onAction ? (
        <Button label={actionLabel} onPress={onAction} style={{ marginTop: spacing.lg, paddingHorizontal: 22 }} />
      ) : null}
    </Card>
  );
}

// ---------- Skeleton ----------

export function Skeleton({
  width = '100%',
  height = 16,
  borderRadius = radius.sm,
  style,
}: {
  width?: number | `${number}%`;
  height?: number;
  borderRadius?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useAppTheme();
  return (
    <View
      style={[
        {
          width,
          height,
          borderRadius,
          backgroundColor: theme.sunken,
        },
        style,
      ]}
    />
  );
}

// ---------- ToastBanner（顶部轻提示胶囊） ----------

export function ToastBanner({ message }: { message: string | null }) {
  const theme = useAppTheme();
  if (!message) return null;
  return (
    <View
      pointerEvents="none"
      style={[
        styles.toast,
        floatingShadow(theme),
        { backgroundColor: theme.card, borderColor: theme.cardBorder },
      ]}
    >
      <Text style={[styles.toastText, { color: theme.textPrimary }]}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 18,
    borderRadius: radius.pill,
  },
  buttonLabel: {
    fontWeight: '700',
  },
  card: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.lg,
  },
  segTrack: {
    height: 36,
    borderRadius: radius.pill,
    padding: 3,
    flexDirection: 'row',
    alignItems: 'center',
  },
  segItem: {
    flex: 1,
    height: 30,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
  },
  segLabel: {
    fontSize: 13,
  },
  emptyCard: {
    alignItems: 'center',
    paddingVertical: 28,
    paddingHorizontal: 22,
  },
  emptyIconBox: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toast: {
    position: 'absolute',
    top: 56,
    alignSelf: 'center',
    paddingHorizontal: 18,
    paddingVertical: 9,
    borderRadius: radius.pill,
    borderWidth: 1,
    zIndex: 99,
  },
  toastText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
