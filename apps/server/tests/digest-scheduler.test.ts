import { randomBytes } from 'node:crypto';
import type {
  ChannelBindingDto,
  DigestSettingsUpdatedPayload,
  ExternalChannelDto,
  WsEventFrame,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { ChannelDeliveryError } from '../src/channels/channel-delivery.js';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { encryptChannelCredentials } from '../src/repositories/channel-types.js';
import {
  DIGEST_ERROR_MAX_LENGTH,
  type DigestSettingsRecord,
} from '../src/repositories/digest-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import {
  DigestScheduler,
  type DigestChannelSender,
} from '../src/routines/digest-scheduler.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

interface SentMessage {
  readonly channelId: string;
  readonly chatId: string;
  readonly text: string;
}

interface SeedContext {
  readonly repo: InMemoryBotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly approvals: ApprovalCoordinator;
  readonly userId: string;
  readonly botId: string;
  readonly channel: ExternalChannelDto;
  readonly dmBinding: ChannelBindingDto;
  readonly events: Array<{ readonly userId: string; readonly frame: WsEventFrame }>;
}

const TEST_ENCRYPTION_KEY = randomBytes(32);

async function createSeedContext(options?: {
  readonly channelEnabled?: boolean;
  readonly chatType?: 'dm' | 'group';
  readonly inboundOnly?: boolean;
}): Promise<SeedContext> {
  const repo = new InMemoryBotsRepository();
  const registry = new WsConnectionRegistry();
  const approvals = new ApprovalCoordinator({ approvalTimeoutMs: 60_000 });
  const events: Array<{ readonly userId: string; readonly frame: WsEventFrame }> = [];
  registry.subscribeUserEvents((userId, frame) => {
    events.push({ userId, frame });
  });

  const { user, defaultBot } = await repo.createUserWithDefaultBot({
    email: 'digest-scheduler@bots.local',
    passwordHash: await hashPassword('password123'),
    displayName: 'Digest User',
  });

  const channel = await repo.channels.createChannel({
    userId: user.id,
    provider: 'telegram',
    name: 'Morning Telegram',
    encryptedCredentials: encryptChannelCredentials(
      { botToken: '123456:TEST_TOKEN' },
      TEST_ENCRYPTION_KEY,
    ),
    credentialHint: '1234...OKEN',
    enabled: options?.channelEnabled ?? true,
  });

  const pairing = await repo.channels.createPairingCode({
    userId: user.id,
    channelId: channel.id,
    targetType: 'bot',
    targetId: defaultBot.id,
    inboundOnly: options?.inboundOnly,
  });
  const dmBinding = await repo.channels.consumePairingCodeAndUpsertBinding({
    channelId: channel.id,
    code: pairing.code,
    externalChatId: 'chat-dm-1001',
    externalChatType: options?.chatType ?? 'dm',
    externalChatTitle: 'Private DM',
    senderId: 'tg-user-1',
  });

  return {
    repo,
    registry,
    approvals,
    userId: user.id,
    botId: defaultBot.id,
    channel,
    dmBinding,
    events,
  };
}

describe('DigestScheduler', () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      await disposers.pop()?.();
    }
  });

  it('delivers due digest to user-owned DM binding, persists outcome, and emits WS event after DB settlement', async () => {
    const ctx = await createSeedContext();
    disposers.push(async () => {
      ctx.approvals.dispose();
      await ctx.repo.close();
    });

    const now = new Date('2026-03-08T08:05:00.000Z');
    const scheduledAt = new Date('2026-03-08T08:00:00.000Z');

    const routine = await ctx.repo.createRoutine({
      userId: ctx.userId,
      name: 'Overnight Monitor',
      prompt: 'Check systems',
      target: { type: 'bot', id: ctx.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_dig1' },
      webhookTokenHash: 'a'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    // In-window succeeded run
    await ctx.repo.recordRoutineRun({
      userId: ctx.userId,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: true,
      status: 'succeeded',
      summary: 'All 4 services healthy',
      triggeredAt: new Date('2026-03-08T02:00:00.000Z'),
      finishedAt: new Date('2026-03-08T02:00:10.000Z'),
      durationMs: 10_000,
    });
    // In-window failed run
    await ctx.repo.recordRoutineRun({
      userId: ctx.userId,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: true,
      status: 'failed',
      errorMessage: 'DNS timeout on billing-api',
      triggeredAt: new Date('2026-03-08T04:00:00.000Z'),
      finishedAt: new Date('2026-03-08T04:00:05.000Z'),
      durationMs: 5_000,
    });
    // Out-of-window run (>24h ago) should be excluded
    await ctx.repo.recordRoutineRun({
      userId: ctx.userId,
      routineId: routine.id,
      triggerKind: 'schedule',
      countedTowardQuota: true,
      status: 'succeeded',
      summary: 'Old stale run',
      triggeredAt: new Date('2026-03-06T01:00:00.000Z'),
      finishedAt: new Date('2026-03-06T01:00:05.000Z'),
      durationMs: 5_000,
    });

    // Live pending Attention Inbox item
    const pendingApproval = ctx.approvals.requestApproval({
      userId: ctx.userId,
      sessionId: 'sess-1',
      runId: 'chat-run-1',
      machineId: 'mac-1',
      machineLabel: 'Studio Mac',
      tool: 'shell',
      args: { command: 'brew upgrade' },
    });
    pendingApproval.catch(() => undefined);

    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
      lastError: 'Previous transient error',
    });

    // Verify state-before-broadcast: at the exact moment the WS event fires,
    // DB must already hold lastDeliveredAt and cleared lastError.
    const dbStatesAtBroadcast: Array<DigestSettingsRecord | null> = [];
    const checks: Promise<void>[] = [];
    ctx.registry.subscribeUserEvents((_userId, frame) => {
      if (frame.event === 'digest.settings.updated') {
        checks.push(
          ctx.repo.digest.getByUserId(ctx.userId).then((rec) => {
            dbStatesAtBroadcast.push(rec);
          }),
        );
      }
    });

    const sent: SentMessage[] = [];
    const channelBridge: DigestChannelSender = {
      async sendTextOrThrow(channelId, chatId, text) {
        sent.push({ channelId, chatId, text });
      },
    };

    const scheduler = new DigestScheduler({
      repository: ctx.repo,
      registry: ctx.registry,
      approvalCoordinator: ctx.approvals,
      channelBridge,
      publicBaseUrl: 'https://bots.example.com/',
      nowMs: () => now.getTime(),
    });
    disposers.push(() => scheduler.stop());

    const claimed = await scheduler.tickOnce();
    await Promise.all(checks);

    expect(claimed).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.channelId).toBe(ctx.channel.id);
    expect(sent[0]!.chatId).toBe('chat-dm-1001');
    expect(sent[0]!.text).toContain('2 runs (1 succeeded, 1 failed) | 1 pending attention');
    expect(sent[0]!.text).toContain('All 4 services healthy');
    expect(sent[0]!.text).toContain('DNS timeout on billing-api');
    expect(sent[0]!.text).toContain('Studio Mac');
    expect(sent[0]!.text).toContain('https://bots.example.com');
    expect(sent[0]!.text).not.toContain('Old stale run');

    const saved = await ctx.repo.digest.getByUserId(ctx.userId);
    expect(saved?.nextDeliveryAt).toBe('2026-03-09T08:00:00.000Z');
    expect(saved?.lastDeliveredAt).toBe(now.toISOString());
    expect(saved?.lastError).toBeNull();

    // State was already persisted before broadcast
    expect(dbStatesAtBroadcast).toHaveLength(1);
    expect(dbStatesAtBroadcast[0]?.lastDeliveredAt).toBe(now.toISOString());
    expect(dbStatesAtBroadcast[0]?.lastError).toBeNull();

    const digestEvents = ctx.events.filter(
      (e) => e.frame.event === 'digest.settings.updated',
    );
    expect(digestEvents).toHaveLength(1);
    const payload = digestEvents[0]!.frame
      .payload as DigestSettingsUpdatedPayload;
    expect(payload.settings.lastDeliveredAt).toBe(now.toISOString());
    expect(payload.settings.lastError).toBeNull();
    expect(payload.settings.nextDeliveryAt).toBe('2026-03-09T08:00:00.000Z');
    expect(payload.settings.schedulerEnabled).toBe(true);
  });

  it('skips missed offline deliveries past the 30-minute grace window and advances to next daily slot', async () => {
    const ctx = await createSeedContext();
    disposers.push(async () => {
      ctx.approvals.dispose();
      await ctx.repo.close();
    });

    const scheduledAt = new Date('2026-03-08T08:00:00.000Z');
    const now = new Date('2026-03-08T08:31:00.000Z'); // 31m late (> 30m grace)
    const previousDeliveredAt = new Date('2026-03-07T08:00:02.000Z');

    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
      lastDeliveredAt: previousDeliveredAt,
      lastError: null,
    });

    const sent: SentMessage[] = [];
    const scheduler = new DigestScheduler({
      repository: ctx.repo,
      registry: ctx.registry,
      approvalCoordinator: ctx.approvals,
      channelBridge: {
        async sendTextOrThrow(channelId, chatId, text) {
          sent.push({ channelId, chatId, text });
        },
      },
      nowMs: () => now.getTime(),
    });
    disposers.push(() => scheduler.stop());

    const claimed = await scheduler.tickOnce();
    expect(claimed).toBe(1);
    expect(sent).toHaveLength(0);

    const saved = await ctx.repo.digest.getByUserId(ctx.userId);
    expect(saved?.nextDeliveryAt).toBe('2026-03-09T08:00:00.000Z');
    expect(saved?.lastDeliveredAt).toBe(previousDeliveredAt.toISOString());
    expect(saved?.lastError).toBeNull();

    const digestEvents = ctx.events.filter(
      (e) => e.frame.event === 'digest.settings.updated',
    );
    expect(digestEvents).toHaveLength(1);
    const payload = digestEvents[0]!.frame
      .payload as DigestSettingsUpdatedPayload;
    expect(payload.settings.nextDeliveryAt).toBe('2026-03-09T08:00:00.000Z');
  });

  it('honors skipIfEmpty: skips when quiet, delivers when open attention exists, and delivers quiet when skipIfEmpty=false', async () => {
    const ctx = await createSeedContext();
    disposers.push(async () => {
      ctx.approvals.dispose();
      await ctx.repo.close();
    });

    const scheduledAt = new Date('2026-03-08T08:00:00.000Z');
    const now = new Date('2026-03-08T08:01:00.000Z');
    const sent: SentMessage[] = [];
    const scheduler = new DigestScheduler({
      repository: ctx.repo,
      registry: ctx.registry,
      approvalCoordinator: ctx.approvals,
      channelBridge: {
        async sendTextOrThrow(channelId, chatId, text) {
          sent.push({ channelId, chatId, text });
        },
      },
      nowMs: () => now.getTime(),
    });
    disposers.push(() => scheduler.stop());

    // Case 1: skipIfEmpty=true, 0 runs, 0 pending attention -> skipped
    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
      lastDeliveredAt: null,
      lastError: null,
    });

    expect(await scheduler.tickOnce()).toBe(1);
    expect(sent).toHaveLength(0);
    const afterQuietSkip = await ctx.repo.digest.getByUserId(ctx.userId);
    expect(afterQuietSkip?.nextDeliveryAt).toBe('2026-03-09T08:00:00.000Z');
    expect(afterQuietSkip?.lastDeliveredAt).toBeNull();
    expect(afterQuietSkip?.lastError).toBeNull();
    expect(
      ctx.events.filter((e) => e.frame.event === 'digest.settings.updated'),
    ).toHaveLength(1);

    // Case 2: skipIfEmpty=true, 0 runs, 1 open attention item -> delivered
    const pending = ctx.approvals.requestApproval({
      userId: ctx.userId,
      sessionId: 'sess-attn',
      runId: 'run-attn',
      machineId: 'mac-2',
      machineLabel: 'Work Laptop',
      tool: 'write_file',
      args: { path: '/tmp/out.txt' },
    });
    pending.catch(() => undefined);

    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
    });

    expect(await scheduler.tickOnce()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('1 pending attention');
    expect(sent[0]!.text).toContain('Work Laptop');

    // Case 3: skipIfEmpty=false, 0 runs, 0 pending attention -> delivered
    ctx.approvals.dispose();
    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
    });

    expect(await scheduler.tickOnce()).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('No routine runs');
  });

  it('persists lastError and broadcasts when channel is disabled, missing, or binding is non-DM', async () => {
    const now = new Date('2026-03-08T08:02:00.000Z');
    const scheduledAt = new Date('2026-03-08T08:00:00.000Z');
    const prevDelivered = new Date('2026-03-07T08:00:00.000Z');

    // Case 1: disabled channel
    const disabledCtx = await createSeedContext({ channelEnabled: false });
    disposers.push(async () => {
      disabledCtx.approvals.dispose();
      await disabledCtx.repo.close();
    });
    await disabledCtx.repo.digest.upsertByUserId(disabledCtx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: disabledCtx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
      lastDeliveredAt: prevDelivered,
    });

    let sendCalls = 0;
    const disabledScheduler = new DigestScheduler({
      repository: disabledCtx.repo,
      registry: disabledCtx.registry,
      approvalCoordinator: disabledCtx.approvals,
      channelBridge: {
        async sendTextOrThrow() {
          sendCalls += 1;
        },
      },
      nowMs: () => now.getTime(),
    });
    disposers.push(() => disabledScheduler.stop());

    expect(await disabledScheduler.tickOnce()).toBe(1);
    expect(sendCalls).toBe(0);
    const disabledSaved = await disabledCtx.repo.digest.getByUserId(
      disabledCtx.userId,
    );
    expect(disabledSaved?.lastError).toMatch(/disabled/i);
    expect(disabledSaved?.lastDeliveredAt).toBe(prevDelivered.toISOString());
    expect(
      disabledCtx.events.filter(
        (e) => e.frame.event === 'digest.settings.updated',
      ),
    ).toHaveLength(1);

    // Case 2: missing binding
    const missingCtx = await createSeedContext();
    disposers.push(async () => {
      missingCtx.approvals.dispose();
      await missingCtx.repo.close();
    });
    await missingCtx.repo.digest.upsertByUserId(missingCtx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: 'missing-binding-id',
      nextDeliveryAt: scheduledAt,
      lastDeliveredAt: prevDelivered,
    });

    const missingScheduler = new DigestScheduler({
      repository: missingCtx.repo,
      registry: missingCtx.registry,
      approvalCoordinator: missingCtx.approvals,
      channelBridge: {
        async sendTextOrThrow() {
          sendCalls += 1;
        },
      },
      nowMs: () => now.getTime(),
    });
    disposers.push(() => missingScheduler.stop());

    expect(await missingScheduler.tickOnce()).toBe(1);
    expect(sendCalls).toBe(0);
    const missingSaved = await missingCtx.repo.digest.getByUserId(
      missingCtx.userId,
    );
    expect(missingSaved?.lastError).toMatch(/not found/i);
    expect(missingSaved?.lastDeliveredAt).toBe(prevDelivered.toISOString());

    // Case 3: non-DM (group) binding refused as defense-in-depth
    const groupCtx = await createSeedContext({ chatType: 'group' });
    disposers.push(async () => {
      groupCtx.approvals.dispose();
      await groupCtx.repo.close();
    });
    await groupCtx.repo.digest.upsertByUserId(groupCtx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: groupCtx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
      lastDeliveredAt: prevDelivered,
    });

    const groupScheduler = new DigestScheduler({
      repository: groupCtx.repo,
      registry: groupCtx.registry,
      approvalCoordinator: groupCtx.approvals,
      channelBridge: {
        async sendTextOrThrow() {
          sendCalls += 1;
        },
      },
      nowMs: () => now.getTime(),
    });
    disposers.push(() => groupScheduler.stop());

    expect(await groupScheduler.tickOnce()).toBe(1);
    expect(sendCalls).toBe(0);
    const groupSaved = await groupCtx.repo.digest.getByUserId(groupCtx.userId);
    expect(groupSaved?.lastError).toMatch(/DM/i);
    expect(groupSaved?.lastDeliveredAt).toBe(prevDelivered.toISOString());
  });

  it('records lastError without sending when the saved DM binding is inbound-only', async () => {
    const ctx = await createSeedContext({ inboundOnly: true });
    disposers.push(async () => {
      ctx.approvals.dispose();
      await ctx.repo.close();
    });
    const now = new Date('2026-03-08T08:02:00.000Z');
    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: new Date('2026-03-08T08:00:00.000Z'),
    });
    let sendCalls = 0;
    const scheduler = new DigestScheduler({
      repository: ctx.repo,
      registry: ctx.registry,
      approvalCoordinator: ctx.approvals,
      channelBridge: {
        async sendTextOrThrow() {
          sendCalls += 1;
        },
      },
      nowMs: () => now.getTime(),
    });
    disposers.push(() => scheduler.stop());
    expect(await scheduler.tickOnce()).toBe(1);
    expect(sendCalls).toBe(0);
    const saved = await ctx.repo.digest.getByUserId(ctx.userId);
    expect(saved?.lastError).toMatch(/inbound-only/i);
    expect(saved?.lastDeliveredAt).toBeNull();
  });

  it('persists truncated lastError and broadcasts after DB settlement when Telegram send fails', async () => {
    const ctx = await createSeedContext();
    disposers.push(async () => {
      ctx.approvals.dispose();
      await ctx.repo.close();
    });

    const scheduledAt = new Date('2026-03-08T08:00:00.000Z');
    const now = new Date('2026-03-08T08:01:00.000Z');
    const prevDelivered = new Date('2026-03-07T08:00:00.000Z');

    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
      lastDeliveredAt: prevDelivered,
    });

    const longTelegramError = `Telegram 403: ${'x'.repeat(650)}`;
    const observedErrorsAtBroadcast: Array<string | null> = [];
    const checks: Promise<void>[] = [];
    ctx.registry.subscribeUserEvents((_userId, frame) => {
      if (frame.event === 'digest.settings.updated') {
        checks.push(
          ctx.repo.digest.getByUserId(ctx.userId).then((rec) => {
            observedErrorsAtBroadcast.push(rec?.lastError ?? null);
          }),
        );
      }
    });

    const scheduler = new DigestScheduler({
      repository: ctx.repo,
      registry: ctx.registry,
      approvalCoordinator: ctx.approvals,
      channelBridge: {
        async sendTextOrThrow() {
          throw new ChannelDeliveryError('send_failed', longTelegramError);
        },
      },
      nowMs: () => now.getTime(),
    });
    disposers.push(() => scheduler.stop());

    expect(await scheduler.tickOnce()).toBe(1);
    await Promise.all(checks);

    const saved = await ctx.repo.digest.getByUserId(ctx.userId);
    expect(saved?.lastError).toHaveLength(DIGEST_ERROR_MAX_LENGTH);
    expect(saved?.lastError?.startsWith('Telegram 403:')).toBe(true);
    expect(saved?.lastDeliveredAt).toBe(prevDelivered.toISOString());
    expect(saved?.nextDeliveryAt).toBe('2026-03-09T08:00:00.000Z');
    expect(observedErrorsAtBroadcast).toEqual([saved?.lastError ?? null]);
  });

  it('dual-scheduler concurrent tickOnce elects a single conditional-claim winner and sends exactly once', async () => {
    const ctx = await createSeedContext();
    disposers.push(async () => {
      ctx.approvals.dispose();
      await ctx.repo.close();
    });

    const scheduledAt = new Date('2026-03-08T08:00:00.000Z');
    const now = new Date('2026-03-08T08:02:00.000Z');

    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
    });

    const sent: SentMessage[] = [];
    const sharedBridge: DigestChannelSender = {
      async sendTextOrThrow(channelId, chatId, text) {
        sent.push({ channelId, chatId, text });
      },
    };

    const schedulerA = new DigestScheduler({
      repository: ctx.repo,
      registry: ctx.registry,
      approvalCoordinator: ctx.approvals,
      channelBridge: sharedBridge,
      nowMs: () => now.getTime(),
    });
    const schedulerB = new DigestScheduler({
      repository: ctx.repo,
      registry: ctx.registry,
      approvalCoordinator: ctx.approvals,
      channelBridge: sharedBridge,
      nowMs: () => now.getTime(),
    });
    disposers.push(() => schedulerA.stop());
    disposers.push(() => schedulerB.stop());

    const [claimedA, claimedB] = await Promise.all([
      schedulerA.tickOnce(),
      schedulerB.tickOnce(),
    ]);

    expect(claimedA + claimedB).toBe(1);
    expect(sent).toHaveLength(1);
    const saved = await ctx.repo.digest.getByUserId(ctx.userId);
    expect(saved?.lastDeliveredAt).toBe(now.toISOString());
    expect(saved?.nextDeliveryAt).toBe('2026-03-09T08:00:00.000Z');
    expect(
      ctx.events.filter((e) => e.frame.event === 'digest.settings.updated'),
    ).toHaveLength(1);
  });

  it('supports two-phase async teardown: beginStop halts new work and stop awaits in-flight deliveries', async () => {
    const ctx = await createSeedContext();
    disposers.push(async () => {
      ctx.approvals.dispose();
      await ctx.repo.close();
    });

    const scheduledAt = new Date('2026-03-08T08:00:00.000Z');
    const now = new Date('2026-03-08T08:01:00.000Z');

    await ctx.repo.digest.upsertByUserId(ctx.userId, {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: ctx.dmBinding.id,
      nextDeliveryAt: scheduledAt,
    });

    let resolveSend!: () => void;
    let notifySendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      notifySendStarted = resolve;
    });
    const sendBlocked = new Promise<void>((resolve) => {
      resolveSend = resolve;
    });

    const scheduler = new DigestScheduler({
      repository: ctx.repo,
      registry: ctx.registry,
      approvalCoordinator: ctx.approvals,
      channelBridge: {
        async sendTextOrThrow() {
          notifySendStarted();
          await sendBlocked;
        },
      },
      nowMs: () => now.getTime(),
    });
    disposers.push(() => scheduler.stop());

    const tickPromise = scheduler.tickOnce();
    await sendStarted;

    // Phase 1: beginStop stops future polling/claiming immediately
    scheduler.beginStop();

    // Phase 2: stop() must remain pending until in-flight delivery finishes
    let stopResolved = false;
    const stopPromise = scheduler.stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    // Release in-flight send -> both tick and stop resolve cleanly
    resolveSend();
    await expect(tickPromise).resolves.toBe(1);
    await stopPromise;
    expect(stopResolved).toBe(true);

    const saved = await ctx.repo.digest.getByUserId(ctx.userId);
    expect(saved?.lastDeliveredAt).toBe(now.toISOString());

    // Subsequent tickOnce after stop is a clean no-op
    expect(await scheduler.tickOnce()).toBe(0);
  });
});
