/**
 * src/core/ui/CapsuleExpand.tsx
 * --------------------------------------------------------
 * Parro V3.2 等高浮层展开组件（自然顺滑方向展开，彻底移除放大缩小的弹跳动效）：
 *   - direction="right"：从左向右平滑滑出（如 [List 1] 与 [»] 右侧滑出当日单元列表）
 *   - direction="left" ：从右向左平滑滑出
 *   - direction="up"   ：向上平滑滑出（如播放坞 ⟲ / 1.0x）
 *   - direction="down" ：向下平滑展开可滚动下拉弹窗（如右上角日期 ⌄ 向下展开，内部滑动选日期）
 * 严格保持三条布局红线：父栏高度 0 变化 + Portal 顶层浮层渲染 + 无多余大托盘。
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Dimensions,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { LineIcon, type LineIconName } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';

import { hapticSelection } from './haptics';
import { usePortal } from './PortalHost';

export interface CapsuleExpandOption {
  id: string;
  label: string;
  subLabel?: string;
  icon?: LineIconName;
  active?: boolean;
  dot?: boolean;
  keepOpen?: boolean;
  tone?: 'default' | 'danger' | 'peach';
  onPress: () => void;
}

export type ExpandDirection = 'right' | 'left' | 'up' | 'down';

export interface CapsuleExpandProps {
  direction?: ExpandDirection;
  capsuleHeight?: number;
  /** direction="down" 时的下拉面板宽度（默认 168）与最大高度（默认 248） */
  dropdownWidth?: number;
  dropdownMaxHeight?: number;
  /** 可选统一胶囊宽度（用于倍速 / 循环等需要所有选项等宽对齐的浮层） */
  uniformOptionWidth?: number;
  options: readonly CapsuleExpandOption[];
  renderTrigger: (args: { open: boolean; toggle: () => void }) => React.ReactNode;
  onOpenChange?: (open: boolean) => void;
  closeOnSelect?: boolean;
  gap?: number;
}

interface AnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 方向性自然平滑滑入容器（无弹性过冲、无放大缩小） */
function DirectionalSlide({
  direction,
  fullWidth = false,
  children,
}: {
  direction: ExpandDirection;
  fullWidth?: boolean;
  children: React.ReactNode;
}) {
  const progress = useSharedValue(0);

  useEffect(() => {
    progress.value = withTiming(1, {
      duration: 185,
      easing: Easing.out(Easing.cubic),
    });
  }, [progress]);

  const animatedStyle = useAnimatedStyle(() => {
    const p = progress.value;
    if (direction === 'right') {
      return {
        opacity: p,
        transform: [{ translateX: (1 - p) * -44 }],
      };
    }
    if (direction === 'left') {
      return {
        opacity: p,
        transform: [{ translateX: (1 - p) * 44 }],
      };
    }
    if (direction === 'up') {
      return {
        opacity: p,
        transform: [{ translateY: (1 - p) * 14 }],
      };
    }
    return {
      opacity: p,
      transform: [{ translateY: (1 - p) * -10 }],
    };
  });

  return (
    <Animated.View style={[fullWidth ? { width: '100%', flex: 1 } : null, animatedStyle]}>
      {children}
    </Animated.View>
  );
}

export function CapsuleExpand({
  direction = 'right',
  capsuleHeight = 36,
  dropdownWidth = 172,
  dropdownMaxHeight = 256,
  uniformOptionWidth,
  options,
  renderTrigger,
  onOpenChange,
  closeOnSelect = true,
  gap = 10,
}: CapsuleExpandProps) {
  const theme = useAppTheme();
  const portal = usePortal();
  const uid = useId();
  const portalKey = `capsule_expand_${uid}`;

  const triggerRef = useRef<any>(null);
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<AnchorRect | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    portal.releaseActiveExpand(portalKey);
    onOpenChange?.(false);
  }, [onOpenChange, portal, portalKey]);

  const toggle = useCallback(() => {
    if (open) {
      close();
      return;
    }
    const node = triggerRef.current;
    if (!node) return;

    const applyRect = (x: number, y: number, width: number, height: number) => {
      hapticSelection();
      setRect({ x, y, width, height });
      setOpen(true);
      portal.claimActiveExpand(portalKey, close);
      onOpenChange?.(true);
    };

    if (typeof node.measureInWindow === 'function') {
      node.measureInWindow((x: number, y: number, width: number, height: number) => {
        applyRect(x, y, width, height);
      });
    } else if (typeof node.getBoundingClientRect === 'function') {
      const r = node.getBoundingClientRect();
      applyRect(r.left, r.top, r.width, r.height);
    }
  }, [close, onOpenChange, open, portal, portalKey]);

  useEffect(() => {
    return () => {
      portal.unmount(portalKey);
      portal.releaseActiveExpand(portalKey);
    };
  }, [portal, portalKey]);

  useEffect(() => {
    if (!open || Platform.OS !== 'web' || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [close, open]);

  useEffect(() => {
    if (!open || !rect || options.length === 0) {
      portal.unmount(portalKey);
      return;
    }

    const screen = Dimensions.get('window');
    const centerY = rect.y + rect.height / 2;
    const topY = Math.round(centerY - capsuleHeight / 2);
    const shadow = floatingShadow(theme);

    const renderPill = (opt: CapsuleExpandOption) => {
      let bgColor = theme.card;
      let textColor = theme.textPrimary;
      let borderColor = theme.cardBorder;

      if (opt.active) {
        bgColor = theme.mint;
        textColor = theme.onMint;
        borderColor = theme.accent;
      } else if (opt.tone === 'danger') {
        bgColor = theme.semantic.pink.bg;
        textColor = theme.semantic.pink.fg;
        borderColor = theme.semantic.pink.border;
      } else if (opt.tone === 'peach') {
        bgColor = theme.semantic.peach.bg;
        textColor = theme.semantic.peach.fg;
        borderColor = theme.semantic.peach.border;
      }

      return (
        <Pressable
          key={opt.id}
          hitSlop={4}
          onPress={() => {
            hapticSelection();
            opt.onPress();
            if (closeOnSelect && !opt.keepOpen) close();
          }}
          style={({ pressed }) => [
            styles.pill,
            shadow,
            {
              height: capsuleHeight,
              ...(uniformOptionWidth
                ? {
                    width: uniformOptionWidth,
                    justifyContent: 'center' as const,
                    paddingHorizontal: 4,
                  }
                : {}),
              backgroundColor: bgColor,
              borderColor,
              opacity: pressed ? 0.85 : 1,
            },
          ]}
        >
          {opt.icon ? <LineIcon name={opt.icon} size={15} color={textColor} /> : null}
          <Text style={[styles.pillText, { color: textColor }]} numberOfLines={1}>
            {opt.label}
          </Text>
          {opt.dot ? (
            <View
              style={[styles.dot, { backgroundColor: opt.active ? theme.onMint : theme.accent }]}
            />
          ) : null}
        </Pressable>
      );
    };

    let overlayContent: React.ReactNode = null;

    if (direction === 'down') {
      // 向下展开可滚动列表弹窗（按触发器位置自动左对齐或右对齐）
      const topOffset = rect.y + rect.height + gap;
      const isOnRightHalf = rect.x + rect.width / 2 > screen.width / 2;
      const preferredLeft = isOnRightHalf ? rect.x + rect.width - dropdownWidth : rect.x;
      const clampedLeft = Math.max(
        16,
        Math.min(screen.width - dropdownWidth - 16, preferredLeft)
      );

      overlayContent = (
        <View
          pointerEvents="box-none"
          style={[
            styles.dropdownHost,
            {
              top: topOffset,
              left: clampedLeft,
              width: dropdownWidth,
            },
          ]}
        >
          <DirectionalSlide direction="down">
            <View
              style={[
                styles.dropdownCard,
                shadow,
                {
                  maxHeight: dropdownMaxHeight,
                  backgroundColor: theme.card,
                  borderColor: theme.cardBorder,
                },
              ]}
            >
              <ScrollView
                showsVerticalScrollIndicator={false}
                contentContainerStyle={styles.dropdownScroll}
              >
                {options.map((opt) => {
                  const active = opt.active === true;
                  return (
                    <Pressable
                      key={opt.id}
                      onPress={() => {
                        hapticSelection();
                        opt.onPress();
                        if (closeOnSelect && !opt.keepOpen) close();
                      }}
                      style={({ pressed }) => [
                        styles.dropdownRow,
                        {
                          backgroundColor: active
                            ? theme.mint
                            : pressed
                              ? theme.sunken
                              : 'transparent',
                        },
                      ]}
                    >
                      <View style={styles.dropdownRowLeft}>
                        <Text
                          style={[
                            styles.dropdownLabel,
                            {
                              color: active ? theme.onMint : theme.textPrimary,
                              fontWeight: active ? '700' : '500',
                            },
                          ]}
                          numberOfLines={1}
                        >
                          {opt.label}
                        </Text>
                        {opt.subLabel ? (
                          <Text
                            style={[
                              styles.dropdownSub,
                              { color: active ? theme.onMint : theme.textTertiary },
                            ]}
                            numberOfLines={1}
                          >
                            {opt.subLabel}
                          </Text>
                        ) : null}
                      </View>
                      {active ? (
                        <LineIcon name="check" size={14} color={theme.onMint} />
                      ) : opt.dot ? (
                        <View style={[styles.dot, { backgroundColor: theme.accent }]} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          </DirectionalSlide>
        </View>
      );
    } else if (direction === 'up') {
      const bottomOffset = Math.max(12, screen.height - rect.y + gap);
      const centerX = rect.x + rect.width / 2;
      const estimatedWidth = uniformOptionWidth ?? 104;
      const leftX = Math.max(
        12,
        Math.min(screen.width - estimatedWidth - 12, centerX - estimatedWidth / 2)
      );

      overlayContent = (
        <View
          pointerEvents="box-none"
          style={[styles.upColumn, { left: leftX, bottom: bottomOffset }]}
        >
          <DirectionalSlide direction="up">
            <View style={{ alignItems: 'center', gap }}>{options.map(renderPill)}</View>
          </DirectionalSlide>
        </View>
      );
    } else if (direction === 'left') {
      const rightEdge = Math.max(12, screen.width - rect.x + gap);
      const maxAvailableW = Math.max(80, rect.x - gap - 16);

      overlayContent = (
        <View
          pointerEvents="box-none"
          style={[
            styles.horizontalHost,
            {
              top: topY - 8,
              right: rightEdge,
              width: maxAvailableW,
              height: capsuleHeight + 16,
              justifyContent: 'flex-end',
              overflow: 'hidden',
            },
          ]}
        >
          <DirectionalSlide direction="left" fullWidth>
            <ScrollView
              horizontal
              nestedScrollEnabled
              bounces={false}
              showsHorizontalScrollIndicator={false}
              style={{ width: '100%' }}
              contentContainerStyle={[
                styles.horizontalRow,
                { gap: 6, paddingVertical: 8, flexGrow: 1, justifyContent: 'flex-end' },
              ]}
            >
              {options.map(renderPill)}
            </ScrollView>
          </DirectionalSlide>
        </View>
      );
    } else {
      // direction === 'right'：严格限定视口 width=maxAvailableW，横向超出即可顺滑左右滑动
      const leftEdge = Math.max(12, Math.min(screen.width - 96, rect.x + rect.width + gap));
      const maxAvailableW = Math.max(80, screen.width - leftEdge - 16);

      overlayContent = (
        <View
          pointerEvents="box-none"
          style={[
            styles.horizontalHost,
            {
              top: topY - 8,
              left: leftEdge,
              width: maxAvailableW,
              height: capsuleHeight + 16,
              overflow: 'hidden',
            },
          ]}
        >
          <DirectionalSlide direction="right" fullWidth>
            <ScrollView
              horizontal
              nestedScrollEnabled
              bounces={false}
              showsHorizontalScrollIndicator={false}
              style={{ width: '100%' }}
              contentContainerStyle={[styles.horizontalRow, { gap: 6, paddingVertical: 8 }]}
            >
              {options.map(renderPill)}
            </ScrollView>
          </DirectionalSlide>
        </View>
      );
    }

    portal.mount(
      portalKey,
      <Animated.View
        entering={FadeIn.duration(110)}
        exiting={FadeOut.duration(100)}
        style={StyleSheet.absoluteFill}
        pointerEvents="box-none"
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={close} />
        {overlayContent}
      </Animated.View>
    );
  }, [
    capsuleHeight,
    close,
    closeOnSelect,
    direction,
    dropdownMaxHeight,
    dropdownWidth,
    gap,
    open,
    options,
    portal,
    portalKey,
    rect,
    theme,
  ]);

  return (
    <View ref={triggerRef} collapsable={false}>
      {renderTrigger({ open, toggle })}
    </View>
  );
}

const styles = StyleSheet.create({
  horizontalHost: {
    position: 'absolute',
    flexDirection: 'row',
    alignItems: 'center',
  },
  horizontalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 2,
  },
  upColumn: {
    position: 'absolute',
    alignItems: 'center',
  },
  dropdownHost: {
    position: 'absolute',
  },
  dropdownCard: {
    borderRadius: radius.lg,
    borderWidth: 1,
    overflow: 'hidden',
  },
  dropdownScroll: {
    padding: 6,
    gap: 2,
  },
  dropdownRow: {
    height: 40,
    borderRadius: radius.md,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  dropdownRowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  dropdownLabel: {
    fontSize: 13,
  },
  dropdownSub: {
    fontSize: 11,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingHorizontal: 13,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  pillText: {
    fontSize: 13,
    fontWeight: '600',
  },
  dot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
});
