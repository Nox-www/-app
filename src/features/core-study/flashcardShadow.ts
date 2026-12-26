// 背景板与屏幕平行。x 向右，y 向下，z 从背景板朝向观察者。
const LIGHT_X = 0.145;
const LIGHT_Y = 0.275;
const LIGHT_RADIUS = 0.135;
const REST_CLEARANCE = 40;

// 成对取样同一个固定的面光源。离板越远，各光线的落点越分散，形成柔和的半影。
export const SHADOW_RAYS = [{ x: LIGHT_X, y: LIGHT_Y }];
for (let i = 0; i < 8; i++) {
  const r = LIGHT_RADIUS * Math.sqrt((i + 0.5) / 8);
  const a = i * Math.PI * (Math.sqrt(5) - 1) / 2 + 0.4;
  const dx = r * Math.cos(a);
  const dy = r * Math.sin(a);
  SHADOW_RAYS.push({ x: LIGHT_X + dx, y: LIGHT_Y + dy }, { x: LIGHT_X - dx, y: LIGHT_Y - dy });
}

export function computeGroundShadow(
  width: number,
  height: number,
  angle: number,
  tiltX: number,
  rollZ: number,
  hoverScale: number,
  perspective: number
) {
  'worklet';
  const rad = Math.PI / 180;
  const cy = Math.cos(angle * rad);
  const sy = Math.sin(angle * rad);
  const cx = Math.cos(tiltX * rad);
  const sx = Math.sin(tiltX * rad);
  const cz = Math.cos(rollZ * rad);
  const sz = Math.sin(rollZ * rad);

  // 与卡面相同的 Rz · Rx · Ry，只取局部横轴 u 和纵轴 v，投影前保留真实深度。
  const uz = -sy * cx;
  const vz = sx;
  const halfW = width / 2;
  const halfH = height / 2;
  const depth = Math.abs(uz) * halfW + Math.abs(vz) * halfH;
  // 旋转时抬高中心，让最近的角始终留在板面上方。抓起时再增加少量间距。
  const clearance = REST_CLEARANCE + Math.max(0, hoverScale - 1) * 650;
  const centerZ = clearance + depth;
  const scale = perspective / (perspective + centerZ);
  return {
    halfW, halfH, centerZ, scale,
    ux: cz * cy - sz * sx * sy,
    uy: sz * cy + cz * sx * sy,
    uz,
    vx: -sz * cx,
    vy: cz * cx,
    vz,
    // 投影越远，背景的环境光占比越高。
    density: 1 / (1 + (centerZ - REST_CLEARANCE) / 255),
  };
}

type GroundShadow = ReturnType<typeof computeGroundShadow>;

/** 光线从卡片上一点 (x, y, z) 落到 z=0 的背景板，落点为 (x + dx*z, y + dy*z)。 */
export function projectShadowRay(p: GroundShadow, dx: number, dy: number) {
  'worklet';
  return {
    centerX: p.centerZ * dx * p.scale,
    centerY: p.centerZ * dy * p.scale,
    ux: (p.ux + dx * p.uz) * p.scale,
    uy: (p.uy + dy * p.uz) * p.scale,
    vx: (p.vx + dx * p.vz) * p.scale,
    vy: (p.vy + dy * p.vz) * p.scale,
  };
}

/** 直接投影圆角的控制点，侧立或光线平行于卡面时也无需除以投影宽度。 */
export function groundShadowPath(p: GroundShadow, dx: number, dy: number) {
  'worklet';
  const { centerX, centerY, ux, uy, vx, vy } = projectShadowRay(p, dx, dy);
  const point = (x: number, y: number) =>
    Math.round(centerX + x * ux + y * vx) + ' ' + Math.round(centerY + x * uy + y * vy);
  const w = p.halfW;
  const h = p.halfH;
  const r = Math.min(18, w, h);
  return (
    'M' + point(-w + r, -h) +
    'L' + point(w - r, -h) + 'Q' + point(w, -h) + ' ' + point(w, -h + r) +
    'L' + point(w, h - r) + 'Q' + point(w, h) + ' ' + point(w - r, h) +
    'L' + point(-w + r, h) + 'Q' + point(-w, h) + ' ' + point(-w, h - r) +
    'L' + point(-w, -h + r) + 'Q' + point(-w, -h) + ' ' + point(-w + r, -h) + 'Z'
  );
}
