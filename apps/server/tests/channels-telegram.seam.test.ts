import type {
  ChannelPairingCodeDto,
  ExternalChannelDto,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ChannelBridge } from '../src/channels/channel-bridge.js';
import {
  TelegramApiError,
  TelegramClient,
  computeTelegramBackoffMs,
  parseTelegramUpdate,
  splitTelegramText,
} from '../src/channels/telegram-client.js';
import type { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { encryptChannelCredentials } from '../src/repositories/channel-types.js';
import { waitFor } from './support/async.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';
import { startedTurn } from './support/controlled-inference-runner.js';
import {
  FakeTelegramServer,
  RawWsSession,
  jsonResponse,
} from './support/fake-telegram.js';

const rawSessions = new WeakMap<ChatRig, Promise<RawWsSession>>();

async function wsSession(rig: ChatRig): Promise<RawWsSession> {
  let p = rawSessions.get(rig);
  if (!p) {
    p = RawWsSession.open(rig);
    rawSessions.set(rig, p);
  }
  return p;
}

async function wsRequest<T>(
  rig: ChatRig,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  const session = await wsSession(rig);
  return session.request<T>(method, params ?? {});
}

describe('TelegramClient protocol seam', () => {
  it('validates tokens with getMe and throws typed TelegramApiError on 401/409', async () => {
    const calls: string[] = [];
    const client = new TelegramClient({
      fetchFn: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.includes('good-token/getMe')) {
          return jsonResponse({
            ok: true,
            result: {
              id: 123456,
              is_bot: true,
              first_name: 'My Bots Helper',
              username: 'my_bots_helper',
            },
          });
        }
        if (url.includes('bad-token/getMe')) {
          return jsonResponse(
            { ok: false, error_code: 401, description: 'Unauthorized' },
            401,
          );
        }
        return jsonResponse(
          {
            ok: false,
            error_code: 409,
            description: 'Conflict: terminated by other getUpdates request',
          },
          409,
        );
      },
    });

    const me = await client.getMe('good-token');
    expect(me).toEqual({
      id: 123456,
      username: 'my_bots_helper',
      firstName: 'My Bots Helper',
    });

    await expect(client.getMe('bad-token')).rejects.toMatchObject({
      name: 'TelegramApiError',
      status: 401,
      isUnauthorized: true,
      isConflict: false,
    });

    try {
      await client.getUpdates('conflict-token', { offset: 1, timeoutSec: 0 });
      expect.unreachable('Expected 409 conflict error');
    } catch (err) {
      expect(err).toBeInstanceOf(TelegramApiError);
      const tgErr = err as TelegramApiError;
      expect(tgErr.isConflict).toBe(true);
      expect(tgErr.status).toBe(409);
    }

    expect(calls).toHaveLength(3);
  });

  it('splits >4096-char UTF-8 text safely without breaking surrogate pairs', async () => {
    const emoji = '🚀';
    const text = `${emoji.repeat(1999)}X${emoji.repeat(500)}`;
    const chunks = splitTelegramText(text, 4000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4000);
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
          chunk,
        ),
      ).toBe(false);
    }
    expect(chunks.join('')).toBe(text);

    const sentTexts: Array<{
      text: string;
      replyTo?: number;
      hasMarkup: boolean;
    }> = [];
    let nextMsgId = 100;
    const client = new TelegramClient({
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          text: string;
          reply_to_message_id?: number;
          reply_markup?: unknown;
        };
        sentTexts.push({
          text: body.text,
          replyTo: body.reply_to_message_id,
          hasMarkup: body.reply_markup !== undefined,
        });
        return jsonResponse({ ok: true, result: { message_id: nextMsgId++ } });
      },
    });

    const sent = await client.sendMessage('tok', {
      chatId: '42',
      text,
      replyToMessageId: '7',
      replyMarkup: { inline_keyboard: [] },
    });
    expect(sent).toHaveLength(chunks.length);
    expect(sentTexts[0]?.replyTo).toBe(7);
    expect(sentTexts[0]?.hasMarkup).toBe(false);
    expect(sentTexts.at(-1)?.hasMarkup).toBe(true);
    expect(sentTexts.at(-1)?.replyTo).toBeUndefined();
  });

  it('defensively parses valid, group reply-to-bot, callback_query, and malformed updates', () => {
    expect(parseTelegramUpdate(null)).toBeNull();
    expect(parseTelegramUpdate({ not_an_update: true })).toBeNull();
    expect(parseTelegramUpdate({ update_id: 1, channel_post: {} })).toEqual({
      kind: 'ignored',
      updateId: 1,
    });
    expect(
      parseTelegramUpdate({
        update_id: 2,
        message: {
          message_id: 15,
          chat: { id: -100123, type: 'supergroup', title: 'Team' },
          from: { id: 999, username: 'alice' },
          text: 'hello bot',
          reply_to_message: {
            message_id: 10,
            from: { id: 777, is_bot: true },
          },
        },
      }),
    ).toMatchObject({
      kind: 'message',
      updateId: 2,
      chatId: '-100123',
      chatType: 'group',
      chatTitle: 'Team',
      senderId: '999',
      messageId: '15',
      text: 'hello bot',
      replyToBotId: 777,
    });
    expect(computeTelegramBackoffMs(0, 100, 1000)).toBe(100);
    expect(computeTelegramBackoffMs(3, 100, 1000)).toBe(800);
    expect(computeTelegramBackoffMs(5, 100, 1000)).toBe(1000);
    expect(computeTelegramBackoffMs(1, 100, 1000, 2)).toBe(2000);
  });
});

describe('Telegram full-stack runtime & WS seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function startRig(
    tg: FakeTelegramServer,
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<ChatRig> {
    const rig = await startChatRig({
      channelFetchFn: tg.fetchFn,
      telegramPollTimeoutSec: 0,
      telegramBackoffBaseMs: 20,
      envOverrides,
    });
    closers.push(async () => {
      const p = rawSessions.get(rig);
      if (p) {
        (await p).close();
      }
      await rig.close();
    });
    return rig;
  }

  it('creates, tests, toggles, deletes channels with two-phase teardown and zero overlapping polls', async () => {
    const tg = new FakeTelegramServer();
    const rig = await startRig(tg);

    // 401 token test returns ok: false
    const badTest = await wsRequest<{ ok: boolean; error?: string }>(
      rig,
      'channels.test',
      { provider: 'telegram', botToken: 'bad-token' },
    );
    expect(badTest.ok).toBe(false);

    // Create rejects invalid token
    await expect(
      wsRequest(rig, 'channels.create', {
        provider: 'telegram',
        name: 'Bad Bot',
        botToken: 'bad-token',
      }),
    ).rejects.toThrow();

    // Create valid channel
    const created = await wsRequest<{ channel: ExternalChannelDto }>(
      rig,
      'channels.create',
      {
        provider: 'telegram',
        name: 'My Telegram',
        botToken: tg.validToken,
      },
    );
    expect(created.channel.credentialHint).toBe('@bots_test_bot');
    expect(created.channel.enabled).toBe(true);

    await waitFor(() => tg.pollCalls >= 1);

    // Rapid toggle off/on/off should never overlap getUpdates
    await wsRequest(rig, 'channels.update', {
      channelId: created.channel.id,
      enabled: false,
    });
    expect(rig.server.channelManager.isActive(created.channel.id)).toBe(false);

    await wsRequest(rig, 'channels.update', {
      channelId: created.channel.id,
      enabled: true,
    });
    await waitFor(() => rig.server.channelManager.isActive(created.channel.id));
    expect(tg.maxConcurrentPolls).toBe(1);

    await wsRequest(rig, 'channels.delete', {
      channelId: created.channel.id,
    });
    expect(rig.server.channelManager.isActive(created.channel.id)).toBe(false);
    expect(tg.maxConcurrentPolls).toBe(1);

    const listed = await wsRequest<{ channels: ExternalChannelDto[] }>(
      rig,
      'channels.list',
    );
    expect(listed.channels).toHaveLength(0);
  });

  it('handles 409 conflict error state, 5xx backoff, and malformed updates without crashing', async () => {
    const tg = new FakeTelegramServer();
    const rig = await startRig(tg);

    const created = await wsRequest<{ channel: ExternalChannelDto }>(
      rig,
      'channels.create',
      {
        provider: 'telegram',
        name: 'Conflict Bot',
        botToken: tg.validToken,
      },
    );

    tg.nextPollError = {
      status: 409,
      code: 409,
      description: 'Conflict: terminated by other getUpdates request',
    };
    await waitFor(async () => {
      const rec = await rig.repository.channels.findChannelById(
        created.channel.id,
      );
      return rec?.status === 'error' && (rec.lastError ?? '').includes('409');
    });

    // Recover & process malformed + ignored + valid update cleanly
    tg.nextPollError = {
      status: 502,
      code: 502,
      description: 'Bad Gateway',
    };
    tg.updatesQueue.push(
      null,
      { update_id: 10, channel_post: { text: 'ignored' } },
    );

    await waitFor(async () => {
      const rec = await rig.repository.channels.findChannelById(
        created.channel.id,
      );
      return rec?.status === 'connected' && rec.cursor === 10;
    });
  });

  it('pairs DM & group, rejects unbound/strangers, prevents message_id aliasing, and routes queued runs via onRunClaimed', async () => {
    const tg = new FakeTelegramServer();
    const rig = await startRig(tg, {
      PUBLIC_BASE_URL: 'https://bots.example.com',
    });

    const { channel } = await wsRequest<{ channel: ExternalChannelDto }>(
      rig,
      'channels.create',
      {
        provider: 'telegram',
        name: 'Pair Bot',
        botToken: tg.validToken,
      },
    );
    await waitFor(() => rig.server.channelManager.isActive(channel.id));

    // Unbound chat gets pairing hint
    tg.updatesQueue.push({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: 1001, type: 'private' },
        from: { id: 5001 },
        text: 'hello unbound',
      },
    });
    await waitFor(() =>
      tg.sentMessages.some(
        (m) => m.chatId === '1001' && m.text.includes('/pair'),
      ),
    );

    // Create pairing codes for two chats targeting the SAME bot
    const pairA = await wsRequest<{ pairing: ChannelPairingCodeDto }>(
      rig,
      'channels.pairing.create',
      {
        channelId: channel.id,
        targetType: 'bot',
        targetId: rig.botId,
      },
    );
    const pairB = await wsRequest<{ pairing: ChannelPairingCodeDto }>(
      rig,
      'channels.pairing.create',
      {
        channelId: channel.id,
        targetType: 'bot',
        targetId: rig.botId,
      },
    );

    // /pair@OtherBot & unrelated chatter in unbound group are ignored; @mention hints.
    tg.updatesQueue.push(
      { update_id: 2, message: { message_id: 1, chat: { id: -2002, type: 'supergroup', title: 'Ops' }, from: { id: 5001 }, text: `/pair@OtherBot ${pairB.pairing.code}` } },
      { update_id: 3, message: { message_id: 2, chat: { id: -2002, type: 'supergroup', title: 'Ops' }, from: { id: 5001 }, text: 'unrelated chatter in unbound group' } },
    );
    await waitFor(async () => ((await rig.repository.channels.findChannelById(channel.id))?.cursor ?? 0) >= 3);
    expect(tg.sentMessages.some((m) => m.chatId === '-2002')).toBe(false);
    expect(await rig.repository.channels.listBindingsByChannelId(channel.id)).toHaveLength(0);

    tg.updatesQueue.push({ update_id: 4, message: { message_id: 3, chat: { id: -2002, type: 'supergroup', title: 'Ops' }, from: { id: 5001 }, text: `@${tg.botUsername} hello` } });
    await waitFor(() => tg.sentMessages.some((m) => m.chatId === '-2002' && m.text.includes('/pair')));

    // Pair DM chat 1001 and Group chat -2002 (same owner 5001; pairB still unconsumed)
    tg.updatesQueue.push(
      {
        update_id: 5,
        message: {
          message_id: 2,
          chat: { id: 1001, type: 'private' },
          from: { id: 5001 },
          text: `/pair ${pairA.pairing.code}`,
        },
      },
      {
        update_id: 6,
        message: {
          message_id: 4,
          chat: { id: -2002, type: 'supergroup', title: 'Ops' },
          from: { id: 5001 },
          text: `@${tg.botUsername} /pair ${pairB.pairing.code}`,
        },
      },
    );
    await waitFor(async () => {
      const bindings = await rig.repository.channels.listBindingsByChannelId(
        channel.id,
      );
      return bindings.length === 2;
    });

    // Stranger in group rejected
    tg.updatesQueue.push({
      update_id: 7,
      message: {
        message_id: 50,
        chat: { id: -2002, type: 'supergroup', title: 'Ops' },
        from: { id: 9999 },
        text: `@${tg.botUsername} hijack`,
      },
    });
    await waitFor(() =>
      tg.sentMessages.some(
        (m) => m.chatId === '-2002' && m.text.includes('Only the paired owner'),
      ),
    );
    expect(rig.runner.turns).toHaveLength(0);

    // Unmentioned group message silently ignored
    tg.updatesQueue.push({
      update_id: 8,
      message: {
        message_id: 51,
        chat: { id: -2002, type: 'supergroup', title: 'Ops' },
        from: { id: 5001 },
        text: 'just chatting among humans',
      },
    });
    await waitFor(async () => {
      const rec = await rig.repository.channels.findChannelById(channel.id);
      return (rec?.cursor ?? 0) >= 8;
    });
    expect(rig.runner.turns).toHaveLength(0);

    // Both chats send identical message_id=77 back-to-back!
    // Chat 1001 starts Turn 1; Chat -2002 queues Turn 2 via @mention.
    // Neither aliases by message_id, and each reply routes to its own chat!
    tg.updatesQueue.push(
      {
        update_id: 9,
        message: {
          message_id: 77,
          chat: { id: 1001, type: 'private' },
          from: { id: 5001 },
          text: 'from DM',
        },
      },
      {
        update_id: 10,
        message: {
          message_id: 77,
          chat: { id: -2002, type: 'supergroup', title: 'Ops' },
          from: { id: 5001 },
          text: `@${tg.botUsername} from Group`,
        },
      },
    );

    const turn1 = await startedTurn(rig.runner, 0);
    await waitFor(() =>
      tg.sentMessages.some(
        (m) => m.chatId === '-2002' && m.text.includes('Queued'),
      ),
    );

    // A 3rd rapid message gets busy notice WITHOUT overwriting the queued group turn
    tg.updatesQueue.push({
      update_id: 11,
      message: {
        message_id: 78,
        chat: { id: 1001, type: 'private' },
        from: { id: 5001 },
        text: 'third busy msg',
      },
    });
    await waitFor(() =>
      tg.sentMessages.some(
        (m) => m.chatId === '1001' && m.text.includes('Still busy'),
      ),
    );

    // Complete Turn 1 -> DM 1001 gets Reply 1, Group -2002 starts Turn 2
    turn1.bindSession('sdk-sess-1');
    turn1.text('Reply to DM');
    turn1.complete();
    const turn2 = await startedTurn(rig.runner, 1);
    await waitFor(() =>
      tg.sentMessages.some(
        (m) => m.chatId === '1001' && m.text === 'Reply to DM',
      ),
    );

    // Complete Turn 2 with empty text -> Group -2002 gets fallback notice with PUBLIC_BASE_URL
    turn2.bindSession('sdk-sess-1');
    turn2.complete();
    await waitFor(() =>
      tg.sentMessages.some(
        (m) =>
          m.chatId === '-2002' &&
          m.text.includes('https://bots.example.com'),
      ),
    );
  });

  it('delivers group relay, routine proactive output, respects notifyProactive, delivers with zero WS clients, and cascades on delete', async () => {
    const tg = new FakeTelegramServer();
    const rig = await startRig(tg);

    const bot2 = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Reviewer',
      systemPrompt: 'Review things.',
    });
    const group = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Design Room',
      memberBotIds: [rig.botId, bot2.bot.id],
    });

    const { channel } = await wsRequest<{ channel: ExternalChannelDto }>(
      rig,
      'channels.create',
      {
        provider: 'telegram',
        name: 'Relay Bot',
        botToken: tg.validToken,
      },
    );
    const pair = await wsRequest<{ pairing: ChannelPairingCodeDto }>(
      rig,
      'channels.pairing.create',
      {
        channelId: channel.id,
        targetType: 'group',
        targetId: group.id,
        notifyProactive: false,
      },
    );
    tg.updatesQueue.push({
      update_id: 1,
      message: {
        message_id: 1,
        chat: { id: -3003, type: 'supergroup', title: 'Design' },
        from: { id: 5001 },
        text: `@${tg.botUsername} /pair ${pair.pairing.code}`,
      },
    });
    await waitFor(async () => {
      const bindings = await rig.repository.channels.listBindingsByChannelId(
        channel.id,
      );
      return bindings.length === 1;
    });
    const binding = (
      await rig.repository.channels.listBindingsByChannelId(channel.id)
    )[0]!;

    // Close both WebSocket clients so zero WS clients are connected!
    (await wsSession(rig)).close();
    rig.first.client.dispose();
    await waitFor(
      () => rig.server.registry.getConnectionCountForUser(rig.userId) === 0,
    );

    // 1. Web-originated turn is suppressed when notifyProactive === false
    let webTurnCompleted = false;
    const unsubWeb = rig.server.registry.subscribeUserEvents((_u, frame) => {
      if (
        frame.event === 'chat.run.completed' &&
        (frame.payload as { sessionId?: string }).sessionId === group.id
      ) {
        webTurnCompleted = true;
      }
    });
    await rig.server.orchestrator.startChatTurn({
      userId: rig.userId,
      sessionId: group.id,
      content: 'web msg',
      mentionBotIds: [rig.botId],
    });
    const webTurn = await startedTurn(rig.runner, 0);
    webTurn.bindSession('sdk-grp-1');
    webTurn.text('web secret reply');
    webTurn.complete();
    await waitFor(() => webTurnCompleted);
    unsubWeb();
    await new Promise((r) => setTimeout(r, 40));
    expect(
      tg.sentMessages.some((m) => m.text.includes('web secret reply')),
    ).toBe(false);

    // 2. Routine-triggered turn & notice deliver even when notifyProactive === false
    await rig.server.orchestrator.startChatTurn({
      userId: rig.userId,
      sessionId: group.id,
      content: 'daily digest',
      mentionBotIds: [rig.botId],
      routineMeta: {
        routineId: 'rt-1',
        routineName: 'Daily',
        triggerKind: 'schedule',
        triggeredAt: new Date().toISOString(),
      },
    });
    const routineTurn = await startedTurn(rig.runner, 1);
    routineTurn.bindSession('sdk-grp-1');
    routineTurn.text('Digest output');
    routineTurn.complete();
    await waitFor(() =>
      tg.sentMessages.some(
        (m) => m.chatId === '-3003' && m.text.includes('Digest output'),
      ),
    );

    rig.server.registry.broadcastToUser(rig.userId, 'routines.notice.posted', {
      sessionId: group.id,
      routineId: 'rt-1',
      message: {
        id: 'notice-1',
        role: 'assistant',
        content: 'Routine auto-paused after 3 failures.',
        createdAt: new Date().toISOString(),
      },
    });
    await waitFor(() =>
      tg.sentMessages.some((m) =>
        m.text.includes('Routine auto-paused after 3 failures.'),
      ),
    );

    // 3. Relay step prefix forwarding
    rig.server.registry.broadcastToUser(rig.userId, 'chat.relay.step', {
      sessionId: group.id,
      runId: 'relay-run-1',
      nextBotId: rig.botId,
      completedMessage: {
        id: 'msg-r1',
        role: 'assistant',
        senderBotId: bot2.bot.id,
        content: 'LGTM from reviewer',
        createdAt: new Date().toISOString(),
      },
    });
    // Enable proactive delivery and confirm relay step forwards with [BotName]
    await rig.repository.channels.updateBindingProactive(
      binding.id,
      rig.userId,
      true,
    );
    rig.server.registry.broadcastToUser(rig.userId, 'chat.relay.step', {
      sessionId: group.id,
      runId: 'relay-run-2',
      nextBotId: rig.botId,
      completedMessage: {
        id: 'msg-r2',
        role: 'assistant',
        senderBotId: bot2.bot.id,
        content: 'LGTM proactive',
        createdAt: new Date().toISOString(),
      },
    });
    await waitFor(() =>
      tg.sentMessages.some(
        (m) =>
          m.chatId === '-3003' && m.text.includes('[Reviewer]\nLGTM proactive'),
      ),
    );

    // 4. Reconnect WS and verify Group deletion cascade broadcasts channels.updated
    const dev2 = await RawWsSession.open(rig);
    try {
      await dev2.request('groups.delete', { groupId: group.id });
      await waitFor(() =>
        dev2.events.some(
          (e) =>
            e.event === 'channels.updated' &&
            Array.isArray(
              (e.payload as { channels?: ExternalChannelDto[] }).channels,
            ) &&
            (e.payload as { channels: ExternalChannelDto[] }).channels[0]
              ?.bindings.length === 0,
        ),
      );
    } finally {
      dev2.close();
    }
  });

  it('does not advance durable cursor on unexpected internal error', async () => {
    const tg = new FakeTelegramServer();
    const rig = await startRig(tg, { CHANNELS_ENABLED: 'false' });
    const enc = encryptChannelCredentials(
      { botToken: tg.validToken },
      rig.server.connectorEncryptionKey,
    );
    const created = await rig.repository.channels.createChannel({
      userId: rig.userId,
      provider: 'telegram',
      name: 'Cursor Bot',
      encryptedCredentials: enc,
      credentialHint: '@bots_test_bot',
    });
    const pair = await rig.repository.channels.createPairingCode({
      userId: rig.userId,
      channelId: created.id,
      targetType: 'bot',
      targetId: rig.botId,
    });
    await rig.repository.channels.consumePairingCodeAndUpsertBinding({
      channelId: created.id,
      code: pair.code,
      externalChatId: '4004',
      externalChatType: 'dm',
      senderId: '5001',
    });

    const failingOrchestrator = {
      startChatTurn: async () => {
        throw new Error('transient DB hiccup');
      },
    } as Pick<SessionOrchestrator, 'startChatTurn'> as SessionOrchestrator;

    const bridge = new ChannelBridge({
      repository: rig.repository,
      registry: rig.server.registry,
      orchestrator: failingOrchestrator,
      encryptionKey: rig.server.connectorEncryptionKey,
      telegramClient: new TelegramClient({ fetchFn: tg.fetchFn }),
    });

    const res = await bridge.handleTelegramUpdate(
      created.id,
      tg.validToken,
      {
        update_id: 99,
        message: {
          message_id: 1,
          chat: { id: 4004, type: 'private' },
          from: { id: 5001 },
          text: 'boom',
        },
      },
      { id: tg.botId, username: tg.botUsername, firstName: tg.botFirstName },
    );
    expect(res.advanceCursor).toBe(false);
  });
});
