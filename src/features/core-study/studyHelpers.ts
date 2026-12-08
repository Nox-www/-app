/**
 * 工单 #05 · 文件 ②  ——  src/features/core-study/studyHelpers.ts
 * --------------------------------------------------------
 * 背词会话用到的纯函数与常量（零副作用、零 IO，方便单测与复用）。
 */

import type { MasteryColorTag, Word, WordMeaning } from '@core/contracts/types';
import type { AppTheme } from '@core/theme/theme';

import type { FeedbackMap, SessionSummary, SessionWordItem, StudyFeedback } from './types';

// ==========================================================
// 1. 反馈按钮 / 小圆点配置
// ==========================================================

export interface FeedbackOption {
  feedback: StudyFeedback;
  /** 闪卡底部按钮文案 */
  label: string;
  /** 列表小圆点 / 汇总用短文案 */
  shortLabel: string;
  colorTag: MasteryColorTag;
}

/** 列表模式右侧四色小圆点顺序：认识(蓝) / 模糊(黄) / 生词(红) / 熟词(绿) */
export const LIST_DOT_OPTIONS: readonly FeedbackOption[] = [
  { feedback: 'know', label: '认识', shortLabel: '认识', colorTag: 'known_blue' },
  { feedback: 'fuzzy', label: '模糊', shortLabel: '模糊', colorTag: 'fuzzy_yellow' },
  { feedback: 'unfamiliar', label: '不认识', shortLabel: '生词', colorTag: 'unfamiliar_red' },
  { feedback: 'mastered', label: '秒懂熟词', shortLabel: '熟词', colorTag: 'mastered_green' },
];

/** 闪卡底部四个按钮顺序：不认识(红) / 模糊(黄) / 认识(蓝) / 秒懂熟词(绿) */
export const FLASHCARD_BUTTON_OPTIONS: readonly FeedbackOption[] = [
  { feedback: 'unfamiliar', label: '不认识', shortLabel: '生词', colorTag: 'unfamiliar_red' },
  { feedback: 'fuzzy', label: '模糊', shortLabel: '模糊', colorTag: 'fuzzy_yellow' },
  { feedback: 'know', label: '认识', shortLabel: '认识', colorTag: 'known_blue' },
  { feedback: 'mastered', label: '秒懂熟词', shortLabel: '熟词', colorTag: 'mastered_green' },
];

/** 列表遮挡控制栏的三个遮挡档位 */
export const MASK_OPTIONS: ReadonlyArray<{ mode: 'mask_zh' | 'mask_en' | 'show_all'; label: string }> = [
  { mode: 'mask_zh', label: '遮中文' },
  { mode: 'mask_en', label: '遮英文' },
  { mode: 'show_all', label: '全显' },
];

export function feedbackColorTag(feedback: StudyFeedback): MasteryColorTag {
  switch (feedback) {
    case 'know':
      return 'known_blue';
    case 'fuzzy':
      return 'fuzzy_yellow';
    case 'unfamiliar':
      return 'unfamiliar_red';
    case 'mastered':
      return 'mastered_green';
    default:
      return 'unlearned';
  }
}

// ==========================================================
// 2. 词条文本格式化
// ==========================================================

/** 音标统一包上斜杠：已有 / / 或 [ ] 的原样返回 */
export function formatPhonetic(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return trimmed;
  if (trimmed.startsWith('/') || trimmed.startsWith('[')) return trimmed;
  return '/' + trimmed + '/';
}

/** 按口音偏好取音标（偏好缺失时回退到另一个口音），都没有返回 null */
export function pickPhonetic(word: Word, accent: 'us' | 'uk'): string | null {
  const preferred = accent === 'uk' ? word.phoneticUk : word.phoneticUs;
  const fallback = accent === 'uk' ? word.phoneticUs : word.phoneticUk;
  const raw = preferred !== undefined && preferred.trim().length > 0 ? preferred : fallback;
  if (raw === undefined || raw.trim().length === 0) return null;
  return formatPhonetic(raw);
}

/** "adj. 短暂的；vt. 使…" */
export function joinMeanings(meanings: readonly WordMeaning[]): string {
  if (meanings.length === 0) return '（暂无释义）';
  return meanings
    .map((meaning) => (meaning.pos.trim().length > 0 ? meaning.pos.trim() + ' ' + meaning.zh : meaning.zh))
    .join('；');
}

/** 音节切分展示：e·phem·er·al；无切分或只有一个音节时返回 null */
export function joinSyllables(word: Word): string | null {
  const syllables = word.syllables;
  if (syllables === undefined || syllables.length < 2) return null;
  const parts = syllables.map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  return parts.join('·');
}

/** 词来源短标签 */
export function sourceLabel(item: SessionWordItem): string {
  if (item.source === 'extra_word') return '加餐';
  if (item.source === 'review_word') return '复习';
  return '新词';
}

// ==========================================================
// 3. 遮挡块配色（浅色柔和磨砂条 / 暗黑深灰块）
// ==========================================================

export function maskBlockColor(theme: AppTheme): string {
  return theme.mode === 'dark' ? '#343A41' : '#DCDCD6';
}

export function maskBlockHighlight(theme: AppTheme): string {
  return theme.mode === 'dark' ? '#3E454D' : '#E8E8E2';
}

// ==========================================================
// 4. 数组与汇总
// ==========================================================

/** Fisher-Yates 洗牌（返回新数组，不改入参） */
export function shuffleCopy<T>(items: readonly T[]): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const swap = copy[i];
    copy[i] = copy[j];
    copy[j] = swap;
  }
  return copy;
}

export function summarizeFeedback(
  items: readonly SessionWordItem[],
  feedbackById: FeedbackMap
): SessionSummary {
  const summary: SessionSummary = {
    total: items.length,
    studied: 0,
    know: 0,
    fuzzy: 0,
    unfamiliar: 0,
    mastered: 0,
  };
  for (const item of items) {
    const feedback = feedbackById[item.key];
    if (feedback === undefined) continue;
    summary.studied += 1;
    if (feedback === 'know') summary.know += 1;
    else if (feedback === 'fuzzy') summary.fuzzy += 1;
    else if (feedback === 'unfamiliar') summary.unfamiliar += 1;
    else if (feedback === 'mastered') summary.mastered += 1;
  }
  return summary;
}
