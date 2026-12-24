import { randomUUID } from 'node:crypto';
import { createBotsClient } from '@bots/client-core';
import type { ServerToMachineFrame } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { buildServer } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { AUTO_PAUSE_FAILURE_THRESHOLD } from '../src/repositories/routine-types.js';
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

function pushInput(endpoint: string) {
  return {
    endpoint,
    keys: {
      p256dh: 'BOr7jY1K3G0V7fS8x0Q2W4Z6L8N0P2R4T6V8X0Z2B4D6F8H0J2L4N6P8R0T2V4',
      auth: 'kL9mN2pQ5rS8tV1w',
    },
  };
}

describe('Inbox, Activity, Push, and alert trigger wiring seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function startRig() {
    const repository = new InMemoryBotsRepository();
    const email = `inbox-${randomUUID()}@bots.local`;
    const password = 'password123';
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email,
      passwordHash: await hashPassword(password),
      displayName: 'Inbox Tester',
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
      routinePollIntervalMs: 60_000,
      routineRetryIntervalMs: 25,
      routineMaxRetryWindowMs: 250,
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
    const httpBaseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
    const { bridge, wire } = createRecordingPlatformBridge();
    const client = createBotsClient({
      baseUrl: httpBaseUrl,
      wsUrl,
      bridge,
      heartbeatIntervalMs: 0,
    });
    await client.login({ email, password });
    await waitFor(() => client.getState().wsStatus === 'connected');

    const rig = {
      server,
      repository,
      runner,
      client,
      wire,
      sentPushes,
      userId: user.id,
      botId: defaultBot.id,
      httpBaseUrl,
      async close() {
        client.dispose();
        await server.app.close();
      },
    };
    closers.push(() => rig.close());
    return rig;
  }

  it('wires attention.list, activity.list, push.* handlers, and clears push subscriptions on logout', async () => {
    const rig = await startRig();

    const attention = await rig.client.ws.call('attention.list', {});
    expect(attention.items).toEqual([]);

    const activity = await rig.client.ws.call('activity.list', {});
    expect(activity.items).toEqual([]);

    const status0 = await rig.client.ws.call('push.status', {});
    expect(status0).toEqual({
      configured: true,
      vapidPublicKey: 'test-public-key',
      subscribed: false,
      subscriptionCount: 0,
    });

    const endpoint = 'https://fcm.googleapis.com/fcm/send/sub-1';
    const subRes = await rig.client.ws.call(
      'push.subscribe',
      pushInput(endpoint),
    );
    expect(subRes.subscribed).toBe(true);
    expect(subRes.capability.subscriptionCount).toBe(1);

    const unsubRes = await rig.client.ws.call('push.unsubscribe', { endpoint });
    expect(unsubRes.removed).toBe(true);
    expect(unsubRes.capability.subscriptionCount).toBe(0);

    // Re-subscribe then logout -> subscriptions cleaned up
    await rig.client.ws.call('push.subscribe', pushInput(endpoint));
    expect((await rig.client.ws.call('push.status', {})).subscriptionCount).toBe(
      1,
    );

    await rig.client.logout();
    expect(
      (await rig.server.pushService.getCapability(rig.userId)).subscriptionCount,
    ).toBe(0);
  });

  it('delivers Web Push for approval requests even when no /ws/machine connection is active', async () => {
    const rig = await startRig();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/approval-sub';
    await rig.client.ws.call('push.subscribe', pushInput(endpoint));

    // Confirm zero connected Desktop Hosts for this user.
    expect(rig.server.machineRegistry.isOnline(rig.userId, 'missing-mac')).toBe(
      false,
    );

    const { runId } = await rig.client.ws.call('chat.send', {
      sessionId: rig.botId,
      content: 'Run command',
    });
    if (!runId) {
      throw new Error('Expected chat.send to return a runId');
    }
    const turn = await startedTurn(rig.runner, 0);
    turn.bindSession('sdk-session-approval');

    const pending = rig.server.approvalCoordinator.requestApproval({
      userId: rig.userId,
      sessionId: rig.botId,
      runId,
      machineId: 'missing-mac',
      machineLabel: 'Offline Mac',
      tool: 'shell',
      args: { command: 'rm -rf /tmp/demo' },
      onRequested: (notice) => {
        rig.server.orchestrator['deps'].onApprovalRequested?.({
          approvalId: notice.approvalId,
          userId: notice.userId,
          sessionId: notice.sessionId,
          runId: notice.runId,
          machineId: notice.machineId,
          machineLabel: notice.machineLabel,
          toolName: notice.tool,
          category: notice.category,
          summary: notice.summary,
          expiresAt: notice.expiresAt,
        });
      },
    });
    await waitFor(() => rig.sentPushes.length === 1);
    const list = await rig.client.ws.call('attention.list', {});
    expect(list.items).toHaveLength(1);
    rig.server.approvalCoordinator.resolveApproval({
      userId: rig.userId,
      sessionId: rig.botId,
      runId,
      approvalId: list.items[0]!.approvalId,
      decision: 'allow_once',
    });
    await pending;
    turn.text('Approved and done.');
    turn.complete();
    await turn.finished;

    expect(rig.sentPushes).toHaveLength(1);
    expect(rig.sentPushes[0]!.endpoint).toBe(endpoint);
    expect(rig.sentPushes[0]!.payload).toMatchObject({
      kind: 'execution_approval',
      sessionId: rig.botId,
      title: 'Approval required: Shell command',
      body: 'rm -rf /tmp/demo',
    });
  });

  it('broadcasts activity.updated + machine.activity.notified + Web Push on failed/auto-paused routines and stays quiet on succeeded', async () => {
    const rig = await startRig();
    const ep1 = 'https://fcm.googleapis.com/fcm/send/device-1';
    const ep2 = 'https://fcm.googleapis.com/fcm/send/device-2';
    await rig.client.ws.call('push.subscribe', pushInput(ep1));
    await rig.client.ws.call('push.subscribe', pushInput(ep2));

    const host1 = createFakeMachineSocket();
    const host2 = createFakeMachineSocket();
    rig.server.machineRegistry.register({
      userId: rig.userId,
      machineId: 'mac-1',
      sessionId: 'ms-1',
      connectionId: 'mc-1',
      socket: host1.socket,
    });
    rig.server.machineRegistry.register({
      userId: rig.userId,
      machineId: 'mac-2',
      sessionId: 'ms-2',
      connectionId: 'mc-2',
      socket: host2.socket,
    });

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Nightly Check',
      prompt: 'Check health',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '0 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date(Date.now() + 3600_000),
    });

    const activityEvents: unknown[] = [];
    const unsubscribe = rig.client.ws.onEvent('activity.updated', (payload) => {
      activityEvents.push(payload);
    });
    closers.push(async () => unsubscribe());

    // 1. Succeeded run -> activity.updated fires, NO machine.activity.notified, NO Web Push.
    const okRun = await rig.repository.recordRoutineRun({
      routineId: routine.id,
      userId: rig.userId,
      triggerKind: 'schedule',
      targetType: 'bot',
      targetId: rig.botId,
      status: 'running',
      countedTowardQuota: false,
      triggeredAt: new Date(),
    });
    const okPromise = rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'schedule',
      routineRunId: okRun.id,
    });
    const okTurn = await startedTurn(rig.runner, 0);
    okTurn.bindSession('sdk-routine-ok');
    okTurn.text('All good.');
    okTurn.complete();
    const okResult = await okPromise;
    expect(okResult.outcome).toBe('succeeded');
    await waitFor(() => activityEvents.length >= 1);
    expect(host1.frames).toHaveLength(0);
    expect(host2.frames).toHaveLength(0);
    expect(rig.sentPushes).toHaveLength(0);

    // 2. Failed run -> activity.updated + machine.activity.notified to BOTH hosts + Web Push to BOTH subscriptions.
    const eventsBeforeFail = activityEvents.length;
    const failRun = await rig.repository.recordRoutineRun({
      routineId: routine.id,
      userId: rig.userId,
      triggerKind: 'schedule',
      targetType: 'bot',
      targetId: rig.botId,
      status: 'running',
      countedTowardQuota: false,
      triggeredAt: new Date(),
    });
    const failPromise = rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'schedule',
      routineRunId: failRun.id,
    });
    const failTurn = await startedTurn(rig.runner, 1);
    failTurn.fail(new Error('Upstream timeout'));
    const failResult = await failPromise;
    expect(failResult.outcome).toBe('failed');
    await waitFor(() => activityEvents.length > eventsBeforeFail);
    await waitFor(() => rig.sentPushes.length === 2);
    expect(host1.frames).toHaveLength(1);
    expect(host2.frames).toHaveLength(1);
    expect(host1.frames[0]).toMatchObject({
      type: 'machine.activity.notified',
      kind: 'routine_failed',
      routineId: routine.id,
      routineName: 'Nightly Check',
      sessionId: rig.botId,
    });
    expect(rig.sentPushes.map((p) => p.endpoint).sort()).toEqual(
      [ep1, ep2].sort(),
    );
    expect(rig.sentPushes[0]!.payload).toMatchObject({
      kind: 'routine_failed',
      sessionId: rig.botId,
      title: 'Routine failed: Nightly Check',
    });

    // 3. Auto-paused run (threshold failure) -> kind = routine_auto_paused.
    await rig.repository.recordRoutineRunOutcome(routine.id, {
      lastRunStatus: 'failed',
      lastRunAt: new Date(),
      lastError: 'prior failure',
      consecutiveFailures: AUTO_PAUSE_FAILURE_THRESHOLD - 1,
    });
    const pauseRun = await rig.repository.recordRoutineRun({
      routineId: routine.id,
      userId: rig.userId,
      triggerKind: 'schedule',
      targetType: 'bot',
      targetId: rig.botId,
      status: 'running',
      countedTowardQuota: false,
      triggeredAt: new Date(),
    });
    const pausePromise = rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'schedule',
      routineRunId: pauseRun.id,
    });
    const pauseTurn = await startedTurn(rig.runner, 2);
    pauseTurn.fail(new Error('Still broken'));
    const pauseResult = await pausePromise;
    expect(pauseResult).toMatchObject({ outcome: 'failed', autoPaused: true });
    await waitFor(() => rig.sentPushes.length === 4);
    expect(host1.frames[1]).toMatchObject({
      type: 'machine.activity.notified',
      kind: 'routine_auto_paused',
      routineId: routine.id,
    });
    expect(rig.sentPushes[2]!.payload).toMatchObject({
      kind: 'routine_auto_paused',
      title: 'Routine paused: Nightly Check',
    });
  });
});
