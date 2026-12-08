/**
 * src/core/theme/theme.ts
 * --------------------------------------------------------
 * 全软件统一「日系文具感 · 米白薄荷绿」设计系统（零白屏、零重阴影）：
 *   - 浅色主题（lightTheme）：柔和米白纸底 #F7F6F0 + 纯白大圆角卡片 + 薄荷绿主色调 #A6DFA4 + 深森绿点缀 #2F6F4E
 *   - 深色主题（darkTheme）：同源深森墨黑夜读底 #141915 + 柔和夜光薄荷绿 #7FD19C，保持统一气质
 *   - 重点词汇高亮令牌：淡黄 #FAF0C8 / 淡绿 #DFF2E4 圆角色块（深浅双主题自适应）
 *   - 20+ 级柔和珊瑚红不熟悉度阶梯色（跨词书通用）
 */

import type { MasteryColorTag } from '../contracts/types';

export type ThemeMode = 'light' | 'dark' | 'system';
export type FontScaleMode = 'small' | 'normal' | 'large';

/** 单个熟练度标签的三件套颜色：文字 / 底色 / 描边 */
export interface MasteryPalette {
  fg: string;
  bg: string;
  border: string;
}

export interface AppTheme {
  mode: 'light' | 'dark';
  /** 页面底色（浅色：温暖日系米白 #F7F6F0；深色：深森夜色 #141915） */
  bg: string;
  /** 卡片 / 浮层底色（大圆角无重阴影） */
  card: string;
  /** 柔和极细描边 */
  cardBorder: string;
  /** 凹陷区域（输入框、次级底槽、分段控件底槽） */
  sunken: string;
  /** 遮罩按钮底色（列表右侧「点击显示」） */
  maskBlock: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  /** 深绿点缀色（文字高亮、主确认动作、选中边框，对比度 ≥ 5.5:1） */
  accent: string;
  /** 淡薄荷绿柔和底（重点词汇淡绿圆角色块、轻提示底） */
  accentSoft: string;
  /** 薄荷绿主色调（胶囊按钮、悬浮圆钮、跟读方块、播放激活态） */
  mint: string;
  /** 薄荷绿上的深森绿文字/线条图标 */
  onMint: string;
  /** 淡黄圆角色块高亮（重点词、生词标注、收藏高亮） */
  highlightYellow: string;
  highlightYellowText: string;
  /** 深绿强调色上的反白文字 */
  onAccent: string;
  success: string;
  warning: string;
  danger: string;
  divider: string;
  tabBar: string;
  tabBarBorder: string;
  /** 悬浮功能层半透明纸感材质（底栏、展开胶囊托盘、播放胶囊坞） */
  glassBg: string;
  glassBorder: string;
  glassInnerPill: string;
  /** 明日额外词专属暖琥珀色 */
  fire: string;
  fireSoft: string;
  /** 侧滑操作柔和文具色块（连续无缺口） */
  swipeMinus: string;
  swipeEdit: string;
  swipeStar: string;
  swipeMaster: string;
  /** 熟练度标签色 */
  mastery: Record<MasteryColorTag, MasteryPalette>;
}

export const spacing = {
  xs: 4,
  sm: 8,
  md: 14,
  lg: 18,
  xl: 24,
  xxl: 34,
} as const;

export const radius = {
  sm: 10,
  md: 14,
  lg: 20,
  xl: 26,
  pill: 999,
} as const;

export const fontSize = {
  caption: 12,
  small: 13,
  body: 15,
  subhead: 16,
  title: 19,
  headline: 24,
  display: 30,
} as const;

export function fontScaleFactor(mode: FontScaleMode): number {
  if (mode === 'small') return 0.92;
  if (mode === 'large') return 1.12;
  return 1;
}

export function scaleFont(base: number, mode: FontScaleMode): number {
  return Math.round(base * fontScaleFactor(mode));
}

/** 日系文具感浅色主题：米白纸底 + 薄荷绿主色调 + 深森绿点缀 + 淡黄/淡绿高亮 + 无重阴影 */
export const lightTheme: AppTheme = {
  mode: 'light',
  bg: '#F7F6F0',
  card: '#FFFFFF',
  cardBorder: '#E9E7DC',
  sunken: '#EFEEE5',
  maskBlock: '#ECEEE2',
  textPrimary: '#1E251F',
  textSecondary: '#58635A',
  textTertiary: '#7F8B81',
  accent: '#2D6A4F',
  accentSoft: '#E2F3E7',
  mint: '#A7E0B5',
  onMint: '#173828',
  highlightYellow: '#FBF1C9',
  highlightYellowText: '#6B5312',
  onAccent: '#FFFFFF',
  success: '#2D7A53',
  warning: '#B57F15',
  danger: '#C94A4A',
  divider: '#EAE8DE',
  tabBar: '#FAF9F4',
  tabBarBorder: '#E7E5DA',
  glassBg: 'rgba(241, 245, 236, 0.96)',
  glassBorder: 'rgba(45, 106, 79, 0.22)',
  glassInnerPill: '#FFFFFF',
  fire: '#C46D27',
  fireSoft: '#FBF0E4',
  swipeMinus: '#DE6E5B',
  swipeEdit: '#5A8EC9',
  swipeStar: '#DFB048',
  swipeMaster: '#4B9B76',
  mastery: {
    unlearned: { fg: '#58635A', bg: '#EFEEE5', border: '#E1E0D5' },
    mastered_green: { fg: '#236647', bg: '#E1F3E7', border: '#BCE2C9' },
    known_blue: { fg: '#2D68A8', bg: '#E6F0FA', border: '#C2D9F2' },
    fuzzy_yellow: { fg: '#8D6610', bg: '#FBF1C9', border: '#EEDB92' },
    unfamiliar_red: { fg: '#B83F3F', bg: '#FCEBEB', border: '#F2C6C6' },
  },
};

/** 同源深森夜读暗黑主题：深森墨底 + 柔和薄荷绿 + 深黄/深绿高亮，100% 风格统一零白屏 */
export const darkTheme: AppTheme = {
  mode: 'dark',
  bg: '#141916',
  card: '#1C231E',
  cardBorder: '#2A342D',
  sunken: '#222B25',
  maskBlock: '#26312A',
  textPrimary: '#EEF3EE',
  textSecondary: '#A1AFA4',
  textTertiary: '#77867B',
  accent: '#7FD19C',
  accentSoft: '#1E3628',
  mint: '#6CC48C',
  onMint: '#0F2217',
  highlightYellow: '#3B341C',
  highlightYellowText: '#F0D57E',
  onAccent: '#0F2016',
  success: '#62C488',
  warning: '#E5BC5A',
  danger: '#E36B6B',
  divider: '#27312A',
  tabBar: '#131815',
  tabBarBorder: '#252F28',
  glassBg: 'rgba(31, 41, 34, 0.96)',
  glassBorder: 'rgba(127, 209, 156, 0.28)',
  glassInnerPill: '#161D18',
  fire: '#E89B54',
  fireSoft: '#342619',
  swipeMinus: '#D86352',
  swipeEdit: '#4F85C4',
  swipeStar: '#D4A43C',
  swipeMaster: '#459670',
  mastery: {
    unlearned: { fg: '#A1AFA4', bg: '#222B25', border: '#313D35' },
    mastered_green: { fg: '#7FD19C', bg: '#1B3224', border: '#2D523C' },
    known_blue: { fg: '#7CB3F0', bg: '#1A293B', border: '#2B425E' },
    fuzzy_yellow: { fg: '#ECC56B', bg: '#352D19', border: '#544726' },
    unfamiliar_red: { fg: '#EB7D7D', bg: '#382123', border: '#5A3236' },
  },
};

/**
 * 20+ 级柔和珊瑚红不熟悉度阶梯色（与米白纸感融合，不刺眼、层级分明）：
 */
export function getUnfamiliarStripColors(
  count: number,
  mode: 'light' | 'dark'
): { bg: string; text: string } {
  const level = Math.max(0, Math.floor(count));
  if (level === 0) {
    return mode === 'dark'
      ? { bg: '#27312A', text: '#8C9B90' }
      : { bg: '#EAEAE0', text: '#6A756C' };
  }

  const t = Math.min(1, Math.pow(level / 22, 0.78));

  if (mode === 'dark') {
    const r = Math.round(72 + (214 - 72) * t);
    const g = Math.round(52 + (62 - 52) * t);
    const b = Math.round(56 + (64 - 56) * t);
    return {
      bg: `rgb(${r}, ${g}, ${b})`,
      text: level >= 4 ? '#FFFFFF' : '#EED6D8',
    };
  }

  const r = Math.round(247 + (206 - 247) * t);
  const g = Math.round(221 + (68 - 221) * t);
  const b = Math.round(218 + (66 - 218) * t);
  return {
    bg: `rgb(${r}, ${g}, ${b})`,
    text: level >= 8 ? '#FFFFFF' : '#852828',
  };
}

/** 按用户偏好 + 系统外观解析出最终主题 */
export function getTheme(
  mode: ThemeMode,
  systemScheme: 'light' | 'dark' | null | undefined
): AppTheme {
  if (mode === 'light') return lightTheme;
  if (mode === 'dark') return darkTheme;
  return systemScheme === 'light' ? lightTheme : darkTheme;
}

/** 熟练度标签色快捷取值 */
export function masteryPalette(theme: AppTheme, tag: MasteryColorTag): MasteryPalette {
  return theme.mastery[tag];
}
