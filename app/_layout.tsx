/**
 * 工单 #04 · 文件 ④  ——  app/_layout.tsx
 * --------------------------------------------------------
 * 根布局：启动时初始化 SQLite（含空库自动导入演示词书）+ bootstrapAllPlugins()，
 * 全部就绪前展示极简启动屏；失败可一键重试。
 * 主题 / 状态栏随全局设置实时切换。
 */

import React, { useEffect } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useAppStore, useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

export default function RootLayout() {
  const theme = useAppTheme();
  const bootstrapStatus = useAppStore((state) => state.bootstrapStatus);
  const bootstrapError = useAppStore((state) => state.bootstrapError);
  const initialize = useAppStore((state) => state.initialize);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <StatusBar style={theme.mode === 'dark' ? 'light' : 'dark'} />
        {bootstrapStatus === 'ready' ? (
          <Stack
            screenOptions={{
              headerShown: false,
              animation: 'slide_from_right',
              animationDuration: 230,
              gestureEnabled: true,
              contentStyle: { backgroundColor: theme.bg },
            }}
          >
            <Stack.Screen name="(tabs)" options={{ animation: 'fade' }} />
            <Stack.Screen name="study/session" options={{ animation: 'slide_from_bottom' }} />
            <Stack.Screen name="settings" options={{ animation: 'slide_from_right' }} />
            <Stack.Screen name="my-content" options={{ animation: 'slide_from_right' }} />
            <Stack.Screen name="skill-viewer" options={{ animation: 'slide_from_right' }} />
            <Stack.Screen name="plugin/[route]" options={{ animation: 'slide_from_right' }} />
            <Stack.Screen name="+not-found" />
          </Stack>
        ) : (
          <View style={[styles.splash, { backgroundColor: theme.bg }]}>
            <Text style={[styles.splashTitle, { color: theme.textPrimary }]}>炭语精听背词</Text>
            {bootstrapStatus === 'error' ? (
              <>
                <Text style={[styles.splashError, { color: theme.danger }]}>
                  启动失败：{bootstrapError ?? '未知错误'}
                </Text>
                <Pressable
                  style={[styles.retryButton, { backgroundColor: theme.accent }]}
                  onPress={() => {
                    void initialize();
                  }}
                >
                  <Text style={[styles.retryText, { color: theme.onAccent }]}>重试</Text>
                </Pressable>
              </>
            ) : (
              <>
                <ActivityIndicator color={theme.accent} style={styles.splashSpinner} />
                <Text style={[styles.splashHint, { color: theme.textSecondary }]}>
                  正在初始化词库与插件…
                </Text>
              </>
            )}
          </View>
        )}
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  splash: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl },
  splashTitle: { fontSize: fontSize.headline, fontWeight: '700' },
  splashSpinner: { marginTop: spacing.xl },
  splashHint: { marginTop: spacing.md, fontSize: fontSize.body },
  splashError: {
    marginTop: spacing.lg,
    fontSize: fontSize.small,
    lineHeight: 20,
    textAlign: 'center',
  },
  retryButton: {
    marginTop: spacing.lg,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: radius.pill,
  },
  retryText: { fontSize: fontSize.body, fontWeight: '600' },
});