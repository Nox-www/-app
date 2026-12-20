type Handler<T = any> = (payload: T) => void | Promise<void>;

export interface AppEvents {
  'word:reviewed': { wordId: string; isCorrect: boolean; mode: string };
  'word:spellingError': { wordId: string; input: string };
  'word:addedToExtraTomorrow': { wordId: string; targetDate: string; source: string };
  'list:completed': { listId: string; date: string };
  'session:finished': { studiedCount: number; date: string }; // 触发自动更新外部 SKILL.md 与 WebDAV 同步！
  'sync:completed': { applied: number; at: number }; // 远端同步/导入完成后通知首页与精听刷新本地视图
  'app:will-background': { at: number }; // 应用即将退入后台/退出，通知页面立刻 flush 未落盘防抖状态
  'audio:focus-claim': { owner: 'walkman' | 'miraa' | 'word_pronunciation' }; // 模块间发声互斥（防精听/点读/随身听双音叠加）
}

/**
 * 📡 全局解耦事件总线
 * 例如：当核心背词页发出 `session:finished` 事件时，
 * `ext-skill-exporter` 自动重写最新 SKILL.md，`core/sync` 自动后台同步到另一台安卓手机，
 * 核心背词页根本不需要知道这两个模块的存在！
 */
class TypedEventBus {
  private listeners = new Map<keyof AppEvents, Set<Handler>>();

  on<K extends keyof AppEvents>(event: K, handler: Handler<AppEvents[K]>): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(handler);
    return () => {
      this.listeners.get(event)?.delete(handler);
    };
  }

  async emit<K extends keyof AppEvents>(event: K, payload: AppEvents[K]): Promise<void> {
    const handlers = this.listeners.get(event);
    if (!handlers) return;
    for (const fn of Array.from(handlers)) {
      try {
        await fn(payload);
      } catch (err) {
        console.error(`[EventBus] Error in listener for ${String(event)}:`, err);
      }
    }
  }
}

export const eventBus = new TypedEventBus();
