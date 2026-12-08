import React from 'react';
import type { SlotContextMap, SlotName } from '../contracts/types';
import { featureRegistry } from './FeatureRegistry';

interface Props<K extends SlotName> {
  name: K;
  context: SlotContextMap[K];
}

/**
 * 在核心页面预留位置渲染一行 <SlotRenderer name="..." context={...} />，
 * 所有注册到该插槽的扩展插件都会自动挂载渲染，且单个插件报错不会拖垮主页面。
 */
export function SlotRenderer<K extends SlotName>({ name, context }: Props<K>) {
  const items = featureRegistry.getSlotComponents(name);
  if (items.length === 0) return null;

  return (
    <>
      {items.map(({ pluginId, Component }) => (
        <Component key={pluginId} {...context} />
      ))}
    </>
  );
}
