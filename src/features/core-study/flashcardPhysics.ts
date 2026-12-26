/**
 * src/features/core-study/flashcardPhysics.ts
 * --------------------------------------------------------
 * 物理 3D 悬浮闪卡纯数学/动力学计算层（零 React/RN 依赖，可独立单元测试）：
 *   1. 非线性渐进阻力（rubber-band asymptote）：越接近极限角度阻力越大，松手带弹性归位
 *   2. 360° 全方向立体悬浮：
 *        - 水平拖拽 dx -> 驱动 3D rotateY 翻转预览 + 轻微水平跟随 + 微滚转
 *        - 垂直拖拽 dy -> 驱动 3D rotateX 上下俯仰（最大渐进阻尼至 ±46°）+ 垂直跟随
 *        - 拖拽距离越大，卡片越轻微悬浮抬起（scale: 1 -> 1.024）
 *   3. 翻转临界角判定：
 *        - 拖动翻转角超过 ±46° 或快速水平轻扫松手，顺势翻转 180° 至另一面
 *        - 未达临界角松手，平滑弹簧归位至原面
 *   4. 反馈动作对应的物理飞出方向：
 *        - unfamiliar / fuzzy -> left（左滑出）
 *        - know               -> right（右滑出）
 *        - mastered           -> up（上滑出）
 */

import type { StudyFeedback } from './types';

export type CardExitDirection = 'left' | 'right' | 'up';

/** 松手自动翻转到另一面的临界旋转角（度） */
export const FLIP_COMMIT_DEG = 46;
/** 快速轻扫直接触发翻转的水平速度阈值（px/ms） */
export const FLIP_FLICK_VX = 0.52;
/** 触发快速轻扫翻转所需的最小旋转角（度） */
export const FLIP_FLICK_MIN_DEG = 15;
/** 未翻面点击按钮时自动翻面后的停顿时长（ms） */
export const UNFLIPPED_AUTO_FLIP_PAUSE_MS = 1000;

export interface HoverTransformSample {
  /** 水平拖动映射的 3D rotateY 增量（度，渐进阻尼至 ±152°） */
  dragRotateYDeg: number;
  /** 垂直拖动映射的 3D rotateX 俯仰角（度，渐进阻尼至 ±46°） */
  tiltRotateXDeg: number;
  /** 随手腕自然带出的微滚转 rotateZ（度） */
  rollRotateZDeg: number;
  /** 悬浮位移 X（px，受阻尼限制） */
  hoverTranslateX: number;
  /** 悬浮位移 Y（px，受阻尼限制） */
  hoverTranslateY: number;
  /** 抓取时的微抬升缩放（1.0 ~ 1.024） */
  hoverScale: number;
  /** 卡片高光光泽强度（0 ~ 0.16） */
  sheenOpacity: number;
  /** 是否已经跨过翻转临界角（用于触发一次清脆过档震动） */
  crossedFlipThreshold: boolean;
}

/**
 * 平滑渐进阻尼函数：
 *   - 初始斜率约等于 limit / stiffness（小位移跟手灵敏）
 *   - 随着 |raw| 增大，边际增量按指数衰减，永不超过 ±limit，手感像实体卡片受空气/手腕阻力限制
 */
export function applyProgressiveResistance(
  raw: number,
  limit: number,
  stiffness: number
): number {
  if (!Number.isFinite(raw) || raw === 0 || limit <= 0 || stiffness <= 0) return 0;
  const sign = raw >= 0 ? 1 : -1;
  return sign * limit * (1 - Math.exp(-Math.abs(raw) / stiffness));
}

/**
 * 将手指二维位移 (dx, dy) 映射为 360° 悬浮卡片的实时 3D 物理姿态。
 * @param dx 相对落指点的水平位移（px，向右为正）
 * @param dy 相对落指点的垂直位移（px，向下为正）
 * @param cardWidth 卡片宽度（px，默认 320）
 */
export function computeHoverTransform(
  dx: number,
  dy: number,
  cardWidth = 320
): HoverTransformSample {
  const safeW = Math.max(200, cardWidth);
  // 水平拖拽映射到未阻尼参考角：拉过半张卡约 100°；叠加渐进阻尼，越往极限越难掰
  const rawDegY = (dx / safeW) * 210;
  const dragRotateYDeg = applyProgressiveResistance(rawDegY, 152, 118);

  // 垂直拖拽映射到上下 3D 俯仰角与自由位移：上推卡片上缘后仰 (+rotateX)，下拉下缘后仰 (-rotateX)
  const tiltRotateXDeg = -applyProgressiveResistance(dy, 46, 132);

  // 刚性硬卡位移跟手、极小微滚转（避免软卡片左右晃荡感）
  const hoverTranslateX = applyProgressiveResistance(dx, 28, 140);
  const hoverTranslateY = applyProgressiveResistance(dy, 52, 128);
  const rollRotateZDeg = applyProgressiveResistance(dx * 0.018, 1.8, 7.5);

  const dist = Math.hypot(dx, dy);
  const hoverScale = 1 + Math.min(0.024, (dist / 240) * 0.024);
  const tiltIntensity = Math.min(1, Math.abs(dragRotateYDeg) / 75 + Math.abs(tiltRotateXDeg) / 46);
  const sheenOpacity = Number((tiltIntensity * 0.16).toFixed(3));

  return {
    dragRotateYDeg,
    tiltRotateXDeg,
    rollRotateZDeg,
    hoverTranslateX,
    hoverTranslateY,
    hoverScale,
    sheenOpacity,
    crossedFlipThreshold: Math.abs(dragRotateYDeg) >= FLIP_COMMIT_DEG,
  };
}

export const FLASHCARD_PERSPECTIVE = 1400;

/** 正反两面共用相机透视。背景板上的投影由光源方向与离板高度决定。 */
export function computeFlashcardPlanes(angle: number, tiltX: number, rollZ: number) {
  'worklet';
  const plane = (y: number) => [
    { perspective: FLASHCARD_PERSPECTIVE },
    { rotateZ: `${rollZ}deg` },
    { rotateX: `${tiltX}deg` },
    { rotateY: `${y}deg` },
  ];
  const cosY = Math.cos((angle * Math.PI) / 180);
  const facing = Math.abs(cosY * Math.cos((tiltX * Math.PI) / 180));
  return {
    zh: { transform: plane(angle), opacity: cosY >= 0 ? 1 : 0 },
    en: { transform: plane(angle + 180), opacity: cosY >= 0 ? 0 : 1 },
    matte: { opacity: (1 - facing) * 0.14 },
  };
}

/**
 * 松手时判断是否翻转到另一面：
 *   - 旋转角绝对值 >= 46°：顺势向拖动方向翻转 +180° / -180°
 *   - 水平速度足够快（>= 0.52 px/ms）且已偏转 >= 15°：惯性顺势翻转
 *   - 否则返回 0：弹性回正归位
 */
export function resolveDragFlipDirection(
  dragRotateYDeg: number,
  vx: number
): -1 | 0 | 1 {
  if (Math.abs(dragRotateYDeg) >= FLIP_COMMIT_DEG) {
    return dragRotateYDeg >= 0 ? 1 : -1;
  }
  if (
    Math.abs(vx) >= FLIP_FLICK_VX &&
    Math.abs(dragRotateYDeg) >= FLIP_FLICK_MIN_DEG &&
    Math.sign(vx) === Math.sign(dragRotateYDeg)
  ) {
    return vx >= 0 ? 1 : -1;
  }
  return 0;
}

/** 根据记忆反馈类型解析物理切卡滑出方向 */
export function exitDirectionForFeedback(feedback: StudyFeedback): CardExitDirection {
  if (feedback === 'mastered') return 'up';
  if (feedback === 'know') return 'right';
  return 'left';
}
