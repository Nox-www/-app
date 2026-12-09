/**
 * src/core/components/LineIcon.tsx
 * --------------------------------------------------------
 * 全局统一极简线条图标组件（基于 Expo 原生内置 Feather 细线条图标库）。
 * 彻底取代廉价 Emoji 表情包，全软件保持一致的日系文具细腻线条语言。
 */

import React from 'react';
import { Feather, Ionicons } from '@expo/vector-icons';
import type { StyleProp, TextStyle } from 'react-native';

export type LineIconName = React.ComponentProps<typeof Feather>['name'];

export interface LineIconProps {
  name: LineIconName;
  size?: number;
  color?: string;
  /** 点亮态实心填充（目前用于收藏星标 star） */
  filled?: boolean;
  style?: StyleProp<TextStyle>;
}

export function LineIcon({
  name,
  size = 18,
  color = '#1E251F',
  filled = false,
  style,
}: LineIconProps) {
  if (name === 'star' && filled) {
    return <Ionicons name="star" size={size} color={color} style={style} />;
  }
  return <Feather name={name} size={size} color={color} style={style} />;
}

export default LineIcon;
