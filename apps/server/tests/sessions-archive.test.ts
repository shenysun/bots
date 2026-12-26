import { randomUUID } from 'node:crypto';
import type { BotDto, GroupDto } from '@bots/protocol';
import { WsRpcError } from '@bots/client-core';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { toBotDto } from '../src/repositories/mappers.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  DefaultBotProtectedError,
  type BotsRepository,
} from '../src/repositories/types.js';
import { startChatRig } from './support/chat-rig.js';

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('toBotDto archivedAt mapping', () => {
  const baseRow = {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Researcher',
    description: 'Helps with analysis',
    avatar: 'bot',
    systemPrompt: 'Be thorough.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    preferredMachineId: null,
    modelTier: null,
    isDefault: false,
    sdkSessionId: null,
    archivedAt: null as Date | null,
    deletedAt: null,
    createdAt: new Date('2026-12-26T00:00:00.000Z'),
    updatedAt: new Date('2026-12-26T00:00:00.000Z'),
  };

  it('maps null and Date archivedAt values to BotDto', () => {
    expect(toBotDto(baseRow).archivedAt).toBeNull();
    const archivedAt = new Date('2026-12-26T02:30:00.123Z');
    expect(toBotDto({ ...baseRow, archivedAt }).archivedAt).toBe(
      '2026-12-26T02:30:00.123Z',
    );
  });
});

describe.each(backends)(
  'Session archive repository parity ($label)',
  ({ createRepo }) => {
    const reposToClose: BotsRepository[] = [];

    async function seedUser(prefix = 'archive') {
      const repo = createRepo();
      reposToClose.push(repo);
      const created = await repo.createUserWithDefaultBot({
        email: `${prefix}-${randomUUID()}@bots.local`,
        passwordHash: await hashPassword('password123'),
        displayName: 'Archive Tester',
      });
      return { repo, ...created };
    }

    afterEach(async () => {
      while (reposToClose.length > 0) {
        await reposToClose.pop()?.close();
      }
    });

    it('protects default Bot from archiving while keeping unarchive idempotent without bumping updatedAt', async () => {
      const { repo, user, defaultBot } = await seedUser('default-bot');
      expect(defaultBot.archivedAt).toBeNull();

      await sleep(15);
      await expect(
        repo.setBotArchived(defaultBot.id, user.id, true),
      ).rejects.toBeInstanceOf(DefaultBotProtectedError);

      const unarchived = await repo.setBotArchived(defaultBot.id, user.id, false);
      expect(unarchived).not.toBeNull();
      expect(unarchived?.archivedAt).toBeNull();
      expect(unarchived?.updatedAt).toBe(defaultBot.updatedAt);
    });

    it('archives and unarchives a derived Bot without bumping updatedAt and keeps it visible in listBotsByUserId', async () => {
      const { repo, user } = await seedUser('derived-bot');
      const { bot: derived } = await repo.createDerivedBot({
        userId: user.id,
        name: 'Writer',
        systemPrompt: 'Write cleanly.',
      });
      expect(derived.archivedAt).toBeNull();

      await sleep(15);
      const archived = await repo.setBotArchived(derived.id, user.id, true);
      expect(archived).not.toBeNull();
      expect(typeof archived?.archivedAt).toBe('string');
      expect(archived?.updatedAt).toBe(derived.updatedAt);

      await sleep(15);
      const archivedAgain = await repo.setBotArchived(derived.id, user.id, true);
      expect(archivedAgain?.archivedAt).toBe(archived?.archivedAt);
      expect(archivedAgain?.updatedAt).toBe(derived.updatedAt);

      const listed = await repo.listBotsByUserId(user.id);
      expect(listed.find((b) => b.id === derived.id)?.archivedAt).toBe(
        archived?.archivedAt,
      );
      expect((await repo.findBotByIdForUser(derived.id, user.id))?.archivedAt).toBe(
        archived?.archivedAt,
      );

      await sleep(15);
      const unarchived = await repo.setBotArchived(derived.id, user.id, false);
      expect(unarchived?.archivedAt).toBeNull();
      expect(unarchived?.updatedAt).toBe(derived.updatedAt);
    });

    it('archives and unarchives a Group without bumping updatedAt and keeps it visible in listGroupsByUserId', async () => {
      const { repo, user, defaultBot } = await seedUser('group');
      const group = await repo.createGroup({
        userId: user.id,
        name: 'Design Review',
        description: 'Weekly review',
        memberBotIds: [defaultBot.id],
      });
      expect(group.archivedAt).toBeNull();

      await sleep(15);
      const archived = await repo.setGroupArchived(group.id, user.id, true);
      expect(archived).not.toBeNull();
      expect(typeof archived?.archivedAt).toBe('string');
      expect(archived?.updatedAt).toBe(group.updatedAt);

      await sleep(15);
      const archivedAgain = await repo.setGroupArchived(group.id, user.id, true);
      expect(archivedAgain?.archivedAt).toBe(archived?.archivedAt);
      expect(archivedAgain?.updatedAt).toBe(group.updatedAt);

      const listed = await repo.listGroupsByUserId(user.id);
      expect(listed.find((g) => g.id === group.id)?.archivedAt).toBe(
        archived?.archivedAt,
      );
      expect((await repo.findGroupByIdForUser(group.id, user.id))?.archivedAt).toBe(
        archived?.archivedAt,
      );

      await sleep(15);
      const unarchived = await repo.setGroupArchived(group.id, user.id, false);
      expect(unarchived?.archivedAt).toBeNull();
      expect(unarchived?.updatedAt).toBe(group.updatedAt);
    });

    it('returns null for missing, soft-deleted, or cross-user Bots and Groups', async () => {
      const { repo, user, defaultBot } = await seedUser('owner');
      const other = await repo.createUserWithDefaultBot({
        email: `other-${randomUUID()}@bots.local`,
        passwordHash: await hashPassword('password123'),
        displayName: 'Other User',
      });
      const { bot: derived } = await repo.createDerivedBot({
        userId: user.id,
        name: 'Temp Bot',
        systemPrompt: 'Temporary.',
      });
      const group = await repo.createGroup({
        userId: user.id,
        name: 'Temp Group',
        memberBotIds: [defaultBot.id],
      });

      expect(await repo.setBotArchived('missing-id', user.id, true)).toBeNull();
      expect(await repo.setGroupArchived('missing-id', user.id, true)).toBeNull();

      // Cross-user isolation
      expect(await repo.setBotArchived(derived.id, other.user.id, true)).toBeNull();
      expect(await repo.setGroupArchived(group.id, other.user.id, true)).toBeNull();

      // Soft-deleted entities
      await repo.deleteBot(derived.id, user.id);
      await repo.deleteGroup(group.id, user.id);
      expect(await repo.setBotArchived(derived.id, user.id, true)).toBeNull();
      expect(await repo.setGroupArchived(group.id, user.id, true)).toBeNull();
    });
  },
);

async function expectWsErrorCode(
  promise: Promise<unknown>,
  expectedCode: string,
): Promise<WsRpcError> {
  try {
    await promise;
    expect.unreachable(`Expected WsRpcError with code ${expectedCode}`);
  } catch (err) {
    expect(err).toBeInstanceOf(WsRpcError);
    const wsErr = err as WsRpcError;
    expect(wsErr.code).toBe(expectedCode);
    return wsErr;
  }
}

describe('sessions.archive WS RPC', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('archives and unarchives a derived Bot with State-before-Broadcast and full bots.updated payload', async () => {
    const rig = await startChatRig({ disableChannelStartup: true });
    cleanups.push(() => rig.close());

    const { bot: derived } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Analyst',
      systemPrompt: 'Analyze metrics.',
    });

    const broadcasts: Array<{
      bots: BotDto[];
      persistedArchivedAt: Promise<string | null | undefined>;
    }> = [];
    const unsub = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (userId === rig.userId && frame.event === 'bots.updated') {
        const payload = frame.payload as { bots: BotDto[] };
        broadcasts.push({
          bots: payload.bots,
          persistedArchivedAt: rig.repository
            .findBotByIdForUser(derived.id, rig.userId)
            .then((b) => b?.archivedAt),
        });
      }
    });

    await sleep(15);
    const archived = await rig.first.client.ws.call('sessions.archive', {
      sessionId: derived.id,
      archived: true,
    });
    expect(archived.sessionId).toBe(derived.id);
    expect(archived.kind).toBe('bot');
    expect(typeof archived.archivedAt).toBe('string');

    expect(broadcasts).toHaveLength(1);
    // State-before-Broadcast: DB already held archivedAt when bots.updated fired
    expect(await broadcasts[0]!.persistedArchivedAt).toBe(archived.archivedAt);
    expect(broadcasts[0]!.bots.map((b) => b.id)).toEqual(
      expect.arrayContaining([rig.botId, derived.id]),
    );
    const broadcastedBot = broadcasts[0]!.bots.find((b) => b.id === derived.id);
    expect(broadcastedBot?.archivedAt).toBe(archived.archivedAt);
    expect(broadcastedBot?.updatedAt).toBe(derived.updatedAt);

    await sleep(15);
    const unarchived = await rig.first.client.ws.call('sessions.archive', {
      sessionId: derived.id,
      archived: false,
    });
    expect(unarchived).toEqual({
      sessionId: derived.id,
      kind: 'bot',
      archivedAt: null,
    });
    expect(broadcasts).toHaveLength(2);
    expect(await broadcasts[1]!.persistedArchivedAt).toBeNull();
    expect(
      broadcasts[1]!.bots.find((b) => b.id === derived.id)?.updatedAt,
    ).toBe(derived.updatedAt);
    unsub();
  });

  it('archives and unarchives a Group with State-before-Broadcast and groups.updated payload', async () => {
    const rig = await startChatRig({ disableChannelStartup: true });
    cleanups.push(() => rig.close());

    const group = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Release Crew',
      memberBotIds: [rig.botId],
    });

    const broadcasts: Array<{
      group: GroupDto;
      persistedArchivedAt: Promise<string | null | undefined>;
    }> = [];
    const unsub = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (userId === rig.userId && frame.event === 'groups.updated') {
        const payload = frame.payload as { group: GroupDto };
        broadcasts.push({
          group: payload.group,
          persistedArchivedAt: rig.repository
            .findGroupByIdForUser(group.id, rig.userId)
            .then((g) => g?.archivedAt),
        });
      }
    });

    await sleep(15);
    const archived = await rig.first.client.ws.call('sessions.archive', {
      sessionId: group.id,
      archived: true,
    });
    expect(archived.sessionId).toBe(group.id);
    expect(archived.kind).toBe('group');
    expect(typeof archived.archivedAt).toBe('string');

    expect(broadcasts).toHaveLength(1);
    expect(await broadcasts[0]!.persistedArchivedAt).toBe(archived.archivedAt);
    expect(broadcasts[0]!.group.id).toBe(group.id);
    expect(broadcasts[0]!.group.archivedAt).toBe(archived.archivedAt);
    expect(broadcasts[0]!.group.updatedAt).toBe(group.updatedAt);

    await sleep(15);
    const unarchived = await rig.first.client.ws.call('sessions.archive', {
      sessionId: group.id,
      archived: false,
    });
    expect(unarchived).toEqual({
      sessionId: group.id,
      kind: 'group',
      archivedAt: null,
    });
    expect(broadcasts).toHaveLength(2);
    expect(await broadcasts[1]!.persistedArchivedAt).toBeNull();
    expect(broadcasts[1]!.group.archivedAt).toBeNull();
    expect(broadcasts[1]!.group.updatedAt).toBe(group.updatedAt);
    unsub();
  });

  it('returns FORBIDDEN on archiving default Bot, idempotent OK on unarchiving it, NOT_FOUND for unknown/cross-user, and VALIDATION_ERROR for bad params', async () => {
    const rig = await startChatRig({ disableChannelStartup: true });
    cleanups.push(() => rig.close());

    const other = await rig.repository.createUserWithDefaultBot({
      email: `other-ws-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Other User',
    });
    const { bot: otherDerived } = await rig.repository.createDerivedBot({
      userId: other.user.id,
      name: 'Other Bot',
      systemPrompt: 'Private.',
    });
    const otherGroup = await rig.repository.createGroup({
      userId: other.user.id,
      name: 'Other Group',
      memberBotIds: [other.defaultBot.id],
    });

    const events: string[] = [];
    const unsub = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (
        userId === rig.userId &&
        (frame.event === 'bots.updated' || frame.event === 'groups.updated')
      ) {
        events.push(frame.event);
      }
    });

    await expectWsErrorCode(
      rig.first.client.ws.call('sessions.archive', {
        sessionId: rig.botId,
        archived: true,
      }),
      'FORBIDDEN',
    );
    expect(events).toHaveLength(0);

    await expectWsErrorCode(
      rig.first.client.ws.call('sessions.archive', {
        sessionId: 'unknown-session',
        archived: true,
      }),
      'NOT_FOUND',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('sessions.archive', {
        sessionId: otherDerived.id,
        archived: true,
      }),
      'NOT_FOUND',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('sessions.archive', {
        sessionId: otherGroup.id,
        archived: true,
      }),
      'NOT_FOUND',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('sessions.archive', {
        sessionId: '   ',
        archived: true,
      }),
      'VALIDATION_ERROR',
    );
    expect(events).toHaveLength(0);

    const idempotentUnarchive = await rig.first.client.ws.call(
      'sessions.archive',
      {
        sessionId: rig.botId,
        archived: false,
      },
    );
    expect(idempotentUnarchive).toEqual({
      sessionId: rig.botId,
      kind: 'bot',
      archivedAt: null,
    });
    unsub();
  });
});
