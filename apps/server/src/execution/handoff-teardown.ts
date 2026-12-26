import type { HandoffRegistry } from './handoff-registry.js';

export const DEFAULT_HANDOFF_TEARDOWN_TIMEOUT_MS = 5_000;

export interface HandoffTeardownTarget {
  closeByApprovalId(
    approvalId: string,
    reason?: string,
    wsCode?: number,
  ): Promise<void>;
}

export interface HandoffTeardownWiring {
  readonly unsubscribe: () => void;
  readonly awaitTeardown: (
    approvalId: string,
    reason?: string,
  ) => Promise<void>;
}

export interface HandoffTeardownOptions {
  readonly timeoutMs?: number;
  readonly onError?: (err: unknown, approvalId: string) => void;
}

/**
 * Connects `HandoffRegistry` settlement events to bounded, deduplicated
 * `BrowserLiveSessionManager.closeByApprovalId` teardown so resumed turns can
 * await live-session release without hanging or failing on teardown errors.
 */
export function createHandoffTeardownWiring(
  handoffRegistry: HandoffRegistry,
  liveSessionManager: HandoffTeardownTarget,
  options?: HandoffTeardownOptions,
): HandoffTeardownWiring {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_HANDOFF_TEARDOWN_TIMEOUT_MS;
  const inFlight = new Map<string, Promise<void>>();

  const startBoundedClose = (
    approvalId: string,
    reason: string,
  ): Promise<void> => {
    const existing = inFlight.get(approvalId);
    if (existing) {
      return existing;
    }
    const run = async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const closePromise = Promise.resolve()
          .then(() =>
            liveSessionManager.closeByApprovalId(approvalId, reason, 4000),
          )
          .catch((err: unknown) => {
            options?.onError?.(err, approvalId);
          });
        if (timeoutMs <= 0) {
          await closePromise;
          return;
        }
        await Promise.race([
          closePromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    };
    const task = run().finally(() => {
      if (inFlight.get(approvalId) === task) {
        inFlight.delete(approvalId);
      }
    });
    inFlight.set(approvalId, task);
    return task;
  };

  const unsubscribe = handoffRegistry.onSettled((event) => {
    const reason =
      event.outcome === 'allow_once'
        ? 'Handoff completed'
        : event.outcome === 'deny'
          ? 'Handoff denied'
          : event.outcome === 'timed_out'
            ? 'Handoff timed out'
            : 'Handoff cancelled';
    void startBoundedClose(event.entry.approvalId, reason);
  });

  return {
    unsubscribe,
    awaitTeardown: (approvalId, reason = 'Handoff completed') =>
      startBoundedClose(approvalId, reason),
  };
}
