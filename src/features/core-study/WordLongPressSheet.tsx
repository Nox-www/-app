/**
 * 工单 #05 · 文件 ⑨  ——  src/features/core-study/WordLongPressSheet.tsx
 * --------------------------------------------------------
 * 长按单词行弹出的底部极简菜单：
 *   - 展示词条详情（拼写 / 英美音标 / 释义 / 音节 / 词根词缀 / 标签 / 来源上下文）
 *   - 展示当前艾宾浩斯进度（熟练度、阶段、下次复习日、错误次数）
 *   - 渲染 <SlotRenderer name="wordItem.longPressMenu" context={{ word, onClose }} />
 *     （跳转欧路 / 有道、加入明日必背等插件自动挂载）
 * 纯展示，不改熟练度 —— 标记动作只在列表小圆点与闪卡按钮上完成，避免误触。
 */

import React from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { LineIcon } from '@core/components/LineIcon';
import type { UserProficiencyProfile, Word, WordStudyProgress } from '@core/contracts/types';
import { SlotRenderer } from '@core/plugin-system/SlotRenderer';
import { MASTERY_COLOR_LABELS } from '@core/scheduler/EbbinghausScheduler';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

import { DEFAULT_USER_PROFILE } from './profileService';
import { formatPhonetic, joinSyllables, sourceLabel } from './studyHelpers';
import type { SessionWordItem } from './types';

export interface WordLongPressSheetProps {
  visible: boolean;
  item: SessionWordItem | null;
  theme: AppTheme;
  progress: WordStudyProgress | null;
  profile?: UserProficiencyProfile;
  onClose: () => void;
  onSpeak: (word: Word) => void;
}

export function WordLongPressSheet({
  visible,
  item,
  theme,
  progress,
  profile = DEFAULT_USER_PROFILE,
  onClose,
  onSpeak,
}: WordLongPressSheetProps) {
  if (item === null) {
    return (
      <Modal visible={false} transparent animationType="slide" onRequestClose={onClose}>
        <View />
      </Modal>
    );
  }

  const word = item.word;
  const syllables = joinSyllables(word);
  const usPhonetic = word.phoneticUs !== undefined ? formatPhonetic(word.phoneticUs) : null;
  const ukPhonetic = word.phoneticUk !== undefined ? formatPhonetic(word.phoneticUk) : null;
  const tags = word.tags !== undefined ? word.tags.filter((tag) => tag.trim().length > 0) : [];
  const progressPalette =
    progress !== null ? theme.mastery[progress.colorTag] : theme.mastery.unlearned;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={styles.backdropPress} onPress={onClose} />

        <View
          style={[styles.sheet, { backgroundColor: theme.card, borderColor: theme.cardBorder }]}
        >
          <View style={[styles.handle, { backgroundColor: theme.divider }]} />

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
          >
            {/* 标题行：拼写 + 发音 */}
            <View style={styles.titleRow}>
              <Text style={[styles.spelling, { color: theme.textPrimary }]}>{word.spelling}</Text>
              <Pressable
                hitSlop={10}
                style={[styles.speakButton, { backgroundColor: theme.accentSoft }]}
                onPress={() => {
                  onSpeak(word);
                }}
              >
                <LineIcon name="volume-2" size={17} color={theme.accent} />
              </Pressable>
            </View>

            <View style={styles.metaRow}>
              <Text
                style={[
                  styles.sourceTag,
                  { color: item.source === 'extra_word' ? theme.fire : theme.textTertiary },
                ]}
              >
                {sourceLabel(item)}
              </Text>
              {usPhonetic !== null ? (
                <Text style={[styles.metaText, { color: theme.textSecondary }]}>
                  美 {usPhonetic}
                </Text>
              ) : null}
              {ukPhonetic !== null ? (
                <Text style={[styles.metaText, { color: theme.textSecondary }]}>
                  英 {ukPhonetic}
                </Text>
              ) : null}
            </View>

            {/* 释义 */}
            <View style={styles.section}>
              {word.meanings.length === 0 ? (
                <Text style={[styles.meaningText, { color: theme.textSecondary }]}>
                  （暂无释义）
                </Text>
              ) : (
                word.meanings.map((meaning, index) => (
                  <View key={String(index)} style={styles.meaningRow}>
                    {meaning.pos.trim().length > 0 ? (
                      <Text style={[styles.posText, { color: theme.textTertiary }]}>
                        {meaning.pos}
                      </Text>
                    ) : null}
                    <Text style={[styles.meaningText, { color: theme.textPrimary }]}>
                      {meaning.zh}
                    </Text>
                  </View>
                ))
              )}
            </View>

            {/* 音节 / 词根词缀 / 标签 */}
            {syllables !== null ||
            (word.rootAffix !== undefined && word.rootAffix.length > 0) ||
            tags.length > 0 ? (
              <View style={[styles.section, styles.chipSection]}>
                {syllables !== null ? (
                  <Text style={[styles.chipText, { color: theme.textSecondary }]}>
                    音节 {syllables}
                  </Text>
                ) : null}
                {word.rootAffix !== undefined && word.rootAffix.length > 0 ? (
                  <Text style={[styles.chipText, { color: theme.textSecondary }]}>
                    词根词缀 {word.rootAffix}
                  </Text>
                ) : null}
                {tags.map((tag) => (
                  <View
                    key={tag}
                    style={[styles.tagChip, { backgroundColor: theme.sunken }]}
                  >
                    <Text style={[styles.tagChipText, { color: theme.textTertiary }]}>{tag}</Text>
                  </View>
                ))}
              </View>
            ) : null}

            {/* 来源上下文（加餐词） */}
            {item.extra !== null &&
            (item.extra.contextSentence !== undefined ||
              item.extra.contextTranslation !== undefined) ? (
              <View style={[styles.contextBlock, { backgroundColor: theme.sunken }]}>
                <Text style={[styles.contextLabel, { color: theme.textTertiary }]}>来源语境</Text>
                {item.extra.contextSentence !== undefined ? (
                  <Text style={[styles.contextText, { color: theme.textSecondary }]}>
                    {item.extra.contextSentence}
                  </Text>
                ) : null}
                {item.extra.contextTranslation !== undefined ? (
                  <Text style={[styles.contextText, { color: theme.textTertiary }]}>
                    {item.extra.contextTranslation}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {/* 艾宾浩斯进度 */}
            <View style={[styles.progressBlock, { borderColor: theme.cardBorder }]}>
              <View style={styles.progressHeader}>
                <Text style={[styles.progressTitle, { color: theme.textSecondary }]}>记忆进度</Text>
                <View
                  style={[
                    styles.masteryChip,
                    { backgroundColor: progressPalette.bg, borderColor: progressPalette.border },
                  ]}
                >
                  <Text style={[styles.masteryChipText, { color: progressPalette.fg }]}>
                    {progress !== null ? MASTERY_COLOR_LABELS[progress.colorTag] : '未学'}
                  </Text>
                </View>
              </View>

              <View style={styles.progressGrid}>
                <View style={styles.progressCell}>
                  <Text style={[styles.progressValue, { color: theme.textPrimary }]}>
                    {progress !== null ? String(progress.ebbinghausStage) : '0'}
                  </Text>
                  <Text style={[styles.progressLabel, { color: theme.textTertiary }]}>
                    艾宾浩斯阶段
                  </Text>
                </View>
                <View style={styles.progressCell}>
                  <Text style={[styles.progressValue, { color: theme.textPrimary }]}>
                    {progress !== null && progress.nextReviewDate !== null
                      ? progress.nextReviewDate
                      : '—'}
                  </Text>
                  <Text style={[styles.progressLabel, { color: theme.textTertiary }]}>
                    下次复习
                  </Text>
                </View>
                <View style={styles.progressCell}>
                  <Text style={[styles.progressValue, { color: theme.textPrimary }]}>
                    {progress !== null ? String(progress.wrongCount) : '0'}
                  </Text>
                  <Text style={[styles.progressLabel, { color: theme.textTertiary }]}>
                    标模糊/生词
                  </Text>
                </View>
                <View style={styles.progressCell}>
                  <Text style={[styles.progressValue, { color: theme.textPrimary }]}>
                    {progress !== null ? String(progress.spellingWrongCount) : '0'}
                  </Text>
                  <Text style={[styles.progressLabel, { color: theme.textTertiary }]}>
                    拼写错次
                  </Text>
                </View>
              </View>

              {progress !== null && progress.inVocabNotebook ? (
                <Text style={[styles.notebookHint, { color: theme.danger }]}>已在生词本</Text>
              ) : null}
            </View>

            {/* 全局统一 AI 查词助记 + i+1 自适应扩展 +「继续提问」追问插槽 */}
            <View style={styles.slotBlock}>
              <SlotRenderer name="wordDetail.bottomSection" context={{ word, profile }} />
            </View>

            {/* 插件插槽：内置权威词典详查、加入明日必背…… */}
            <View style={styles.slotBlock}>
              <SlotRenderer name="wordItem.longPressMenu" context={{ word, onClose }} />
            </View>
          </ScrollView>

          <Pressable
            style={[styles.closeButton, { borderColor: theme.cardBorder }]}
            onPress={onClose}
          >
            <Text style={[styles.closeText, { color: theme.textSecondary }]}>关闭</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.42)', justifyContent: 'flex-end' },
  backdropPress: { flex: 1 },
  sheet: {
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.lg,
    maxHeight: '82%',
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: radius.pill,
    alignSelf: 'center',
    marginBottom: spacing.md,
  },
  scroll: { flexGrow: 0 },
  scrollContent: { paddingBottom: spacing.md },

  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  spelling: { fontSize: fontSize.headline, fontWeight: '700', flexShrink: 1 },
  speakButton: {
    width: 34,
    height: 34,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  speakIcon: { fontSize: 16 },

  metaRow: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.xs },
  sourceTag: { fontSize: fontSize.caption, fontWeight: '700', marginRight: spacing.md },
  metaText: { fontSize: fontSize.small, marginRight: spacing.md },

  section: { marginTop: spacing.lg },
  chipSection: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  meaningRow: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: spacing.xs },
  posText: { fontSize: fontSize.small, width: 44, marginTop: 1 },
  meaningText: { fontSize: fontSize.subhead, flexShrink: 1, lineHeight: 22 },
  chipText: { fontSize: fontSize.caption, marginRight: spacing.md, marginBottom: spacing.xs },
  tagChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.pill,
    marginRight: spacing.xs,
    marginBottom: spacing.xs,
  },
  tagChipText: { fontSize: fontSize.caption },

  contextBlock: { borderRadius: radius.md, padding: spacing.md, marginTop: spacing.lg },
  contextLabel: { fontSize: fontSize.caption, fontWeight: '700', marginBottom: 2 },
  contextText: { fontSize: fontSize.small, lineHeight: 20 },

  progressBlock: {
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: spacing.md,
    marginTop: spacing.lg,
  },
  progressHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  progressTitle: { fontSize: fontSize.small, fontWeight: '700' },
  masteryChip: {
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  masteryChipText: { fontSize: fontSize.caption, fontWeight: '700' },
  progressGrid: { flexDirection: 'row', flexWrap: 'wrap' },
  progressCell: { width: '50%', paddingVertical: spacing.xs },
  progressValue: { fontSize: fontSize.subhead, fontWeight: '600' },
  progressLabel: { fontSize: fontSize.caption, marginTop: 1 },
  notebookHint: { fontSize: fontSize.caption, marginTop: spacing.xs },

  slotBlock: { marginTop: spacing.lg },
  closeButton: {
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  closeText: { fontSize: fontSize.body },
});
