import { randomUUID } from 'node:crypto';
import type { ActivityItem, ErrorCode } from '@bots/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ZodTypeAny } from 'zod';
import { MAX_AUTO_RUNS_PER_HOUR_PER_USER } from '../src/repositories/routine-types.js';
import {
  RoutineDispatcher,
  RoutineScheduler,
  type RoutineTerminalAlert,
} from '../src/routines/index.js';
import { generateWebhookToken } from '../src/routines/webhook-token.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { handleActivityList } from '../src/ws/handlers/activity.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { hashPassword } from '../src/auth/password.js';
import { waitFor } from './support/async.js';
import { sendOn, startChatRig, type ChatRig } from './support/chat-rig.js';
import { startedTurn } from './support/controlled-inference-runner.js';

function serverBaseUrl(rig: ChatRig): string {
  const addr = rig.server.app.server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Server is not listening on a TCP port');
  }
  return `http://127.0.0.1:${addr.port}`;
}

describe('Activity Feed backend seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function startRig(
    options: {
      nowMs?: () => number;
      retryIntervalMs?: number;
      maxRetryWindowMs?: number;
    } = {},
  ): Promise<ChatRig> {
    const rig = await startChatRig({
      routineNowMs: options.nowMs,
      routinePollIntervalMs: 60_000,
      routineRetryIntervalMs: options.retryIntervalMs ?? 20,
      routineMaxRetryWindowMs: options.maxRetryWindowMs ?? 80,
    });
    closers.push(() => rig.close());
    return rig;
  }

  it('produces exactly one row for webhook and scheduled runs, and emits activity.updated after DB settles', async () => {
    const clockMs = Date.parse('2026-12-23T08:00:05.000Z');
    const rig = await startRig({ nowMs: () => clockMs });

    const generated = generateWebhookToken();
    const webhookRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Webhook Single Row',
      prompt: 'Process hook.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: generated.tokenPrefix },
      webhookTokenHash: generated.tokenHash,
      enabled: true,
      nextRunAt: null,
    });

    const activityEvents: ActivityItem[] = [];
    let persistedBeforeEvent = false;
    rig.first.client.ws.onEvent('activity.updated', ({ item }) => {
      activityEvents.push(item);
      void rig.repository
        .listRecentRoutineRunsByUser(rig.userId, 50)
        .then((rows) => {
          const match = rows.find((r) => r.id === item.id);
          if (match && match.status === item.status) {
            persistedBeforeEvent = true;
          }
        });
    });

    const res = await fetch(
      `${serverBaseUrl(rig)}/api/webhooks/routines/${webhookRoutine.id}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${generated.token}`,
          'Content-Type': 'text/plain',
        },
        body: 'ping',
      },
    );
    expect(res.status).toBe(202);

    const hookTurn = await startedTurn(rig.runner, 0);
    hookTurn.bindSession(`sdk-${randomUUID()}`);
    hookTurn.text('Hook ok.');
    hookTurn.complete();
    await rig.server.routineScheduler.waitForIdle();

    await waitFor(() => activityEvents.some((e) => e.status === 'succeeded'));
    await waitFor(() => persistedBeforeEvent);

    const afterWebhook = await rig.repository.listRecentRoutineRunsByUser(
      rig.userId,
      50,
    );
    expect(afterWebhook).toHaveLength(1);
    expect(afterWebhook[0]).toMatchObject({
      routineId: webhookRoutine.id,
      routineName: 'Webhook Single Row',
      triggerKind: 'webhook',
      status: 'succeeded',
      targetType: 'bot',
      targetId: rig.botId,
    });
    expect(afterWebhook[0]?.chatRunId).toBeTruthy();

    // Scheduled automatic run also produces exactly one row
    const scheduled = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Scheduled Single Row',
      prompt: 'Run cron.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-23T08:00:00.000Z'),
    });

    const tick = rig.server.routineScheduler.tickOnce();
    const cronTurn = await startedTurn(rig.runner, 1);
    cronTurn.bindSession(`sdk-${randomUUID()}`);
    cronTurn.text('Cron ok.');
    cronTurn.complete();
    await tick;
    await rig.server.routineScheduler.waitForIdle();

    const afterCron = await rig.repository.listRecentRoutineRunsByUser(
      rig.userId,
      50,
    );
    expect(afterCron).toHaveLength(2);
    expect(afterCron.filter((r) => r.routineId === scheduled.id)).toHaveLength(
      1,
    );
    expect(
      afterCron.find((r) => r.routineId === scheduled.id)?.status,
    ).toBe('succeeded');
  });

  it('records missed once and rate_limited as single non-quota rows and emits activity.updated', async () => {
    const clockMs = Date.parse('2026-12-23T09:05:00.000Z');
    const rig = await startRig({ nowMs: () => clockMs });

    const events: ActivityItem[] = [];
    rig.first.client.ws.onEvent('activity.updated', ({ item }) => {
      events.push(item);
    });

    const missedRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Missed Once',
      prompt: 'Late.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'once',
        runAt: '2026-12-23T08:45:00.000Z',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-23T08:45:00.000Z'),
    });

    await rig.server.routineScheduler.tickOnce();
    await waitFor(() => events.some((e) => e.status === 'missed'));

    const afterMissed = await rig.repository.listRecentRoutineRunsByUser(
      rig.userId,
      50,
    );
    expect(afterMissed).toHaveLength(1);
    expect(afterMissed[0]).toMatchObject({
      routineId: missedRoutine.id,
      status: 'missed',
      triggerKind: 'schedule',
    });

    // Exhaust 60/hr quota -> next automatic run records rate_limited (non-quota)
    for (let i = 0; i < MAX_AUTO_RUNS_PER_HOUR_PER_USER; i += 1) {
      await rig.repository.tryConsumeAutomaticRunQuota({
        userId: rig.userId,
        routineId: missedRoutine.id,
        triggerKind: 'webhook',
        now: new Date(clockMs - 1000),
        windowMs: 60 * 60 * 1000,
        maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
      });
    }

    const limitedRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Rate Limited Hook',
      prompt: 'Blocked.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_lim1' },
      webhookTokenHash: 'a'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const quota =
      await rig.server.routineDispatcher.consumeAutomaticQuotaOrRecordLimited(
        limitedRoutine,
        'webhook',
      );
    expect(quota).toEqual({ allowed: false });
    await waitFor(() => events.some((e) => e.status === 'rate_limited'));

    const limitedRows = await rig.repository.listRecentRoutineRunsByUser(
      rig.userId,
      50,
      'rate_limited',
    );
    expect(limitedRows).toHaveLength(1);
    expect(limitedRows[0]?.routineId).toBe(limitedRoutine.id);
  });

  it('finalizes early-return branches (skipped_busy, aborted, target_missing) and scheduler unexpected catch so no row stays running', async () => {
    const rig = await startRig({ retryIntervalMs: 20, maxRetryWindowMs: 60 });

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Early Exit Hook',
      prompt: 'Ping.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_exit' },
      webhookTokenHash: 'b'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    // 1. Pre-aborted with pre-consumed routineRunId -> aborted
    const qAbort = await rig.repository.tryConsumeAutomaticRunQuota({
      userId: rig.userId,
      routineId: routine.id,
      triggerKind: 'webhook',
      targetType: 'bot',
      targetId: rig.botId,
      now: new Date(),
      windowMs: 60 * 60 * 1000,
      maxRuns: 60,
    });
    const controller = new AbortController();
    controller.abort();
    expect(
      await rig.server.routineDispatcher.dispatchRoutine(routine, {
        triggerKind: 'webhook',
        routineRunId: qAbort.routineRunId,
        signal: controller.signal,
      }),
    ).toEqual({ outcome: 'aborted' });

    // 2. skipped_busy when session stays occupied
    await sendOn(rig.first.client, rig.botId, 'Hold busy');
    const busyTurn = await startedTurn(rig.runner, 0);
    expect(
      (
        await rig.server.routineDispatcher.dispatchRoutine(routine, {
          triggerKind: 'webhook',
        })
      ).outcome,
    ).toBe('skipped_busy');
    busyTurn.text('Done');
    busyTurn.complete();

    // 3. target_missing when target bot does not exist
    const ghostRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Ghost Routine',
      prompt: 'No target.',
      target: { type: 'bot', id: 'missing-bot-id' },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_ghost' },
      webhookTokenHash: 'c'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    expect(
      (
        await rig.server.routineDispatcher.dispatchRoutine(ghostRoutine, {
          triggerKind: 'webhook',
        })
      ).outcome,
    ).toBe('target_missing');

    const rows = await rig.repository.listRecentRoutineRunsByUser(
      rig.userId,
      50,
    );
    expect(rows.some((r) => r.status === 'running')).toBe(false);
    expect(rows.some((r) => r.status === 'aborted')).toBe(true);
    expect(rows.some((r) => r.status === 'skipped_busy')).toBe(true);
    expect(rows.some((r) => r.status === 'target_missing')).toBe(true);
  });

  it('finalizes pre-consumed routineRunId when scheduler catches an unexpected dispatch error', async () => {
    const repo = new InMemoryBotsRepository();
    closers.push(() => repo.close());
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `sched-catch-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Catch Tester',
    });
    const routine = await repo.createRoutine({
      userId: user.id,
      name: 'Boom Hook',
      prompt: 'Explode.',
      target: { type: 'bot', id: defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_boom' },
      webhookTokenHash: 'd'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const quota = await repo.tryConsumeAutomaticRunQuota({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'webhook',
      targetType: 'bot',
      targetId: defaultBot.id,
      now: new Date(),
      windowMs: 60 * 60 * 1000,
      maxRuns: 60,
    });

    const registry = new WsConnectionRegistry();
    const throwingDispatcher = {
      dispatchRoutine: vi.fn().mockRejectedValue(new Error('unexpected boom')),
    } as unknown as RoutineDispatcher;

    const scheduler = new RoutineScheduler({
      repository: repo,
      registry,
      dispatcher: throwingDispatcher,
    });

    const result = await scheduler.enqueueDispatch(routine, {
      triggerKind: 'webhook',
      routineRunId: quota.routineRunId,
    });
    expect(result).toEqual({
      outcome: 'failed',
      runId: 'unstarted',
      autoPaused: false,
    });

    const rows = await repo.listRecentRoutineRunsByUser(user.id, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('failed');
    expect(rows[0]?.errorMessage).toContain('unexpected boom');
  });

  it('invokes onTerminalAlert on failed and auto-paused runs, and stays quiet on succeeded', async () => {
    const repo = new InMemoryBotsRepository();
    closers.push(() => repo.close());
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `alert-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Alert Tester',
    });
    const routine = await repo.createRoutine({
      userId: user.id,
      name: 'Alert Routine',
      prompt: 'Check.',
      target: { type: 'bot', id: defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_alrt' },
      webhookTokenHash: 'e'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const alerts: RoutineTerminalAlert[] = [];
    const dispatcher = new RoutineDispatcher({
      repository: repo,
      sessionStore: {} as never,
      orchestrator: {
        startRoutineTurn: vi.fn().mockRejectedValue(new Error('boom')),
      } as never,
      registry: new WsConnectionRegistry(),
      onTerminalAlert: (alert) => {
        alerts.push(alert);
      },
    });

    await dispatcher.dispatchRoutine(routine, { triggerKind: 'webhook' });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.activity.status).toBe('failed');
    expect(alerts[0]?.autoPaused).toBe(false);

    // Succeeding run must not fire onTerminalAlert
    alerts.length = 0;
    const okDispatcher = new RoutineDispatcher({
      repository: repo,
      sessionStore: {} as never,
      orchestrator: {
        startRoutineTurn: vi.fn().mockResolvedValue({
          runId: 'ok-run',
          done: Promise.resolve(),
        }),
      } as never,
      registry: new WsConnectionRegistry(),
      onTerminalAlert: (alert) => {
        alerts.push(alert);
      },
    });
    vi.spyOn(repo, 'findChatRunById').mockResolvedValue({
      id: 'ok-run',
      status: 'completed',
    } as never);
    await okDispatcher.dispatchRoutine(routine, { triggerKind: 'webhook' });
    expect(alerts).toHaveLength(0);
  });

  it('handleActivityList validates params and returns recent items with limit and status filter', async () => {
    const repo = new InMemoryBotsRepository();
    closers.push(() => repo.close());
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `ws-act-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'WS Tester',
    });
    const routine = await repo.createRoutine({
      userId: user.id,
      name: 'WS Routine',
      prompt: 'Ping.',
      target: { type: 'bot', id: defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_ws1' },
      webhookTokenHash: 'f'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const t0 = Date.parse('2026-12-23T10:00:00.000Z');
    await repo.recordRoutineRun({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'manual',
      countedTowardQuota: false,
      status: 'succeeded',
      triggeredAt: new Date(t0),
      finishedAt: new Date(t0 + 100),
    });
    await repo.recordRoutineRun({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: false,
      status: 'missed',
      triggeredAt: new Date(t0 + 1000),
      finishedAt: new Date(t0 + 1000),
    });

    const invoke = async (rawParams: unknown) => {
      let okData: unknown;
      let errData: { code: ErrorCode; message: string } | undefined;
      await handleActivityList({
        conn: { userId: user.id },
        repository: repo,
        reply: {
          ok: (data) => {
            okData = data;
          },
          error: (code, message) => {
            errData = { code, message };
          },
          params: <S extends ZodTypeAny>(schema: S, message: string) => {
            const parsed = schema.safeParse(rawParams);
            if (!parsed.success) {
              errData = { code: 'VALIDATION_ERROR', message };
              return null;
            }
            return parsed.data;
          },
        },
      });
      return { okData, errData };
    };

    const all = await invoke({ limit: 10 });
    expect(all.errData).toBeUndefined();
    expect((all.okData as { items: ActivityItem[] }).items).toHaveLength(2);
    expect((all.okData as { items: ActivityItem[] }).items[0]?.status).toBe(
      'missed',
    );

    const filtered = await invoke({ status: 'succeeded' });
    expect((filtered.okData as { items: ActivityItem[] }).items).toHaveLength(
      1,
    );
    expect(
      (filtered.okData as { items: ActivityItem[] }).items[0]?.status,
    ).toBe('succeeded');

    const invalid = await invoke({ limit: 999 });
    expect(invalid.errData?.code).toBe('VALIDATION_ERROR');
  });
});
