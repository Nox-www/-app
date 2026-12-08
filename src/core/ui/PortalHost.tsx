/**
 * src/core/ui/PortalHost.tsx
 * --------------------------------------------------------
 * 顶层浮层 Portal 容器（服务于 CapsuleExpand 红线 ②：严格脱离文档流渲染，父栏高度 0 变化）。
 * 同时维护全局单实例展开互斥协调器，确保同一界面同时只允许 1 组 CapsuleExpand 展开。
 */

import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

interface PortalContextValue {
  mount: (key: string, node: React.ReactNode) => void;
  unmount: (key: string) => void;
  claimActiveExpand: (id: string, closeFn: () => void) => void;
  releaseActiveExpand: (id: string) => void;
  closeAllExpands: () => void;
}

const PortalContext = createContext<PortalContextValue | null>(null);

export function PortalProvider({ children }: { children: React.ReactNode }) {
  const [portals, setPortals] = useState<Array<{ key: string; node: React.ReactNode }>>([]);
  const activeExpandRef = useRef<{ id: string; close: () => void } | null>(null);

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
    setPortals((prev) => (prev.some((p) => p.key === key) ? prev.filter((p) => p.key !== key) : prev));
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

  const value = useMemo<PortalContextValue>(
    () => ({ mount, unmount, claimActiveExpand, releaseActiveExpand, closeAllExpands }),
    [claimActiveExpand, closeAllExpands, mount, releaseActiveExpand, unmount]
  );

  return (
    <PortalContext.Provider value={value}>
      <View style={styles.root}>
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
