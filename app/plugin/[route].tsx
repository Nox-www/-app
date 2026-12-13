/**
 * 工单 #04 · 文件 ⑨  ——  app/plugin/[route].tsx
 * --------------------------------------------------------
 * 动态插件路由渲染页：
 *   自动从 featureRegistry.getAllRoutes() 匹配 path 对应的组件。
 *   未来任何插件只要在 FeaturePlugin.routes 里声明 { path, title, Component }，
 *   即可通过 router.push('/plugin/<path>') 跳转，无需改任何路由文件！
 */

import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';

import { featureRegistry } from '@core/plugin-system/FeatureRegistry';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing } from '@core/theme/theme';

function normalizePath(path: string): string {
  return path.replace(/^\/+|\/+$/g, '');
}

export default function PluginRouteScreen() {
  const theme = useAppTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ route?: string }>();

  const rawRoute = typeof params.route === 'string' ? params.route : '';
  const path = normalizePath(rawRoute);
  const matched = featureRegistry
    .getAllRoutes()
    .find((featureRoute) => normalizePath(featureRoute.path) === path);

  const Component = matched?.Component ?? null;
  const isQuizPluginRoute = path === 'spelling-dictation' || path === 'choice-quiz';
  const isSelfManagedFullScreen =
    matched?.fullScreen === true ||
    path === 'dictionary' ||
    path === 'miraa' ||
    path === 'ai-tutor' ||
    path === 'walkman' ||
    path === 'pdf-export';

  if (Component !== null && isSelfManagedFullScreen) {
    return (
      <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
        <View style={styles.safe}>
          <Component />
        </View>
      </SafeAreaView>
    );
  }

  if (Component !== null && isQuizPluginRoute) {
    return (
      <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top', 'bottom']}>
        <View style={[styles.header, { borderBottomColor: theme.divider }]}>
          <Pressable
            hitSlop={8}
            onPress={() => {
              if (router.canGoBack()) router.back();
              else router.replace('/');
            }}
          >
            <Text style={[styles.backText, { color: theme.accent }]}>‹ 返回</Text>
          </Pressable>
          <Text style={[styles.headerTitle, { color: theme.textPrimary }]} numberOfLines={1}>
            {matched?.title ?? '测验'}
          </Text>
          <View style={styles.headerSpacer} />
        </View>
        <View style={styles.safe}>
          <Component />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: theme.bg }]} edges={['top']}>
      <View style={[styles.header, { borderBottomColor: theme.divider }]}>
        <Pressable
          hitSlop={8}
          onPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace('/');
            }
          }}
        >
          <Text style={[styles.backText, { color: theme.accent }]}>‹ 返回</Text>
        </Pressable>
        <Text style={[styles.headerTitle, { color: theme.textPrimary }]} numberOfLines={1}>
          {matched?.title ?? '插件页面'}
        </Text>
        <View style={styles.headerSpacer} />
      </View>

      {Component !== null ? (
        <ScrollView contentContainerStyle={styles.body}>
          <Component />
        </ScrollView>
      ) : (
        <View style={styles.emptyBox}>
          <Text style={[styles.emptyTitle, { color: theme.textPrimary }]}>插件未接入</Text>
          <Text style={[styles.emptyHint, { color: theme.textSecondary }]}>
            没有找到路径为「{path.length > 0 ? path : '(空)'}」的已启用插件路由。
            {'\n'}请在 src/features/registerAllPlugins.ts 中注册对应插件后重试。
          </Text>
          <Pressable
            style={[styles.emptyButton, { backgroundColor: theme.accent }]}
            onPress={() => {
              router.replace('/');
            }}
          >
            <Text style={[styles.emptyButtonText, { color: theme.onAccent }]}>回到首页</Text>
          </Pressable>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backText: { fontSize: fontSize.subhead },
  headerTitle: { fontSize: fontSize.subhead, fontWeight: '700', flexShrink: 1 },
  headerSpacer: { width: 48 },
  body: { padding: spacing.lg, paddingBottom: spacing.xxl },
  emptyBox: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl },
  emptyTitle: { fontSize: fontSize.title, fontWeight: '700', marginBottom: spacing.sm },
  emptyHint: { fontSize: fontSize.small, lineHeight: 20, textAlign: 'center' },
  emptyButton: {
    marginTop: spacing.lg,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
  },
  emptyButtonText: { fontSize: fontSize.body, fontWeight: '600' },
});