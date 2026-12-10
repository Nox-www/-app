/**
 * src/core/notifications/ReminderService.ts
 * --------------------------------------------------------
 * Parro 每日学习提醒真实系统通知调度服务（Expo SDK 58 · expo-notifications）：
 *   - Android / iOS：申请通知权限、创建专属频道，并为每个 HH:mm 注册每日重复系统推送
 *   - Web：轻量页内分钟级定时检查 + 浏览器 Notification 通知兜底
 *   - 任何权限拒绝或平台不支持均静默降级，绝不阻塞设置保存
 */

import { Platform } from 'react-native';

let webTimer: ReturnType<typeof setInterval> | null = null;
let lastWebFiredKey = '';

function parseHHMM(raw: string): { hour: number; minute: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const hour = Number.parseInt(m[1], 10);
  const minute = Number.parseInt(m[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function stopWebReminderTimer(): void {
  if (webTimer !== null) {
    clearInterval(webTimer);
    webTimer = null;
  }
}

function startWebReminderTimer(times: readonly string[]): void {
  stopWebReminderTimer();
  if (typeof window === 'undefined' || times.length === 0) return;

  if ('Notification' in window && Notification.permission === 'default') {
    void Notification.requestPermission().catch(() => undefined);
  }

  webTimer = setInterval(() => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const hhmm = `${hh}:${mm}`;
    const fireKey = `${now.toDateString()}_${hhmm}`;
    if (!times.includes(hhmm) || lastWebFiredKey === fireKey) return;
    lastWebFiredKey = fireKey;

    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification('Parro 每日背词提醒', {
          body: '花 5 分钟完成今日词汇计划，保持记忆曲线不断档！',
        });
      } catch {
        // 忽略浏览器通知异常
      }
    }
  }, 30_000);
}

/** 根据用户开关与提醒时间列表，实时同步注册或取消本地每日系统通知 */
export async function syncDailyReminders(
  enabled: boolean,
  reminderTimes: readonly string[]
): Promise<{ scheduled: number; permissionGranted: boolean }> {
  const validTimes = reminderTimes.filter((t) => parseHHMM(t) !== null);

  if (Platform.OS === 'web') {
    if (!enabled || validTimes.length === 0) {
      stopWebReminderTimer();
      return { scheduled: 0, permissionGranted: false };
    }
    startWebReminderTimer(validTimes);
    return { scheduled: validTimes.length, permissionGranted: true };
  }

  try {
    const Notifications = await import('expo-notifications');

    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: false,
      }),
    });

    await Notifications.cancelAllScheduledNotificationsAsync();

    if (!enabled || validTimes.length === 0) {
      return { scheduled: 0, permissionGranted: true };
    }

    const perm = await Notifications.getPermissionsAsync();
    let status = perm.status;
    if (status !== 'granted') {
      const req = await Notifications.requestPermissionsAsync();
      status = req.status;
    }
    if (status !== 'granted') {
      return { scheduled: 0, permissionGranted: false };
    }

    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('parro-daily-reminder', {
        name: 'Parro 每日学习提醒',
        importance: Notifications.AndroidImportance.DEFAULT,
        sound: 'default',
      });
    }

    let scheduled = 0;
    for (const timeStr of validTimes) {
      const parsed = parseHHMM(timeStr);
      if (!parsed) continue;
      await Notifications.scheduleNotificationAsync({
        content: {
          title: 'Parro 每日学习提醒',
          body: '今日词书计划已就绪，花几分钟完成打卡保持连胜吧！',
          sound: 'default',
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DAILY,
          hour: parsed.hour,
          minute: parsed.minute,
          channelId: Platform.OS === 'android' ? 'parro-daily-reminder' : undefined,
        },
      });
      scheduled += 1;
    }
    return { scheduled, permissionGranted: true };
  } catch (error: unknown) {
    console.warn('[ReminderService] 同步每日通知失败（已降级）：', error);
    return { scheduled: 0, permissionGranted: false };
  }
}
