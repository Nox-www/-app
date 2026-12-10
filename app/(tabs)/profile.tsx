/**
 * app/(tabs)/profile.tsx
 * --------------------------------------------------------
 * Parro v3.01 一级 Tab「我的」：
 *   - 顶部进度卡：左侧明显且柔和的自适应色系进度圆环（随主题底色动态配色）+ 右侧「进度 XX%」
 *   - 统计三格：累计已学 / 坚持天数 / 目标词汇（长按触发震动反馈，从画面中心由小到大弹出目标选择窗）
 *   - 预设三档目标：英语4级 (4500 词汇量) / 英语6级 (6000 词汇量) / 考研英语 (5500 词汇量)
 *   - 两格核心入口：[词书计划] / [生词本] + 单行「设置 ›」+ 底部同步状态行
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { listAllWordProgress } from '@core/database/repositories';
import {
  TARGET_VOCAB_PRESETS,
  useAppStore,
  useAppTheme,
  type TargetVocabGoal,
} from '@core/state/appStore';
import { floatingShadow, hslToHex, radius, spacing } from '@core/theme/theme';
import { Card, hapticImpactMedium, hapticSelection } from '@core/ui';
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

/**
 * 纯 RN 双半圆精准进度圆环（从 12 点钟方向逆时针积累，百分比与弧度 1:1 严格精准对齐）：
 *   - 0% → 50%：填充左半圆（12点 → 9点 → 6点，逆时针）
 *   - 50% → 100%：左半圆满格 + 填充右半圆（6点 → 3点 → 12点，逆时针）
 *   - 底环：在当前主题色相上叠加柔和中性灰层；进度弧：取当前主题更深一度强调色
 */
function AdaptiveProgressRing({ pct }: { pct: number }) {
  const theme = useAppTheme();
  const size = 58;
  const stroke = 6;
  const half = size / 2;
  const clamped = Math.max(0, Math.min(100, pct));

  const trackColor = hslToHex(theme.hue, 18, theme.mode === 'dark' ? 28 : 83);
  const arcColor = hslToHex(
    theme.hue,
    theme.mode === 'dark' ? 62 : 52,
    theme.mode === 'dark' ? 74 : 40
  );

  // 0~50% 逆时针扫过左半圆：borderTop+borderRight 在 +45deg 时位于右半圆(12->6)，递减角度逆时针进入左半圆
  const leftSweepDeg = (Math.min(clamped, 50) / 50) * 180;
  const leftRotate = 45 - leftSweepDeg;

  // 50~100% 逆时针扫过右半圆：borderBottom+borderLeft 在 +45deg 时位于左半圆(6->12)，递减角度逆时针进入右半圆
  const rightSweepDeg = clamped > 50 ? ((clamped - 50) / 50) * 180 : 0;
  const rightRotate = 45 - rightSweepDeg;

  // 进度条两端半圆形圆帽坐标（沿圆环中线半径 R 从 12 点钟逆时针精确落点）
  const centerR = (size - stroke) / 2;
  const theta = (clamped / 100) * Math.PI * 2;
  const startCapLeft = half - stroke / 2;
  const startCapTop = half - centerR - stroke / 2;
  const endCapLeft = half - centerR * Math.sin(theta) - stroke / 2;
  const endCapTop = half - centerR * Math.cos(theta) - stroke / 2;

  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      {/* 完整底环 */}
      <View
        style={{
          position: 'absolute',
          width: size,
          height: size,
          borderRadius: half,
          borderWidth: stroke,
          borderColor: trackColor,
        }}
      />

      {/* 左半圆裁剪区（0% → 50%，12 点钟逆时针到 6 点钟） */}
      {clamped > 0 && (
        <View
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: half,
            height: size,
            overflow: 'hidden',
          }}
        >
          <View
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: size,
              height: size,
              borderRadius: half,
              borderWidth: stroke,
              borderColor: 'transparent',
              borderTopColor: arcColor,
              borderRightColor: arcColor,
              transform: [{ rotate: `${leftRotate}deg` }],
            }}
          />
        </View>
      )}

      {/* 右半圆裁剪区（50% → 100%，6 点钟逆时针到 12 点钟） */}
      {clamped > 50 && (
        <View
          style={{
            position: 'absolute',
            top: 0,
            right: 0,
            width: half,
            height: size,
            overflow: 'hidden',
          }}
        >
          <View
            style={{
              position: 'absolute',
              top: 0,
              right: 0,
              width: size,
              height: size,
              borderRadius: half,
              borderWidth: stroke,
              borderColor: 'transparent',
              borderBottomColor: arcColor,
              borderLeftColor: arcColor,
              transform: [{ rotate: `${rightRotate}deg` }],
            }}
          />
        </View>
      )}

      {/* 进度条两端半圆形圆帽 */}
      {clamped > 0 && clamped < 100 && (
        <>
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: startCapLeft,
              top: startCapTop,
              width: stroke,
              height: stroke,
              borderRadius: stroke / 2,
              backgroundColor: arcColor,
            }}
          />
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: endCapLeft,
              top: endCapTop,
              width: stroke,
              height: stroke,
              borderRadius: stroke / 2,
              backgroundColor: arcColor,
            }}
          />
        </>
      )}
    </View>
  );
}

/** 中心由小到大平滑弹出的目标词汇选择弹窗 */
function GoalCenterModal({
  visible,
  currentGoal,
  onSelect,
  onClose,
}: {
  visible: boolean;
  currentGoal: TargetVocabGoal;
  onSelect: (goal: TargetVocabGoal) => void;
  onClose: () => void;
}) {
  const theme = useAppTheme();
  const scale = useSharedValue(0.8);
  const opacity = useSharedValue(0);

  useEffect(() => {
    if (visible) {
      scale.value = 0.8;
      opacity.value = 0;
      scale.value = withTiming(1, { duration: 190, easing: Easing.out(Easing.cubic) });
      opacity.value = withTiming(1, { duration: 170, easing: Easing.out(Easing.cubic) });
    }
  }, [opacity, scale, visible]);

  const cardAnim = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ scale: scale.value }],
  }));

  return (
    <Modal visible={visible} transparent animationType="none" onRequestClose={onClose}>
      <Pressable style={styles.goalBackdrop} onPress={onClose}>
        <Pressable onPress={() => undefined} style={{ width: '100%', maxWidth: 340 }}>
          <Animated.View
            style={[
              styles.goalModalCard,
              floatingShadow(theme),
              cardAnim,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <View style={styles.goalModalHeader}>
              <Text style={[styles.goalModalTitle, { color: theme.textPrimary }]}>
                选择目标词汇量
              </Text>
              <Pressable hitSlop={8} onPress={onClose}>
                <LineIcon name="x" size={18} color={theme.textSecondary} />
              </Pressable>
            </View>

            <View style={{ gap: 10 }}>
              {TARGET_VOCAB_PRESETS.map((preset) => {
                const active =
                  preset.label === currentGoal.label && preset.count === currentGoal.count;
                return (
                  <Pressable
                    key={preset.label}
                    onPress={() => {
                      hapticSelection();
                      onSelect(preset);
                      onClose();
                    }}
                    style={({ pressed }) => [
                      styles.goalOptionRow,
                      {
                        backgroundColor: active ? theme.mint : theme.sunken,
                        borderColor: active ? theme.accent : 'transparent',
                        opacity: pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.onMint : theme.textPrimary,
                        fontSize: 15,
                        fontWeight: '700',
                      }}
                    >
                      {preset.label}
                    </Text>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text
                        style={{
                          color: active ? theme.onMint : theme.textSecondary,
                          fontSize: 14,
                          fontWeight: '600',
                        }}
                      >
                        {preset.count} 词汇量
                      </Text>
                      {active ? <LineIcon name="check" size={15} color={theme.onMint} /> : null}
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </Animated.View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export default function ParroProfileScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const tomorrowExtraCount = useAppStore((s) => s.tomorrowExtraCount);
  const targetVocabGoal = useAppStore((s) => s.settings.targetVocabGoal);
  const setTargetVocabGoal = useAppStore((s) => s.setTargetVocabGoal);

  const syncHydrate = useSyncSettingsStore((s) => s.hydrate);
  const syncNow = useSyncSettingsStore((s) => s.syncNow);
  const lastSyncAt = useSyncSettingsStore((s) => s.lastSyncAt);
  const syncBusy = useSyncSettingsStore((s) => s.busy);
  const syncSaved = useSyncSettingsStore((s) => s.saved);

  const [learnedCount, setLearnedCount] = useState(0);
  const [notebookCount, setNotebookCount] = useState(0);
  const [activeDaysCount, setActiveDaysCount] = useState(1);
  const [masteryDist, setMasteryDist] = useState({
    mastered: 0,
    known: 0,
    fuzzy: 0,
    unfamiliar: 0,
  });
  const [goalModalOpen, setGoalModalOpen] = useState(false);

  useEffect(() => {
    void syncHydrate();
  }, [syncHydrate]);

  useFocusEffect(
    useCallback(() => {
      void listAllWordProgress()
        .then((all) => {
          let nb = 0;
          let mastered = 0;
          let known = 0;
          let fuzzy = 0;
          let unfamiliar = 0;
          const days = new Set<string>();
          for (const p of all) {
            if (p.inVocabNotebook) nb += 1;
            if (p.colorTag === 'mastered_green') {
              mastered += 1;
            } else if (p.colorTag === 'known_blue') {
              known += 1;
            } else if (p.colorTag === 'fuzzy_yellow') {
              fuzzy += 1;
            } else if (p.colorTag === 'unfamiliar_red' || (p.unfamiliarCount ?? 0) > 0) {
              unfamiliar += 1;
            } else if (p.totalReviewCount > 0) {
              known += 1;
            }
            if (p.lastStudiedAt > 0) {
              const d = new Date(p.lastStudiedAt);
              days.add(`${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`);
            }
          }
          const learned = mastered + known + fuzzy + unfamiliar;
          setLearnedCount(learned);
          setNotebookCount(nb);
          setActiveDaysCount(Math.max(1, days.size));
          setMasteryDist({ mastered, known, fuzzy, unfamiliar });
        })
        .catch(() => undefined);
    }, [])
  );

  const rawPct =
    targetVocabGoal.count > 0
      ? Math.min(100, (learnedCount / targetVocabGoal.count) * 100)
      : 0;
  const pctLabel =
    rawPct === 0
      ? '0%'
      : rawPct < 1
        ? `${rawPct.toFixed(1)}%`
        : `${Math.round(rawPct)}%`;

  const syncConfigured = Boolean(syncSaved.enabled && syncSaved.baseUrl.trim());
  const [syncTip, setSyncTip] = useState<string | null>(null);

  const handleSyncPress = async () => {
    hapticSelection();
    if (!syncConfigured) {
      router.push({ pathname: '/settings', params: { expand: 'sync' } });
      return;
    }
    setSyncTip(null);
    await syncNow();
    const { errorMessage, lastMessage } = useSyncSettingsStore.getState();
    if (errorMessage) {
      setSyncTip(errorMessage);
    } else if (lastMessage) {
      setSyncTip(lastMessage);
      setTimeout(() => setSyncTip((curr) => (curr === lastMessage ? null : curr)), 3200);
    }
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      <View style={styles.topBar}>
        <Text style={[styles.pageTitle, { color: theme.textPrimary }]}>我的</Text>
      </View>

      <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
        {/* 顶部进度卡：自适应进度圆环 + 进度 XX% */}
        <Card style={styles.heroCard}>
          <View style={styles.heroTop}>
            <AdaptiveProgressRing pct={rawPct} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.brandName, { color: theme.textPrimary }]}>
                进度 {pctLabel}
              </Text>
              <Text style={{ color: theme.textSecondary, fontSize: 13, marginTop: 3 }}>
                {targetVocabGoal.label} · 已学 {learnedCount} / {targetVocabGoal.count} 词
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
            {/* 目标词汇：长按从画面中心由小到大弹出目标选择窗 + 震动反馈 */}
            <Pressable
              style={({ pressed }) => [
                styles.statBox,
                {
                  backgroundColor: theme.accentSoft,
                  transform: [{ scale: pressed ? 0.96 : 1 }],
                },
              ]}
              onLongPress={() => {
                hapticImpactMedium();
                setGoalModalOpen(true);
              }}
              delayLongPress={240}
            >
              <Text style={[styles.statVal, { color: theme.textPrimary }]}>
                {targetVocabGoal.count}
              </Text>
              <Text style={[styles.statLabel, { color: theme.accent }]}>
                目标·{targetVocabGoal.label}
              </Text>
            </Pressable>
          </View>

          {/* 四色记忆掌握度分布条（色块与下方圆点图例严格一一对应，总和严格等于累计已学） */}
          {masteryDist.mastered + masteryDist.known + masteryDist.fuzzy + masteryDist.unfamiliar > 0 && (() => {
            const segments = [
              { key: 'mastered', label: '熟知', count: masteryDist.mastered, color: theme.swipeMaster },
              { key: 'known', label: '认识', count: masteryDist.known, color: theme.swipeEdit },
              { key: 'fuzzy', label: '模糊', count: masteryDist.fuzzy, color: theme.swipeStar },
              { key: 'unfamiliar', label: '不熟', count: masteryDist.unfamiliar, color: theme.swipeMinus },
            ] as const;

            return (
              <View style={{ marginTop: 12, gap: 7 }}>
                <View
                  style={{
                    height: 7,
                    borderRadius: 999,
                    backgroundColor: theme.sunken,
                    flexDirection: 'row',
                    overflow: 'hidden',
                    gap: 1.5,
                  }}
                >
                  {segments.map((seg) =>
                    seg.count > 0 ? (
                      <View
                        key={seg.key}
                        style={{
                          flex: seg.count,
                          backgroundColor: seg.color,
                        }}
                      />
                    ) : null
                  )}
                </View>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  {segments.map((seg) => (
                    <View key={seg.key} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 3.5,
                          backgroundColor: seg.color,
                        }}
                      />
                      <Text style={{ fontSize: 11, color: theme.textSecondary, fontWeight: '500' }}>
                        {seg.label} {seg.count}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            );
          })()}
        </Card>

        {/* 2 个马卡龙入口格：[词书计划] / [生词本] */}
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
              router.push('/books');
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
            <Text style={[styles.entryTitle, { color: theme.textPrimary }]}>词本</Text>
            <Text style={[styles.entrySub, { color: theme.textSecondary }]}>
              {notebookCount} 生词 · {tomorrowExtraCount} 加餐
            </Text>
          </Pressable>
        </View>

        {/* 单行「设置 ›」 */}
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
                外观主题色 · 发音 · AI 与 Skill · 全量词库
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
                {syncConfigured
                  ? lastSyncAt > 0
                    ? `已同步 · ${formatRelativeSync(lastSyncAt)}`
                    : '网盘已配置 · 点击立即同步'
                  : '未配置网盘 · 点击去设置同步'}
              </Text>
              <LineIcon
                name={syncConfigured ? 'refresh-cw' : 'cloud'}
                size={14}
                color={theme.accent}
              />
            </>
          )}
        </Pressable>
        {syncTip ? (
          <Text
            style={{
              color: theme.textSecondary,
              fontSize: 12,
              textAlign: 'center',
              paddingHorizontal: 12,
              lineHeight: 18,
            }}
          >
            {syncTip}
          </Text>
        ) : null}
      </ScrollView>

      <GoalCenterModal
        visible={goalModalOpen}
        currentGoal={targetVocabGoal}
        onSelect={setTargetVocabGoal}
        onClose={() => setGoalModalOpen(false)}
      />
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
    gap: 16,
  },
  brandName: {
    fontSize: 22,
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
    paddingHorizontal: 6,
    alignItems: 'center',
  },
  statVal: {
    fontSize: 18,
    fontWeight: '800',
  },
  statLabel: {
    fontSize: 11,
    fontWeight: '600',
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
  goalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(19, 26, 32, 0.34)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  goalModalCard: {
    borderRadius: radius.lg,
    borderWidth: 1,
    padding: 20,
  },
  goalModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  goalModalTitle: {
    fontSize: 17,
    fontWeight: '800',
  },
  goalOptionRow: {
    height: 48,
    borderRadius: radius.md,
    borderWidth: 1,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
