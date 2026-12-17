/**
 * src/features/ext-walkman/WalkmanScreen.tsx
 * --------------------------------------------------------
 * 「单词听读 / 随身听」极简沉浸页（100% 跟随双主题，应用级 WalkmanService 驱动）：
 *   - 顶栏：← 返回（后台播放开时不中断） | 单词听读 + 定时倒计时 | ⏱ 定时关闭
 *   - 快捷模式栏：[只听英文 | 英文＋中文] + 独立 [拼写单词] 开关
 *   - 居中：大号单词 + 实时逐字母拼写高亮条 + 音标 + 可显隐中文释义（显隐不影响朗读语言）
 *   - 下部：1/N 进度 + 主动停止键 + 参数设置键（语言/拼写/自动下一词/后台播放/遍数/倍速/循环）
 *   - 底栏：列表（含今日任务/指定List/生词本切换） | ← | ▶/⏸ | → | 👁 显隐释义
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

import { walkmanService } from './WalkmanService';
import {
  type EnglishRepeat,
  type SleepMinutes,
  type WalkmanLanguageMode,
  type WalkmanPrefs,
  type WalkmanRate,
  type WalkmanSnapshot,
  type WalkmanSource,
  type WalkmanTrack,
} from './types';

const REPEAT_OPTIONS: readonly EnglishRepeat[] = [1, 2, 3];
const RATE_OPTIONS: readonly WalkmanRate[] = [0.75, 1, 1.25, 1.5];
const SLEEP_OPTIONS: readonly SleepMinutes[] = [0, 15, 30, 60];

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
  const appAccent = useAppStore((s) => s.settings.accent);

  const initialListId = firstParam(params.listId).trim();
  const initialSource: WalkmanSource =
    initialListId.length > 0 ? 'list' : toSource(firstParam(params.source));

  const [selectedSource, setSelectedSource] = useState<WalkmanSource>(initialSource);
  const [selectedListId, setSelectedListId] = useState<string | null>(
    initialListId.length > 0 ? initialListId : null
  );

  const [snapshot, setSnapshot] = useState<WalkmanSnapshot>(() => walkmanService.getSnapshot());
  const [prefs, setPrefs] = useState<WalkmanPrefs>(() => walkmanService.getPrefs());
  const [tracks, setTracks] = useState<readonly WalkmanTrack[]>(() => walkmanService.getTracks());
  const [loading, setLoading] = useState(true);
  const [showMeaning, setShowMeaning] = useState(true);

  const [timerModalOpen, setTimerModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [listModalOpen, setListModalOpen] = useState(false);

  const updatePrefs = useCallback((patch: Partial<WalkmanPrefs>) => {
    walkmanService.updatePrefs(patch);
  }, []);

  useEffect(() => {
    walkmanService.onScreenMount();
    const unsubSnap = walkmanService.subscribeSnapshot(setSnapshot);
    const unsubPrefs = walkmanService.subscribePrefs(setPrefs);
    const unsubTracks = walkmanService.subscribeTracks(setTracks);

    return () => {
      unsubSnap();
      unsubPrefs();
      unsubTracks();
      // 仅取消订阅与通知服务离开页面：后台播放开启时绝不销毁正在播放的队列！
      walkmanService.onScreenUnmount();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void walkmanService
      .openSource(selectedSource, selectedListId)
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedSource, selectedListId]);

  const currentTrack = snapshot.current ?? tracks[snapshot.index] ?? null;
  const word = currentTrack?.word ?? null;
  const effectiveAccent = prefs.accent || appAccent;
  const phonetic =
    effectiveAccent === 'uk'
      ? word?.phoneticUk ?? word?.phoneticUs ?? ''
      : word?.phoneticUs ?? word?.phoneticUk ?? '';

  const isPlaying = snapshot.status === 'playing';
  const isPaused = snapshot.status === 'paused';

  const handleBack = () => {
    // 后台播放开启时返回首页继续播放；关闭时暂停并保留位置（由 onScreenUnmount 统一处理）
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  const handleSelectSource = (nextSrc: WalkmanSource) => {
    setSelectedSource(nextSrc);
    if (nextSrc !== 'list') {
      setSelectedListId(null);
    } else if (initialListId) {
      setSelectedListId(initialListId);
    }
    setListModalOpen(false);
  };

  const phaseHint =
    snapshot.phase === 'en'
      ? '朗读英文'
      : snapshot.phase === 'spell'
        ? '逐字母拼写'
        : snapshot.phase === 'pause'
          ? '思考停顿'
          : snapshot.phase === 'zh'
            ? '中文释义'
            : isPaused
              ? '已暂停'
              : snapshot.status === 'finished'
                ? '本轮已完成'
                : '点击播放开始听读';

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      {/* 顶栏：← 返回 | 单词听读 | ⏱ 定时关闭 */}
      <View style={styles.topBar}>
        <Pressable style={styles.iconBtn} hitSlop={8} onPress={handleBack} accessibilityLabel="返回">
          <Text style={[styles.closeGlyph, { color: theme.textPrimary }]}>✕</Text>
        </Pressable>

        <View style={styles.titleWrap}>
          <Text style={[styles.topTitle, { color: theme.textPrimary }]} numberOfLines={1}>
            {snapshot.title || '单词听读'}
          </Text>
          <View style={styles.subtitleRow}>
            <Text style={[styles.subText, { color: theme.textSecondary }]}>{phaseHint}</Text>
            {isPlaying && prefs.backgroundEnabled && (
              <View style={[styles.bgBadge, { backgroundColor: theme.accentSoft }]}>
                <Text style={{ color: theme.accent, fontSize: 10, fontWeight: '700' }}>后台可播</Text>
              </View>
            )}
            {snapshot.sleepRemainingMs !== null && snapshot.sleepRemainingMs > 0 && (
              <Text style={[styles.timerBadge, { color: theme.accent }]}>
                ⏱ {formatRemaining(snapshot.sleepRemainingMs)}
              </Text>
            )}
          </View>
        </View>

        <Pressable style={styles.iconBtn} hitSlop={8} onPress={() => setTimerModalOpen(true)}>
          <Text style={[styles.timerIcon, { color: prefs.sleepMinutes > 0 ? theme.accent : theme.textPrimary }]}>
            ⏱
          </Text>
        </Pressable>
      </View>

      {/* 快捷模式栏：只听英文 / 英文＋中文 + 独立「拼写单词」开关 */}
      <View style={styles.quickModeBar}>
        <View style={[styles.langSegment, { backgroundColor: theme.sunken, borderColor: theme.cardBorder }]}>
          {(
            [
              { key: 'en', label: '只听英文' },
              { key: 'en_zh', label: '英文＋中文' },
            ] as readonly { key: WalkmanLanguageMode; label: string }[]
          ).map((item) => {
            const active = prefs.languageMode === item.key;
            return (
              <Pressable
                key={item.key}
                style={[styles.langSegBtn, active && { backgroundColor: theme.accent }]}
                onPress={() => updatePrefs({ languageMode: item.key })}
              >
                <Text
                  style={{
                    color: active ? theme.onAccent : theme.textSecondary,
                    fontSize: 12.5,
                    fontWeight: '700',
                  }}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Pressable
          style={[
            styles.spellPill,
            {
              backgroundColor: prefs.spellEnabled ? theme.accentSoft : theme.sunken,
              borderColor: prefs.spellEnabled ? theme.accent : theme.cardBorder,
            },
          ]}
          onPress={() => updatePrefs({ spellEnabled: !prefs.spellEnabled })}
        >
          <Text
            style={{
              color: prefs.spellEnabled ? theme.accent : theme.textSecondary,
              fontSize: 12.5,
              fontWeight: '700',
            }}
          >
            拼写单词 {prefs.spellEnabled ? '开' : '关'}
          </Text>
        </Pressable>
      </View>

      {/* 错误提示（语音包缺失/引擎无响应/来源已删等可操作提示） */}
      {snapshot.error ? (
        <View style={[styles.errorBanner, { backgroundColor: theme.semantic.pink.bg, borderColor: theme.semantic.pink.border }]}>
          <Text style={[styles.errorText, { color: theme.semantic.pink.fg }]}>{snapshot.error}</Text>
          <View style={styles.errorActions}>
            <Pressable
              style={[styles.errorBtn, { backgroundColor: theme.card }]}
              onPress={() => walkmanService.play()}
            >
              <Text style={{ color: theme.textPrimary, fontSize: 12, fontWeight: '600' }}>重试</Text>
            </Pressable>
            {prefs.languageMode === 'en_zh' && (
              <Pressable
                style={[styles.errorBtn, { backgroundColor: theme.card }]}
                onPress={() => {
                  updatePrefs({ languageMode: 'en' });
                  walkmanService.play();
                }}
              >
                <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>切至只听英文</Text>
              </Pressable>
            )}
          </View>
        </View>
      ) : null}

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

          {/* 拼写字母实时进度高亮 */}
          {prefs.spellEnabled && snapshot.spellLetters.length > 0 && (
            <View style={styles.spellRow}>
              {snapshot.spellLetters.map((ch, idx) => {
                const isCurrent = snapshot.phase === 'spell' && snapshot.spellLetterIndex === idx;
                const isPassed = snapshot.phase === 'spell' && snapshot.spellLetterIndex > idx;
                return (
                  <View
                    key={`${ch}_${idx}`}
                    style={[
                      styles.spellChip,
                      {
                        backgroundColor: isCurrent
                          ? theme.accent
                          : isPassed
                            ? theme.accentSoft
                            : theme.sunken,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: isCurrent
                          ? theme.onAccent
                          : isPassed
                            ? theme.accent
                            : theme.textSecondary,
                        fontSize: 13,
                        fontWeight: '700',
                      }}
                    >
                      {ch}
                    </Text>
                  </View>
                );
              })}
            </View>
          )}

          {phonetic.length > 0 && (
            <View style={styles.phoneticRow}>
              <View style={[styles.accentTag, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textSecondary, fontSize: 11 }}>
                  {effectiveAccent === 'uk' ? '英' : '美'}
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
          <Text style={{ color: theme.textSecondary }}>当前来源暂无可听读的单词</Text>
        </View>
      )}

      {/* 下部进度 + 参数键（仅保留底部播放/暂停键，不再显示多余停止按钮） */}
      <View style={styles.metaRow}>
        <View style={styles.metaLeft} />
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
            accessibilityLabel="听读参数"
          >
            <Text style={{ color: theme.textPrimary, fontSize: 17 }}>⚙</Text>
          </Pressable>
        </View>
      </View>

      {/* 底栏：列表 | ← | ▶/⏸ | → | 👁 */}
      <View style={[styles.bottomControls, { borderTopColor: theme.divider }]}>
        <Pressable style={styles.ctrlBtn} onPress={() => setListModalOpen(true)} accessibilityLabel="听读列表">
          <Text style={[styles.ctrlIcon, { color: theme.textPrimary }]}>☰</Text>
        </Pressable>

        <Pressable style={styles.ctrlBtn} onPress={() => walkmanService.prev()} accessibilityLabel="上一个单词">
          <Text style={[styles.ctrlIcon, { color: theme.textPrimary }]}>←</Text>
        </Pressable>

        <Pressable
          style={[styles.playCircle, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
          onPress={() => {
            if (isPlaying) walkmanService.pause();
            else walkmanService.play();
          }}
          onLongPress={() => walkmanService.stop()}
          accessibilityLabel={isPlaying ? '暂停播放' : '开始播放'}
        >
          <LineIcon
            name={isPlaying ? 'pause' : 'play'}
            size={24}
            color={theme.textPrimary}
            filled
          />
        </Pressable>

        <Pressable style={styles.ctrlBtn} onPress={() => walkmanService.next()} accessibilityLabel="下一个单词">
          <Text style={[styles.ctrlIcon, { color: theme.textPrimary }]}>→</Text>
        </Pressable>

        <Pressable style={styles.ctrlBtn} onPress={() => setShowMeaning((v) => !v)} accessibilityLabel="显隐释义">
          <Text style={[styles.ctrlIcon, { color: showMeaning ? theme.textPrimary : theme.textTertiary }]}>
            👁
          </Text>
        </Pressable>
      </View>

      {/* 定时关闭弹窗 */}
      <Modal visible={timerModalOpen} transparent animationType="fade" onRequestClose={() => setTimerModalOpen(false)}>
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
      <Modal visible={settingsModalOpen} transparent animationType="fade" onRequestClose={() => setSettingsModalOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setSettingsModalOpen(false)}>
          <Pressable style={[styles.sheetCard, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <ScrollView showsVerticalScrollIndicator={false} style={{ maxHeight: 520 }}>
              <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>听读参数</Text>

              <Text style={[styles.label, { color: theme.textSecondary }]}>播报语言（下个词生效）</Text>
              <View style={styles.pillRow}>
                {(
                  [
                    { key: 'en', label: '只听英文' },
                    { key: 'en_zh', label: '英文＋中文' },
                  ] as readonly { key: WalkmanLanguageMode; label: string }[]
                ).map((item) => {
                  const active = prefs.languageMode === item.key;
                  return (
                    <Pressable
                      key={item.key}
                      style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                      onPress={() => updatePrefs({ languageMode: item.key })}
                    >
                      <Text style={{ color: active ? theme.onAccent : theme.textPrimary, fontWeight: '600' }}>
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={[styles.label, { color: theme.textSecondary, marginTop: 14 }]}>英文朗读遍数</Text>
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

              <Text style={[styles.label, { color: theme.textSecondary, marginTop: 14 }]}>英美口音</Text>
              <View style={styles.pillRow}>
                {(
                  [
                    { key: 'us', label: '美音 (en-US)' },
                    { key: 'uk', label: '英音 (en-GB)' },
                  ] as const
                ).map((item) => {
                  const active = prefs.accent === item.key;
                  return (
                    <Pressable
                      key={item.key}
                      style={[styles.pill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                      onPress={() => updatePrefs({ accent: item.key })}
                    >
                      <Text style={{ color: active ? theme.onAccent : theme.textPrimary, fontWeight: '600' }}>
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={[styles.label, { color: theme.textSecondary, marginTop: 14 }]}>播报倍速</Text>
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

              <View style={{ gap: 10, marginTop: 16 }}>
                <Pressable
                  style={[styles.toggleRow, { backgroundColor: theme.sunken }]}
                  onPress={() => updatePrefs({ spellEnabled: !prefs.spellEnabled })}
                >
                  <View>
                    <Text style={{ color: theme.textPrimary, fontWeight: '600' }}>拼写单词</Text>
                    <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                      英文读完后逐个字母拼读一遍
                    </Text>
                  </View>
                  <Text style={{ color: prefs.spellEnabled ? theme.accent : theme.textTertiary, fontWeight: '700' }}>
                    {prefs.spellEnabled ? '已开启' : '已关闭'}
                  </Text>
                </Pressable>

                <Pressable
                  style={[styles.toggleRow, { backgroundColor: theme.sunken }]}
                  onPress={() => updatePrefs({ autoAdvance: !prefs.autoAdvance })}
                >
                  <View>
                    <Text style={{ color: theme.textPrimary, fontWeight: '600' }}>自动播放下一词</Text>
                    <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                      关闭时播完当前词后停在原词
                    </Text>
                  </View>
                  <Text style={{ color: prefs.autoAdvance ? theme.accent : theme.textTertiary, fontWeight: '700' }}>
                    {prefs.autoAdvance ? '已开启' : '已关闭'}
                  </Text>
                </Pressable>

                <Pressable
                  style={[styles.toggleRow, { backgroundColor: theme.sunken }]}
                  onPress={() => updatePrefs({ loop: !prefs.loop })}
                >
                  <View>
                    <Text style={{ color: theme.textPrimary, fontWeight: '600' }}>列表循环播放</Text>
                    <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                      仅在自动播放开启时控制末词是否回第一词
                    </Text>
                  </View>
                  <Text style={{ color: prefs.loop ? theme.accent : theme.textTertiary, fontWeight: '700' }}>
                    {prefs.loop ? '已开启' : '已关闭'}
                  </Text>
                </Pressable>

                <Pressable
                  style={[styles.toggleRow, { backgroundColor: theme.sunken }]}
                  onPress={() => updatePrefs({ backgroundEnabled: !prefs.backgroundEnabled })}
                >
                  <View>
                    <Text style={{ color: theme.textPrimary, fontWeight: '600' }}>后台播放</Text>
                    <Text style={{ color: theme.textTertiary, fontSize: 11, marginTop: 2 }}>
                      开启后切页面或锁屏继续播报，关闭时离开即暂停
                    </Text>
                  </View>
                  <Text style={{ color: prefs.backgroundEnabled ? theme.accent : theme.textTertiary, fontWeight: '700' }}>
                    {prefs.backgroundEnabled ? '已开启' : '已关闭'}
                  </Text>
                </Pressable>

                {(isPlaying || isPaused) && (
                  <Pressable
                    style={[styles.toggleRow, { backgroundColor: theme.semantic.pink.bg }]}
                    onPress={() => {
                      walkmanService.stop();
                      setSettingsModalOpen(false);
                    }}
                  >
                    <View>
                      <Text style={{ color: theme.semantic.pink.fg, fontWeight: '600' }}>结束后台播报</Text>
                      <Text style={{ color: theme.textSecondary, fontSize: 11, marginTop: 2 }}>
                        释放后台服务并关闭通知栏媒体卡片（也可长按底部暂停键）
                      </Text>
                    </View>
                  </Pressable>
                )}
              </View>
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 播放列表与来源切换弹窗 */}
      <Modal visible={listModalOpen} transparent animationType="fade" onRequestClose={() => setListModalOpen(false)}>
        <Pressable style={styles.sheetOverlay} onPress={() => setListModalOpen(false)}>
          <Pressable style={[styles.listSheet, { backgroundColor: theme.card }]} onPress={() => undefined}>
            <Text style={[styles.sheetTitle, { color: theme.textPrimary }]}>
              听读列表（{tracks.length} 词）
            </Text>
            <View style={[styles.pillRow, { marginBottom: 12 }]}>
              {(
                [
                  { key: 'today' as const, label: '今日任务' },
                  ...(initialListId ? [{ key: 'list' as const, label: '当前单元' }] : []),
                  { key: 'notebook' as const, label: '生词本' },
                ]
              ).map((item) => {
                const active = selectedSource === item.key;
                return (
                  <Pressable
                    key={item.key}
                    style={[styles.sourcePill, { backgroundColor: active ? theme.accent : theme.sunken }]}
                    onPress={() => handleSelectSource(item.key)}
                  >
                    <Text style={{ color: active ? theme.onAccent : theme.textPrimary, fontSize: 12, fontWeight: '600' }}>
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <FlatList
              data={tracks}
              keyExtractor={(item) => item.word.id}
              renderItem={({ item, index }) => {
                const active = index === snapshot.index;
                return (
                  <Pressable
                    style={[styles.trackRow, { borderBottomColor: theme.divider }]}
                    onPress={() => {
                      walkmanService.jumpTo(index);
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
                      {item.zhText || '（无中文释义）'}
                    </Text>
                  </Pressable>
                );
              }}
            />
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: 10,
  },
  iconBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeGlyph: { fontSize: 22 },
  titleWrap: { flex: 1, alignItems: 'center', paddingHorizontal: 8 },
  topTitle: { fontSize: fontSize.title, fontWeight: '600' },
  subtitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  subText: { fontSize: 11.5 },
  bgBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radius.pill,
  },
  timerBadge: { fontSize: 11, fontWeight: '600' },
  timerIcon: { fontSize: 20 },
  quickModeBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: spacing.lg,
    paddingVertical: 6,
  },
  langSegment: {
    flexDirection: 'row',
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 3,
  },
  langSegBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
  },
  spellPill: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  errorBanner: {
    marginHorizontal: spacing.lg,
    marginTop: 6,
    padding: 12,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  errorText: { fontSize: 12.5, lineHeight: 18 },
  errorActions: { flexDirection: 'row', gap: 8 },
  errorBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
  },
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
  spellRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 6,
    marginTop: 14,
  },
  spellChip: {
    minWidth: 26,
    height: 28,
    paddingHorizontal: 6,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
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
  metaLeft: { flex: 1, alignItems: 'flex-start' },
  stopPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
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
    maxHeight: '72%',
  },
  sheetTitle: { fontSize: 16, fontWeight: '700', marginBottom: 14 },
  label: { fontSize: 12, fontWeight: '600', marginBottom: 8 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  pill: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: radius.pill,
  },
  sourcePill: {
    paddingHorizontal: 13,
    paddingVertical: 7,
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
