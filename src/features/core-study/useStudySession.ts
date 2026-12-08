/**
 * 工单 #05 · 文件 ⑥  ——  src/features/core-study/useStudySession.ts
 * --------------------------------------------------------
 * 背词会话控制器（两种模式共用同一份状态，顶部可无缝切换）：
 *   - 装载会话词条 + 已有进度
 *   - 提交反馈：EbbinghausScheduler 纯函数算新状态 -> wordProgressRepository.upsert 落库
 *     （repositories 内部自动 updatedAt = Date.now() + 写 sync_oplog，满足双安卓 LWW 合并）
 *   - 生词(红) 自动进生词本、熟词(绿) 移出复习队列（applyFeedbackToProgress 已处理）
 *   - 加餐词完成初记后标记 isConsumed
 *   - 整组完成：写 List 首学日期 / 打勾到期复习阶段，并广播
 *     'list:completed' 与 'session:finished'（触发外部 SKILL.md 更新与 WebDAV 同步）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { audioService } from '@core/audio/AudioService';
import type { PracticeMode, StudyList, Word } from '@core/contracts/types';
import { getDeviceId } from '@core/database/schema';
import {
  consumeExtraWordsForDate,
  formatDateKey,
  studyListRepository,
  wordProgressRepository,
} from '@core/database/repositories';
import { eventBus } from '@core/event-bus/EventBus';
import {
  applyFeedbackToProgress,
  ebbinghausScheduler,
} from '@core/scheduler/EbbinghausScheduler';
import { useAppStore } from '@core/state/appStore';

import { loadStudySession } from './sessionData';
import { summarizeFeedback } from './studyHelpers';
import type {
  FeedbackMap,
  ProgressMap,
  SessionPayload,
  SessionSummary,
  SessionWordItem,
  StudyFeedback,
} from './types';

export type StudySessionStatus = 'loading' | 'ready' | 'error' | 'finished';

export interface UseStudySessionOptions {
  dateKey: string;
  bookId: string | null;
  dailyNewListQuota: number;
  listId: string | null;
  /** 当前练习模式（列表遮挡 / 汉→英闪卡），写入 lastPracticeMode */
  practiceMode: PracticeMode;
  accent: 'us' | 'uk';
}

export interface StudySessionController {
  status: StudySessionStatus;
  errorMessage: string | null;
  payload: SessionPayload | null;
  items: SessionWordItem[];
  progressById: ProgressMap;
  feedbackById: FeedbackMap;
  summary: SessionSummary;
  reload: () => Promise<void>;
  speak: (word: Word) => void;
  submitFeedback: (item: SessionWordItem, feedback: StudyFeedback) => Promise<void>;
}

const EMPTY_ITEMS: readonly SessionWordItem[] = [];
const EMPTY_PROGRESS: ProgressMap = {};
const EMPTY_FEEDBACK: FeedbackMap = {};

function colorTagToFeedback(tag: string): StudyFeedback | undefined {
  if (tag === 'mastered_green') return 'mastered';
  if (tag === 'known_blue') return 'know';
  if (tag === 'fuzzy_yellow') return 'fuzzy';
  if (tag === 'unfamiliar_red') return 'unfamiliar';
  return undefined;
}

/** 整组收尾：List 状态落库 + 广播完成事件 */
async function finalizeStudySession(payload: SessionPayload, dateKey: string): Promise<void> {
  for (const list of payload.lists) {
    const touched = payload.items.some((item) => item.listId === list.id);
    if (!touched) continue;

    const isNewList = list.firstStudiedDate === undefined || list.firstStudiedDate === dateKey;
    if (isNewList) {
      // 新学 List：登记首学日期（否则刷新后会被判定为「未开始」而重复排进今日计划）
      if (list.firstStudiedDate === undefined) {
        const record: StudyList = { ...list, firstStudiedDate: dateKey };
        await studyListRepository.upsert(record);
      }
    } else {
      // 复习 List：把今天到期的艾宾浩斯阶段打勾
      const dueStages = ebbinghausScheduler.getDueStages(list, dateKey);
      for (const stage of dueStages) {
        await studyListRepository.markReviewStageCompleted(list.id, stage, dateKey);
      }
    }

    await eventBus.emit('list:completed', { listId: list.id, date: dateKey });
  }

  await eventBus.emit('session:finished', { studiedCount: payload.items.length, date: dateKey });
}

export function useStudySession(options: UseStudySessionOptions): StudySessionController {
  const { dateKey, bookId, dailyNewListQuota, listId, practiceMode, accent } = options;

  const [status, setStatus] = useState<StudySessionStatus>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [payload, setPayload] = useState<SessionPayload | null>(null);
  const [progressById, setProgressById] = useState<ProgressMap>(EMPTY_PROGRESS);
  const [feedbackById, setFeedbackById] = useState<FeedbackMap>(EMPTY_FEEDBACK);

  const finishedRef = useRef(false);
  const startedListIdsRef = useRef<Set<string>>(new Set());
  const practiceModeRef = useRef<PracticeMode>(practiceMode);
  practiceModeRef.current = practiceMode;

  // 进度镜像：连续快速点击同一词时也能拿到最新进度，避免闭包读到旧值
  const progressRef = useRef<ProgressMap>(EMPTY_PROGRESS);
  progressRef.current = progressById;

  const load = useCallback(async () => {
    finishedRef.current = false;
    startedListIdsRef.current = new Set();
    setStatus('loading');
    setErrorMessage(null);
    setFeedbackById(EMPTY_FEEDBACK);
    setProgressById(EMPTY_PROGRESS);

    try {
      const loaded = await loadStudySession({ dateKey, bookId, dailyNewListQuota, listId });
      for (const list of loaded.lists) {
        if (list.firstStudiedDate !== undefined) {
          startedListIdsRef.current.add(list.id);
        }
      }

      const entries = await Promise.all(
        loaded.items.map(async (item) => {
          const progress = await wordProgressRepository.get(item.word.id);
          return progress !== null ? ([item.word.id, progress, item.key] as const) : null;
        })
      );

      const map: ProgressMap = {};
      const restoredFeedback: FeedbackMap = {};
      for (const entry of entries) {
        if (entry !== null) {
          const [wordId, progress, itemKey] = entry;
          map[wordId] = progress;
          if (progress.lastStudiedAt > 0 && formatDateKey(new Date(progress.lastStudiedAt)) === dateKey) {
            const restored = colorTagToFeedback(progress.colorTag);
            if (restored !== undefined) {
              restoredFeedback[itemKey] = restored;
            }
          }
        }
      }

      setPayload(loaded);
      setProgressById(map);
      setFeedbackById(restoredFeedback);
      setStatus('ready');
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[core-study] 会话装载失败：', error);
      setErrorMessage(message);
      setStatus('error');
    }
  }, [dateKey, bookId, dailyNewListQuota, listId]);

  useEffect(() => {
    void load();
  }, [load]);

  const speak = useCallback(
    (word: Word) => {
      void audioService.speakWord(word.spelling, accent);
    },
    [accent]
  );

  const submitFeedback = useCallback(
    async (item: SessionWordItem, feedback: StudyFeedback) => {
      try {
        const deviceId = await getDeviceId();
        const next = applyFeedbackToProgress(
          progressRef.current[item.word.id] ?? null,
          item.word.id,
          feedback,
          dateKey,
          deviceId,
          practiceModeRef.current
        );
        const saved = await wordProgressRepository.upsert(next);

        progressRef.current = { ...progressRef.current, [item.word.id]: saved };
        setProgressById(progressRef.current);
        setFeedbackById((prev) => ({ ...prev, [item.key]: feedback }));

        void eventBus.emit('word:reviewed', {
          wordId: item.word.id,
          isCorrect: feedback === 'know' || feedback === 'mastered',
          mode: practiceModeRef.current,
        });

        // 若属于新学 List，背下第一个词即刻锁定该 List 首学日期（防止中途退出丢失计划进度）
        if (item.listId !== null && !startedListIdsRef.current.has(item.listId) && payload !== null) {
          const targetList = payload.lists.find((l) => l.id === item.listId);
          if (targetList !== undefined && targetList.firstStudiedDate === undefined) {
            startedListIdsRef.current.add(item.listId);
            targetList.firstStudiedDate = dateKey;
            await studyListRepository.upsert({ ...targetList, firstStudiedDate: dateKey });
          }
        }

        // 加餐词完成初记 -> 标记已消费（明天不会重复出现在今日队列里）
        if (item.extra !== null && !item.extra.isConsumed) {
          await consumeExtraWordsForDate(item.extra.targetDate, [item.word.id]);
        }
      } catch (error: unknown) {
        console.warn('[core-study] 保存复习反馈失败：', item.word.spelling, error);
      }
    },
    [dateKey, payload]
  );

  // 整组完成检测（幂等，只收尾一次）
  useEffect(() => {
    if (status !== 'ready' || payload === null || payload.items.length === 0) return;
    if (finishedRef.current) return;
    const allDone = payload.items.every((item) => feedbackById[item.key] !== undefined);
    if (!allDone) return;

    finishedRef.current = true;
    void finalizeStudySession(payload, dateKey)
      .then(() => {
        setStatus('finished');
        // 让首页今日任务 / 明日加餐计数立刻反映最新进度
        void useAppStore.getState().refreshToday();
      })
      .catch((error: unknown) => {
        console.error('[core-study] 会话收尾失败：', error);
        setStatus('finished');
      });
  }, [status, payload, feedbackById, dateKey]);

  const items = payload !== null ? payload.items : EMPTY_ITEMS;

  const summary = useMemo(
    () => summarizeFeedback(items, feedbackById),
    [items, feedbackById]
  );

  return {
    status,
    errorMessage,
    payload,
    items: items as SessionWordItem[],
    progressById,
    feedbackById,
    summary,
    reload: load,
    speak,
    submitFeedback,
  };
}
