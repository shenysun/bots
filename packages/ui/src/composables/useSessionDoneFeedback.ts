import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import type { ActiveSessionRun } from '@bots/client-core';

export const DONE_FEEDBACK_DURATION_MS = 2200;

export interface UseSessionDoneFeedbackOptions {
  readonly activeRunBySessionId: Ref<Readonly<Record<string, ActiveSessionRun | undefined>>>;
  readonly getSessionError: (sessionId: string) => string | null | undefined;
  readonly durationMs?: number;
}

export interface SessionDoneFeedbackController {
  readonly doneBySessionId: Ref<Readonly<Record<string, boolean>>>;
  readonly markManualStop: (sessionId: string) => void;
}

/**
 * Tracks sessions whose active run just finished cleanly (without error or manual stop)
 * and exposes a short-lived `done` visual state before settling back to `idle`.
 */
export function useSessionDoneFeedback(
  options: UseSessionDoneFeedbackOptions,
): SessionDoneFeedbackController {
  const durationMs = options.durationMs ?? DONE_FEEDBACK_DURATION_MS;
  const doneBySessionId = ref<Readonly<Record<string, boolean>>>({});

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const manuallyStopped = new Set<string>();
  let previousRunIds = new Set<string>(
    Object.entries(options.activeRunBySessionId.value)
      .filter(([, run]) => Boolean(run))
      .map(([id]) => id),
  );

  function clearDone(sessionId: string): void {
    const timer = timers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(sessionId);
    }
    if (doneBySessionId.value[sessionId]) {
      const { [sessionId]: _removed, ...rest } = doneBySessionId.value;
      doneBySessionId.value = rest;
    }
  }

  function triggerDone(sessionId: string): void {
    clearDone(sessionId);
    doneBySessionId.value = {
      ...doneBySessionId.value,
      [sessionId]: true,
    };
    const timer = setTimeout(() => {
      timers.delete(sessionId);
      if (doneBySessionId.value[sessionId]) {
        const { [sessionId]: _removed, ...rest } = doneBySessionId.value;
        doneBySessionId.value = rest;
      }
    }, durationMs);
    timers.set(sessionId, timer);
  }

  function markManualStop(sessionId: string): void {
    manuallyStopped.add(sessionId);
    clearDone(sessionId);
  }

  watch(
    () => {
      const entries = Object.entries(options.activeRunBySessionId.value);
      return entries
        .filter(([, run]) => Boolean(run))
        .map(([sessionId, run]) => `${sessionId}:${run?.runId ?? ''}`);
    },
    () => {
      const currentRunIds = new Set<string>(
        Object.entries(options.activeRunBySessionId.value)
          .filter(([, run]) => Boolean(run))
          .map(([id]) => id),
      );

      // Any session starting a new run clears stale done/stop flags.
      for (const sessionId of currentRunIds) {
        if (!previousRunIds.has(sessionId)) {
          manuallyStopped.delete(sessionId);
          clearDone(sessionId);
        }
      }

      // Any session whose run just ended triggers done if clean.
      for (const sessionId of previousRunIds) {
        if (!currentRunIds.has(sessionId)) {
          const wasStopped = manuallyStopped.delete(sessionId);
          const hasError = Boolean(options.getSessionError(sessionId));
          if (!wasStopped && !hasError) {
            triggerDone(sessionId);
          } else {
            clearDone(sessionId);
          }
        }
      }

      previousRunIds = currentRunIds;
    },
  );

  onBeforeUnmount(() => {
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
  });

  return {
    doneBySessionId,
    markManualStop,
  };
}
