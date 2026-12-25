import { randomUUID } from 'node:crypto';
import type { RoutineDto } from '@bots/protocol';
import { WsRpcError } from '@bots/client-core';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { MAX_AUTO_RUNS_PER_HOUR_PER_USER } from '../src/repositories/routine-types.js';
import { generateWebhookToken } from '../src/routines/webhook-token.js';
import { waitFor } from './support/async.js';
import { startedTurn } from './support/controlled-inference-runner.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';

function serverBaseUrl(rig: ChatRig): string {
  const addr = rig.server.app.server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Server is not listening on a TCP port');
  }
  return `http://127.0.0.1:${addr.port}`;
}

describe('Routine WS control handlers seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function startRig(nowMs?: () => number): Promise<ChatRig> {
    const rig = await startChatRig({
      routineNowMs: nowMs,
      routinePollIntervalMs: 60_000,
      routineRetryIntervalMs: 25,
      routineMaxRetryWindowMs: 250,
    });
    closers.push(() => rig.close());
    return rig;
  }

  it('lists only the user routines with webhookUrl populated and no secret hash leaked', async () => {
    const rig = await startRig();
    const { user: otherUser, defaultBot: otherBot } =
      await rig.repository.createUserWithDefaultBot({
        email: `other-ws-${randomUUID()}@bots.local`,
        passwordHash: await hashPassword('password123'),
        displayName: 'Other',
      });

    const gen = generateWebhookToken();
    const mine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'My Webhook',
      prompt: 'Check status.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: gen.tokenPrefix },
      webhookTokenHash: gen.tokenHash,
      enabled: true,
      nextRunAt: null,
    });
    await rig.repository.createRoutine({
      userId: otherUser.id,
      name: 'Foreign Routine',
      prompt: 'Secret.',
      target: { type: 'bot', id: otherBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_for12345' },
      webhookTokenHash: 'b'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const listed = await rig.first.client.ws.call('routines.list', {});
    expect(listed.routines).toHaveLength(1);
    const dto = listed.routines[0]!;
    expect(dto.id).toBe(mine.id);
    expect(dto.trigger.kind).toBe('webhook');
    if (dto.trigger.kind === 'webhook') {
      expect(dto.trigger.webhookUrl).toContain(`/api/webhooks/routines/${mine.id}`);
      expect(dto.trigger.tokenPrefix).toBe(gen.tokenPrefix);
    }
    expect(JSON.stringify(dto)).not.toContain(gen.tokenHash);
    expect(JSON.stringify(dto)).not.toContain(gen.token);
  });

  it('toggles routine enabled state, recomputes nextRunAt, resets failures, and broadcasts after DB persistence', async () => {
    const nowMs = Date.parse('2026-12-22T08:00:00.000Z');
    const rig = await startRig(() => nowMs);
    const secondDevice = await rig.openDevice();

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Hourly Summary',
      prompt: 'Summarize activity.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '0 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-22T09:00:00.000Z'),
    });
    // Simulate prior failure state before pausing
    await rig.repository.recordRoutineRunOutcome(routine.id, {
      lastRunStatus: 'failed',
      lastRunAt: new Date(nowMs - 60_000),
      lastError: 'Transient error',
      consecutiveFailures: 3,
      now: new Date(nowMs - 60_000),
    });

    const observedOnSecond: RoutineDto[][] = [];
    let dbEnabledWhenEventArrived: boolean | null = null;
    secondDevice.client.ws.onEvent('routines.updated', (payload) => {
      observedOnSecond.push(payload.routines);
      void rig.repository.findRoutineById(routine.id).then((rec) => {
        dbEnabledWhenEventArrived = rec?.enabled ?? null;
      });
    });

    // Toggle routine on/off: also verify toggling a past one-shot routine fails cleanly
    const pastOnce = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Completed Once',
      prompt: 'Past reminder.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'once',
        runAt: '2026-12-22T07:00:00.000Z',
        timezone: 'UTC',
      },
      enabled: false,
      nextRunAt: null,
    });
    await rig.repository.recordRoutineRunOutcome(pastOnce.id, {
      lastRunStatus: 'succeeded',
      lastRunAt: new Date('2026-12-22T07:00:05.000Z'),
      lastError: null,
      now: new Date('2026-12-22T07:00:05.000Z'),
    });
    await expect(
      rig.first.client.ws.call('routines.toggle', {
        routineId: pastOnce.id,
        enabled: true,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const stillDisabled = await rig.repository.findRoutineById(pastOnce.id);
    expect(stillDisabled?.enabled).toBe(false);
    expect(stillDisabled?.lastRunStatus).toBe('succeeded');

    const paused = await rig.first.client.ws.call('routines.toggle', {
      routineId: routine.id,
      enabled: false,
    });
    expect(paused.routine.enabled).toBe(false);
    expect(paused.routine.nextRunAt).toBeNull();

    await waitFor(() => observedOnSecond.length >= 1);
    await waitFor(() => dbEnabledWhenEventArrived === false);
    expect(observedOnSecond.at(-1)?.[0]?.enabled).toBe(false);

    const resumed = await rig.first.client.ws.call('routines.toggle', {
      routineId: routine.id,
      enabled: true,
    });
    expect(resumed.routine.enabled).toBe(true);
    expect(resumed.routine.nextRunAt).toBe('2026-12-22T09:00:00.000Z');
    expect(resumed.routine.consecutiveFailures).toBe(0);
    expect(resumed.routine.lastError).toBeNull();

    await waitFor(() => observedOnSecond.length >= 2);
    expect(observedOnSecond.at(-1)?.[0]?.enabled).toBe(true);
  });

  it('runs a routine manually via routines.runNow bypassing the 60/hour automatic quota', async () => {
    const nowMs = Date.parse('2026-12-22T10:00:00.000Z');
    const rig = await startRig(() => nowMs);

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Manual Check',
      prompt: 'Run manual check now.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '0 * * * *',
        timezone: 'UTC',
      },
      enabled: false,
      nextRunAt: null,
    });

    // Exhaust automatic quota completely
    for (let i = 0; i < MAX_AUTO_RUNS_PER_HOUR_PER_USER; i += 1) {
      await rig.repository.tryConsumeAutomaticRunQuota({
        userId: rig.userId,
        routineId: routine.id,
        triggerKind: 'schedule',
        now: new Date(nowMs - 1000),
        windowMs: 60 * 60 * 1000,
        maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
      });
    }

    const runNowRes = await rig.first.client.ws.call('routines.runNow', {
      routineId: routine.id,
    });
    expect(runNowRes).toEqual({ accepted: true, routineId: routine.id });

    const turn = await startedTurn(rig.runner, 0);
    expect(turn.request.userMessage).toContain('Run manual check now.');
    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('Manual run succeeded.');
    turn.complete();

    await rig.server.routineScheduler.waitForIdle();
    const refreshed = await rig.repository.findRoutineById(routine.id);
    expect(refreshed?.lastRunStatus).toBe('succeeded');
  });

  it('rotates webhook token via routines.rotateWebhookToken and invalidates the old token immediately', async () => {
    const rig = await startRig();
    const gen = generateWebhookToken();
    const webhookRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Rotate Hook',
      prompt: 'Inspect hook.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: gen.tokenPrefix },
      webhookTokenHash: gen.tokenHash,
      enabled: true,
      nextRunAt: null,
    });
    const scheduleRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Schedule Routine',
      prompt: 'Not a hook.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '0 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date(Date.now() + 600_000),
    });

    // Reject rotating a schedule routine
    await expect(
      rig.first.client.ws.call('routines.rotateWebhookToken', {
        routineId: scheduleRoutine.id,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const updates: RoutineDto[][] = [];
    rig.first.client.ws.onEvent('routines.updated', (p) => {
      updates.push(p.routines);
    });

    const rotated = await rig.first.client.ws.call(
      'routines.rotateWebhookToken',
      { routineId: webhookRoutine.id },
    );
    expect(rotated.webhookToken).toMatch(/^rtk_/);
    expect(rotated.webhookToken).not.toBe(gen.token);
    expect(rotated.webhookUrl).toContain(`/api/webhooks/routines/${webhookRoutine.id}`);
    await waitFor(() => updates.length >= 1);

    // Old token rejected, new token accepted on HTTP ingress
    const oldRes = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${webhookRoutine.id}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gen.token}` },
        body: 'old',
      },
    );
    expect(oldRes.status).toBe(401);

    const newRes = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${webhookRoutine.id}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${rotated.webhookToken}` },
        body: 'new',
      },
    );
    expect(newRes.status).toBe(202);
    const turn = await startedTurn(rig.runner, 0);
    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('ok');
    turn.complete();
    await rig.server.routineScheduler.waitForIdle();
  });

  it('deletes a routine via routines.delete, broadcasts after DB persistence, and isolates across users', async () => {
    const rig = await startRig();
    const { user: otherUser, defaultBot: otherBot } =
      await rig.repository.createUserWithDefaultBot({
        email: `other-del-${randomUUID()}@bots.local`,
        passwordHash: await hashPassword('password123'),
        displayName: 'Other',
      });
    const foreign = await rig.repository.createRoutine({
      userId: otherUser.id,
      name: 'Foreign',
      prompt: 'Do not touch.',
      target: { type: 'bot', id: otherBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_foreign1' },
      webhookTokenHash: 'c'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const mine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Delete Me',
      prompt: 'Temp.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_mine1234' },
      webhookTokenHash: 'd'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    await expect(
      rig.first.client.ws.call('routines.delete', { routineId: foreign.id }),
    ).rejects.toBeInstanceOf(WsRpcError);

    let dbPresentAtBroadcast: boolean | null = null;
    rig.first.client.ws.onEvent('routines.updated', () => {
      void rig.repository.findRoutineById(mine.id).then((rec) => {
        dbPresentAtBroadcast = rec !== null;
      });
    });

    const res = await rig.first.client.ws.call('routines.delete', {
      routineId: mine.id,
    });
    expect(res).toEqual({ deleted: true, routineId: mine.id });
    await waitFor(() => dbPresentAtBroadcast === false);

    // Deleting again returns NOT_FOUND
    await expect(
      rig.first.client.ws.call('routines.delete', { routineId: mine.id }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('delivers routineWriteGuardEnabled on connection.ready and routines.list, persists before broadcasting routines.writeGuard.updated, and leaves UserDto unchanged', async () => {
    const rig = await startRig();

    // First device's connection.ready reported routineWriteGuardEnabled: true
    const firstReady = rig.first.wire.events.find(
      (e) => e.event === 'connection.ready',
    );
    expect(firstReady?.payload).toMatchObject({
      routineWriteGuardEnabled: true,
    });

    // Verify initial routines.list reports routineWriteGuardEnabled: true
    const initialList = await rig.first.client.ws.call('routines.list', {});
    expect(initialList.routineWriteGuardEnabled).toBe(true);

    // Connect a second device and capture routines.writeGuard.updated
    const secondDevice = await rig.openDevice();
    const guardEventsOnSecond: boolean[] = [];
    let dbValueWhenBroadcastArrived: boolean | null = null;
    secondDevice.client.ws.onEvent('routines.writeGuard.updated', (payload) => {
      guardEventsOnSecond.push(payload.enabled);
      void rig.repository
        .getRoutineWriteGuardEnabled(rig.userId)
        .then((val) => {
          dbValueWhenBroadcastArrived = val;
        });
    });

    // Reject invalid params
    await expect(
      (
        rig.first.client.ws.call as (
          method: string,
          params: unknown,
        ) => Promise<unknown>
      )('routines.writeGuard.set', { enabled: 'no' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // Disable guard via RPC
    const disabledRes = await rig.first.client.ws.call(
      'routines.writeGuard.set',
      { enabled: false },
    );
    expect(disabledRes).toEqual({ enabled: false });

    await waitFor(() => guardEventsOnSecond.length >= 1);
    await waitFor(() => dbValueWhenBroadcastArrived === false);
    expect(guardEventsOnSecond[0]).toBe(false);

    // Subsequent routines.list reflects persisted false
    const updatedList = await rig.first.client.ws.call('routines.list', {});
    expect(updatedList.routineWriteGuardEnabled).toBe(false);

    // A third device connecting now observes routineWriteGuardEnabled: false in connection.ready
    // and UserDto remains unchanged (no routineWriteGuardEnabled on payload.user)
    const thirdDevice = await rig.openDevice();
    await waitFor(() =>
      thirdDevice.wire.events.some((e) => e.event === 'connection.ready'),
    );
    const thirdReady = thirdDevice.wire.events.find(
      (e) => e.event === 'connection.ready',
    );
    const thirdReadyPayload = thirdReady?.payload as
      | Record<string, unknown>
      | undefined;
    expect(thirdReadyPayload?.['routineWriteGuardEnabled']).toBe(false);
    const readyUser = thirdReadyPayload?.['user'] as Record<string, unknown>;
    expect(Object.keys(readyUser).sort()).toEqual([
      'createdAt',
      'displayName',
      'email',
      'id',
    ]);

    // Re-enable and verify thirdDevice receives broadcast
    const reEnabledOnThird: boolean[] = [];
    thirdDevice.client.ws.onEvent('routines.writeGuard.updated', (payload) => {
      reEnabledOnThird.push(payload.enabled);
    });
    const reEnabledRes = await rig.first.client.ws.call(
      'routines.writeGuard.set',
      { enabled: true },
    );
    expect(reEnabledRes).toEqual({ enabled: true });
    await waitFor(() => reEnabledOnThird.length >= 1);
    expect(reEnabledOnThird[0]).toBe(true);
  });
});
