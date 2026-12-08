/**
 * app/(tabs)/_layout.tsx
 * --------------------------------------------------------
 * 按图1手绘批注：取消传统底部 Tab 导航栏，启动即直达首界面列表背词页。
 * 保留 (tabs) 分组路由以兼容已有跳转路径（/、/books、/profile）。
 */

import React from 'react';
import { Stack } from 'expo-router';
import { useAppTheme } from '@core/state/appStore';

export default function TabsGroupStackLayout() {
  const theme = useAppTheme();

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        animation: 'slide_from_right',
        animationDuration: 230,
        gestureEnabled: true,
        contentStyle: { backgroundColor: theme.bg },
      }}
    >
      <Stack.Screen name="index" options={{ title: '首界面', animation: 'fade' }} />
      <Stack.Screen name="books" options={{ title: '学习计划', animation: 'slide_from_right' }} />
      <Stack.Screen name="profile" options={{ title: '个人中心', animation: 'slide_from_left' }} />
    </Stack>
  );
}
