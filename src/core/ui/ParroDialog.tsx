/**
 * src/core/ui/ParroDialog.tsx
 * --------------------------------------------------------
 * 全局统一马卡龙弹窗系统（彻底替代 Android 原生灰色 Alert.alert 与 Web 原生 window.confirm/alert）：
 *   - 背景原地平滑渐暗（animationType="fade"），绝不从底部抬起黑块
 *   - 大圆角日系卡片、极简线条图标、柔和马卡龙胶囊按钮（destructive 采用珊瑚粉提示）
 *   - 兼容 Alert.alert 签名（parroAlert）与异步 Promise 确认（parroConfirm）
 */

import React from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { create } from 'zustand';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';

import { hapticSelection } from './haptics';

export interface ParroDialogButton {
  text?: string;
  style?: 'default' | 'cancel' | 'destructive';
  onPress?: () => void;
}

interface ParroDialogPayload {
  id: number;
  title: string;
  message?: string;
  buttons: ParroDialogButton[];
}

interface ParroDialogStore {
  queue: ParroDialogPayload[];
  push: (payload: Omit<ParroDialogPayload, 'id'>) => void;
  shift: () => void;
}

let seqId = 1;

const useParroDialogStore = create<ParroDialogStore>((set) => ({
  queue: [],
  push: (payload) =>
    set((state) => ({
      queue: [...state.queue, { ...payload, id: seqId++ }],
    })),
  shift: () =>
    set((state) => ({
      queue: state.queue.slice(1),
    })),
}));

/** 替代原生 Alert.alert，全端（Android / iOS / Web）统一呈现马卡龙弹窗风格 */
export function parroAlert(
  title: string,
  message?: string,
  buttons?: ParroDialogButton[]
): void {
  const normalized =
    Array.isArray(buttons) && buttons.length > 0
      ? buttons
      : [{ text: '知道了', style: 'default' as const }];
  useParroDialogStore.getState().push({
    title,
    message,
    buttons: normalized,
  });
}

/** 异步 Promise 二选一确认弹窗（删除 / 清空防误删通用） */
export function parroConfirm(options: {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  destructive?: boolean;
}): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (val: boolean) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    parroAlert(options.title, options.message, [
      {
        text: options.cancelText ?? '取消',
        style: 'cancel',
        onPress: () => done(false),
      },
      {
        text: options.confirmText ?? '确定',
        style: options.destructive ? 'destructive' : 'default',
        onPress: () => done(true),
      },
    ]);
  });
}

export function ParroDialogHost() {
  const theme = useAppTheme();
  const current = useParroDialogStore((s) => s.queue[0] ?? null);
  const shift = useParroDialogStore((s) => s.shift);

  if (!current) return null;

  const hasDestructive = current.buttons.some((b) => b.style === 'destructive');
  const cancelBtn = current.buttons.find((b) => b.style === 'cancel');

  const handleCloseBackdrop = () => {
    if (cancelBtn) {
      hapticSelection();
      shift();
      cancelBtn.onPress?.();
    } else if (current.buttons.length === 1) {
      hapticSelection();
      const single = current.buttons[0];
      shift();
      single?.onPress?.();
    }
  };

  const handlePressButton = (btn: ParroDialogButton) => {
    hapticSelection();
    shift();
    // 延迟一帧执行回调，确保当前弹窗先干净关闭再触发后续弹窗或导航
    setTimeout(() => {
      btn.onPress?.();
    }, 16);
  };

  const isHorizontalRow = current.buttons.length <= 2;

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={handleCloseBackdrop}
    >
      <Pressable style={styles.backdrop} onPress={handleCloseBackdrop}>
        <Pressable onPress={() => undefined} style={styles.cardWrap}>
          <View
            style={[
              styles.card,
              floatingShadow(theme),
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
              },
            ]}
          >
            <View style={styles.headerRow}>
              <View
                style={[
                  styles.iconCircle,
                  {
                    backgroundColor: hasDestructive
                      ? theme.semantic.pink.bg
                      : theme.mint,
                  },
                ]}
              >
                <LineIcon
                  name={hasDestructive ? 'trash-2' : 'info'}
                  size={17}
                  color={hasDestructive ? theme.semantic.pink.fg : theme.onMint}
                />
              </View>
              <Text style={[styles.title, { color: theme.textPrimary }]}>
                {current.title}
              </Text>
            </View>

            {current.message && current.message.trim().length > 0 ? (
              <Text style={[styles.message, { color: theme.textSecondary }]}>
                {current.message}
              </Text>
            ) : null}

            <View
              style={[
                styles.actionsWrap,
                isHorizontalRow ? styles.actionsRow : styles.actionsCol,
              ]}
            >
              {current.buttons.map((btn, idx) => {
                const isCancel = btn.style === 'cancel';
                const isDestructive = btn.style === 'destructive';
                const bg = isDestructive
                  ? theme.semantic.pink.bg
                  : isCancel
                    ? theme.sunken
                    : theme.mint;
                const fg = isDestructive
                  ? theme.semantic.pink.fg
                  : isCancel
                    ? theme.textSecondary
                    : theme.onMint;

                return (
                  <Pressable
                    key={`${current.id}_${idx}`}
                    onPress={() => handlePressButton(btn)}
                    style={({ pressed }) => [
                      styles.actionBtn,
                      isHorizontalRow ? { flex: 1 } : null,
                      {
                        backgroundColor: bg,
                        borderColor: isCancel ? theme.cardBorder : 'transparent',
                        borderWidth: isCancel ? StyleSheet.hairlineWidth : 0,
                        opacity: pressed ? 0.84 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: fg,
                        fontSize: 14,
                        fontWeight: isCancel ? '600' : '700',
                      }}
                      numberOfLines={1}
                    >
                      {btn.text ?? '确定'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 25, 38, 0.42)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 22,
  },
  cardWrap: {
    width: '100%',
    maxWidth: 344,
  },
  card: {
    borderRadius: radius.xl,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 12,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  iconCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  title: {
    flex: 1,
    fontSize: 16,
    fontWeight: '800',
    lineHeight: 22,
  },
  message: {
    fontSize: 13.5,
    lineHeight: 20,
  },
  actionsWrap: {
    marginTop: 4,
    gap: 10,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  actionsCol: {
    flexDirection: 'column',
    alignItems: 'stretch',
  },
  actionBtn: {
    height: 40,
    borderRadius: radius.pill,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
