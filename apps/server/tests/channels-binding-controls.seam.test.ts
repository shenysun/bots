import type { ChannelPairingCodeDto, ExternalChannelDto } from '@bots/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelApprovals } from '../src/channels/channel-approvals.js';
import { ChannelBridge } from '../src/channels/channel-bridge.js';
import {
  ChannelDeliveryError,
  ChannelOutboundQueue,
  deliverChannelText,
  deliverChannelTextOrThrow,
} from '../src/channels/channel-delivery.js';
import { TelegramClient } from '../src/channels/telegram-client.js';
import { deriveConnectorEncryptionKey } from '../src/connectors/crypto.js';
import {
  InvalidTurnOverrideError,
  type SessionOrchestrator,
} from '../src/orchestrator/session-orchestrator.js';
import { encryptChannelCredentials } from '../src/repositories/channel-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { waitFor } from './support/async.js';
import { startChatRig } from './support/chat-rig.js';
import { startedTurn } from './support/controlled-inference-runner.js';
import {
  FakeTelegramServer,
  RawWsSession,
  jsonResponse,
} from './support/fake-telegram.js';

const CHAT = '1001';
const GROUP = '-2002';

function privateUpdate(id: number, text: string, chatId = CHAT, from = 9001) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: from, is_bot: false },
      chat: { id: Number(chatId), type: Number(chatId) < 0 ? 'group' : 'private' },
      text,
    },
  };
}

describe('Channel Binding controls: inbound-only & Desktop Host pin (runtime)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setup() {
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      channelFetchFn: telegram.fetchFn,
      disableChannelStartup: true,
    });
    const session = await RawWsSession.open(rig);
    cleanups.push(async () => {
      session.close();
      await rig.close();
    });
    const { channel } = await session.request<{ channel: ExternalChannelDto }>(
      'channels.create',
      {
        provider: 'telegram',
        name: 'Controls',
        botToken: telegram.validToken,
        enabled: true,
      },
    );
    const pair = async (
      chatId: string,
      updateId: number,
      inboundOnly: boolean,
      notifyProactive = true,
    ) => {
      const { pairing } = await session.request<{
        pairing: ChannelPairingCodeDto;
      }>('channels.pairing.create', {
        channelId: channel.id,
        targetType: 'bot',
        targetId: rig.botId,
        notifyProactive,
        inboundOnly,
      });
      await rig.server.channelBridge.handleTelegramUpdate(
        channel.id,
        telegram.validToken,
        privateUpdate(updateId, `/pair ${pairing.code}`, chatId),
      );
      return (await rig.server.repository.channels.findBindingByChannelChat(
        channel.id,
        chatId,
      ))!;
    };
    const emitApproval = (approvalId: string) =>
      rig.server.registry.broadcastToUser(
        rig.userId,
        'chat.tool.approval.requested',
        {
          sessionId: rig.sessionId,
          runId: `run-${approvalId}`,
          toolCallId: `tc-${approvalId}`,
          approvalId,
          category: 'shell',
          machineId: 'm1',
          machineLabel: 'Work Mac',
          toolName: 'bash',
          summary: 'ls',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      );
    const update = (bindingId: string, patch: Record<string, unknown>) =>
      session.request('channels.bindings.update', { bindingId, ...patch });
    return { rig, telegram, channel, pair, emitApproval, update };
  }

  it('suppresses the /pair confirmation, inbound replies, run output, and notices for an inbound-only binding', async () => {
    const { rig, telegram, channel, pair, update } = await setup();
    const binding = await pair(CHAT, 1, true);
    expect(binding.inboundOnly).toBe(true);
    expect(telegram.sentMessages).toHaveLength(0);

    const bridge = rig.server.channelBridge;
    await bridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      privateUpdate(2, 'hello'),
    );
    const turn = await startedTurn(rig.runner, 0);
    // busy -> queued -> busy notices must also be silent
    await bridge.handleTelegramUpdate(channel.id, telegram.validToken, privateUpdate(3, 'second'));
    await bridge.handleTelegramUpdate(channel.id, telegram.validToken, privateUpdate(4, 'third'));
    turn.bindSession('sdk-1');
    turn.text('reply text');
    turn.complete();
    await startedTurn(rig.runner, 1);
    rig.server.registry.broadcastToUser(rig.userId, 'routines.notice.posted', {
      sessionId: rig.sessionId,
      routineId: 'r1',
      message: { id: 'n1', createdAt: new Date().toISOString(), role: 'assistant', content: 'routine notice' },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(telegram.sentMessages).toHaveLength(0);

    // Toggling off restores outbound, preserving notifyProactive.
    await update(binding.id, { inboundOnly: false });
    const restored = await rig.server.repository.channels.findBindingByChannelChat(channel.id, CHAT);
    expect(restored).toMatchObject({ inboundOnly: false, notifyProactive: true });
  });

  it('drops non-owner group mention warnings for inbound-only bindings but keeps owner-only triggering', async () => {
    const { rig, telegram, channel, pair } = await setup();
    await pair(GROUP, 1, true);
    await rig.server.channelBridge.handleTelegramUpdate(
      channel.id,
      telegram.validToken,
      privateUpdate(2, `@${telegram.botUsername} hi`, GROUP, 4242),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(telegram.sentMessages).toHaveLength(0);
    expect(rig.runner.turns).toHaveLength(0);
  });

  it('routes approvals only to Web/Attention for inbound-only bindings and ignores stale callbacks', async () => {
    const { rig, telegram, channel, pair, emitApproval } = await setup();
    await pair(CHAT, 1, true);
    telegram.sentMessages = [];
    emitApproval('ap-inbound');
    await new Promise((r) => setTimeout(r, 50));
    expect(telegram.sentMessages).toHaveLength(0);

    await rig.server.channelBridge.handleTelegramUpdate(channel.id, telegram.validToken, {
      update_id: 9,
      callback_query: {
        id: 'cb-stale',
        from: { id: 9001, is_bot: false },
        data: 'ap:o:ap-inbound',
        message: { message_id: 5, chat: { id: 1001, type: 'private' } },
      },
    });
    expect(telegram.callbackAnswers).toHaveLength(0);
    expect(telegram.editedMessages).toHaveLength(0);
  });

  it('revokes live approval deliveries in memory (no editMessageText) when toggled to inbound-only', async () => {
    const { rig, telegram, pair, emitApproval, update } = await setup();
    const binding = await pair(CHAT, 1, false);
    telegram.sentMessages = [];
    emitApproval('ap-live');
    await waitFor(() => telegram.sentMessages.length === 1);

    await update(binding.id, { inboundOnly: true });
    await waitFor(
      () => (
          rig.server.channelBridge.getApprovalHook() as ChannelApprovals
        ).getTracked('ap-live')?.deliveries.size === 0,
    );
    rig.server.registry.broadcastToUser(rig.userId, 'chat.tool.approval.resolved', {
      sessionId: rig.sessionId,
      runId: 'run-ap-live',
      toolCallId: 'tc-ap-live',
      approvalId: 'ap-live',
      outcome: 'allow_once',
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(telegram.editedMessages).toHaveLength(0);
  });

  it('enforces inboundOnly again inside the outbound queue so a mid-queue toggle cannot leak', async () => {
    const repository = new InMemoryBotsRepository();
    const { user } = await repository.createUserWithDefaultBot({
      email: 'q@example.com',
      passwordHash: 'h',
      displayName: 'Q',
    });
    const key = deriveConnectorEncryptionKey('binding-controls-test-secret-key-1');
    const channel = await repository.channels.createChannel({
      userId: user.id,
      provider: 'telegram',
      name: 'C',
      encryptedCredentials: encryptChannelCredentials({ botToken: 'tok-1' }, key),
      credentialHint: 'x',
      enabled: true,
    });
    const { botId } = { botId: (await repository.listBotsByUserId(user.id))[0]!.id };
    const { code } = await repository.channels.createPairingCode({
      userId: user.id,
      channelId: channel.id,
      targetType: 'bot',
      targetId: botId,
      notifyProactive: true,
      inboundOnly: false,
    } as never);
    const binding = await repository.channels.consumePairingCodeAndUpsertBinding({
      channelId: channel.id,
      code,
      externalChatId: CHAT,
      externalChatType: 'dm',
      senderId: '9001',
    });
    const fetchFn = vi.fn(async () => jsonResponse({ ok: true, result: { message_id: 1 } }));
    const deps = {
      repository,
      encryptionKey: key,
      telegramClient: new TelegramClient({ fetchFn: fetchFn as unknown as typeof fetch }),
    };
    const queue = new ChannelOutboundQueue();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const blocker = queue.enqueue(channel.id, CHAT, () => gate);
    const lossy = deliverChannelText(queue, deps, channel.id, CHAT, 'queued text');
    const strict = deliverChannelTextOrThrow(queue, deps, channel.id, CHAT, 'strict');
    await repository.channels.updateBinding(binding.id, user.id, { inboundOnly: true });
    release();
    await blocker;
    await lossy;
    await expect(strict).rejects.toSatisfy(
      (e: unknown) => e instanceof ChannelDeliveryError && e.code === 'binding_inbound_only',
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('passes a strict prefer_desktop override for pinned bindings and advances the cursor on InvalidTurnOverrideError', async () => {
    const repository = new InMemoryBotsRepository();
    const { user } = await repository.createUserWithDefaultBot({
      email: 'p@example.com',
      passwordHash: 'h',
      displayName: 'P',
    });
    const key = deriveConnectorEncryptionKey('binding-controls-test-secret-key-2');
    const channel = await repository.channels.createChannel({
      userId: user.id,
      provider: 'telegram',
      name: 'C',
      encryptedCredentials: encryptChannelCredentials({ botToken: 'tok-2' }, key),
      credentialHint: 'x',
      enabled: true,
    });
    const botId = (await repository.listBotsByUserId(user.id))[0]!.id;
    const { code } = await repository.channels.createPairingCode({
      userId: user.id,
      channelId: channel.id,
      targetType: 'bot',
      targetId: botId,
      notifyProactive: false,
      inboundOnly: false,
    } as never);
    const binding = await repository.channels.consumePairingCodeAndUpsertBinding({
      channelId: channel.id,
      code,
      externalChatId: CHAT,
      externalChatType: 'dm',
      senderId: '9001',
    });
    await repository.channels.updateBinding(binding.id, user.id, { preferredMachineId: 'mac-work' });
    const startChatTurn = vi
      .fn()
      .mockResolvedValueOnce({ queued: false })
      .mockRejectedValueOnce(new InvalidTurnOverrideError('gone'));
    const sends: unknown[] = [];
    const bridge = new ChannelBridge({
      repository,
      registry: new WsConnectionRegistry(),
      orchestrator: { startChatTurn } as unknown as SessionOrchestrator,
      encryptionKey: key,
      telegramClient: new TelegramClient({
        fetchFn: (async (_u: unknown, init?: { body?: unknown }) => {
          sends.push(init?.body);
          return jsonResponse({ ok: true, result: { message_id: 1 } });
        }) as unknown as typeof fetch,
      }),
    });
    const first = await bridge.handleTelegramUpdate(channel.id, 'tok-2', privateUpdate(1, 'run it'));
    expect(first.advanceCursor).toBe(true);
    expect(startChatTurn.mock.calls[0]![0].turnOverrides).toEqual({
      target: { targetPreference: 'prefer_desktop', preferredMachineId: 'mac-work' },
    });
    const second = await bridge.handleTelegramUpdate(channel.id, 'tok-2', privateUpdate(2, 'again'));
    expect(second.advanceCursor).toBe(true);
    await waitFor(() => sends.length === 1);

    // Inbound-only suppresses the invalid-override reply but still advances.
    await repository.channels.updateBinding(binding.id, user.id, { inboundOnly: true });
    startChatTurn.mockRejectedValueOnce(new InvalidTurnOverrideError('gone'));
    const third = await bridge.handleTelegramUpdate(channel.id, 'tok-2', privateUpdate(3, 'x'));
    expect(third.advanceCursor).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(sends).toHaveLength(1);
  });
});
