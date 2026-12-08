/**
 * src/core/ui/UnifiedWordSheet.tsx
 * --------------------------------------------------------
 * Parro V3.2 全 App 唯一「统一查词卡 Sheet」（§3.3、§5.6）：
 *   - 供「背词首页长按单词」、「精听播放器点词」、「AI 教练点薄弱词」三处共用
 *   - 默认轻巧高度（约 42%），点击顶部把手 / 切换 AI 解析可平滑扩展至 86%
 *   - 修改自定义释义采用「锁定原行框高度的原地输入替换」（绝不弹嵌套 Modal、不撑高卡片）
 *   - 一键收藏 ☆ / 加入明日额外背词 / 问 AI 教练
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { create } from 'zustand';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import {
  addExtraWordForDate,
  getOrCreateWordProgress,
  tomorrowKey,
  upsertWordProgress,
  wordIdForSpelling,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { useUserContentStore } from '@core/state/userContentStore';
import { floatingShadow, radius, spacing } from '@core/theme/theme';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';
import {
  DEFAULT_USER_PROFILE,
  buildUserProficiencyProfile,
  formatPhonetic,
} from '@features/core-study';
import { UniversalAiWordCard } from '@features/ext-ai-coach';
import {
  entryToWordObject,
  lookupDictionaryEntry,
  type DictEntry,
} from '@features/ext-dictionary';

import { hapticSelection, hapticSuccess } from './haptics';
import { Button, Segmented, Skeleton } from './primitives';

export interface WordSheetPayload {
  word: string;
  wordObj?: Word;
  contextSentence?: string;
  contextTranslation?: string;
  source?: 'manual' | 'miraa_subtitle' | 'ai_tutor';
  occurrenceCount?: number;
  onJumpToContext?: () => void;
}

interface WordSheetStore {
  payload: WordSheetPayload | null;
  openWordSheet: (payload: WordSheetPayload) => void;
  closeWordSheet: () => void;
}

export const useWordSheetStore = create<WordSheetStore>()((set) => ({
  payload: null,
  openWordSheet: (payload) => set({ payload }),
  closeWordSheet: () => set({ payload: null }),
}));

export function UnifiedWordSheetHost() {
  const theme = useAppTheme();
  const router = useRouter();
  const accent = useAppStore((s) => s.settings.accent);
  const refreshTomorrowExtraCount = useAppStore((s) => s.refreshTomorrowExtraCount);

  const customMeanings = useUserContentStore((s) => s.customMeanings);
  const setCustomMeaning = useUserContentStore((s) => s.setCustomMeaning);

  const payload = useWordSheetStore((s) => s.payload);
  const closeWordSheet = useWordSheetStore((s) => s.closeWordSheet);

  const [tab, setTab] = useState<'dict' | 'ai'>('dict');
  const [expanded, setExpanded] = useState(false);
  const [entry, setEntry] = useState<DictEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [inNotebook, setInNotebook] = useState(false);
  const [addedTomorrow, setAddedTomorrow] = useState(false);
  const [profile, setProfile] = useState<UserProficiencyProfile>(DEFAULT_USER_PROFILE);

  // 原地锁定行高自定义编辑释义（§3.3 严禁嵌套 Modal）
  const [inlineEditing, setInlineEditing] = useState(false);
  const [inlineDraft, setInlineDraft] = useState('');

  const spelling = payload?.word.trim() ?? '';
  const wordId = payload?.wordObj?.id ?? (spelling ? wordIdForSpelling(spelling) : '');

  useEffect(() => {
    if (!payload || !spelling) {
      setEntry(null);
      setInlineEditing(false);
      return;
    }
    let cancelled = false;
    setTab('dict');
    setExpanded(false);
    setAddedTomorrow(false);
    setInlineEditing(false);
    setLoading(true);

    void (async () => {
      try {
        const [res, prog] = await Promise.all([
          lookupDictionaryEntry(spelling),
          getOrCreateWordProgress(wordId),
        ]);
        if (!cancelled) {
          setEntry(res.entry);
          setInNotebook(prog.inVocabNotebook);
        }
      } catch {
        if (!cancelled) setEntry(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    void buildUserProficiencyProfile()
      .then((loaded) => {
        if (!cancelled) setProfile(loaded);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [payload, spelling, wordId]);

  const wordObj: Word | null = useMemo(() => {
    if (!payload || !spelling) return null;
    if (entry) return entryToWordObject(entry);
    if (payload.wordObj) return payload.wordObj;
    return {
      id: wordId,
      spelling,
      meanings: [],
      updatedAt: Date.now(),
    };
  }, [entry, payload, spelling, wordId]);

  const briefMeaning = useMemo(() => {
    const custom = wordId ? customMeanings[wordId] : undefined;
    if (custom && custom.trim().length > 0) return custom.trim();
    if (entry && entry.meanings.length > 0) return formatConciseMeaningLine(entry.meanings);
    if (payload?.wordObj && payload.wordObj.meanings.length > 0) {
      return formatConciseMeaningLine(payload.wordObj.meanings);
    }
    return '暂无简明释义';
  }, [customMeanings, entry, payload?.wordObj, wordId]);

  const handleToggleStar = useCallback(async () => {
    if (!wordId) return;
    hapticSelection();
    const curr = await getOrCreateWordProgress(wordId);
    const next = await upsertWordProgress({
      ...curr,
      inVocabNotebook: !curr.inVocabNotebook,
    });
    setInNotebook(next.inVocabNotebook);
  }, [wordId]);

  const handleAddTomorrow = useCallback(async () => {
    if (!payload || !spelling || addedTomorrow) return;
    const targetDate = tomorrowKey();
    const input: Word | string = wordObj ?? spelling;
    const added = await addExtraWordForDate(
      input,
      targetDate,
      payload.source ?? 'manual',
      payload.contextSentence,
      payload.contextTranslation
    );
    await eventBus.emit('word:addedToExtraTomorrow', {
      wordId: added.wordId,
      targetDate,
      source: payload.source ?? 'manual',
    });
    await refreshTomorrowExtraCount();
    hapticSuccess();
    setAddedTomorrow(true);
  }, [addedTomorrow, payload, refreshTomorrowExtraCount, spelling, wordObj]);

  const handleSaveInlineMeaning = useCallback(() => {
    if (wordId && inlineDraft.trim().length > 0) {
      void setCustomMeaning(wordId, inlineDraft.trim());
    }
    setInlineEditing(false);
  }, [inlineDraft, setCustomMeaning, wordId]);

  const phoneticText =
    accent === 'uk'
      ? entry?.phoneticUk ?? entry?.phoneticUs ?? payload?.wordObj?.phoneticUk ?? payload?.wordObj?.phoneticUs
      : entry?.phoneticUs ?? entry?.phoneticUk ?? payload?.wordObj?.phoneticUs ?? payload?.wordObj?.phoneticUk;

  return (
    <Modal
      visible={payload !== null}
      transparent
      animationType="slide"
      onRequestClose={closeWordSheet}
    >
      <View style={styles.backdrop}>
        <Pressable style={styles.dismissArea} onPress={closeWordSheet} />
        <View
          style={[
            styles.sheet,
            floatingShadow(theme),
            {
              backgroundColor: theme.card,
              borderColor: theme.cardBorder,
              maxHeight: expanded || tab === 'ai' ? '88%' : '56%',
            },
          ]}
        >
          {/* 顶部拖拽把手（轻点可切换 42% / 88% 展开高度） */}
          <Pressable
            hitSlop={10}
            style={styles.handleHit}
            onPress={() => {
              hapticSelection();
              setExpanded((v) => !v);
            }}
          >
            <View style={[styles.handleBar, { backgroundColor: theme.cardBorder }]} />
          </Pressable>

          {payload !== null && (
            <>
              {/* 词头：单词 + 发音/音标 + 收藏 ☆ + 关闭 */}
              <View style={styles.headRow}>
                <View style={styles.headLeft}>
                  <Text style={[styles.wordTitle, { color: theme.textPrimary }]} numberOfLines={1}>
                    {spelling}
                  </Text>
                  <Pressable
                    hitSlop={6}
                    style={[styles.phoneticBtn, { backgroundColor: theme.sunken }]}
                    onPress={() => {
                      hapticSelection();
                      void audioService.speakWord(spelling, accent, 1.0);
                    }}
                  >
                    <LineIcon name="volume-2" size={14} color={theme.accent} />
                    {phoneticText ? (
                      <Text style={[styles.phoneticText, { color: theme.textSecondary }]}>
                        {formatPhonetic(phoneticText)}
                      </Text>
                    ) : null}
                  </Pressable>
                </View>

                <View style={styles.headRight}>
                  <Pressable hitSlop={8} style={styles.iconBtn} onPress={() => void handleToggleStar()}>
                    <LineIcon
                      name="star"
                      size={20}
                      color={inNotebook ? theme.semantic.lemon.fg : theme.textTertiary}
                    />
                  </Pressable>
                  <Pressable hitSlop={8} style={styles.iconBtn} onPress={closeWordSheet}>
                    <LineIcon name="x" size={20} color={theme.textSecondary} />
                  </Pressable>
                </View>
              </View>

              {/* 2 段 Segmented：释义与例句 | AI 解析 */}
              <Segmented
                value={tab}
                onChange={(next) => {
                  setTab(next);
                  if (next === 'ai') setExpanded(true);
                }}
                options={[
                  { value: 'dict', label: '释义与例句' },
                  { value: 'ai', label: 'AI 解析' },
                ]}
                style={{ marginBottom: spacing.md }}
              />

              <ScrollView showsVerticalScrollIndicator={false} style={styles.bodyScroll}>
                {tab === 'dict' ? (
                  loading ? (
                    <View style={{ gap: 10, paddingVertical: 8 }}>
                      <Skeleton width="76%" height={18} />
                      <Skeleton width="92%" height={14} />
                      <Skeleton width="64%" height={14} />
                    </View>
                  ) : (
                    <View style={{ gap: spacing.md }}>
                      {/* 原地锁定行高自定义编辑释义（§3.3 零弹窗零撑高） */}
                      <View
                        style={[
                          styles.inlineMeaningRow,
                          { backgroundColor: theme.sunken, borderColor: inlineEditing ? theme.accent : 'transparent' },
                        ]}
                      >
                        {inlineEditing ? (
                          <>
                            <TextInput
                              value={inlineDraft}
                              onChangeText={setInlineDraft}
                              autoFocus
                              returnKeyType="done"
                              onSubmitEditing={handleSaveInlineMeaning}
                              onBlur={handleSaveInlineMeaning}
                              style={[styles.inlineInput, { color: theme.textPrimary }]}
                            />
                            <Pressable hitSlop={6} onPress={handleSaveInlineMeaning}>
                              <LineIcon name="check" size={16} color={theme.accent} />
                            </Pressable>
                          </>
                        ) : (
                          <Pressable
                            style={styles.inlineDisplayPress}
                            onPress={() => {
                              setInlineDraft(briefMeaning);
                              setInlineEditing(true);
                            }}
                          >
                            <Text
                              style={[styles.meaningMain, { color: theme.textPrimary }]}
                              numberOfLines={1}
                            >
                              {briefMeaning}
                            </Text>
                            <LineIcon name="edit-3" size={15} color={theme.textSecondary} />
                          </Pressable>
                        )}
                      </View>

                      {/* 精听原句出现提示（仅精听场景展示） */}
                      {payload.contextSentence ? (
                        <Pressable
                          style={[styles.contextCard, { backgroundColor: theme.accentSoft }]}
                          onPress={() => {
                            if (payload.onJumpToContext) {
                              closeWordSheet();
                              payload.onJumpToContext();
                            }
                          }}
                        >
                          <Text style={[styles.contextEn, { color: theme.textPrimary }]}>
                            {payload.contextSentence}
                          </Text>
                          {payload.contextTranslation ? (
                            <Text style={[styles.contextZh, { color: theme.textSecondary }]}>
                              {payload.contextTranslation}
                            </Text>
                          ) : null}
                          {payload.occurrenceCount && payload.occurrenceCount > 0 ? (
                            <View style={styles.contextLinkRow}>
                              <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>
                                在当前精听素材中出现 {payload.occurrenceCount} 次
                              </Text>
                              <LineIcon name="arrow-right" size={13} color={theme.accent} />
                            </View>
                          ) : null}
                        </Pressable>
                      ) : null}

                      {/* 扩展例句与词根（上拉后可见） */}
                      {entry && entry.examples.length > 0 && (
                        <View style={{ gap: 8 }}>
                          {entry.examples.slice(0, expanded ? 4 : 1).map((ex, i) => (
                            <View
                              key={i}
                              style={[styles.exampleBox, { borderLeftColor: theme.mint }]}
                            >
                              <Text style={{ color: theme.textPrimary, fontSize: 14, lineHeight: 20 }}>
                                {ex.en}
                              </Text>
                              {ex.zh ? (
                                <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 2 }}>
                                  {ex.zh}
                                </Text>
                              ) : null}
                            </View>
                          ))}
                        </View>
                      )}
                    </View>
                  )
                ) : (
                  wordObj !== null && (
                    <UniversalAiWordCard
                      word={wordObj}
                      profile={profile}
                      contextSentence={payload.contextSentence}
                      compact
                    />
                  )
                )}
              </ScrollView>

              {/* 底部单行动作栏：+加入今日/明日背词 + 问 AI › */}
              <View style={[styles.footerRow, { borderTopColor: theme.divider }]}>
                <Button
                  label={addedTomorrow ? '已加入明日背词' : '加入明日背词'}
                  icon={addedTomorrow ? 'check' : 'plus'}
                  variant={addedTomorrow ? 'success' : 'primary'}
                  size="sm"
                  disabled={addedTomorrow}
                  onPress={() => void handleAddTomorrow()}
                  style={{ flex: 1 }}
                />
                <Pressable
                  hitSlop={6}
                  style={styles.askAiLink}
                  onPress={() => {
                    closeWordSheet();
                    router.push({
                      pathname: '/(tabs)/coach',
                      params: { focusWord: spelling, focusMeaning: briefMeaning },
                    });
                  }}
                >
                  <Text style={{ color: theme.accent, fontSize: 14, fontWeight: '600' }}>
                    问 AI
                  </Text>
                  <LineIcon name="chevron-right" size={15} color={theme.accent} />
                </Pressable>
              </View>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(19, 26, 32, 0.28)',
  },
  dismissArea: {
    flex: 1,
  },
  sheet: {
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingBottom: 26,
  },
  handleHit: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  handleBar: {
    width: 38,
    height: 4,
    borderRadius: 2,
  },
  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
    gap: 8,
  },
  headLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
  },
  wordTitle: {
    fontSize: 22,
    fontWeight: '800',
    flexShrink: 1,
  },
  phoneticBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    height: 30,
    borderRadius: radius.pill,
  },
  phoneticText: {
    fontSize: 12,
    fontWeight: '500',
  },
  headRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bodyScroll: {
    maxHeight: 420,
  },
  inlineMeaningRow: {
    height: 44,
    borderRadius: radius.md,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  inlineDisplayPress: {
    flex: 1,
    height: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  inlineInput: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 0,
  },
  meaningMain: {
    flex: 1,
    fontSize: 15,
    fontWeight: '500',
  },
  contextCard: {
    padding: 14,
    borderRadius: radius.md,
  },
  contextEn: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
  },
  contextZh: {
    fontSize: 12,
    lineHeight: 18,
    marginTop: 4,
  },
  contextLinkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 8,
  },
  exampleBox: {
    paddingLeft: 12,
    borderLeftWidth: 3,
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingTop: 14,
    marginTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  askAiLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 8,
    height: 36,
  },
});
