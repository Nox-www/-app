/**
 * src/features/ext-quiz-center/wordTelemetryTracker.ts
 * --------------------------------------------------------
 * 测验全过程「逐词小动作（Micro-Action）」采集器（纯逻辑，零 RN 依赖）：
 *   捕获并还原用户在拼写与选择测验中的每一个真实细节：
 *   - 盯题起手思考时间（first_input / thinkBeforeTypeMs）
 *   - 主动点击听音频提示（答题前 / 输入中途 / 拼错看答案时 / 答题后）
 *   - 拼写途中的删改退格与改前草稿（edit_backspace / backspaceCount）
 *   - 每一次错误提交的原样错拼字形（wrongAttempts / submit_wrong，绝不覆盖旧错字）
 *   - 看完正确答案后的观察停留时长与开始重拼节点（retype_start / answerStudyMs）
 *   - 看答案后重拼正确 vs 未重拼直接点「下一个」跳过（retypedCorrectlyAfterWrong / manual_next）
 *   - 选择题选对 / 误选具体干扰词 / 直接点「看答案」/ 答题后点看干扰词 / 长按查词典
 *   - 顶底栏快捷动作：标熟「熟」、书签收藏、不熟度减 1
 */

import {
  classifySpellingError,
  type QuizMicroActionType,
  type QuizWordActionEvent,
  type QuizWordOutcome,
} from './quizAnalytics';

const MAX_ACTIONS_PER_WORD = 32;
const MAX_PERSISTED_OUTCOMES = 300;
const MAX_ELAPSED_CLAMP_MS = 180_000;

export interface WordStartDescriptor {
  id: string;
  spelling: string;
  meaning: string;
  unfamiliarSnapshot?: number;
  starredSnapshot?: boolean;
}

interface ActiveWordCursor {
  wordId: string;
  spelling: string;
  roundNumber: number;
  shownAtMs: number;
  hasTypedFirstChar: boolean;
  wrongRevealedAtMs: number | null;
  hadWrongOnCurrentShow: boolean;
  audioPlayedBeforeSubmit: boolean;
  hasSubmittedCurrentShow: boolean;
  prevInput: string;
  backspaceBurstCount: number;
  pendingDeletePeakDraft: string;
}

export class QuizSessionTelemetryTracker {
  private readonly outcomes = new Map<string, QuizWordOutcome>();
  private cursor: ActiveWordCursor | null = null;

  public reset(): void {
    this.outcomes.clear();
    this.cursor = null;
  }

  private elapsedMs(now: number): number {
    if (!this.cursor) return 0;
    return Math.min(MAX_ELAPSED_CLAMP_MS, Math.max(0, Math.round(now - this.cursor.shownAtMs)));
  }

  private ensureOutcome(desc: WordStartDescriptor): QuizWordOutcome {
    const existing = this.outcomes.get(desc.id);
    if (existing) {
      if (desc.meaning && !existing.meaning) existing.meaning = desc.meaning;
      if (typeof desc.unfamiliarSnapshot === 'number') {
        existing.unfamiliarSnapshot = desc.unfamiliarSnapshot;
      }
      if (typeof desc.starredSnapshot === 'boolean') {
        existing.starredSnapshot = desc.starredSnapshot;
      }
      return existing;
    }
    const created: QuizWordOutcome = {
      wordId: desc.id,
      spelling: desc.spelling,
      meaning: desc.meaning,
      wrongRounds: [],
      wrongAttempts: [],
      firstAttemptMs: 0,
      maxElapsedMs: 0,
      audioPlayCount: 0,
      audioPlayedBeforeSubmit: false,
      backspaceCount: 0,
      inspectCount: 0,
      actions: [],
      unfamiliarSnapshot: desc.unfamiliarSnapshot,
      starredSnapshot: desc.starredSnapshot,
    };
    this.outcomes.set(desc.id, created);
    return created;
  }

  private currentOutcome(): QuizWordOutcome | null {
    if (!this.cursor) return null;
    return this.outcomes.get(this.cursor.wordId) ?? null;
  }

  private pushAction(
    type: QuizMicroActionType,
    now: number,
    value?: string,
    meta?: string
  ): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;
    if (!outcome.actions) outcome.actions = [];
    if (outcome.actions.length >= MAX_ACTIONS_PER_WORD) return;
    const ev: QuizWordActionEvent = {
      round: cur.roundNumber,
      type,
      atMs: this.elapsedMs(now),
    };
    if (value !== undefined) ev.value = value.slice(0, 80);
    if (meta !== undefined && meta.length > 0) ev.meta = meta.slice(0, 80);
    outcome.actions.push(ev);
  }

  private flushPendingBackspaceBurst(now: number): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;
    if (cur.backspaceBurstCount <= 0) return;
    const totalDel = outcome.backspaceCount ?? cur.backspaceBurstCount;
    const draft = cur.pendingDeletePeakDraft.trim();
    this.pushAction(
      'edit_backspace',
      now,
      draft.length > 0 ? draft : undefined,
      `删${cur.backspaceBurstCount}字·累计${totalDel}次`
    );
    cur.backspaceBurstCount = 0;
    cur.pendingDeletePeakDraft = '';
  }

  /** 切换到某一题时调用：开启本题计时与微动作光标 */
  public beginWord(
    desc: WordStartDescriptor,
    roundNumber: number,
    now: number = Date.now()
  ): void {
    this.flushPendingBackspaceBurst(now);
    this.ensureOutcome(desc);
    this.cursor = {
      wordId: desc.id,
      spelling: desc.spelling,
      roundNumber: Math.max(1, Math.floor(roundNumber)),
      shownAtMs: now,
      hasTypedFirstChar: false,
      wrongRevealedAtMs: null,
      hadWrongOnCurrentShow: false,
      audioPlayedBeforeSubmit: false,
      hasSubmittedCurrentShow: false,
      prevInput: '',
      backspaceBurstCount: 0,
      pendingDeletePeakDraft: '',
    };
  }

  /** 拼写输入框内容变化：捕获起手思考时长、看答案后开始重拼时长、删改退格草稿 */
  public onSpellingInputChange(nextText: string, now: number = Date.now()): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;

    const prev = cur.prevInput;

    // 1. 拼错看完正确答案后，敲下第一个重拼字符
    if (cur.wrongRevealedAtMs !== null && nextText.length > 0) {
      const studyMs = Math.min(
        MAX_ELAPSED_CLAMP_MS,
        Math.max(0, Math.round(now - cur.wrongRevealedAtMs))
      );
      outcome.answerStudyMs = Math.max(outcome.answerStudyMs ?? 0, studyMs);
      this.pushAction('retype_start', now, undefined, String(studyMs));
      cur.wrongRevealedAtMs = null;
      cur.hasTypedFirstChar = true;
      cur.prevInput = nextText;
      return;
    }

    // 2. 初见本题盯题后，首次开始敲键盘
    if (!cur.hasTypedFirstChar && nextText.length > 0) {
      cur.hasTypedFirstChar = true;
      const thinkMs = this.elapsedMs(now);
      if (outcome.thinkBeforeTypeMs === undefined || outcome.thinkBeforeTypeMs === 0) {
        outcome.thinkBeforeTypeMs = thinkMs;
      }
      this.pushAction('first_input', now);
      cur.prevInput = nextText;
      return;
    }

    // 3. 删改退格聚合追踪（记录删除前的草稿形状，避免连续删 5 个字母刷 5 条）
    if (nextText.length < prev.length) {
      const removed = prev.length - nextText.length;
      if (cur.backspaceBurstCount === 0) {
        cur.pendingDeletePeakDraft = prev;
      }
      cur.backspaceBurstCount += removed;
      outcome.backspaceCount = (outcome.backspaceCount ?? 0) + removed;
      // 如果一口气全删空，立刻落盘这次删改事件
      if (nextText.length === 0) {
        this.flushPendingBackspaceBurst(now);
      }
    } else if (nextText.length > prev.length && cur.backspaceBurstCount > 0) {
      // 删完重新接着输入，落盘刚才的删改段
      this.flushPendingBackspaceBurst(now);
    }

    cur.prevInput = nextText;
  }

  /** 主动点击听音频提示（拼写音频键 / 选择题干点播） */
  public recordAudioPlay(
    phase: 'before_submit' | 'after_wrong' | 'after_answer',
    currentInput?: string,
    now: number = Date.now()
  ): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;

    outcome.audioPlayCount = (outcome.audioPlayCount ?? 0) + 1;
    if (phase === 'before_submit' && !cur.hasSubmittedCurrentShow) {
      cur.audioPlayedBeforeSubmit = true;
      outcome.audioPlayedBeforeSubmit = true;
    }
    this.pushAction(
      'play_audio',
      now,
      phase === 'before_submit' && currentInput && currentInput.trim().length > 0
        ? currentInput.trim()
        : undefined,
      phase === 'before_submit' ? undefined : phase
    );
  }

  /** 拼写检查判错：原样保留错拼字形、错误分类并记录进入「查看正确单词」时刻 */
  public recordSpellingWrong(
    typedRaw: string,
    latestUnfam?: number,
    now: number = Date.now()
  ): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;

    this.flushPendingBackspaceBurst(now);
    const cleaned = typedRaw.trim();
    const elapsed = Math.max(200, this.elapsedMs(now));
    const category = classifySpellingError(cur.spelling, cleaned);

    if (!outcome.wrongRounds.includes(cur.roundNumber)) {
      outcome.wrongRounds.push(cur.roundNumber);
    }
    if (!outcome.wrongAttempts) outcome.wrongAttempts = [];
    if (outcome.wrongAttempts.length < 12) {
      outcome.wrongAttempts.push(cleaned);
    }
    outcome.lastWrongInput = cleaned;
    outcome.errorCategory = category;
    if (outcome.firstAttemptMs === 0) outcome.firstAttemptMs = elapsed;
    outcome.maxElapsedMs = Math.max(outcome.maxElapsedMs, elapsed);
    if (typeof latestUnfam === 'number') outcome.unfamiliarSnapshot = latestUnfam;

    this.pushAction('submit_wrong', now, cleaned, category);

    cur.hasSubmittedCurrentShow = true;
    cur.hadWrongOnCurrentShow = true;
    cur.wrongRevealedAtMs = now;
    cur.prevInput = '';
    cur.backspaceBurstCount = 0;
    cur.pendingDeletePeakDraft = '';
  }

  /** 拼写检查判对：区分「独立拼对」「听音后拼对」「拼错看答案后重拼对」 */
  public recordSpellingCorrect(typedRaw: string, now: number = Date.now()): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;

    this.flushPendingBackspaceBurst(now);
    const elapsed = Math.max(200, this.elapsedMs(now));
    if (outcome.firstAttemptMs === 0) outcome.firstAttemptMs = elapsed;
    outcome.maxElapsedMs = Math.max(outcome.maxElapsedMs, elapsed);

    let meta = 'cold';
    if (cur.hadWrongOnCurrentShow) {
      meta = 'after_wrong_reveal';
      outcome.retypedCorrectlyAfterWrong = true;
    } else if (cur.audioPlayedBeforeSubmit) {
      meta = 'after_audio';
    }

    this.pushAction('submit_correct', now, typedRaw.trim() || cur.spelling, meta);
    cur.hasSubmittedCurrentShow = true;
    cur.wrongRevealedAtMs = null;
  }

  /** 手动点击「下一个 / 下一题」 */
  public recordManualNext(
    reason: 'skipped_after_wrong' | 'skipped_unanswered' | 'after_correct' | 'after_choice',
    now: number = Date.now()
  ): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;

    this.flushPendingBackspaceBurst(now);
    if (reason === 'skipped_after_wrong') {
      outcome.skippedAfterWrongCount = (outcome.skippedAfterWrongCount ?? 0) + 1;
    }
    this.pushAction('manual_next', now, undefined, reason);
  }

  /** 选择题选对 */
  public recordChoiceCorrect(now: number = Date.now()): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;

    const elapsed = Math.max(200, this.elapsedMs(now));
    if (outcome.firstAttemptMs === 0) outcome.firstAttemptMs = elapsed;
    outcome.maxElapsedMs = Math.max(outcome.maxElapsedMs, elapsed);

    this.pushAction(
      'choice_correct',
      now,
      undefined,
      cur.audioPlayedBeforeSubmit ? 'after_audio' : undefined
    );
    cur.hasSubmittedCurrentShow = true;
  }

  /** 选择题选错：记录误选词和具体选项文案 */
  public recordChoiceWrong(
    confusedSpelling?: string,
    optionLabel?: string,
    latestUnfam?: number,
    now: number = Date.now()
  ): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;

    const elapsed = Math.max(200, this.elapsedMs(now));
    if (!outcome.wrongRounds.includes(cur.roundNumber)) {
      outcome.wrongRounds.push(cur.roundNumber);
    }
    const recordedWrong = (confusedSpelling || optionLabel || '').trim();
    if (recordedWrong) {
      if (!outcome.wrongAttempts) outcome.wrongAttempts = [];
      if (outcome.wrongAttempts.length < 12) {
        outcome.wrongAttempts.push(recordedWrong);
      }
    }
    if (confusedSpelling) outcome.confusedWithSpelling = confusedSpelling;
    if (outcome.firstAttemptMs === 0) outcome.firstAttemptMs = elapsed;
    outcome.maxElapsedMs = Math.max(outcome.maxElapsedMs, elapsed);
    if (typeof latestUnfam === 'number') outcome.unfamiliarSnapshot = latestUnfam;

    this.pushAction(
      'choice_wrong',
      now,
      confusedSpelling || undefined,
      optionLabel ? optionLabel.trim().slice(0, 40) : undefined
    );
    cur.hasSubmittedCurrentShow = true;
    cur.hadWrongOnCurrentShow = true;
  }

  /** 选择题未选直接点「看答案」 */
  public recordChoiceRevealAnswer(latestUnfam?: number, now: number = Date.now()): void {
    const cur = this.cursor;
    const outcome = this.currentOutcome();
    if (!cur || !outcome) return;

    const elapsed = Math.max(200, this.elapsedMs(now));
    if (!outcome.wrongRounds.includes(cur.roundNumber)) {
      outcome.wrongRounds.push(cur.roundNumber);
    }
    outcome.revealedDirectly = true;
    if (outcome.firstAttemptMs === 0) outcome.firstAttemptMs = elapsed;
    outcome.maxElapsedMs = Math.max(outcome.maxElapsedMs, elapsed);
    if (typeof latestUnfam === 'number') outcome.unfamiliarSnapshot = latestUnfam;

    this.pushAction('reveal_answer', now);
    cur.hasSubmittedCurrentShow = true;
    cur.hadWrongOnCurrentShow = true;
  }

  /** 选择题答题后点看其他干扰选项 */
  public recordInspectOption(optionSpelling: string, now: number = Date.now()): void {
    const outcome = this.currentOutcome();
    if (!outcome) return;
    outcome.inspectCount = (outcome.inspectCount ?? 0) + 1;
    this.pushAction('inspect_option', now, optionSpelling.trim());
  }

  /** 长按打开词典查词 */
  public recordOpenDictionary(targetSpelling: string, now: number = Date.now()): void {
    const outcome = this.currentOutcome();
    if (!outcome) return;
    outcome.inspectCount = (outcome.inspectCount ?? 0) + 1;
    this.pushAction('open_dictionary', now, targetSpelling.trim());
  }

  /** 点击右上角「熟」 */
  public recordToggleMastered(becomingMastered: boolean, now: number = Date.now()): void {
    this.pushAction('toggle_mastered', now, becomingMastered ? 'mark' : 'unmark');
  }

  /** 点击右上角收藏书签 */
  public recordToggleBookmark(adding: boolean, now: number = Date.now()): void {
    this.pushAction('toggle_bookmark', now, adding ? 'add' : 'remove');
  }

  /** 点击左下角不熟度「-」 */
  public recordDecrementUnfamiliar(nextCount: number, now: number = Date.now()): void {
    const outcome = this.currentOutcome();
    if (outcome) outcome.unfamiliarSnapshot = nextCount;
    this.pushAction('decrement_unfamiliar', now, String(nextCount));
  }

  /** 点击「上一题」返回回看上一个单词 */
  public recordGoPrevious(now: number = Date.now()): void {
    this.flushPendingBackspaceBurst(now);
    this.pushAction('go_previous', now);
  }

  /**
   * 导出本场所有测过单词的完整微动作明细（绝不丢弃「听音后写对」「删改后写对」等正确词）：
   * 超过 300 词超长测验时，优先 100% 保留所有含错词/听音/犹豫/删改/查词轨迹的词，其余词补足至 300。
   */
  public exportOutcomes(): QuizWordOutcome[] {
    this.flushPendingBackspaceBurst(Date.now());
    const all = Array.from(this.outcomes.values()).map((o) => ({
      ...o,
      wrongRounds: o.wrongRounds.slice(),
      wrongAttempts: o.wrongAttempts && o.wrongAttempts.length > 0 ? o.wrongAttempts.slice() : undefined,
      actions: o.actions && o.actions.length > 0 ? o.actions.slice() : undefined,
    }));

    if (all.length <= MAX_PERSISTED_OUTCOMES) return all;

    const signalRich = all.filter(
      (o) =>
        o.wrongRounds.length > 0 ||
        (o.audioPlayCount ?? 0) > 0 ||
        (o.backspaceCount ?? 0) > 0 ||
        (o.inspectCount ?? 0) > 0 ||
        o.maxElapsedMs >= 4500 ||
        (o.actions?.length ?? 0) > 2
    );
    const clean = all.filter((o) => !signalRich.includes(o));
    return signalRich.concat(clean).slice(0, MAX_PERSISTED_OUTCOMES);
  }
}
