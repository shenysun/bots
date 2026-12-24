import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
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
      const allowed = await repo.tryConsumeAutomaticRunQuota({
        userId: user.id,
        routineId: routine.id,
        triggerKind: 'webhook',
        now: new Date(t0.getTime() + i * 1000),
        windowMs,
        maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
      });
      expect(allowed).toBe(true);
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
    expect(blocked).toBe(false);

    // Other user is unaffected
    const otherAllowed = await repo.tryConsumeAutomaticRunQuota({
      userId: otherUser.id,
      routineId: 'other-rt',
      triggerKind: 'webhook',
      now: new Date(t0.getTime() + 59 * 60 * 1000),
      windowMs,
      maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
    });
    expect(otherAllowed).toBe(true);

    // Once the earliest run slides outside the 1-hour window, quota opens again
    const reopened = await repo.tryConsumeAutomaticRunQuota({
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'webhook',
      now: new Date(t0.getTime() + windowMs + 1000),
      windowMs,
      maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
    });
    expect(reopened).toBe(true);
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
});
