import { randomUUID } from 'node:crypto';
import type { BotDto, GroupDto } from '@bots/protocol';
import { WsRpcError } from '@bots/client-core';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { CloudSandboxManager } from '../src/execution/cloud-sandbox-manager.js';
import { ExecutionTargetRouter } from '../src/execution/execution-target-router.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import { handleListBots } from '../src/mcp/self-config-group-tools.js';
import { encryptChannelCredentials } from '../src/repositories/channel-types.js';
import { toBotDto } from '../src/repositories/mappers.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  DefaultBotProtectedError,
  type BotsRepository,
} from '../src/repositories/types.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { MachineCallCoordinator } from '../src/ws/machine-call-coordinator.js';
import { MachineRegistry } from '../src/ws/machine-registry.js';
import { waitFor } from './support/async.js';
import { settledAs, startChatRig } from './support/chat-rig.js';
import { startedTurn } from './support/controlled-inference-runner.js';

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
    maxStepsPerRun: null,
    maxSpendCents: null,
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

describe('chat.send auto-unarchive and non-interactive guards', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it('auto-unarchives an archived derived Bot and Group on interactive chat.send before broadcast and run dispatch', async () => {
    const rig = await startChatRig({ disableChannelStartup: true });
    cleanups.push(() => rig.close());

    const { bot: derived } = await rig.repository.createDerivedBot({
      userId: rig.userId, name: 'Archived Helper', systemPrompt: 'Help out.',
    });
    const group = await rig.repository.createGroup({
      userId: rig.userId, name: 'Archived Crew', memberBotIds: [rig.botId],
    });
    await rig.repository.setBotArchived(derived.id, rig.userId, true);
    await rig.repository.setGroupArchived(group.id, rig.userId, true);

    const botEvents: Array<{ event: string; persistedArchivedAt: Promise<string | null | undefined> }> = [];
    const unsubBot = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (userId === rig.userId && (frame.event === 'bots.updated' || frame.event === 'chat.run.started')) {
        botEvents.push({
          event: frame.event,
          persistedArchivedAt: rig.repository.findBotByIdForUser(derived.id, rig.userId).then((b) => b?.archivedAt),
        });
      }
    });

    const botSend = await rig.first.client.ws.call('chat.send', { sessionId: derived.id, content: 'Wake up bot' });
    const botTurn = await startedTurn(rig.runner, 0);
    botTurn.bindSession(`sdk-${derived.id}`);
    botTurn.text('Awake');
    botTurn.complete();
    await settledAs(rig, botSend.runId!, 'completed');
    unsubBot();

    expect(botEvents.map((e) => e.event)).toEqual(['bots.updated', 'chat.run.started']);
    expect(await botEvents[0]!.persistedArchivedAt).toBeNull();
    expect((await rig.repository.findBotByIdForUser(derived.id, rig.userId))?.archivedAt).toBeNull();

    // Active bot send should NOT emit a redundant bots.updated
    const activeBotUpdates: string[] = [];
    const unsubActive = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (userId === rig.userId && frame.event === 'bots.updated') activeBotUpdates.push(frame.event);
    });
    const secondSend = await rig.first.client.ws.call('chat.send', { sessionId: derived.id, content: 'Second turn' });
    const secondTurn = await startedTurn(rig.runner, 1);
    secondTurn.text('Still active');
    secondTurn.complete();
    await settledAs(rig, secondSend.runId!, 'completed');
    unsubActive();
    expect(activeBotUpdates).toHaveLength(0);

    // Archived group interactive chat.send
    const groupEvents: Array<{ event: string; persistedArchivedAt: Promise<string | null | undefined> }> = [];
    const unsubGroup = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (userId === rig.userId && (frame.event === 'groups.updated' || frame.event === 'chat.run.started')) {
        groupEvents.push({
          event: frame.event,
          persistedArchivedAt: rig.repository.findGroupByIdForUser(group.id, rig.userId).then((g) => g?.archivedAt),
        });
      }
    });

    const groupSend = await rig.first.client.ws.call('chat.send', {
      sessionId: group.id, content: 'Wake up group', mentionAll: true,
    });
    const groupTurn = await startedTurn(rig.runner, 2);
    groupTurn.bindSession(`sdk-${group.id}`);
    groupTurn.text('Group awake');
    groupTurn.complete();
    await settledAs(rig, groupSend.runId!, 'completed');
    unsubGroup();

    expect(groupEvents.map((e) => e.event)).toEqual(['groups.updated', 'chat.run.started']);
    expect(await groupEvents[0]!.persistedArchivedAt).toBeNull();
    expect((await rig.repository.findGroupByIdForUser(group.id, rig.userId))?.archivedAt).toBeNull();
  });

  it('auto-unarchives before pending enqueue when interactive chat.send arrives during an active run', async () => {
    const rig = await startChatRig({ disableChannelStartup: true });
    cleanups.push(() => rig.close());

    const { bot: derived } = await rig.repository.createDerivedBot({
      userId: rig.userId, name: 'Busy Bot', systemPrompt: 'Work hard.',
    });
    const firstSend = await rig.first.client.ws.call('chat.send', { sessionId: derived.id, content: 'Long turn' });
    const firstTurn = await startedTurn(rig.runner, 0);
    firstTurn.bindSession(`sdk-busy-${derived.id}`);
    await rig.repository.setBotArchived(derived.id, rig.userId, true);

    const events: string[] = [];
    const unsub = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (userId === rig.userId && (frame.event === 'bots.updated' || frame.event === 'chat.pending.updated')) {
        events.push(frame.event);
      }
    });

    const queued = await rig.first.client.ws.call('chat.send', { sessionId: derived.id, content: 'Follow-up' });
    expect(queued.queued).toBe(true);
    expect(events).toEqual(['bots.updated', 'chat.pending.updated']);
    expect((await rig.repository.findBotByIdForUser(derived.id, rig.userId))?.archivedAt).toBeNull();

    unsub();
    firstTurn.text('First done');
    firstTurn.complete();
    await settledAs(rig, firstSend.runId!, 'completed');
    const secondTurn = await startedTurn(rig.runner, 1);
    secondTurn.text('Follow-up done');
    secondTurn.complete();
  });

  it('does not unarchive on Routine, External Channel, AutoContinuation, deduplicated replay, or invalid attachment', async () => {
    const rig = await startChatRig({
      disableChannelStartup: true,
      channelFetchFn: async () =>
        new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        }),
    });
    cleanups.push(() => rig.close());

    const { bot: derived } = await rig.repository.createDerivedBot({
      userId: rig.userId, name: 'Quiet Bot', systemPrompt: 'Stay archived.',
    });
    const origSend = await rig.first.client.ws.call('chat.send', {
      sessionId: derived.id, content: 'Initial turn', clientMessageId: 'dedup-key-1',
    });
    const t0 = await startedTurn(rig.runner, 0);
    t0.bindSession(`sdk-quiet-${derived.id}`);
    t0.text('Initial reply');
    t0.complete();
    await settledAs(rig, origSend.runId!, 'completed');

    const archivedAt = (await rig.repository.setBotArchived(derived.id, rig.userId, true))!.archivedAt;
    const botUpdates: string[] = [];
    const completedRunIds: string[] = [];
    const unsub = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (userId !== rig.userId) return;
      if (frame.event === 'bots.updated') botUpdates.push(frame.event);
      if (frame.event === 'chat.run.completed') completedRunIds.push((frame.payload as { runId: string }).runId);
    });

    // 1. Deduplicated replay & 2. Invalid attachment error via interactive chat.send
    const replay = await rig.first.client.ws.call('chat.send', {
      sessionId: derived.id, content: 'Initial turn', clientMessageId: 'dedup-key-1',
    });
    expect(replay.deduplicated).toBe(true);
    await expectWsErrorCode(
      rig.first.client.ws.call('chat.send', {
        sessionId: derived.id, content: 'Bad attachment', attachmentIds: ['nonexistent-att'],
      }),
      'VALIDATION_ERROR',
    );
    expect((await rig.repository.findBotByIdForUser(derived.id, rig.userId))?.archivedAt).toBe(archivedAt);

    // 3. Routine run
    const routineTurn = await rig.server.orchestrator.startRoutineTurn({
      userId: rig.userId, sessionId: derived.id, content: 'Scheduled check',
      routineMeta: { routineId: 'rt-1', routineName: 'Daily', triggerKind: 'schedule', triggeredAt: new Date().toISOString() },
    });
    const t1 = await startedTurn(rig.runner, 1);
    t1.text('Routine ok');
    t1.complete();
    await routineTurn.done;
    expect((await rig.repository.findBotByIdForUser(derived.id, rig.userId))?.archivedAt).toBe(archivedAt);

    // 4. External Channel (channel-bridge) inbound Telegram message
    const channel = await rig.repository.channels.createChannel({
      userId: rig.userId, provider: 'telegram', name: 'Ops Bot',
      encryptedCredentials: encryptChannelCredentials({ botToken: 'test-token' }, rig.server.connectorEncryptionKey),
      credentialHint: 'test...oken', enabled: true,
    });
    const pairing = await rig.repository.channels.createPairingCode({
      userId: rig.userId, channelId: channel.id, targetType: 'bot', targetId: derived.id,
    });
    const nowSec = Math.floor(Date.now() / 1000);
    await rig.server.channelBridge.handleTelegramUpdate(channel.id, 'test-token', {
      update_id: 1,
      message: { message_id: 9, date: nowSec, chat: { id: 1001, type: 'private' }, from: { id: 2002, first_name: 'Owner' }, text: `/pair ${pairing.code}` },
    });
    await rig.server.channelBridge.handleTelegramUpdate(channel.id, 'test-token', {
      update_id: 2,
      message: { message_id: 10, date: nowSec, chat: { id: 1001, type: 'private' }, from: { id: 2002, first_name: 'Owner' }, text: 'Hello from Telegram' },
    });
    const t2 = await startedTurn(rig.runner, 2);
    t2.text('Channel reply');
    t2.complete();
    await waitFor(() => completedRunIds.length >= 2);
    await settledAs(rig, completedRunIds[1]!, 'completed');
    expect((await rig.repository.findBotByIdForUser(derived.id, rig.userId))?.archivedAt).toBe(archivedAt);

    // 5. AutoContinuationCoordinator
    const triggered = await rig.server.orchestrator.triggerConnectorSetupContinuation({
      userId: rig.userId, sessionId: derived.id, botId: derived.id, connectorName: 'GitHub',
    });
    expect(triggered).toBe(true);
    const t3 = await startedTurn(rig.runner, 3);
    t3.text('Continued');
    t3.complete();
    await waitFor(() => completedRunIds.length >= 3);
    await settledAs(rig, completedRunIds[2]!, 'completed');
    expect((await rig.repository.findBotByIdForUser(derived.id, rig.userId))?.archivedAt).toBe(archivedAt);
    expect(botUpdates).toHaveLength(0);
    unsub();
  });
});

describe('archived Bot server callers', () => {
  it('handleListBots exposes archivedAt as null for active Bots and ISO string for archived Bots', async () => {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: `list-bots-${randomUUID()}@bots.local`, passwordHash: 'hash', displayName: 'Caller Tester',
    });
    const { bot: derived } = await repository.createDerivedBot({
      userId: user.id, name: 'Archived Specialist', systemPrompt: 'Specialize.',
    });
    const archived = await repository.setBotArchived(derived.id, user.id, true);

    const res = await handleListBots({
      userId: user.id, currentBotId: defaultBot.id, repository, registry: new WsConnectionRegistry(),
    });
    expect(res.ok).toBe(true);
    const bots = (res.data as { bots: Array<{ id: string; archivedAt?: string | null }> }).bots;
    expect(bots.find((b) => b.id === defaultBot.id)?.archivedAt).toBeNull();
    expect(bots.find((b) => b.id === derived.id)?.archivedAt).toBe(archived!.archivedAt);
  });

  it('ExecutionTargetRouter.getStatusForUser prefers non-archived Bots in fallback order', async () => {
    const now = '2026-12-26T00:00:00.000Z';
    const makeBot = (overrides: Partial<BotDto>): BotDto => ({
      id: randomUUID(), userId: 'u-1', name: 'Bot', description: '', avatar: 'bot',
      systemPrompt: 'p', memoryNotes: '', executionEnabled: true, webSearchEnabled: true,
      targetPreference: 'auto', skillIds: [], secretIds: [], isDefault: false, archivedAt: null,
      createdAt: now, updatedAt: now, ...overrides,
    });
    let currentBots: BotDto[] = [];
    const baseRepo = new InMemoryBotsRepository();
    const repository = Object.assign(Object.create(baseRepo) as BotsRepository, {
      listBotsByUserId: async () => currentBots,
    });
    const registry = new WsConnectionRegistry();
    const machineRegistry = new MachineRegistry();
    const router = new ExecutionTargetRouter({
      repository,
      cloudSandboxManager: new CloudSandboxManager({ repository, driver: new InMemoryCloudSandboxDriver(), registry }),
      machineRegistry,
      machineCallCoordinator: new MachineCallCoordinator({ repository, machineRegistry }),
      registry,
    });

    // 1. default && !archived wins over active derived
    currentBots = [
      makeBot({ isDefault: false, targetPreference: 'prefer_desktop', archivedAt: null }),
      makeBot({ isDefault: true, targetPreference: 'cloud_only', archivedAt: null }),
    ];
    expect((await router.getStatusForUser('u-1')).status.kind).toBe('cloud_sandbox');

    // 2. first !archived wins when default is archived
    currentBots = [
      makeBot({ isDefault: true, targetPreference: 'cloud_only', archivedAt: now }),
      makeBot({ isDefault: false, targetPreference: 'cloud_only', archivedAt: now }),
      makeBot({ isDefault: false, targetPreference: 'prefer_desktop', archivedAt: null }),
    ];
    expect((await router.getStatusForUser('u-1')).status.kind).toBe('desktop_host');

    // 3. archived default wins over archived non-default when all are archived
    currentBots = [
      makeBot({ isDefault: false, targetPreference: 'prefer_desktop', archivedAt: now }),
      makeBot({ isDefault: true, targetPreference: 'cloud_only', archivedAt: now }),
    ];
    expect((await router.getStatusForUser('u-1')).status.kind).toBe('cloud_sandbox');

    // 4. bots[0] fallback when all are archived and none is default
    currentBots = [
      makeBot({ isDefault: false, targetPreference: 'prefer_desktop', archivedAt: now }),
      makeBot({ isDefault: false, targetPreference: 'cloud_only', archivedAt: now }),
    ];
    expect((await router.getStatusForUser('u-1')).status.kind).toBe('desktop_host');
  });
});
