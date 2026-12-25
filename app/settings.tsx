/**
 * app/settings.tsx
 * --------------------------------------------------------
 * Parro V3.2 设置页（§1.4 全 App 唯一自定义主题色入口 + 学习 / AI 与 Skill / 云同步）：
 *   - 外观卡片（卡片高度恒定，自定义取色器以浮层三胶囊在色点行上方弹出，不撑高卡片）：
 *       · 6 款内置马卡龙预设圆点 + (＋) 浮层三胶囊取色器（色相滑杆 / 粉质柔和度 / #HEX 直填）
 *       · 实时预览卡（展示当前主题的 Today 顶栏 + [List 1][»] + 完成打卡按钮）
 *       · 外观模式 Segmented（浅色 | 深色 | 跟随系统）
 *   - 学习设置 / AI 与 Skill / 同步配置 / 关于 Parro V3
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Dimensions,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService, KEY_TAP_STYLE_OPTIONS } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import { UserCenterSection } from '@core/components/UserCenterSection';
import {
  getWordBookById,
  getWordsByIds,
  listStudyListsByBook,
} from '@core/database/repositories';
import {
  exportFullPersonalBackupJson,
  importFullPersonalBackupJson,
} from '@core/database/userCenterRepository';
import { TARGET_VOCAB_PRESETS, useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { useAppUpdateStore } from '@core/update/UpdateService';
import {
  THEME_PRESETS,
  floatingShadow,
  hexToHsl,
  hslToHex,
  macaronSwatchFromHue,
  normalizeHex,
  radius,
  spacing,
  type FontScaleMode,
  type ThemeMode,
  type ThemeSoftness,
} from '@core/theme/theme';
import { Card, Segmented, hapticKeyTap, hapticSelection, parroAlert, usePortal } from '@core/ui';
import { AiCoachSettingsSection } from '@features/ext-ai-coach/AiCoachSettingsSection';
import { ensureAiCoachSettingsLoaded, invalidateAiClientCache, useAiCoachSettingsStore } from '@features/ext-ai-coach/aiSettings';
import { BotWebhookSettingsSection } from '@features/ext-quiz-center/BotWebhookSettingsSection';
import { useQuizPrefsStore } from '@features/ext-quiz-spelling/quizPrefs';
import { useSyncSettingsStore } from '@features/ext-sync-settings/syncStore';
import { SyncSettingsSection } from '@features/ext-sync-settings/SyncSettingsSection';

const SOFTNESS_LABELS: Record<ThemeSoftness, string> = {
  soft: '粉柔',
  mid: '标准',
  vivid: '清透',
};

const FONT_LABELS: Record<FontScaleMode, string> = {
  small: '偏小',
  normal: '标准',
  large: '偏大',
};

const HUE_STOPS = [0, 30, 60, 120, 165, 208, 250, 290, 330, 355] as const;

// ==========================================================
// 浮层三胶囊取色器（§1.4：在色点行上方脱离文档流弹出，卡片高度 0 变化）
// ==========================================================

function HueSliderCapsule({
  hue,
  softness,
  onChangeHue,
}: {
  hue: number;
  softness: ThemeSoftness;
  onChangeHue: (h: number) => void;
}) {
  const theme = useAppTheme();
  const trackWRef = useRef(150);
  const ratio = ((hue % 360) + 360) % 360 / 360;

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (evt) => {
          const w = Math.max(1, trackWRef.current);
          const r = Math.min(1, Math.max(0, evt.nativeEvent.locationX / w));
          onChangeHue(Math.round(r * 359));
        },
        onPanResponderMove: (evt) => {
          const w = Math.max(1, trackWRef.current);
          const r = Math.min(1, Math.max(0, evt.nativeEvent.locationX / w));
          onChangeHue(Math.round(r * 359));
        },
      }),
    [onChangeHue]
  );

  return (
    <View
      style={[
        styles.floatCapsule,
        floatingShadow(theme),
        { backgroundColor: theme.card, borderColor: theme.cardBorder },
      ]}
    >
      <Text style={{ color: theme.textSecondary, fontSize: 12, fontWeight: '600' }}>色相</Text>
      <View
        style={styles.hueTrackTouch}
        onLayout={(e) => {
          if (e.nativeEvent.layout.width > 20) trackWRef.current = e.nativeEvent.layout.width;
        }}
        {...pan.panHandlers}
      >
        <View style={styles.hueRibbon}>
          {HUE_STOPS.map((stop) => (
            <View
              key={stop}
              style={{ flex: 1, height: '100%', backgroundColor: macaronSwatchFromHue(stop, softness) }}
            />
          ))}
        </View>
        <View
          pointerEvents="none"
          style={[
            styles.hueThumb,
            {
              left: `${ratio * 100}%`,
              backgroundColor: macaronSwatchFromHue(hue, softness),
              borderColor: theme.accent,
            },
          ]}
        />
      </View>
    </View>
  );
}

export default function ParroSettingsScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const routeParams = useLocalSearchParams<{ expand?: string }>();
  const portal = usePortal();

  const settings = useAppStore((s) => s.settings);
  const totalWordCount = useAppStore((s) => s.totalWordCount);
  const setThemeMode = useAppStore((s) => s.setThemeMode);
  const setThemeSeed = useAppStore((s) => s.setThemeSeed);
  const setFontScale = useAppStore((s) => s.setFontScale);
  const setAccent = useAppStore((s) => s.setAccent);
  const setTargetVocabGoal = useAppStore((s) => s.setTargetVocabGoal);
  const setReminder = useAppStore((s) => s.setReminder);
  const setReminderTimes = useAppStore((s) => s.setReminderTimes);
  const resetAllCustomMeanings = useUserContentStore((s) => s.resetAllCustomMeanings);
  const customCount = Object.keys(useUserContentStore((s) => s.customMeanings)).length;

  const keyTapSound = useQuizPrefsStore((s) => s.keyTapSound);
  const setKeyTapSound = useQuizPrefsStore((s) => s.setKeyTapSound);
  const keyTapStyle = useQuizPrefsStore((s) => s.keyTapStyle);
  const setKeyTapStyle = useQuizPrefsStore((s) => s.setKeyTapStyle);
  const hapticFeedback = useQuizPrefsStore((s) => s.hapticFeedback);
  const setHapticFeedback = useQuizPrefsStore((s) => s.setHapticFeedback);
  const hydrateQuizPrefs = useQuizPrefsStore((s) => s.hydrate);

  useEffect(() => {
    void hydrateQuizPrefs();
  }, [hydrateQuizPrefs]);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [hexDraft, setHexDraft] = useState(settings.themeSeed.hex);
  const [aiExpanded, setAiExpanded] = useState(false);
  const [botExpanded, setBotExpanded] = useState(routeParams.expand === 'bot');
  const [skillExpanded, setSkillExpanded] = useState(false);
  const [syncExpanded, setSyncExpanded] = useState(routeParams.expand === 'sync');
  const [userCenterExpanded, setUserCenterExpanded] = useState(false);

  useEffect(() => {
    if (routeParams.expand === 'sync') {
      setSyncExpanded(true);
    } else if (routeParams.expand === 'bot') {
      setBotExpanded(true);
    }
  }, [routeParams.expand]);
  const [editingTimeIdx, setEditingTimeIdx] = useState<number | null>(null);
  const [editHour, setEditHour] = useState(21);
  const [editMinute, setEditMinute] = useState(0);

  // 当前词书有道发音离线缓存状态
  const [activeBookTitle, setActiveBookTitle] = useState('');
  const [activeBookSpellings, setActiveBookSpellings] = useState<string[]>([]);
  const [cachedPronCount, setCachedPronCount] = useState(0);
  const [prefetchRunning, setPrefetchRunning] = useState(false);
  const [prefetchDone, setPrefetchDone] = useState(0);
  const [prefetchTotal, setPrefetchTotal] = useState(0);
  const prefetchSignalRef = useRef<{ cancelled: boolean }>({ cancelled: false });

  useEffect(() => {
    let alive = true;
    void (async () => {
      if (!settings.activeBookId) {
        if (alive) {
          setActiveBookTitle('');
          setActiveBookSpellings([]);
          setCachedPronCount(0);
        }
        return;
      }
      try {
        const [book, lists] = await Promise.all([
          getWordBookById(settings.activeBookId),
          listStudyListsByBook(settings.activeBookId),
        ]);
        const wordIdSet = new Set<string>();
        for (const l of lists) {
          for (const id of l.wordIds) wordIdSet.add(id);
        }
        const ids = Array.from(wordIdSet);
        const words = ids.length > 0 ? await getWordsByIds(ids) : [];
        const spellings = words.map((w) => w.spelling);
        const cached = await audioService.countCachedWords(spellings, settings.accent);
        if (alive) {
          setActiveBookTitle(book?.title ?? '当前词书');
          setActiveBookSpellings(spellings);
          setCachedPronCount(cached);
        }
      } catch {
        // 忽略统计异常
      }
    })();
    return () => {
      alive = false;
    };
  }, [settings.accent, settings.activeBookId]);

  useEffect(() => {
    return () => {
      prefetchSignalRef.current.cancelled = true;
    };
  }, []);

  const currentAppVersion = useAppUpdateStore((s) => s.currentVersion);
  const hasAppUpdate = useAppUpdateStore((s) => s.hasUpdate);
  const latestRelease = useAppUpdateStore((s) => s.latestRelease);
  const checkingUpdate = useAppUpdateStore((s) => s.checking);
  const updateStatusMsg = useAppUpdateStore((s) => s.statusMessage);
  const checkForUpdates = useAppUpdateStore((s) => s.checkForUpdates);
  const openUpdateModal = useAppUpdateStore((s) => s.openModal);

  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const [backupHint, setBackupHint] = useState<string | null>(null);

  const handleExportLocalBackup = async () => {
    hapticSelection();
    setBackupBusy('export');
    setBackupHint(null);
    try {
      const { json, counts } = await exportFullPersonalBackupJson();
      const dateStr = new Date().toISOString().slice(0, 10);
      const fileName = `parro-backup-${dateStr}.parro.json`;
      if (Platform.OS === 'web' && typeof document !== 'undefined') {
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } else {
        const file = new File(Paths.cache, fileName);
        if (file.exists) file.delete();
        await file.write(json);
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(file.uri, {
            mimeType: 'application/json',
            dialogTitle: '保存 Parro 全量个人备份',
          });
        }
      }
      setBackupHint(
        `已导出全量备份（${counts.progress} 条学习进度 · ${counts.books} 本词书 · ${counts.kv} 项配置）`
      );
    } catch (err: unknown) {
      setBackupHint(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBackupBusy(null);
    }
  };

  const handleImportLocalBackup = async () => {
    hapticSelection();
    setBackupBusy('import');
    setBackupHint(null);
    try {
      let rawText: string | null = null;
      if (Platform.OS === 'web' && typeof document !== 'undefined') {
        rawText = await new Promise<string | null>((resolve) => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.json,.parro.json,application/json';
          input.onchange = async () => {
            const f = input.files?.[0];
            if (!f) {
              resolve(null);
              return;
            }
            resolve(await f.text());
          };
          input.click();
        });
      } else {
        const picked = await DocumentPicker.getDocumentAsync({
          type: ['application/json', '*/*'],
          multiple: false,
          copyToCacheDirectory: true,
        });
        if (!picked.canceled && picked.assets[0]) {
          rawText = await new File(picked.assets[0].uri).text();
        }
      }
      if (!rawText) {
        setBackupBusy(null);
        return;
      }
      const counts = await importFullPersonalBackupJson(rawText);
      invalidateAiClientCache();
      useAiCoachSettingsStore.setState({ loaded: false });
      await Promise.all([
        ensureAiCoachSettingsLoaded(),
        useSyncSettingsStore.getState().hydrate(true),
      ]);
      await useUserContentStore.getState().hydrate();
      useAppStore.getState().bumpPlanRevision();
      await useAppStore.getState().refreshToday();
      setBackupHint(
        `已恢复备份（${counts.progress} 条学习进度 · ${counts.books} 本词书 · ${counts.kv} 项配置）`
      );
    } catch (err: unknown) {
      setBackupHint(`恢复失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBackupBusy(null);
    }
  };

  const handleToggleOfflinePronDownload = async () => {
    hapticSelection();
    if (prefetchRunning) {
      prefetchSignalRef.current.cancelled = true;
      setPrefetchRunning(false);
      return;
    }
    if (activeBookSpellings.length === 0) {
      parroAlert('暂无可缓存词书', '请先在「词书计划」中选择一本在学词书。');
      return;
    }
    const signal = { cancelled: false };
    prefetchSignalRef.current = signal;
    setPrefetchRunning(true);
    // 断点续传：直接从本地已缓存数继续，绝不跳回 0 重头开始
    const initialCached = Math.min(cachedPronCount, activeBookSpellings.length);
    setPrefetchDone(initialCached);
    setPrefetchTotal(activeBookSpellings.length);
    try {
      const res = await audioService.prefetchWordsWithProgress(
        activeBookSpellings,
        settings.accent,
        {
          concurrency: 3,
          signal,
          onProgress: (done, total, cached) => {
            setPrefetchDone(done);
            setPrefetchTotal(total);
            setCachedPronCount((prev) => Math.max(prev, cached));
          },
        }
      );
      if (!signal.cancelled) {
        setCachedPronCount(res.cachedCount);
      }
    } finally {
      setPrefetchRunning(false);
    }
  };

  const swatchRowRef = useRef<any>(null);
  const [anchorY, setAnchorY] = useState(140);

  const currentHue = useMemo(() => hexToHsl(settings.themeSeed.hex).h, [settings.themeSeed.hex]);

  const closePicker = () => {
    setPickerOpen(false);
    portal.unmount('parro_color_picker');
  };

  const applyHueAndSoftness = (nextHue: number, nextSoftness: ThemeSoftness) => {
    const nextHex = hslToHex(nextHue, nextSoftness === 'soft' ? 40 : nextSoftness === 'vivid' ? 66 : 54, 80);
    setHexDraft(nextHex);
    setThemeSeed({ hex: nextHex, softness: nextSoftness });
  };

  const applyHexInput = (raw: string) => {
    setHexDraft(raw);
    const norm = normalizeHex(raw);
    if (norm) {
      setThemeSeed({ hex: norm, softness: settings.themeSeed.softness });
    }
  };

  // 将浮层三胶囊取色器挂载到顶层 Portal，保证外观卡片高度 0 变化（§1.4）
  React.useEffect(() => {
    if (!pickerOpen) {
      portal.unmount('parro_color_picker');
      return;
    }
    const screen = Dimensions.get('window');
    const bottomFromScreen = Math.max(180, screen.height - anchorY + 10);

    portal.mount(
      'parro_color_picker',
      <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
        <Pressable style={StyleSheet.absoluteFill} onPress={closePicker} />
        <View style={[styles.pickerOverlay, { bottom: bottomFromScreen }]} pointerEvents="box-none">
          {/* 胶囊 ①：色相滑杆 */}
          <HueSliderCapsule
            hue={currentHue}
            softness={settings.themeSeed.softness}
            onChangeHue={(h) => applyHueAndSoftness(h, settings.themeSeed.softness)}
          />

          {/* 胶囊 ② + ③：粉质柔和度 + #HEX 色号直填 */}
          <View style={styles.pickerBottomCapsules}>
            <View
              style={[
                styles.floatCapsule,
                floatingShadow(theme),
                { backgroundColor: theme.card, borderColor: theme.cardBorder, gap: 4, paddingHorizontal: 6 },
              ]}
            >
              {(['soft', 'mid', 'vivid'] as const).map((level) => {
                const active = settings.themeSeed.softness === level;
                return (
                  <Pressable
                    key={level}
                    hitSlop={4}
                    style={[
                      styles.softChip,
                      active && { backgroundColor: theme.mint },
                    ]}
                    onPress={() => {
                      hapticSelection();
                      applyHueAndSoftness(currentHue, level);
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.onMint : theme.textSecondary,
                        fontSize: 12,
                        fontWeight: active ? '700' : '500',
                      }}
                    >
                      {SOFTNESS_LABELS[level]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View
              style={[
                styles.floatCapsule,
                floatingShadow(theme),
                { backgroundColor: theme.card, borderColor: theme.cardBorder, width: 112 },
              ]}
            >
              <TextInput
                value={hexDraft}
                onChangeText={applyHexInput}
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={7}
                placeholder="#A8CFF0"
                placeholderTextColor={theme.textTertiary}
                style={[styles.hexInput, { color: theme.textPrimary }]}
              />
              <LineIcon name="edit-3" size={13} color={theme.accent} />
            </View>
          </View>
        </View>
      </View>
    );
    return () => {
      portal.unmount('parro_color_picker');
    };
  }, [anchorY, currentHue, hexDraft, pickerOpen, portal, settings.themeSeed, theme]);

  const openColorPicker = () => {
    hapticSelection();
    if (pickerOpen) {
      closePicker();
      return;
    }
    setHexDraft(settings.themeSeed.hex);
    swatchRowRef.current?.measureInWindow((_x: number, y: number) => {
      setAnchorY(y);
      setPickerOpen(true);
    });
  };

  const handleResetMeanings = () => {
    if (customCount === 0) {
      parroAlert('无需还原', '当前没有自定义修改过的释义。');
      return;
    }
    parroAlert('一键还原导入释义', `确定清空已自定义的 ${customCount} 条释义吗？`, [
      { text: '取消', style: 'cancel' },
      { text: '确定还原', style: 'destructive', onPress: () => void resetAllCustomMeanings() },
    ]);
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Pressable
          hitSlop={8}
          style={styles.backBtn}
          onPress={() => {
            closePicker();
            if (router.canGoBack()) router.back();
            else router.replace('/(tabs)/profile');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: theme.textPrimary }]}>设置</Text>
        <View style={styles.backBtn} />
      </View>

      <ScrollView
        contentContainerStyle={styles.body}
        showsVerticalScrollIndicator={false}
        onScrollBeginDrag={closePicker}
      >
        {/* ================= 外观卡片（全 App 唯一主题色入口，高度恒定） ================= */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>外观</Text>
        <Card style={styles.appearanceCard}>
          <View style={styles.appearanceHead}>
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>主题色</Text>
            <Text style={{ color: theme.textSecondary, fontSize: 12 }}>
              {THEME_PRESETS.find(
                (p) => p.seed.hex.toUpperCase() === settings.themeSeed.hex.toUpperCase()
              )?.name ?? settings.themeSeed.hex}
            </Text>
          </View>

          {/* 6 款马卡龙预设圆点 + (＋) 浮层取色触发器 */}
          <View ref={swatchRowRef} collapsable={false} style={styles.swatchRow}>
            {THEME_PRESETS.map((preset) => {
              const active =
                preset.seed.hex.toUpperCase() === settings.themeSeed.hex.toUpperCase() &&
                preset.seed.softness === settings.themeSeed.softness;
              return (
                <Pressable
                  key={preset.id}
                  hitSlop={4}
                  style={styles.swatchItem}
                  onPress={() => {
                    hapticSelection();
                    setHexDraft(preset.seed.hex);
                    setThemeSeed(preset.seed);
                  }}
                >
                  <View
                    style={[
                      styles.swatchDot,
                      {
                        backgroundColor: preset.seed.hex,
                        borderColor: active ? theme.accent : theme.cardBorder,
                        borderWidth: active ? 2.5 : 1,
                      },
                    ]}
                  >
                    {active ? <LineIcon name="check" size={13} color={theme.onMint} /> : null}
                  </View>
                  <Text
                    style={{
                      color: active ? theme.textPrimary : theme.textSecondary,
                      fontSize: 11,
                      fontWeight: active ? '700' : '500',
                    }}
                  >
                    {preset.shortName}
                  </Text>
                </Pressable>
              );
            })}

            <Pressable hitSlop={4} style={styles.swatchItem} onPress={openColorPicker}>
              <View
                style={[
                  styles.swatchDot,
                  {
                    backgroundColor: pickerOpen ? theme.mint : theme.sunken,
                    borderColor: pickerOpen ? theme.accent : theme.cardBorder,
                    borderWidth: 1,
                  },
                ]}
              >
                <LineIcon
                  name={pickerOpen ? 'x' : 'plus'}
                  size={15}
                  color={pickerOpen ? theme.onMint : theme.textPrimary}
                />
              </View>
              <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '500' }}>
                自定
              </Text>
            </Pressable>
          </View>

          {/* 实时预览卡（§1.4） */}
          <View
            style={[
              styles.previewBox,
              { backgroundColor: theme.bg, borderColor: theme.cardBorder },
            ]}
          >
            <View style={styles.previewRow}>
              <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '800' }}>
                Today · <Text style={{ color: theme.accent }}>38/60</Text>
              </Text>
              <View style={[styles.previewMiniPill, { backgroundColor: theme.sunken }]}>
                <Text style={{ color: theme.textSecondary, fontSize: 11, fontWeight: '600' }}>
                  12月9日 ⌄
                </Text>
              </View>
            </View>
            <View style={styles.previewRow}>
              <View style={{ flexDirection: 'row', gap: 6 }}>
                <View
                  style={[
                    styles.previewMiniPill,
                    { backgroundColor: theme.card, borderColor: theme.cardBorder, borderWidth: 1 },
                  ]}
                >
                  <Text style={{ color: theme.textPrimary, fontSize: 11, fontWeight: '700' }}>
                    List 1
                  </Text>
                </View>
                <View
                  style={[
                    styles.previewMiniPill,
                    { backgroundColor: theme.card, borderColor: theme.cardBorder, borderWidth: 1 },
                  ]}
                >
                  <LineIcon name="chevrons-right" size={12} color={theme.textSecondary} />
                </View>
              </View>
              <View style={[styles.previewCta, { backgroundColor: theme.mint }]}>
                <Text style={{ color: theme.onMint, fontSize: 11, fontWeight: '700' }}>
                  完成打卡
                </Text>
              </View>
            </View>
          </View>

          {/* 外观模式 Segmented */}
          <View style={styles.modeRow}>
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>外观模式</Text>
            <Segmented<ThemeMode>
              value={settings.themeMode}
              onChange={setThemeMode}
              options={[
                { value: 'light', label: '浅色' },
                { value: 'dark', label: '深色' },
                { value: 'system', label: '系统' },
              ]}
              style={{ width: 174 }}
            />
          </View>
        </Card>

        {/* ================= 学习设置 ================= */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>学习</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <View
            style={[
              styles.row,
              {
                borderBottomColor: theme.divider,
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 10,
              },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>大目标词汇量</Text>
              <Text style={{ color: theme.accent, fontSize: 13, fontWeight: '700' }}>
                {settings.targetVocabGoal.label} · {settings.targetVocabGoal.count} 词
              </Text>
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {TARGET_VOCAB_PRESETS.map((preset) => {
                const active =
                  preset.label === settings.targetVocabGoal.label &&
                  preset.count === settings.targetVocabGoal.count;
                return (
                  <Pressable
                    key={preset.label}
                    onPress={() => {
                      hapticSelection();
                      setTargetVocabGoal(preset);
                    }}
                    style={[
                      {
                        paddingHorizontal: 12,
                        paddingVertical: 6,
                        borderRadius: radius.pill,
                        backgroundColor: active ? theme.mint : theme.sunken,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: active ? theme.accent : theme.cardBorder,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.onMint : theme.textSecondary,
                        fontSize: 12,
                        fontWeight: active ? '700' : '600',
                      }}
                    >
                      {preset.label} {preset.count}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => {
              hapticSelection();
              setAccent(settings.accent === 'us' ? 'uk' : 'us');
            }}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>默认发音口音</Text>
            <Text style={{ color: theme.accent, fontSize: 13, fontWeight: '600' }}>
              {settings.accent === 'us' ? '美音 (US)' : '英音 (UK)'}
            </Text>
          </Pressable>

          {/* 一键离线缓存当前词书有道发音（支持进度条与暂停/继续，永久落盘） */}
          <View
            style={[
              styles.row,
              {
                borderBottomColor: theme.divider,
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 8,
              },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>
                  离线缓存有道发音（{settings.accent === 'us' ? '美音' : '英音'}）
                </Text>
                <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                  {activeBookSpellings.length > 0
                    ? `${activeBookTitle} · ${
                        prefetchRunning
                          ? `正在缓存 ${prefetchDone} / ${prefetchTotal} 词`
                          : Platform.OS === 'web'
                            ? `共 ${activeBookSpellings.length} 词（网页端走浏览器实时缓存，手机 APK 支持整书永久离线落盘）`
                            : `已缓存 ${cachedPronCount} / ${activeBookSpellings.length} 词（进入今日背词也会自动缓存当天 List）`
                      }`
                    : '选择在学词书后可一键下载离线发音'}
                </Text>
              </View>
              <Pressable
                hitSlop={6}
                onPress={() => void handleToggleOfflinePronDownload()}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 999,
                  backgroundColor: prefetchRunning
                    ? theme.semantic.peach.bg
                    : activeBookSpellings.length > 0 && cachedPronCount >= activeBookSpellings.length
                      ? theme.semantic.mintGreen.bg
                      : theme.mint,
                }}
              >
                <Text
                  style={{
                    color: prefetchRunning
                      ? theme.semantic.peach.fg
                      : activeBookSpellings.length > 0 && cachedPronCount >= activeBookSpellings.length
                        ? theme.semantic.mintGreen.fg
                        : theme.onMint,
                    fontSize: 12,
                    fontWeight: '700',
                  }}
                >
                  {prefetchRunning
                    ? '暂停'
                    : activeBookSpellings.length > 0 && cachedPronCount >= activeBookSpellings.length
                      ? '已全部缓存'
                      : cachedPronCount > 0
                        ? '继续缓存'
                        : '一键缓存'}
                </Text>
              </Pressable>
            </View>
            {(prefetchRunning || (activeBookSpellings.length > 0 && cachedPronCount > 0)) && (
              <View
                style={{
                  height: 5,
                  borderRadius: 999,
                  backgroundColor: theme.sunken,
                  overflow: 'hidden',
                }}
              >
                <View
                  style={{
                    height: '100%',
                    borderRadius: 999,
                    backgroundColor: theme.accent,
                    width: `${Math.min(
                      100,
                      Math.round(
                        ((prefetchRunning ? prefetchDone : cachedPronCount) /
                          Math.max(1, prefetchRunning ? prefetchTotal : activeBookSpellings.length)) *
                          100
                      )
                    )}%`,
                  }}
                />
              </View>
            )}
          </View>

          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => {
              hapticSelection();
              const order: FontScaleMode[] = ['small', 'normal', 'large'];
              setFontScale(order[(order.indexOf(settings.fontScale) + 1) % order.length]);
            }}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>全局字号</Text>
            <Text style={{ color: theme.textSecondary, fontSize: 13, fontWeight: '600' }}>
              {FONT_LABELS[settings.fontScale]}
            </Text>
          </Pressable>

          {/* 拼写按键手感音色与清脆震动（点击音色即时连打试听） */}
          <View
            style={[
              styles.row,
              {
                borderBottomColor: theme.divider,
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 10,
              },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>拼写按键音与震动</Text>
                <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                  点选下方手感音色即可实时试听连打效果
                </Text>
              </View>
              <View style={{ flexDirection: 'row', gap: 6 }}>
                <Pressable
                  hitSlop={4}
                  onPress={() => {
                    const next = !keyTapSound;
                    setKeyTapSound(next);
                    if (next) audioService.playKeyTapPreview(keyTapStyle);
                  }}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.pill,
                    backgroundColor: keyTapSound ? theme.mint : theme.sunken,
                  }}
                >
                  <Text
                    style={{
                      color: keyTapSound ? theme.onMint : theme.textSecondary,
                      fontSize: 12,
                      fontWeight: '700',
                    }}
                  >
                    按键音 {keyTapSound ? '开' : '关'}
                  </Text>
                </Pressable>
                <Pressable
                  hitSlop={4}
                  onPress={() => {
                    const next = !hapticFeedback;
                    setHapticFeedback(next);
                    if (next) hapticKeyTap();
                  }}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.pill,
                    backgroundColor: hapticFeedback ? theme.mint : theme.sunken,
                  }}
                >
                  <Text
                    style={{
                      color: hapticFeedback ? theme.onMint : theme.textSecondary,
                      fontSize: 12,
                      fontWeight: '700',
                    }}
                  >
                    震动 {hapticFeedback ? '开' : '关'}
                  </Text>
                </Pressable>
              </View>
            </View>

            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {KEY_TAP_STYLE_OPTIONS.map((opt) => {
                const active = keyTapStyle === opt.key;
                return (
                  <Pressable
                    key={opt.key}
                    onPress={() => {
                      if (hapticFeedback) hapticKeyTap();
                      if (!keyTapSound) setKeyTapSound(true);
                      setKeyTapStyle(opt.key);
                      audioService.playKeyTapPreview(opt.key);
                    }}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 7,
                      borderRadius: radius.pill,
                      backgroundColor: active ? theme.mint : theme.sunken,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: active ? theme.accent : theme.cardBorder,
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.onMint : theme.textSecondary,
                        fontSize: 12.5,
                        fontWeight: active ? '700' : '600',
                      }}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={[styles.row, { borderBottomColor: theme.divider, flexDirection: 'column', alignItems: 'stretch', gap: 10 }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <View>
                <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>每日学习提醒</Text>
                <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                  共 {settings.reminderTimes.length} 个提醒时间 · 点击时间可修改
                </Text>
              </View>
              <Switch
                value={settings.reminderEnabled}
                onValueChange={(v) => setReminder(v)}
                trackColor={{ false: theme.sunken, true: theme.mint }}
                thumbColor={settings.reminderEnabled ? theme.accent : '#FFFFFF'}
              />
            </View>

            {/* 多个提醒时间胶囊列表 + 「+ 添加时间」按钮 */}
            <View style={styles.reminderChipWrap}>
              {settings.reminderTimes.map((timeStr, idx) => {
                const isEditing = editingTimeIdx === idx;
                return (
                  <Pressable
                    key={`${timeStr}_${idx}`}
                    hitSlop={4}
                    style={[
                      styles.reminderPill,
                      {
                        backgroundColor: isEditing ? theme.mint : theme.sunken,
                        borderColor: isEditing ? theme.accent : theme.cardBorder,
                      },
                    ]}
                    onPress={() => {
                      hapticSelection();
                      if (isEditing) {
                        setEditingTimeIdx(null);
                      } else {
                        const [hh, mm] = timeStr.split(':').map((n) => Number.parseInt(n, 10));
                        setEditHour(Number.isFinite(hh) ? hh : 21);
                        setEditMinute(Number.isFinite(mm) ? mm : 0);
                        setEditingTimeIdx(idx);
                      }
                    }}
                  >
                    <LineIcon
                      name="clock"
                      size={13}
                      color={isEditing ? theme.onMint : theme.accent}
                    />
                    <Text
                      style={{
                        color: isEditing ? theme.onMint : theme.textPrimary,
                        fontSize: 13,
                        fontWeight: '700',
                      }}
                    >
                      {timeStr}
                    </Text>
                  </Pressable>
                );
              })}

              <Pressable
                hitSlop={4}
                style={[
                  styles.reminderPill,
                  { backgroundColor: theme.accentSoft, borderColor: theme.accent },
                ]}
                onPress={() => {
                  hapticSelection();
                  const candidates = ['08:00', '12:30', '18:30', '21:00', '22:00', '07:30', '15:00'];
                  const nextPreset =
                    candidates.find((c) => !settings.reminderTimes.includes(c)) ?? '20:00';
                  const nextList = [...settings.reminderTimes, nextPreset].sort();
                  setReminderTimes(nextList);
                  const newIdx = nextList.indexOf(nextPreset);
                  const [hh, mm] = nextPreset.split(':').map((n) => Number.parseInt(n, 10));
                  setEditHour(hh);
                  setEditMinute(mm);
                  setEditingTimeIdx(newIdx >= 0 ? newIdx : nextList.length - 1);
                }}
              >
                <LineIcon name="plus" size={13} color={theme.accent} />
                <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>
                  添加时间
                </Text>
              </Pressable>
            </View>

            {/* 选中某个提醒时间后的原地时间调节条（小时 / 分钟 步进 + 保存 / 删除） */}
            {editingTimeIdx !== null && editingTimeIdx < settings.reminderTimes.length && (
              <View
                style={[
                  styles.timeEditorBox,
                  { backgroundColor: theme.sunken, borderColor: theme.cardBorder },
                ]}
              >
                <View style={styles.timeStepperRow}>
                  <View style={styles.stepperGroup}>
                    <Pressable
                      hitSlop={6}
                      style={[styles.stepBtn, { backgroundColor: theme.card }]}
                      onPress={() => {
                        hapticSelection();
                        setEditHour((h) => (h + 23) % 24);
                      }}
                    >
                      <LineIcon name="minus" size={14} color={theme.textPrimary} />
                    </Pressable>
                    <Text style={[styles.stepNum, { color: theme.textPrimary }]}>
                      {String(editHour).padStart(2, '0')}
                    </Text>
                    <Pressable
                      hitSlop={6}
                      style={[styles.stepBtn, { backgroundColor: theme.card }]}
                      onPress={() => {
                        hapticSelection();
                        setEditHour((h) => (h + 1) % 24);
                      }}
                    >
                      <LineIcon name="plus" size={14} color={theme.textPrimary} />
                    </Pressable>
                  </View>

                  <Text style={{ color: theme.textSecondary, fontSize: 16, fontWeight: '800' }}>:</Text>

                  <View style={styles.stepperGroup}>
                    <Pressable
                      hitSlop={6}
                      style={[styles.stepBtn, { backgroundColor: theme.card }]}
                      onPress={() => {
                        hapticSelection();
                        setEditMinute((m) => (m + 55) % 60);
                      }}
                    >
                      <LineIcon name="minus" size={14} color={theme.textPrimary} />
                    </Pressable>
                    <Text style={[styles.stepNum, { color: theme.textPrimary }]}>
                      {String(editMinute).padStart(2, '0')}
                    </Text>
                    <Pressable
                      hitSlop={6}
                      style={[styles.stepBtn, { backgroundColor: theme.card }]}
                      onPress={() => {
                        hapticSelection();
                        setEditMinute((m) => (m + 5) % 60);
                      }}
                    >
                      <LineIcon name="plus" size={14} color={theme.textPrimary} />
                    </Pressable>
                  </View>
                </View>

                <View style={styles.timeEditorActions}>
                  {settings.reminderTimes.length > 1 && (
                    <Pressable
                      hitSlop={6}
                      style={[styles.timeActionBtn, { backgroundColor: theme.semantic.pink.bg }]}
                      onPress={() => {
                        hapticSelection();
                        const nextList = settings.reminderTimes.filter((_, i) => i !== editingTimeIdx);
                        setReminderTimes(nextList);
                        setEditingTimeIdx(null);
                      }}
                    >
                      <Text style={{ color: theme.semantic.pink.fg, fontSize: 12, fontWeight: '700' }}>
                        删除
                      </Text>
                    </Pressable>
                  )}
                  <Pressable
                    hitSlop={6}
                    style={[styles.timeActionBtn, { backgroundColor: theme.mint }]}
                    onPress={() => {
                      hapticSelection();
                      const formatted = `${String(editHour).padStart(2, '0')}:${String(editMinute).padStart(2, '0')}`;
                      const nextList = settings.reminderTimes.map((t, i) =>
                        i === editingTimeIdx ? formatted : t
                      );
                      setReminderTimes(nextList);
                      setEditingTimeIdx(null);
                    }}
                  >
                    <Text style={{ color: theme.onMint, fontSize: 12, fontWeight: '700' }}>保存时间</Text>
                  </Pressable>
                </View>
              </View>
            )}
          </View>

          <Pressable style={[styles.row, { borderBottomWidth: 0 }]} onPress={handleResetMeanings}>
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>还原自定义释义</Text>
            <Text style={{ color: theme.textSecondary, fontSize: 13 }}>
              {customCount > 0 ? `${customCount} 条` : '默认'}
            </Text>
          </Pressable>
        </View>

        {/* ================= AI 与 Skill ================= */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>AI 与 Skill</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => setAiExpanded((v) => !v)}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>统一 AI 接口中心</Text>
              <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                查词解析 · 精听翻译 · AI 口语教练一号通用
              </Text>
            </View>
            <LineIcon
              name={aiExpanded ? 'chevron-up' : 'chevron-down'}
              size={18}
              color={theme.accent}
            />
          </Pressable>

          {aiExpanded && (
            <View
              style={[
                styles.expandedWrap,
                { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.divider },
              ]}
            >
              <AiCoachSettingsSection mode="api_only" />
            </View>
          )}

          {/* 外部 AI 测验助教（开放通用接入：任意 Webhook Bot / OpenAI 兼容直连） */}
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => {
              hapticSelection();
              setBotExpanded((v) => !v);
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>
                外部 AI 测验助教（通用接入）
              </Text>
              <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                支持任意 Webhook Bot 或直连 LLM API · 测验深度报告与微动作诊断
              </Text>
            </View>
            <LineIcon
              name={botExpanded ? 'chevron-up' : 'chevron-down'}
              size={18}
              color={theme.accent}
            />
          </Pressable>

          {botExpanded && (
            <View
              style={[
                styles.expandedWrap,
                { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.divider },
              ]}
            >
              <BotWebhookSettingsSection />
            </View>
          )}

          {/* 外部 AI Skill（置于统一 AI 接口中心与导出外部 AI Skill 中间） */}
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            onPress={() => {
              hapticSelection();
              setSkillExpanded((v) => !v);
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>外部 AI Skill</Text>
              <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                自动生成 SKILL.md · 今日状态同步 · 词卡缓存管理
              </Text>
            </View>
            <LineIcon
              name={skillExpanded ? 'chevron-up' : 'chevron-down'}
              size={18}
              color={theme.accent}
            />
          </Pressable>

          {skillExpanded && (
            <View
              style={[
                styles.expandedWrap,
                { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.divider },
              ]}
            >
              <AiCoachSettingsSection mode="skill_only" />
            </View>
          )}

          <Pressable
            style={[styles.row, { borderBottomWidth: 0 }]}
            onPress={() => router.push('/skill-viewer')}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>导出外部 AI Skill</Text>
            <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
          </Pressable>
        </View>

        {/* ================= 同步 ================= */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>同步</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomWidth: syncExpanded ? StyleSheet.hairlineWidth : 0, borderBottomColor: theme.divider }]}
            onPress={() => setSyncExpanded((v) => !v)}
          >
            <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>WebDAV 双机同步与备份</Text>
            <LineIcon
              name={syncExpanded ? 'chevron-up' : 'chevron-down'}
              size={18}
              color={theme.accent}
            />
          </Pressable>

          {syncExpanded && (
            <View style={styles.expandedWrap}>
              <SyncSettingsSection />
            </View>
          )}
        </View>

        {/* ================= 词库总词数量 ================= */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>词库数据</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomWidth: 0 }]}
            onPress={() => {
              hapticSelection();
              router.push('/vocab-browser');
            }}
          >
            <View>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>词库总词数量</Text>
              <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                点击按字母表 A–Z 查看当前词库全部单词
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Text style={{ color: theme.accent, fontSize: 14, fontWeight: '700' }}>
                {totalWordCount} 词
              </Text>
              <LineIcon name="chevron-right" size={16} color={theme.textTertiary} />
            </View>
          </Pressable>
        </View>

        {/* ================= 个人中心（设置最下一行：统一用户数据仓库 / API Key / Skill 云同步 / 清除数据） ================= */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>个人中心</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[
              styles.row,
              {
                borderBottomWidth: userCenterExpanded ? StyleSheet.hairlineWidth : 0,
                borderBottomColor: theme.divider,
              },
            ]}
            onPress={() => {
              hapticSelection();
              setUserCenterExpanded((v) => !v);
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>个人中心</Text>
              <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                个人数据仓库 · API Key · Skill 云端自动同步 · 清除数据
              </Text>
            </View>
            <LineIcon
              name={userCenterExpanded ? 'chevron-up' : 'chevron-down'}
              size={18}
              color={theme.accent}
            />
          </Pressable>

          {userCenterExpanded && (
            <View style={styles.expandedWrap}>
              <UserCenterSection />
            </View>
          )}
        </View>

        {/* ================= 本地备份与版本更新 ================= */}
        <Text style={[styles.sectionLabel, { color: theme.textTertiary }]}>版本更新与本地备份</Text>
        <View style={[styles.groupCard, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}>
          <Pressable
            style={[styles.row, { borderBottomColor: theme.divider }]}
            disabled={checkingUpdate}
            onPress={() => {
              hapticSelection();
              if (hasAppUpdate && latestRelease) {
                openUpdateModal();
              } else {
                void checkForUpdates({ silent: false });
              }
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>
                检查版本更新（当前 v{currentAppVersion}）
              </Text>
              <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                {updateStatusMsg ?? '直连 GitHub Releases，支持覆盖安装且 100% 保留数据'}
              </Text>
            </View>
            <View
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                backgroundColor: hasAppUpdate ? theme.semantic.pink.bg : theme.mint,
              }}
            >
              <Text
                style={{
                  color: hasAppUpdate ? theme.semantic.pink.fg : theme.onMint,
                  fontSize: 12,
                  fontWeight: '700',
                }}
              >
                {checkingUpdate
                  ? '检查中…'
                  : hasAppUpdate
                    ? `更新 ${latestRelease?.tagName ?? ''}`
                    : '检查更新'}
              </Text>
            </View>
          </Pressable>

          <View
            style={[
              styles.row,
              {
                borderBottomWidth: 0,
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 10,
              },
            ]}
          >
            <View>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>
                全量个人数据本地备份（.parro.json）
              </Text>
              <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                备份含明文 API Key、网盘配置和字幕，请私密保管并另存音视频原件。导入时保留本机已有的接口和网盘配置。
              </Text>
            </View>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Pressable
                disabled={backupBusy !== null}
                onPress={() => void handleExportLocalBackup()}
                style={({ pressed }) => [
                  {
                    flex: 1,
                    height: 36,
                    borderRadius: radius.pill,
                    backgroundColor: theme.mint,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6,
                    opacity: pressed || backupBusy !== null ? 0.78 : 1,
                  },
                ]}
              >
                <LineIcon name="download-cloud" size={14} color={theme.onMint} />
                <Text style={{ color: theme.onMint, fontSize: 13, fontWeight: '700' }}>
                  {backupBusy === 'export' ? '导出中…' : '导出备份'}
                </Text>
              </Pressable>
              <Pressable
                disabled={backupBusy !== null}
                onPress={() => void handleImportLocalBackup()}
                style={({ pressed }) => [
                  {
                    flex: 1,
                    height: 36,
                    borderRadius: radius.pill,
                    backgroundColor: theme.sunken,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.cardBorder,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6,
                    opacity: pressed || backupBusy !== null ? 0.78 : 1,
                  },
                ]}
              >
                <LineIcon name="upload-cloud" size={14} color={theme.accent} />
                <Text style={{ color: theme.textPrimary, fontSize: 13, fontWeight: '700' }}>
                  {backupBusy === 'import' ? '恢复中…' : '导入恢复'}
                </Text>
              </Pressable>
            </View>
            {backupHint ? (
              <Text style={{ color: theme.accent, fontSize: 12, lineHeight: 18 }}>
                {backupHint}
              </Text>
            ) : null}
          </View>
        </View>

        <Text style={[styles.versionFoot, { color: theme.textTertiary }]}>
          Parro · 版本 v{currentAppVersion}
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 48,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  backBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '700',
  },
  body: {
    paddingHorizontal: 20,
    paddingBottom: 40,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 18,
    marginBottom: 8,
    marginLeft: 4,
  },
  appearanceCard: {
    gap: 14,
  },
  appearanceHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  swatchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  swatchItem: {
    alignItems: 'center',
    gap: 5,
  },
  swatchDot: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewBox: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  previewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  previewMiniPill: {
    height: 24,
    paddingHorizontal: 9,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewCta: {
    height: 26,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  pickerOverlay: {
    position: 'absolute',
    left: 20,
    right: 20,
    gap: 8,
  },
  pickerBottomCapsules: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  floatCapsule: {
    height: 36,
    borderRadius: radius.pill,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  hueTrackTouch: {
    flex: 1,
    height: 28,
    justifyContent: 'center',
    position: 'relative',
  },
  hueRibbon: {
    height: 10,
    borderRadius: 5,
    overflow: 'hidden',
    flexDirection: 'row',
  },
  hueThumb: {
    position: 'absolute',
    top: 5,
    marginLeft: -9,
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2.5,
  },
  softChip: {
    height: 26,
    paddingHorizontal: 10,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hexInput: {
    flex: 1,
    fontSize: 12,
    fontWeight: '700',
    paddingVertical: 0,
  },
  groupCard: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 15,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  expandedWrap: {
    padding: 12,
  },
  reminderChipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  reminderPill: {
    height: 32,
    paddingHorizontal: 11,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  timeEditorBox: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  timeStepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  stepperGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  stepBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepNum: {
    fontSize: 18,
    fontWeight: '800',
    minWidth: 28,
    textAlign: 'center',
  },
  timeEditorActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  timeActionBtn: {
    height: 30,
    paddingHorizontal: 14,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  versionFoot: {
    textAlign: 'center',
    fontSize: 12,
    marginTop: 22,
  },
});
