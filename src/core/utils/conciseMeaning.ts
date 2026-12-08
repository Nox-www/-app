/**
 * src/core/utils/conciseMeaning.ts
 * --------------------------------------------------------
 * 单词释义智能精简器：
 *   - 剔除词典中冗长的括号解释（如“(通过算数或仔细思考而解决的)”、“(尤指国际象棋等)”）
 *   - 过滤冷僻/古旧标记义项（〈古〉、〈方〉、【棋】等）
 *   - 每个词性仅保留最常见的前 2~3 个核心短释义，杜绝生僻大段百科式堆砌
 */

import type { WordMeaning } from '../contracts/types';

/** 移除中英文圆括号、方括号、书名号、尖括号内的冗长补充说明 */
function stripBracketClutter(text: string): string {
  return text
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/【[^】]*】/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/〈[^〉]*〉/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const OBSCURE_KEYWORDS = [
  '国际象棋',
  '排局',
  '棋式',
  '纹章',
  '古语',
  '旧词',
  '罕用',
  '方言',
  '苏格兰',
  '英古',
];

function isObscureSense(sense: string): boolean {
  if (sense.length === 0) return true;
  for (const kw of OBSCURE_KEYWORDS) {
    if (sense.includes(kw)) return true;
  }
  return false;
}

/**
 * 精简单个词性下的中文释义文本：
 * 例如 "问题，难题，困难；疾病；(通过算数或仔细思考而解决的)题；(感觉上)不喜欢，不情愿；(尤指国际象棋等)棋式，排局"
 *   -> "问题，难题"
 */
export function shortenZhSense(rawZh: string, maxItems = 2, maxChars = 16): string {
  const cleaned = stripBracketClutter(rawZh);
  if (cleaned.length === 0) return rawZh.trim().slice(0, maxChars);

  const rawTokens = cleaned
    .split(/[；;，,、]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !isObscureSense(s));

  const picked: string[] = [];
  const seen = new Set<string>();

  for (const token of rawTokens) {
    if (seen.has(token)) continue;
    // 跳过超过 10 个字的长解释句（优先短促核心词义）
    if (token.length > 10 && picked.length > 0) continue;
    seen.add(token);
    const candidate = picked.length === 0 ? token : `${picked.join('，')}，${token}`;
    if (candidate.length > maxChars && picked.length > 0) break;
    picked.push(token);
    if (picked.length >= maxItems) break;
  }

  if (picked.length === 0) {
    const first = rawTokens[0] ?? cleaned;
    return first.length > maxChars ? `${first.slice(0, maxChars)}…` : first;
  }
  return picked.join('，');
}

/**
 * 将一组词性释义精简为最常用的前 maxPosGroups 个词性，且合并同词性重复行
 */
export function conciseWordMeanings(
  meanings: readonly WordMeaning[],
  maxPosGroups = 2,
  maxSensesPerPos = 2
): WordMeaning[] {
  if (meanings.length === 0) return [];

  const grouped: Array<{ pos: string; rawList: string[] }> = [];
  const posIndex = new Map<string, number>();

  for (const item of meanings) {
    const pos = item.pos.trim();
    const zh = item.zh.trim();
    if (!zh) continue;
    const key = pos.toLowerCase();
    const existingIdx = posIndex.get(key);
    if (existingIdx !== undefined) {
      grouped[existingIdx].rawList.push(zh);
    } else {
      posIndex.set(key, grouped.length);
      grouped.push({ pos, rawList: [zh] });
    }
  }

  const result: WordMeaning[] = [];
  for (const group of grouped) {
    const combined = group.rawList.join('；');
    const shortZh = shortenZhSense(combined, maxSensesPerPos, 16);
    if (shortZh.length > 0) {
      result.push({ pos: group.pos, zh: shortZh });
    }
    if (result.length >= maxPosGroups) break;
  }

  return result.length > 0 ? result : [{ pos: meanings[0].pos, zh: shortenZhSense(meanings[0].zh, 2, 16) }];
}

/** 单行最简展示（用于列表行、词头摘要、搜索联想下拉框） */
export function formatConciseMeaningLine(
  meanings: readonly WordMeaning[],
  customMeaning?: string
): string {
  if (customMeaning && customMeaning.trim().length > 0) {
    return customMeaning.trim();
  }
  const concise = conciseWordMeanings(meanings, 2, 2);
  if (concise.length === 0) return '暂无释义';
  return concise
    .map((m) => (m.pos ? `${m.pos} ${m.zh}` : m.zh))
    .join('；');
}
