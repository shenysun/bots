import type {
  ExecutionApprovalOutcome,
  HandoffRegistryEntry,
} from '@bots/protocol';

export type HandoffSettlementOutcome = Exclude<
  ExecutionApprovalOutcome,
  'allow_for_session'
>;

export interface HandoffSettledEvent {
  readonly entry: HandoffRegistryEntry;
  readonly outcome: HandoffSettlementOutcome;
}

export type HandoffSettledListener = (event: HandoffSettledEvent) => void;

/**
 * Server-side registry binding active Cloud Sandbox `Human Handoff` approvals
 * to their target browser tab and live view session, with single-settlement
 * cleanup and an `onSettled` hook for live-stream teardown.
 */
export class HandoffRegistry {
  private readonly byApprovalId = new Map<string, HandoffRegistryEntry>();
  private readonly byLiveSessionId = new Map<string, HandoffRegistryEntry>();
  private readonly listeners = new Set<HandoffSettledListener>();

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
    return matched;
  }

  dispose(): void {
    for (const approvalId of [...this.byApprovalId.keys()]) {
      this.settle(approvalId, 'cancelled');
    }
    this.listeners.clear();
  }
}
