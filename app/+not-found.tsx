/**
 * 工单 #04 · 文件 ⑩  ——  app/+not-found.tsx
 * --------------------------------------------------------
 * 友好兜底页：跳转到尚未由后续工单接入的页面（如工单 #05 的背词会话页 /study）时，
 * 不显示expo-router默认报错屏，而是给出清晰提示与回首页入口。
 */

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

export default function NotFoundScreen() {
  const theme = useAppTheme();
  const router = useRouter();

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]}>
      <View style={styles.box}>
        <Text style={[styles.title, { color: theme.textPrimary }]}>页面建设中</Text>
        <Text style={[styles.hint, { color: theme.textSecondary }]}>
          该功能页面将由后续工单接入（例如背词会话页 app/study.tsx）。
          {'\n'}你的学习模式与进度设置已保存，接入后即可无缝开始。
        </Text>
        <Pressable
          style={[styles.button, { backgroundColor: theme.accent }]}
          onPress={() => {
            router.replace('/');
          }}
        >
          <Text style={[styles.buttonText, { color: theme.onAccent }]}>回到今日看板</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  box: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl },
  title: { fontSize: fontSize.title, fontWeight: '700', marginBottom: spacing.sm },
  hint: { fontSize: fontSize.small, lineHeight: 20, textAlign: 'center' },
  button: {
    marginTop: spacing.lg,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  buttonText: { fontSize: fontSize.body, fontWeight: '600' },
});