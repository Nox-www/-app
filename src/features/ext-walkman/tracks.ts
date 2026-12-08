/**
 * 插件 · ext-walkman · 文件 ② —— src/features/ext-walkman/tracks.ts
 * --------------------------------------------------------
 * 随身听播报单元装载：今日任务 / 指定 List / 生词本。
 * 复用 @features/core-study 的 loadStudySession（与背词会话同一套排序与去重口径）。
 */

import type { Word } from '@core/contracts/types';
import { getWordsByIds, listVocabNotebookProgress } from '@core/database/repositories';
import { todayDateKey } from '@core/scheduler/EbbinghausScheduler';
import { useAppStore } from '@core/state/appStore';
import { loadStudySession } from '@features/core-study';

import type { WalkmanSource, WalkmanTrack } from './types';

/** 中文 TTS 文本：只取释义正文（去掉 n./v. 这类词性缩写，避免 TTS 逐字母念） */
export function buildZhText(word: Word): string {
  const parts = word.meanings
    .map((meaning) => meaning.zh.trim())
    .filter((text) => text.length > 0)
    .slice(0, 3);
  if (parts.length === 0) return '暂无释义';
  return parts.join('；');
}

function toTracks(words: readonly Word[]): WalkmanTrack[] {
  return words.map((word) => ({ word, zhText: buildZhText(word) }));
}

export interface WalkmanLoadResult {
  title: string;
  tracks: WalkmanTrack[];
}

export async function loadWalkmanTracks(
  source: WalkmanSource,
  listId: string | null
): Promise<WalkmanLoadResult> {
  const settings = useAppStore.getState().settings;
  const dateKey = todayDateKey();

  if (source === 'notebook') {
    const progress = await listVocabNotebookProgress(500);
    const wordIds = progress.map((item) => item.wordId);
    const words = await getWordsByIds(wordIds);
    return { title: '生词本随身听', tracks: toTracks(words) };
  }

  const payload = await loadStudySession({
    dateKey,
    bookId: settings.activeBookId,
    dailyNewListQuota: settings.dailyNewListQuota,
    listId: source === 'list' ? listId : null,
  });

  const words = payload.items.map((item) => item.word);
  return {
    title: source === 'list' ? payload.title : '今日任务随身听',
    tracks: toTracks(words),
  };
}
