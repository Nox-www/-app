/**
 * app/(tabs)/_layout.tsx
 * --------------------------------------------------------
 * Parro V3.2 悬浮胶囊 TabBar（修复 Expo SDK 58 createStandardBottomTabNavigator 跳转接口）：
 *   - Expo SDK 58 Tabs 的 tabBar 回调传入 { state, emitter, navigateToTab, insets }（无旧版 navigation）
 *   - 切换 Tab 调用 navigateToTab(route.key)，并兼容 router.navigate 兜底，确保四页 100% 可点击切换
 */

import React, { useEffect, useState } from 'react';
import { Keyboard, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Tabs, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { LineIcon, type LineIconName } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';
import { hapticSelection, usePortal } from '@core/ui';

interface Sdk58TabBarProps {
  state: { index: number; routes: Array<{ key: string; name: string }> };
  navigateToTab?: (routeKey: string) => void;
  navigation?: {
    emit?: (e: {
      type: 'tabPress';
      target: string;
      canPreventDefault: true;
    }) => { defaultPrevented: boolean };
    navigate?: (name: string) => void;
  };
  emitter?: {
    emit: (e: {
      type: 'tabPress';
      target: string;
      canPreventDefault: true;
    }) => { defaultPrevented: boolean };
  };
}

const TAB_META: Record<string, { label: string; icon: LineIconName }> = {
  index: { label: '背词', icon: 'layers' },
  listen: { label: '精听', icon: 'headphones' },
  profile: { label: '我的', icon: 'user' },
};

function ParroFloatingTabBar({
  state,
  navigateToTab,
  navigation,
  emitter,
}: Sdk58TabBarProps) {
  const theme = useAppTheme();
  const insets = useSafeAreaInsets();
  const portal = usePortal();
  const router = useRouter();
  const [keyboardVisible, setKeyboardVisible] = useState(false);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    const showEv = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEv = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const subShow = Keyboard.addListener(showEv, () => setKeyboardVisible(true));
    const subHide = Keyboard.addListener(hideEv, () => setKeyboardVisible(false));
    return () => {
      subShow.remove();
      subHide.remove();
    };
  }, []);

  if (keyboardVisible) return null;

  return (
    <View
      style={[
        styles.wrap,
        { backgroundColor: theme.bg, paddingBottom: Math.max(insets.bottom, 10) },
      ]}
    >
      <View
        style={[
          styles.bar,
          floatingShadow(theme),
          {
            backgroundColor: theme.glassBg,
            borderColor: theme.mode === 'dark' ? theme.cardBorder : theme.glassBorder,
          },
        ]}
      >
        {state.routes.map((route, index) => {
          const meta = TAB_META[route.name];
          if (!meta) return null;
          const focused = state.index === index;

          const onPress = () => {
            portal.closeAllExpands();
            hapticSelection();

            const event = emitter
              ? emitter.emit({ type: 'tabPress', target: route.key, canPreventDefault: true })
              : navigation?.emit
                ? navigation.emit({ type: 'tabPress', target: route.key, canPreventDefault: true })
                : { defaultPrevented: false };

            if (!focused && !event.defaultPrevented) {
              if (typeof navigateToTab === 'function') {
                navigateToTab(route.key);
              } else if (typeof navigation?.navigate === 'function') {
                navigation.navigate(route.name);
              } else {
                router.navigate(route.name === 'index' ? '/(tabs)' : (`/(tabs)/${route.name}` as any));
              }
            }
          };

          return (
            <Pressable
              key={route.key}
              onPress={onPress}
              hitSlop={4}
              accessibilityRole="tab"
              accessibilityState={{ selected: focused }}
              accessibilityLabel={meta.label}
              style={({ pressed }) => [
                styles.item,
                focused && { backgroundColor: theme.mint },
                { transform: [{ scale: pressed ? 0.96 : 1 }] },
              ]}
            >
              <LineIcon
                name={meta.icon}
                size={20}
                color={focused ? theme.onMint : theme.textSecondary}
              />
              {focused ? (
                <Text style={[styles.label, { color: theme.onMint }]} numberOfLines={1}>
                  {meta.label}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export default function TabsLayout() {
  const theme = useAppTheme();
  return (
    <Tabs
      tabBar={(props) => <ParroFloatingTabBar {...(props as unknown as Sdk58TabBarProps)} />}
      screenOptions={{
        headerShown: false,
        animation: 'shift',
        sceneStyle: { backgroundColor: theme.bg },
      }}
    >
      <Tabs.Screen name="index" options={{ title: '背词' }} />
      <Tabs.Screen name="listen" options={{ title: '精听' }} />
      <Tabs.Screen name="coach" options={{ href: null }} />
      <Tabs.Screen name="profile" options={{ title: '我的' }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: 20,
    paddingTop: 4,
  },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: radius.pill,
    borderWidth: 1,
    padding: 5,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 42,
    minWidth: 50,
    paddingHorizontal: 15,
    borderRadius: radius.pill,
  },
  label: {
    fontSize: 13,
    fontWeight: '700',
  },
});
