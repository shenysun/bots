import { randomUUID } from 'node:crypto';
import type { ActivityItem } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SessionBusyError,
  type SessionOrchestrator,
} from '../src/orchestrator/session-orchestrator.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { ROUTINE_RUN_TEXT_MAX_LENGTH } from '../src/repositories/routine-types.js';
import { RoutineDispatcher } from '../src/routines/routine-dispatcher.js';
import {
  createRoutineSummaryCapture,
  normalizeRoutineSummary,
} from '../src/routines/routine-summary-capture.js';
import type { BotsSessionStore } from '../src/transcript/session-store.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { waitFor } from './support/async.js';
import { startedTurn } from './support/controlled-inference-runner.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';

function assistantMessage(content: string) {
  return {
    id: 'msg-1',
    role: 'assistant' as const,
    content,
    createdAt: '2026-12-25T08:00:00.000Z',
  };
}

describe('routine-summary-capture', () => {
  it('captures and normalizes chat.run.completed text for matching (userId, sessionId, runId)', () => {
    const registry = new WsConnectionRegistry();
    const capture = createRoutineSummaryCapture(registry, 'user-1', 'bot-1');

    registry.broadcastToUser('user-2', 'chat.run.completed', {
      sessionId: 'bot-1',
      runId: 'run-1',
      message: assistantMessage('Wrong user output'),
    });
    registry.broadcastToUser('user-1', 'chat.run.completed', {
      sessionId: 'bot-other',
      runId: 'run-1',
      message: assistantMessage('Wrong session output'),
    });
    registry.broadcastToUser('user-1', 'chat.run.completed', {
      sessionId: 'bot-1',
      runId: 'run-1',
      message: assistantMessage('  Line 1\n\tLine   2\r\n  Line 3  '),
    });

    expect(capture.resolve('run-1')).toBe('Line 1 Line 2 Line 3');
    expect(capture.resolve('run-unknown')).toBeNull();
    expect(normalizeRoutineSummary('   \n\t  ')).toBeNull();
    expect(normalizeRoutineSummary(null)).toBeNull();
    capture.detach();
  });

  it('prefers non-empty chat.run.completed and falls back to last non-empty chat.relay.step', () => {
    const registry = new WsConnectionRegistry();
    const capture = createRoutineSummaryCapture(registry, 'user-1', 'group-1');

    // Run A: relay step + non-empty final completion -> prefers final completion
    registry.broadcastToUser('user-1', 'chat.relay.step', {
      sessionId: 'group-1',
      runId: 'run-a',
      completedMessage: assistantMessage('First bot analysis'),
      nextBotId: 'bot-2',
    });
    registry.broadcastToUser('user-1', 'chat.run.completed', {
      sessionId: 'group-1',
      runId: 'run-a',
      message: assistantMessage('Final   bot\nsynthesis'),
    });

    // Run B: multiple relay steps, last step empty, final completion empty -> falls back to last non-empty relay step
    registry.broadcastToUser('user-1', 'chat.relay.step', {
      sessionId: 'group-1',
      runId: 'run-b',
      completedMessage: assistantMessage('Step 1 summary'),
      nextBotId: 'bot-2',
    });
    registry.broadcastToUser('user-1', 'chat.relay.step', {
      sessionId: 'group-1',
      runId: 'run-b',
      completedMessage: assistantMessage('Step 2\n  findings'),
      nextBotId: 'bot-3',
    });
    registry.broadcastToUser('user-1', 'chat.relay.step', {
      sessionId: 'group-1',
      runId: 'run-b',
      completedMessage: assistantMessage('   \t '),
      nextBotId: 'bot-4',
    });
    registry.broadcastToUser('user-1', 'chat.run.completed', {
      sessionId: 'group-1',
      runId: 'run-b',
      message: assistantMessage('  \n '),
    });

    expect(capture.resolve('run-a')).toBe('Final bot synthesis');
    expect(capture.resolve('run-b')).toBe('Step 2 findings');

    // detach() stops capturing subsequent events and is idempotent
    capture.detach();
    capture.detach();
    registry.broadcastToUser('user-1', 'chat.run.completed', {
      sessionId: 'group-1',
      runId: 'run-after-detach',
      message: assistantMessage('Should not be captured'),
    });
    expect(capture.resolve('run-after-detach')).toBeNull();
  });
});

describe('RoutineDispatcher summary capture seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function startRig(options: {
    groupResponderRouter?: Parameters<typeof startChatRig>[0] extends infer O
      ? O extends { groupResponderRouter?: infer R }
        ? R
        : never
      : never;
  } = {}): Promise<ChatRig> {
    const rig = await startChatRig({
      groupResponderRouter: options.groupResponderRouter,
      routinePollIntervalMs: 60_000,
      routineRetryIntervalMs: 20,
      routineMaxRetryWindowMs: 100,
    });
    closers.push(() => rig.close());
    return rig;
  }

  it('persists normalized summary (500-char max) and emits activity.updated on 1v1 Thread runs, and null for empty output', async () => {
    const rig = await startRig();
    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Nightly Summary',
      prompt: 'Check overnight status.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_sum1' },
      webhookTokenHash: '1'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const activityEvents: ActivityItem[] = [];
    rig.first.client.ws.onEvent('activity.updated', ({ item }) => {
      activityEvents.push(item);
    });

    // 1. Multi-line whitespace-heavy output -> normalized into single spaces
    const p1 = rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    const turn1 = await startedTurn(rig.runner, 0);
    turn1.bindSession(`sdk-${randomUUID()}`);
    turn1.text('  All 3 checks passed.\n\n  PR #42   merged.\tReady for release.  ');
    turn1.complete();
    expect((await p1).outcome).toBe('succeeded');

    const runs1 = await rig.repository.listRecentRoutineRunsByUser(rig.userId, 10);
    expect(runs1[0]?.status).toBe('succeeded');
    expect(runs1[0]?.summary).toBe('All 3 checks passed. PR #42 merged. Ready for release.');
    await waitFor(() =>
      activityEvents.some(
        (item) => item.id === runs1[0]?.id && item.status === 'succeeded',
      ),
    );
    const succeededEvent1 = activityEvents.find(
      (item) => item.id === runs1[0]?.id && item.status === 'succeeded',
    );
    expect(succeededEvent1?.summary).toBe(
      'All 3 checks passed. PR #42 merged. Ready for release.',
    );

    // 2. Output exceeding 500 chars -> truncated to ROUTINE_RUN_TEXT_MAX_LENGTH (500)
    const longOutput = `Header\n  ${'x'.repeat(620)}`;
    const p2 = rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    const turn2 = await startedTurn(rig.runner, 1);
    turn2.bindSession(`sdk-${randomUUID()}`);
    turn2.text(longOutput);
    turn2.complete();
    expect((await p2).outcome).toBe('succeeded');

    const runs2 = await rig.repository.listRecentRoutineRunsByUser(rig.userId, 10);
    expect(runs2[0]?.summary).toBe(`Header ${'x'.repeat(ROUTINE_RUN_TEXT_MAX_LENGTH - 7)}`);
    expect(runs2[0]?.summary?.length).toBe(ROUTINE_RUN_TEXT_MAX_LENGTH);

    // 3. Empty/whitespace-only assistant output -> null
    const p3 = rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    const turn3 = await startedTurn(rig.runner, 2);
    turn3.bindSession(`sdk-${randomUUID()}`);
    turn3.text('   \n\t  ');
    turn3.complete();
    expect((await p3).outcome).toBe('succeeded');

    const runs3 = await rig.repository.listRecentRoutineRunsByUser(rig.userId, 10);
    expect(runs3[0]?.status).toBe('succeeded');
    expect(runs3[0]?.summary).toBeNull();
  });

  it('captures multi-bot Group relay final text and falls back to last non-empty relay step when final text is empty', async () => {
    const rig = await startRig();
    const { bot: reviewer } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Reviewer',
      systemPrompt: 'Review.',
    });
    const group = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Night Ops',
      memberBotIds: [rig.botId, reviewer.id],
    });
    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Group Relay Audit',
      prompt: 'Audit overnight deploys.',
      target: {
        type: 'group',
        id: group.id,
        mentionBotIds: [rig.botId, reviewer.id],
      },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_gsum' },
      webhookTokenHash: '2'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    // 1. Both bots emit text -> prefers final bot's chat.run.completed text
    const p1 = rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    const step1 = await startedTurn(rig.runner, 0);
    step1.bindSession(`sdk-${randomUUID()}`);
    step1.text('First bot initial scan.');
    step1.complete();

    const step2 = await startedTurn(rig.runner, 1);
    step2.bindSession(`sdk-${randomUUID()}`);
    step2.text('Second bot\n  final verdict.');
    step2.complete();
    expect((await p1).outcome).toBe('succeeded');

    const runs1 = await rig.repository.listRecentRoutineRunsByUser(rig.userId, 10);
    expect(runs1[0]?.summary).toBe('Second bot final verdict.');

    // 2. Final bot emits whitespace-only text -> falls back to first bot's chat.relay.step text
    const p2 = rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    const step3 = await startedTurn(rig.runner, 2);
    step3.bindSession(`sdk-${randomUUID()}`);
    step3.text('First bot\tcritical findings.');
    step3.complete();

    const step4 = await startedTurn(rig.runner, 3);
    step4.bindSession(`sdk-${randomUUID()}`);
    step4.text('   \n  ');
    step4.complete();
    expect((await p2).outcome).toBe('succeeded');

    const runs2 = await rig.repository.listRecentRoutineRunsByUser(rig.userId, 10);
    expect(runs2[0]?.summary).toBe('First bot critical findings.');
  });

  it('captures summary race-free when chat.run.completed fires before startRoutineTurn resolves, and detaches cleanly on throw/reject', async () => {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'race@example.com',
      passwordHash: 'hash',
      displayName: 'Race User',
    });
    const routine = await repository.createRoutine({
      userId: user.id,
      name: 'Fast Turn Routine',
      prompt: 'Run fast.',
      target: { type: 'bot', id: defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_race' },
      webhookTokenHash: '3'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const registry = new WsConnectionRegistry();
    let activeListeners = 0;
    const origSubscribe = registry.subscribeUserEvents.bind(registry);
    registry.subscribeUserEvents = (listener) => {
      activeListeners += 1;
      const unsub = origSubscribe(listener);
      let detached = false;
      return () => {
        if (!detached) {
          detached = true;
          activeListeners -= 1;
          unsub();
        }
      };
    };

    let mode: 'early-complete' | 'busy-then-throw' | 'reject-done' =
      'early-complete';
    let busyAttempts = 0;
    let listenersDuringBusyRetry = -1;

    const fakeOrchestrator = {
      async startRoutineTurn(input: { userId: string; sessionId: string }) {
        if (mode === 'early-complete') {
          const runId = `run-${randomUUID()}`;
          const now = new Date();
          await repository.claimChatRun({
            runId,
            sessionId: input.sessionId,
            botId: defaultBot.id,
            userId: input.userId,
            clientMessageId: null,
            ownerInstanceId: 'test-instance',
            now,
          });
          await repository.finishChatRun(runId, { status: 'completed', now });
          // Emit completion synchronously BEFORE startRoutineTurn resolves
          registry.broadcastToUser(input.userId, 'chat.run.completed', {
            sessionId: input.sessionId,
            runId,
            message: {
              id: 'msg-early',
              role: 'assistant',
              content: '  Early\ncompletion  summary  ',
              createdAt: '2026-12-25T08:00:00.000Z',
            },
          });
          return {
            runId,
            sessionId: input.sessionId,
            done: Promise.resolve(),
          };
        }
        if (mode === 'busy-then-throw') {
          busyAttempts += 1;
          if (busyAttempts === 1) {
            // Confirm previous listener is not leaked across retry attempts
            listenersDuringBusyRetry = activeListeners;
            throw new SessionBusyError(input.sessionId, 'active');
          }
          expect(activeListeners).toBe(1);
          throw new Error('Orchestrator boom');
        }
        // mode === 'reject-done'
        return {
          runId: `run-${randomUUID()}`,
          sessionId: input.sessionId,
          done: Promise.reject(new Error('Run promise rejected')),
        };
      },
    } as unknown as SessionOrchestrator;

    const dispatcher = new RoutineDispatcher({
      repository,
      sessionStore: {} as BotsSessionStore,
      orchestrator: fakeOrchestrator,
      registry,
      retryIntervalMs: 5,
      maxRetryWindowMs: 50,
    });

    // 1. Completion emitted before startRoutineTurn resolves
    const res1 = await dispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    expect(res1.outcome).toBe('succeeded');
    expect(activeListeners).toBe(0);
    const runs = await repository.listRecentRoutineRunsByUser(user.id, 10);
    expect(runs[0]?.summary).toBe('Early completion summary');

    // 2. SessionBusyError retry followed by unexpected startRoutineTurn throw -> zero leak
    mode = 'busy-then-throw';
    const res2 = await dispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    expect(res2.outcome).toBe('failed');
    expect(listenersDuringBusyRetry).toBe(1);
    expect(activeListeners).toBe(0);

    // 3. started.done rejects -> zero leak
    mode = 'reject-done';
    const res3 = await dispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    expect(res3.outcome).toBe('failed');
    expect(activeListeners).toBe(0);
  });
});
