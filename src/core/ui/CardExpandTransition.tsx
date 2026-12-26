/**
 * src/core/ui/CardExpandTransition.tsx
 * --------------------------------------------------------
 * Parro 全应用统一的「卡片方框 GPU 零重排放大铺满全局」动效引擎（FLIP 架构）：
 *   - 绝不动画化 left / top / width / height / borderWidth（避免 Android 每帧触发 Yoga 布局与 requestLayout 卡顿）；
 *   - 仅在 UI/GPU 合成线程动画化 transform (translateX / translateY / scaleX / scaleY) 与 opacity；
 *   - 打开路由前先起飞 2 帧再挂载目标页，彻底避开目标页首帧挂载抢占动画帧导致的掉帧卡顿；
 *   - 返回时自动记忆来源卡片方框位置，流畅原路缩回对应卡片。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler, Dimensions, StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import { useFocusEffect, useRouter } from 'expo-router';

import { useAppTheme } from '@core/state/appStore';

import { hapticSelection } from './haptics';
import { usePortal } from './PortalHost';

export interface CardRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlipCardTransform {
  startTx: number;
  startTy: number;
  startSx: number;
  startSy: number;
}

/**
 * 纯数学 FLIP 变换计算：把固定全屏的 GPU 盒在首帧精确压回被点卡片方框的位置与尺寸。
 * 零布局属性变动，100% 纯 GPU 矩阵合成。
 */
export function computeFlipCardTransform(
  origin: CardRect,
  host: { width: number; height: number }
): FlipCardTransform {
  const safeHostW = Math.max(1, host.width);
  const safeHostH = Math.max(1, host.height);
  const safeW = Math.max(24, origin.width);
  const safeH = Math.max(24, origin.height);
  return {
    startTx: origin.x + safeW / 2 - safeHostW / 2,
    startTy: origin.y + safeH / 2 - safeHostH / 2,
    startSx: Math.max(0.1, Math.min(1, safeW / safeHostW)),
    startSy: Math.max(0.06, Math.min(1, safeH / safeHostH)),
  };
}

interface StoredCardOrigin {
  routeKey: string;
  rect: CardRect;
  host: { width: number; height: number };
  cardColor: string;
}

interface ExpandLaunchPayload {
  routeKey: string;
  rect: CardRect;
  host: { width: number; height: number };
  cardColor: string;
  onNavigate: () => void;
}

interface CollapseLaunchPayload {
  origin: StoredCardOrigin;
  onGoBack: () => void;
}

interface HostHandlers {
  runExpand: (payload: ExpandLaunchPayload) => void;
  runCollapse: (payload: CollapseLaunchPayload) => void;
}

let activeHost: HostHandlers | null = null;
const originByRoute = new Map<string, StoredCardOrigin>();

export function hasStoredCardOrigin(routeKey: string): boolean {
  return originByRoute.has(routeKey);
}

/** 挂载在 app/_layout.tsx 的顶层 GPU 过渡宿主（闲置时返回 null，零渲染开销） */
export function CardExpandHost() {
  const theme = useAppTheme();
  const [visible, setVisible] = useState(false);
  const [shellColor, setShellColor] = useState(theme.card);

  const progress = useSharedValue(0);
  const shellOpacity = useSharedValue(0);
  const scrimOpacity = useSharedValue(0);
  const startTx = useSharedValue(0);
  const startTy = useSharedValue(0);
  const startSx = useSharedValue(0.45);
  const startSy = useSharedValue(0.22);

  const timerA = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timerB = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafA = useRef<number | null>(null);
  const rafB = useRef<number | null>(null);

  const clearScheduled = useCallback(() => {
    if (timerA.current) {
      clearTimeout(timerA.current);
      timerA.current = null;
    }
    if (timerB.current) {
      clearTimeout(timerB.current);
      timerB.current = null;
    }
    if (rafA.current !== null) {
      cancelAnimationFrame(rafA.current);
      rafA.current = null;
    }
    if (rafB.current !== null) {
      cancelAnimationFrame(rafB.current);
      rafB.current = null;
    }
  }, []);

  useEffect(() => {
    activeHost = {
      runExpand(payload) {
        clearScheduled();
        originByRoute.set(payload.routeKey, {
          routeKey: payload.routeKey,
          rect: payload.rect,
          host: payload.host,
          cardColor: payload.cardColor,
        });

        const flip = computeFlipCardTransform(payload.rect, payload.host);
        startTx.value = flip.startTx;
        startTy.value = flip.startTy;
        startSx.value = flip.startSx;
        startSy.value = flip.startSy;
        progress.value = 0;
        shellOpacity.value = 1;
        scrimOpacity.value = 0;
        setShellColor(payload.cardColor);
        setVisible(true);

        // 第 1 帧即在 GPU 线程起飞放大
        progress.value = withTiming(1, {
          duration: 215,
          easing: Easing.bezier(0.22, 1, 0.36, 1),
        });
        scrimOpacity.value = withTiming(0.16, {
          duration: 130,
          easing: Easing.out(Easing.quad),
        });

        // 延迟 2 帧再挂载目标页，让卡片放大起手全程满帧无卡顿
        rafA.current = requestAnimationFrame(() => {
          rafA.current = null;
          rafB.current = requestAnimationFrame(() => {
            rafB.current = null;
            payload.onNavigate();
          });
        });

        // 铺满后轻柔淡出卡片壳，露出已就绪的目标页
        timerA.current = setTimeout(() => {
          timerA.current = null;
          shellOpacity.value = withTiming(0, {
            duration: 115,
            easing: Easing.out(Easing.quad),
          });
          scrimOpacity.value = withTiming(0, { duration: 100 });
          timerB.current = setTimeout(() => {
            timerB.current = null;
            setVisible(false);
          }, 125);
        }, 205);
      },

      runCollapse(payload) {
        clearScheduled();
        const flip = computeFlipCardTransform(payload.origin.rect, payload.origin.host);
        startTx.value = flip.startTx;
        startTy.value = flip.startTy;
        startSx.value = flip.startSx;
        startSy.value = flip.startSy;
        progress.value = 1;
        shellOpacity.value = 0.94;
        scrimOpacity.value = 0.14;
        setShellColor(payload.origin.cardColor);
        setVisible(true);

        // 先切回底层页，再由 GPU 壳平滑缩回原卡片方框
        payload.onGoBack();

        progress.value = withTiming(0, {
          duration: 210,
          easing: Easing.bezier(0.32, 0, 0.2, 1),
        });
        scrimOpacity.value = withTiming(0, { duration: 170 });
        shellOpacity.value = withDelay(
          135,
          withTiming(0, { duration: 80, easing: Easing.out(Easing.quad) })
        );

        timerA.current = setTimeout(() => {
          timerA.current = null;
          setVisible(false);
        }, 225);
      },
    };
    return () => {
      clearScheduled();
      activeHost = null;
    };
  }, [clearScheduled, progress, scrimOpacity, shellOpacity, startSx, startSy, startTx, startTy]);

  const scrimStyle = useAnimatedStyle(() => ({
    opacity: scrimOpacity.value,
  }));

  const shellStyle = useAnimatedStyle(() => {
    const p = progress.value;
    return {
      opacity: shellOpacity.value,
      transform: [
        { translateX: interpolate(p, [0, 1], [startTx.value, 0]) },
        { translateY: interpolate(p, [0, 1], [startTy.value, 0]) },
        { scaleX: interpolate(p, [0, 1], [startSx.value, 1]) },
        { scaleY: interpolate(p, [0, 1], [startSy.value, 1]) },
      ],
    };
  });

  if (!visible) return null;

  return (
    <View pointerEvents="none" style={styles.hostOverlay}>
      <Animated.View style={[styles.scrim, scrimStyle]} />
      <Animated.View
        style={[
          styles.gpuShell,
          {
            backgroundColor: shellColor,
            borderColor: theme.cardBorder,
          },
          shellStyle,
        ]}
      />
    </View>
  );
}

/** 任意卡片页点击后以 GPU 方框放大铺满全局进入目标路由 */
export function useCardExpandNav() {
  const portal = usePortal();
  const theme = useAppTheme();

  const expandFromNode = useCallback(
    (
      node: any,
      routeKey: string,
      onNavigate: () => void,
      options?: { cardColor?: string }
    ) => {
      hapticSelection();
      const cardColor = options?.cardColor ?? theme.card;
      if (!activeHost || !node) {
        onNavigate();
        return;
      }
      portal.measureAnchor(node, (measured) => {
        if (!activeHost || measured.width <= 0 || measured.height <= 0) {
          onNavigate();
          return;
        }
        const win = Dimensions.get('window');
        activeHost.runExpand({
          routeKey,
          rect: {
            x: measured.x,
            y: measured.y,
            width: measured.width,
            height: measured.height,
          },
          host: {
            width: measured.hostWidth > 0 ? measured.hostWidth : win.width,
            height: measured.hostHeight > 0 ? measured.hostHeight : win.height,
          },
          cardColor,
          onNavigate,
        });
      });
    },
    [portal, theme.card]
  );

  return { expandFromNode };
}

/** 目标二级页返回时自动原路缩回原卡片方框（兼容左上角返回键与 Android 侧滑返回） */
export function useCardCollapseBack(routeKey: string, fallbackRoute: string) {
  const router = useRouter();
  const collapsingRef = useRef(false);

  const goBack = useCallback(() => {
    if (collapsingRef.current) return;
    const saved = originByRoute.get(routeKey);
    const doBack = () => {
      if (router.canGoBack()) router.back();
      else router.replace(fallbackRoute as never);
    };
    if (saved && activeHost) {
      collapsingRef.current = true;
      originByRoute.delete(routeKey);
      activeHost.runCollapse({
        origin: saved,
        onGoBack: doBack,
      });
      setTimeout(() => {
        collapsingRef.current = false;
      }, 260);
      return;
    }
    doBack();
  }, [fallbackRoute, routeKey, router]);

  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        if (!originByRoute.has(routeKey)) return false;
        goBack();
        return true;
      });
      return () => sub.remove();
    }, [goBack, routeKey])
  );

  return goBack;
}

const styles = StyleSheet.create({
  hostOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 999,
  },
  scrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#0F1C28',
  },
  gpuShell: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
