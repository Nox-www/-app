/**
 * app/study/quiz.tsx
 * --------------------------------------------------------
 * Parro V3.2 合并后的「测验页」（§5.3）：
 *   - 由首页 [List 1] 外展胶囊 `(测验)` 进入
 *   - 顶栏居中放置 1 个紧凑 `(拼写 | 选择)` 分段胶囊切换题型
 */

import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { radius } from '@core/theme/theme';
import { Segmented } from '@core/ui';
import { ChoiceQuizScreen, SpellingDictationScreen } from '@features/ext-quiz-spelling';

export default function MergedQuizScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ tab?: string; quizKind?: string }>();
  const isDiagnostic = params.quizKind === 'diagnostic';
  const [kind, setKind] = useState<'spelling' | 'choice'>(
    params.tab === 'choice' ? 'choice' : 'spelling'
  );

  useEffect(() => {
    if (params.tab === 'choice' || params.tab === 'spelling') {
      setKind(params.tab);
    }
  }, [params.tab]);

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Pressable
          hitSlop={8}
          style={styles.backBtn}
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace('/');
          }}
        >
          <LineIcon name="chevron-left" size={22} color={theme.textPrimary} />
        </Pressable>

        {isDiagnostic ? (
          <View style={[styles.diagPill, { backgroundColor: theme.semantic.lemon.bg }]}>
            <LineIcon name="award" size={14} color={theme.semantic.lemon.fg} />
            <Text style={{ color: theme.semantic.lemon.fg, fontSize: 13.5, fontWeight: '800' }}>
              综合诊断考 · {kind === 'spelling' ? '拼写' : '选择'}
            </Text>
          </View>
        ) : (
          <Segmented
            value={kind}
            onChange={setKind}
            options={[
              { value: 'spelling', label: '拼写' },
              { value: 'choice', label: '选择' },
            ]}
            style={{ width: 176 }}
          />
        )}

        <View style={styles.backBtn} />
      </View>

      <View style={styles.body}>
        {kind === 'spelling' ? <SpellingDictationScreen /> : <ChoiceQuizScreen />}
      </View>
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
  diagPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: radius.pill,
  },
  body: { flex: 1 },
});
