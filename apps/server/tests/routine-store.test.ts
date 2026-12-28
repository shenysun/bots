import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import {
  spendCentsToUsd,
  usdToSpendCents,
} from '../src/repositories/mappers.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  ActiveRoutineLimitExceededError,
  MAX_ACTIVE_ROUTINES_PER_USER,
  MAX_AUTO_RUNS_PER_HOUR_PER_USER,
  toRoutineDto,
} from '../src/repositories/routine-types.js';
import type { BotsRepository } from '../src/repositories/types.js';

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;

const backends: Array<{
  label: string;
  createRepo: () => BotsRepository;
}> = [
  {
    label: 'InMemoryBotsRepository',
    createRepo: () => new InMemoryBotsRepository(),
  },
  ...(mysqlTestUrl
    ? [
        {
          label: 'MySqlBotsRepository',
          createRepo: () => new MySqlBotsRepository(mysqlTestUrl),
        },
      ]
    : []),
];

describe.each(backends)('RoutineStore parity ($label)', ({ createRepo }) => {
  const reposToClose: BotsRepository[] = [];

  async function seedUserAndBot() {
    const repo = createRepo();
    reposToClose.push(repo);
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `routine-store-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Routine Tester',
    });
    return { repo, user, defaultBot };
  }

  afterEach(async () => {
    while (reposToClose.length > 0) {
      const repo = reposToClose.pop();
      await repo?.close();
    }
  });

  it('supports CRUD, token rotation, DTO sanitization, and soft delete', async () => {
    const { repo, user, defaultBot } = await seedUserAndBot();
    const now = new Date('2026-12-22T08:00:00.000Z');
    const nextRunAt = new Date('2026-12-22T09:00:00.000Z');

    const scheduled = await repo.createRoutine({
      userId: user.id,
      name: 'Daily Standup',
      prompt: 'Draft standup update',
      target: { type: 'bot', id: defaultBot.id },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '0 9 * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt,
      now,
    });

    const webhook = await repo.createRoutine({
      userId: user.id,
      name: 'GitHub Push Hook',
      prompt: 'Inspect the push payload',
      target: { type: 'bot', id: defaultBot.id },
      trigger: {
        kind: 'webhook',
        tokenPrefix: 'rtk_initial1',
      },
      webhookTokenHash: 'a'.repeat(64),
      enabled: true,
      nextRunAt: null,
      now: new Date(now.getTime() + 1000),
    });

    const list = await repo.listRoutinesByUserId(user.id);
    expect(list.map((r) => r.id)).toEqual([scheduled.id, webhook.id]);

    const foundById = await repo.findRoutineById(webhook.id);
    expect(foundById?.webhookTokenHash).toBe('a'.repeat(64));

    const dto = toRoutineDto(
      webhook,
      (id) => `https://bots.example.com/api/webhooks/routines/${id}`,
    );
    expect(dto.trigger).toEqual({
      kind: 'webhook',
      tokenPrefix: 'rtk_initial1',
      webhookUrl: `https://bots.example.com/api/webhooks/routines/${webhook.id}`,
    });
    expect('webhookTokenHash' in dto).toBe(false);

    const rotated = await repo.rotateRoutineWebhookToken(webhook.id, user.id, {
      tokenHash: 'b'.repeat(64),
      tokenPrefix: 'rtk_rotated2',
      now: new Date(now.getTime() + 2000),
    });
    expect(rotated?.webhookTokenHash).toBe('b'.repeat(64));
    expect(
      rotated?.trigger.kind === 'webhook' ? rotated.trigger.tokenPrefix : null,
    ).toBe('rtk_rotated2');

    const updated = await repo.updateRoutine(scheduled.id, user.id, {
      name: 'Updated Standup',
      enabled: false,
      nextRunAt: null,
    });
    expect(updated?.name).toBe('Updated Standup');
    expect(updated?.enabled).toBe(false);
    expect(updated?.nextRunAt).toBeNull();

    const deleted = await repo.deleteRoutine(scheduled.id, user.id);
    expect(deleted).toBe(true);
    expect(await repo.findRoutineByIdForUser(scheduled.id, user.id)).toBeNull();
    expect(await repo.findRoutineById(scheduled.id)).toBeNull();
    expect((await repo.listRoutinesByUserId(user.id)).map((r) => r.id)).toEqual([
      webhook.id,
    ]);
  });

  it('enforces max 30 active routines per user on create and re-enable', async () => {
    const { repo, user, defaultBot } = await seedUserAndBot();
    const now = new Date('2026-12-22T08:00:00.000Z');
    const createdIds: string[] = [];

    for (let i = 0; i < MAX_ACTIVE_ROUTINES_PER_USER; i += 1) {
      const r = await repo.createRoutine({
        userId: user.id,
        name: `Routine ${i + 1}`,
        prompt: 'Check status',
        target: { type: 'bot', id: defaultBot.id },
        trigger: { kind: 'webhook', tokenPrefix: `rtk_${i}` },
        webhookTokenHash: String(i).padStart(64, '0'),
        enabled: true,
        nextRunAt: null,
        now,
      });
      createdIds.push(r.id);
    }

    expect(await repo.countActiveRoutinesByUserId(user.id)).toBe(30);

    await expect(
      repo.createRoutine({
        userId: user.id,
        name: 'Routine 31',
        prompt: 'Too many',
        target: { type: 'bot', id: defaultBot.id },
        trigger: { kind: 'webhook', tokenPrefix: 'rtk_31' },
        webhookTokenHash: 'f'.repeat(64),
        enabled: true,
        nextRunAt: null,
        now,
      }),
    ).rejects.toBeInstanceOf(ActiveRoutineLimitExceededError);

    // Disabled routine can still be created
    const disabled = await repo.createRoutine({
      userId: user.id,
      name: 'Disabled 31',
      prompt: 'Paused initially',
      target: { type: 'bot', id: defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_d31' },
      webhookTokenHash: 'e'.repeat(64),
      enabled: false,
      nextRunAt: null,
      now,
    });
    expect(disabled.enabled).toBe(false);

    // Enabling disabled routine while 30 are active must fail
    await expect(
      repo.updateRoutine(disabled.id, user.id, { enabled: true }),
    ).rejects.toBeInstanceOf(ActiveRoutineLimitExceededError);

    // Disabling one frees a slot
    await repo.updateRoutine(createdIds[0]!, user.id, { enabled: false });
    const reenabled = await repo.updateRoutine(disabled.id, user.id, {
      enabled: true,
    });
    expect(reenabled?.enabled).toBe(true);
  });

  it('performs atomic conditional claim on due scheduled routines (only one winner)', async () => {
    const { repo, user, defaultBot } = await seedUserAndBot();
    const scheduledAt = new Date('2026-12-22T08:00:00.000Z');
    const futureAt = new Date('2026-12-22T08:30:00.000Z');
    const now = new Date('2026-12-22T08:00:05.000Z');
    const nextSlot = new Date('2026-12-22T08:15:00.000Z');

    const dueRoutine = await repo.createRoutine({
      userId: user.id,
      name: 'Due Routine',
      prompt: 'Run now',
      target: { type: 'bot', id: defaultBot.id },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: scheduledAt,
      now: new Date('2026-12-22T07:45:00.000Z'),
    });

    await repo.createRoutine({
      userId: user.id,
      name: 'Future Routine',
      prompt: 'Run later',
      target: { type: 'bot', id: defaultBot.id },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/30 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: futureAt,
      now: new Date('2026-12-22T07:45:00.000Z'),
    });

    const due = await repo.listDueScheduledRoutines(now, 50);
    expect(due.map((r) => r.id)).toEqual([dueRoutine.id]);

    const [firstClaim, secondClaim] = await Promise.all([
      repo.claimScheduledRoutine({
        routineId: dueRoutine.id,
        expectedNextRunAt: scheduledAt,
        nextRunAt: nextSlot,
        now,
      }),
      repo.claimScheduledRoutine({
        routineId: dueRoutine.id,
        expectedNextRunAt: scheduledAt,
        nextRunAt: nextSlot,
        now,
      }),
    ]);

    const winners = [firstClaim, secondClaim].filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.nextRunAt).toBe(nextSlot.toISOString());

    // No longer due at `now`
    expect(await repo.listDueScheduledRoutines(now, 50)).toEqual([]);
  });

  it('tracks hourly automatic run quota per user with sliding window', async () => {
    const { repo, user, defaultBot } = await seedUserAndBot();
    const { user: otherUser } = await repo.createUserWithDefaultBot({
      email: `other-quota-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Other User',
    });

    const routine = await repo.createRoutine({
      userId: user.id,
      name: 'High Freq Hook',
      prompt: 'Handle event',
      target: { type: 'bot', id: defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_quota1' },
      webhookTokenHash: 'c'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const t0 = new Date('2026-12-22T10:00:00.000Z');
    const windowMs = 60 * 60 * 1000;

    for (let i = 0; i < MAX_AUTO_RUNS_PER_HOUR_PER_USER; i += 1) {
      const res = await repo.tryConsumeAutomaticRunQuota({
        userId: user.id,
        routineId: routine.id,
        triggerKind: 'webhook',
        now: new Date(t0.getTime() + i * 1000),
        windowMs,
        maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
      });
      expect(res.allowed).toBe(true);
      expect(typeof res.routineRunId).toBe('string');
    }

    // 61st within the same hour is rejected
    const blocked = await repo.tryConsumeAutomaticRunQuota({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'webhook',
      now: new Date(t0.getTime() + 59 * 60 * 1000),
      windowMs,
      maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
    });
    expect(blocked).toEqual({ allowed: false });

    // Other user is unaffected
    const otherAllowed = await repo.tryConsumeAutomaticRunQuota({
      userId: otherUser.id,
      routineId: 'other-rt',
      triggerKind: 'webhook',
      now: new Date(t0.getTime() + 59 * 60 * 1000),
      windowMs,
      maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
    });
    expect(otherAllowed.allowed).toBe(true);

    // Once the earliest run slides outside the 1-hour window, quota opens again
    const reopened = await repo.tryConsumeAutomaticRunQuota({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'webhook',
      now: new Date(t0.getTime() + windowMs + 1000),
      windowMs,
      maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
    });
    expect(reopened.allowed).toBe(true);

    // Overnight rows (>1 hour old) must survive instead of being purged by quota checks
    const recent = await repo.listRecentRoutineRunsByUser(user.id, 200);
    expect(recent).toHaveLength(MAX_AUTO_RUNS_PER_HOUR_PER_USER + 1);
  });

  it('isolates non-quota rows (manual, rate_limited, missed), updates single running row, and enforces bounded retention', async () => {
    const { repo, user, defaultBot } = await seedUserAndBot();
    const routine = await repo.createRoutine({
      userId: user.id,
      name: 'Overnight Monitor',
      prompt: 'Check status',
      target: { type: 'bot', id: defaultBot.id },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '0 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-22T10:00:00.000Z'),
    });

    const t0 = new Date('2026-12-22T10:00:00.000Z');
    const windowMs = 60 * 60 * 1000;

    // 1. Non-quota records (manual, rate_limited, missed) do not consume quota
    for (let i = 0; i < MAX_AUTO_RUNS_PER_HOUR_PER_USER; i += 1) {
      const kind = i % 3 === 0 ? 'manual' : i % 3 === 1 ? 'rate_limited' : 'missed';
      await repo.recordRoutineRun({
        userId: user.id,
        routineId: routine.id,
        triggerKind: kind === 'manual' ? 'manual' : 'schedule',
        countedTowardQuota: false,
        status: kind === 'manual' ? 'succeeded' : kind,
        targetType: 'bot',
        targetId: defaultBot.id,
        triggeredAt: new Date(t0.getTime() + i * 1000),
        finishedAt: new Date(t0.getTime() + i * 1000 + 250),
        durationMs: 250,
      });
    }

    const quotaRes = await repo.tryConsumeAutomaticRunQuota({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'schedule',
      targetType: 'bot',
      targetId: defaultBot.id,
      now: new Date(t0.getTime() + 120_000),
      windowMs,
      maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
    });
    expect(quotaRes.allowed).toBe(true);
    expect(quotaRes.routineRunId).toBeDefined();

    // 2. Finishing updates the single row in place
    const finished = await repo.finishRoutineRun(quotaRes.routineRunId!, {
      status: 'succeeded',
      chatRunId: 'chat-run-1',
      summary: 'All healthy.',
      errorMessage: null,
      finishedAt: new Date(t0.getTime() + 122_500),
    });
    expect(finished).toMatchObject({
      id: quotaRes.routineRunId,
      routineId: routine.id,
      routineName: 'Overnight Monitor',
      triggerKind: 'schedule',
      status: 'succeeded',
      chatRunId: 'chat-run-1',
      targetType: 'bot',
      targetId: defaultBot.id,
      summary: 'All healthy.',
      errorMessage: null,
      durationMs: 2500,
    });

    // Status filter works
    const missedOnly = await repo.listRecentRoutineRunsByUser(user.id, 10, 'missed');
    expect(missedOnly.length).toBeGreaterThan(0);
    expect(missedOnly.every((item) => item.status === 'missed')).toBe(true);

    // 3. 30-day retention excludes expired rows on read even without a subsequent write
    const { user: expiredUser, defaultBot: expiredBot } = await repo.createUserWithDefaultBot({
      email: `expired-user-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Expired Tester',
    });
    const expiredRoutine = await repo.createRoutine({
      userId: expiredUser.id,
      name: 'Expired Routine',
      prompt: 'Ping',
      target: { type: 'bot', id: expiredBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_exp1' },
      webhookTokenHash: '6'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await repo.recordRoutineRun({
      userId: expiredUser.id,
      routineId: expiredRoutine.id,
      triggerKind: 'manual',
      countedTowardQuota: false,
      status: 'succeeded',
      triggeredAt: oldDate,
      finishedAt: oldDate,
      durationMs: 0,
    });
    expect(await repo.listRecentRoutineRunsByUser(expiredUser.id, 10)).toEqual([]);

    // 4. 30-day retention prunes expired rows on subsequent write
    await repo.recordRoutineRun({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'manual',
      countedTowardQuota: false,
      status: 'succeeded',
      triggeredAt: oldDate,
      finishedAt: oldDate,
      durationMs: 0,
    });
    // Trigger prune via a fresh insert at t0 + 200_000
    await repo.recordRoutineRun({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'manual',
      countedTowardQuota: false,
      status: 'succeeded',
      triggeredAt: new Date(t0.getTime() + 200_000),
      finishedAt: new Date(t0.getTime() + 200_000),
      durationMs: 0,
    });
    const afterPruneOld = await repo.listRecentRoutineRunsByUser(user.id, 200);
    expect(afterPruneOld.some((item) => item.triggeredAt === oldDate.toISOString())).toBe(false);

    // 5. 200-row cap per user keeps only the 200 newest rows
    const { user: capUser, defaultBot: capBot } = await repo.createUserWithDefaultBot({
      email: `cap-user-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Cap Tester',
    });
    const capRoutine = await repo.createRoutine({
      userId: capUser.id,
      name: 'Cap Routine',
      prompt: 'Ping',
      target: { type: 'bot', id: capBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_cap1' },
      webhookTokenHash: '7'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    for (let i = 0; i < 205; i += 1) {
      await repo.recordRoutineRun({
        userId: capUser.id,
        routineId: capRoutine.id,
        triggerKind: 'manual',
        countedTowardQuota: false,
        status: 'succeeded',
        summary: `run-${i}`,
        triggeredAt: new Date(t0.getTime() + i * 1000),
        finishedAt: new Date(t0.getTime() + i * 1000),
        durationMs: 0,
      });
    }
    const capped = await repo.listRecentRoutineRunsByUser(capUser.id, 200);
    expect(capped).toHaveLength(200);
    expect(capped[0]?.summary).toBe('run-204');
    expect(capped[199]?.summary).toBe('run-5');
  });

  it('cascades soft-delete/disable when target Bot, Group, or auto-deleted Group is removed', async () => {
    const { repo, user, defaultBot } = await seedUserAndBot();
    const { bot: derivedBot } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Researcher',
      systemPrompt: 'Research topics.',
    });
    const soloGroup = await repo.createGroup({
      userId: user.id,
      name: 'Solo Group',
      memberBotIds: [derivedBot.id],
    });
    const explicitGroup = await repo.createGroup({
      userId: user.id,
      name: 'Team Group',
      memberBotIds: [defaultBot.id, derivedBot.id],
    });

    const defaultBotRoutine = await repo.createRoutine({
      userId: user.id,
      name: 'Default Bot Routine',
      prompt: 'Keep me alive',
      target: { type: 'bot', id: defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_keep1' },
      webhookTokenHash: '1'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const derivedBotRoutine = await repo.createRoutine({
      userId: user.id,
      name: 'Derived Bot Routine',
      prompt: 'Delete with bot',
      target: { type: 'bot', id: derivedBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_del1' },
      webhookTokenHash: '2'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const soloGroupRoutine = await repo.createRoutine({
      userId: user.id,
      name: 'Solo Group Routine',
      prompt: 'Delete with auto-deleted group',
      target: { type: 'group', id: soloGroup.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_del2' },
      webhookTokenHash: '3'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const explicitGroupRoutine = await repo.createRoutine({
      userId: user.id,
      name: 'Team Group Routine',
      prompt: 'Delete with explicit group',
      target: { type: 'group', id: explicitGroup.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_del3' },
      webhookTokenHash: '4'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    // Deleting derivedBot cascades its bot routine
    expect(await repo.deleteBot(derivedBot.id, user.id)).toBe(true);
    expect(
      await repo.findRoutineByIdForUser(derivedBotRoutine.id, user.id),
    ).toBeNull();

    // removeBotFromGroups auto-deletes soloGroup -> cascades soloGroupRoutine, keeps explicitGroupRoutine
    const groupCleanup = await repo.removeBotFromGroups(derivedBot.id, user.id);
    expect(groupCleanup.deletedGroupIds).toEqual([soloGroup.id]);
    expect(
      await repo.findRoutineByIdForUser(soloGroupRoutine.id, user.id),
    ).toBeNull();
    expect(
      await repo.findRoutineByIdForUser(explicitGroupRoutine.id, user.id),
    ).not.toBeNull();

    // Explicitly deleting explicitGroup cascades explicitGroupRoutine
    expect(await repo.deleteGroup(explicitGroup.id, user.id)).toBe(true);
    expect(
      await repo.findRoutineByIdForUser(explicitGroupRoutine.id, user.id),
    ).toBeNull();

    // Default bot routine remains intact
    const remaining = await repo.listRoutinesByUserId(user.id);
    expect(remaining.map((r) => r.id)).toEqual([defaultBotRoutine.id]);
  });

  it('persists modelTier with null vs undefined patch semantics on bots and routines, and clears bot modelTier on resetToDefaults', async () => {
    const { repo, user, defaultBot } = await seedUserAndBot();
    expect(defaultBot.modelTier).toBeNull();

    const fastBot = await repo.updateBot(defaultBot.id, user.id, {
      modelTier: 'fast',
    });
    expect(fastBot?.modelTier).toBe('fast');

    const unchangedBot = await repo.updateBot(defaultBot.id, user.id, {
      description: 'Updated description only',
    });
    expect(unchangedBot?.modelTier).toBe('fast');

    const clearedBot = await repo.updateBot(defaultBot.id, user.id, {
      modelTier: null,
    });
    expect(clearedBot?.modelTier).toBeNull();

    await repo.updateBot(defaultBot.id, user.id, { modelTier: 'deep' });
    const resetBot = await repo.resetBotToDefaults(defaultBot.id, user.id);
    expect(resetBot?.modelTier).toBeNull();

    const routine = await repo.createRoutine({
      userId: user.id,
      name: 'Tiered Routine',
      prompt: 'Check status',
      target: { type: 'bot', id: defaultBot.id },
      modelTier: 'fast',
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_tier1' },
      webhookTokenHash: '9'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    expect(routine.modelTier).toBe('fast');
    expect(toRoutineDto(routine).modelTier).toBe('fast');

    const unchangedRoutine = await repo.updateRoutine(routine.id, user.id, {
      name: 'Tiered Routine Renamed',
    });
    expect(unchangedRoutine?.modelTier).toBe('fast');

    const clearedRoutine = await repo.updateRoutine(routine.id, user.id, {
      modelTier: null,
    });
    expect(clearedRoutine?.modelTier).toBeNull();
    expect(toRoutineDto(clearedRoutine!).modelTier).toBeNull();
  });

  it('persists maxSteps and maxSpendUsd with exact integer-cent conversion across bots and routines, and clears bot budget caps on resetToDefaults', async () => {
    // Exact integer-cent conversion avoids IEEE 754 drift (1.005 * 100 = 100.49999999999999, 1.15 * 100 = 114.99999999999999)
    for (const [usd, cents] of [
      [0.01, 1],
      [0.29, 29],
      [1.005, 101],
      [1.15, 115],
      [19.99, 1999],
      [35.855, 3586],
      [1000, 100_000],
      [0.1 + 0.2, 30],
    ] as const) {
      expect(usdToSpendCents(usd)).toBe(cents);
      expect(spendCentsToUsd(cents)).toBe(cents / 100);
    }
    expect(() => usdToSpendCents(0)).toThrow(RangeError);
    expect(() => usdToSpendCents(0.004)).toThrow(RangeError);
    expect(() => usdToSpendCents(0.005)).toThrow(RangeError);
    expect(() => usdToSpendCents(1e-7)).toThrow(RangeError);
    expect(() => usdToSpendCents(1000.004)).toThrow(RangeError);
    expect(() => usdToSpendCents(1000.01)).toThrow(RangeError);
    expect(() => usdToSpendCents(Number.NaN)).toThrow(RangeError);
    expect(spendCentsToUsd(null)).toBeNull();
    expect(spendCentsToUsd(0)).toBeNull();

    const { repo, user, defaultBot } = await seedUserAndBot();
    expect(defaultBot.maxSteps).toBeNull();
    expect(defaultBot.maxSpendUsd).toBeNull();

    // Bot update, preserve on undefined, clear on null, reset to null
    const cappedBot = await repo.updateBot(defaultBot.id, user.id, {
      maxSteps: 35,
      maxSpendUsd: 1.15,
    });
    expect(cappedBot?.maxSteps).toBe(35);
    expect(cappedBot?.maxSpendUsd).toBe(1.15);

    const unchangedBot = await repo.updateBot(defaultBot.id, user.id, {
      description: 'Budget should stay intact',
    });
    expect(unchangedBot?.maxSteps).toBe(35);
    expect(unchangedBot?.maxSpendUsd).toBe(1.15);

    const clearedBot = await repo.updateBot(defaultBot.id, user.id, {
      maxSteps: null,
      maxSpendUsd: null,
    });
    expect(clearedBot?.maxSteps).toBeNull();
    expect(clearedBot?.maxSpendUsd).toBeNull();

    await repo.updateBot(defaultBot.id, user.id, {
      maxSteps: 120,
      maxSpendUsd: 19.99,
    });
    const resetBot = await repo.resetBotToDefaults(defaultBot.id, user.id);
    expect(resetBot?.maxSteps).toBeNull();
    expect(resetBot?.maxSpendUsd).toBeNull();

    // Derived bot creation with explicit budget caps
    const { bot: derived } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Budgeted Bot',
      systemPrompt: 'Stay within budget.',
      maxSteps: 12,
      maxSpendUsd: 0.29,
    });
    expect(derived.maxSteps).toBe(12);
    expect(derived.maxSpendUsd).toBe(0.29);
    const reloadedDerived = await repo.findBotByIdForUser(derived.id, user.id);
    expect(reloadedDerived?.maxSteps).toBe(12);
    expect(reloadedDerived?.maxSpendUsd).toBe(0.29);

    // Routine create, preserve on undefined, update, clear on null, and DTO mapping
    const routine = await repo.createRoutine({
      userId: user.id,
      name: 'Budgeted Routine',
      prompt: 'Check status',
      target: { type: 'bot', id: defaultBot.id },
      maxSteps: 15,
      maxSpendUsd: 0.29,
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_bud1' },
      webhookTokenHash: '8'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    expect(routine.maxSteps).toBe(15);
    expect(routine.maxSpendUsd).toBe(0.29);
    expect(toRoutineDto(routine)).toMatchObject({
      maxSteps: 15,
      maxSpendUsd: 0.29,
    });

    const unchangedRoutine = await repo.updateRoutine(routine.id, user.id, {
      name: 'Budgeted Routine Renamed',
    });
    expect(unchangedRoutine?.maxSteps).toBe(15);
    expect(unchangedRoutine?.maxSpendUsd).toBe(0.29);

    const updatedRoutine = await repo.updateRoutine(routine.id, user.id, {
      maxSteps: 80,
      maxSpendUsd: 19.99,
    });
    expect(updatedRoutine?.maxSteps).toBe(80);
    expect(updatedRoutine?.maxSpendUsd).toBe(19.99);

    const clearedRoutine = await repo.updateRoutine(routine.id, user.id, {
      maxSteps: null,
      maxSpendUsd: null,
    });
    expect(clearedRoutine?.maxSteps).toBeNull();
    expect(clearedRoutine?.maxSpendUsd).toBeNull();
    expect(toRoutineDto(clearedRoutine!)).toMatchObject({
      maxSteps: null,
      maxSpendUsd: null,
    });
  });
});
