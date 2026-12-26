import { randomUUID } from 'node:crypto';
import type {
  ChannelBindingDto,
  DigestSettingsDto,
  RoutineDigestDto,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { waitFor } from './support/async.js';
import { startChatRig } from './support/chat-rig.js';
import { startedTurn } from './support/controlled-inference-runner.js';
import { FakeTelegramServer } from './support/fake-telegram.js';

describe('Routine Digest end-to-end (RoutineDispatcher -> activity.digest -> DigestScheduler -> Telegram DM)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('captures routine summaries, rolls up activity.digest, delivers scheduled Telegram DM with live attention, and clears settings on DM unbind', async () => {
    let clockMs = Date.parse('2026-03-10T06:00:00.000Z');
    const telegram = new FakeTelegramServer();

    const rig = await startChatRig({
      channelFetchFn: telegram.fetchFn,
      disableChannelStartup: false,
      disableDigestStartup: true,
      digestNowMs: () => clockMs,
      routineNowMs: () => clockMs,
      routinePollIntervalMs: 60_000,
      telegramPollTimeoutSec: 0,
      telegramBackoffBaseMs: 25,
      envOverrides: {
        PUBLIC_BASE_URL: 'https://bots.example.com',
      },
    });
    cleanups.push(() => rig.close());

    // 1. Create a dedicated Bot and pair a private Telegram DM Channel Binding
    const { bot: nightBot } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Night Watch Bot',
      systemPrompt: 'Summarize overnight operational checks concisely.',
    });

    const { channel } = await rig.first.client.ws.call('channels.create', {
      provider: 'telegram',
      name: 'Morning Digest DM',
      botToken: telegram.validToken,
    });
    await waitFor(() => rig.server.channelManager.isActive(channel.id));

    const { pairing } = await rig.first.client.ws.call(
      'channels.pairing.create',
      {
        channelId: channel.id,
        targetType: 'bot',
        targetId: nightBot.id,
      },
    );

    telegram.updatesQueue.push({
      update_id: 1,
      message: {
        message_id: 10,
        chat: { id: 9001, type: 'private', first_name: 'Alice' },
        from: { id: 42001, first_name: 'Alice' },
        text: `/pair ${pairing.code}`,
      },
    });

    let dmBinding: ChannelBindingDto | undefined;
    await waitFor(async () => {
      const listed = await rig.first.client.ws.call('channels.list', {});
      const matchedChannel = listed.channels.find((c) => c.id === channel.id);
      dmBinding = matchedChannel?.bindings.find(
        (b) => b.externalChatId === '9001' && b.externalChatType === 'dm',
      );
      return dmBinding !== undefined;
    });
    if (!dmBinding) {
      throw new Error('Expected paired Telegram DM binding');
    }

    // 2. Configure daily Routine Digest settings targeting the paired private DM
    const configured = await rig.first.client.ws.call('digest.settings.update', {
      enabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: dmBinding.id,
    });
    expect(configured).toMatchObject({
      enabled: true,
      schedulerEnabled: true,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: dmBinding.id,
      nextDeliveryAt: '2026-03-10T08:00:00.000Z',
    });

    // 3. Create two Routines targeting the Bot: one will succeed with output, one will fail
    const healthRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Nightly Health Check',
      prompt: 'Check overnight service health and summarize.',
      target: { type: 'bot', id: nightBot.id },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '0 6 * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-03-11T06:00:00.000Z'),
      now: new Date(clockMs),
    });

    const invoiceRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Invoice Sync',
      prompt: 'Reconcile overnight billing invoices.',
      target: { type: 'bot', id: nightBot.id },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '0 7 * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-03-11T07:00:00.000Z'),
      now: new Date(clockMs),
    });

    // Run 1: succeeded Routine turn (verifying whitespace-normalized summary capture)
    clockMs = Date.parse('2026-03-10T06:30:00.000Z');
    const healthDispatch = rig.server.routineDispatcher.dispatchRoutine(
      healthRoutine,
      { triggerKind: 'schedule' },
    );
    const turn0 = await startedTurn(rig.runner, 0);
    turn0.bindSession(`sdk-${randomUUID()}`);
    turn0.text(
      '  All 12 services healthy;   zero P1 alerts overnight.\nLatency p95 42ms.  ',
    );
    turn0.complete();

    const healthOutcome = await healthDispatch;
    expect(healthOutcome.outcome).toBe('succeeded');

    const expectedSummary =
      'All 12 services healthy; zero P1 alerts overnight. Latency p95 42ms.';
    const runsAfterHealth = await rig.repository.listRoutineRunsByUserInWindow(
      rig.userId,
      new Date(clockMs - 24 * 3_600_000),
      new Date(clockMs + 1_000),
    );
    expect(runsAfterHealth).toHaveLength(1);
    expect(runsAfterHealth[0]).toMatchObject({
      routineId: healthRoutine.id,
      status: 'succeeded',
      summary: expectedSummary,
    });

    // Run 2: failed Routine turn
    clockMs = Date.parse('2026-03-10T07:15:00.000Z');
    const invoiceDispatch = rig.server.routineDispatcher.dispatchRoutine(
      invoiceRoutine,
      { triggerKind: 'schedule' },
    );
    const turn1 = await startedTurn(rig.runner, 1);
    turn1.fail(new Error('Upstream billing API returned 503'));

    const invoiceOutcome = await invoiceDispatch;
    expect(invoiceOutcome.outcome).toBe('failed');

    // 4. Open an active Execution Approval alongside the Routine runs
    let pendingApprovalId = '';
    const pendingApproval = rig.server.approvalCoordinator.requestApproval({
      userId: rig.userId,
      sessionId: nightBot.id,
      runId: 'run-digest-e2e-approval',
      machineId: 'machine-mac-studio',
      machineLabel: 'Build Mac Studio',
      tool: 'shell',
      args: { command: 'rm -rf /tmp/stale-cache' },
      onRequested: (notice) => {
        pendingApprovalId = notice.approvalId;
      },
    });

    const digestEvents: DigestSettingsDto[] = [];
    const unsubDigest = rig.first.client.ws.onEvent(
      'digest.settings.updated',
      (payload) => {
        digestEvents.push(payload.settings);
      },
    );

    try {
      // 5. Verify activity.digest reflects counts, highlight summary, failure, and live attention
      const digest: RoutineDigestDto = await rig.first.client.ws.call(
        'activity.digest',
        {},
      );
      expect(digest.windowHours).toBe(24);
      expect(digest.counts).toEqual({
        total: 2,
        succeeded: 1,
        failed: 1,
        skippedBusy: 0,
        rateLimited: 0,
        missed: 0,
        aborted: 0,
        targetMissing: 0,
        budgetStopped: 0,
        running: 0,
        openAttention: 1,
      });
      expect(digest.highlights).toHaveLength(1);
      expect(digest.highlights[0]).toMatchObject({
        routineId: healthRoutine.id,
        routineName: 'Nightly Health Check',
        summary: expectedSummary,
      });
      expect(digest.failures).toHaveLength(1);
      expect(digest.failures[0]).toMatchObject({
        routineId: invoiceRoutine.id,
        routineName: 'Invoice Sync',
        status: 'failed',
        errorMessage: 'Upstream billing API returned 503',
      });

      // 6. Advance digestNowMs past nextDeliveryAt and trigger DigestScheduler.tickOnce()
      clockMs = Date.parse('2026-03-10T08:02:00.000Z');
      const digestSentBefore = telegram.sentMessages.filter((m) =>
        m.text.startsWith('Routine Digest ('),
      ).length;
      expect(digestSentBefore).toBe(0);

      const claimed = await rig.server.digestScheduler.tickOnce();
      await rig.server.digestScheduler.waitForIdle();
      expect(claimed).toBe(1);

      const digestMessages = telegram.sentMessages.filter(
        (m) => m.chatId === '9001' && m.text.startsWith('Routine Digest ('),
      );
      expect(digestMessages).toHaveLength(1);
      const deliveredText = digestMessages[0]!.text;
      expect(deliveredText).toContain('Routine Digest (last 24h · UTC)');
      expect(deliveredText).toContain('1 succeeded');
      expect(deliveredText).toContain('1 failed');
      expect(deliveredText).toContain('1 pending attention');
      expect(deliveredText).toContain(expectedSummary);
      expect(deliveredText).toContain(
        'Invoice Sync [failed]: Upstream billing API returned 503',
      );
      expect(deliveredText).toContain('Build Mac Studio');
      expect(deliveredText).toContain('rm -rf /tmp/stale-cache');
      expect(deliveredText).toContain('Open Bots: https://bots.example.com');

      await waitFor(
        () =>
          rig.first.client.getState().digestSettings?.lastDeliveredAt ===
          '2026-03-10T08:02:00.000Z',
      );
      expect(rig.first.client.getState().digestSettings).toMatchObject({
        enabled: true,
        channelBindingId: dmBinding.id,
        lastDeliveredAt: '2026-03-10T08:02:00.000Z',
        lastError: null,
        nextDeliveryAt: '2026-03-11T08:00:00.000Z',
      });

      // 7. Unbind the DM chat and verify cascade clear + digest.settings.updated broadcast
      digestEvents.length = 0;
      await rig.first.client.ws.call('channels.bindings.delete', {
        bindingId: dmBinding.id,
      });

      await waitFor(() => digestEvents.length >= 1);
      expect(digestEvents.at(-1)).toMatchObject({
        enabled: false,
        channelBindingId: null,
        nextDeliveryAt: null,
      });
      expect(rig.first.client.getState().digestSettings).toMatchObject({
        enabled: false,
        channelBindingId: null,
        nextDeliveryAt: null,
      });

      const afterUnbind = await rig.first.client.ws.call(
        'digest.settings.get',
        {},
      );
      expect(afterUnbind).toMatchObject({
        enabled: false,
        channelBindingId: null,
        nextDeliveryAt: null,
      });

      // Advancing past next day's window must not claim or deliver anything once disabled
      clockMs = Date.parse('2026-03-11T08:05:00.000Z');
      expect(await rig.server.digestScheduler.tickOnce()).toBe(0);
      expect(
        telegram.sentMessages.filter(
          (m) => m.chatId === '9001' && m.text.startsWith('Routine Digest ('),
        ),
      ).toHaveLength(1);
    } finally {
      unsubDigest();
      if (pendingApprovalId) {
        rig.server.approvalCoordinator.resolveApproval({
          userId: rig.userId,
          sessionId: nightBot.id,
          runId: 'run-digest-e2e-approval',
          approvalId: pendingApprovalId,
          decision: 'deny',
        });
      }
      await expect(pendingApproval).rejects.toThrow();
    }
  });
});
