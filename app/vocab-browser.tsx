/**
 * app/vocab-browser.tsx
 * --------------------------------------------------------
 * Parro v3.01 全量词库字母表浏览页（从「设置」最下方「词库总词数量」进入）：
 *   - 按 A → Z 字母表顺序从上往下紧凑排列，小字号高密度预览全部词条
 *   - 顶部轻量搜索框过滤；轻点发音、长按打开全 App 唯一统一查词卡 Sheet
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { audioService } from '@core/audio/AudioService';
import { LineIcon } from '@core/components/LineIcon';
import type { Word } from '@core/contracts/types';
import { listWords } from '@core/database/repositories';
import { useAppStore, useAppTheme } from '@core/state/appStore';
import { radius } from '@core/theme/theme';
import { Skeleton, hapticSelection, useWordSheetStore } from '@core/ui';
import { formatConciseMeaningLine } from '@core/utils/conciseMeaning';

export default function VocabBrowserScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const accent = useAppStore((s) => s.settings.accent);
  const openWordSheet = useWordSheetStore((s) => s.openWordSheet);

  const [words, setWords] = useState<Word[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');

  useEffect(() => {
    let alive = true;
    void listWords(25000, 0)
      .then((loaded) => {
        if (!alive) return;
        const sorted = loaded.slice().sort((a, b) =>
          a.spelling.toLowerCase().localeCompare(b.spelling.toLowerCase())
        );
        setWords(sorted);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return words;
    return words.filter(
      (w) =>
        w.spelling.toLowerCase().includes(q) ||
        formatConciseMeaningLine(w.meanings).toLowerCase().includes(q)
    );
  }, [query, words]);

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Pressable
          hitSlop={8}
          style={styles.backBtn}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/settings');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>
        <Text style={[styles.title, { color: theme.textPrimary }]}>
          全部词库 ({filtered.length} 词)
        </Text>
        <View style={styles.backBtn} />
      </View>

      <View style={styles.searchWrap}>
        <View
          style={[
            styles.searchBox,
            { backgroundColor: theme.card, borderColor: theme.cardBorder },
          ]}
        >
          <LineIcon name="search" size={14} color={theme.textTertiary} />
          <TextInput
            value={query}
            onChangeText={setQuery}
          placeholder="搜索词库或输入任意英文生词联网查词…"
          placeholderTextColor={theme.textTertiary}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          onSubmitEditing={() => {
            const q = query.trim();
            if (filtered.length === 0 && /^[A-Za-z][A-Za-z'’\-\s]{0,36}$/.test(q)) {
              hapticSelection();
              openWordSheet({ word: q, source: 'manual' });
            }
          }}
          style={[styles.searchInput, { color: theme.textPrimary }]}
        />
        {query.length > 0 && (
          <Pressable hitSlop={6} onPress={() => setQuery('')}>
            <LineIcon name="x" size={14} color={theme.textTertiary} />
          </Pressable>
        )}
      </View>
    </View>

      {loading ? (
        <View style={{ paddingHorizontal: 20, gap: 6 }}>
          {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => (
            <Skeleton key={i} height={34} borderRadius={8} />
          ))}
        </View>
      ) : filtered.length === 0 && /^[A-Za-z][A-Za-z'’\-\s]{0,36}$/.test(query.trim()) ? (
        <View style={{ paddingHorizontal: 20, paddingTop: 24 }}>
          <Pressable
            onPress={() => {
              hapticSelection();
              openWordSheet({ word: query.trim(), source: 'manual' });
            }}
            style={{
              backgroundColor: theme.card,
              borderColor: theme.cardBorder,
              borderWidth: 1,
              borderRadius: radius.md,
              padding: 16,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <View style={{ flex: 1 }}>
              <Text style={{ color: theme.textPrimary, fontSize: 15, fontWeight: '700' }}>
                联网查询「{query.trim()}」
              </Text>
              <Text style={{ color: theme.textSecondary, fontSize: 12, marginTop: 3 }}>
                本地词库暂未收录，点此打开查词卡查看释义、例句、AI 解析并可一键加入明日背词
              </Text>
            </View>
            <LineIcon name="search" size={18} color={theme.accent} />
          </Pressable>
        </View>
      ) : (
        <FlatList<Word>
          data={filtered}
          keyExtractor={(item) => item.id}
          initialNumToRender={36}
          maxToRenderPerBatch={36}
          windowSize={10}
          getItemLayout={(_data, idx) => ({ length: 38, offset: 38 * idx, index: idx })}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          renderItem={({ item }) => (
            <Pressable
              style={({ pressed }) => [
                styles.row,
                {
                  borderBottomColor: theme.divider,
                  backgroundColor: pressed ? theme.sunken : 'transparent',
                },
              ]}
              onPress={() => {
                hapticSelection();
                void audioService.speakWord(item.spelling, accent, 1.0);
              }}
              onLongPress={() => {
                hapticSelection();
                openWordSheet({ word: item.spelling, wordObj: item, source: 'manual' });
              }}
            >
              <Text style={[styles.wordSpelling, { color: theme.textPrimary }]} numberOfLines={1}>
                {item.spelling}
              </Text>
              <Text style={[styles.wordMeaning, { color: theme.textSecondary }]} numberOfLines={1}>
                {formatConciseMeaningLine(item.meanings)}
              </Text>
            </Pressable>
          )}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  topBar: {
    height: 46,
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
  title: {
    fontSize: 16,
    fontWeight: '700',
  },
  searchWrap: {
    paddingHorizontal: 20,
    paddingBottom: 10,
  },
  searchBox: {
    height: 36,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 0,
  },
  listContent: {
    paddingHorizontal: 20,
    paddingBottom: 28,
  },
  row: {
    height: 38,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  wordSpelling: {
    fontSize: 13,
    fontWeight: '600',
    minWidth: 108,
    maxWidth: 156,
  },
  wordMeaning: {
    flex: 1,
    fontSize: 12,
    textAlign: 'right',
  },
});
