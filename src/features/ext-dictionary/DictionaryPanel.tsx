/**
 * 插件 · ext-dictionary · 文件 ⑨ —— src/features/ext-dictionary/DictionaryPanel.tsx
 * --------------------------------------------------------
 * 内置权威词典半屏面板（全程留在 App 内，视觉与全局 lightTheme / darkTheme 完全一致）。
 *
 * 5 个分页：
 *   [核心与词态]  释义 + 复数/过去式/分词等词态 + 词频星级 + 考试标签 + 词源
 *   [柯林斯/英英] 柯林斯权威释义 + WordNet 英英释义
 *   [短语词组]    短语搭配 + 同义词 + 同根词
 *   [双语真题例句] 每句带小喇叭可朗读
 *   [🤖 AI 妙记与追问] 内部渲染 <SlotRenderer name="wordDetail.bottomSection" ... />，
 *                      让全局 AI 查词插件无缝嵌入；无插件时用在线接口自带的 AI 释义兜底
 *
 * 右上角仅保留一个极低调的小图标「外部欧路打开（eudic://）」作为极少数生僻词兜底。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native';
import * as Speech from 'expo-speech';

import { audioService } from '@core/audio/AudioService';
import type { UserProficiencyProfile, Word } from '@core/contracts/types';
import { featureRegistry } from '@core/plugin-system/FeatureRegistry';
import { SlotRenderer } from '@core/plugin-system/SlotRenderer';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { DEFAULT_USER_PROFILE, buildUserProficiencyProfile, formatPhonetic } from '@features/core-study';

import { entryToWordObject, lookupDictionaryEntry } from './dictService';
import type { DictDefinition, DictEntry, DictLookupResult } from './types';

export type DictTabId = 'core' | 'english' | 'phrases' | 'examples' | 'ai';

const TABS: ReadonlyArray<{ id: DictTabId; label: string }> = [
  { id: 'core', label: '核心与词态' },
  { id: 'english', label: '柯林斯/英英' },
  { id: 'phrases', label: '短语词组' },
  { id: 'examples', label: '双语真题例句' },
  { id: 'ai', label: '🤖 AI 妙记与追问' },
];

type LookupStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface DictionaryPanelProps {
  /** 初始要查询的单词 */
  word: string;
  /** 是否显示顶部搜索框（「随手查词典」入口用） */
  showSearch?: boolean;
  initialTab?: DictTabId;
  /** 关闭回调（不传则不显示关闭按钮） */
  onClose?: () => void;
  /** 'sheet' = 半屏卡片（默认）；'full' = 铺满 */
  variant?: 'sheet' | 'full';
}

export function DictionaryPanel({
  word,
  showSearch = false,
  initialTab = 'core',
  onClose,
  variant = 'sheet',
}: DictionaryPanelProps) {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { height: windowHeight } = useWindowDimensions();

  const [activeWord, setActiveWord] = useState(word);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<DictTabId>(initialTab);
  const [status, setStatus] = useState<LookupStatus>('loading');
  const [result, setResult] = useState<DictLookupResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [profile, setProfile] = useState(DEFAULT_USER_PROFILE);
  const requestIdRef = useRef(0);

  useEffect(() => {
    setActiveWord(word);
  }, [word]);

  const runLookup = useCallback((target: string, forceRefresh: boolean) => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setStatus('loading');
    setErrorText(null);

    lookupDictionaryEntry(target, { forceRefresh })
      .then((lookup) => {
        if (requestIdRef.current !== requestId) return;
        setResult(lookup);
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (requestIdRef.current !== requestId) return;
        setErrorText(error instanceof Error ? error.message : '查词失败，请稍后重试');
        setStatus('error');
      });
  }, []);

  useEffect(() => {
    if (activeWord.trim().length === 0) {
      setResult(null);
      setErrorText(null);
      setStatus('idle');
      return;
    }
    runLookup(activeWord, false);
  }, [activeWord, runLookup]);

  useEffect(() => {
    let cancelled = false;
    buildUserProficiencyProfile()
      .then((loaded) => {
        if (!cancelled) setProfile(loaded);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      void Speech.stop().catch(() => undefined);
    };
  }, []);

  const entry = result !== null ? result.entry : null;
  const wordObject: Word | null = useMemo(
    () => (entry !== null ? entryToWordObject(entry) : null),
    [entry]
  );

  const speakWord = useCallback(
    (accent: 'us' | 'uk') => {
      if (entry === null) return;
      // AudioService.speakWord 接收拼写字符串，三级兜底永不抛错
      void audioService.speakWord(entry.word, accent);
    },
    [entry]
  );

  const speakSentence = useCallback((text: string) => {
    void Speech.stop()
      .catch(() => undefined)
      .then(() => {
        Speech.speak(text, { language: 'en-US', rate: 0.95 });
      });
  }, []);

  const openEudic = useCallback((spelling: string) => {
    const appUrl = 'eudic://dict/' + encodeURIComponent(spelling);
    const webUrl = 'https://dict.eudic.net/dicts/en/' + encodeURIComponent(spelling);
    void Linking.canOpenURL(appUrl)
      .then((supported) => Linking.openURL(supported ? appUrl : webUrl))
      .catch(() => Linking.openURL(webUrl).catch(() => undefined));
  }, []);

  const submitSearch = useCallback(() => {
    const trimmed = query.trim();
    if (trimmed.length === 0) return;
    setQuery('');
    setActiveWord(trimmed);
  }, [query]);

  const sheetStyle: ViewStyle =
    variant === 'full'
      ? styles.sheetFull
      : { maxHeight: Math.round(windowHeight * 0.88) };

  return (
    <View style={[styles.sheet, sheetStyle]}>
      {variant === 'sheet' ? <View style={styles.grabber} /> : null}

      {/* ---------- 顶栏：单词 / 音标 / 星级 / 外部兜底 ---------- */}
      <View style={styles.headerRow}>
        <View style={styles.headerMain}>
          <Text style={styles.wordText} numberOfLines={2}>
            {entry !== null ? entry.word : activeWord}
          </Text>
          <View style={styles.metaRow}>
            <Stars value={entry !== null ? entry.stars : 0} theme={theme} />
            {entry !== null && entry.examTags.length > 0 ? (
              <Text style={styles.metaText} numberOfLines={1}>
                {entry.examTags.slice(0, 5).join(' · ')}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={styles.headerActions}>
          <Pressable
            onPress={() => {
              openEudic(entry !== null ? entry.word : activeWord);
            }}
            hitSlop={8}
            style={styles.eudicButton}
            accessibilityLabel="外部欧路打开"
          >
            <Text style={styles.eudicText}>↗ 欧路</Text>
          </Pressable>
          {onClose !== undefined ? (
            <Pressable onPress={onClose} hitSlop={8} style={styles.closeButton}>
              <Text style={styles.closeText}>✕</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* ---------- 音标 + 发音 ---------- */}
      {entry !== null && (entry.phoneticUs !== null || entry.phoneticUk !== null) ? (
        <View style={styles.phoneticRow}>
          {entry.phoneticUs !== null ? (
            <Pressable onPress={() => speakWord('us')} style={styles.phoneticChip} hitSlop={4}>
              <Text style={styles.phoneticLabel}>美</Text>
              <Text style={styles.phoneticText}>{formatPhonetic(entry.phoneticUs)}</Text>
              <Text style={styles.speakerIcon}>🔊</Text>
            </Pressable>
          ) : null}
          {entry.phoneticUk !== null ? (
            <Pressable onPress={() => speakWord('uk')} style={styles.phoneticChip} hitSlop={4}>
              <Text style={styles.phoneticLabel}>英</Text>
              <Text style={styles.phoneticText}>{formatPhonetic(entry.phoneticUk)}</Text>
              <Text style={styles.speakerIcon}>🔊</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* ---------- 搜索框（随手查词典） ---------- */}
      {showSearch ? (
        <View style={styles.searchRow}>
          <TextInput
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={submitSearch}
            placeholder="输入任意单词，回车查词…"
            placeholderTextColor={theme.textTertiary}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={styles.searchInput}
          />
          <Pressable onPress={submitSearch} style={styles.searchButton}>
            <Text style={styles.searchButtonText}>查词</Text>
          </Pressable>
        </View>
      ) : null}

      {/* ---------- 分页 ---------- */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.tabBar}
        contentContainerStyle={styles.tabBarContent}
      >
        {TABS.map((item) => {
          const active = item.id === tab;
          return (
            <Pressable
              key={item.id}
              onPress={() => setTab(item.id)}
              style={[styles.tabChip, active ? styles.tabChipActive : null]}
            >
              <Text style={[styles.tabChipText, active ? styles.tabChipTextActive : null]}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {/* ---------- 数据来源状态条 ---------- */}
      <SourceStatus result={result} status={status} theme={theme} styles={styles} />

      {/* ---------- 正文 ---------- */}
      <ScrollView
        style={styles.body}
        contentContainerStyle={styles.bodyContent}
        showsVerticalScrollIndicator={false}
      >
        {status === 'idle' ? (
          <View style={styles.centerBox}>
            <Text style={styles.hintText}>输入任意单词，回车即可查询（离线优先，联网自动补全）。</Text>
          </View>
        ) : null}

        {status === 'loading' ? (
          <View style={styles.centerBox}>
            <ActivityIndicator color={theme.accent} />
            <Text style={styles.hintText}>正在查询「{activeWord}」…</Text>
          </View>
        ) : null}

        {status === 'error' ? (
          <View style={styles.centerBox}>
            <Text style={styles.hintText}>{errorText ?? '查词失败'}</Text>
            <Pressable onPress={() => runLookup(activeWord, true)} style={styles.retryButton}>
              <Text style={styles.retryButtonText}>重试</Text>
            </Pressable>
          </View>
        ) : null}

        {status === 'ready' && entry !== null ? (
          <>
            {tab === 'core' ? <CoreTab entry={entry} theme={theme} styles={styles} /> : null}
            {tab === 'english' ? <EnglishTab entry={entry} theme={theme} styles={styles} /> : null}
            {tab === 'phrases' ? <PhrasesTab entry={entry} theme={theme} styles={styles} /> : null}
            {tab === 'examples' ? (
              <ExamplesTab
                entry={entry}
                theme={theme}
                styles={styles}
                onSpeak={speakSentence}
              />
            ) : null}
            {tab === 'ai' ? (
              <AiTab
                entry={entry}
                word={wordObject}
                profile={profile}
                theme={theme}
                styles={styles}
              />
            ) : null}

            <Pressable
              onPress={() => runLookup(activeWord, true)}
              style={styles.refreshRow}
              hitSlop={6}
            >
              <Text style={styles.refreshText}>↻ 重新联网抓取并刷新缓存</Text>
            </Pressable>
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}

// ==========================================================
// 子组件
// ==========================================================

type Styles = ReturnType<typeof createStyles>;

function Stars({ value, theme }: { value: number; theme: AppTheme }) {
  const stars = [0, 1, 2, 3, 4].map((index) => (
    <Text
      key={index}
      style={{ color: index < value ? theme.warning : theme.textTertiary, fontSize: fontSize.small }}
    >
      ★
    </Text>
  ));
  return <View style={{ flexDirection: 'row' }}>{stars}</View>;
}

function SourceStatus({
  result,
  status,
  theme,
  styles,
}: {
  result: DictLookupResult | null;
  status: LookupStatus;
  theme: AppTheme;
  styles: Styles;
}) {
  if (status !== 'ready' || result === null) return null;

  let text = '本地词表';
  if (result.onlineFailed) {
    text = '离线 · 仅本地数据（联网抓取失败）';
  } else if (result.fromCache) {
    text = '本地缓存 · 瞬开';
  } else if (result.onlineAttempted) {
    text = '在线抓取 · 已写入本地缓存';
  }
  const sources = result.entry.sources.length > 0 ? '｜来源：' + result.entry.sources.join(' + ') : '';

  return (
    <View style={styles.statusRow}>
      <View style={[styles.statusDot, { backgroundColor: result.onlineFailed ? theme.warning : theme.success }]} />
      <Text style={styles.statusText} numberOfLines={1}>
        {text}
        {sources}
      </Text>
    </View>
  );
}

function SectionTitle({ text, styles }: { text: string; styles: Styles }) {
  return <Text style={styles.sectionTitle}>{text}</Text>;
}

function EmptyHint({ text, styles }: { text: string; styles: Styles }) {
  return (
    <View style={styles.emptyBox}>
      <Text style={styles.hintText}>{text}</Text>
    </View>
  );
}

function PosChip({ pos, styles }: { pos: string; styles: Styles }) {
  if (pos.trim().length === 0) return null;
  return (
    <View style={styles.posChip}>
      <Text style={styles.posChipText}>{pos}</Text>
    </View>
  );
}

function CoreTab({ entry, theme, styles }: { entry: DictEntry; theme: AppTheme; styles: Styles }) {
  return (
    <View>
      <SectionTitle text="核心释义" styles={styles} />
      {entry.meanings.length === 0 ? (
        <EmptyHint text="暂无中文释义，可点下方「重新联网抓取」" styles={styles} />
      ) : (
        entry.meanings.map((meaning, index) => (
          <View key={index} style={styles.meaningRow}>
            <PosChip pos={meaning.pos} styles={styles} />
            <Text style={styles.meaningText}>{meaning.zh}</Text>
          </View>
        ))
      )}

      {entry.forms.length > 0 ? (
        <>
          <SectionTitle text="词态变化" styles={styles} />
          <View style={styles.wrapRow}>
            {entry.forms.map((form, index) => (
              <View key={index} style={styles.formChip}>
                <Text style={styles.formLabel}>{form.label}</Text>
                <Text style={styles.formValue}>{form.value}</Text>
              </View>
            ))}
          </View>
        </>
      ) : null}

      {entry.syllables.length > 1 ? (
        <>
          <SectionTitle text="音节切分" styles={styles} />
          <Text style={styles.plainText}>{entry.syllables.join(' · ')}</Text>
        </>
      ) : null}

      {entry.rootAffix !== null && entry.rootAffix.length > 0 ? (
        <>
          <SectionTitle text="词根词缀" styles={styles} />
          <Text style={styles.plainText}>{entry.rootAffix}</Text>
        </>
      ) : null}

      {entry.etymology !== null && entry.etymology.length > 0 ? (
        <>
          <SectionTitle text="词源" styles={styles} />
          <Text style={styles.plainText}>{entry.etymology}</Text>
        </>
      ) : null}

      {entry.examTags.length > 0 ? (
        <>
          <SectionTitle text="考试标签" styles={styles} />
          <View style={styles.wrapRow}>
            {entry.examTags.map((tag) => (
              <View key={tag} style={styles.tagChip}>
                <Text style={styles.tagChipText}>{tag}</Text>
              </View>
            ))}
          </View>
        </>
      ) : null}

      <Text style={[styles.footNote, { color: theme.textTertiary }]}>
        词频星级：{entry.stars > 0 ? entry.stars + ' / 5' : '未知'}（优先取柯林斯词频，缺失时按考试标签估算）
      </Text>
    </View>
  );
}

function DefinitionBlock({
  items,
  styles,
}: {
  items: readonly DictDefinition[];
  styles: Styles;
}) {
  return (
    <View>
      {items.map((item, index) => (
        <View key={index} style={styles.defRow}>
          <View style={styles.defHead}>
            <PosChip pos={item.pos} styles={styles} />
            {item.note !== null && item.note.length > 0 ? (
              <View style={styles.noteChip}>
                <Text style={styles.noteChipText}>{item.note}</Text>
              </View>
            ) : null}
          </View>
          <Text style={styles.defText}>{item.text}</Text>
          {item.example !== null && item.example.length > 0 ? (
            <Text style={styles.defExample}>{item.example}</Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function EnglishTab({ entry, styles }: { entry: DictEntry; theme: AppTheme; styles: Styles }) {
  if (entry.collins.length === 0 && entry.englishDefs.length === 0) {
    return (
      <EmptyHint
        text="暂无柯林斯 / 英英释义。联网后会自动补全并永久缓存，下次瞬开。"
        styles={styles}
      />
    );
  }
  return (
    <View>
      {entry.collins.length > 0 ? (
        <>
          <SectionTitle text="柯林斯权威释义" styles={styles} />
          <DefinitionBlock items={entry.collins} styles={styles} />
        </>
      ) : null}
      {entry.englishDefs.length > 0 ? (
        <>
          <SectionTitle text="英英释义（WordNet / 权威词典）" styles={styles} />
          <DefinitionBlock items={entry.englishDefs} styles={styles} />
        </>
      ) : null}
    </View>
  );
}

function PhrasesTab({ entry, styles }: { entry: DictEntry; theme: AppTheme; styles: Styles }) {
  const empty =
    entry.phrases.length === 0 && entry.synonyms.length === 0 && entry.roots.length === 0;
  if (empty) {
    return <EmptyHint text="暂无短语搭配 / 同义词 / 同根词。" styles={styles} />;
  }
  return (
    <View>
      {entry.phrases.length > 0 ? (
        <>
          <SectionTitle text="短语词组" styles={styles} />
          {entry.phrases.map((phrase, index) => (
            <View key={index} style={styles.phraseRow}>
              <Text style={styles.phraseEn}>{phrase.en}</Text>
              <Text style={styles.phraseZh}>{phrase.zh}</Text>
            </View>
          ))}
        </>
      ) : null}

      {entry.synonyms.length > 0 ? (
        <>
          <SectionTitle text="同义词" styles={styles} />
          {entry.synonyms.map((group, index) => (
            <View key={index} style={styles.groupRow}>
              <PosChip pos={group.pos} styles={styles} />
              <Text style={styles.groupText}>
                {group.words.join('、')}
                {group.zh.length > 0 ? '  ' + group.zh : ''}
              </Text>
            </View>
          ))}
        </>
      ) : null}

      {entry.roots.length > 0 ? (
        <>
          <SectionTitle text="同根词" styles={styles} />
          {entry.roots.map((group, index) => (
            <View key={index} style={styles.groupRow}>
              <PosChip pos={group.pos} styles={styles} />
              <Text style={styles.groupText}>
                {group.words
                  .map((item) => (item.zh.length > 0 ? item.word + '（' + item.zh + '）' : item.word))
                  .join('、')}
              </Text>
            </View>
          ))}
        </>
      ) : null}
    </View>
  );
}

function ExamplesTab({
  entry,
  styles,
  onSpeak,
}: {
  entry: DictEntry;
  theme: AppTheme;
  styles: Styles;
  onSpeak: (text: string) => void;
}) {
  if (entry.examples.length === 0) {
    return <EmptyHint text="暂无例句。联网后会自动抓取权威双语例句并缓存。" styles={styles} />;
  }
  return (
    <View>
      <SectionTitle text="双语例句（点 🔊 朗读）" styles={styles} />
      {entry.examples.map((example, index) => (
        <View key={index} style={styles.exampleCard}>
          <View style={styles.exampleHead}>
            <Text style={styles.exampleEn}>{example.en}</Text>
            <Pressable onPress={() => onSpeak(example.en)} hitSlop={8} style={styles.speakerButton}>
              <Text style={styles.speakerButtonText}>🔊</Text>
            </Pressable>
          </View>
          {example.zh.length > 0 ? <Text style={styles.exampleZh}>{example.zh}</Text> : null}
          {example.source !== null && example.source.length > 0 ? (
            <Text style={styles.exampleSource}>{example.source}</Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function AiTab({
  entry,
  word,
  profile,
  theme,
  styles,
}: {
  entry: DictEntry;
  word: Word | null;
  profile: UserProficiencyProfile;
  theme: AppTheme;
  styles: Styles;
}) {
  const hasAiPlugin = featureRegistry.getSlotComponents('wordDetail.bottomSection').length > 0;

  return (
    <View>
      {/* 全局 AI 查词插件（AI 妙记 + i+1 个性化例句）无缝嵌入 */}
      {word !== null ? (
        <SlotRenderer name="wordDetail.bottomSection" context={{ word, profile }} />
      ) : null}

      {!hasAiPlugin ? (
        <>
          <SectionTitle text="AI 释义（在线接口自带）" styles={styles} />
          {entry.aiExplanation !== null && entry.aiExplanation.length > 0 ? (
            <View style={styles.aiCard}>
              <Text style={styles.aiText}>{entry.aiExplanation}</Text>
            </View>
          ) : (
            <EmptyHint
              text="当前未接入 AI 查词插件（wordDetail.bottomSection 插槽为空），且在线接口未返回 AI 释义。"
              styles={styles}
            />
          )}
        </>
      ) : null}

      {entry.aiSuggestions.length > 0 ? (
        <>
          <SectionTitle text="追问建议" styles={styles} />
          <View style={styles.wrapRow}>
            {entry.aiSuggestions.map((suggestion, index) => (
              <View key={index} style={styles.suggestChip}>
                <Text style={styles.suggestChipText}>{suggestion}</Text>
              </View>
            ))}
          </View>
          <Text style={[styles.footNote, { color: theme.textTertiary }]}>
            {hasAiPlugin
              ? '追问由已接入的 AI 插件作答。'
              : '接入 AI 查词插件后，这里可直接追问。'}
          </Text>
        </>
      ) : null}
    </View>
  );
}

// ==========================================================
// 样式（严格跟随全局 lightTheme / darkTheme）
// ==========================================================

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    sheet: {
      backgroundColor: theme.card,
      borderTopLeftRadius: radius.xl,
      borderTopRightRadius: radius.xl,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
      paddingBottom: spacing.lg,
    },
    sheetFull: {
      flex: 1,
      borderTopLeftRadius: 0,
      borderTopRightRadius: 0,
      borderWidth: 0,
    },
    grabber: {
      alignSelf: 'center',
      width: 40,
      height: 4,
      borderRadius: radius.pill,
      backgroundColor: theme.divider,
      marginBottom: spacing.sm,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
    },
    headerMain: {
      flex: 1,
      paddingRight: spacing.sm,
    },
    headerActions: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    wordText: {
      color: theme.textPrimary,
      fontSize: fontSize.display,
      fontWeight: '700',
      letterSpacing: 0.3,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginTop: spacing.xs,
    },
    metaText: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      marginLeft: spacing.sm,
      flexShrink: 1,
    },
    eudicButton: {
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
    },
    eudicText: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
    },
    closeButton: {
      marginLeft: spacing.sm,
      width: 28,
      height: 28,
      borderRadius: radius.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.sunken,
    },
    closeText: {
      color: theme.textSecondary,
      fontSize: fontSize.body,
    },
    phoneticRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      marginTop: spacing.sm,
    },
    phoneticChip: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.pill,
      backgroundColor: theme.accentSoft,
      marginRight: spacing.sm,
      marginBottom: spacing.xs,
    },
    phoneticLabel: {
      color: theme.accent,
      fontSize: fontSize.caption,
      fontWeight: '700',
      marginRight: spacing.xs,
    },
    phoneticText: {
      color: theme.textPrimary,
      fontSize: fontSize.small,
    },
    speakerIcon: {
      fontSize: fontSize.small,
      marginLeft: spacing.xs,
    },
    searchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginTop: spacing.sm,
    },
    searchInput: {
      flex: 1,
      height: 40,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      color: theme.textPrimary,
      fontSize: fontSize.subhead,
    },
    searchButton: {
      marginLeft: spacing.sm,
      height: 40,
      paddingHorizontal: spacing.lg,
      borderRadius: radius.md,
      backgroundColor: theme.accent,
      alignItems: 'center',
      justifyContent: 'center',
    },
    searchButtonText: {
      color: theme.onAccent,
      fontSize: fontSize.body,
      fontWeight: '600',
    },
    tabBar: {
      marginTop: spacing.md,
      flexGrow: 0,
    },
    tabBarContent: {
      paddingRight: spacing.lg,
    },
    tabChip: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
      marginRight: spacing.sm,
    },
    tabChipActive: {
      backgroundColor: theme.accent,
    },
    tabChipText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      fontWeight: '600',
    },
    tabChipTextActive: {
      color: theme.onAccent,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginTop: spacing.sm,
    },
    statusDot: {
      width: 6,
      height: 6,
      borderRadius: radius.pill,
      marginRight: spacing.xs,
    },
    statusText: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      flexShrink: 1,
    },
    body: {
      marginTop: spacing.sm,
      flexGrow: 0,
      flexShrink: 1,
    },
    bodyContent: {
      paddingBottom: spacing.xl,
    },
    centerBox: {
      alignItems: 'center',
      paddingVertical: spacing.xl,
    },
    hintText: {
      color: theme.textSecondary,
      fontSize: fontSize.body,
      marginTop: spacing.sm,
      textAlign: 'center',
    },
    retryButton: {
      marginTop: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: theme.accentSoft,
    },
    retryButtonText: {
      color: theme.accent,
      fontSize: fontSize.body,
      fontWeight: '600',
    },
    sectionTitle: {
      color: theme.textSecondary,
      fontSize: fontSize.caption,
      fontWeight: '700',
      letterSpacing: 0.6,
      marginTop: spacing.lg,
      marginBottom: spacing.sm,
    },
    meaningRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      paddingVertical: spacing.xs,
    },
    posChip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
      borderRadius: radius.sm,
      backgroundColor: theme.accentSoft,
      marginRight: spacing.sm,
    },
    posChipText: {
      color: theme.accent,
      fontSize: fontSize.caption,
      fontWeight: '700',
    },
    meaningText: {
      flex: 1,
      color: theme.textPrimary,
      fontSize: fontSize.subhead,
      lineHeight: 22,
    },
    wrapRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
    },
    formChip: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.sm,
      backgroundColor: theme.sunken,
      marginRight: spacing.sm,
      marginBottom: spacing.sm,
    },
    formLabel: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      marginRight: spacing.xs,
    },
    formValue: {
      color: theme.textPrimary,
      fontSize: fontSize.small,
      fontWeight: '600',
    },
    plainText: {
      color: theme.textPrimary,
      fontSize: fontSize.body,
      lineHeight: 21,
    },
    tagChip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      marginRight: spacing.sm,
      marginBottom: spacing.sm,
    },
    tagChipText: {
      color: theme.textSecondary,
      fontSize: fontSize.caption,
    },
    footNote: {
      fontSize: fontSize.caption,
      marginTop: spacing.lg,
    },
    emptyBox: {
      paddingVertical: spacing.xl,
      paddingHorizontal: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      alignItems: 'center',
    },
    defRow: {
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.divider,
    },
    defHead: {
      flexDirection: 'row',
      alignItems: 'center',
      marginBottom: spacing.xs,
    },
    noteChip: {
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
    },
    noteChipText: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
    },
    defText: {
      color: theme.textPrimary,
      fontSize: fontSize.body,
      lineHeight: 21,
    },
    defExample: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginTop: spacing.xs,
      fontStyle: 'italic',
    },
    phraseRow: {
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.divider,
    },
    phraseEn: {
      color: theme.textPrimary,
      fontSize: fontSize.body,
      fontWeight: '600',
    },
    phraseZh: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginTop: 2,
    },
    groupRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      paddingVertical: spacing.xs,
    },
    groupText: {
      flex: 1,
      color: theme.textPrimary,
      fontSize: fontSize.body,
      lineHeight: 21,
    },
    exampleCard: {
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      marginBottom: spacing.sm,
    },
    exampleHead: {
      flexDirection: 'row',
      alignItems: 'flex-start',
    },
    exampleEn: {
      flex: 1,
      color: theme.textPrimary,
      fontSize: fontSize.body,
      lineHeight: 21,
    },
    speakerButton: {
      marginLeft: spacing.sm,
      paddingHorizontal: spacing.xs,
      paddingVertical: 2,
      borderRadius: radius.pill,
      backgroundColor: theme.card,
    },
    speakerButtonText: {
      fontSize: fontSize.small,
    },
    exampleZh: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
      marginTop: spacing.xs,
      lineHeight: 19,
    },
    exampleSource: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
      marginTop: spacing.xs,
    },
    aiCard: {
      padding: spacing.md,
      borderRadius: radius.md,
      backgroundColor: theme.accentSoft,
    },
    aiText: {
      color: theme.textPrimary,
      fontSize: fontSize.body,
      lineHeight: 22,
    },
    suggestChip: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
      marginRight: spacing.sm,
      marginBottom: spacing.sm,
    },
    suggestChipText: {
      color: theme.textSecondary,
      fontSize: fontSize.small,
    },
    refreshRow: {
      alignSelf: 'center',
      marginTop: spacing.xl,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    refreshText: {
      color: theme.textTertiary,
      fontSize: fontSize.caption,
    },
  });
}
