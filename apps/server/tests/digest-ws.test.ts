import type {
  ChannelBindingDto,
  DigestSettingsDto,
  ExternalChannelDto,
  RoutineDigestDto,
} from '@bots/protocol';
import { WsRpcError } from '@bots/client-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { encryptChannelCredentials } from '../src/repositories/channel-types.js';
import { toDigestSettingsDto } from '../src/repositories/digest-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { DigestScheduler } from '../src/routines/digest-scheduler.js';
import { waitFor } from './support/async.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';
import { FakeTelegramServer, jsonResponse } from './support/fake-telegram.js';

async function seedBinding(
  rig: ChatRig,
  opts: {
    botToken: string;
    targetType?: 'bot' | 'group';
    targetId?: string;
    chatType?: 'dm' | 'group';
    chatId?: string;
    enabled?: boolean;
    userId?: string;
    inboundOnly?: boolean;
  },
): Promise<{ channel: ExternalChannelDto; binding: ChannelBindingDto }> {
  const userId = opts.userId ?? rig.userId;
  const channel = await rig.repository.channels.createChannel({
    userId,
    provider: 'telegram',
    name: 'Morning Telegram',
    encryptedCredentials: encryptChannelCredentials(
      { botToken: opts.botToken },
      rig.server.connectorEncryptionKey,
    ),
    credentialHint: '@bots_test_bot',
    enabled: opts.enabled ?? true,
  });
  const pairing = await rig.repository.channels.createPairingCode({
    userId,
    channelId: channel.id,
    targetType: opts.targetType ?? 'bot',
    targetId: opts.targetId ?? rig.botId,
    inboundOnly: opts.inboundOnly,
  });
  const binding = await rig.repository.channels.consumePairingCodeAndUpsertBinding({
    channelId: channel.id,
    code: pairing.code,
    externalChatId: opts.chatId ?? 'dm-chat-101',
    externalChatType: opts.chatType ?? 'dm',
    externalChatTitle: opts.chatType === 'group' ? 'Team Chat' : 'DM',
    senderId: 'tg-owner-1',
  });
  return { channel, binding };
}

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

function collectDigestEvents(rig: ChatRig): {
  events: DigestSettingsDto[];
  unsub: () => void;
} {
  const events: DigestSettingsDto[] = [];
  const unsub = rig.server.registry.subscribeUserEvents((userId, frame) => {
    if (userId === rig.userId && frame.event === 'digest.settings.updated') {
      events.push((frame.payload as { settings: DigestSettingsDto }).settings);
    }
  });
  return { events, unsub };
}

function expectClearedBroadcast(events: DigestSettingsDto[]): void {
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    enabled: false,
    channelBindingId: null,
    nextDeliveryAt: null,
  });
}

describe('Routine Digest WS handlers & server lifecycle', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('returns default digest settings and exposes schedulerEnabled=false when CHANNELS_ENABLED=false', async () => {
    const rig = await startChatRig({ disableChannelStartup: true });
    cleanups.push(() => rig.close());

    const defaults = await rig.first.client.ws.call('digest.settings.get', {});
    expect(defaults).toEqual<DigestSettingsDto>({
      enabled: false,
      schedulerEnabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: null,
      nextDeliveryAt: null,
      lastDeliveredAt: null,
      lastError: null,
    });

    const disabledRig = await startChatRig({
      disableChannelStartup: true,
      envOverrides: { CHANNELS_ENABLED: 'false' },
    });
    cleanups.push(() => disabledRig.close());

    const disabledSettings = await disabledRig.first.client.ws.call('digest.settings.get', {});
    expect(disabledSettings.schedulerEnabled).toBe(false);
    expect(disabledSettings.enabled).toBe(false);
  });

  it('computes activity.digest over requested or configured lookback window with live openAttention', async () => {
    const now = Date.parse('2026-03-10T08:00:00.000Z');
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      disableChannelStartup: true,
      channelFetchFn: telegram.fetchFn,
      digestNowMs: () => now,
    });
    cleanups.push(() => rig.close());

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Overnight Summary',
      prompt: 'Summarize overnight metrics',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_ws01' },
      webhookTokenHash: 'a'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    // Run 3h ago (inside 12h & 24h) and run 18h ago (inside 24h only)
    await rig.repository.recordRoutineRun({
      routineId: routine.id,
      userId: rig.userId,
      triggerKind: 'schedule',
      countedTowardQuota: true,
      status: 'succeeded',
      summary: 'All 4 checks green',
      triggeredAt: new Date(now - 3 * 3_600_000),
      finishedAt: new Date(now - 3 * 3_600_000 + 2_000),
      durationMs: 2_000,
    });
    await rig.repository.recordRoutineRun({
      routineId: routine.id,
      userId: rig.userId,
      triggerKind: 'schedule',
      countedTowardQuota: true,
      status: 'failed',
      errorMessage: 'Upstream API timeout',
      triggeredAt: new Date(now - 18 * 3_600_000),
      finishedAt: new Date(now - 18 * 3_600_000 + 1_500),
      durationMs: 1_500,
    });

    let pendingApprovalId = '';
    const pendingPromise = rig.server.approvalCoordinator.requestApproval({
      userId: rig.userId,
      sessionId: rig.botId,
      runId: 'run-live-1',
      machineId: 'machine-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'deploy.sh' },
      onRequested: (notice) => {
        pendingApprovalId = notice.approvalId;
      },
    });

    const digest24: RoutineDigestDto = await rig.first.client.ws.call('activity.digest', {});
    expect(digest24.windowHours).toBe(24);
    expect(digest24.windowEnd).toBe('2026-03-10T08:00:00.000Z');
    expect(digest24.counts).toMatchObject({ total: 2, succeeded: 1, failed: 1, openAttention: 1 });
    expect(digest24.highlights[0]?.summary).toBe('All 4 checks green');
    expect(digest24.failures[0]?.errorMessage).toBe('Upstream API timeout');

    const digest12 = await rig.first.client.ws.call('activity.digest', { windowHours: 12 });
    expect(digest12.windowHours).toBe(12);
    expect(digest12.counts).toMatchObject({ total: 1, succeeded: 1, failed: 0, openAttention: 1 });

    await expectWsErrorCode(
      rig.first.client.ws.call('activity.digest', { windowHours: 0 }),
      'VALIDATION_ERROR',
    );

    rig.server.approvalCoordinator.resolveApproval({
      userId: rig.userId,
      sessionId: rig.botId,
      runId: 'run-live-1',
      approvalId: pendingApprovalId,
      decision: 'deny',
    });
    await expect(pendingPromise).rejects.toThrow();
  });

  it('validates digest.settings.update (DM-only, cross-user, disabled channel, schedulerEnabled=false) and broadcasts after DB settlement', async () => {
    const now = Date.parse('2026-03-10T06:00:00.000Z');
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      disableChannelStartup: true,
      channelFetchFn: telegram.fetchFn,
      digestNowMs: () => now,
    });
    cleanups.push(() => rig.close());

    const { channel: dmChannel, binding: dmBinding } = await seedBinding(rig, {
      botToken: telegram.validToken,
      chatType: 'dm',
      chatId: 'dm-100',
    });
    const { binding: groupBinding } = await seedBinding(rig, {
      botToken: telegram.validToken,
      chatType: 'group',
      chatId: 'group-200',
    });
    const { binding: disabledChannelBinding } = await seedBinding(rig, {
      botToken: telegram.validToken,
      chatType: 'dm',
      chatId: 'dm-disabled-300',
      enabled: false,
    });
    const otherUser = await rig.repository.createUserWithDefaultBot({
      email: 'other-digest@bots.local',
      passwordHash: 'hash',
      displayName: 'Other User',
    });
    const { binding: otherUsersBinding } = await seedBinding(rig, {
      botToken: telegram.validToken,
      userId: otherUser.user.id,
      targetId: otherUser.defaultBot.id,
      chatType: 'dm',
      chatId: 'dm-other-400',
    });

    await expectWsErrorCode(
      rig.first.client.ws.call('digest.settings.update', { deliveryTimeLocal: '25:00' }),
      'VALIDATION_ERROR',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('digest.settings.update', { timezone: 'Mars/Olympus_Mons' }),
      'VALIDATION_ERROR',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('digest.settings.update', { enabled: true }),
      'VALIDATION_ERROR',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('digest.settings.update', { enabled: true, channelBindingId: groupBinding.id }),
      'VALIDATION_ERROR',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('digest.settings.update', { enabled: true, channelBindingId: otherUsersBinding.id }),
      'NOT_FOUND',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('digest.settings.update', { enabled: true, channelBindingId: disabledChannelBinding.id }),
      'CONFLICT',
    );

    let observedAtBroadcast: Promise<DigestSettingsDto | null> | null = null;
    const unsub = rig.server.registry.subscribeUserEvents((userId, frame) => {
      if (userId === rig.userId && frame.event === 'digest.settings.updated') {
        observedAtBroadcast = rig.repository.digest
          .getByUserId(userId)
          .then((rec) => (rec ? toDigestSettingsDto(rec, true) : null));
      }
    });

    const updated = await rig.first.client.ws.call('digest.settings.update', {
      enabled: true,
      deliveryTimeLocal: '08:30',
      timezone: 'UTC',
      lookbackHours: 12,
      skipIfEmpty: false,
      channelBindingId: dmBinding.id,
    });
    unsub();

    expect(updated).toMatchObject({
      enabled: true,
      schedulerEnabled: true,
      deliveryTimeLocal: '08:30',
      timezone: 'UTC',
      lookbackHours: 12,
      skipIfEmpty: false,
      channelBindingId: dmBinding.id,
      nextDeliveryAt: '2026-03-10T08:30:00.000Z',
    });
    expect(observedAtBroadcast).not.toBeNull();
    expect(await observedAtBroadcast).toEqual(updated);

    // activity.digest without windowHours uses configured lookbackHours (12)
    expect((await rig.first.client.ws.call('activity.digest', {})).windowHours).toBe(12);

    // Disabling digest still succeeds even after the channel was disabled
    await rig.repository.channels.updateChannel(dmChannel.id, rig.userId, { enabled: false });
    const turnedOff = await rig.first.client.ws.call('digest.settings.update', { enabled: false });
    expect(turnedOff).toMatchObject({ enabled: false, nextDeliveryAt: null });

    // CHANNELS_ENABLED=false rejects enabled=true with CONFLICT, allows enabled=false
    const disabledRig = await startChatRig({
      disableChannelStartup: true,
      envOverrides: { CHANNELS_ENABLED: 'false' },
    });
    cleanups.push(() => disabledRig.close());
    const { binding: disabledRigDm } = await seedBinding(disabledRig, {
      botToken: telegram.validToken,
      chatType: 'dm',
      chatId: 'dm-off-500',
    });
    await expectWsErrorCode(
      disabledRig.first.client.ws.call('digest.settings.update', {
        enabled: true,
        channelBindingId: disabledRigDm.id,
      }),
      'CONFLICT',
    );
    const savedDisabled = await disabledRig.first.client.ws.call('digest.settings.update', {
      enabled: false,
      deliveryTimeLocal: '09:00',
      channelBindingId: disabledRigDm.id,
    });
    expect(savedDisabled).toMatchObject({
      schedulerEnabled: false,
      deliveryTimeLocal: '09:00',
      nextDeliveryAt: null,
    });
  });

  it('rejects inbound-only DM bindings: settings.update VALIDATION_ERROR, sendNow CONFLICT, non-enabled saves keep the reference', async () => {
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      disableChannelStartup: true,
      channelFetchFn: telegram.fetchFn,
    });
    cleanups.push(() => rig.close());
    const { binding } = await seedBinding(rig, {
      botToken: telegram.validToken,
      chatId: 'dm-inbound-only',
      inboundOnly: true,
    });
    await expectWsErrorCode(
      rig.first.client.ws.call('digest.settings.update', {
        enabled: true,
        channelBindingId: binding.id,
        timezone: 'UTC',
      }),
      'VALIDATION_ERROR',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('digest.settings.update', {
        enabled: false,
        channelBindingId: binding.id,
        timezone: 'UTC',
      }),
      'VALIDATION_ERROR',
    );
    // Seed the reference directly (as if the binding became inbound-only later).
    await rig.repository.digest.upsertByUserId(rig.userId, {
      enabled: false,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: binding.id,
      nextDeliveryAt: null,
    });
    const kept = await rig.first.client.ws.call('digest.settings.update', {
      enabled: false,
      lookbackHours: 12,
    });
    expect(kept.channelBindingId).toBe(binding.id);
    await expectWsErrorCode(rig.first.client.ws.call('digest.sendNow', {}), 'CONFLICT');
  });

  it('handles digest.sendNow (quiet/disabled override, 10s cooldown, Telegram failure lastError + broadcast, disabled/non-DM CONFLICT)', async () => {
    let now = Date.parse('2026-03-10T06:00:00.000Z');
    let failNextSendWith: string | null = null;
    const telegram = new FakeTelegramServer();
    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      if (String(input).includes('/sendMessage') && failNextSendWith !== null) {
        const desc = failNextSendWith;
        failNextSendWith = null;
        return jsonResponse({ ok: false, error_code: 500, description: desc }, 500);
      }
      return telegram.fetchFn(input, init);
    };

    const rig = await startChatRig({
      disableChannelStartup: true,
      channelFetchFn: fetchFn,
      digestNowMs: () => now,
    });
    cleanups.push(() => rig.close());

    await expectWsErrorCode(rig.first.client.ws.call('digest.sendNow', {}), 'CONFLICT');

    const { channel, binding: dmBinding } = await seedBinding(rig, {
      botToken: telegram.validToken,
      chatType: 'dm',
      chatId: 'dm-sendnow-1',
    });
    const { binding: groupBinding } = await seedBinding(rig, {
      botToken: telegram.validToken,
      chatType: 'group',
      chatId: 'group-sendnow-2',
    });
    await rig.first.client.ws.call('digest.settings.update', {
      enabled: false,
      skipIfEmpty: true,
      channelBindingId: dmBinding.id,
      timezone: 'UTC',
    });

    const { events: digestEvents, unsub } = collectDigestEvents(rig);

    // Works with enabled=false & skipIfEmpty=true (quiet window)
    const sent = await rig.first.client.ws.call('digest.sendNow', {});
    expect(sent.delivered).toBe(true);
    if (sent.delivered) {
      expect(sent.deliveredAt).toBe('2026-03-10T06:00:00.000Z');
      expect(sent.settings).toMatchObject({
        lastDeliveredAt: '2026-03-10T06:00:00.000Z',
        lastError: null,
        nextDeliveryAt: null,
      });
    }
    expect(telegram.sentMessages).toHaveLength(1);
    expect(telegram.sentMessages[0]?.chatId).toBe('dm-sendnow-1');
    expect(digestEvents).toHaveLength(1);

    // 10-second per-user cooldown
    now += 9_999;
    await expectWsErrorCode(rig.first.client.ws.call('digest.sendNow', {}), 'RATE_LIMITED');
    expect(telegram.sentMessages).toHaveLength(1);

    // Enable schedule, advance past cooldown, simulate >500-char Telegram failure
    now += 1;
    const enabled = await rig.first.client.ws.call('digest.settings.update', {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
    });
    expect(enabled.nextDeliveryAt).toBe('2026-03-10T08:00:00.000Z');

    failNextSendWith = `Telegram failure: ${'x'.repeat(600)}`;
    const failed = await rig.first.client.ws.call('digest.sendNow', {});
    expect(failed.delivered).toBe(false);
    if (!failed.delivered) {
      expect(failed.error.length).toBeLessThanOrEqual(500);
      expect(failed.error).toContain('Telegram failure:');
      expect(failed.settings).toMatchObject({
        lastError: failed.error,
        nextDeliveryAt: enabled.nextDeliveryAt,
        lastDeliveredAt: '2026-03-10T06:00:00.000Z',
      });
    }
    expect(digestEvents.at(-1)?.lastError).toContain('Telegram failure:');

    // Disabled channel -> CONFLICT; non-DM binding -> CONFLICT
    now += 10_000;
    await rig.repository.channels.updateChannel(channel.id, rig.userId, { enabled: false });
    await expectWsErrorCode(rig.first.client.ws.call('digest.sendNow', {}), 'CONFLICT');

    await rig.repository.digest.upsertByUserId(rig.userId, {
      enabled: false,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: groupBinding.id,
      nextDeliveryAt: null,
      now: new Date(now),
    });
    await expectWsErrorCode(rig.first.client.ws.call('digest.sendNow', {}), 'CONFLICT');
    unsub();
  });

  it('broadcasts digest.settings.updated across binding, channel, WS group, MCP bot, and MCP group delete cascades', async () => {
    const now = Date.parse('2026-03-10T06:00:00.000Z');
    const telegram = new FakeTelegramServer();
    const rig = await startChatRig({
      disableChannelStartup: true,
      channelFetchFn: telegram.fetchFn,
      digestNowMs: () => now,
    });
    cleanups.push(() => rig.close());

    const { events: digestEvents, unsub } = collectDigestEvents(rig);
    const enableForBinding = async (bindingId: string) => {
      await rig.first.client.ws.call('digest.settings.update', {
        enabled: true,
        deliveryTimeLocal: '08:00',
        timezone: 'UTC',
        channelBindingId: bindingId,
      });
      digestEvents.length = 0;
    };

    // 1. channels.bindings.delete (unrelated binding emits nothing)
    const { binding: b1 } = await seedBinding(rig, { botToken: telegram.validToken, chatId: 'dm-del-1' });
    const { binding: unrelated } = await seedBinding(rig, { botToken: telegram.validToken, chatId: 'dm-unrelated' });
    await enableForBinding(b1.id);
    await rig.first.client.ws.call('channels.bindings.delete', { bindingId: unrelated.id });
    expect(digestEvents).toHaveLength(0);
    await rig.first.client.ws.call('channels.bindings.delete', { bindingId: b1.id });
    expectClearedBroadcast(digestEvents);

    // 2. channels.delete
    const { channel: ch2, binding: b2 } = await seedBinding(rig, { botToken: telegram.validToken, chatId: 'dm-del-2' });
    await enableForBinding(b2.id);
    await rig.first.client.ws.call('channels.delete', { channelId: ch2.id });
    expectClearedBroadcast(digestEvents);

    // 3. WS groups.delete
    const { group: wsGroup } = await rig.first.client.ws.call('groups.create', {
      name: 'Digest WS Group',
      memberBotIds: [rig.botId],
    });
    const { binding: b3 } = await seedBinding(rig, {
      botToken: telegram.validToken,
      targetType: 'group',
      targetId: wsGroup.id,
      chatId: 'dm-del-3',
    });
    await enableForBinding(b3.id);
    await rig.first.client.ws.call('groups.delete', { groupId: wsGroup.id });
    expectClearedBroadcast(digestEvents);

    const mcpTools = createSelfConfigToolDispatcher({
      userId: rig.userId,
      currentBotId: rig.botId,
      repository: rig.repository,
      registry: rig.server.registry,
      routineRuntime: { digestSchedulerEnabled: true },
    });

    // 4. MCP handleDeleteBot (delete_bot)
    const { bot: derivedBot } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Derived Specialist',
      systemPrompt: 'Help with digest tests',
    });
    const { binding: b4 } = await seedBinding(rig, {
      botToken: telegram.validToken,
      targetType: 'bot',
      targetId: derivedBot.id,
      chatId: 'dm-del-4',
    });
    await enableForBinding(b4.id);
    expect((await mcpTools.invoke('delete_bot', { botId: derivedBot.id, userConfirmed: true })).ok).toBe(true);
    expectClearedBroadcast(digestEvents);

    // 5. MCP handleDeleteGroup (delete_group)
    const mcpGroup = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Digest MCP Group',
      memberBotIds: [rig.botId],
    });
    const { binding: b5 } = await seedBinding(rig, {
      botToken: telegram.validToken,
      targetType: 'group',
      targetId: mcpGroup.id,
      chatId: 'dm-del-5',
    });
    await enableForBinding(b5.id);
    expect((await mcpTools.invoke('delete_group', { groupId: mcpGroup.id, userConfirmed: true })).ok).toBe(true);
    expectClearedBroadcast(digestEvents);
    unsub();
  });

  it('gates DigestScheduler.start on CHANNELS_ENABLED && !disableDigestStartup and enforces onClose teardown order', async () => {
    const startSpy = vi.spyOn(DigestScheduler.prototype, 'start');
    try {
      const rigDefault = await startChatRig({ disableChannelStartup: true });
      cleanups.push(() => rigDefault.close());
      expect(startSpy).not.toHaveBeenCalled();

      const envOff = parseServerEnv({
        NODE_ENV: 'test',
        HOST: '127.0.0.1',
        PORT: '0',
        SESSION_SECRET: 'test-session-secret-must-be-long-enough',
        CHANNELS_ENABLED: 'false',
      });
      const srvOff = await buildServer({
        env: envOff,
        repository: new InMemoryBotsRepository(),
        disableChannelStartup: true,
        disableDigestStartup: false,
      });
      cleanups.push(() => srvOff.app.close());
      expect(startSpy).not.toHaveBeenCalled();

      const rigOn = await startChatRig({ disableChannelStartup: true, disableDigestStartup: false });
      cleanups.push(() => rigOn.close());
      expect(startSpy).toHaveBeenCalledTimes(1);
    } finally {
      startSpy.mockRestore();
    }

    const now = Date.parse('2026-03-10T08:05:00.000Z');
    let sendStarted = false;
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const telegram = new FakeTelegramServer();
    const gatedFetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input).includes('/sendMessage')) {
        sendStarted = true;
        await sendGate;
      }
      return telegram.fetchFn(input, init);
    };

    const rig = await startChatRig({
      disableChannelStartup: true,
      channelFetchFn: gatedFetch,
      digestNowMs: () => now,
    });
    const { binding } = await seedBinding(rig, { botToken: telegram.validToken, chatId: 'dm-teardown-1' });
    await rig.repository.digest.upsertByUserId(rig.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: binding.id,
      nextDeliveryAt: new Date('2026-03-10T08:00:00.000Z'),
      now: new Date(now - 60_000),
    });

    const events: string[] = [];
    const origBeginStop = rig.server.digestScheduler.beginStop.bind(rig.server.digestScheduler);
    const origStop = rig.server.digestScheduler.stop.bind(rig.server.digestScheduler);
    const origChannelDispose = rig.server.channelManager.dispose.bind(rig.server.channelManager);
    const origRepoClose = rig.repository.close.bind(rig.repository);

    vi.spyOn(rig.server.digestScheduler, 'beginStop').mockImplementation(() => {
      events.push('digest.beginStop');
      origBeginStop();
    });
    vi.spyOn(rig.server.digestScheduler, 'stop').mockImplementation(async () => {
      events.push('digest.stop.start');
      await origStop();
      events.push('digest.stop.end');
    });
    vi.spyOn(rig.server.channelManager, 'dispose').mockImplementation(async () => {
      events.push('channelManager.dispose');
      await origChannelDispose();
    });
    vi.spyOn(rig.repository, 'close').mockImplementation(async () => {
      events.push('repository.close');
      await origRepoClose();
    });

    const tickPromise = rig.server.digestScheduler.tickOnce();
    await waitFor(() => sendStarted);

    const closePromise = rig.close();
    await waitFor(() => events.includes('digest.stop.start'));
    expect(events).not.toContain('channelManager.dispose');
    expect(events).not.toContain('repository.close');

    releaseSend();
    await Promise.all([tickPromise, closePromise]);

    expect(events.indexOf('digest.beginStop')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('digest.beginStop')).toBeLessThan(events.indexOf('digest.stop.start'));
    expect(events.indexOf('digest.stop.end')).toBeLessThan(events.indexOf('channelManager.dispose'));
    expect(events.indexOf('channelManager.dispose')).toBeLessThan(events.indexOf('repository.close'));
    expect(telegram.sentMessages).toHaveLength(1);
  });
});
