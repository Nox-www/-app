/**
 * 工单 #08 · 文件 ⑦  ——  src/features/ext-quiz-spelling/LetterKeyboard.tsx
 * --------------------------------------------------------
 * 内置 A-Z 软键盘（拼写默写专用）：
 *   - QWERTY 三行字母 + 退格 + 空格 + 提交
 *   - 组件本身「无脑」：只把按下的字母抛给父级，
 *     按键音（AudioService.playKeyTap）由父级按偏好开关决定是否播放，
 *     这样系统键盘 / 手写笔模式下也能复用同一套音效逻辑。
 *   - 纯 Pressable + 主题色，不依赖任何第三方键盘库。
 */

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

const ROW_ONE: readonly string[] = ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'];
const ROW_TWO: readonly string[] = ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'];
const ROW_THREE: readonly string[] = ['z', 'x', 'c', 'v', 'b', 'n', 'm'];

export interface LetterKeyboardProps {
  theme: AppTheme;
  disabled?: boolean;
  canSubmit?: boolean;
  submitLabel?: string;
  onPressLetter: (letter: string) => void;
  onPressSpace: () => void;
  onPressBackspace: () => void;
  onSubmit: () => void;
}

interface KeyProps {
  theme: AppTheme;
  label: string;
  disabled: boolean;
  flex?: number;
  tone?: 'letter' | 'action' | 'primary';
  onPress: () => void;
}

function Key({ theme, label, disabled, flex = 1, tone = 'letter', onPress }: KeyProps) {
  const background =
    tone === 'primary' ? theme.accent : tone === 'action' ? theme.sunken : theme.card;
  const border = tone === 'primary' ? theme.accent : theme.cardBorder;
  const color =
    tone === 'primary' ? theme.onAccent : tone === 'action' ? theme.textSecondary : theme.textPrimary;

  return (
    <Pressable
      style={({ pressed }) => [
        styles.key,
        { flex, backgroundColor: background, borderColor: border },
        pressed && !disabled ? styles.keyPressed : null,
        disabled ? styles.keyDisabled : null,
      ]}
      disabled={disabled}
      onPress={onPress}
    >
      <Text style={[styles.keyText, { color }]}>{label}</Text>
    </Pressable>
  );
}

export function LetterKeyboard({
  theme,
  disabled = false,
  canSubmit = true,
  submitLabel = '提交',
  onPressLetter,
  onPressSpace,
  onPressBackspace,
  onSubmit,
}: LetterKeyboardProps) {
  return (
    <View style={styles.container}>
      <View style={styles.row}>
        {ROW_ONE.map((letter) => (
          <Key
            key={letter}
            theme={theme}
            label={letter.toUpperCase()}
            disabled={disabled}
            onPress={() => {
              onPressLetter(letter);
            }}
          />
        ))}
      </View>

      <View style={styles.row}>
        {ROW_TWO.map((letter) => (
          <Key
            key={letter}
            theme={theme}
            label={letter.toUpperCase()}
            disabled={disabled}
            onPress={() => {
              onPressLetter(letter);
            }}
          />
        ))}
      </View>

      <View style={styles.row}>
        {ROW_THREE.map((letter) => (
          <Key
            key={letter}
            theme={theme}
            label={letter.toUpperCase()}
            disabled={disabled}
            onPress={() => {
              onPressLetter(letter);
            }}
          />
        ))}
        <Key
          theme={theme}
          label="⌫"
          tone="action"
          disabled={disabled}
          flex={1.5}
          onPress={onPressBackspace}
        />
      </View>

      <View style={styles.row}>
        <Key
          theme={theme}
          label="空格"
          tone="action"
          disabled={disabled}
          flex={2}
          onPress={onPressSpace}
        />
        <Key
          theme={theme}
          label={submitLabel}
          tone="primary"
          disabled={disabled || !canSubmit}
          flex={2}
          onPress={onSubmit}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { marginTop: spacing.md },
  row: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginBottom: spacing.xs + 2,
  },
  key: {
    borderWidth: 1,
    borderRadius: radius.sm,
    marginHorizontal: 2,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyPressed: { opacity: 0.62, transform: [{ scale: 0.96 }] },
  keyDisabled: { opacity: 0.4 },
  keyText: {
    fontSize: fontSize.subhead,
    fontWeight: '600',
    letterSpacing: 0.4,
  },
});
