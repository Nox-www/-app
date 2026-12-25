/**
 * src/features/ext-quiz-spelling/LetterKeyboard.tsx
 * --------------------------------------------------------
 * Parro 高手感内置机械字母键盘（拼写默写专用）：
 *   1. 防误触标准 QWERTY 交错排版：
 *      - 三行字母等宽对齐（Row 2 左右 5% 缩进，Row 3 左侧留防误触缓冲 + 右侧加宽退格键），
 *        彻底消除旧版第 2/3 行键位偏移导致的频繁按错；
 *      - 50px 高大键帽 + 明确横向/纵向间距 + 底部立体键帽微阴影，单手拇指与平板双手均好按；
 *   2. 零延迟跟手输入 + 键帽放大预览气泡：
 *      - `onPressIn` 即刻触发响应（支持双手连打滚指不吞字）并弹出上方放大预览键帽，手指不再遮挡字母；
 *      - 退格键支持长按连续快速回删（长按 360ms 后每 72ms 连续删字）；
 *   3. 底部功能行：`清空` / `-` 辅助区 + 宽大空格键 + 醒目确认键，不易误触。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { LineIcon } from '@core/components/LineIcon';
import { radius, type AppTheme } from '@core/theme/theme';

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
  onPressClear?: () => void;
  onSubmit: () => void;
}

interface LetterKeyCapProps {
  theme: AppTheme;
  letter: string;
  disabled: boolean;
  isActive: boolean;
  onPressInKey: (letter: string) => void;
  onPressOutKey: () => void;
}

function LetterKeyCap({
  theme,
  letter,
  disabled,
  isActive,
  onPressInKey,
  onPressOutKey,
}: LetterKeyCapProps) {
  const upper = letter.toUpperCase();
  const isDark = theme.mode === 'dark';

  return (
    <View style={styles.letterSlot}>
      {/* 按下瞬间键帽上方悬浮放大预览气泡（防止拇指遮挡确认所按字母） */}
      {isActive && !disabled ? (
        <View
          pointerEvents="none"
          style={[
            styles.popupBubble,
            {
              backgroundColor: theme.card,
              borderColor: theme.accent,
            },
          ]}
        >
          <Text style={[styles.popupText, { color: theme.accent }]}>{upper}</Text>
        </View>
      ) : null}

      <Pressable
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={upper}
        hitSlop={{ top: 3, bottom: 3, left: 1, right: 1 }}
        onPressIn={() => {
          if (!disabled) onPressInKey(letter);
        }}
        onPressOut={onPressOutKey}
        style={[
          styles.letterKey,
          {
            backgroundColor: isActive ? theme.mint : theme.card,
            borderColor: isActive ? theme.accent : theme.cardBorder,
            borderBottomColor: isActive
              ? theme.accent
              : isDark
                ? 'rgba(0,0,0,0.45)'
                : 'rgba(15,23,42,0.16)',
            transform: [{ translateY: isActive ? 1.5 : 0 }],
            opacity: disabled ? 0.42 : 1,
          },
        ]}
      >
        <Text
          style={[
            styles.letterText,
            { color: isActive ? theme.onMint : theme.textPrimary },
          ]}
        >
          {upper}
        </Text>
      </Pressable>
    </View>
  );
}

export function LetterKeyboard({
  theme,
  disabled = false,
  canSubmit = true,
  submitLabel = '检查 ✓',
  onPressLetter,
  onPressSpace,
  onPressBackspace,
  onPressClear,
  onSubmit,
}: LetterKeyboardProps) {
  const [pressedKey, setPressedKey] = useState<string | null>(null);
  const repeatDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const repeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const backspaceFnRef = useRef(onPressBackspace);
  backspaceFnRef.current = onPressBackspace;

  const stopBackspaceRepeat = useCallback(() => {
    if (repeatDelayRef.current !== null) {
      clearTimeout(repeatDelayRef.current);
      repeatDelayRef.current = null;
    }
    if (repeatIntervalRef.current !== null) {
      clearInterval(repeatIntervalRef.current);
      repeatIntervalRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      stopBackspaceRepeat();
    };
  }, [stopBackspaceRepeat]);

  const handleLetterPressIn = useCallback(
    (ch: string) => {
      setPressedKey(ch);
      onPressLetter(ch);
    },
    [onPressLetter]
  );

  const handleLetterPressOut = useCallback(() => {
    setPressedKey(null);
  }, []);

  const handleBackspacePressIn = useCallback(() => {
    if (disabled) return;
    setPressedKey('__bs__');
    backspaceFnRef.current();
    stopBackspaceRepeat();
    repeatDelayRef.current = setTimeout(() => {
      repeatIntervalRef.current = setInterval(() => {
        backspaceFnRef.current();
      }, 72);
    }, 360);
  }, [disabled, stopBackspaceRepeat]);

  const handleBackspacePressOut = useCallback(() => {
    setPressedKey(null);
    stopBackspaceRepeat();
  }, [stopBackspaceRepeat]);

  const isDark = theme.mode === 'dark';
  const actionLipColor = isDark ? 'rgba(0,0,0,0.45)' : 'rgba(15,23,42,0.14)';

  return (
    <View
      style={[
        styles.dock,
        {
          backgroundColor: theme.sunken,
          borderTopColor: theme.cardBorder,
        },
      ]}
    >
      {/* Row 1：10 键标准排布 */}
      <View style={styles.row}>
        {ROW_ONE.map((letter) => (
          <LetterKeyCap
            key={letter}
            theme={theme}
            letter={letter}
            disabled={disabled}
            isActive={pressedKey === letter}
            onPressInKey={handleLetterPressIn}
            onPressOutKey={handleLetterPressOut}
          />
        ))}
      </View>

      {/* Row 2：9 键标准半键缩进（与 Row 1 严格等宽，彻底防误触） */}
      <View style={[styles.row, styles.rowTwoInset]}>
        {ROW_TWO.map((letter) => (
          <LetterKeyCap
            key={letter}
            theme={theme}
            letter={letter}
            disabled={disabled}
            isActive={pressedKey === letter}
            onPressInKey={handleLetterPressIn}
            onPressOutKey={handleLetterPressOut}
          />
        ))}
      </View>

      {/* Row 3：左侧连字符键（与 Z 清晰分离）+ 7 等宽字母 + 加宽支持长按连删的退格键 */}
      <View style={styles.row}>
        <Pressable
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel="连字符"
          onPressIn={() => {
            if (disabled) return;
            setPressedKey('-');
            onPressLetter('-');
          }}
          onPressOut={handleLetterPressOut}
          style={[
            styles.actionKey,
            {
              flex: 1.25,
              backgroundColor: pressedKey === '-' ? theme.mint : theme.card,
              borderColor: pressedKey === '-' ? theme.accent : theme.cardBorder,
              borderBottomColor: actionLipColor,
              opacity: disabled ? 0.42 : 1,
            },
          ]}
        >
          <Text
            style={{
              color: pressedKey === '-' ? theme.onMint : theme.textSecondary,
              fontSize: 18,
              fontWeight: '700',
            }}
          >
            -
          </Text>
        </Pressable>

        {ROW_THREE.map((letter) => (
          <LetterKeyCap
            key={letter}
            theme={theme}
            letter={letter}
            disabled={disabled}
            isActive={pressedKey === letter}
            onPressInKey={handleLetterPressIn}
            onPressOutKey={handleLetterPressOut}
          />
        ))}

        <Pressable
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel="退格删除"
          onPressIn={handleBackspacePressIn}
          onPressOut={handleBackspacePressOut}
          style={[
            styles.actionKey,
            {
              flex: 1.65,
              backgroundColor:
                pressedKey === '__bs__' ? theme.semantic.pink.bg : theme.card,
              borderColor:
                pressedKey === '__bs__' ? theme.danger : theme.cardBorder,
              borderBottomColor: actionLipColor,
              opacity: disabled ? 0.42 : 1,
            },
          ]}
        >
          <Text
            style={{
              color:
                pressedKey === '__bs__' ? theme.semantic.pink.fg : theme.textPrimary,
              fontSize: 18,
              fontWeight: '700',
            }}
          >
            ⌫
          </Text>
        </Pressable>
      </View>

      {/* Row 4：清空（防误触紧凑键）+ 宽大空格键 + 醒目确认键 */}
      <View style={[styles.row, { marginBottom: 0 }]}>
        {onPressClear ? (
          <Pressable
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel="清空输入"
            onPress={() => {
              if (!disabled) onPressClear();
            }}
            style={({ pressed }) => [
              styles.actionKey,
              {
                flex: 1.45,
                backgroundColor: pressed ? theme.semantic.peach.bg : theme.card,
                borderColor: theme.cardBorder,
                borderBottomColor: actionLipColor,
                opacity: disabled ? 0.42 : 1,
              },
            ]}
          >
            <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '700' }}>
              清空
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel="空格"
          onPressIn={() => {
            if (disabled) return;
            setPressedKey('__sp__');
            onPressSpace();
          }}
          onPressOut={handleLetterPressOut}
          style={[
            styles.actionKey,
            {
              flex: onPressClear ? 3.4 : 4.2,
              backgroundColor: pressedKey === '__sp__' ? theme.mint : theme.card,
              borderColor: pressedKey === '__sp__' ? theme.accent : theme.cardBorder,
              borderBottomColor: actionLipColor,
              opacity: disabled ? 0.42 : 1,
            },
          ]}
        >
          <Text
            style={{
              color: pressedKey === '__sp__' ? theme.onMint : theme.textSecondary,
              fontSize: 13.5,
              fontWeight: '600',
              letterSpacing: 1.5,
            }}
          >
            空格
          </Text>
        </Pressable>

        <Pressable
          disabled={disabled || !canSubmit}
          accessibilityRole="button"
          accessibilityLabel={submitLabel}
          onPress={onSubmit}
          style={({ pressed }) => [
            styles.actionKey,
            {
              flex: 2.3,
              backgroundColor: theme.accent,
              borderColor: theme.accent,
              borderBottomColor: isDark ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0.2)',
              opacity: disabled || !canSubmit ? 0.42 : pressed ? 0.84 : 1,
              transform: [{ translateY: pressed ? 1.5 : 0 }],
            },
          ]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Text style={{ color: theme.onAccent, fontSize: 14.5, fontWeight: '800' }}>
              {submitLabel}
            </Text>
            {submitLabel.includes('检查') ? (
              <LineIcon name="check" size={14} color={theme.onAccent} />
            ) : null}
          </View>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  dock: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    paddingHorizontal: 6,
    paddingTop: 10,
    paddingBottom: 10,
    overflow: 'visible',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    marginBottom: 8,
    overflow: 'visible',
  },
  rowTwoInset: {
    paddingHorizontal: '5%',
  },
  letterSlot: {
    flex: 1,
    position: 'relative',
    overflow: 'visible',
  },
  letterKey: {
    height: 50,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 2.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  letterText: {
    fontSize: 19,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  popupBubble: {
    position: 'absolute',
    left: -6,
    right: -6,
    top: -54,
    height: 48,
    borderRadius: 11,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 50,
    elevation: 6,
  },
  popupText: {
    fontSize: 24,
    fontWeight: '800',
  },
  actionKey: {
    height: 48,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 2.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
