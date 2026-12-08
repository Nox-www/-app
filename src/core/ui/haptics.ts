/**
 * src/core/ui/haptics.ts
 * --------------------------------------------------------
 * 安全触感反馈封装（§6.2）：Web 端与低端机自动降级静默，永不抛错。
 */

import { Platform } from 'react-native';
import * as Haptics from 'expo-haptics';

export function hapticSelection(): void {
  if (Platform.OS === 'web') return;
  void Haptics.selectionAsync().catch(() => undefined);
}

export function hapticSuccess(): void {
  if (Platform.OS === 'web') return;
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
}

export function hapticWarning(): void {
  if (Platform.OS === 'web') return;
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
}

export function hapticImpactMedium(): void {
  if (Platform.OS === 'web') return;
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
}
