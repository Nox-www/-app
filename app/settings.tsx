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

import React, { useMemo, useRef, useState } from 'react';
import {
  Alert,
  Dimensions,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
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
import { Card, Segmented, hapticSelection, usePortal } from '@core/ui';
import { AiCoachSettingsSection } from '@features/ext-ai-coach/AiCoachSettingsSection';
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
  const portal = usePortal();

  const settings = useAppStore((s) => s.settings);
  const setThemeMode = useAppStore((s) => s.setThemeMode);
  const setThemeSeed = useAppStore((s) => s.setThemeSeed);
  const setFontScale = useAppStore((s) => s.setFontScale);
  const setAccent = useAppStore((s) => s.setAccent);
  const setReminder = useAppStore((s) => s.setReminder);
  const resetAllCustomMeanings = useUserContentStore((s) => s.resetAllCustomMeanings);
  const customCount = Object.keys(useUserContentStore((s) => s.customMeanings)).length;

  const [pickerOpen, setPickerOpen] = useState(false);
  const [hexDraft, setHexDraft] = useState(settings.themeSeed.hex);
  const [aiExpanded, setAiExpanded] = useState(false);
  const [syncExpanded, setSyncExpanded] = useState(false);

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
      Alert.alert('无需还原', '当前没有自定义修改过的释义。');
      return;
    }
    Alert.alert('一键还原导入释义', `确定清空已自定义的 ${customCount} 条释义吗？`, [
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

          <View style={[styles.row, { borderBottomColor: theme.divider }]}>
            <View>
              <Text style={[styles.rowTitle, { color: theme.textPrimary }]}>每日学习提醒</Text>
              <Text style={{ color: theme.textTertiary, fontSize: 12, marginTop: 2 }}>
                每日 {settings.reminderTime}
              </Text>
            </View>
            <Switch
              value={settings.reminderEnabled}
              onValueChange={(v) => setReminder(v)}
              trackColor={{ false: theme.sunken, true: theme.mint }}
              thumbColor={settings.reminderEnabled ? theme.accent : '#FFFFFF'}
            />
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
              <AiCoachSettingsSection />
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

        <Text style={[styles.versionFoot, { color: theme.textTertiary }]}>
          Parro · 版本 V3 (3.0.0)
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
  versionFoot: {
    textAlign: 'center',
    fontSize: 12,
    marginTop: 22,
  },
});
