/**
 * app/_layout.tsx
 * --------------------------------------------------------
 * Parro V3 根布局：
 *   - 挂载 PortalProvider（供全 App CapsuleExpand 等高浮层胶囊脱离文档流渲染）
 *   - 挂载 UnifiedWordSheetHost（全 App 唯一统一查词卡 Sheet）
 *   - 启动初始化 SQLite + 插件引导，状态栏与背景随动态马卡龙主题实时切换
 */

import React, { useEffect, useRef } from 'react';
import { ActivityIndicator, AppState, Platform, Pressable, StyleSheet, Text, View, type AppStateStatus } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useAppStore, useAppTheme } from '@core/state/appStore';
import { webDavSyncEngine } from '@core/sync';
import { fontSize, radius, spacing } from '@core/theme/theme';
import { ParroDialogHost, PortalProvider, UnifiedWordSheetHost } from '@core/ui';
import { UpdateModal } from '@core/update/UpdateModal';
import { useAppUpdateStore } from '@core/update/UpdateService';

export default function RootLayout() {
  const theme = useAppTheme();
  const bootstrapStatus = useAppStore((state) => state.bootstrapStatus);
  const bootstrapError = useAppStore((state) => state.bootstrapError);
  const initialize = useAppStore((state) => state.initialize);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  // 启动就绪后延迟 2.5 秒后台静默检查 GitHub Release 新版本（不阻塞首屏）
  useEffect(() => {
    if (bootstrapStatus !== 'ready') return;
    const timer = setTimeout(() => {
      void useAppUpdateStore.getState().checkForUpdates({ silent: true });
    }, 2500);
    return () => clearTimeout(timer);
  }, [bootstrapStatus]);

  // 同步规则：每次打开软件（冷启动 + 回到前台）自动同步；有本地修改并退出/切后台时直接同步
  const appStateRef = useRef<AppStateStatus>(
    AppState.currentState === 'background' || AppState.currentState === 'inactive'
      ? AppState.currentState
      : 'active'
  );
  useEffect(() => {
    if (bootstrapStatus !== 'ready') return;

    const bootTimer = setTimeout(() => {
      void webDavSyncEngine.syncOnAppOpen(0);
    }, 600);

    const sub = AppState.addEventListener('change', (nextState) => {
      const prevState = appStateRef.current;
      appStateRef.current = nextState;
      if (nextState === 'active' && (prevState === 'background' || prevState === 'inactive')) {
        void webDavSyncEngine.syncOnAppOpen(15_000);
      } else if (
        prevState === 'active' &&
        (nextState === 'background' || nextState === 'inactive')
      ) {
        void webDavSyncEngine.syncOnExitIfDirty();
      }
    });

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'hidden') {
        void webDavSyncEngine.syncOnExitIfDirty();
      } else if (document.visibilityState === 'visible') {
        void webDavSyncEngine.syncOnAppOpen(15_000);
      }
    };
    const onPageHide = () => {
      void webDavSyncEngine.syncOnExitIfDirty();
    };
    if (Platform.OS === 'web' && typeof document !== 'undefined' && typeof window !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('pagehide', onPageHide);
    }

    return () => {
      clearTimeout(bootTimer);
      sub.remove();
      if (Platform.OS === 'web' && typeof document !== 'undefined' && typeof window !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('pagehide', onPageHide);
      }
    };
  }, [bootstrapStatus]);

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <PortalProvider>
          <StatusBar style={theme.mode === 'dark' ? 'light' : 'dark'} />
          {bootstrapStatus === 'ready' ? (
            <>
              <Stack
                screenOptions={{
                  headerShown: false,
                  animation: 'slide_from_right',
                  animationDuration: 220,
                  gestureEnabled: true,
                  contentStyle: { backgroundColor: theme.bg },
                }}
              >
                <Stack.Screen name="(tabs)" options={{ animation: 'fade' }} />
                <Stack.Screen name="study/session" options={{ animation: 'slide_from_bottom' }} />
                <Stack.Screen name="study/quiz" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="books" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="quiz-center" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="quiz-history" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="quiz-report" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="settings" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="vocab-browser" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="my-content" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="skill-viewer" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="plugin/[route]" options={{ animation: 'slide_from_right' }} />
                <Stack.Screen name="+not-found" />
              </Stack>
              <UnifiedWordSheetHost />
              <UpdateModal />
              <ParroDialogHost />
            </>
          ) : (
            <View style={[styles.splash, { backgroundColor: theme.bg }]}>
              <Text style={[styles.splashTitle, { color: theme.textPrimary }]}>Parro</Text>
              {bootstrapStatus === 'error' ? (
                <>
                  <Text style={[styles.splashError, { color: theme.danger }]}>
                    {bootstrapError && /createSyncAccessHandle|Access Handles/i.test(bootstrapError)
                      ? '已在另一个浏览器标签页打开 Parro（本地数据库不支持双标签页同时读写），请关闭多余的预览标签页后点击「重试」。'
                      : `启动失败：${bootstrapError ?? '未知错误'}`}
                  </Text>
                  <Pressable
                    style={[styles.retryButton, { backgroundColor: theme.mint }]}
                    onPress={() => {
                      void initialize();
                    }}
                  >
                    <Text style={[styles.retryText, { color: theme.onMint }]}>重试</Text>
                  </Pressable>
                </>
              ) : (
                <>
                  <ActivityIndicator color={theme.accent} style={styles.splashSpinner} />
                  <Text style={[styles.splashHint, { color: theme.textSecondary }]}>
                    像云朵一样轻的学习台…
                  </Text>
                </>
              )}
            </View>
          )}
        </PortalProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, width: '100%', overflow: 'hidden' },
  splash: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl },
  splashTitle: { fontSize: 36, fontWeight: '800', letterSpacing: -0.8 },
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
  retryText: { fontSize: fontSize.body, fontWeight: '700' },
});
