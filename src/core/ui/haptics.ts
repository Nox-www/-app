/**
 * src/core/ui/haptics.ts
 * --------------------------------------------------------
 * 安全触感反馈封装（§6.2）：
 *   - Web 端与低端机自动降级静默，永不抛错
 *   - 提供清脆短促的机械按键震动（Rigid / Light）、确认震动（Medium）及对错反馈
 */

import { Platform } from 'react-native';
import * as Haptics from 'expo-haptics';

export function hapticSelection(): void {
  if (Platform.OS === 'web') return;
  void Haptics.selectionAsync().catch(() => undefined);
}

/** 键盘字母敲击：极短、清脆的机械式触感（优先 Rigid，不支持时回退 Light） */
export function hapticKeyTap(): void {
  if (Platform.OS === 'web') return;
  const style =
    Haptics.ImpactFeedbackStyle.Rigid ?? Haptics.ImpactFeedbackStyle.Light;
  void Haptics.impactAsync(style).catch(() => {
    void Haptics.selectionAsync().catch(() => undefined);
  });
}

/** 功能键（退格 / 空格 / 上一题）：轻快利落的回弹触感 */
export function hapticKeyAction(): void {
  if (Platform.OS === 'web') return;
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
    void Haptics.selectionAsync().catch(() => undefined);
  });
}

/** 确认 / 检查提交键：干脆利落的中等点按触感 */
export function hapticConfirm(): void {
  if (Platform.OS === 'web') return;
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
}

export function hapticSuccess(): void {
  if (Platform.OS === 'web') return;
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
}

export function hapticWarning(): void {
  if (Platform.OS === 'web') return;
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
}

export function hapticError(): void {
  if (Platform.OS === 'web') return;
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
}

export function hapticImpactMedium(): void {
  if (Platform.OS === 'web') return;
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
}
