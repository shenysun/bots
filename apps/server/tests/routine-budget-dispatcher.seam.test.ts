import { randomUUID } from 'node:crypto';
import { createBotsClient } from '@bots/client-core';
import type { ActivityItem, ServerToMachineFrame } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { buildServer } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { buildRoutineDigest } from '../src/routines/routine-digest.js';
import { waitFor } from './support/async.js';
import {
  ControlledInferenceRunner,
  startedTurn,
} from './support/controlled-inference-runner.js';
import { createRecordingPlatformBridge } from './support/node-platform-bridge.js';

interface RecordedPush {
  readonly endpoint: string;
  readonly payload: Record<string, unknown>;
}

function createFakeMachineSocket(): {
  socket: WebSocket;
  frames: ServerToMachineFrame[];
} {
  const frames: ServerToMachineFrame[] = [];
  const state = {
    OPEN: 1,
    CLOSED: 3,
    readyState: 1,
    send(data: string) {
      frames.push(JSON.parse(data) as ServerToMachineFrame);
    },
    close() {
      state.readyState = 3;
    },
    terminate() {
      state.readyState = 3;
    },
    once() {
      return state;
    },
    off() {
      return state;
    },
  };
  return { socket: state as unknown as WebSocket, frames };
}

describe('Ticket #212: RoutineDispatcher budget_stopped settlement, digest, and terminal alerts', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function startRig(nowMs?: () => number) {
    const repository = new InMemoryBotsRepository();
    const email = `rb-routine-${randomUUID()}@bots.local`;
    const password = 'password123';
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email,
      passwordHash: await hashPassword(password),
      displayName: 'Routine Budget Tester',
    });

    const sentPushes: RecordedPush[] = [];
    const runner = new ControlledInferenceRunner();
    const server = await buildServer({
      env: parseServerEnv({
        NODE_ENV: 'test',
        PORT: '0',
        SESSION_SECRET: '0123456789abcdef0123456789abcdef',
        ENABLE_DEV_LOGIN: 'false',
        PUSH_VAPID_PUBLIC_KEY: 'test-public-key',
        PUSH_VAPID_PRIVATE_KEY: 'test-private-key',
        PUSH_VAPID_SUBJECT: 'mailto:test@bots.local',
      }),
      repository,
      inferenceRunner: runner,
      routineNowMs: nowMs,
      routinePollIntervalMs: 60_000,
      routineRetryIntervalMs: 25,
      routineMaxRetryWindowMs: 250,
      disableChannelStartup: true,
      disableDigestStartup: true,
      pushSender: async (sub, payload) => {
        sentPushes.push({
          endpoint: sub.endpoint,
          payload: JSON.parse(payload) as Record<string, unknown>,
        });
      },
    });
    await server.app.listen({ port: 0, host: '127.0.0.1' });

    const addr = server.app.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Server is not listening on a TCP port');
    }
    const { bridge } = createRecordingPlatformBridge();
    const client = createBotsClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      bridge,
      heartbeatIntervalMs: 0,
    });
    await client.login({ email, password });
    await waitFor(() => client.getState().wsStatus === 'connected');

    await client.ws.call('push.subscribe', {
      endpoint: 'https://fcm.googleapis.com/fcm/send/routine-budget-dev',
      keys: {
        p256dh: 'BOr7jY1K3G0V7fS8x0Q2W4Z6L8N0P2R4T6V8X0Z2B4D6F8H0J2L4N6P8R0T2V4',
        auth: 'kL9mN2pQ5rS8tV1w',
      },
    });

    const host = createFakeMachineSocket();
    server.machineRegistry.register({
      userId: user.id,
      machineId: 'mac-budget',
      sessionId: 'ms-budget',
      connectionId: 'mc-budget',
      socket: host.socket,
    });

    closers.push(async () => {
      client.dispose();
      await server.app.close();
    });

    return { repository, server, runner, client, userId: user.id, botId: defaultBot.id, sentPushes, host };
  }

  it('passes routine budget overrides, settles step/spend/loop stops as budget_stopped in Activity/Routine/Digest, and emits Push + Desktop alerts', async () => {
    let clockMs = Date.parse('2026-12-26T09:00:00.000Z');
    const rig = await startRig(() => clockMs);

    // Give bot looser overrides so we prove Routine overrides win over Bot caps.
    await rig.repository.updateBot(rig.botId, rig.userId, {
      maxSteps: 10,
      maxSpendUsd: 2,
    });

    const stepRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Step Cap Routine',
      prompt: 'Run bounded steps.',
      target: { type: 'bot', id: rig.botId },
      maxSteps: 1,
      maxSpendUsd: 0.35,
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_step1' },
      webhookTokenHash: '1'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const loopRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Loop Routine',
      prompt: 'Run repeated tool calls.',
      target: { type: 'bot', id: rig.botId },
      maxSteps: 10,
      maxSpendUsd: 0.5,
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_loop1' },
      webhookTokenHash: '2'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const activityUpdates: ActivityItem[] = [];
    rig.client.ws.onEvent('activity.updated', ({ item }) => {
      activityUpdates.push(item);
    });

    // 1. Step cap stop -> RUN_BUDGET_EXCEEDED -> budget_stopped
    const stepDispatch = rig.server.routineDispatcher.dispatchRoutine(stepRoutine, {
      triggerKind: 'webhook',
    });
    const turn0 = await startedTurn(rig.runner, 0);
    expect(turn0.request.runBudgetGuard?.effectiveMaxSteps).toBe(1);
    expect(turn0.request.runBudgetGuard?.maxSpendUsd).toBe(0.35);

    const guard0 = turn0.request.runBudgetGuard!;
    const s1 = await guard0.beforeToolUse({
      toolName: 'shell',
      toolInput: { command: 'echo 1' },
      toolUseId: 'tu-step-1',
    });
    expect(s1.allow).toBe(true);

    const s2Promise = guard0.beforeToolUse({
      toolName: 'shell',
      toolInput: { command: 'echo 2' },
      toolUseId: 'tu-step-2',
    });
    await waitFor(
      () => rig.server.approvalCoordinator.listPendingByUser(rig.userId).length === 1,
    );
    const pendingStep = rig.server.approvalCoordinator.listPendingByUser(rig.userId)[0]!;
    rig.server.approvalCoordinator.resolveApproval({
      userId: rig.userId,
      sessionId: pendingStep.sessionId,
      runId: pendingStep.runId,
      approvalId: pendingStep.approvalId,
      decision: 'deny',
    });
    const s2 = await s2Promise;
    expect(s2.allow).toBe(false);
    turn0.budgetStop(s2.stopInfo!);

    const stepRes = await stepDispatch;
    expect(stepRes).toMatchObject({ outcome: 'budget_stopped', autoPaused: false });

    const stepRoutineAfter = await rig.repository.findRoutineById(stepRoutine.id);
    expect(stepRoutineAfter?.lastRunStatus).toBe('budget_stopped');
    expect(stepRoutineAfter?.consecutiveFailures).toBe(1);

    // 2. Spend cap stop -> RUN_BUDGET_EXCEEDED -> budget_stopped
    clockMs += 60_000;
    const spendDispatch = rig.server.routineDispatcher.dispatchRoutine(
      stepRoutineAfter!,
      { triggerKind: 'webhook' },
    );
    const turn1 = await startedTurn(rig.runner, 1);
    turn1.budgetStop({
      reason: 'spend_cap',
      stepsUsed: 0,
      spendCapUsd: 0.35,
      estimatedCostUsd: 0.36,
      summary: 'Stopped after reaching spend cap ($0.35).',
    });
    const spendRes = await spendDispatch;
    expect(spendRes).toMatchObject({ outcome: 'budget_stopped', autoPaused: false });

    const spendRoutineAfter = await rig.repository.findRoutineById(stepRoutine.id);
    expect(spendRoutineAfter?.lastRunStatus).toBe('budget_stopped');
    expect(spendRoutineAfter?.consecutiveFailures).toBe(2);

    // 3. Loop circuit breaker stop -> RUN_LOOP_DETECTED -> budget_stopped
    clockMs += 60_000;
    const loopDispatch = rig.server.routineDispatcher.dispatchRoutine(loopRoutine, {
      triggerKind: 'webhook',
    });
    const turn2 = await startedTurn(rig.runner, 2);
    const guard2 = turn2.request.runBudgetGuard!;
    expect(guard2.effectiveMaxSteps).toBe(10);
    expect(guard2.maxSpendUsd).toBe(0.5);

    expect(
      (await guard2.beforeToolUse({ toolName: 'shell', toolInput: { command: 'ls' }, toolUseId: 'tu-l1' })).allow,
    ).toBe(true);
    expect(
      (await guard2.beforeToolUse({ toolName: 'shell', toolInput: { command: 'ls' }, toolUseId: 'tu-l2' })).allow,
    ).toBe(true);
    const loopPausePromise = guard2.beforeToolUse({
      toolName: 'shell',
      toolInput: { command: 'ls' },
      toolUseId: 'tu-l3',
    });
    await waitFor(
      () => rig.server.approvalCoordinator.listPendingByUser(rig.userId).length === 1,
    );
    const pendingLoop = rig.server.approvalCoordinator.listPendingByUser(rig.userId)[0]!;
    rig.server.approvalCoordinator.resolveApproval({
      userId: rig.userId,
      sessionId: pendingLoop.sessionId,
      runId: pendingLoop.runId,
      approvalId: pendingLoop.approvalId,
      decision: 'deny',
    });
    const loopDecision = await loopPausePromise;
    expect(loopDecision.allow).toBe(false);
    turn2.budgetStop(loopDecision.stopInfo!);

    const loopRes = await loopDispatch;
    expect(loopRes).toMatchObject({ outcome: 'budget_stopped', autoPaused: false });

    const loopRoutineAfter = await rig.repository.findRoutineById(loopRoutine.id);
    expect(loopRoutineAfter?.lastRunStatus).toBe('budget_stopped');
    expect(loopRoutineAfter?.consecutiveFailures).toBe(1);

    // Activity Feed records all 3 as budget_stopped
    const recent = await rig.repository.listRecentRoutineRunsByUser(rig.userId, 10);
    expect(recent).toHaveLength(3);
    expect(recent.map((r) => r.status)).toEqual([
      'budget_stopped',
      'budget_stopped',
      'budget_stopped',
    ]);
    await waitFor(
      () => activityUpdates.filter((a) => a.status === 'budget_stopped').length === 3,
    );

    // Routine Digest includes all 3 budget_stopped runs in counts & failures
    const digest = buildRoutineDigest(recent, 0, {
      windowStart: new Date('2026-12-26T08:00:00.000Z'),
      windowEnd: new Date('2026-12-26T10:00:00.000Z'),
      windowHours: 2,
    });
    expect(digest.counts.budgetStopped).toBe(3);
    expect(digest.failures).toHaveLength(3);
    expect(digest.failures.every((f) => f.status === 'budget_stopped')).toBe(true);

    // Terminal Push + Desktop alerts emitted for all 3 stops
    const desktopAlerts = rig.host.frames.filter(
      (f) => f.type === 'machine.activity.notified',
    );
    expect(desktopAlerts).toHaveLength(3);
    await waitFor(
      () => rig.sentPushes.filter((p) => p.payload.kind === 'routine_failed').length === 3,
    );
  });

  it('auto-pauses a Routine after 5 consecutive budget_stopped runs, posts auto-pause notice, and emits routine_auto_paused Push + Desktop alerts', async () => {
    let clockMs = Date.parse('2026-12-26T10:00:00.000Z');
    const rig = await startRig(() => clockMs);

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Runaway Cron',
      prompt: 'Process queue.',
      target: { type: 'bot', id: rig.botId },
      maxSteps: 1,
      maxSpendUsd: 0.2,
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-26T10:15:00.000Z'),
    });

    for (let i = 0; i < 5; i += 1) {
      clockMs += 60_000;
      const current = (await rig.repository.findRoutineById(routine.id))!;
      expect(current.enabled).toBe(true);

      const dispatch = rig.server.routineDispatcher.dispatchRoutine(current, {
        triggerKind: 'schedule',
      });
      const turn = await startedTurn(rig.runner, i);
      turn.budgetStop(
        i % 2 === 0
          ? {
              reason: 'spend_cap',
              stepsUsed: 0,
              spendCapUsd: 0.2,
              estimatedCostUsd: 0.21,
              summary: `Spend cap reached on attempt #${i + 1}.`,
            }
          : {
              reason: 'loop_consecutive_errors',
              stepsUsed: 5,
              summary: `Loop detected on attempt #${i + 1}.`,
            },
      );
      const result = await dispatch;
      expect(result).toMatchObject({
        outcome: 'budget_stopped',
        autoPaused: i === 4,
      });
    }

    const paused = await rig.repository.findRoutineById(routine.id);
    expect(paused?.enabled).toBe(false);
    expect(paused?.nextRunAt).toBeNull();
    expect(paused?.consecutiveFailures).toBe(5);
    expect(paused?.lastRunStatus).toBe('budget_stopped');

    // Auto-pause notice posted to target Bot Thread
    const listed = await rig.client.ws.call('chat.messages.list', {
      sessionId: rig.botId,
    });
    expect(
      listed.messages.some(
        (m) =>
          m.role === 'assistant' &&
          m.content.includes('Runaway Cron') &&
          m.content.includes('5'),
      ),
    ).toBe(true);

    // 5th stop emitted routine_auto_paused on Desktop and Web Push
    const desktopAlerts = rig.host.frames.filter(
      (f) => f.type === 'machine.activity.notified',
    );
    expect(desktopAlerts).toHaveLength(5);
    expect(desktopAlerts[4]).toMatchObject({
      type: 'machine.activity.notified',
      kind: 'routine_auto_paused',
      routineId: routine.id,
      routineName: 'Runaway Cron',
    });
    await waitFor(() => rig.sentPushes.length === 5);
    expect(rig.sentPushes[4]?.payload).toMatchObject({
      kind: 'routine_auto_paused',
      title: 'Routine paused: Runaway Cron',
    });
  });
});
