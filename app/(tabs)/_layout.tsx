/**
 * app/(tabs)/_layout.tsx
 * --------------------------------------------------------
 * Parro V3.2 悬浮胶囊 TabBar（4 项：背词 / 精听 / AI 教练 / 我的）：
 *   - 选中态严格使用浅马卡龙底 theme.mint + 深墨字 theme.onMint（§1.1 粉质轻表面）
 *   - 浅色使用柔光阴影 floatingShadow(theme)，深色关闭阴影改用 1px cardBorder
 *   - 切换 Tab 触发轻触感反馈并自动关闭任意已展开的 CapsuleExpand 浮层
 */

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Tabs } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { LineIcon, type LineIconName } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';
import { hapticSelection, usePortal } from '@core/ui';

interface BottomTabBarProps {
  state: { index: number; routes: { key: string; name: string }[] };
  navigation: {
    emit: (e: {
      type: 'tabPress';
      target: string;
      canPreventDefault: true;
    }) => { defaultPrevented: boolean };
    navigate: (name: string) => void;
  };
}

const TAB_META: Record<string, { label: string; icon: LineIconName }> = {
  index: { label: '背词', icon: 'layers' },
  listen: { label: '精听', icon: 'headphones' },
  coach: { label: 'AI 教练', icon: 'message-circle' },
  profile: { label: '我的', icon: 'user' },
};

function ParroFloatingTabBar({ state, navigation }: BottomTabBarProps) {
  const theme = useAppTheme();
  const insets = useSafeAreaInsets();
  const portal = usePortal();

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
            const event = navigation.emit({
              type: 'tabPress',
              target: route.key,
              canPreventDefault: true,
            });
            if (!focused && !event.defaultPrevented) {
              navigation.navigate(route.name);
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
      tabBar={(props) => <ParroFloatingTabBar {...(props as unknown as BottomTabBarProps)} />}
      screenOptions={{
        headerShown: false,
        animation: 'shift',
        sceneStyle: { backgroundColor: theme.bg },
      }}
    >
      <Tabs.Screen name="index" options={{ title: '背词' }} />
      <Tabs.Screen name="listen" options={{ title: '精听' }} />
      <Tabs.Screen name="coach" options={{ title: 'AI 教练' }} />
      <Tabs.Screen name="profile" options={{ title: '我的' }} />
      <Tabs.Screen name="books" options={{ href: null, title: '词书与学习计划' }} />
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
