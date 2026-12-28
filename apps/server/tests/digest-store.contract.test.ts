import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { encryptChannelCredentials } from '../src/repositories/channel-types.js';
import { toDigestSettingsDto } from '../src/repositories/digest-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import { MAX_ROUTINE_RUN_HISTORY_PER_USER } from '../src/repositories/routine-types.js';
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

describe.each(backends)('DigestStore & Routine window parity ($label)', ({ createRepo }) => {
  const reposToClose: BotsRepository[] = [];

  async function seedUser(label = 'tester') {
    const repo = createRepo();
    reposToClose.push(repo);
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `digest-${label}-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: `Digest ${label}`,
    });
    return { repo, user, defaultBot };
  }

  afterEach(async () => {
    while (reposToClose.length > 0) {
      const repo = reposToClose.pop();
      await repo?.close();
    }
  });

  it('lists routine runs in inclusive [start, end] window ordered triggeredAt DESC, id DESC with user isolation and cap', async () => {
    const { repo, user, defaultBot } = await seedUser('window');
    const other = await repo.createUserWithDefaultBot({
      email: `digest-other-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Other',
    });

    const routine = await repo.createRoutine({
      userId: user.id,
      name: 'Overnight Check',
      prompt: 'Check status',
      target: { type: 'bot', id: defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_win1' },
      webhookTokenHash: 'a'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const otherRoutine = await repo.createRoutine({
      userId: other.user.id,
      name: 'Other Routine',
      prompt: 'Check other',
      target: { type: 'bot', id: other.defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_win2' },
      webhookTokenHash: 'b'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const start = new Date('2026-12-24T00:00:00.000Z');
    const mid = new Date('2026-12-24T12:00:00.000Z');
    const end = new Date('2026-12-25T00:00:00.000Z');

    // Before start (excluded)
    await repo.recordRoutineRun({
      id: 'run-before',
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: false,
      status: 'succeeded',
      summary: 'before',
      triggeredAt: new Date(start.getTime() - 1),
      finishedAt: start,
    });
    // Exact start (included)
    await repo.recordRoutineRun({
      id: 'run-at-start',
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: false,
      status: 'succeeded',
      summary: 'at-start',
      triggeredAt: start,
      finishedAt: start,
    });
    // Tie timestamp at mid: id DESC tie-breaker ('run-mid-b' > 'run-mid-a')
    await repo.recordRoutineRun({
      id: 'run-mid-a',
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: false,
      status: 'succeeded',
      summary: 'mid-a',
      triggeredAt: mid,
      finishedAt: mid,
    });
    await repo.recordRoutineRun({
      id: 'run-mid-b',
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: false,
      status: 'failed',
      errorMessage: 'boom',
      triggeredAt: mid,
      finishedAt: mid,
    });
    // Exact end (included)
    await repo.recordRoutineRun({
      id: 'run-at-end',
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'manual',
      countedTowardQuota: false,
      status: 'succeeded',
      summary: 'at-end',
      triggeredAt: end,
      finishedAt: end,
    });
    // After end (excluded)
    await repo.recordRoutineRun({
      id: 'run-after',
      userId: user.id,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: false,
      status: 'succeeded',
      summary: 'after',
      triggeredAt: new Date(end.getTime() + 1),
      finishedAt: new Date(end.getTime() + 1),
    });
    // Other user in window (excluded)
    await repo.recordRoutineRun({
      id: 'run-other-user',
      userId: other.user.id,
      routineId: otherRoutine.id,
      triggerKind: 'schedule',
      countedTowardQuota: false,
      status: 'succeeded',
      summary: 'other',
      triggeredAt: mid,
      finishedAt: mid,
    });

    const inWindow = await repo.listRoutineRunsByUserInWindow(
      user.id,
      start,
      end,
    );
    expect(inWindow.map((item) => item.id)).toEqual([
      'run-at-end',
      'run-mid-b',
      'run-mid-a',
      'run-at-start',
    ]);
    expect(inWindow[0]?.routineName).toBe('Overnight Check');

    // Explicit smaller limit respected
    const limited = await repo.listRoutineRunsByUserInWindow(
      user.id,
      start,
      end,
      2,
    );
    expect(limited.map((item) => item.id)).toEqual(['run-at-end', 'run-mid-b']);

    // Inverted window returns empty
    expect(
      await repo.listRoutineRunsByUserInWindow(user.id, end, start),
    ).toEqual([]);

    // Default / max cap honors MAX_ROUTINE_RUN_HISTORY_PER_USER (200)
    const capSeed = await seedUser('window-cap');
    const capRoutine = await capSeed.repo.createRoutine({
      userId: capSeed.user.id,
      name: 'Burst Routine',
      prompt: 'Ping',
      target: { type: 'bot', id: capSeed.defaultBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_capw' },
      webhookTokenHash: 'c'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const baseMs = start.getTime();
    for (let i = 0; i < MAX_ROUTINE_RUN_HISTORY_PER_USER; i += 1) {
      await capSeed.repo.recordRoutineRun({
        userId: capSeed.user.id,
        routineId: capRoutine.id,
        triggerKind: 'manual',
        countedTowardQuota: false,
        status: 'succeeded',
        summary: `item-${i}`,
        triggeredAt: new Date(baseMs + i * 1000),
        finishedAt: new Date(baseMs + i * 1000),
      });
    }
    const capped = await capSeed.repo.listRoutineRunsByUserInWindow(
      capSeed.user.id,
      start,
      end,
      999,
    );
    expect(capped).toHaveLength(MAX_ROUTINE_RUN_HISTORY_PER_USER);
    expect(capped[0]?.summary).toBe(`item-${MAX_ROUTINE_RUN_HISTORY_PER_USER - 1}`);
  });

  it('supports getByUserId, upsertByUserId, listDue, recordDeliveryOutcome, and clearBindingReferences', async () => {
    const { repo, user } = await seedUser('crud');
    const other = await repo.createUserWithDefaultBot({
      email: `digest-crud-other-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Other CRUD',
    });

    expect(await repo.digest.getByUserId(user.id)).toBeNull();

    const t0 = new Date('2026-12-24T07:00:00.000Z');
    const due1 = new Date('2026-12-24T08:00:00.000Z');
    const due2 = new Date('2026-12-24T08:30:00.000Z');
    const future = new Date('2026-12-24T09:00:00.000Z');

    const inserted = await repo.digest.upsertByUserId(user.id, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'Asia/Shanghai',
      lookbackHours: 12,
      skipIfEmpty: false,
      channelBindingId: 'binding-1',
      nextDeliveryAt: due2,
      now: t0,
    });
    expect(inserted).toMatchObject({
      userId: user.id,
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'Asia/Shanghai',
      lookbackHours: 12,
      skipIfEmpty: false,
      channelBindingId: 'binding-1',
      nextDeliveryAt: due2.toISOString(),
      lastDeliveredAt: null,
      lastError: null,
      createdAt: t0.toISOString(),
      updatedAt: t0.toISOString(),
    });

    await repo.digest.upsertByUserId(other.user.id, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: 'binding-other',
      nextDeliveryAt: due1,
      now: t0,
    });

    // listDue respects cutoff, ordering by nextDeliveryAt ASC, and limit
    const dueNow = await repo.digest.listDue(due2);
    expect(dueNow.map((row) => row.userId)).toEqual([other.user.id, user.id]);
    const dueLimited = await repo.digest.listDue(due2, 1);
    expect(dueLimited.map((row) => row.userId)).toEqual([other.user.id]);
    expect(await repo.digest.listDue(t0)).toEqual([]);

    // recordDeliveryOutcome: success sets lastDeliveredAt and clears lastError without changing nextDeliveryAt
    const deliveredAt = new Date('2026-12-24T08:30:05.000Z');
    const afterSuccess = await repo.digest.recordDeliveryOutcome(user.id, {
      lastDeliveredAt: deliveredAt,
      lastError: null,
      now: deliveredAt,
    });
    expect(afterSuccess?.lastDeliveredAt).toBe(deliveredAt.toISOString());
    expect(afterSuccess?.lastError).toBeNull();
    expect(afterSuccess?.nextDeliveryAt).toBe(due2.toISOString());

    // recordDeliveryOutcome: failure truncates lastError to 500 chars and preserves lastDeliveredAt & nextDeliveryAt
    const longErr = 'E'.repeat(600);
    const failedAt = new Date('2026-12-24T08:31:00.000Z');
    const afterFailure = await repo.digest.recordDeliveryOutcome(user.id, {
      lastError: longErr,
      now: failedAt,
    });
    expect(afterFailure?.lastDeliveredAt).toBe(deliveredAt.toISOString());
    expect(afterFailure?.lastError).toBe('E'.repeat(500));
    expect(afterFailure?.nextDeliveryAt).toBe(due2.toISOString());

    // Unknown user returns null
    expect(
      await repo.digest.recordDeliveryOutcome('non-existent-user', {
        lastError: 'err',
        now: failedAt,
      }),
    ).toBeNull();

    // upsertByUserId preserves existing lastDeliveredAt and lastError when omitted
    const t2 = new Date('2026-12-24T08:35:00.000Z');
    const updated = await repo.digest.upsertByUserId(user.id, {
      enabled: true,
      deliveryTimeLocal: '09:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: 'binding-1',
      nextDeliveryAt: future,
      now: t2,
    });
    expect(updated.deliveryTimeLocal).toBe('09:00');
    expect(updated.nextDeliveryAt).toBe(future.toISOString());
    expect(updated.lastDeliveredAt).toBe(deliveredAt.toISOString());
    expect(updated.lastError).toBe('E'.repeat(500));

    // clearBindingReferences: empty or non-matching leaves record untouched
    const t3 = new Date('2026-12-24T08:40:00.000Z');
    expect(await repo.digest.clearBindingReferences(user.id, [], t3)).toBe(0);
    expect(
      await repo.digest.clearBindingReferences(user.id, ['binding-other'], t3),
    ).toBe(0);
    expect((await repo.digest.getByUserId(user.id))?.enabled).toBe(true);

    // Matching bindingId clears channelBindingId, enabled, nextDeliveryAt
    expect(
      await repo.digest.clearBindingReferences(user.id, ['binding-1'], t3),
    ).toBe(1);
    const cleared = await repo.digest.getByUserId(user.id);
    expect(cleared).toMatchObject({
      channelBindingId: null,
      enabled: false,
      nextDeliveryAt: null,
      updatedAt: t3.toISOString(),
    });
    // Other user's settings remain untouched
    expect((await repo.digest.getByUserId(other.user.id))?.enabled).toBe(true);
  });

  it('performs atomic conditional claimDue race with strictly one winner', async () => {
    const { repo, user } = await seedUser('claim');
    const scheduledAt = new Date('2026-12-24T08:00:00.000Z');
    const nextSlot = new Date('2026-12-25T08:00:00.000Z');
    const now = new Date('2026-12-24T08:00:05.000Z');

    await repo.digest.upsertByUserId(user.id, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: 'binding-claim',
      nextDeliveryAt: scheduledAt,
      now: new Date('2026-12-24T07:00:00.000Z'),
    });

    // Wrong expectedNextDeliveryAt cannot claim
    const wrongExpected = await repo.digest.claimDue({
      userId: user.id,
      expectedNextDeliveryAt: new Date(scheduledAt.getTime() + 1000),
      nextDeliveryAt: nextSlot,
      now,
    });
    expect(wrongExpected).toBeNull();

    // Concurrent race with exact expectedNextDeliveryAt elects strictly one winner
    const [claimA, claimB] = await Promise.all([
      repo.digest.claimDue({
        userId: user.id,
        expectedNextDeliveryAt: scheduledAt,
        nextDeliveryAt: nextSlot,
        now,
      }),
      repo.digest.claimDue({
        userId: user.id,
        expectedNextDeliveryAt: scheduledAt,
        nextDeliveryAt: nextSlot,
        now,
      }),
    ]);

    const winners = [claimA, claimB].filter((item) => item !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.nextDeliveryAt).toBe(nextSlot.toISOString());
    expect(winners[0]?.updatedAt).toBe(now.toISOString());

    // No longer due at `now` (scoped to this test's user so shared MySQL DB rows from earlier tests do not interfere)
    expect(
      (await repo.digest.listDue(now)).filter((row) => row.userId === user.id),
    ).toEqual([]);

    // Disabled user cannot be claimed even if nextDeliveryAt matches
    await repo.digest.upsertByUserId(user.id, {
      enabled: false,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: 'binding-claim',
      nextDeliveryAt: nextSlot,
      now,
    });
    const disabledClaim = await repo.digest.claimDue({
      userId: user.id,
      expectedNextDeliveryAt: nextSlot,
      nextDeliveryAt: new Date('2026-12-26T08:00:00.000Z'),
      now: nextSlot,
    });
    expect(disabledClaim).toBeNull();

    // toDigestSettingsDto maps null to protocol defaults and non-null to DTO
    expect(toDigestSettingsDto(null, false)).toEqual({
      enabled: false,
      schedulerEnabled: false,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: null,
      nextDeliveryAt: null,
      lastDeliveredAt: null,
      lastError: null,
    });
    const current = await repo.digest.getByUserId(user.id);
    expect(toDigestSettingsDto(current, true)).toMatchObject({
      enabled: false,
      schedulerEnabled: true,
      channelBindingId: 'binding-claim',
      nextDeliveryAt: nextSlot.toISOString(),
    });
  });

  it('cascades digest binding clear across deleteBinding, deleteChannel, deleteBot, deleteGroup, and removeBotFromGroups', async () => {
    const { repo, user, defaultBot } = await seedUser('cascade');
    const other = await repo.createUserWithDefaultBot({
      email: `digest-cascade-other-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Other Cascade',
    });
    const key = randomBytes(32);
    const enc = encryptChannelCredentials({ botToken: '123:CASCADE_TOKEN' }, key);
    const now = new Date('2026-12-24T08:00:00.000Z');
    const nextDelivery = new Date('2026-12-25T08:00:00.000Z');

    async function createBoundTarget(
      channelId: string,
      targetType: 'bot' | 'group',
      targetId: string,
      chatId: string,
      ownerUserId = user.id,
    ) {
      const code = await repo.channels.createPairingCode({
        userId: ownerUserId,
        channelId,
        targetType,
        targetId,
        now,
      });
      return repo.channels.consumePairingCodeAndUpsertBinding({
        channelId,
        code: code.code,
        externalChatId: chatId,
        externalChatType: 'dm',
        senderId: `sender-${chatId}`,
        now,
      });
    }

    async function enableDigestFor(bindingId: string, ownerUserId = user.id) {
      await repo.digest.upsertByUserId(ownerUserId, {
        enabled: true,
        deliveryTimeLocal: '08:00',
        timezone: 'UTC',
        lookbackHours: 24,
        skipIfEmpty: true,
        channelBindingId: bindingId,
        nextDeliveryAt: nextDelivery,
        now,
      });
    }

    const chMain = await repo.channels.createChannel({
      userId: user.id,
      provider: 'telegram',
      name: 'Main TG',
      encryptedCredentials: enc,
      credentialHint: '123:...OKEN',
    });
    const chDelete = await repo.channels.createChannel({
      userId: user.id,
      provider: 'telegram',
      name: 'Disposable TG',
      encryptedCredentials: enc,
      credentialHint: '123:...OKEN',
    });
    const otherChannel = await repo.channels.createChannel({
      userId: other.user.id,
      provider: 'telegram',
      name: 'Other TG',
      encryptedCredentials: enc,
      credentialHint: '123:...OKEN',
    });
    const otherBinding = await createBoundTarget(
      otherChannel.id,
      'bot',
      other.defaultBot.id,
      'chat-other',
      other.user.id,
    );
    await enableDigestFor(otherBinding.id, other.user.id);

    // 1. deleteBinding: unrelated binding does not clear digest; referenced binding clears it
    const keptBinding = await createBoundTarget(
      chMain.id,
      'bot',
      defaultBot.id,
      'chat-kept',
    );
    const unboundBinding = await createBoundTarget(
      chMain.id,
      'bot',
      defaultBot.id,
      'chat-unbind',
    );
    await enableDigestFor(keptBinding.id);
    expect(await repo.channels.deleteBinding(unboundBinding.id, user.id)).not.toBeNull();
    expect((await repo.digest.getByUserId(user.id))?.channelBindingId).toBe(
      keptBinding.id,
    );
    expect((await repo.digest.getByUserId(user.id))?.enabled).toBe(true);

    expect(await repo.channels.deleteBinding(keptBinding.id, user.id)).not.toBeNull();
    expect(await repo.digest.getByUserId(user.id)).toMatchObject({
      channelBindingId: null,
      enabled: false,
      nextDeliveryAt: null,
    });

    // 2. deleteChannel clears digest referencing a binding on that channel
    const chBinding = await createBoundTarget(
      chDelete.id,
      'bot',
      defaultBot.id,
      'chat-ch-del',
    );
    await enableDigestFor(chBinding.id);
    expect(await repo.channels.deleteChannel(chDelete.id, user.id, now)).toBe(true);
    expect(await repo.digest.getByUserId(user.id)).toMatchObject({
      channelBindingId: null,
      enabled: false,
      nextDeliveryAt: null,
    });

    // 3. deleteBot clears digest referencing a binding targeting that Bot
    const botA = await repo.createDerivedBot({
      userId: user.id,
      name: 'Worker A',
      systemPrompt: 'A',
    });
    const botABinding = await createBoundTarget(
      chMain.id,
      'bot',
      botA.bot.id,
      'chat-bot-a',
    );
    await enableDigestFor(botABinding.id);
    expect(await repo.deleteBot(botA.bot.id, user.id)).toBe(true);
    expect(await repo.digest.getByUserId(user.id)).toMatchObject({
      channelBindingId: null,
      enabled: false,
      nextDeliveryAt: null,
    });

    // 4. deleteGroup clears digest referencing a binding targeting that Group
    const directGroup = await repo.createGroup({
      userId: user.id,
      name: 'Direct Group',
      memberBotIds: [defaultBot.id],
    });
    const directGroupBinding = await createBoundTarget(
      chMain.id,
      'group',
      directGroup.id,
      'chat-group-direct',
    );
    await enableDigestFor(directGroupBinding.id);
    expect(await repo.deleteGroup(directGroup.id, user.id)).toBe(true);
    expect(await repo.digest.getByUserId(user.id)).toMatchObject({
      channelBindingId: null,
      enabled: false,
      nextDeliveryAt: null,
    });

    // 5. removeBotFromGroups auto-deleting last-member Group clears digest referencing that Group's binding
    const botB = await repo.createDerivedBot({
      userId: user.id,
      name: 'Worker B',
      systemPrompt: 'B',
    });
    const soloGroup = await repo.createGroup({
      userId: user.id,
      name: 'Solo Group',
      memberBotIds: [botB.bot.id],
    });
    const soloGroupBinding = await createBoundTarget(
      chMain.id,
      'group',
      soloGroup.id,
      'chat-group-solo',
    );
    await enableDigestFor(soloGroupBinding.id);
    const removed = await repo.removeBotFromGroups(botB.bot.id, user.id);
    expect(removed.deletedGroupIds).toContain(soloGroup.id);
    expect(await repo.digest.getByUserId(user.id)).toMatchObject({
      channelBindingId: null,
      enabled: false,
      nextDeliveryAt: null,
    });

    // Other user's digest settings remained unaffected throughout
    expect(await repo.digest.getByUserId(other.user.id)).toMatchObject({
      channelBindingId: otherBinding.id,
      enabled: true,
      nextDeliveryAt: nextDelivery.toISOString(),
    });
  });
});
