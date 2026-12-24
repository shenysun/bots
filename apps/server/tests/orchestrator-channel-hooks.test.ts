import { describe, expect, it, vi } from 'vitest';
import type { WsEventFrame } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { BotsSessionStore } from '../src/transcript/session-store.js';
import {
  SessionBusyError,
  SessionOrchestrator,
} from '../src/orchestrator/session-orchestrator.js';
import type { InferenceRunner, InferenceStreamEvent } from '../src/orchestrator/types.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

function createLogger(): FastifyBaseLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

function createControlledRunner() {
  const resolvers: Array<() => void> = [];
  const started: Array<string> = [];
  const runner: InferenceRunner = {
    async *runTurn(input) {
      started.push(input.userMessage);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      yield {
        type: 'text_delta',
        delta: `reply:${input.userMessage}`,
      } satisfies InferenceStreamEvent;
      yield {
        type: 'completed',
        message: {
          id: `msg-${started.length}`,
          role: 'assistant',
          content: `reply:${input.userMessage}`,
          createdAt: new Date().toISOString(),
        },
      } satisfies InferenceStreamEvent;
    },
  };
  return {
    runner,
    started,
    releaseNext() {
      const next = resolvers.shift();
      if (next) next();
    },
    releaseAll() {
      while (resolvers.length > 0) {
        resolvers.shift()?.();
      }
    },
  };
}

async function setup() {
  const repository = new InMemoryBotsRepository();
  const { user, defaultBot } = await repository.createUserWithDefaultBot({
    email: 'hooks@example.com',
    passwordHash: 'hash',
    displayName: 'Hooks User',
  });
  const registry = new WsConnectionRegistry();
  const events: Array<{ event: string; payload: unknown }> = [];
  registry.subscribeUserEvents((_userId, frame: WsEventFrame) => {
    events.push({ event: frame.event, payload: frame.payload });
  });
  const ctrl = createControlledRunner();
  const sessionStore = new BotsSessionStore(repository);
  const orchestrator = new SessionOrchestrator({
    repository,
    sessionStore,
    runner: ctrl.runner,
    registry,
    logger: createLogger(),
    model: 'claude-test',
    heartbeatIntervalMs: 60_000,
    staleThresholdMs: 120_000,
    sweepIntervalMs: 60_000,
    bufferRetentionMs: 60_000,
    leaseTtlMs: 60_000,
  });
  return { orchestrator, user, defaultBot, events, ctrl };
}

describe('SessionOrchestrator internal channel hooks', () => {
  it('fires onRunClaimed synchronously before chat.run.started for direct and pending-drained runs', async () => {
    const { orchestrator, user, defaultBot, events, ctrl } = await setup();
    try {
      const order: string[] = [];
      const claimedDirect: string[] = [];
      const claimedPending: string[] = [];

      events.length = 0;
      const origPush = events.push.bind(events);
      events.push = (...items) => {
        for (const item of items) {
          if (item.event === 'chat.run.started') {
            order.push(`started:${(item.payload as { runId: string }).runId}`);
          }
        }
        return origPush(...items);
      };

      const r1 = await orchestrator.startChatTurn({
        userId: user.id,
        sessionId: defaultBot.id,
        content: 'first',
        onRunClaimed: (runId) => {
          claimedDirect.push(runId);
          order.push(`claimed:${runId}`);
        },
      });
      expect(r1.runId).toBeTruthy();
      expect(claimedDirect).toEqual([r1.runId]);

      const r2 = await orchestrator.startChatTurn({
        userId: user.id,
        sessionId: defaultBot.id,
        content: 'second',
        rejectIfPending: true,
        onRunClaimed: (runId) => {
          claimedPending.push(runId);
          order.push(`claimed:${runId}`);
        },
      });
      expect(r2.queued).toBe(true);
      expect(r2.pendingMessage?.content).toBe('second');

      // Third rapid send with rejectIfPending must throw and NOT overwrite msg 2
      await expect(
        orchestrator.startChatTurn({
          userId: user.id,
          sessionId: defaultBot.id,
          content: 'third',
          rejectIfPending: true,
        }),
      ).rejects.toBeInstanceOf(SessionBusyError);

      // Wait for first run to enter runTurn before releasing it
      await vi.waitFor(() => {
        expect(ctrl.started).toEqual(['first']);
      });
      ctrl.releaseNext();
      await vi.waitFor(() => {
        expect(claimedPending).toHaveLength(1);
      });
      await vi.waitFor(() => {
        expect(ctrl.started).toEqual(['first', 'second']);
      });
      ctrl.releaseAll();

      const r2Id = claimedPending[0]!;
      expect(order.indexOf(`claimed:${r1.runId}`)).toBeLessThan(
        order.indexOf(`started:${r1.runId}`),
      );
      expect(order.indexOf(`claimed:${r2Id}`)).toBeLessThan(
        order.indexOf(`started:${r2Id}`),
      );
      expect(ctrl.started).toEqual(['first', 'second']);
    } finally {
      ctrl.releaseAll();
      await orchestrator.dispose();
    }
  });
});
