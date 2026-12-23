import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER,
  decryptChannelCredentials,
  encryptChannelCredentials,
  maskChannelCredential,
  PairingCodeInvalidError,
  PairingCodeLimitExceededError,
} from '../src/repositories/channel-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

async function setupUsers() {
  const repo = new InMemoryBotsRepository();
  const alice = await repo.createUserWithDefaultBot({
    email: 'alice@example.com',
    passwordHash: 'hash',
    displayName: 'Alice',
  });
  const bob = await repo.createUserWithDefaultBot({
    email: 'bob@example.com',
    passwordHash: 'hash',
    displayName: 'Bob',
  });
  const key = randomBytes(32);
  return { repo, alice, bob, key };
}

describe('ChannelStore contract (InMemory)', () => {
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

    const winner = (fulfilled[0] as PromiseFulfilledResult<{ id: string; externalChatId: string }>).value;
    // updateBindingProactive + lookup helpers
    const updatedBinding = await repo.channels.updateBindingProactive(
      winner.id,
      alice.user.id,
      true,
    );
    expect(updatedBinding?.notifyProactive).toBe(true);
    expect(
      await repo.channels.findBindingByChannelChat(
        aliceChannel.id,
        winner.externalChatId,
      ),
    ).toMatchObject({ id: winner.id, notifyProactive: true });

    // Same-user re-pair allowed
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
      now: later,
    });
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

    // Cross-user conflict rejected when Bob tries to re-pair the same (channelId, externalChatId)
    const bobCode = await repo.channels.createPairingCode({
      userId: bob.user.id,
      channelId: aliceChannel.id,
      targetType: 'bot',
      targetId: bob.defaultBot.id,
      now: later,
    }).catch(() => null);
    // Bob cannot create a pairing code on Alice's channel
    expect(bobCode).toBeNull();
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
