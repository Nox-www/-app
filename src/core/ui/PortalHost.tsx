/**
 * src/core/ui/PortalHost.tsx
 * --------------------------------------------------------
 * 顶层浮层 Portal 容器（服务于 CapsuleExpand 红线 ②：严格脱离文档流渲染，父栏高度 0 变化）。
 * 同时维护全局单实例展开互斥协调器，确保同一界面同时只允许 1 组 CapsuleExpand 展开，
 * 并提供以 PortalHost 自身为基准的相对锚点测算，彻底消除 Android 状态栏 / Edge-to-Edge 偏移。
 */

import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Dimensions, Platform, StyleSheet, View } from 'react-native';

export interface PortalAnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
  hostWidth: number;
  hostHeight: number;
}

interface PortalContextValue {
  mount: (key: string, node: React.ReactNode) => void;
  unmount: (key: string) => void;
  claimActiveExpand: (id: string, closeFn: () => void) => void;
  releaseActiveExpand: (id: string) => void;
  closeAllExpands: () => void;
  measureAnchor: (
    node: any,
    onMeasured: (rect: PortalAnchorRect) => void,
    options?: { includeScrollOffset?: boolean }
  ) => void;
}

const PortalContext = createContext<PortalContextValue | null>(null);

export function PortalProvider({ children }: { children: React.ReactNode }) {
  const [portals, setPortals] = useState<Array<{ key: string; node: React.ReactNode }>>([]);
  const activeExpandRef = useRef<{ id: string; close: () => void } | null>(null);
  const rootRef = useRef<any>(null);
  const hostSizeRef = useRef<{ width: number; height: number }>({
    width: Dimensions.get('window').width,
    height: Dimensions.get('window').height,
  });

  const mount = useCallback((key: string, node: React.ReactNode) => {
    setPortals((prev) => {
      const idx = prev.findIndex((p) => p.key === key);
      if (idx >= 0) {
        const next = prev.slice();
        next[idx] = { key, node };
        return next;
      }
      return [...prev, { key, node }];
    });
  }, []);

  const unmount = useCallback((key: string) => {
    setPortals((prev) =>
      prev.some((p) => p.key === key) ? prev.filter((p) => p.key !== key) : prev
    );
  }, []);

  const claimActiveExpand = useCallback((id: string, closeFn: () => void) => {
    if (activeExpandRef.current && activeExpandRef.current.id !== id) {
      activeExpandRef.current.close();
    }
    activeExpandRef.current = { id, close: closeFn };
  }, []);

  const releaseActiveExpand = useCallback((id: string) => {
    if (activeExpandRef.current?.id === id) {
      activeExpandRef.current = null;
    }
  }, []);

  const closeAllExpands = useCallback(() => {
    if (activeExpandRef.current) {
      const close = activeExpandRef.current.close;
      activeExpandRef.current = null;
      close();
    }
  }, []);

  const measureAnchor = useCallback(
    (node: any, onMeasured: (rect: PortalAnchorRect) => void, options?: { includeScrollOffset?: boolean }) => {
      if (!node) return;
      const hostNode = rootRef.current;
      const win = Dimensions.get('window');
      const fallbackW = hostSizeRef.current.width > 0 ? hostSizeRef.current.width : win.width;
      const fallbackH = hostSizeRef.current.height > 0 ? hostSizeRef.current.height : win.height;

      // Web：直接与 Portal 根节点做 getBoundingClientRect 差值
      if (Platform.OS === 'web' && typeof node.getBoundingClientRect === 'function') {
        const nr = node.getBoundingClientRect();
        const rr =
          hostNode && typeof hostNode.getBoundingClientRect === 'function'
            ? hostNode.getBoundingClientRect()
            : { left: 0, top: 0, width: fallbackW, height: fallbackH };
        onMeasured({
          x: nr.left - rr.left,
          y: nr.top - rr.top,
          width: nr.width,
          height: nr.height,
          hostWidth: rr.width > 0 ? rr.width : fallbackW,
          hostHeight: rr.height > 0 ? rr.height : fallbackH,
        });
        return;
      }

      const fallbackMeasureInWindow = () => {
        if (typeof node.measureInWindow !== 'function') return;
        node.measureInWindow((x: number, y: number, width: number, height: number) => {
          if (hostNode && typeof hostNode.measureInWindow === 'function') {
            hostNode.measureInWindow((rx: number, ry: number, rw: number, rh: number) => {
              onMeasured({
                x: x - rx,
                y: y - ry,
                width,
                height,
                hostWidth: rw > 0 ? rw : fallbackW,
                hostHeight: rh > 0 ? rh : fallbackH,
              });
            });
          } else {
            onMeasured({
              x,
              y,
              width,
              height,
              hostWidth: fallbackW,
              hostHeight: fallbackH,
            });
          }
        });
      };

      // Fabric 的 measureLayout 不含 ScrollView 的滚动位移，列表卡片需要取屏幕上实际可见的位置。
      if (options?.includeScrollOffset && typeof node.measureInWindow === 'function') {
        fallbackMeasureInWindow();
        return;
      }

      // 其他锚点优先相对 Portal 根节点测量，避免状态栏偏移。
      if (hostNode && typeof node.measureLayout === 'function') {
        try {
          node.measureLayout(
            hostNode,
            (x: number, y: number, width: number, height: number) => {
              if (width > 0 && height > 0) {
                onMeasured({
                  x,
                  y,
                  width,
                  height,
                  hostWidth: fallbackW,
                  hostHeight: fallbackH,
                });
              } else {
                fallbackMeasureInWindow();
              }
            },
            () => {
              fallbackMeasureInWindow();
            }
          );
          return;
        } catch {
          fallbackMeasureInWindow();
          return;
        }
      }

      fallbackMeasureInWindow();
    },
    []
  );

  const value = useMemo<PortalContextValue>(
    () => ({
      mount,
      unmount,
      claimActiveExpand,
      releaseActiveExpand,
      closeAllExpands,
      measureAnchor,
    }),
    [claimActiveExpand, closeAllExpands, measureAnchor, mount, releaseActiveExpand, unmount]
  );

  return (
    <PortalContext.Provider value={value}>
      <View
        ref={rootRef}
        collapsable={false}
        style={styles.root}
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          if (width > 0 && height > 0) {
            hostSizeRef.current = { width, height };
          }
        }}
      >
        {children}
        {portals.length > 0 && (
          <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
            {portals.map((item) => (
              <React.Fragment key={item.key}>{item.node}</React.Fragment>
            ))}
          </View>
        )}
      </View>
    </PortalContext.Provider>
  );
}

export function usePortal(): PortalContextValue {
  const ctx = useContext(PortalContext);
  if (!ctx) {
    throw new Error('usePortal must be used inside <PortalProvider>');
  }
  return ctx;
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
