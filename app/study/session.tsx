/**
 * app/study/session.tsx
 * --------------------------------------------------------
 * Parro V3.2 闪卡页（§5.3）：
 *   - 全屏隐藏 TabBar，顶栏仅保留细进度条与关闭 ×
 *   - 结算页仅 1 个主按钮「错词交给 AI 教练」+ 文字链「完成」
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { radius, spacing } from '@core/theme/theme';
import { Button, Skeleton, useWordSheetStore } from '@core/ui';

import {
  DEFAULT_USER_PROFILE,
  ZhToEnFlashcardView,
  buildUserProficiencyProfile,
  useStudyPrefsStore,
  useStudySession,
  type SessionWordItem,
  type StudyFeedback,
} from '@features/core-study';

export default function StudySessionScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ listId?: string }>();
  const settings = useAppStore((state) => state.settings);
  const hydratePrefs = useStudyPrefsStore((state) => state.hydrate);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const [profile, setProfile] = useState<UserProficiencyProfile>(DEFAULT_USER_PROFILE);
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
    practiceMode: 'zh_to_en_flashcard',
    accent: settings.accent,
  });

  useEffect(() => {
    void hydratePrefs();
  }, [hydratePrefs]);

  useEffect(() => {
    let alive = true;
    void buildUserProficiencyProfile()
      .then((built) => {
        if (alive) setProfile(built);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      audioService.stopAll();
    };
  }, []);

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

  const handleOpenDetail = useCallback(
    (item: SessionWordItem) => {
      openWordSheet({ word: item.word.spelling, wordObj: item.word, source: 'manual' });
    },
    [openWordSheet]
  );

  const handleClose = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const progressPct =
    session.summary.total > 0
      ? Math.min(100, Math.round((session.summary.studied / session.summary.total) * 100))
      : 0;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* 极简顶栏：细进度条 + 关闭 ×（§5.3） */}
      <View style={styles.topBar}>
        <View style={[styles.progressTrack, { backgroundColor: theme.sunken }]}>
          <View
            style={[
              styles.progressFill,
              { backgroundColor: theme.accent, width: `${progressPct}%` },
            ]}
          />
        </View>
        <Text style={[styles.countText, { color: theme.textSecondary }]}>
          {session.summary.studied}/{session.summary.total}
        </Text>
        <Pressable hitSlop={8} style={styles.closeBtn} onPress={handleClose}>
          <LineIcon name="x" size={20} color={theme.textSecondary} />
        </Pressable>
      </View>

      {session.status === 'loading' ? (
        <View style={styles.loadingWrap}>
          <Skeleton height={340} borderRadius={radius.lg} />
        </View>
      ) : session.status === 'finished' ? (
        <View style={styles.finishWrap}>
          <View
            style={[
              styles.finishCard,
              { backgroundColor: theme.card, borderColor: theme.cardBorder },
            ]}
          >
            <View style={[styles.finishBadge, { backgroundColor: theme.semantic.mintGreen.bg }]}>
              <LineIcon name="check" size={24} color={theme.semantic.mintGreen.fg} />
            </View>
            <Text style={[styles.finishTitle, { color: theme.textPrimary }]}>本组闪卡完成</Text>
            <Text style={[styles.finishSub, { color: theme.textSecondary }]}>
              认识 {session.summary.know + session.summary.mastered} · 模糊 {session.summary.fuzzy} · 不认识{' '}
              {session.summary.unfamiliar}
            </Text>

            <Button
              label="错词交给 AI 教练"
              icon="message-circle"
              onPress={() => router.replace('/(tabs)/coach')}
              style={{ alignSelf: 'stretch', marginTop: 22 }}
            />
            <Pressable hitSlop={8} style={styles.doneLink} onPress={handleClose}>
              <Text style={{ color: theme.accent, fontSize: 15, fontWeight: '600' }}>完成</Text>
            </Pressable>
          </View>
        </View>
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
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 44,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  progressTrack: {
    flex: 1,
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  countText: {
    fontSize: 12,
    fontWeight: '600',
  },
  closeBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingWrap: {
    flex: 1,
    padding: 20,
    justifyContent: 'center',
  },
  finishWrap: {
    flex: 1,
    padding: 24,
    justifyContent: 'center',
  },
  finishCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.xl,
    alignItems: 'center',
  },
  finishBadge: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  finishTitle: {
    fontSize: 22,
    fontWeight: '800',
  },
  finishSub: {
    fontSize: 14,
    marginTop: 8,
  },
  doneLink: {
    marginTop: 14,
    paddingVertical: 8,
    paddingHorizontal: 16,
  },
});
