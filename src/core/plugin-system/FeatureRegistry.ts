import type React from 'react';
import type { FeaturePlugin, FeatureRoute, SlotContextMap, SlotName } from '../contracts/types';

/**
 * 🧩 微内核插件注册中心 (FeatureRegistry)
 * 后期新增任何功能，只需在 `src/features/ext-xxx/` 下开发独立文件夹，
 * 然后在 `src/features/registerAllPlugins.ts` 中调用一行 `featureRegistry.register(myPlugin)` 即可。
 * 卸载/禁用功能只需注释该行，对核心背词系统 0 侵入、0 破坏！
 */
class FeatureRegistry {
  private plugins = new Map<string, FeaturePlugin>();
  private disabledPluginIds = new Set<string>();

  register(plugin: FeaturePlugin): void {
    if (this.plugins.has(plugin.id)) {
      console.warn(`[FeatureRegistry] Duplicate plugin id ignored: ${plugin.id}`);
      return;
    }
    this.plugins.set(plugin.id, plugin);
    if (plugin.enabledByDefault === false) {
      this.disabledPluginIds.add(plugin.id);
    }
  }

  setPluginEnabled(pluginId: string, enabled: boolean): void {
    if (enabled) {
      this.disabledPluginIds.delete(pluginId);
    } else {
      this.disabledPluginIds.add(pluginId);
    }
  }

  isEnabled(pluginId: string): boolean {
    return this.plugins.has(pluginId) && !this.disabledPluginIds.has(pluginId);
  }

  getActivePlugins(): FeaturePlugin[] {
    return Array.from(this.plugins.values()).filter((p) => !this.disabledPluginIds.has(p.id));
  }

  getAllRoutes(): FeatureRoute[] {
    return this.getActivePlugins().flatMap((p) => p.routes ?? []);
  }

  getSlotComponents<K extends SlotName>(slotName: K): Array<{
    pluginId: string;
    Component: React.ComponentType<SlotContextMap[K]>;
  }> {
    const result: Array<{ pluginId: string; Component: React.ComponentType<SlotContextMap[K]> }> = [];
    for (const plugin of this.getActivePlugins()) {
      const comp = plugin.slots?.[slotName];
      if (comp) {
        result.push({ pluginId: plugin.id, Component: comp });
      }
    }
    return result;
  }

  async initAll(): Promise<void> {
    for (const plugin of this.getActivePlugins()) {
      await plugin.onInit?.();
    }
  }
}

export const featureRegistry = new FeatureRegistry();
