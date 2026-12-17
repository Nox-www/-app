/**
 * 插件 · ext-walkman · 文件 ② —— src/features/ext-walkman/tracks.ts
 * --------------------------------------------------------
 * 随身听播报单元装载：今日任务 / 指定 List / 生词本。
 * 复用 @features/core-study 的 loadStudySession（与背词会话同一套排序与去重口径）。
 */

import type { Word } from '@core/contracts/types';
import { getStudyListById, getWordsByIds, listVocabNotebookProgress } from '@core/database/repositories';
import { getTodayFlexiblePlanBundle } from '@core/scheduler/DailyTaskService';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore } from '@core/state/appStore';

import { sanitizeZhForSpeech } from './steps';
import type { WalkmanSource, WalkmanTrack } from './types';

/** 中文 TTS 文本：只取释义正文（去掉 n./v.、v./n. 等词性缩写，避免 TTS 逐字母念或读“斜杠 n”） */
export function buildZhText(word: Word): string {
  const parts = word.meanings
    .map((meaning) => sanitizeZhForSpeech(meaning.zh))
    .filter((text) => text.length > 0)
    .slice(0, 3);
  if (parts.length === 0) return '';
  return parts.join('；');
}

function orderWordsByIds(wordIds: readonly string[], words: readonly Word[]): Word[] {
  const byId = new Map<string, Word>();
  for (const w of words) byId.set(w.id, w);
  const out: Word[] = [];
  for (const id of wordIds) {
    const w = byId.get(id);
    if (w) out.push(w);
  }
  return out;
}

function toTracks(words: readonly Word[]): WalkmanTrack[] {
  const seen = new Set<string>();
  const tracks: WalkmanTrack[] = [];
  for (const word of words) {
    if (seen.has(word.id)) continue;
    seen.add(word.id);
    tracks.push({ word, zhText: buildZhText(word) });
  }
  return tracks;
}

export interface WalkmanLoadResult {
  title: string;
  tracks: WalkmanTrack[];
  /** 指定来源（如某 List）已被删除时为 true，供随身听停止并提示 */
  sourceMissing?: boolean;
}

/**
 * 装载随身听播放队列（只读，绝不触发任何打卡或修改计划状态）：
 *   - today：复用与首页完全一致的弹性计划今日单元（必做新学 + 当日追加 + 待续结转 + 到期复习 + 独立复习词 + 加餐），
 *            按稳定 word.id 去重，已完成单元仍可随时回听；
 *   - list：指定 List 原顺序回听；若该 List 已被删除则返回 sourceMissing = true；
 *   - notebook：生词本全量词。
 */
export async function loadWalkmanTracks(
  source: WalkmanSource,
  listId: string | null
): Promise<WalkmanLoadResult> {
  const settings = useAppStore.getState().settings;
  const dateKey = todayDateKey();

  if (source === 'notebook') {
    const progress = await listVocabNotebookProgress(500);
    const wordIds = progress.map((item) => item.wordId);
    const words = orderWordsByIds(wordIds, await getWordsByIds(wordIds));
    return { title: '生词本随身听', tracks: toTracks(words) };
  }

  if (source === 'list') {
    const trimmed = listId ? listId.trim() : '';
    if (!trimmed) {
      return { title: '指定单元随身听', tracks: [], sourceMissing: true };
    }
    const list = await getStudyListById(trimmed);
    if (!list) {
      return { title: '原单元已删除', tracks: [], sourceMissing: true };
    }
    const words = orderWordsByIds(list.wordIds, await getWordsByIds(list.wordIds));
    return { title: list.title, tracks: toTracks(words) };
  }

  // today：严格复用弹性计划统一入口（含必做 + 追加 + 到期复习，已完成组仍可回听，按 word.id 稳定去重）
  const flex = await getTodayFlexiblePlanBundle(
    dateKey,
    settings.activeBookId,
    settings.dailyNewListQuota
  );
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const pushId = (id: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    orderedIds.push(id);
  };

  if (flex.loadedPlan) {
    for (const unit of flex.loadedPlan.todayPlan.units) {
      for (const wid of unit.wordIds) pushId(wid);
    }
  } else {
    for (const list of flex.bundle.plannedNewLists) {
      for (const wid of list.wordIds) pushId(wid);
    }
    for (const list of flex.bundle.dueReviewLists) {
      for (const wid of list.wordIds) pushId(wid);
    }
  }
  for (const word of flex.bundle.dueReviewWords) pushId(word.id);
  for (const extra of flex.bundle.extraNewWords) pushId(extra.wordId);

  const fetched = orderedIds.length > 0 ? await getWordsByIds(orderedIds) : [];
  const words = orderWordsByIds(orderedIds, fetched);

  return {
    title: `Day ${flex.activeDay} · 今日随身听`,
    tracks: toTracks(words),
  };
}
