/**
 * src/core/theme/theme.ts
 * --------------------------------------------------------
 * Parro V3.2「冰川奶蓝马卡龙」全软件动态主题引擎（严格遵循 design_system.md v3.2）：
 *   1. 默认种子色 #A8CFF0（冰川奶蓝 h=208°, 标准柔和度 52%），支持 6 款马卡龙预设 + 自定义色相/柔和度/#HEX
 *   2. buildTheme(seed, mode) 按 §1.4 公式实时推导全部浅/深令牌，内置 WCAG AA (≥ 4.5:1) 对比度自动守卫
 *   3. 固定马卡龙语义色（mintGreen / pink / lemon / lilac / peach）不随主题色改变，色相差 <25° 自动加描边
 *   4. 严格收敛 8 档字号（display ~ caption）与 6 档间距、5 档圆角、浮层轻阴影规则
 */

import type { MasteryColorTag } from '../contracts/types';

export type ThemeMode = 'light' | 'dark' | 'system';
export type FontScaleMode = 'small' | 'normal' | 'large';
export type ThemeSoftness = 'soft' | 'mid' | 'vivid';

export interface ThemeSeed {
  hex: string;
  softness: ThemeSoftness;
}

export interface ThemePreset {
  id: string;
  name: string;
  shortName: string;
  seed: ThemeSeed;
  vibe: string;
}

export const DEFAULT_THEME_SEED: ThemeSeed = {
  hex: '#A8CFF0',
  softness: 'mid',
};

export const THEME_PRESETS: readonly ThemePreset[] = [
  {
    id: 'glacier_blue',
    name: '冰川奶蓝',
    shortName: '奶蓝',
    seed: { hex: '#A8CFF0', softness: 'mid' },
    vibe: '清透、奶油冰感',
  },
  {
    id: 'sea_salt_mist',
    name: '海盐雾蓝',
    shortName: '雾蓝',
    seed: { hex: '#B5C7D9', softness: 'soft' },
    vibe: '低饱和、冷淡高级',
  },
  {
    id: 'sakura_milk',
    name: '樱花奶粉',
    shortName: '樱粉',
    seed: { hex: '#F4B8C8', softness: 'mid' },
    vibe: '轻甜、柔和',
  },
  {
    id: 'pistachio_mint',
    name: '开心果薄荷',
    shortName: '薄荷',
    seed: { hex: '#AEE3CB', softness: 'mid' },
    vibe: '清新、舒缓护眼',
  },
  {
    id: 'taro_lilac',
    name: '香芋丁香',
    shortName: '丁香',
    seed: { hex: '#C3BAEE', softness: 'mid' },
    vibe: '梦幻、安静',
  },
  {
    id: 'oat_latte',
    name: '燕麦奶咖',
    shortName: '奶咖',
    seed: { hex: '#DEC6B0', softness: 'soft' },
    vibe: '温暖、日系纸感',
  },
] as const;

export const SOFTNESS_SATURATION: Record<ThemeSoftness, number> = {
  soft: 38,
  mid: 52,
  vivid: 66,
};

export interface MasteryPalette {
  fg: string;
  bg: string;
  border: string;
}

export interface SemanticTone {
  bg: string;
  fg: string;
  border: string;
}

export interface SemanticPalette {
  mintGreen: SemanticTone;
  pink: SemanticTone;
  lemon: SemanticTone;
  lilac: SemanticTone;
  peach: SemanticTone;
}

export interface AppTheme {
  mode: 'light' | 'dark';
  seed: ThemeSeed;
  hue: number;
  /** 页面底色 */
  bg: string;
  /** 卡片 / 浮层独立胶囊 / Sheet 底 */
  card: string;
  /** 柔和发丝描边 */
  cardBorder: string;
  /** 输入框 / 未选中胶囊底槽 */
  sunken: string;
  /** 列表遮罩块底色 */
  maskBlock: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  /** 线条图标、进度细条、文字链接、选中细描边（禁止大面积铺底） */
  accent: string;
  /** 精听当前句高亮底、轻提示底 */
  accentSoft: string;
  /** 马卡龙主表面色（主按钮、选中胶囊、播放主钮底色） */
  mint: string;
  /** mint 上的深色文字与图标（对比度 ≥ 4.5:1） */
  onMint: string;
  /** 柠檬黄高亮（今日词高亮、收藏标注） */
  highlightYellow: string;
  highlightYellowText: string;
  /** 强调色上的反色文字 */
  onAccent: string;
  success: string;
  warning: string;
  danger: string;
  divider: string;
  tabBar: string;
  tabBarBorder: string;
  /** 浮层半透明底（悬浮 TabBar、播放坞） */
  glassBg: string;
  glassBorder: string;
  glassInnerPill: string;
  /** 明日加餐 / 连续打卡蜜桃色 */
  fire: string;
  fireSoft: string;
  /** 侧滑操作马卡龙色块 */
  swipeMinus: string;
  swipeEdit: string;
  swipeStar: string;
  swipeMaster: string;
  /** 固定语义马卡龙色（不随主题色变化，色相差 <25° 自动加强描边） */
  semantic: SemanticPalette;
  /** 熟练度标签色 */
  mastery: Record<MasteryColorTag, MasteryPalette>;
}

/** 固定马卡龙语义色常量（浅色基准） */
export const macaron = {
  sky: '#C3DDF4',
  baby: '#E6F0FA',
  pink: '#FBDDE6',
  mint: '#D4F1E6',
  lemon: '#FFF2C6',
  lilac: '#E6E2FA',
  peach: '#FFE3D4',
} as const;

/** 间距：4 / 8 / 12 / 16 / 24 / 32 */
export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

/** 圆角：sm 10 · md 16 · lg 24 · xl 28 · pill 999 */
export const radius = {
  sm: 10,
  md: 16,
  lg: 24,
  xl: 28,
  pill: 999,
} as const;

/** 字号：收敛为 8 档（§2.1） */
export const fontSize = {
  caption: 12,
  small: 13,
  body: 15,
  subhead: 17,
  title: 20,
  headline: 24,
  display: 34,
} as const;

/** 排版预设（严格收敛为 8 档） */
export const typography = {
  caption: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
  small: { fontSize: 13, lineHeight: 18, fontWeight: '400' },
  body: { fontSize: 15, lineHeight: 22, fontWeight: '400' },
  bodyStrong: { fontSize: 15, lineHeight: 22, fontWeight: '600' },
  subhead: { fontSize: 17, lineHeight: 24, fontWeight: '600' },
  title: { fontSize: 20, lineHeight: 26, fontWeight: '700' },
  headline: { fontSize: 24, lineHeight: 30, fontWeight: '800' },
  display: { fontSize: 34, lineHeight: 40, fontWeight: '800' },
} as const;

export type TypographyVariant = keyof typeof typography;

export function fontScaleFactor(mode: FontScaleMode): number {
  if (mode === 'small') return 0.92;
  if (mode === 'large') return 1.12;
  return 1;
}

export function scaleFont(base: number, mode: FontScaleMode): number {
  return Math.round(base * fontScaleFactor(mode));
}

/** 脱离文档流的浮层轻阴影（§2.2：浅色柔光阴影，深色无阴影改细描边） */
export function floatingShadow(theme: AppTheme) {
  if (theme.mode === 'dark') {
    return {
      shadowOpacity: 0,
      shadowRadius: 0,
      shadowOffset: { width: 0, height: 0 },
      elevation: 0,
    };
  }
  return {
    shadowColor: theme.accent,
    shadowOpacity: 0.08,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 5 },
    elevation: 4,
  };
}

// ==========================================================
// HSL / HEX 色彩空间数学工具与 WCAG AA 对比度自动守卫
// ==========================================================

export function normalizeHex(raw: string): string | null {
  const cleaned = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return '#' + cleaned.toUpperCase();
  }
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    const exp = cleaned
      .split('')
      .map((c) => c + c)
      .join('');
    return '#' + exp.toUpperCase();
  }
  return null;
}

function hexToRgb(hex: string): [number, number, number] {
  const norm = normalizeHex(hex) ?? '#A8CFF0';
  const num = Number.parseInt(norm.slice(1), 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return ('#' + toByte(r) + toByte(g) + toByte(b)).toUpperCase();
}

export function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const [r8, g8, b8] = hexToRgb(hex);
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return {
    h: Math.round(h * 360) % 360,
    s: Math.round(s * 100),
    l: Math.round(l * 100),
  };
}

export function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(100, s)) / 100;
  const lig = Math.max(0, Math.min(100, l)) / 100;

  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;

  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hue < 60) [r1, g1, b1] = [c, x, 0];
  else if (hue < 120) [r1, g1, b1] = [x, c, 0];
  else if (hue < 180) [r1, g1, b1] = [0, c, x];
  else if (hue < 240) [r1, g1, b1] = [0, x, c];
  else if (hue < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];

  return rgbToHex((r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255);
}

function hexWithAlpha(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function hueDistance(a: number, b: number): number {
  const d = Math.abs(((a - b + 540) % 360) - 180);
  return d;
}

/** 将任意 HEX 映射到安全的粉质马卡龙种子色预览值 */
export function macaronSwatchFromHue(h: number, softness: ThemeSoftness): string {
  const sat = SOFTNESS_SATURATION[softness];
  return hslToHex(h, Math.min(72, sat + 16), 82);
}

/**
 * WCAG AA 对比度守卫：
 * 浅色模式逐步降低前景色亮度（步长 2%），深色模式逐步提高亮度，直至对比度 ≥ 4.5:1
 */
function guardContrast(
  h: number,
  s: number,
  initialL: number,
  bgHex: string,
  direction: 'darker' | 'lighter',
  minRatio = 4.5
): string {
  let l = initialL;
  let candidate = hslToHex(h, s, l);
  let guard = 0;
  while (contrastRatio(candidate, bgHex) < minRatio && guard < 36) {
    l = direction === 'darker' ? Math.max(6, l - 2) : Math.min(96, l + 2);
    candidate = hslToHex(h, s, l);
    guard += 1;
  }
  return candidate;
}

// ==========================================================
// 核心算法：buildTheme(seed, mode)（§1.4 全量动态推导）
// ==========================================================

const themeCache = new Map<string, AppTheme>();

export function buildTheme(seedInput: ThemeSeed, mode: 'light' | 'dark'): AppTheme {
  const normHex = normalizeHex(seedInput.hex) ?? DEFAULT_THEME_SEED.hex;
  const softness: ThemeSoftness =
    seedInput.softness === 'soft' || seedInput.softness === 'vivid' ? seedInput.softness : 'mid';
  const cacheKey = `${normHex}_${softness}_${mode}`;
  const cached = themeCache.get(cacheKey);
  if (cached) return cached;

  const { h, s: hexSat } = hexToHsl(normHex);
  const isPreset = THEME_PRESETS.some(
    (p) => p.seed.hex.toUpperCase() === normHex && p.seed.softness === softness
  );
  // 预设直接用 38/52/66；自定义 HEX 若传 mid 则兼顾用户原色饱和度并锁在 [35%, 68%] 粉质区间
  const baseSat = isPreset
    ? SOFTNESS_SATURATION[softness]
    : softness === 'mid'
      ? Math.max(35, Math.min(68, Math.round((hexSat + SOFTNESS_SATURATION.mid) / 2)))
      : SOFTNESS_SATURATION[softness];

  const isDark = mode === 'dark';

  const bg = isDark ? hslToHex(h, 26, 10) : hslToHex(h, 55, 97.5);
  const card = isDark ? hslToHex(h, 22, 14) : '#FFFFFF';
  const sunken = isDark ? hslToHex(h, 20, 18) : hslToHex(h, 48, 95);
  const cardBorder = isDark ? hslToHex(h, 18, 22) : hslToHex(h, 42, 91);
  const divider = isDark ? hslToHex(h, 18, 19) : hslToHex(h, 42, 93);
  const maskBlock = isDark ? hslToHex(h, 26, 22) : hslToHex(h, 52, 91);

  const mint = isDark
    ? hslToHex(h, baseSat, 72)
    : hslToHex(h, Math.min(72, baseSat + 16), 86);
  const onMint = isDark
    ? guardContrast(h, 50, 13, mint, 'darker', 4.5)
    : guardContrast(h, 48, 23, mint, 'darker', 4.5);

  const accent = isDark
    ? guardContrast(h, Math.min(65, baseSat + 10), 76, card, 'lighter', 4.5)
    : guardContrast(h, Math.min(55, baseSat), 46, card, 'darker', 4.5);
  const accentSoft = isDark ? hslToHex(h, 32, 20) : hslToHex(h, 64, 94);
  const onAccent = isDark ? hslToHex(h, 46, 12) : '#FFFFFF';

  const textPrimary = isDark ? hslToHex(h, 35, 94) : hslToHex(h, 26, 18);
  const textSecondary = isDark ? hslToHex(h, 18, 71) : hslToHex(h, 16, 41);
  const textTertiary = isDark ? hslToHex(h, 14, 55) : hslToHex(h, 15, 59);

  // 固定语义马卡龙色（若与主题色相近 < 25°，自动加深 1px 描边保证肌肉记忆清晰区分）
  const strengthen = (semanticHue: number, normalBorder: string, strongBorder: string) =>
    hueDistance(h, semanticHue) < 25 ? strongBorder : normalBorder;

  const semantic: SemanticPalette = isDark
    ? {
        mintGreen: {
          bg: '#1D332B',
          fg: '#83D7B6',
          border: strengthen(156, '#2D5244', '#4B8A72'),
        },
        pink: {
          bg: '#3B222B',
          fg: '#F59BB2',
          border: strengthen(342, '#5E3444', '#944D68'),
        },
        lemon: {
          bg: '#38301B',
          fg: '#F3D27A',
          border: strengthen(46, '#5A4C28', '#8C743B'),
        },
        lilac: {
          bg: '#2A2642',
          fg: '#C5BEFA',
          border: strengthen(252, '#433D69', '#6B62A6'),
        },
        peach: {
          bg: '#3B2920',
          fg: '#F6B18C',
          border: strengthen(22, '#604233', '#94654D'),
        },
      }
    : {
        mintGreen: {
          bg: '#D4F1E6',
          fg: '#1F5C46',
          border: strengthen(156, '#BCE6D6', '#67B89B'),
        },
        pink: {
          bg: '#FBDDE6',
          fg: '#7A2842',
          border: strengthen(342, '#F4C1D1', '#D67B98'),
        },
        lemon: {
          bg: '#FFF2C6',
          fg: '#6E5210',
          border: strengthen(46, '#F5DF98', '#D4B04A'),
        },
        lilac: {
          bg: '#E6E2FA',
          fg: '#3E3272',
          border: strengthen(252, '#D0C9F4', '#978AE0'),
        },
        peach: {
          bg: '#FFE3D4',
          fg: '#7A3B1E',
          border: strengthen(22, '#F8CBB3', '#DE936E'),
        },
      };

  const built: AppTheme = {
    mode,
    seed: { hex: normHex, softness },
    hue: h,
    bg,
    card,
    cardBorder,
    sunken,
    maskBlock,
    textPrimary,
    textSecondary,
    textTertiary,
    accent,
    accentSoft,
    mint,
    onMint,
    highlightYellow: semantic.lemon.bg,
    highlightYellowText: semantic.lemon.fg,
    onAccent,
    success: semantic.mintGreen.fg,
    warning: semantic.lemon.fg,
    danger: isDark ? '#F08AA0' : '#C95B78',
    divider,
    tabBar: card,
    tabBarBorder: cardBorder,
    glassBg: isDark ? hexWithAlpha(card, 0.94) : 'rgba(255, 255, 255, 0.94)',
    glassBorder: isDark ? hexWithAlpha(accent, 0.24) : hexWithAlpha(accent, 0.16),
    glassInnerPill: sunken,
    fire: semantic.peach.fg,
    fireSoft: semantic.peach.bg,
    swipeMinus: isDark ? '#D46E88' : '#E78FA7',
    swipeEdit: isDark ? '#70A1D7' : '#85B4E6',
    swipeStar: isDark ? '#D8AE48' : '#EBC35B',
    swipeMaster: isDark ? '#4EA886' : '#65C4A2',
    semantic,
    mastery: {
      unlearned: { fg: textSecondary, bg: sunken, border: cardBorder },
      mastered_green: semantic.mintGreen,
      known_blue: { fg: accent, bg: accentSoft, border: cardBorder },
      fuzzy_yellow: semantic.lemon,
      unfamiliar_red: semantic.pink,
    },
  };

  if (themeCache.size > 48) themeCache.clear();
  themeCache.set(cacheKey, built);
  return built;
}

/** 默认「冰川奶蓝」浅色 / 深色主题（向后兼容旧导入） */
export const lightTheme: AppTheme = buildTheme(DEFAULT_THEME_SEED, 'light');
export const darkTheme: AppTheme = buildTheme(DEFAULT_THEME_SEED, 'dark');

/**
 * 20+ 级不熟悉度阶梯色（§1.3）：浅樱粉 #FDE8EE → 玫瑰莓果 #C95B78
 * 仅用于单词行左侧 4px 竖条与角标数字，绝不给整行染色。
 */
export function getUnfamiliarStripColors(
  count: number,
  mode: 'light' | 'dark'
): { bg: string; text: string } {
  const level = Math.max(0, Math.floor(count));
  if (level === 0) {
    return mode === 'dark'
      ? { bg: '#252F37', text: '#7C8C9C' }
      : { bg: '#ECF3F8', text: '#8596A7' };
  }

  const t = Math.min(1, Math.pow(level / 22, 0.78));

  if (mode === 'dark') {
    const r = Math.round(78 + (214 - 78) * t);
    const g = Math.round(46 + (96 - 46) * t);
    const b = Math.round(62 + (126 - 62) * t);
    return {
      bg: `rgb(${r}, ${g}, ${b})`,
      text: level >= 4 ? '#FFFFFF' : '#F4D7E0',
    };
  }

  const r = Math.round(253 + (201 - 253) * t);
  const g = Math.round(232 + (91 - 232) * t);
  const b = Math.round(238 + (120 - 238) * t);
  return {
    bg: `rgb(${r}, ${g}, ${b})`,
    text: level >= 8 ? '#FFFFFF' : '#7A2842',
  };
}

/** 按用户偏好 + 系统外观 + 主题种子解析最终主题 */
export function getTheme(
  mode: ThemeMode,
  systemScheme: 'light' | 'dark' | null | undefined,
  seed: ThemeSeed = DEFAULT_THEME_SEED
): AppTheme {
  const resolved: 'light' | 'dark' =
    mode === 'light'
      ? 'light'
      : mode === 'dark'
        ? 'dark'
        : systemScheme === 'dark'
          ? 'dark'
          : 'light';
  return buildTheme(seed, resolved);
}

/** 熟练度标签色快捷取值 */
export function masteryPalette(theme: AppTheme, tag: MasteryColorTag): MasteryPalette {
  return theme.mastery[tag];
}
