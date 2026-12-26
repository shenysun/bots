import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER,
  decryptChannelCredentials,
  encryptChannelCredentials,
  maskChannelCredential,
  PairingCodeInvalidError,
  PairingCodeLimitExceededError,
} from '../src/repositories/channel-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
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

describe.each(backends)('ChannelStore contract ($label)', ({ createRepo }) => {
  const reposToClose: BotsRepository[] = [];

  afterEach(async () => {
    while (reposToClose.length > 0) {
      await reposToClose.pop()?.close();
    }
  });

  async function setupUsers() {
    const repo = createRepo();
    reposToClose.push(repo);
    const suffix = randomUUID();
    const alice = await repo.createUserWithDefaultBot({
      email: `alice-${suffix}@example.com`,
      passwordHash: 'hash',
      displayName: 'Alice',
    });
    const bob = await repo.createUserWithDefaultBot({
      email: `bob-${suffix}@example.com`,
      passwordHash: 'hash',
      displayName: 'Bob',
    });
    const key = randomBytes(32);
    return { repo, alice, bob, key };
  }

  it('round-trips encrypted credentials and keeps DTOs secret-free', async () => {
    const { repo, alice, key } = await setupUsers();
    const rawToken = '123456789:AAH_SECRET_TELEGRAM_TOKEN';
    const encryptedCredentials = encryptChannelCredentials(
      { botToken: rawToken },
      key,
    );
    expect(encryptedCredentials).not.toContain(rawToken);

    const created = await repo.channels.createChannel({
      userId: alice.user.id,
      provider: 'telegram',
      name: 'Alice TG',
      encryptedCredentials,
      credentialHint: maskChannelCredential(rawToken),
    });
    expect(created.credentialHint).toBe('1234...OKEN');
    expect('encryptedCredentials' in created).toBe(false);

    const record = await repo.channels.findChannelByIdForUser(
      created.id,
      alice.user.id,
    );
    expect(record).not.toBeNull();
    expect(
      decryptChannelCredentials(record!.encryptedCredentials, key),
    ).toEqual({ botToken: rawToken });

    await repo.channels.updateChannelStatus(created.id, 'connected', null);
    await repo.channels.updateChannelCursor(created.id, 999);
    const afterUpdate = await repo.channels.findChannelById(created.id);
    expect(afterUpdate?.status).toBe('connected');
    expect(afterUpdate?.cursor).toBe(999);
  });

  it('enforces pairing cap, expiry, deleted target, atomic single-use race, re-pair, and cross-user conflict', async () => {
    const { repo, alice, bob, key } = await setupUsers();
    const enc = encryptChannelCredentials({ botToken: '1:TOKEN_A' }, key);
    const aliceChannel = await repo.channels.createChannel({
      userId: alice.user.id,
      provider: 'telegram',
      name: 'Alice Ch',
      encryptedCredentials: enc,
      credentialHint: '1:...EN_A',
    });

    const extraBot = await repo.createDerivedBot({
      userId: alice.user.id,
      name: 'Worker Bot',
      systemPrompt: 'You are a worker',
    });

    const now = new Date('2026-12-23T00:00:00.000Z');
    // Cap at 5 active unconsumed codes
    for (let i = 0; i < CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER; i++) {
      await repo.channels.createPairingCode({
        userId: alice.user.id,
        channelId: aliceChannel.id,
        targetType: 'bot',
        targetId: alice.defaultBot.id,
        now,
      });
    }
    await expect(
      repo.channels.createPairingCode({
        userId: alice.user.id,
        channelId: aliceChannel.id,
        targetType: 'bot',
        targetId: alice.defaultBot.id,
        now,
      }),
    ).rejects.toBeInstanceOf(PairingCodeLimitExceededError);

    // Advance past expiry so we can issue fresh codes
    const later = new Date(now.getTime() + 11 * 60 * 1000);
    const expiredCode = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: aliceChannel.id,
      targetType: 'bot',
      targetId: alice.defaultBot.id,
      now: later,
    });
    expect(expiredCode.inboundOnly).toBe(false);
    await expect(
      repo.channels.consumePairingCodeAndUpsertBinding({
        channelId: aliceChannel.id,
        code: expiredCode.code,
        externalChatId: 'chat-expired',
        externalChatType: 'dm',
        senderId: 'sender-1',
        now: new Date(later.getTime() + 11 * 60 * 1000),
      }),
    ).rejects.toMatchObject({ reason: 'expired' });

    // Deleted target rejected at consume time
    const deletedTargetCode = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: aliceChannel.id,
      targetType: 'bot',
      targetId: extraBot.bot.id,
      now: later,
    });
    await repo.deleteBot(extraBot.bot.id, alice.user.id);
    await expect(
      repo.channels.consumePairingCodeAndUpsertBinding({
        channelId: aliceChannel.id,
        code: deletedTargetCode.code,
        externalChatId: 'chat-deleted',
        externalChatType: 'dm',
        senderId: 'sender-1',
        now: later,
      }),
    ).rejects.toMatchObject({ reason: 'target_missing' });

    // Concurrent race: only 1 consumer wins
    const raceCode = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: aliceChannel.id,
      targetType: 'bot',
      targetId: alice.defaultBot.id,
      now: later,
    });
    const results = await Promise.allSettled([
      repo.channels.consumePairingCodeAndUpsertBinding({
        channelId: aliceChannel.id,
        code: raceCode.code,
        externalChatId: 'chat-race-1',
        externalChatType: 'dm',
        senderId: 'owner-1',
        now: later,
      }),
      repo.channels.consumePairingCodeAndUpsertBinding({
        channelId: aliceChannel.id,
        code: raceCode.code,
        externalChatId: 'chat-race-2',
        externalChatType: 'dm',
        senderId: 'owner-2',
        now: later,
      }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      PairingCodeInvalidError,
    );

    const winner = (
      fulfilled[0] as PromiseFulfilledResult<{
        id: string;
        externalChatId: string;
        inboundOnly: boolean;
        preferredMachineId: string | null;
      }>
    ).value;
    expect(winner.inboundOnly).toBe(false);
    expect(winner.preferredMachineId).toBeNull();

    // updateBinding partial patches preserve untouched fields
    const updatedProactive = await repo.channels.updateBinding(
      winner.id,
      alice.user.id,
      { notifyProactive: true },
    );
    expect(updatedProactive).toMatchObject({
      notifyProactive: true,
      inboundOnly: false,
      preferredMachineId: null,
    });

    const updatedHost = await repo.channels.updateBinding(
      winner.id,
      alice.user.id,
      { preferredMachineId: 'mac-alpha' },
    );
    expect(updatedHost).toMatchObject({
      notifyProactive: true,
      inboundOnly: false,
      preferredMachineId: 'mac-alpha',
    });

    const updatedInbound = await repo.channels.updateBinding(
      winner.id,
      alice.user.id,
      { inboundOnly: true },
    );
    expect(updatedInbound).toMatchObject({
      notifyProactive: true,
      inboundOnly: true,
      preferredMachineId: 'mac-alpha',
    });

    // Cross-user update returns null without modifying the binding
    expect(
      await repo.channels.updateBinding(winner.id, bob.user.id, {
        inboundOnly: false,
      }),
    ).toBeNull();
    expect(
      await repo.channels.findBindingByChannelChat(
        aliceChannel.id,
        winner.externalChatId,
      ),
    ).toMatchObject({
      id: winner.id,
      notifyProactive: true,
      inboundOnly: true,
      preferredMachineId: 'mac-alpha',
    });

    // Same-user re-pair applies pairing code flags and resets preferredMachineId to null
    const aliceGroup = await repo.createGroup({
      userId: alice.user.id,
      name: 'Alice Group',
      memberBotIds: [alice.defaultBot.id],
    });
    const repairCode = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: aliceChannel.id,
      targetType: 'group',
      targetId: aliceGroup.id,
      notifyProactive: false,
      inboundOnly: true,
      now: later,
    });
    expect(repairCode.inboundOnly).toBe(true);
    const repaired = await repo.channels.consumePairingCodeAndUpsertBinding({
      channelId: aliceChannel.id,
      code: repairCode.code,
      externalChatId: winner.externalChatId,
      externalChatType: 'group',
      externalChatTitle: 'Team Chat',
      senderId: 'owner-1',
      now: later,
    });
    expect(repaired.id).toBe(winner.id);
    expect(repaired.targetType).toBe('group');
    expect(repaired.targetId).toBe(aliceGroup.id);
    expect(repaired.externalChatTitle).toBe('Team Chat');
    expect(repaired.notifyProactive).toBe(false);
    expect(repaired.inboundOnly).toBe(true);
    expect(repaired.preferredMachineId).toBeNull();

    // Persisted state matches returned DTO after re-pair
    expect(
      await repo.channels.findBindingByIdForUser(winner.id, alice.user.id),
    ).toMatchObject({
      notifyProactive: false,
      inboundOnly: true,
      preferredMachineId: null,
    });

    // Bob cannot create a pairing code on Alice's channel
    const bobCode = await repo.channels
      .createPairingCode({
        userId: bob.user.id,
        channelId: aliceChannel.id,
        targetType: 'bot',
        targetId: bob.defaultBot.id,
        now: later,
      })
      .catch(() => null);
    expect(bobCode).toBeNull();
  });

  it('persists inboundOnly from pairing code on initial pair and clears preferredMachineId on deleteDesktopHost', async () => {
    const { repo, alice, bob, key } = await setupUsers();
    const aliceChannel = await repo.channels.createChannel({
      userId: alice.user.id,
      provider: 'telegram',
      name: 'Alice TG',
      encryptedCredentials: encryptChannelCredentials({ botToken: '1:TOK_A' }, key),
      credentialHint: '1:...OK_A',
    });
    const bobChannel = await repo.channels.createChannel({
      userId: bob.user.id,
      provider: 'telegram',
      name: 'Bob TG',
      encryptedCredentials: encryptChannelCredentials({ botToken: '2:TOK_B' }, key),
      credentialHint: '2:...OK_B',
    });

    const machineSharedId = `mac-${randomUUID().slice(0, 8)}`;
    const machineOtherId = `mac-${randomUUID().slice(0, 8)}`;
    await repo.upsertDesktopHost({
      userId: alice.user.id,
      machineId: machineSharedId,
      label: 'Alice Mac 1',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '1.0.0',
    });
    await repo.upsertDesktopHost({
      userId: alice.user.id,
      machineId: machineOtherId,
      label: 'Alice Mac 2',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '1.0.0',
    });
    await repo.upsertDesktopHost({
      userId: bob.user.id,
      machineId: machineSharedId,
      label: 'Bob Mac 1',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '1.0.0',
    });

    const now = new Date();
    const code1 = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: aliceChannel.id,
      targetType: 'bot',
      targetId: alice.defaultBot.id,
      inboundOnly: true,
      notifyProactive: true,
      now,
    });
    const code2 = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: aliceChannel.id,
      targetType: 'bot',
      targetId: alice.defaultBot.id,
      now,
    });
    const bobCode = await repo.channels.createPairingCode({
      userId: bob.user.id,
      channelId: bobChannel.id,
      targetType: 'bot',
      targetId: bob.defaultBot.id,
      now,
    });

    const b1 = await repo.channels.consumePairingCodeAndUpsertBinding({
      channelId: aliceChannel.id,
      code: code1.code,
      externalChatId: 'chat-a-1',
      externalChatType: 'dm',
      senderId: 'u1',
      now,
    });
    expect(b1.inboundOnly).toBe(true);
    expect(b1.notifyProactive).toBe(true);
    expect(b1.preferredMachineId).toBeNull();

    const b2 = await repo.channels.consumePairingCodeAndUpsertBinding({
      channelId: aliceChannel.id,
      code: code2.code,
      externalChatId: 'chat-a-2',
      externalChatType: 'dm',
      senderId: 'u1',
      now,
    });
    const bobBinding = await repo.channels.consumePairingCodeAndUpsertBinding({
      channelId: bobChannel.id,
      code: bobCode.code,
      externalChatId: 'chat-b-1',
      externalChatType: 'dm',
      senderId: 'u2',
      now,
    });

    await repo.channels.updateBinding(b1.id, alice.user.id, {
      preferredMachineId: machineSharedId,
    });
    await repo.channels.updateBinding(b2.id, alice.user.id, {
      preferredMachineId: machineOtherId,
    });
    await repo.channels.updateBinding(bobBinding.id, bob.user.id, {
      preferredMachineId: machineSharedId,
    });

    // Deleting a non-existent host returns false and leaves bindings untouched
    expect(
      await repo.deleteDesktopHost(alice.user.id, 'does-not-exist'),
    ).toBe(false);

    // Deleting Alice's machineSharedId clears only Alice's matching binding
    expect(
      await repo.deleteDesktopHost(alice.user.id, machineSharedId),
    ).toBe(true);

    expect(
      await repo.channels.findBindingByIdForUser(b1.id, alice.user.id),
    ).toMatchObject({
      inboundOnly: true,
      notifyProactive: true,
      preferredMachineId: null,
    });
    expect(
      await repo.channels.findBindingByIdForUser(b2.id, alice.user.id),
    ).toMatchObject({
      preferredMachineId: machineOtherId,
    });
    expect(
      await repo.channels.findBindingByIdForUser(bobBinding.id, bob.user.id),
    ).toMatchObject({
      preferredMachineId: machineSharedId,
    });
  });

  it('cascades binding deletion across deleteBot, deleteGroup, and implicit last-member removeBotFromGroups', async () => {
    const { repo, alice, key } = await setupUsers();
    const channel = await repo.channels.createChannel({
      userId: alice.user.id,
      provider: 'telegram',
      name: 'Alice TG',
      encryptedCredentials: encryptChannelCredentials({ botToken: '1:TOK' }, key),
      credentialHint: '1:...TOK',
    });

    const botA = await repo.createDerivedBot({
      userId: alice.user.id,
      name: 'Bot A',
      systemPrompt: 'A',
    });
    const botB = await repo.createDerivedBot({
      userId: alice.user.id,
      name: 'Bot B',
      systemPrompt: 'B',
    });
    const groupDirect = await repo.createGroup({
      userId: alice.user.id,
      name: 'Direct Group',
      memberBotIds: [alice.defaultBot.id],
    });
    const groupSolo = await repo.createGroup({
      userId: alice.user.id,
      name: 'Solo Group',
      memberBotIds: [botB.bot.id],
    });

    const now = new Date();
    const c1 = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: channel.id,
      targetType: 'bot',
      targetId: botA.bot.id,
      now,
    });
    const c2 = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: channel.id,
      targetType: 'group',
      targetId: groupDirect.id,
      now,
    });
    const c3 = await repo.channels.createPairingCode({
      userId: alice.user.id,
      channelId: channel.id,
      targetType: 'group',
      targetId: groupSolo.id,
      now,
    });

    await repo.channels.consumePairingCodeAndUpsertBinding({
      channelId: channel.id,
      code: c1.code,
      externalChatId: 'chat-bot-a',
      externalChatType: 'dm',
      senderId: 'u1',
      now,
    });
    await repo.channels.consumePairingCodeAndUpsertBinding({
      channelId: channel.id,
      code: c2.code,
      externalChatId: 'chat-group-direct',
      externalChatType: 'group',
      senderId: 'u1',
      now,
    });
    await repo.channels.consumePairingCodeAndUpsertBinding({
      channelId: channel.id,
      code: c3.code,
      externalChatId: 'chat-group-solo',
      externalChatType: 'group',
      senderId: 'u1',
      now,
    });

    expect(await repo.channels.listBindingsByUserId(alice.user.id)).toHaveLength(3);

    // 1. deleteBot cascade
    await repo.deleteBot(botA.bot.id, alice.user.id);
    expect(
      await repo.channels.listBindingsByTarget('bot', botA.bot.id, alice.user.id),
    ).toHaveLength(0);

    // 2. deleteGroup cascade
    await repo.deleteGroup(groupDirect.id, alice.user.id);
    expect(
      await repo.channels.listBindingsByTarget(
        'group',
        groupDirect.id,
        alice.user.id,
      ),
    ).toHaveLength(0);

    // 3. implicit last-member removeBotFromGroups cascade
    const removeResult = await repo.removeBotFromGroups(
      botB.bot.id,
      alice.user.id,
    );
    expect(removeResult.deletedGroupIds).toContain(groupSolo.id);
    expect(
      await repo.channels.listBindingsByTarget(
        'group',
        groupSolo.id,
        alice.user.id,
      ),
    ).toHaveLength(0);
    expect(await repo.channels.listBindingsByUserId(alice.user.id)).toHaveLength(0);
  });
});
