import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

export interface NativeWalkmanStepPayload {
  kind: 'en' | 'spell_letter' | 'pause' | 'zh';
  text?: string;
  language?: string;
  rate?: number;
  durationMs?: number;
  letterIndex?: number;
  reason?: string;
}

export interface NativeWalkmanWordPayload {
  wordId: string;
  spelling: string;
  zhText: string;
  steps: NativeWalkmanStepPayload[];
}

export interface NativeWalkmanQueuePayload {
  title: string;
  words: NativeWalkmanWordPayload[];
  initialIndex: number;
  initialStepIndex: number;
  preservePlaying: boolean;
}

export interface NativeWalkmanStateEvent {
  status: 'idle' | 'loading' | 'playing' | 'paused' | 'finished' | 'error';
  phase: 'idle' | 'en' | 'spell' | 'pause' | 'zh';
  index: number;
  total: number;
  wordId: string | null;
  stepIndex: number;
  spellLetterIndex: number;
  sleepRemainingMs: number | null;
  error: string | null;
}

interface ParroWalkmanNativeModule {
  setQueue(payload: NativeWalkmanQueuePayload): void;
  updateOptions(opts: {
    autoAdvance: boolean;
    loop: boolean;
    backgroundEnabled: boolean;
  }): void;
  setSleepTimer(minutes: number): void;
  play(): void;
  pause(): void;
  stop(): void;
  next(): void;
  prev(): void;
  jumpTo(index: number): void;
  getState(): NativeWalkmanStateEvent;
  clearCache(): void;
  addListener(
    eventName: 'onStateChange',
    listener: (event: NativeWalkmanStateEvent) => void
  ): EventSubscription;
}

const NativeWalkman =
  requireOptionalNativeModule<ParroWalkmanNativeModule>('ParroWalkman');

export function hasNativeWalkman(): boolean {
  return NativeWalkman !== null && typeof NativeWalkman.setQueue === 'function';
}

export function getNativeWalkmanModule(): ParroWalkmanNativeModule | null {
  return hasNativeWalkman() ? NativeWalkman : null;
}
