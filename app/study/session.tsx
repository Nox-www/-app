/**
 * 工单 #05 · 文件 ⑫  ——  app/study/session.tsx
 * --------------------------------------------------------
 * 核心背词会话页（App 的颜值与手感担当）：
 *   - 顶部一键无缝切换「炭炭列表遮挡模式」/「汉→英翻转闪卡模式」（共用同一份会话状态）
 *   - 顶部渲染 <SlotRenderer name="studyList.headerToolbar" context={{ list, words }} />
 *   - 长按单词行弹出底部详情菜单（含 wordItem.longPressMenu 插槽）
 *   - 整组完成后自动广播 'session:finished'（触发外部 SKILL.md 更新与 WebDAV 同步）
 *
 * 所有数据读写都经由 core 的 repositories / scheduler / eventBus，
 * 本页面与 src/features/core-study/ 不直接碰 SQL。
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import { SlotRenderer } from '@core/plugin-system/SlotRenderer';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore, useAppTheme, type PreferredStudyMode } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

import {
  DEFAULT_USER_PROFILE,
  ListMaskView,
  WordLongPressSheet,
  ZhToEnFlashcardView,
  buildUserProficiencyProfile,
  useStudyPrefsStore,
  useStudySession,
  type SessionWordItem,
  type StudyFeedback,
} from '@features/core-study';

const MODE_TABS: ReadonlyArray<{ mode: PreferredStudyMode; label: string }> = [
  { mode: 'list_mask', label: '列表遮挡' },
  { mode: 'zh_to_en_flashcard', label: '汉→英闪卡' },
];

function resolveInitialMode(raw: string | undefined, fallback: PreferredStudyMode): PreferredStudyMode {
  if (raw === 'zh_to_en_flashcard' || raw === 'list_mask') return raw;
  return fallback;
}

export default function StudySessionScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ mode?: string; listId?: string }>();

  const settings = useAppStore((state) => state.settings);
  const setPreferredStudyMode = useAppStore((state) => state.setPreferredStudyMode);
  const hydratePrefs = useStudyPrefsStore((state) => state.hydrate);

  const [mode, setMode] = useState<PreferredStudyMode>(() =>
    resolveInitialMode(params.mode, settings.preferredStudyMode)
  );
  const [profile, setProfile] = useState<UserProficiencyProfile>(DEFAULT_USER_PROFILE);
  const [detailItem, setDetailItem] = useState<SessionWordItem | null>(null);
  const [finishDismissed, setFinishDismissed] = useState(false);

  const dateKey = useMemo(() => todayDateKey(), []);
  const listId =
    typeof params.listId === 'string' && params.listId.trim().length > 0
      ? params.listId.trim()
      : null;

  const session = useStudySession({
    dateKey,
    bookId: settings.activeBookId,
    dailyNewListQuota: settings.dailyNewListQuota,
    listId,
    practiceMode: mode === 'list_mask' ? 'list_mask' : 'zh_to_en_flashcard',
    accent: settings.accent,
  });

  // 背词偏好（防误触开关等）从 plugin_kv 读一次
  useEffect(() => {
    void hydratePrefs();
  }, [hydratePrefs]);

  // 用户能力画像（供 wordDetail.bottomSection 插槽里的 AI 插件使用）
  useEffect(() => {
    let alive = true;
    void buildUserProficiencyProfile()
      .then((built) => {
        if (alive) setProfile(built);
      })
      .catch((error: unknown) => {
        console.warn('[StudySession] 能力画像构建失败，使用默认画像：', error);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 离开页面时停止一切发声
  useEffect(() => {
    return () => {
      audioService.stopAll();
    };
  }, []);

  const handleSwitchMode = useCallback(
    (next: PreferredStudyMode) => {
      if (next === mode) return;
      setMode(next);
      setPreferredStudyMode(next);
    },
    [mode, setPreferredStudyMode]
  );

  const handleFeedback = useCallback(
    (item: SessionWordItem, feedback: StudyFeedback) => {
      void session.submitFeedback(item, feedback);
    },
    [session]
  );

  const handleSpeak = useCallback(
    (word: Word) => {
      session.speak(word);
    },
    [session]
  );

  const handleOpenDetail = useCallback((item: SessionWordItem) => {
    setDetailItem(item);
  }, []);

  const handleCloseDetail = useCallback(() => {
    setDetailItem(null);
  }, []);

  const handleGoBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    router.replace('/');
  }, [router]);

  const primaryList = session.payload !== null ? session.payload.primaryList : null;
  const primaryListWords = session.payload !== null ? session.payload.primaryListWords : [];
  const detailProgress =
    detailItem !== null ? session.progressById[detailItem.word.id] ?? null : null;

  const showFinishOverlay = session.status === 'finished' && !finishDismissed;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* 顶栏：返回 / 标题 / 进度 */}
      <View style={[styles.header, { borderBottomColor: theme.divider }]}>
        <Pressable hitSlop={8} onPress={handleGoBack}>
          <Text style={[styles.backText, { color: theme.accent }]}>‹ 返回</Text>
        </Pressable>
        <View style={styles.headerCenter}>
          <Text style={[styles.headerTitle, { color: theme.textPrimary }]} numberOfLines={1}>
            {session.payload !== null ? session.payload.title : '今日背词'}
          </Text>
          <Text style={[styles.headerMeta, { color: theme.textTertiary }]}>
            已标记 {session.summary.studied} / {session.summary.total}
          </Text>
        </View>
        <View style={styles.headerSpacer} />
      </View>

      {/* 一键无缝切换两种背词模式 */}
      <View style={styles.modeBarWrap}>
        <View style={[styles.modeBar, { backgroundColor: theme.sunken }]}>
          {MODE_TABS.map((tab) => {
            const active = mode === tab.mode;
            return (
              <Pressable
                key={tab.mode}
                style={[
                  styles.modeTab,
                  active
                    ? { backgroundColor: theme.card, borderColor: theme.cardBorder }
                    : styles.modeTabIdle,
                ]}
                onPress={() => {
                  handleSwitchMode(tab.mode);
                }}
              >
                <Text
                  style={[
                    styles.modeTabText,
                    { color: active ? theme.textPrimary : theme.textSecondary },
                    active ? styles.modeTabTextActive : null,
                  ]}
                >
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* 列表页顶部工具栏插槽：一键导出打印 PDF / 本组随身听 / 本组互选测试…… */}
      {primaryList !== null ? (
        <View style={styles.slotBar}>
          <SlotRenderer
            name="studyList.headerToolbar"
            context={{ list: primaryList, words: primaryListWords }}
          />
        </View>
      ) : null}

      {/* 主体 */}
      {session.status === 'loading' ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={theme.accent} />
          <Text style={[styles.centerHint, { color: theme.textTertiary }]}>正在准备今日词表…</Text>
        </View>
      ) : session.status === 'error' ? (
        <View style={styles.centerBox}>
          <Text style={[styles.errorTitle, { color: theme.danger }]}>词表装载失败</Text>
          <Text style={[styles.centerHint, { color: theme.textSecondary }]}>
            {session.errorMessage ?? '未知错误'}
          </Text>
          <Pressable
            style={[styles.retryButton, { backgroundColor: theme.accent }]}
            onPress={() => {
              void session.reload();
            }}
          >
            <Text style={[styles.retryText, { color: theme.onAccent }]}>重试</Text>
          </Pressable>
        </View>
      ) : mode === 'list_mask' ? (
        <ListMaskView
          theme={theme}
          items={session.items}
          progressById={session.progressById}
          feedbackById={session.feedbackById}
          accent={settings.accent}
          onSpeak={handleSpeak}
          onFeedback={handleFeedback}
          onOpenDetail={handleOpenDetail}
        />
      ) : (
        <ZhToEnFlashcardView
          theme={theme}
          items={session.items}
          feedbackById={session.feedbackById}
          profile={profile}
          onSpeak={handleSpeak}
          onFeedback={handleFeedback}
          onOpenDetail={handleOpenDetail}
        />
      )}

      {/* 长按详情菜单 */}
      <WordLongPressSheet
        visible={detailItem !== null}
        item={detailItem}
        theme={theme}
        progress={detailProgress}
        profile={profile}
        onClose={handleCloseDetail}
        onSpeak={handleSpeak}
      />

      {/* 整组完成浮层 */}
      {showFinishOverlay ? (
        <View style={styles.finishMask}>
          <View
            style={[
              styles.finishCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <Text style={[styles.finishTitle, { color: theme.textPrimary }]}>本组完成</Text>
            <Text style={[styles.finishSubtitle, { color: theme.textSecondary }]}>
              共 {session.summary.total} 词已写入艾宾浩斯复习计划
            </Text>

            <View style={styles.finishStats}>
              <View
                style={[
                  styles.finishStat,
                  {
                    backgroundColor: theme.mastery.known_blue.bg,
                    borderColor: theme.mastery.known_blue.border,
                  },
                ]}
              >
                <Text style={[styles.finishStatValue, { color: theme.mastery.known_blue.fg }]}>
                  {session.summary.know}
                </Text>
                <Text style={[styles.finishStatLabel, { color: theme.mastery.known_blue.fg }]}>
                  认识
                </Text>
              </View>
              <View
                style={[
                  styles.finishStat,
                  {
                    backgroundColor: theme.mastery.fuzzy_yellow.bg,
                    borderColor: theme.mastery.fuzzy_yellow.border,
                  },
                ]}
              >
                <Text style={[styles.finishStatValue, { color: theme.mastery.fuzzy_yellow.fg }]}>
                  {session.summary.fuzzy}
                </Text>
                <Text style={[styles.finishStatLabel, { color: theme.mastery.fuzzy_yellow.fg }]}>
                  模糊
                </Text>
              </View>
              <View
                style={[
                  styles.finishStat,
                  {
                    backgroundColor: theme.mastery.unfamiliar_red.bg,
                    borderColor: theme.mastery.unfamiliar_red.border,
                  },
                ]}
              >
                <Text style={[styles.finishStatValue, { color: theme.mastery.unfamiliar_red.fg }]}>
                  {session.summary.unfamiliar}
                </Text>
                <Text style={[styles.finishStatLabel, { color: theme.mastery.unfamiliar_red.fg }]}>
                  生词
                </Text>
              </View>
              <View
                style={[
                  styles.finishStat,
                  {
                    backgroundColor: theme.mastery.mastered_green.bg,
                    borderColor: theme.mastery.mastered_green.border,
                  },
                ]}
              >
                <Text style={[styles.finishStatValue, { color: theme.mastery.mastered_green.fg }]}>
                  {session.summary.mastered}
                </Text>
                <Text style={[styles.finishStatLabel, { color: theme.mastery.mastered_green.fg }]}>
                  熟词
                </Text>
              </View>
            </View>

            <Pressable
              style={[styles.finishPrimary, { backgroundColor: theme.accent }]}
              onPress={handleGoBack}
            >
              <Text style={[styles.finishPrimaryText, { color: theme.onAccent }]}>回到今日看板</Text>
            </Pressable>
            <Pressable
              style={[styles.finishSecondary, { borderColor: theme.cardBorder }]}
              onPress={() => {
                setFinishDismissed(true);
              }}
            >
              <Text style={[styles.finishSecondaryText, { color: theme.textSecondary }]}>
                留在本页回顾
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },

  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backText: { fontSize: fontSize.subhead },
  headerCenter: { flexShrink: 1, alignItems: 'center' },
  headerTitle: { fontSize: fontSize.subhead, fontWeight: '700' },
  headerMeta: { fontSize: fontSize.caption, marginTop: 1 },
  headerSpacer: { width: 48 },

  modeBarWrap: { paddingHorizontal: spacing.lg, paddingTop: spacing.sm },
  modeBar: { flexDirection: 'row', borderRadius: radius.md, padding: 3 },
  modeTab: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: spacing.sm - 2,
    borderRadius: radius.sm,
    borderWidth: 1,
  },
  modeTabIdle: { borderColor: 'transparent' },
  modeTabText: { fontSize: fontSize.small },
  modeTabTextActive: { fontWeight: '700' },

  slotBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
  },

  centerBox: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl },
  centerHint: { marginTop: spacing.md, fontSize: fontSize.small, textAlign: 'center' },
  errorTitle: { fontSize: fontSize.title, fontWeight: '700' },
  retryButton: {
    marginTop: spacing.lg,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: radius.pill,
  },
  retryText: { fontSize: fontSize.body, fontWeight: '700' },

  finishMask: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  finishCard: {
    width: '100%',
    borderWidth: 1,
    borderRadius: radius.xl,
    padding: spacing.xl,
    alignItems: 'center',
  },
  finishTitle: { fontSize: fontSize.headline, fontWeight: '700' },
  finishSubtitle: { fontSize: fontSize.small, marginTop: spacing.xs },
  finishStats: { flexDirection: 'row', marginTop: spacing.lg, marginBottom: spacing.lg },
  finishStat: {
    flex: 1,
    borderWidth: 1,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    marginHorizontal: spacing.xs - 2,
    alignItems: 'center',
  },
  finishStatValue: { fontSize: fontSize.title, fontWeight: '800' },
  finishStatLabel: { fontSize: fontSize.caption, marginTop: 2 },
  finishPrimary: {
    alignSelf: 'stretch',
    borderRadius: radius.pill,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  finishPrimaryText: { fontSize: fontSize.subhead, fontWeight: '700' },
  finishSecondary: {
    alignSelf: 'stretch',
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  finishSecondaryText: { fontSize: fontSize.body },
});
