/**
 * src/core/ui/CapsuleExpand.tsx
 * --------------------------------------------------------
 * Parro V3.2 全局标准「等高胶囊外展」组件（严格遵守 design_system.md §3.2 三条红线）：
 *   红线 ①：父栏高度写死，展开与收起前后父栏高度变化为 0px
 *   红线 ②：通过 PortalHost + measureInWindow 脱离文档流绝对定位浮层渲染
 *   红线 ③：严禁外包大一圈托盘！每颗弹出项均为与触发胶囊严格等高（默认 36px）的独立 pill 胶囊
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Dimensions,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  FadeIn,
  FadeOut,
  ZoomIn,
} from 'react-native-reanimated';

import { LineIcon, type LineIconName } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { floatingShadow, radius } from '@core/theme/theme';

import { hapticSelection } from './haptics';
import { usePortal } from './PortalHost';

export interface CapsuleExpandOption {
  id: string;
  label: string;
  icon?: LineIconName;
  active?: boolean;
  /** 可选小圆点标记（如日期胶囊有复习任务） */
  dot?: boolean;
  tone?: 'default' | 'danger' | 'peach';
  onPress: () => void;
}

export type ExpandDirection = 'right' | 'left' | 'up';

export interface CapsuleExpandProps {
  /** 展开方向：默认向右同轴，靠右触发器向左同轴，底部播放坞向上竖列 */
  direction?: ExpandDirection;
  /** 胶囊固定高度（默认 36px，顶栏日期可传 32px） */
  capsuleHeight?: number;
  /** 展开出的独立胶囊项 */
  options: readonly CapsuleExpandOption[];
  /** 触发器渲染函数 */
  renderTrigger: (args: { open: boolean; toggle: () => void }) => React.ReactNode;
  /** 受控/回调通知父组件（例如展开时淡出被遮挡的右侧按钮） */
  onOpenChange?: (open: boolean) => void;
  /** 选中某一项后是否自动收起（默认 true） */
  closeOnSelect?: boolean;
  /** 与触发器边缘间距（默认 6px） */
  gap?: number;
}

interface AnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function CapsuleExpand({
  direction = 'right',
  capsuleHeight = 36,
  options,
  renderTrigger,
  onOpenChange,
  closeOnSelect = true,
  gap = 6,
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
    if (!node || typeof node.measureInWindow !== 'function') {
      return;
    }
    node.measureInWindow((x: number, y: number, width: number, height: number) => {
      hapticSelection();
      setRect({ x, y, width, height });
      setOpen(true);
      portal.claimActiveExpand(portalKey, close);
      onOpenChange?.(true);
    });
  }, [close, onOpenChange, open, portal, portalKey]);

  // 组件卸载时确保清理浮层
  useEffect(() => {
    return () => {
      portal.unmount(portalKey);
      portal.releaseActiveExpand(portalKey);
    };
  }, [portal, portalKey]);

  // 将弹出胶囊渲染至顶层 PortalHost（完全脱离文档流）
  useEffect(() => {
    if (!open || !rect || options.length === 0) {
      portal.unmount(portalKey);
      return;
    }

    const screen = Dimensions.get('window');
    const centerY = rect.y + rect.height / 2;
    const topY = Math.round(centerY - capsuleHeight / 2);
    const shadow = floatingShadow(theme);

    const renderPill = (opt: CapsuleExpandOption, index: number) => {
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
        <Animated.View
          key={opt.id}
          entering={ZoomIn.delay(index * 35).springify().damping(19).stiffness(260)}
          exiting={FadeOut.duration(110)}
        >
          <Pressable
            hitSlop={4}
            onPress={() => {
              hapticSelection();
              opt.onPress();
              if (closeOnSelect) close();
            }}
            style={({ pressed }) => [
              styles.pill,
              shadow,
              {
                height: capsuleHeight,
                backgroundColor: bgColor,
                borderColor,
                transform: [{ scale: pressed ? 0.96 : 1 }],
              },
            ]}
          >
            {opt.icon ? <LineIcon name={opt.icon} size={15} color={textColor} /> : null}
            <Text style={[styles.pillText, { color: textColor }]} numberOfLines={1}>
              {opt.label}
            </Text>
            {opt.dot ? (
              <View style={[styles.dot, { backgroundColor: opt.active ? theme.onMint : theme.accent }]} />
            ) : null}
          </Pressable>
        </Animated.View>
      );
    };

    let overlayContent: React.ReactNode = null;

    if (direction === 'up') {
      const bottomOffset = Math.max(12, screen.height - rect.y + gap);
      const centerX = rect.x + rect.width / 2;
      const estimatedWidth = 104;
      const leftX = Math.max(12, Math.min(screen.width - estimatedWidth - 12, centerX - estimatedWidth / 2));

      overlayContent = (
        <View
          pointerEvents="box-none"
          style={[
            styles.upColumn,
            {
              left: leftX,
              bottom: bottomOffset,
              gap,
            },
          ]}
        >
          {options.map((opt, idx) => renderPill(opt, options.length - 1 - idx))}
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
              top: topY,
              right: rightEdge,
              maxWidth: maxAvailableW,
              height: capsuleHeight + 16,
              marginTop: -8,
              justifyContent: 'flex-end',
            },
          ]}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={[styles.horizontalRow, { gap, paddingVertical: 8 }]}
          >
            {options.map((opt, idx) => renderPill(opt, idx))}
          </ScrollView>
        </View>
      );
    } else {
      // direction === 'right'
      const leftEdge = rect.x + rect.width + gap;
      const maxAvailableW = Math.max(80, screen.width - leftEdge - 16);

      overlayContent = (
        <View
          pointerEvents="box-none"
          style={[
            styles.horizontalHost,
            {
              top: topY,
              left: leftEdge,
              maxWidth: maxAvailableW,
              height: capsuleHeight + 16,
              marginTop: -8,
            },
          ]}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={[styles.horizontalRow, { gap, paddingVertical: 8 }]}
          >
            {options.map((opt, idx) => renderPill(opt, idx))}
          </ScrollView>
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
        {/* 透明点击捕获层：严禁加暗色黑灰遮罩（§3.2） */}
        <Pressable style={StyleSheet.absoluteFill} onPress={close} />
        {overlayContent}
      </Animated.View>
    );
  }, [capsuleHeight, close, closeOnSelect, direction, gap, open, options, portal, portalKey, rect, theme]);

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
