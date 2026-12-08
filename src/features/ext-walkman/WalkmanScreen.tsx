/**
 * src/features/ext-walkman/WalkmanScreen.tsx
 * --------------------------------------------------------
 * 图5「单词听读 / 随身听」极简沉浸页（100% 跟随双主题）：
 *   - 顶栏：✕ 关闭 | 单词听读 | ⏱ 定时关闭
 *   - 居中：大号青色单词 + 音标胶囊 + 可显隐中文释义
 *   - 下部：1/N 进度 + 右侧圆形参数设置键（语速/播报遍数/循环）
 *   - 底栏：列表 | ← | ▶/⏸ | → | 👁 显隐释义
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

import {
  WalkmanEngine,
  loadWalkmanPrefs,
  saveWalkmanPrefs,
} from './engine';
import { loadWalkmanTracks } from './tracks';
import {
  DEFAULT_WALKMAN_PREFS,
  type EnglishRepeat,
  type SleepMinutes,
  type WalkmanPrefs,
  type WalkmanRate,
  type WalkmanSnapshot,
  type WalkmanSource,
  type WalkmanTrack,
} from './types';

const REPEAT_OPTIONS: readonly EnglishRepeat[] = [1, 2, 3];
const RATE_OPTIONS: readonly WalkmanRate[] = [0.75, 1, 1.25, 1.5];
const SLEEP_OPTIONS: readonly SleepMinutes[] = [0, 15, 30, 60];

const INITIAL_SNAPSHOT: WalkmanSnapshot = {
  status: 'idle',
  phase: 'idle',
  index: 0,
  total: 0,
  title: '',
  current: null,
  sleepRemainingMs: null,
  error: null,
};

function firstParam(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return '';
}

function toSource(value: string): WalkmanSource {
  if (value === 'list' || value === 'notebook') return value;
  return 'today';
}

function formatRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function WalkmanScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams();
  const accent = useAppStore((s) => s.settings.accent);

  const listId = firstParam(params.listId).trim();
  const source: WalkmanSource = listId.length > 0 ? 'list' : toSource(firstParam(params.source));

  const engineRef = useRef<WalkmanEngine | null>(null);
  const [snapshot, setSnapshot] = useState<WalkmanSnapshot>(INITIAL_SNAPSHOT);
  const [prefs, setPrefs] = useState<WalkmanPrefs>(DEFAULT_WALKMAN_PREFS);
  const [tracks, setTracks] = useState<WalkmanTrack[]>([]);
  const [loading, setLoading] = useState(true);
  const [showMeaning, setShowMeaning] = useState(true);

  const [timerModalOpen, setTimerModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [listModalOpen, setListModalOpen] = useState(false);

  const updatePrefs = useCallback((patch: Partial<WalkmanPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      engineRef.current?.updatePrefs(next);
      void saveWalkmanPrefs(next);
      return next;
    });
  }, []);

  useEffect(() => {
    let alive = true;
    const engine = new WalkmanEngine();
    const unsub = engine.subscribe((nextSnap) => {
      if (alive) setSnapshot(nextSnap);
    });
    engineRef.current = engine;

    (async () => {
      setLoading(true);
      try {
        const [loadedPrefs, loaded] = await Promise.all([
          loadWalkmanPrefs(),
          loadWalkmanTracks(source, listId.length > 0 ? listId : null),
        ]);
        if (!alive) return;
        setPrefs(loadedPrefs);
        setTracks(loaded.tracks);
        engine.updatePrefs(loadedPrefs);
        engine.load(loaded.tracks, loaded.title);
      } finally {
        if (alive) setLoading(false);
      }
    })();

    return () => {
      alive = false;
      unsub();
      engine.dispose();
      engineRef.current = null;
    };
  }, [source, listId]);

  const currentTrack = snapshot.current ?? tracks[snapshot.index] ?? null;
  const word = currentTrack?.word ?? null;
  const phonetic =
    accent === 'uk'
      ? word?.phoneticUk ?? word?.phoneticUs ?? ''
      : word?.phoneticUs ?? word?.phoneticUk ?? '';

  const isPlaying = snapshot.status === 'playing';

  const handleClose = () => {
    engineRef.current?.stop();
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      {/* 顶栏：✕ | 单词听读 | ⏱ */}
      <View style={styles.topBar}>
        <Pressable style={styles.iconBtn} hitSlop={8} onPress={handleClose}>
          <Text style={[styles.closeGlyph, { color: theme.textPrimary }]}>✕</Text>
        </Pressable>

        <View style={styles.titleWrap}>
          <Text style={[styles.topTitle, { color: theme.textPrimary }]}>单词听读</Text>
          {snapshot.sleepRemainingMs !== null && snapshot.sleepRemainingMs > 0 && (
            <Text style={[styles.timerBadge, { color: theme.accent }]}>
              {formatRemaining(snapshot.sleepRemainingMs)}
            </Text>
          )}
        </View>

        <Pressable style={styles.iconBtn} hitSlop={8} onPress={() => setTimerModalOpen(true)}>
          <Text style={[styles.timerIcon, { color: prefs.sleepMinutes > 0 ? theme.accent : theme.textPrimary }]}>
            ⏱
          </Text>
        </Pressable>
      </View>

      {/* 居中单词展示区 */}
      {loading ? (
        <View style={styles.centerStage}>
          <ActivityIndicator color={theme.accent} />
        </View>
      ) : word ? (
        <View style={styles.centerStage}>
          <Text style={[styles.bigWord, { color: theme.accent }]} numberOfLines={2}>
            {word.spelling}
          </Text>

          {phonetic.length > 0 && (
            <View style={styles.phoneticRow}>
              <View style={[styles.accentTag, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textSecondary, fontSize: 11 }}>
                  {accent === 'uk' ? '英' : '美'}
                </Text>
              </View>
              <Text style={[styles.phoneticText, { color: theme.textSecondary }]}>
                {phonetic}
              </Text>
            </View>
          )}

          {showMeaning && (
            <Text style={[styles.meaningText, { color: theme.textPrimary }]}>
              {word.meanings.map((m) => `${m.pos}${m.zh}`).join('；') || '暂无释义'}
            </Text>
          )}
        </View>
      ) : (
        <View style={styles.centerStage}>
          <Text style={{ color: theme.textSecondary }}>当前单元暂无可听读的单词</Text>
        </View>
      )}

      {/* 下部进度 + 右侧参数键 */}
      <View style={styles.metaRow}>
        <View style={styles.metaSpacer} />
        <Text style={[styles.counterText, { color: theme.textSecondary }]}>
          <Text style={{ color: theme.textPrimary, fontWeight: '700' }}>
            {snapshot.total > 0 ? snapshot.index + 1 : 0}
          </Text>
          /{snapshot.total}
        </Text>
        <View style={styles.metaRight}>
          <Pressable
            style={[styles.tuneBtn, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
            onPress={() => setSettingsModalOpen(true)}
          >
            <Text style={{ color: theme.textPrimary, fontSize: 17 }}>⚙</Text>
          </Pressable>
        </View>
      </View>

      {/* 底栏：列表 | ← | ▶ | → | 👁 */}
      <View style={[styles.bottomControls, { borderTopColor: theme.divider }]}>
        <Pressable style={styles.ctrlBtn} onPress={() => setListModalOpen(true)}>
          <Text style={[styles.ctrlIcon, { color: theme.textPrimary }]}>☰</Text>
        </Pressable>

        <Pressable style={styles.ctrlBtn} onPress={() => engineRef.current?.prev()}>
          <Text style={[styles.ctrlIcon, { color: theme.textPrimary }]}>←</Text>
        </Pressable>

        <Pressable
          style={[styles.playCircle, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
          onPress={() => {
            if (isPlaying) engineRef.current?.pause();
            else engineRef.current?.play();
          }}
        >
          <Text style={[styles.playGlyph, { color: theme.textPrimary }]}>
            {isPlaying ? '⏸' : '▶'}
          </Text>
        </Pressable>

        <Pressable style={styles.ctrlBtn} onPress={() => engineRef.current?.next()}>
          <Text style={[styles.ctrlIcon, { color: theme.textPrimary }]}>→</Text>
        </Pressable>

        <Pressable style={styles.ctrlBtn} onPress={() => setShowMeaning((v) => !v)}>
          <Text style={[styles.ctrlIcon, { color: showMeaning ? theme.textPrimary : theme.textTertiary }]}>
            👁
          </Text>
        </Pressable>
      </View>

      {/* 定时关闭弹窗 */}
      <Modal visible={timerModalOpen} transparent animationType="slide" onRequestClose={() => setTimerModalOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setTimerModalOpen(false)}>
          <Pressable style={[styles.sheetCard, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>定时关闭</Text>
            <View style={styles.pillRow}>
              {SLEEP_OPTIONS.map((min) => {
                const active = prefs.sleepMinutes === min;
                return (
                  <Pressable
                    key={min}
                    style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                    onPress={() => {
                      updatePrefs({ sleepMinutes: min });
                      setTimerModalOpen(false);
                    }}
                  >
                    <Text style={{ color: active ? theme.onAccent : theme.textPrimary, fontWeight: '600' }}>
                      {min === 0 ? '关闭' : `${min}分钟`}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 参数设置弹窗 */}
      <Modal visible={settingsModalOpen} transparent animationType="slide" onRequestClose={() => setSettingsModalOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setSettingsModalOpen(false)}>
          <Pressable style={[styles.sheetCard, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>听读参数</Text>

            <Text style={[styles.label, { color: theme.textSecondary }]}>英文朗读遍数</Text>
            <View style={styles.pillRow}>
              {REPEAT_OPTIONS.map((rep) => {
                const active = prefs.englishRepeat === rep;
                return (
                  <Pressable
                    key={rep}
                    style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                    onPress={() => updatePrefs({ englishRepeat: rep })}
                  >
                    <Text style={{ color: active ? theme.onAccent : theme.textPrimary, fontWeight: '600' }}>
                      {rep} 遍
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.label, { color: theme.textSecondary, marginTop: 16 }]}>播报倍速</Text>
            <View style={styles.pillRow}>
              {RATE_OPTIONS.map((rate) => {
                const active = prefs.rate === rate;
                return (
                  <Pressable
                    key={rate}
                    style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                    onPress={() => updatePrefs({ rate })}
                  >
                    <Text style={{ color: active ? theme.onAccent : theme.textPrimary, fontWeight: '600' }}>
                      {rate}x
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Pressable
              style={[styles.toggleRow, { backgroundColor: theme.sunken, marginTop: 16 }]}
              onPress={() => updatePrefs({ loop: !prefs.loop })}
            >
              <Text style={{ color: theme.textPrimary, fontWeight: '500' }}>列表循环播放</Text>
              <Text style={{ color: prefs.loop ? theme.accent : theme.textTertiary, fontWeight: '700' }}>
                {prefs.loop ? '已开启' : '已关闭'}
              </Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 播放列表弹窗 */}
      <Modal visible={listModalOpen} transparent animationType="slide" onRequestClose={() => setListModalOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setListModalOpen(false)}>
          <Pressable style={[styles.listSheet, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
              听读列表（{tracks.length} 词）
            </Text>
            <FlatList
              data={tracks}
              keyExtractor={(item) => item.word.id}
              renderItem={({ item, index }) => {
                const active = index === snapshot.index;
                return (
                  <Pressable
                    style={[styles.trackRow, { borderBottomColor: theme.divider }]}
                    onPress={() => {
                      engineRef.current?.jumpTo(index);
                      setListModalOpen(false);
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.accent : theme.textPrimary,
                        fontWeight: active ? '700' : '500',
                        fontSize: 15,
                      }}
                    >
                      {index + 1}. {item.word.spelling}
                    </Text>
                    <Text style={{ color: theme.textSecondary, fontSize: 12 }} numberOfLines={1}>
                      {item.zhText}
                    </Text>
                  </Pressable>
                );
              }}
            />
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: 12,
  },
  iconBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeGlyph: { fontSize: 22 },
  titleWrap: { alignItems: 'center' },
  topTitle: { fontSize: fontSize.title, fontWeight: '600' },
  timerBadge: { fontSize: 11, marginTop: 2 },
  timerIcon: { fontSize: 20 },
  centerStage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
  },
  bigWord: {
    fontSize: 40,
    fontWeight: '600',
    textAlign: 'center',
    letterSpacing: 0.4,
  },
  phoneticRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 14,
  },
  accentTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  phoneticText: { fontSize: 14 },
  meaningText: {
    marginTop: 22,
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.xl,
    paddingBottom: 16,
  },
  metaSpacer: { flex: 1 },
  counterText: { fontSize: 13 },
  metaRight: { flex: 1, alignItems: 'flex-end' },
  tuneBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bottomControls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingVertical: 18,
    paddingHorizontal: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  ctrlBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctrlIcon: { fontSize: 22 },
  playCircle: {
    width: 62,
    height: 62,
    borderRadius: 31,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playGlyph: { fontSize: 24 },
  sheetOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 20,
    paddingBottom: 32,
  },
  listSheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 20,
    maxHeight: '68%',
  },
  sheetTitle: { fontSize: 16, fontWeight: '700', marginBottom: 14 },
  label: { fontSize: 12, fontWeight: '600', marginBottom: 8 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  pill: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: radius.pill,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 14,
    borderRadius: radius.md,
  },
  trackRow: {
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
});
