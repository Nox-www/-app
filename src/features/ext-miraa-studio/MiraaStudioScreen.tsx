/**
 * src/features/ext-miraa-studio/MiraaStudioScreen.tsx
 * --------------------------------------------------------
 * Miraa 全媒介精听工作室（全应用统一「日系文具感 · 米白薄荷绿」设计语言）：
 *   - 100% 复用全局 useAppTheme() 色彩系统（米白纸感底色 + 薄荷绿主色 + 深绿点缀 + 大圆角无重阴影）
 *   - 全图标统一使用极简线条图标 LineIcon，彻底移除廉价表情符号
 *   - 内置中英双语议论文示例 + 日文假名注音双语示例，开箱即享双语开关、淡黄重点词高亮与假名注音
 *   - API 已全局统一收口到「设置 → 统一 AI 接口中心」
 */

import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import Animated, { FadeIn } from 'react-native-reanimated';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { radius, type AppTheme } from '@core/theme/theme';
import { isAiConfigured, useAiCoachSettingsStore } from '@features/ext-ai-coach';

import { MiraaReaderScreen } from './MiraaReaderScreen';
import { formatMs } from './textUtils';
import type { EpisodeSummary } from './types';
import { useMiraaStudio } from './useMiraaStudio';

export interface MiraaPalette {
  pageBg: string;
  cardBg: string;
  cardInner: string;
  dockBg: string;
  dockBorder: string;
  accent: string;
  accentSoft: string;
  limeBtn: string;
  onLime: string;
  highlightYellow: string;
  highlightYellowText: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  divider: string;
  videoThumbBg: string;
}

/** 100% 对齐全软件「米白 + 薄荷绿 + 深绿点缀」日系文具风色板（深浅双主题统一） */
export function getMiraaPalette(theme: AppTheme): MiraaPalette {
  return {
    pageBg: theme.bg,
    cardBg: theme.card,
    cardInner: theme.sunken,
    dockBg: theme.glassBg,
    dockBorder: theme.glassBorder,
    accent: theme.accent,
    accentSoft: theme.accentSoft,
    limeBtn: theme.mint,
    onLime: theme.onMint,
    highlightYellow: theme.highlightYellow,
    highlightYellowText: theme.highlightYellowText,
    textPrimary: theme.textPrimary,
    textSecondary: theme.textSecondary,
    textTertiary: theme.textTertiary,
    divider: theme.cardBorder,
    videoThumbBg: theme.mode === 'dark' ? '#0E1511' : '#1E3A2B',
  };
}

const DEMO_ESSAY_TITLE = '模板A-议论文双语精听';
const DEMO_ESSAY_TEXT = [
  'Template A. The Main Essay Template.',
  '模板 A：核心议论文写作模板。',
  '',
  'Listen to the whole text first, then repeat sentence by sentence.',
  '先完整盲听一遍全文，然后逐句跟读模仿语音语调。',
  '',
  'Nowadays, time management has become a vital topic among college students.',
  '如今，时间管理已成为大学生群体中一个至关重要的话题。',
  '',
  'While some believe studying endlessly works best, others argue that a balanced routine leads to sustainable progress.',
  '尽管有人认为无休止地学习最有效，但另一些人主张均衡的作息才能带来可持续的进步。',
  '',
  'From my perspective, prioritizing essential tasks and eliminating trivial distractions is the most pragmatic solution.',
  '在我看来，优先处理核心任务并排除琐碎干扰是最务实的解决方案。',
].join('\n');

const DEMO_JP_TITLE = '日文晨间随笔（假名注音示例）';
const DEMO_JP_TEXT = [
  '毎朝[まいあさ] 早[はや] く 起[お] きて、 新鮮[しんせん] な 空気[くうき] を 吸[す] います。',
  '每天清晨早起，呼吸清新的空气。',
  '',
  '静[しず] かな 部屋[へや] で 言葉[ことば] を 少[すこ] しずつ 覚[おぼ] える 時間[じかん] が 好[す] きです。',
  '我喜欢在安静的房间里一点一点记单词的时光。',
  '',
  '毎日[まいにち] の 小[ちい] さな 積[つ] み 重[かさ] ねが、 大[おお] きな 自信[じしん] につながります。',
  '每天微小的积累，终将化为强大的自信。',
].join('\n');

function formatDateGroup(ts: number): string {
  const d = new Date(ts > 0 ? ts : Date.now());
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function MiraaStudioScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const pal = useMemo(() => getMiraaPalette(theme), [theme]);
  const studio = useMiraaStudio();
  const aiSettings = useAiCoachSettingsStore((s) => s.settings);
  const aiReady = isAiConfigured(aiSettings);

  const [importSheetOpen, setImportSheetOpen] = useState(false);
  const [pasteVisible, setPasteVisible] = useState(false);
  const [pastePurpose, setPastePurpose] = useState<'import' | 'attach'>('import');
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteBody, setPasteBody] = useState('');
  const [settingsVisible, setSettingsVisible] = useState(false);

  const { episode, prefs } = studio;

  const openPaste = useCallback((purpose: 'import' | 'attach') => {
    setImportSheetOpen(false);
    setPastePurpose(purpose);
    setPasteTitle('');
    setPasteBody('');
    setPasteVisible(true);
  }, []);

  const submitPaste = useCallback(() => {
    const body = pasteBody.trim();
    if (body.length === 0) {
      studio.showToast('请先粘贴外语正文、双语文本或 SRT/VTT 字幕');
      return;
    }
    setPasteVisible(false);
    if (pastePurpose === 'import') studio.importText(pasteTitle, body);
    else void studio.attachText(body);
  }, [pasteBody, pasteTitle, pastePurpose, studio]);

  const groupedEpisodes = useMemo(() => {
    const groups: Array<{ dateLabel: string; items: EpisodeSummary[] }> = [];
    const map = new Map<string, EpisodeSummary[]>();
    for (const ep of studio.episodes) {
      const key = formatDateGroup(ep.updatedAt);
      const bucket = map.get(key);
      if (bucket) bucket.push(ep);
      else {
        const next: EpisodeSummary[] = [ep];
        map.set(key, next);
        groups.push({ dateLabel: key, items: next });
      }
    }
    return groups;
  }, [studio.episodes]);

  const confirmDelete = useCallback(
    (item: EpisodeSummary) => {
      Alert.alert('移除素材', `确定从 Miraa 书库删除「${item.title}」吗？`, [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => studio.removeEpisode(item.id),
        },
      ]);
    },
    [studio]
  );

  // ---------- 沉浸式精听阅读器视图 ----------
  if (episode !== null) {
    return (
      <View style={{ flex: 1, backgroundColor: pal.pageBg }}>
        <MiraaReaderScreen
          studio={studio}
          onOpenSettings={() => setSettingsVisible(true)}
          onAttachText={() => openPaste('attach')}
        />
        <PasteModal
          visible={pasteVisible}
          purpose={pastePurpose}
          title={pasteTitle}
          body={pasteBody}
          pal={pal}
          onTitleChange={setPasteTitle}
          onBodyChange={setPasteBody}
          onSubmit={submitPaste}
          onClose={() => setPasteVisible(false)}
        />
        <MiraaPrefsModal
          visible={settingsVisible}
          pal={pal}
          showTranslation={prefs.showTranslation}
          autoScroll={prefs.autoScroll}
          accent={prefs.accent}
          aiReady={aiReady}
          aiProvider={aiSettings.providerId}
          onToggleTranslation={studio.toggleTranslation}
          onToggleAutoScroll={() => studio.updatePrefs({ autoScroll: !prefs.autoScroll })}
          onToggleAccent={() =>
            studio.updatePrefs({ accent: prefs.accent === 'us' ? 'uk' : 'us' })
          }
          onOpenUnifiedAi={() => {
            setSettingsVisible(false);
            router.push('/settings');
          }}
          onClose={() => setSettingsVisible(false)}
        />
        <ImportOverlay message={studio.importing} pal={pal} />

        {studio.toast !== null && (
          <View
            style={[
              styles.toast,
              {
                backgroundColor: pal.accent,
                bottom: 146,
              },
            ]}
            pointerEvents="none"
          >
            <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>
              {studio.toast}
            </Text>
          </View>
        )}
      </View>
    );
  }

  // ---------- Miraa 时间轴书库首页视图（统一米白薄荷绿日系文具风） ----------
  return (
    <View style={[styles.page, { backgroundColor: pal.pageBg }]}>
      {/* 顶栏：返回主背词页 + Miraa 标题 + 右上薄荷绿圆形 "+" 按钮 */}
      <View style={styles.topHeader}>
        <View style={styles.brandLeft}>
          <Pressable
            hitSlop={10}
            style={styles.backCircle}
            onPress={() => {
              if (router.canGoBack()) router.back();
              else router.replace('/');
            }}
          >
            <LineIcon name="arrow-left" size={22} color={pal.textPrimary} />
          </Pressable>
          <Text style={[styles.miraaLogo, { color: pal.textPrimary }]}>Miraa</Text>
        </View>

        <Pressable
          accessibilityLabel="导入新素材"
          style={({ pressed }) => [
            styles.plusCircleBtn,
            {
              backgroundColor: pal.limeBtn,
              transform: [{ scale: pressed ? 0.93 : 1 }],
            },
          ]}
          onPress={() => setImportSheetOpen(true)}
        >
          <LineIcon name="plus" size={22} color={pal.onLime} />
        </Pressable>
      </View>

      {/* 按日期分组的时间轴大圆角卡片列表 */}
      <ScrollView
        contentContainerStyle={styles.timelineScroll}
        showsVerticalScrollIndicator={false}
      >
        {groupedEpisodes.length === 0 ? (
          <Animated.View
            entering={FadeIn.duration(200)}
            style={[
              styles.emptyCard,
              { backgroundColor: pal.cardBg, borderColor: pal.divider },
            ]}
          >
            <View style={[styles.audioBadgeCircle, { backgroundColor: pal.accentSoft }]}>
              <LineIcon name="headphones" size={20} color={pal.accent} />
            </View>
            <Text style={[styles.emptyTitle, { color: pal.textPrimary }]}>
              导入音视频、文档或截图，开启逐句双语精听
            </Text>
            <Text style={[styles.emptyDesc, { color: pal.textSecondary }]}>
              支持英文双语精听、日文假名注音（漢字[かんじ]）与重点词高亮，也可先体验内置示例：
            </Text>
            <View style={styles.emptyBtnRow}>
              <Pressable
                style={[styles.demoBtn, { backgroundColor: pal.limeBtn }]}
                onPress={() => studio.importText(DEMO_ESSAY_TITLE, DEMO_ESSAY_TEXT)}
              >
                <LineIcon name="play" size={14} color={pal.onLime} />
                <Text style={{ color: pal.onLime, fontWeight: '700', fontSize: 13 }}>
                  英文议论文双语示例
                </Text>
              </Pressable>
              <Pressable
                style={[
                  styles.demoBtn,
                  { backgroundColor: pal.highlightYellow, borderColor: pal.divider, borderWidth: 1 },
                ]}
                onPress={() => studio.importText(DEMO_JP_TITLE, DEMO_JP_TEXT)}
              >
                <LineIcon name="book-open" size={14} color={pal.highlightYellowText} />
                <Text style={{ color: pal.highlightYellowText, fontWeight: '700', fontSize: 13 }}>
                  日文假名注音示例
                </Text>
              </Pressable>
              <Pressable
                style={[styles.demoBtn, { backgroundColor: pal.cardInner }]}
                onPress={() => setImportSheetOpen(true)}
              >
                <LineIcon name="plus" size={14} color={pal.textPrimary} />
                <Text style={{ color: pal.textPrimary, fontWeight: '600', fontSize: 13 }}>
                  导入本地素材
                </Text>
              </Pressable>
            </View>
          </Animated.View>
        ) : (
          groupedEpisodes.map((group) => (
            <View key={group.dateLabel} style={styles.dateGroup}>
              <Text style={[styles.dateHeader, { color: pal.accent }]}>{group.dateLabel}</Text>
              {group.items.map((item) => {
                const isVideo = item.mediaType === 'video' || item.sourceType === 'video';
                const durationLabel =
                  item.durationMs > 0 ? formatMs(item.durationMs) : `${item.cueCount} 句精读`;

                if (isVideo) {
                  return (
                    <Pressable
                      key={item.id}
                      style={({ pressed }) => [
                        styles.mediaOuterCard,
                        {
                          backgroundColor: pal.cardBg,
                          borderColor: pal.divider,
                          transform: [{ scale: pressed ? 0.985 : 1 }],
                        },
                      ]}
                      onPress={() => void studio.openEpisode(item.id)}
                      onLongPress={() => confirmDelete(item)}
                    >
                      <View style={[styles.videoBanner, { backgroundColor: pal.videoThumbBg }]}>
                        <View style={[styles.videoPlayBadge, { backgroundColor: pal.limeBtn }]}>
                          <LineIcon name="play" size={16} color={pal.onLime} />
                        </View>
                        <Text style={styles.videoWatermark}>VIDEO · {item.cueCount} CUES</Text>
                      </View>
                      <View style={styles.cardFooterMeta}>
                        <Text style={[styles.durationText, { color: pal.accent }]}>
                          {durationLabel}
                        </Text>
                        <Pressable hitSlop={10} onPress={() => confirmDelete(item)}>
                          <LineIcon name="more-horizontal" size={18} color={pal.textTertiary} />
                        </Pressable>
                      </View>
                      <Text
                        style={[styles.cardMainTitle, { color: pal.textPrimary }]}
                        numberOfLines={2}
                      >
                        {item.title}
                      </Text>
                    </Pressable>
                  );
                }

                const iconName =
                  item.sourceType === 'pdf' || item.sourceType === 'docx'
                    ? 'file-text'
                    : item.sourceType === 'image_ocr'
                      ? 'image'
                      : 'mic';

                return (
                  <Pressable
                    key={item.id}
                    style={({ pressed }) => [
                      styles.mediaOuterCard,
                      {
                        backgroundColor: pal.cardBg,
                        borderColor: pal.divider,
                        transform: [{ scale: pressed ? 0.985 : 1 }],
                      },
                    ]}
                    onPress={() => void studio.openEpisode(item.id)}
                    onLongPress={() => confirmDelete(item)}
                  >
                    <View style={[styles.audioInnerCard, { backgroundColor: pal.cardBg }]}>
                      {/* 右侧轻柔声波同心圆装饰暗纹 */}
                      <View pointerEvents="none" style={styles.waveWatermarkWrap}>
                        <View style={[styles.waveRingOuter, { borderColor: pal.accentSoft }]}>
                          <View style={[styles.waveRingMid, { borderColor: pal.accentSoft }]}>
                            <View
                              style={[styles.waveRingCore, { backgroundColor: pal.accentSoft }]}
                            />
                          </View>
                        </View>
                      </View>

                      <View style={styles.audioTopRow}>
                        <View style={[styles.audioBadgeCircle, { backgroundColor: pal.accentSoft }]}>
                          <LineIcon name={iconName} size={18} color={pal.accent} />
                        </View>
                        <Pressable hitSlop={10} onPress={() => confirmDelete(item)}>
                          <LineIcon name="more-horizontal" size={18} color={pal.textTertiary} />
                        </Pressable>
                      </View>

                      <Text style={[styles.durationText, { color: pal.accent, marginTop: 18 }]}>
                        {durationLabel}
                      </Text>
                      <Text
                        style={[styles.cardMainTitle, { color: pal.textPrimary, marginTop: 4 }]}
                        numberOfLines={2}
                      >
                        {item.title}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ))
        )}
      </ScrollView>

      {/* 底部居中胶囊坞（无重阴影，轻盈日系文具感） */}
      <View pointerEvents="box-none" style={styles.dockHost}>
        <View
          style={[
            styles.floatingDock,
            { backgroundColor: pal.dockBg, borderColor: pal.dockBorder },
          ]}
        >
          <Pressable style={styles.dockTab}>
            <View style={[styles.dockIconPill, { backgroundColor: pal.limeBtn }]}>
              <LineIcon name="home" size={17} color={pal.onLime} />
            </View>
            <Text style={[styles.dockLabel, { color: pal.textPrimary, fontWeight: '700' }]}>
              首页
            </Text>
          </Pressable>

          <Pressable style={styles.dockTab} onPress={() => setImportSheetOpen(true)}>
            <View style={styles.dockIconPill}>
              <LineIcon name="plus-circle" size={18} color={pal.textPrimary} />
            </View>
            <Text style={[styles.dockLabel, { color: pal.textSecondary }]}>导入</Text>
          </Pressable>

          <Pressable style={styles.dockTab} onPress={() => setSettingsVisible(true)}>
            <View style={styles.dockIconPill}>
              <LineIcon name="sliders" size={18} color={pal.textPrimary} />
            </View>
            <Text style={[styles.dockLabel, { color: pal.textSecondary }]}>偏好</Text>
          </Pressable>
        </View>
      </View>

      {/* 右上角 "+" 弹出的四路导入面板 */}
      <Modal
        visible={importSheetOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setImportSheetOpen(false)}
      >
        <Pressable style={styles.sheetBackdrop} onPress={() => setImportSheetOpen(false)}>
          <Pressable
            style={[
              styles.sheetCard,
              { backgroundColor: pal.cardBg, borderColor: pal.divider },
            ]}
            onPress={() => undefined}
          >
            <View style={styles.modalHeader}>
              <Text style={[styles.sheetTitle, { color: pal.textPrimary, marginBottom: 0 }]}>
                导入精听 / 阅读素材
              </Text>
              <Pressable hitSlop={8} onPress={() => setImportSheetOpen(false)}>
                <LineIcon name="x" size={18} color={pal.textSecondary} />
              </Pressable>
            </View>
            <View style={styles.importGrid}>
              {(
                [
                  {
                    icon: 'film',
                    title: '音视频 + 字幕',
                    desc: 'MP3 / M4A / MP4 + SRT',
                    onPress: () => {
                      setImportSheetOpen(false);
                      studio.importMedia();
                    },
                  },
                  {
                    icon: 'file-text',
                    title: 'PDF / Word / TXT',
                    desc: '真题、外刊自动分句朗读',
                    onPress: () => {
                      setImportSheetOpen(false);
                      studio.importDocument();
                    },
                  },
                  {
                    icon: 'image',
                    title: '图片 OCR 识文',
                    desc: '调用全局统一 AI 识图',
                    onPress: () => {
                      setImportSheetOpen(false);
                      studio.importImageOcr();
                    },
                  },
                  {
                    icon: 'edit-3',
                    title: '粘贴双语正文',
                    desc: '英/日双语或 SRT 字幕直粘',
                    onPress: () => openPaste('import'),
                  },
                ] as const
              ).map((opt) => (
                <Pressable
                  key={opt.title}
                  style={[
                    styles.importOptionCard,
                    { backgroundColor: pal.cardInner, borderColor: pal.divider },
                  ]}
                  onPress={opt.onPress}
                >
                  <View style={[styles.optIconCircle, { backgroundColor: pal.cardBg }]}>
                    <LineIcon name={opt.icon} size={18} color={pal.accent} />
                  </View>
                  <Text
                    style={{
                      color: pal.textPrimary,
                      fontSize: 14,
                      fontWeight: '700',
                      marginTop: 10,
                    }}
                  >
                    {opt.title}
                  </Text>
                  <Text style={{ color: pal.textSecondary, fontSize: 11, marginTop: 3 }}>
                    {opt.desc}
                  </Text>
                </Pressable>
              ))}
            </View>

            <View style={styles.quickSampleRow}>
              <Pressable
                style={[styles.sampleQuickBtn, { backgroundColor: pal.accentSoft }]}
                onPress={() => {
                  setImportSheetOpen(false);
                  studio.importText(DEMO_ESSAY_TITLE, DEMO_ESSAY_TEXT);
                }}
              >
                <LineIcon name="feather" size={14} color={pal.accent} />
                <Text style={{ color: pal.accent, fontWeight: '700', fontSize: 12 }}>
                  英文议论文双语示例
                </Text>
              </Pressable>
              <Pressable
                style={[styles.sampleQuickBtn, { backgroundColor: pal.highlightYellow }]}
                onPress={() => {
                  setImportSheetOpen(false);
                  studio.importText(DEMO_JP_TITLE, DEMO_JP_TEXT);
                }}
              >
                <LineIcon name="book-open" size={14} color={pal.highlightYellowText} />
                <Text style={{ color: pal.highlightYellowText, fontWeight: '700', fontSize: 12 }}>
                  日文假名注音示例
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      <PasteModal
        visible={pasteVisible}
        purpose={pastePurpose}
        title={pasteTitle}
        body={pasteBody}
        pal={pal}
        onTitleChange={setPasteTitle}
        onBodyChange={setPasteBody}
        onSubmit={submitPaste}
        onClose={() => setPasteVisible(false)}
      />

      <MiraaPrefsModal
        visible={settingsVisible}
        pal={pal}
        showTranslation={prefs.showTranslation}
        autoScroll={prefs.autoScroll}
        accent={prefs.accent}
        aiReady={aiReady}
        aiProvider={aiSettings.providerId}
        onToggleTranslation={studio.toggleTranslation}
        onToggleAutoScroll={() => studio.updatePrefs({ autoScroll: !prefs.autoScroll })}
        onToggleAccent={() =>
          studio.updatePrefs({ accent: prefs.accent === 'us' ? 'uk' : 'us' })
        }
        onOpenUnifiedAi={() => {
          setSettingsVisible(false);
          router.push('/settings');
        }}
        onClose={() => setSettingsVisible(false)}
      />

      <ImportOverlay message={studio.importing} pal={pal} />

      {studio.toast !== null && (
        <View style={[styles.toast, { backgroundColor: pal.accent }]} pointerEvents="none">
          <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>
            {studio.toast}
          </Text>
        </View>
      )}
    </View>
  );
}

// ==========================================================
// 粘贴正文与精简设置弹窗（API 统一跳转全局设置）
// ==========================================================

function PasteModal(props: {
  visible: boolean;
  purpose: 'import' | 'attach';
  title: string;
  body: string;
  pal: MiraaPalette;
  onTitleChange: (value: string) => void;
  onBodyChange: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const { pal } = props;
  return (
    <Modal visible={props.visible} transparent animationType="slide" onRequestClose={props.onClose}>
      <Pressable style={styles.sheetBackdrop} onPress={props.onClose}>
        <Pressable
          style={[styles.sheetCard, { backgroundColor: pal.cardBg, borderColor: pal.divider }]}
          onPress={() => undefined}
        >
          <View style={styles.modalHeader}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <LineIcon name="edit-3" size={18} color={pal.accent} />
              <Text style={[styles.sheetTitle, { color: pal.textPrimary, marginBottom: 0 }]}>
                {props.purpose === 'import' ? '粘贴正文 / 双语字幕' : '挂载本篇字幕正文'}
              </Text>
            </View>
            <Pressable hitSlop={8} onPress={props.onClose}>
              <LineIcon name="x" size={18} color={pal.textSecondary} />
            </Pressable>
          </View>
          {props.purpose === 'import' && (
            <TextInput
              style={[
                styles.input,
                { backgroundColor: pal.cardInner, color: pal.textPrimary, borderColor: pal.divider },
              ]}
              placeholder="标题（可选，如：TED 演讲 / 日文随笔）"
              placeholderTextColor={pal.textTertiary}
              value={props.title}
              onChangeText={props.onTitleChange}
            />
          )}
          <TextInput
            style={[
              styles.input,
              styles.pasteArea,
              { backgroundColor: pal.cardInner, color: pal.textPrimary, borderColor: pal.divider },
            ]}
            placeholder={'支持：\n1) 英文/日文 + 下一行中文译文（自动双语）\n2) 日文假名注音：漢字[かんじ]\n3) SRT / VTT 字幕原文'}
            placeholderTextColor={pal.textTertiary}
            value={props.body}
            onChangeText={props.onBodyChange}
            multiline
            textAlignVertical="top"
          />
          <Pressable
            style={[styles.submitBtn, { backgroundColor: pal.limeBtn }]}
            onPress={props.onSubmit}
          >
            <Text style={{ color: pal.onLime, fontSize: 15, fontWeight: '700' }}>
              生成精听阅读流
            </Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function MiraaPrefsModal(props: {
  visible: boolean;
  pal: MiraaPalette;
  showTranslation: boolean;
  autoScroll: boolean;
  accent: 'us' | 'uk';
  aiReady: boolean;
  aiProvider: string;
  onToggleTranslation: () => void;
  onToggleAutoScroll: () => void;
  onToggleAccent: () => void;
  onOpenUnifiedAi: () => void;
  onClose: () => void;
}) {
  const { pal } = props;
  return (
    <Modal visible={props.visible} transparent animationType="slide" onRequestClose={props.onClose}>
      <Pressable style={styles.sheetBackdrop} onPress={props.onClose}>
        <Pressable
          style={[styles.sheetCard, { backgroundColor: pal.cardBg, borderColor: pal.divider }]}
          onPress={() => undefined}
        >
          <View style={styles.modalHeader}>
            <Text style={[styles.sheetTitle, { color: pal.textPrimary, marginBottom: 0 }]}>
              Miraa 精听偏好
            </Text>
            <Pressable hitSlop={8} onPress={props.onClose}>
              <LineIcon name="x" size={18} color={pal.textSecondary} />
            </Pressable>
          </View>

          <View style={[styles.prefRow, { borderBottomColor: pal.divider }]}>
            <Text style={{ color: pal.textPrimary, fontSize: 15, fontWeight: '500' }}>
              显示中文双语对照
            </Text>
            <Switch
              value={props.showTranslation}
              onValueChange={props.onToggleTranslation}
              trackColor={{ false: pal.cardInner, true: pal.accent }}
              thumbColor="#FFFFFF"
            />
          </View>

          <View style={[styles.prefRow, { borderBottomColor: pal.divider }]}>
            <Text style={{ color: pal.textPrimary, fontSize: 15, fontWeight: '500' }}>
              播放时自动跟随滚屏
            </Text>
            <Switch
              value={props.autoScroll}
              onValueChange={props.onToggleAutoScroll}
              trackColor={{ false: pal.cardInner, true: pal.accent }}
              thumbColor="#FFFFFF"
            />
          </View>

          <Pressable
            style={[styles.prefRow, { borderBottomColor: pal.divider }]}
            onPress={props.onToggleAccent}
          >
            <Text style={{ color: pal.textPrimary, fontSize: 15, fontWeight: '500' }}>
              无原声文档朗读口音
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Text style={{ color: pal.accent, fontSize: 14, fontWeight: '700' }}>
                {props.accent === 'us' ? '美音 (US)' : '英音 (UK)'}
              </Text>
              <LineIcon name="chevron-right" size={16} color={pal.accent} />
            </View>
          </Pressable>

          <Pressable
            style={[styles.unifiedAiBanner, { backgroundColor: pal.cardInner }]}
            onPress={props.onOpenUnifiedAi}
          >
            <LineIcon name="cpu" size={18} color={pal.accent} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: pal.textPrimary, fontSize: 14, fontWeight: '700' }}>
                统一 AI 接口中心（{props.aiReady ? `已就绪 · ${props.aiProvider}` : '未配置'}）
              </Text>
              <Text style={{ color: pal.textSecondary, fontSize: 12, marginTop: 3 }}>
                自动双语翻译、图片 OCR、AI 语法精讲已全局合并管理
              </Text>
            </View>
            <LineIcon name="chevron-right" size={16} color={pal.accent} />
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function ImportOverlay(props: { message: string | null; pal: MiraaPalette }) {
  if (props.message === null) return null;
  return (
    <Modal visible transparent animationType="fade">
      <View style={styles.overlayCenter}>
        <View
          style={[
            styles.overlayBox,
            { backgroundColor: props.pal.cardBg, borderColor: props.pal.divider },
          ]}
        >
          <ActivityIndicator size="large" color={props.pal.accent} />
          <Text
            style={{
              color: props.pal.textPrimary,
              fontSize: 14,
              marginTop: 12,
              fontWeight: '600',
            }}
          >
            {props.message}
          </Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  topHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 22,
    paddingTop: 14,
    paddingBottom: 10,
  },
  brandLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  backCircle: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  miraaLogo: {
    fontSize: 34,
    fontWeight: '800',
    letterSpacing: -0.9,
  },
  plusCircleBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  timelineScroll: {
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 130,
    gap: 24,
  },
  dateGroup: {
    gap: 12,
  },
  dateHeader: {
    fontSize: 14,
    fontWeight: '700',
    marginLeft: 6,
    letterSpacing: 0.3,
  },
  mediaOuterCard: {
    borderRadius: 24,
    borderWidth: 1,
    padding: 12,
  },
  videoBanner: {
    height: 172,
    borderRadius: 16,
    padding: 14,
    justifyContent: 'space-between',
  },
  videoPlayBadge: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoWatermark: {
    color: 'rgba(255,255,255,0.72)',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1,
  },
  cardFooterMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 12,
    paddingHorizontal: 4,
  },
  durationText: {
    fontSize: 14,
    fontWeight: '700',
  },
  cardMainTitle: {
    fontSize: 17,
    fontWeight: '700',
    lineHeight: 24,
    paddingHorizontal: 4,
    marginTop: 4,
  },
  audioInnerCard: {
    borderRadius: 18,
    padding: 14,
    overflow: 'hidden',
    position: 'relative',
  },
  audioTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  audioBadgeCircle: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  waveWatermarkWrap: {
    position: 'absolute',
    right: -14,
    bottom: -18,
    opacity: 0.9,
  },
  waveRingOuter: {
    width: 120,
    height: 120,
    borderRadius: 60,
    borderWidth: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  waveRingMid: {
    width: 82,
    height: 82,
    borderRadius: 41,
    borderWidth: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  waveRingCore: {
    width: 28,
    height: 28,
    borderRadius: 14,
  },
  emptyCard: {
    borderRadius: 24,
    borderWidth: 1,
    padding: 22,
    marginTop: 12,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '700',
    marginTop: 16,
    lineHeight: 26,
  },
  emptyDesc: {
    fontSize: 13,
    lineHeight: 21,
    marginTop: 8,
  },
  emptyBtnRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 18,
  },
  demoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 15,
    paddingVertical: 11,
    borderRadius: radius.pill,
  },
  dockHost: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 18,
    alignItems: 'center',
  },
  floatingDock: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: radius.pill,
    borderWidth: 1,
    gap: 18,
  },
  dockTab: {
    alignItems: 'center',
    minWidth: 54,
  },
  dockIconPill: {
    width: 50,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dockLabel: {
    fontSize: 11,
    marginTop: 4,
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(20, 28, 22, 0.36)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderTopWidth: 1,
    padding: 22,
    paddingBottom: 34,
  },
  sheetTitle: {
    fontSize: 17,
    fontWeight: '700',
    marginBottom: 16,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  importGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 10,
  },
  importOptionCard: {
    width: '48.2%',
    borderRadius: 18,
    borderWidth: 1,
    padding: 15,
  },
  optIconCircle: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickSampleRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 12,
  },
  sampleQuickBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    paddingHorizontal: 10,
    borderRadius: 14,
  },
  input: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14,
    marginBottom: 12,
  },
  pasteArea: {
    minHeight: 150,
  },
  submitBtn: {
    height: 46,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  prefRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  unifiedAiBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    borderRadius: 16,
    marginTop: 16,
    gap: 10,
  },
  overlayCenter: {
    flex: 1,
    backgroundColor: 'rgba(20, 28, 22, 0.36)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  overlayBox: {
    paddingHorizontal: 28,
    paddingVertical: 22,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: 'center',
  },
  toast: {
    position: 'absolute',
    bottom: 98,
    alignSelf: 'center',
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: radius.pill,
  },
});
