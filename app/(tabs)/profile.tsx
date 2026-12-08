/**
 * app/(tabs)/profile.tsx
 * --------------------------------------------------------
 * Parro V3.2 一级 Tab「我的」（strictly §4.2、§5.8）：
 *   - 严苛入口预算：砍掉右上 ⚙、主题切换魔法棒、独立收藏句格子、独立导出 PDF 格子
 *   - 顶部问候与统计卡（纯展示）
 *   - 2 个马卡龙入口格：[词书计划] / [生词本]（内含生词/熟词/收藏句/明日额外词及导出 PDF）
 *   - 单行「设置 ›」（全 App 唯一进入设置与自定义主题色的入口）
 *   - 底部轻量状态行：已同步 · N 分钟前 ⟳
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { listAllWordProgress } from '@core/database/repositories';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { radius, spacing } from '@core/theme/theme';
import { Card, hapticSelection } from '@core/ui';
import { useSyncSettingsStore } from '@features/ext-sync-settings/syncStore';

function formatRelativeSync(ts: number): string {
  if (!ts || ts <= 0) return '尚未同步';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  return `${Math.floor(diffHour / 24)} 天前`;
}

export default function ParroProfileScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const tomorrowExtraCount = useAppStore((s) => s.tomorrowExtraCount);
  const totalWordCount = useAppStore((s) => s.totalWordCount);

  const syncHydrate = useSyncSettingsStore((s) => s.hydrate);
  const syncNow = useSyncSettingsStore((s) => s.syncNow);
  const lastSyncAt = useSyncSettingsStore((s) => s.lastSyncAt);
  const syncBusy = useSyncSettingsStore((s) => s.busy);
  const syncSaved = useSyncSettingsStore((s) => s.saved);

  const [learnedCount, setLearnedCount] = useState(0);
  const [notebookCount, setNotebookCount] = useState(0);
  const [activeDaysCount, setActiveDaysCount] = useState(1);

  useEffect(() => {
    void syncHydrate();
  }, [syncHydrate]);

  useFocusEffect(
    useCallback(() => {
      void listAllWordProgress()
        .then((all) => {
          let learned = 0;
          let nb = 0;
          const days = new Set<string>();
          for (const p of all) {
            if (p.colorTag !== 'unlearned' || p.totalReviewCount > 0) learned += 1;
            if (p.inVocabNotebook) nb += 1;
            if (p.lastStudiedAt > 0) {
              const d = new Date(p.lastStudiedAt);
              days.add(`${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`);
            }
          }
          setLearnedCount(learned);
          setNotebookCount(nb);
          setActiveDaysCount(Math.max(1, days.size));
        })
        .catch(() => undefined);
    }, [])
  );

  const handleSyncPress = async () => {
    hapticSelection();
    if (!syncSaved.enabled || !syncSaved.baseUrl.trim()) {
      router.push('/settings');
      return;
    }
    await syncNow();
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      <View style={styles.topBar}>
        <Text style={[styles.pageTitle, { color: theme.textPrimary }]}>我的</Text>
      </View>

      <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
        {/* 顶部问候与统计卡（纯展示） */}
        <Card style={styles.heroCard}>
          <View style={styles.heroTop}>
            <View style={[styles.avatar, { backgroundColor: theme.mint }]}>
              <LineIcon name="feather" size={22} color={theme.onMint} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.brandName, { color: theme.textPrimary }]}>Parro</Text>
              <Text style={{ color: theme.textSecondary, fontSize: 13, marginTop: 2 }}>
                像云朵一样轻的学习台 · V3
              </Text>
            </View>
          </View>

          <View style={styles.statsRow}>
            <View style={[styles.statBox, { backgroundColor: theme.sunken }]}>
              <Text style={[styles.statVal, { color: theme.accent }]}>{learnedCount}</Text>
              <Text style={[styles.statLabel, { color: theme.textSecondary }]}>累计已学</Text>
            </View>
            <View style={[styles.statBox, { backgroundColor: theme.semantic.peach.bg }]}>
              <Text style={[styles.statVal, { color: theme.semantic.peach.fg }]}>
                {activeDaysCount}天
              </Text>
              <Text style={[styles.statLabel, { color: theme.semantic.peach.fg }]}>坚持天数</Text>
            </View>
            <View style={[styles.statBox, { backgroundColor: theme.sunken }]}>
              <Text style={[styles.statVal, { color: theme.textPrimary }]}>{totalWordCount}</Text>
              <Text style={[styles.statLabel, { color: theme.textSecondary }]}>词库总词</Text>
            </View>
          </View>
        </Card>

        {/* 2 个马卡龙入口格：[词书计划] / [生词本]（§5.8） */}
        <View style={styles.twoGrid}>
          <Pressable
            style={({ pressed }) => [
              styles.entryCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => {
              hapticSelection();
              router.push('/(tabs)/books');
            }}
          >
            <View style={[styles.entryIcon, { backgroundColor: theme.mint }]}>
              <LineIcon name="book-open" size={20} color={theme.onMint} />
            </View>
            <Text style={[styles.entryTitle, { color: theme.textPrimary }]}>词书计划</Text>
            <Text style={[styles.entrySub, { color: theme.textSecondary }]}>
              切换词书 · 复习日程
            </Text>
          </Pressable>

          <Pressable
            style={({ pressed }) => [
              styles.entryCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
                transform: [{ scale: pressed ? 0.97 : 1 }],
              },
            ]}
            onPress={() => {
              hapticSelection();
              router.push('/my-content');
            }}
          >
            <View style={[styles.entryIcon, { backgroundColor: theme.semantic.lemon.bg }]}>
              <LineIcon name="bookmark" size={20} color={theme.semantic.lemon.fg} />
            </View>
            <Text style={[styles.entryTitle, { color: theme.textPrimary }]}>生词本</Text>
            <Text style={[styles.entrySub, { color: theme.textSecondary }]}>
              {notebookCount} 生词 · {tomorrowExtraCount} 加餐
            </Text>
          </Pressable>
        </View>

        {/* 单行「设置 ›」（全 App 唯一入口：外观与主题色 / 学习 / AI 与 Skill / 同步） */}
        <Pressable
          style={({ pressed }) => [
            styles.settingsRow,
            {
              backgroundColor: theme.card,
              borderColor: theme.cardBorder,
              transform: [{ scale: pressed ? 0.985 : 1 }],
            },
          ]}
          onPress={() => {
            hapticSelection();
            router.push('/settings');
          }}
        >
          <View style={styles.settingsLeft}>
            <View style={[styles.settingsIconBox, { backgroundColor: theme.sunken }]}>
              <LineIcon name="sliders" size={18} color={theme.accent} />
            </View>
            <View>
              <Text style={[styles.settingsTitle, { color: theme.textPrimary }]}>设置</Text>
              <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 2 }}>
                外观主题色 · 发音 · AI 与 Skill · 云同步
              </Text>
            </View>
          </View>
          <LineIcon name="chevron-right" size={18} color={theme.textTertiary} />
        </Pressable>

        {/* 底部轻量同步状态行 */}
        <Pressable
          style={styles.syncRow}
          disabled={syncBusy === 'sync'}
          onPress={() => void handleSyncPress()}
        >
          {syncBusy === 'sync' ? (
            <ActivityIndicator size="small" color={theme.accent} />
          ) : (
            <>
              <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
                已同步 · {formatRelativeSync(lastSyncAt)}
              </Text>
              <LineIcon name="refresh-cw" size={14} color={theme.accent} />
            </>
          )}
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 48,
    paddingHorizontal: 20,
    justifyContent: 'center',
  },
  pageTitle: {
    fontSize: 24,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  body: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 28,
    gap: 14,
  },
  heroCard: {
    gap: 16,
  },
  heroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  avatar: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandName: {
    fontSize: 20,
    fontWeight: '800',
  },
  statsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  statBox: {
    flex: 1,
    borderRadius: radius.md,
    paddingVertical: 12,
    alignItems: 'center',
  },
  statVal: {
    fontSize: 18,
    fontWeight: '800',
  },
  statLabel: {
    fontSize: 12,
    marginTop: 3,
  },
  twoGrid: {
    flexDirection: 'row',
    gap: 12,
  },
  entryCard: {
    flex: 1,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
  },
  entryIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  entryTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  entrySub: {
    fontSize: 12,
    marginTop: 4,
  },
  settingsRow: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  settingsLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
  },
  settingsIconBox: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  syncRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 14,
  },
});
