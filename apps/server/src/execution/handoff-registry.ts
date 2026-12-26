import {
  normalizeChallengeOrigin,
  type BrowserChallengeProvider,
  type ExecutionApprovalOutcome,
  type HandoffRegistryEntry,
} from '@bots/protocol';

export const MAX_AUTO_HANDOFF_SUPPRESSIONS = 1_000;
export const MAX_AUTO_HANDOFF_SUPPRESSIONS_PER_THREAD = 64;

export type AutoHandoffSuppressionReason =
  | 'denied'
  | 'timed_out'
  | 'still_blocked';

export interface AutoHandoffSuppressionRecord {
  readonly userId: string;
  readonly threadId: string;
  readonly tabId: string;
  readonly origin: string;
  readonly reason: AutoHandoffSuppressionReason;
  readonly provider?: BrowserChallengeProvider;
  readonly suppressedAt: string;
}

export interface SuppressAutoHandoffInput {
  readonly userId: string;
  readonly threadId: string;
  readonly tabId: string;
  readonly origin: string;
  readonly reason: AutoHandoffSuppressionReason;
  readonly provider?: BrowserChallengeProvider;
}

export interface AutoHandoffSuppressionHooks {
  get(tabId: string, origin: string): AutoHandoffSuppressionRecord | undefined;
  record(input: {
    readonly tabId: string;
    readonly origin: string;
    readonly reason: AutoHandoffSuppressionReason;
    readonly provider?: BrowserChallengeProvider;
  }): AutoHandoffSuppressionRecord | undefined;
}

export type HandoffSettlementOutcome = Exclude<
  ExecutionApprovalOutcome,
  'allow_for_session'
>;

export interface HandoffSettledEvent {
  readonly entry: HandoffRegistryEntry;
  readonly outcome: HandoffSettlementOutcome;
}

export type HandoffSettledListener = (event: HandoffSettledEvent) => void;

function suppressionKey(
  userId: string,
  threadId: string,
  tabId: string,
  origin: string,
): string {
  return JSON.stringify([userId, threadId, tabId, origin]);
}

/**
 * Server-side registry binding active Cloud Sandbox `Human Handoff` approvals
 * to their target browser tab and live view session, with single-settlement
 * cleanup, an `onSettled` hook for live-stream teardown, and bounded per-thread
 * auto-handoff suppression tracking.
 */
export class HandoffRegistry {
  private readonly byApprovalId = new Map<string, HandoffRegistryEntry>();
  private readonly byLiveSessionId = new Map<string, HandoffRegistryEntry>();
  private readonly listeners = new Set<HandoffSettledListener>();
  private readonly autoHandoffSuppressions = new Map<
    string,
    AutoHandoffSuppressionRecord
  >();

  get size(): number {
    return this.byApprovalId.size;
  }

  register(entry: HandoffRegistryEntry): void {
    this.byApprovalId.set(entry.approvalId, entry);
    this.byLiveSessionId.set(entry.liveSessionId, entry);
  }

  getByApprovalId(approvalId: string): HandoffRegistryEntry | undefined {
    return this.byApprovalId.get(approvalId);
  }

  getByLiveSessionId(liveSessionId: string): HandoffRegistryEntry | undefined {
    return this.byLiveSessionId.get(liveSessionId);
  }

  getActiveForThread(
    userId: string,
    threadId: string,
  ): readonly HandoffRegistryEntry[] {
    const out: HandoffRegistryEntry[] = [];
    for (const entry of this.byApprovalId.values()) {
      if (entry.userId === userId && entry.threadId === threadId) {
        out.push(entry);
      }
    }
    return out;
  }

  onSettled(listener: HandoffSettledListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  settle(
    approvalId: string,
    outcome: HandoffSettlementOutcome,
  ): HandoffRegistryEntry | undefined {
    const entry = this.byApprovalId.get(approvalId);
    if (!entry) {
      return undefined;
    }
    this.byApprovalId.delete(approvalId);
    this.byLiveSessionId.delete(entry.liveSessionId);
    const event: HandoffSettledEvent = { entry, outcome };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures so remaining teardown hooks still execute.
      }
    }
    return entry;
  }

  settleByRun(
    userId: string,
    threadId: string,
    runId: string,
    outcome: HandoffSettlementOutcome = 'cancelled',
  ): readonly HandoffRegistryEntry[] {
    const matched: HandoffRegistryEntry[] = [];
    for (const entry of [...this.byApprovalId.values()]) {
      if (
        entry.userId === userId &&
        entry.threadId === threadId &&
        entry.runId === runId
      ) {
        const settled = this.settle(entry.approvalId, outcome);
        if (settled) {
          matched.push(settled);
        }
      }
    }
    return matched;
  }

  settleBySession(
    userId: string,
    threadId: string,
    outcome: HandoffSettlementOutcome = 'cancelled',
  ): readonly HandoffRegistryEntry[] {
    const matched: HandoffRegistryEntry[] = [];
    for (const entry of [...this.byApprovalId.values()]) {
      if (entry.userId === userId && entry.threadId === threadId) {
        const settled = this.settle(entry.approvalId, outcome);
        if (settled) {
          matched.push(settled);
        }
      }
    }
    this.clearAutoHandoffSuppressionsForThread(userId, threadId);
    return matched;
  }

  suppressAutoHandoff(
    input: SuppressAutoHandoffInput,
  ): AutoHandoffSuppressionRecord | undefined {
    const normalizedOrigin = normalizeChallengeOrigin(input.origin);
    if (!normalizedOrigin || !input.tabId) {
      return undefined;
    }
    const key = suppressionKey(
      input.userId,
      input.threadId,
      input.tabId,
      normalizedOrigin,
    );
    const record: AutoHandoffSuppressionRecord = Object.freeze({
      userId: input.userId,
      threadId: input.threadId,
      tabId: input.tabId,
      origin: normalizedOrigin,
      reason: input.reason,
      ...(input.provider ? { provider: input.provider } : {}),
      suppressedAt: new Date().toISOString(),
    });
    // Refresh insertion order on update.
    this.autoHandoffSuppressions.delete(key);

    let threadCount = 0;
    let oldestThreadKey: string | undefined;
    for (const [k, existing] of this.autoHandoffSuppressions.entries()) {
      if (
        existing.userId === input.userId &&
        existing.threadId === input.threadId
      ) {
        threadCount += 1;
        oldestThreadKey ??= k;
      }
    }
    if (
      threadCount >= MAX_AUTO_HANDOFF_SUPPRESSIONS_PER_THREAD &&
      oldestThreadKey !== undefined
    ) {
      this.autoHandoffSuppressions.delete(oldestThreadKey);
    }

    this.autoHandoffSuppressions.set(key, record);
    if (this.autoHandoffSuppressions.size > MAX_AUTO_HANDOFF_SUPPRESSIONS) {
      const oldest = this.autoHandoffSuppressions.keys().next().value;
      if (oldest !== undefined) {
        this.autoHandoffSuppressions.delete(oldest);
      }
    }
    return record;
  }

  getAutoHandoffSuppression(
    userId: string,
    threadId: string,
    tabId: string,
    origin: string,
  ): AutoHandoffSuppressionRecord | undefined {
    const normalizedOrigin = normalizeChallengeOrigin(origin);
    if (!normalizedOrigin || !tabId) {
      return undefined;
    }
    return this.autoHandoffSuppressions.get(
      suppressionKey(userId, threadId, tabId, normalizedOrigin),
    );
  }

  clearAutoHandoffSuppressionsForThread(
    userId: string,
    threadId: string,
  ): void {
    for (const [key, record] of [...this.autoHandoffSuppressions.entries()]) {
      if (record.userId === userId && record.threadId === threadId) {
        this.autoHandoffSuppressions.delete(key);
      }
    }
  }

  clearAutoHandoffSuppressionsForUser(userId: string): void {
    for (const [key, record] of [...this.autoHandoffSuppressions.entries()]) {
      if (record.userId === userId) {
        this.autoHandoffSuppressions.delete(key);
      }
    }
  }

  dispose(): void {
    for (const approvalId of [...this.byApprovalId.keys()]) {
      this.settle(approvalId, 'cancelled');
    }
    this.listeners.clear();
    this.autoHandoffSuppressions.clear();
  }
}
