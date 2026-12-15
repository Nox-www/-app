/**
 * app/(tabs)/_layout.tsx
 * --------------------------------------------------------
 * Parro V3.4 悬浮胶囊滑动 TabBar：
 *   - 底部三栏（背词 / 精听 / 我的）等宽对称分布，底层配备独立动画选择框（Selection Pill）
 *   - 点击任一栏目：选择框平滑滑动至目标栏目并切换页面
 *   - 按住底部导航栏左右滑动拖拽：选择框 1:1 跟手平滑滑动，跨栏触发细腻触感反馈，松手自动吸附并切换栏目
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { Tabs, useRouter } from 'expo-router';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { LineIcon, type LineIconName } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';
import { hapticSelection, usePortal } from '@core/ui';

interface Sdk58TabBarProps {
  state: { index: number; routes: Array<{ key: string; name: string }> };
  descriptors: Record<string, { options: { tabBarStyle?: StyleProp<ViewStyle> } }>;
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
  descriptors,
  navigateToTab,
  navigation,
  emitter,
}: Sdk58TabBarProps) {
  const theme = useAppTheme();
  const insets = useSafeAreaInsets();
  const portal = usePortal();
  const router = useRouter();
  const [keyboardVisible, setKeyboardVisible] = useState(false);

  const visibleRoutes = useMemo(
    () => state.routes.filter((r) => Boolean(TAB_META[r.name])),
    [state.routes]
  );

  const currentRouteKey = state.routes[state.index]?.key;
  const activeVisibleIndex = useMemo(() => {
    const idx = visibleRoutes.findIndex((r) => r.key === currentRouteKey);
    return idx >= 0 ? idx : 0;
  }, [currentRouteKey, visibleRoutes]);

  const trackRef = useRef<React.ComponentRef<typeof View>>(null);
  const [trackWidth, setTrackWidth] = useState(0);
  const trackWidthRef = useRef(0);
  const trackPageXRef = useRef<number | null>(null);
  const hasInitPillRef = useRef(false);

  const isDraggingRef = useRef(false);
  const dragBaseXRef = useRef(0);
  const lastDragEndAtRef = useRef(0);
  const hoverIdxRef = useRef(activeVisibleIndex);
  const [dragHoverIndex, setDragHoverIndex] = useState<number | null>(null);

  const pillX = useSharedValue(0);
  const pillScale = useSharedValue(1);

  const tabCount = Math.max(1, visibleRoutes.length);
  const slotWidth = trackWidth > 0 ? trackWidth / tabCount : 0;

  const activeIndexRef = useRef(activeVisibleIndex);
  activeIndexRef.current = activeVisibleIndex;

  const visibleRoutesRef = useRef(visibleRoutes);
  visibleRoutesRef.current = visibleRoutes;

  const updateTrackWindowPosition = useCallback(() => {
    trackRef.current?.measureInWindow((wx) => {
      if (typeof wx === 'number' && Number.isFinite(wx)) {
        trackPageXRef.current = wx;
      }
    });
  }, []);

  const switchToVisibleTab = useCallback(
    (targetIdx: number, withHaptic = true) => {
      const routes = visibleRoutesRef.current;
      const route = routes[targetIdx];
      if (!route) return;

      portal.closeAllExpands();
      if (withHaptic) hapticSelection();

      const focused = targetIdx === activeIndexRef.current;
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
          router.navigate(
            route.name === 'index' ? '/(tabs)' : (`/(tabs)/${route.name}` as never)
          );
        }
      }
    },
    [emitter, navigateToTab, navigation, portal, router]
  );

  const switchToVisibleTabRef = useRef(switchToVisibleTab);
  switchToVisibleTabRef.current = switchToVisibleTab;

  // 当激活栏目变化（点击切换或路由跳转）时，驱动选择框平滑滑向目标槽位
  useEffect(() => {
    hoverIdxRef.current = activeVisibleIndex;
    if (slotWidth <= 0 || isDraggingRef.current) return;
    const targetX = activeVisibleIndex * slotWidth;
    if (!hasInitPillRef.current) {
      hasInitPillRef.current = true;
      pillX.value = targetX;
      return;
    }
    pillX.value = withTiming(targetX, {
      duration: 230,
      easing: Easing.out(Easing.cubic),
    });
  }, [activeVisibleIndex, pillX, slotWidth]);

  const handleTrackLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const w = e.nativeEvent.layout.width;
      if (w <= 0) return;
      trackWidthRef.current = w;
      setTrackWidth(w);
      const sw = w / Math.max(1, visibleRoutesRef.current.length);
      if (!hasInitPillRef.current) {
        hasInitPillRef.current = true;
        pillX.value = activeIndexRef.current * sw;
      } else if (!isDraggingRef.current) {
        pillX.value = activeIndexRef.current * sw;
      }
      updateTrackWindowPosition();
    },
    [pillX, updateTrackWindowPosition]
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, gs) =>
          Math.abs(gs.dx) > 6 && Math.abs(gs.dx) > Math.abs(gs.dy),
        onMoveShouldSetPanResponderCapture: (_, gs) =>
          Math.abs(gs.dx) > 6 && Math.abs(gs.dx) > Math.abs(gs.dy),
        onPanResponderGrant: (_, gs) => {
          if (Platform.OS === 'web' && typeof document !== 'undefined') {
            (document.activeElement as HTMLElement | null)?.blur?.();
          }
          updateTrackWindowPosition();
          const tw = trackWidthRef.current;
          const count = Math.max(1, visibleRoutesRef.current.length);
          const sw = tw > 0 ? tw / count : 0;
          if (sw <= 0) return;

          isDraggingRef.current = true;
          pillScale.value = withTiming(0.975, { duration: 110 });

          const maxOffset = Math.max(0, (count - 1) * sw);
          const pageX = trackPageXRef.current;
          if (pageX !== null) {
            const relStartX = gs.x0 - pageX;
            if (relStartX >= -12 && relStartX <= tw + 12) {
              const touchedSlot = Math.max(
                0,
                Math.min(count - 1, Math.floor(relStartX / sw))
              );
              if (touchedSlot === activeIndexRef.current) {
                dragBaseXRef.current = pillX.value - gs.dx;
              } else {
                const currentRelX = (gs.moveX || gs.x0) - pageX;
                const centered = Math.max(0, Math.min(maxOffset, currentRelX - sw / 2));
                dragBaseXRef.current = centered - gs.dx;
                pillX.value = centered;
              }
            } else {
              dragBaseXRef.current = pillX.value - gs.dx;
            }
          } else {
            dragBaseXRef.current = pillX.value - gs.dx;
          }

          const currentPill = Math.max(0, Math.min(maxOffset, dragBaseXRef.current + gs.dx));
          const initHover = Math.max(
            0,
            Math.min(count - 1, Math.round(currentPill / sw))
          );
          hoverIdxRef.current = initHover;
          setDragHoverIndex(initHover);
        },
        onPanResponderMove: (_, gs) => {
          const tw = trackWidthRef.current;
          const count = Math.max(1, visibleRoutesRef.current.length);
          const sw = tw > 0 ? tw / count : 0;
          if (sw <= 0) return;

          const maxOffset = Math.max(0, (count - 1) * sw);
          const nextX = Math.max(0, Math.min(maxOffset, dragBaseXRef.current + gs.dx));
          pillX.value = nextX;

          const nearestIdx = Math.max(0, Math.min(count - 1, Math.round(nextX / sw)));
          if (nearestIdx !== hoverIdxRef.current) {
            hoverIdxRef.current = nearestIdx;
            setDragHoverIndex(nearestIdx);
            hapticSelection();
          }
        },
        onPanResponderRelease: (_, gs) => {
          const tw = trackWidthRef.current;
          const count = Math.max(1, visibleRoutesRef.current.length);
          const sw = tw > 0 ? tw / count : 0;
          isDraggingRef.current = false;
          lastDragEndAtRef.current = Date.now();
          pillScale.value = withTiming(1, { duration: 150 });

          if (sw <= 0) {
            setDragHoverIndex(null);
            return;
          }

          const projectedX = pillX.value + gs.vx * 42;
          const targetIdx = Math.max(
            0,
            Math.min(count - 1, Math.round(projectedX / sw))
          );
          hoverIdxRef.current = targetIdx;
          setDragHoverIndex(null);

          pillX.value = withTiming(targetIdx * sw, {
            duration: 210,
            easing: Easing.out(Easing.cubic),
          });
          switchToVisibleTabRef.current(targetIdx, targetIdx !== activeIndexRef.current);
        },
        onPanResponderTerminate: () => {
          const tw = trackWidthRef.current;
          const count = Math.max(1, visibleRoutesRef.current.length);
          const sw = tw > 0 ? tw / count : 0;
          isDraggingRef.current = false;
          lastDragEndAtRef.current = Date.now();
          pillScale.value = withTiming(1, { duration: 150 });
          setDragHoverIndex(null);
          if (sw > 0) {
            pillX.value = withTiming(activeIndexRef.current * sw, {
              duration: 190,
              easing: Easing.out(Easing.cubic),
            });
          }
        },
      }),
    [pillScale, pillX, updateTrackWindowPosition]
  );

  const pillAnimStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: pillX.value }, { scale: pillScale.value }],
  }));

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

  const tabBarStyle = StyleSheet.flatten(descriptors[currentRouteKey]?.options.tabBarStyle);
  if (keyboardVisible || tabBarStyle?.display === 'none') return null;

  const highlightedIndex = dragHoverIndex ?? activeVisibleIndex;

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
        <View
          ref={trackRef}
          onLayout={handleTrackLayout}
          style={styles.track}
          {...panResponder.panHandlers}
        >
          {/* 滑动选择框（点击切换平滑过渡，滑动拖拽 1:1 实时跟手） */}
          {slotWidth > 0 && (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.slidingPill,
                {
                  width: slotWidth,
                  backgroundColor: theme.mint,
                },
                pillAnimStyle,
              ]}
            />
          )}

          {visibleRoutes.map((route, index) => {
            const meta = TAB_META[route.name];
            if (!meta) return null;
            const isHighlighted = highlightedIndex === index;

            const onPress = () => {
              if (Date.now() - lastDragEndAtRef.current < 260) return;
              if (slotWidth > 0) {
                pillX.value = withTiming(index * slotWidth, {
                  duration: 230,
                  easing: Easing.out(Easing.cubic),
                });
              }
              switchToVisibleTab(index, true);
            };

            return (
              <Pressable
                key={route.key}
                onPress={onPress}
                hitSlop={4}
                accessibilityRole="tab"
                accessibilityState={{ selected: activeVisibleIndex === index }}
                accessibilityLabel={meta.label}
                style={({ pressed }) => [
                  styles.item,
                  { opacity: pressed && !isDraggingRef.current ? 0.86 : 1 },
                ]}
              >
                <LineIcon
                  name={meta.icon}
                  size={18}
                  color={isHighlighted ? theme.onMint : theme.textSecondary}
                />
                <Text
                  selectable={false}
                  style={[
                    styles.label,
                    {
                      color: isHighlighted ? theme.onMint : theme.textSecondary,
                      fontWeight: isHighlighted ? '700' : '600',
                    },
                  ]}
                  numberOfLines={1}
                >
                  {meta.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

export default function TabsLayout() {
  const theme = useAppTheme();
  return (
    <Tabs
      backBehavior="firstRoute"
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
    borderRadius: radius.pill,
    borderWidth: 1,
    padding: 5,
  },
  track: {
    flexDirection: 'row',
    alignItems: 'center',
    position: 'relative',
    height: 42,
    ...(Platform.OS === 'web' ? ({ userSelect: 'none', cursor: 'pointer' } as object) : {}),
  },
  slidingPill: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: radius.pill,
  },
  item: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 42,
    borderRadius: radius.pill,
    zIndex: 1,
  },
  label: {
    fontSize: 13,
    ...(Platform.OS === 'web' ? ({ userSelect: 'none' } as object) : {}),
  },
});
