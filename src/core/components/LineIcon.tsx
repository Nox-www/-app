/**
 * src/core/components/LineIcon.tsx
 * --------------------------------------------------------
 * Parro V3.4 全局高精度几何矢量图标引擎（基于 react-native-svg 24x24 精确坐标系）：
 *   - 彻底告别传统 TTF 字体图标（Feather.ttf）在 Windows/Web ClearType 下的彩边虚化、
 *     字体基线偏移（导致「+」不对称）以及轮廓破损（如 film 顶边重影、book-open 底部锯齿）
 *   - 全量图标采用统一圆头圆角（round cap & join）与自适应光学线宽，小字号清晰锐利、大字号轻盈温润
 *   - 收藏星标（star）与书签（bookmark）原生支持同路径实心填充（filled），点亮切换零位移
 */

import React from 'react';
import { StyleSheet, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import Svg, { Circle, Line, Path, Polyline, Rect } from 'react-native-svg';
import { Feather } from '@expo/vector-icons';

export type LineIconName = React.ComponentProps<typeof Feather>['name'];

export interface LineIconProps {
  name: LineIconName;
  size?: number;
  color?: string;
  /** 点亮态实心填充（用于收藏星标 star / bookmark / play 等） */
  filled?: boolean;
  /** 自定义线宽（默认按尺寸自动光学补偿） */
  strokeWidth?: number;
  style?: StyleProp<ViewStyle | TextStyle>;
}

/** 按图标尺寸自动进行光学线宽补偿：小图标更清晰，大图标更细腻 */
function resolveOpticalStrokeWidth(size: number, custom?: number): number {
  if (typeof custom === 'number' && custom > 0) return custom;
  if (size <= 13) return 2.15;
  if (size <= 16) return 2.0;
  return 1.88;
}

function renderVectorPaths(
  name: string,
  color: string,
  sw: number,
  filled: boolean
): React.ReactNode | null {
  const strokeProps = {
    stroke: color,
    strokeWidth: sw,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };

  switch (name) {
    /* ==================== 基础加减乘除与勾选 ==================== */
    case 'plus':
      // 严格关于 (12, 12) 四向旋转对称：上下左右臂长均为 7.0 单位
      return <Path d="M12 5v14M5 12h14" {...strokeProps} />;

    case 'minus':
      return <Path d="M5 12h14" {...strokeProps} />;

    case 'plus-circle':
      return (
        <>
          <Circle cx={12} cy={12} r={9.25} {...strokeProps} />
          <Path d="M12 8.2v7.6M8.2 12h7.6" {...strokeProps} />
        </>
      );

    case 'minus-circle':
      return (
        <>
          <Circle cx={12} cy={12} r={9.25} {...strokeProps} />
          <Path d="M8.2 12h7.6" {...strokeProps} />
        </>
      );

    case 'x':
      return <Path d="M6.5 6.5l11 11M17.5 6.5l-11 11" {...strokeProps} />;

    case 'x-circle':
      return (
        <>
          <Circle cx={12} cy={12} r={9.25} {...strokeProps} />
          <Path d="M9.2 9.2l5.6 5.6M14.8 9.2l-5.6 5.6" {...strokeProps} />
        </>
      );

    case 'check':
      return <Path d="M4.8 12.6l4.6 4.6L19.2 7.4" {...strokeProps} />;

    case 'check-circle':
      return (
        <>
          <Circle cx={12} cy={12} r={9.25} {...strokeProps} />
          <Path d="M8.3 12.3l2.5 2.5 5-5.2" {...strokeProps} />
        </>
      );

    /* ==================== 方向箭头与折叠指示 ==================== */
    case 'chevron-down':
      return <Path d="M6 9.25L12 15.25L18 9.25" {...strokeProps} />;

    case 'chevron-up':
      return <Path d="M18 14.75L12 8.75L6 14.75" {...strokeProps} />;

    case 'chevron-left':
      return <Path d="M14.75 18L8.75 12L14.75 6" {...strokeProps} />;

    case 'chevron-right':
      return <Path d="M9.25 18L15.25 12L9.25 6" {...strokeProps} />;

    case 'chevrons-left':
      return <Path d="M11.5 17.5L6 12l5.5-5.5M17.8 17.5L12.3 12l5.5-5.5" {...strokeProps} />;

    case 'chevrons-right':
      return <Path d="M12.5 17.5L18 12l-5.5-5.5M6.2 17.5L11.7 12 6.2 6.5" {...strokeProps} />;

    case 'arrow-left':
      return <Path d="M19 12H5M11.5 18.5L5 12l6.5-6.5" {...strokeProps} />;

    case 'arrow-right':
      return <Path d="M5 12h14M12.5 5.5L19 12l-6.5 6.5" {...strokeProps} />;

    case 'minimize-2':
      return (
        <Path
          d="M4 14h6v6M20 10h-6V4M14 10l6.2-6.2M3.8 20.2L10 14"
          {...strokeProps}
        />
      );

    case 'maximize-2':
      return (
        <Path
          d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"
          {...strokeProps}
        />
      );

    /* ==================== 底部三大核心导航图标 ==================== */
    case 'layers':
      return (
        <>
          <Path d="M12 3L3 7.6 12 12.2 21 7.6 12 3Z" {...strokeProps} />
          <Path d="M3 12.2L12 16.8 21 12.2" {...strokeProps} />
          <Path d="M3 16.6L12 21.2 21 16.6" {...strokeProps} />
        </>
      );

    case 'headphones':
      return (
        <>
          <Path d="M4 14.5V12a8 8 0 0 1 16 0v2.5" {...strokeProps} />
          <Rect x={3} y={13} width={3.8} height={6.6} rx={1.9} {...strokeProps} />
          <Rect x={17.2} y={13} width={3.8} height={6.6} rx={1.9} {...strokeProps} />
        </>
      );

    case 'user':
      return (
        <>
          <Circle cx={12} cy={8} r={3.8} {...strokeProps} />
          <Path d="M5.2 20a6.8 6.8 0 0 1 13.6 0" {...strokeProps} />
        </>
      );

    /* ==================== 媒体、文档、编辑与书本 ==================== */
    case 'film':
      return (
        <>
          <Rect x={2.75} y={4} width={18.5} height={16} rx={2.6} {...strokeProps} />
          <Path d="M7.2 4v16M16.8 4v16M7.2 12h9.6" {...strokeProps} />
          <Path d="M2.75 8H7.2M2.75 16H7.2M16.8 8h4.45M16.8 16h4.45" {...strokeProps} />
        </>
      );

    case 'video':
      return (
        <>
          <Rect x={2.5} y={5.5} width={13} height={13} rx={2.6} {...strokeProps} />
          <Path d="M15.5 10.2l5.8-3.2v10l-5.8-3.2v-3.6Z" {...strokeProps} />
        </>
      );

    case 'image':
      return (
        <>
          <Rect x={3} y={3.5} width={18} height={17} rx={2.6} {...strokeProps} />
          <Circle cx={8.5} cy={8.8} r={1.6} {...strokeProps} />
          <Path d="M21 15.5l-4.6-4.5a1.5 1.5 0 0 0-2.1 0L6 19.5" {...strokeProps} />
        </>
      );

    case 'file':
      return (
        <>
          <Path
            d="M14 2.75H6.8A2.3 2.3 0 0 0 4.5 5.05v13.9a2.3 2.3 0 0 0 2.3 2.3h10.4a2.3 2.3 0 0 0 2.3-2.3V8.25L14 2.75Z"
            {...strokeProps}
          />
          <Path d="M13.8 2.85V8.4h5.55" {...strokeProps} />
        </>
      );

    case 'file-text':
      return (
        <>
          <Path
            d="M14 2.75H6.8A2.3 2.3 0 0 0 4.5 5.05v13.9a2.3 2.3 0 0 0 2.3 2.3h10.4a2.3 2.3 0 0 0 2.3-2.3V8.25L14 2.75Z"
            {...strokeProps}
          />
          <Path d="M13.8 2.85V8.4h5.55" {...strokeProps} />
          <Path d="M8.5 13h7M8.5 16.8h4.8M8.5 9.2h2" {...strokeProps} />
        </>
      );

    case 'edit-3':
    case 'edit-2':
    case 'edit':
      return (
        <>
          <Path d="M12.8 20h7.7" {...strokeProps} />
          <Path
            d="M16.2 3.8a2.15 2.15 0 0 1 3.04 3.04L7.6 18.5 3.5 19.5l1-4.1L16.2 3.8Z"
            {...strokeProps}
          />
        </>
      );

    case 'book-open':
      return (
        <>
          <Path
            d="M2.5 5.2A1.7 1.7 0 0 1 4.2 3.5h4.3A3.5 3.5 0 0 1 12 7a3.5 3.5 0 0 1 3.5-3.5h4.3a1.7 1.7 0 0 1 1.7 1.7v12.1a1.7 1.7 0 0 1-1.7 1.7h-4.6A3.2 3.2 0 0 0 12 20.8a3.2 3.2 0 0 0-3.2-1.8H4.2a1.7 1.7 0 0 1-1.7-1.7V5.2Z"
            {...strokeProps}
          />
          <Path d="M12 7v13.5" {...strokeProps} />
        </>
      );

    case 'bookmark':
      return (
        <Path
          d="M18.5 20.5L12 15.8l-6.5 4.7V5.3A2.3 2.3 0 0 1 7.8 3h8.4a2.3 2.3 0 0 1 2.3 2.3v15.2Z"
          fill={filled ? color : 'none'}
          {...strokeProps}
        />
      );

    case 'star':
      return (
        <Path
          d="M12 2.65l2.88 5.84 6.45.94-4.67 4.55 1.1 6.42L12 17.37l-5.76 3.03 1.1-6.42L2.67 9.43l6.45-.94L12 2.65Z"
          fill={filled ? color : 'none'}
          {...strokeProps}
        />
      );

    /* ==================== 音频、播放控制与语音 ==================== */
    case 'play':
      return (
        <Path
          d="M6.8 4.8l12 7.2-12 7.2V4.8Z"
          fill={filled ? color : 'none'}
          {...strokeProps}
        />
      );

    case 'pause':
      return (
        <>
          <Rect x={6.5} y={4.8} width={3.6} height={14.4} rx={1.3} {...strokeProps} />
          <Rect x={13.9} y={4.8} width={3.6} height={14.4} rx={1.3} {...strokeProps} />
        </>
      );

    case 'square':
      return (
        <Rect
          x={4.5}
          y={4.5}
          width={15}
          height={15}
          rx={2.6}
          fill={filled ? color : 'none'}
          {...strokeProps}
        />
      );

    case 'skip-back':
      return (
        <>
          <Path d="M18.5 19L9.2 12l9.3-7v14Z" {...strokeProps} />
          <Line x1={5.5} y1={5.5} x2={5.5} y2={18.5} {...strokeProps} />
        </>
      );

    case 'skip-forward':
      return (
        <>
          <Path d="M5.5 5l9.3 7-9.3 7V5Z" {...strokeProps} />
          <Line x1={18.5} y1={5.5} x2={18.5} y2={18.5} {...strokeProps} />
        </>
      );

    case 'volume-2':
      return (
        <>
          <Path d="M11 5.5L6.4 9.2H3.2v5.6h3.2L11 18.5V5.5Z" {...strokeProps} />
          <Path d="M15.2 8.8a4.6 4.6 0 0 1 0 6.4M18.3 6a8.5 8.5 0 0 1 0 12" {...strokeProps} />
        </>
      );

    case 'mic':
      return (
        <>
          <Rect x={9} y={2.5} width={6} height={11} rx={3} {...strokeProps} />
          <Path d="M5.5 10.5a6.5 6.5 0 0 0 13 0M12 17v4M8.5 21h7" {...strokeProps} />
        </>
      );

    /* ==================== 刷新、同步、旋转与洗牌 ==================== */
    case 'refresh-cw':
      return (
        <>
          <Path d="M20.5 4.8v5h-5" {...strokeProps} />
          <Path d="M3.5 19.2v-5h5" {...strokeProps} />
          <Path
            d="M5.1 9.2a7.8 7.8 0 0 1 13-2.7l2.4 3.3M3.5 14.2l2.4 3.3a7.8 7.8 0 0 0 13-2.7"
            {...strokeProps}
          />
        </>
      );

    case 'rotate-cw':
      return (
        <>
          <Path d="M20.5 4.8v5h-5" {...strokeProps} />
          <Path d="M19.8 14.5a8 8 0 1 1-1.6-7.6l2.3 2.9" {...strokeProps} />
        </>
      );

    case 'rotate-ccw':
      return (
        <>
          <Path d="M3.5 4.8v5h5" {...strokeProps} />
          <Path d="M4.2 14.5a8 8 0 1 0 1.6-7.6L3.5 9.8" {...strokeProps} />
        </>
      );

    case 'repeat':
      return (
        <>
          <Path d="M17 2.8l3.5 3.5L17 9.8" {...strokeProps} />
          <Path d="M3.5 11V9.3a3 3 0 0 1 3-3h14" {...strokeProps} />
          <Path d="M7 21.2l-3.5-3.5L7 14.2" {...strokeProps} />
          <Path d="M20.5 13v1.7a3 3 0 0 1-3 3h-14" {...strokeProps} />
        </>
      );

    case 'shuffle':
      return (
        <>
          <Path d="M16.5 3.5h4v4M4 19.5L20.5 3.5" {...strokeProps} />
          <Path d="M20.5 16.5v4h-4M14.8 14.8l5.7 5.7M4 4.5l5.2 5.2" {...strokeProps} />
        </>
      );

    /* ==================== 云端、上传下载与外链分享 ==================== */
    case 'cloud':
      return (
        <Path
          d="M17.5 19H7.2a4.7 4.7 0 0 1-.6-9.36A6.5 6.5 0 0 1 19.3 11a4 4 0 0 1-1.8 8Z"
          {...strokeProps}
        />
      );

    case 'upload-cloud':
      return (
        <>
          <Path d="M15.2 15.5L12 12.3l-3.2 3.2M12 12.5V21" {...strokeProps} />
          <Path
            d="M19.4 17.6A4.3 4.3 0 0 0 18 9.3h-.8A6.8 6.8 0 1 0 5.1 16"
            {...strokeProps}
          />
        </>
      );

    case 'download-cloud':
      return (
        <>
          <Path d="M8.8 16.8L12 20l3.2-3.2M12 11.5v8.3" {...strokeProps} />
          <Path
            d="M19.4 17.2A4.3 4.3 0 0 0 18 9h-.8A6.8 6.8 0 1 0 5.1 15.8"
            {...strokeProps}
          />
        </>
      );

    case 'upload':
      return (
        <>
          <Path d="M20.5 15v3.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V15" {...strokeProps} />
          <Path d="M16.5 8L12 3.5 7.5 8M12 3.8v11.7" {...strokeProps} />
        </>
      );

    case 'share':
      return (
        <>
          <Path d="M4.5 12v6.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V12" {...strokeProps} />
          <Path d="M16 6.8L12 2.8 8 6.8M12 3v12" {...strokeProps} />
        </>
      );

    case 'save':
      return (
        <>
          <Path
            d="M18.5 20.5h-13a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2h10.2l4.8 4.8v10.2a2 2 0 0 1-2 2Z"
            {...strokeProps}
          />
          <Path d="M16.5 20.5v-7h-9v7M7.5 3.5v4.5h7" {...strokeProps} />
        </>
      );

    case 'log-out':
      return (
        <>
          <Path d="M9.5 20.5H5.5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2h4" {...strokeProps} />
          <Path d="M16 16.8L20.8 12 16 7.2M20.5 12H9.2" {...strokeProps} />
        </>
      );

    case 'link':
      return (
        <>
          <Path
            d="M10 13.2a4.5 4.5 0 0 0 6.5.45l2.6-2.6a4.5 4.5 0 0 0-6.36-6.36l-1.5 1.5"
            {...strokeProps}
          />
          <Path
            d="M14 10.8a4.5 4.5 0 0 0-6.5-.45l-2.6 2.6a4.5 4.5 0 0 0 6.36 6.36l1.5-1.5"
            {...strokeProps}
          />
        </>
      );

    case 'send':
      return (
        <>
          <Path d="M21 3L10.2 13.8" {...strokeProps} />
          <Path d="M21 3l-6.8 18-4-7.2L3 9.8 21 3Z" {...strokeProps} />
        </>
      );

    /* ==================== 搜索、显隐、设置与工具 ==================== */
    case 'search':
      return (
        <>
          <Circle cx={10.8} cy={10.8} r={6.8} {...strokeProps} />
          <Path d="M20 20l-4.2-4.2" {...strokeProps} />
        </>
      );

    case 'eye':
      return (
        <>
          <Path
            d="M2.2 12s3.5-6.8 9.8-6.8 9.8 6.8 9.8 6.8-3.5 6.8-9.8 6.8S2.2 12 2.2 12Z"
            {...strokeProps}
          />
          <Circle cx={12} cy={12} r={2.8} {...strokeProps} />
        </>
      );

    case 'eye-off':
      return (
        <>
          <Path
            d="M17.8 17.8A9.8 9.8 0 0 1 12 18.8C5.7 18.8 2.2 12 2.2 12a17.2 17.2 0 0 1 4.5-5.3M9.9 5.4A9.2 9.2 0 0 1 12 5.2c6.3 0 9.8 6.8 9.8 6.8a17.4 17.4 0 0 1-2 3.1"
            {...strokeProps}
          />
          <Path d="M14 14a2.8 2.8 0 0 1-4-4" {...strokeProps} />
          <Line x1={3} y1={3} x2={21} y2={21} {...strokeProps} />
        </>
      );

    case 'sliders':
      return (
        <>
          <Path d="M4 20v-6.5M4 9.5V4M12 20v-8.5M12 7.5V4M20 20v-4.5M20 11.5V4" {...strokeProps} />
          <Path d="M1.8 13.5h4.4M9.8 7.5h4.4M17.8 15.5h4.4" {...strokeProps} />
        </>
      );

    case 'settings':
      return (
        <>
          <Circle cx={12} cy={12} r={3} {...strokeProps} />
          <Path
            d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"
            {...strokeProps}
          />
        </>
      );

    case 'trash-2':
    case 'trash':
      return (
        <>
          <Path d="M3.5 6.2h17M8.8 6.2V4.3a1.5 1.5 0 0 1 1.5-1.5h3.4a1.5 1.5 0 0 1 1.5 1.5v1.9" {...strokeProps} />
          <Path d="M18.3 6.2v12.6a2.2 2.2 0 0 1-2.2 2.2H7.9a2.2 2.2 0 0 1-2.2-2.2V6.2" {...strokeProps} />
          <Path d="M10 11v5.5M14 11v5.5" {...strokeProps} />
        </>
      );

    case 'clock':
      return (
        <>
          <Circle cx={12} cy={12} r={9.25} {...strokeProps} />
          <Polyline points="12 6.8 12 12 15.6 13.8" {...strokeProps} />
        </>
      );

    case 'info':
      return (
        <>
          <Circle cx={12} cy={12} r={9.25} {...strokeProps} />
          <Path d="M12 16v-4.2M12 8.2h.01" {...strokeProps} />
        </>
      );

    case 'key':
      return (
        <>
          <Circle cx={8} cy={15.5} r={4.5} {...strokeProps} />
          <Path d="M11.3 12.2L20.5 3M17 6.5l3 3M19 4.5l2 2" {...strokeProps} />
        </>
      );

    case 'lock':
      return (
        <>
          <Rect x={4.5} y={11} width={15} height={10} rx={2.2} {...strokeProps} />
          <Path d="M7.5 11V7.6a4.5 4.5 0 0 1 9 0V11" {...strokeProps} />
        </>
      );

    case 'unlock':
      return (
        <>
          <Rect x={4.5} y={11} width={15} height={10} rx={2.2} {...strokeProps} />
          <Path d="M7.5 11V7.6a4.5 4.5 0 0 1 8.45-2.15" {...strokeProps} />
        </>
      );

    case 'printer':
      return (
        <>
          <Path d="M6.5 9V3.5h11V9" {...strokeProps} />
          <Path
            d="M6.5 17.5H4.5a2 2 0 0 1-2-2v-4.5a2 2 0 0 1 2-2h15a2 2 0 0 1 2 2v4.5a2 2 0 0 1-2 2h-2"
            {...strokeProps}
          />
          <Rect x={6.5} y={14} width={11} height={6.5} rx={1} {...strokeProps} />
        </>
      );

    /* ==================== AI、对话、排版与徽章 ==================== */
    case 'cpu':
      return (
        <>
          <Rect x={5} y={5} width={14} height={14} rx={2.4} {...strokeProps} />
          <Rect x={9.2} y={9.2} width={5.6} height={5.6} rx={1} {...strokeProps} />
          <Path
            d="M9.5 2.2V5M14.5 2.2V5M9.5 19v2.8M14.5 19v2.8M19 9.5h2.8M19 14.5h2.8M2.2 9.5H5M2.2 14.5H5"
            {...strokeProps}
          />
        </>
      );

    case 'zap':
      return (
        <Path
          d="M13 2.5L4 13.6h7.6L10.8 21.5 20 10.4h-7.6L13 2.5Z"
          fill={filled ? color : 'none'}
          {...strokeProps}
        />
      );

    case 'feather':
      return (
        <>
          <Path d="M19.8 11.8a5.6 5.6 0 0 0-7.9-7.9L5.2 10.6v7.9h7.9l6.7-6.7Z" {...strokeProps} />
          <Path d="M15.8 7.8L3 20.6M16.8 14.8H9.2" {...strokeProps} />
        </>
      );

    case 'award':
      return (
        <>
          <Circle cx={12} cy={8.5} r={6} {...strokeProps} />
          <Path d="M8.4 13.4L7 21.5l5-2.8 5 2.8-1.4-8.1" {...strokeProps} />
        </>
      );

    case 'package':
      return (
        <>
          <Path d="M16.5 9.4l-9-5.2" {...strokeProps} />
          <Path
            d="M20.5 15.8V8.2a2 2 0 0 0-1-1.73l-6.5-3.73a2 2 0 0 0-2 0L4.5 6.47a2 2 0 0 0-1 1.73v7.6a2 2 0 0 0 1 1.73l6.5 3.73a2 2 0 0 0 2 0l6.5-3.73a2 2 0 0 0 1-1.73Z"
            {...strokeProps}
          />
          <Path d="M3.7 7l8.3 4.8L20.3 7M12 21.5v-9.7" {...strokeProps} />
        </>
      );

    case 'message-circle':
      return (
        <Path
          d="M20.5 11.6a8.3 8.3 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.3 8.3 0 0 1-3.8-.9L3 20.8l1.6-5.2a8.3 8.3 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.3 8.3 0 0 1 3.8-.9h.5a8.45 8.45 0 0 1 7.8 7.8v.5Z"
          {...strokeProps}
        />
      );

    case 'message-square':
      return (
        <Path
          d="M20.5 14.8a2.2 2.2 0 0 1-2.2 2.2H7.2L3.5 20.7V5.7a2.2 2.2 0 0 1 2.2-2.2h12.6a2.2 2.2 0 0 1 2.2 2.2v9.1Z"
          {...strokeProps}
        />
      );

    case 'list':
      return (
        <>
          <Path d="M8.5 6.5h12M8.5 12h12M8.5 17.5h12" {...strokeProps} />
          <Circle cx={4.2} cy={6.5} r={0.9} fill={color} />
          <Circle cx={4.2} cy={12} r={0.9} fill={color} />
          <Circle cx={4.2} cy={17.5} r={0.9} fill={color} />
        </>
      );

    case 'columns':
      return (
        <>
          <Rect x={3} y={3.5} width={18} height={17} rx={2.4} {...strokeProps} />
          <Line x1={12} y1={3.5} x2={12} y2={20.5} {...strokeProps} />
        </>
      );

    case 'type':
      return <Path d="M4.5 6.8V4.5h15v2.3M9.2 19.5h5.6M12 4.5v15" {...strokeProps} />;

    case 'italic':
      return <Path d="M18.5 4.5h-8M13.5 19.5h-8M14.5 4.5l-5 15" {...strokeProps} />;

    case 'underline':
      return (
        <>
          <Path d="M6.5 4v6.8a5.5 5.5 0 0 0 11 0V4" {...strokeProps} />
          <Line x1={4.5} y1={20} x2={19.5} y2={20} {...strokeProps} />
        </>
      );

    default:
      return null;
  }
}

export function LineIcon({
  name,
  size = 18,
  color = '#1E251F',
  filled = false,
  strokeWidth,
  style,
}: LineIconProps) {
  const sw = resolveOpticalStrokeWidth(size, strokeWidth);
  const vectorNode = renderVectorPaths(name, color, sw, filled);

  if (vectorNode !== null) {
    return (
      <View
        pointerEvents="none"
        style={[
          styles.iconBox,
          { width: size, height: size },
          style as StyleProp<ViewStyle>,
        ]}
      >
        <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          {vectorNode}
        </Svg>
      </View>
    );
  }

  // 未收录的冷门图标安全降级至 Feather
  return <Feather name={name} size={size} color={color} style={style as StyleProp<TextStyle>} />;
}

const styles = StyleSheet.create({
  iconBox: {
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
});

export default LineIcon;
