import { describe, expect, it } from 'vitest';
import type { WsEventMap } from '@bots/protocol';
import {
  PendingMessageCoordinator,
  type ChatSendInput,
  type StoredPendingMessage,
} from '../src/orchestrator/pending-messages.js';
import { InvalidTurnOverrideError } from '../src/orchestrator/session-errors.js';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingBroadcast {
  readonly userId: string;
  readonly event: string;
  readonly payload: {
    readonly sessionId: string;
    readonly pendingMessage: { readonly id: string; readonly content: string } | null;
    readonly error?: { readonly code: string; readonly message: string };
  };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createCoordinatorHarness() {
  const broadcasts: PendingBroadcast[] = [];
  const dispatched: ChatSendInput[] = [];
  const validationCalls: Array<{
    readonly pending: StoredPendingMessage;
    readonly gate: Deferred<void>;
  }> = [];
  let activeRun = false;

  const coordinator = new PendingMessageCoordinator({
    registry: {
      broadcastToUser: <K extends keyof WsEventMap>(
        userId: string,
        event: K,
        payload: WsEventMap[K],
      ) => {
        broadcasts.push({
          userId,
          event,
          payload: payload as PendingBroadcast['payload'],
        });
        return 1;
      },
    },
    logger: { error: () => {} },
    hasActiveRun: () => activeRun,
    activeRunOf: () => undefined,
    validatePending: (pending) => {
      const gate = createDeferred<void>();
      validationCalls.push({ pending, gate });
      return gate.promise;
    },
    dispatchTurn: async (input) => {
      dispatched.push(input);
      return { runId: `run-${dispatched.length}`, sessionId: input.sessionId };
    },
  });

  return {
    coordinator,
    broadcasts,
    dispatched,
    validationCalls,
    setActiveRun: (value: boolean) => {
      activeRun = value;
    },
  };
}

describe('PendingMessageCoordinator auto-drain concurrency', () => {
  it('does not clobber a newer pending slot or broadcast null when validation resolves after concurrent replacement', async () => {
    const h = createCoordinatorHarness();
    h.setActiveRun(true);
    h.coordinator.enqueue({
      sessionId: 'bot-1',
      userId: 'user-1',
      content: 'stale pending',
      attachmentIds: [],
      attachments: [],
    });

    // Run 1 settles -> auto-drain starts validating stale pending
    h.setActiveRun(false);
    h.coordinator.scheduleDrain('bot-1', 'run-1');
    await flushMicrotasks();
    expect(h.validationCalls).toHaveLength(1);
    expect(h.validationCalls[0]!.pending.content).toBe('stale pending');

    // Concurrent chat.send starts Run 2 and queues a newer pending message
    h.setActiveRun(true);
    h.coordinator.enqueue({
      sessionId: 'bot-1',
      userId: 'user-1',
      content: 'newer pending',
      attachmentIds: [],
      attachments: [],
    });
    const broadcastCountAfterNewerEnqueue = h.broadcasts.length;

    // Stale validation resolves -> must NOT wipe newer slot or dispatch stale message
    h.validationCalls[0]!.gate.resolve();
    await flushMicrotasks();

    expect(h.coordinator.getDto('bot-1')?.content).toBe('newer pending');
    expect(h.dispatched).toHaveLength(0);
    expect(h.broadcasts.slice(broadcastCountAfterNewerEnqueue)).toEqual([]);
  });

  it('does not clobber a newer pending slot or broadcast error when stale validation rejects', async () => {
    const h = createCoordinatorHarness();
    h.setActiveRun(true);
    h.coordinator.enqueue({
      sessionId: 'bot-1',
      userId: 'user-1',
      content: 'stale invalid pending',
      attachmentIds: [],
      attachments: [],
    });

    h.setActiveRun(false);
    h.coordinator.scheduleDrain('bot-1', 'run-1');
    await flushMicrotasks();
    expect(h.validationCalls).toHaveLength(1);

    // Newer pending message replaces the slot while stale validation is still in flight
    h.setActiveRun(true);
    h.coordinator.enqueue({
      sessionId: 'bot-1',
      userId: 'user-1',
      content: 'fresh valid pending',
      attachmentIds: [],
      attachments: [],
    });
    const broadcastCountAfterReplacement = h.broadcasts.length;

    // Stale validation rejects -> must NOT clear newer slot or emit stale error
    h.validationCalls[0]!.gate.reject(
      new InvalidTurnOverrideError('Skill "old" is not mounted'),
    );
    await flushMicrotasks();

    expect(h.coordinator.getDto('bot-1')?.content).toBe('fresh valid pending');
    expect(h.dispatched).toHaveLength(0);
    expect(h.broadcasts.slice(broadcastCountAfterReplacement)).toEqual([]);
  });

  it('keeps pending message queued if a new run starts during validation, then drains after that run settles', async () => {
    const h = createCoordinatorHarness();
    h.setActiveRun(true);
    h.coordinator.enqueue({
      sessionId: 'bot-1',
      userId: 'user-1',
      content: 'queued message',
      attachmentIds: [],
      attachments: [],
    });

    h.setActiveRun(false);
    h.coordinator.scheduleDrain('bot-1', 'run-1');
    await flushMicrotasks();
    expect(h.validationCalls).toHaveLength(1);

    // Another run claims the session before validation completes
    const broadcastsBefore = h.broadcasts.length;
    h.setActiveRun(true);
    h.validationCalls[0]!.gate.resolve();
    await flushMicrotasks();

    expect(h.coordinator.getDto('bot-1')?.content).toBe('queued message');
    expect(h.dispatched).toHaveLength(0);
    expect(h.broadcasts.slice(broadcastsBefore)).toEqual([]);

    // Once the new run settles, pending message drains normally
    h.setActiveRun(false);
    h.coordinator.scheduleDrain('bot-1', 'run-2');
    await flushMicrotasks();
    expect(h.validationCalls).toHaveLength(2);
    h.validationCalls[1]!.gate.resolve();
    await flushMicrotasks();

    expect(h.coordinator.getDto('bot-1')).toBeNull();
    expect(h.dispatched.map((d) => d.content)).toEqual(['queued message']);
    expect(h.broadcasts.at(-1)?.payload.pendingMessage).toBeNull();
  });

  it('deduplicates overlapping scheduleDrain calls and drains replacement messages whose run already settled', async () => {
    const h = createCoordinatorHarness();
    h.setActiveRun(true);
    h.coordinator.enqueue({
      sessionId: 'bot-1',
      userId: 'user-1',
      content: 'first pending',
      attachmentIds: [],
      attachments: [],
    });

    h.setActiveRun(false);
    h.coordinator.scheduleDrain('bot-1', 'run-1');
    h.coordinator.scheduleDrain('bot-1', 'run-1b');
    await flushMicrotasks();
    expect(h.validationCalls).toHaveLength(1);

    // A replacement pending arrives and its run settles while first validation is still suspended
    h.setActiveRun(true);
    h.coordinator.enqueue({
      sessionId: 'bot-1',
      userId: 'user-1',
      content: 'replacement pending',
      attachmentIds: [],
      attachments: [],
    });
    h.setActiveRun(false);
    h.coordinator.scheduleDrain('bot-1', 'run-2');
    await flushMicrotasks();
    // Still deduplicated until first drain exits
    expect(h.validationCalls).toHaveLength(1);

    // First validation settles -> replacement pending is automatically drained next
    h.validationCalls[0]!.gate.resolve();
    await flushMicrotasks();
    expect(h.validationCalls).toHaveLength(2);
    expect(h.validationCalls[1]!.pending.content).toBe('replacement pending');

    h.validationCalls[1]!.gate.resolve();
    await flushMicrotasks();
    expect(h.coordinator.getDto('bot-1')).toBeNull();
    expect(h.dispatched.map((d) => d.content)).toEqual(['replacement pending']);
  });
});
