import { randomUUID } from 'node:crypto';
import type {
  ChatMessageDto,
  RoutineDto,
  WsEventMap,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { MAX_AUTO_RUNS_PER_HOUR_PER_USER } from '../src/repositories/routine-types.js';
import { waitFor } from './support/async.js';
import { startedTurn } from './support/controlled-inference-runner.js';
import {
  sendOn,
  settledAs,
  startChatRig,
  type ChatRig,
} from './support/chat-rig.js';

describe('Routine scheduler & main-stream dispatcher seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      await close?.();
    }
  });

  async function startRoutineRig(options: {
    nowMs?: () => number;
    retryIntervalMs?: number;
    maxRetryWindowMs?: number;
    groupResponderRouter?: Parameters<typeof startChatRig>[0] extends infer O
      ? O extends { groupResponderRouter?: infer R }
        ? R
        : never
      : never;
  } = {}): Promise<ChatRig> {
    const rig = await startChatRig({
      groupResponderRouter: options.groupResponderRouter,
      routineNowMs: options.nowMs,
      routinePollIntervalMs: 60_000,
      routineRetryIntervalMs: options.retryIntervalMs ?? 25,
      routineMaxRetryWindowMs: options.maxRetryWindowMs ?? 120,
    });
    closers.push(() => rig.close());
    return rig;
  }

  it('dispatches a due 1v1 Bot Thread cron routine, persists routineMeta, and advances nextRunAt', async () => {
    let clockMs = Date.parse('2026-12-22T08:00:05.000Z');
    const rig = await startRoutineRig({ nowMs: () => clockMs });

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Morning Brief',
      prompt: 'Summarize my open pull requests.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-22T08:00:00.000Z'),
      now: new Date('2026-12-22T07:45:00.000Z'),
    });

    const updatedFrames: RoutineDto[][] = [];
    rig.first.client.ws.onEvent('routines.updated', (payload) => {
      updatedFrames.push(payload.routines);
    });

    const tickPromise = rig.server.routineScheduler.tickOnce();
    const turn = await startedTurn(rig.runner, 0);
    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('Here is your morning brief.');
    turn.complete();

    await tickPromise;
    await rig.server.routineScheduler.waitForIdle();

    // Verify routine state settled
    const refreshed = await rig.repository.findRoutineById(routine.id);
    expect(refreshed?.lastRunStatus).toBe('succeeded');
    expect(refreshed?.consecutiveFailures).toBe(0);
    expect(refreshed?.nextRunAt).toBe('2026-12-22T08:15:00.000Z');
    expect(updatedFrames.length).toBeGreaterThanOrEqual(1);

    // Reload messages via chat.messages.list and verify routineMeta survived transcript projection
    const listed = await rig.first.client.ws.call('chat.messages.list', {
      sessionId: rig.botId,
    });
    const userMsg = listed.messages.find((m) => m.role === 'user');
    expect(userMsg?.content).toBe('Summarize my open pull requests.');
    expect(userMsg?.routineMeta).toMatchObject({
      routineId: routine.id,
      routineName: 'Morning Brief',
      triggerKind: 'schedule',
    });
    expect(listed.messages.some((m) => m.role === 'assistant' && m.content === 'Here is your morning brief.')).toBe(true);
  });

  it('dispatches Group routines honoring mentionBotIds and Group auto-routing with routineMeta', async () => {
    const clockMs = Date.parse('2026-12-22T08:00:05.000Z');
    const routedCalls: string[] = [];
    const rig = await startRoutineRig({
      nowMs: () => clockMs,
      groupResponderRouter: {
        async selectResponders({ members, userMessage }) {
          routedCalls.push(userMessage);
          return [members[1]!.id];
        },
      },
    });

    const { bot: reviewer } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Reviewer',
      systemPrompt: 'Review code.',
    });
    const group = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Eng Team',
      memberBotIds: [rig.botId, reviewer.id],
    });

    // 1. Explicit mentionBotIds -> routes directly to reviewer without auto-router
    const mentionedRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Nightly Review',
      prompt: 'Check build logs.',
      target: { type: 'group', id: group.id, mentionBotIds: [reviewer.id] },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_grp1' },
      webhookTokenHash: 'a'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const p1 = rig.server.routineDispatcher.dispatchRoutine(mentionedRoutine, {
      triggerKind: 'webhook',
    });
    const turn1 = await startedTurn(rig.runner, 0);
    expect(turn1.request.bot.id).toBe(reviewer.id);
    turn1.bindSession(`sdk-${randomUUID()}`);
    turn1.text('Build logs are green.');
    turn1.complete();
    const res1 = await p1;
    expect(res1.outcome).toBe('succeeded');
    expect(routedCalls).toHaveLength(0);

    // 2. No mentionBotIds -> uses Group auto-router
    const autoRoutedRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Auto Routed Brief',
      prompt: 'Who should triage issues today?',
      target: { type: 'group', id: group.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_grp2' },
      webhookTokenHash: 'b'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const p2 = rig.server.routineDispatcher.dispatchRoutine(autoRoutedRoutine, {
      triggerKind: 'webhook',
    });
    const turn2 = await startedTurn(rig.runner, 1);
    expect(turn2.request.bot.id).toBe(reviewer.id);
    turn2.bindSession(`sdk-${randomUUID()}`);
    turn2.text('I will triage today.');
    turn2.complete();
    const res2 = await p2;
    expect(res2.outcome).toBe('succeeded');
    expect(routedCalls).toEqual(['Who should triage issues today?']);

    const listed = await rig.first.client.ws.call('chat.messages.list', {
      sessionId: group.id,
    });
    const routineUserMessages = listed.messages.filter(
      (m) => m.role === 'user' && m.routineMeta !== undefined,
    );
    expect(routineUserMessages).toHaveLength(2);
    expect(routineUserMessages[0]?.routineMeta?.routineName).toBe('Nightly Review');
    expect(routineUserMessages[1]?.routineMeta?.routineName).toBe('Auto Routed Brief');
  });

  it('auto-completes once routines on success, marks missed once past 10m grace, and skips missed recurring runs', async () => {
    const clockMs = Date.parse('2026-12-22T09:05:00.000Z');
    const rig = await startRoutineRig({ nowMs: () => clockMs });

    // 1. Once within 10m grace (5m late) -> runs & disables
    const onceGrace = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'One-shot Grace',
      prompt: 'Send reminder.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'once',
        runAt: '2026-12-22T09:00:00.000Z',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-22T09:00:00.000Z'),
    });

    // 2. Once past 10m grace (20m late) -> marked missed & disabled, no inference
    const onceMissed = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'One-shot Missed',
      prompt: 'Too late.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'once',
        runAt: '2026-12-22T08:45:00.000Z',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-22T08:45:00.000Z'),
    });

    // 3. Recurring cron missed offline (1h+ late) -> skipped, nextRunAt advanced to 09:15, no inference
    const recurringMissed = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Offline Cron',
      prompt: 'Should skip.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-22T08:00:00.000Z'),
    });

    const tickPromise = rig.server.routineScheduler.tickOnce();
    const turn = await startedTurn(rig.runner, 0);
    expect(turn.request.userMessage).toContain('Send reminder.');
    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('Reminder sent.');
    turn.complete();

    await tickPromise;
    await rig.server.routineScheduler.waitForIdle();

    // Only onceGrace should have triggered inference
    expect(rig.runner.turns).toHaveLength(1);

    const rGrace = await rig.repository.findRoutineById(onceGrace.id);
    expect(rGrace?.enabled).toBe(false);
    expect(rGrace?.nextRunAt).toBeNull();
    expect(rGrace?.lastRunStatus).toBe('succeeded');

    const rMissed = await rig.repository.findRoutineById(onceMissed.id);
    expect(rMissed?.enabled).toBe(false);
    expect(rMissed?.nextRunAt).toBeNull();
    expect(rMissed?.lastRunStatus).toBe('missed');

    const rCron = await rig.repository.findRoutineById(recurringMissed.id);
    expect(rCron?.enabled).toBe(true);
    expect(rCron?.nextRunAt).toBe('2026-12-22T09:15:00.000Z');
    expect(rCron?.lastRunStatus).toBeNull();
  });

  it('retries while target session is busy without disturbing the user turn, and records skipped_busy on timeout', async () => {
    const rig = await startRoutineRig({
      retryIntervalMs: 25,
      maxRetryWindowMs: 120,
    });

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Retryable Hook',
      prompt: 'Process webhook.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_busy1' },
      webhookTokenHash: 'd'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    // Case A: User turn is active, completes after 40ms -> routine retries and succeeds
    const userSend = await sendOn(rig.first.client, rig.botId, 'User active turn');
    const userTurn = await startedTurn(rig.runner, 0);
    userTurn.bindSession(`sdk-${randomUUID()}`);

    const dispatchPromise = rig.server.routineDispatcher.dispatchRoutine(
      routine,
      { triggerKind: 'webhook' },
    );

    // Wait briefly so routine hits at least one busy retry while user turn runs
    await new Promise((r) => setTimeout(r, 40));
    expect(rig.runner.turns).toHaveLength(1); // User turn was NOT aborted or preempted

    userTurn.text('User reply complete.');
    userTurn.complete();
    await settledAs(rig, userSend.runId!, 'completed');

    // Routine now acquires the session and runs
    const routineTurn = await startedTurn(rig.runner, 1);
    routineTurn.text('Webhook processed.');
    routineTurn.complete();
    const res = await dispatchPromise;
    expect(res.outcome).toBe('succeeded');

    // Case B: User turn stays busy past maxRetryWindowMs -> routine records skipped_busy
    const userSend2 = await sendOn(rig.first.client, rig.botId, 'Long user turn');
    const userTurn2 = await startedTurn(rig.runner, 2);

    const skippedRes = await rig.server.routineDispatcher.dispatchRoutine(
      routine,
      { triggerKind: 'webhook' },
    );
    expect(skippedRes.outcome).toBe('skipped_busy');

    const refreshed = await rig.repository.findRoutineById(routine.id);
    expect(refreshed?.lastRunStatus).toBe('skipped_busy');
    expect(refreshed?.consecutiveFailures).toBe(0); // Busy skip does not increment failure counter

    // User's long turn is still healthy and completes cleanly
    userTurn2.text('Still alive!');
    userTurn2.complete();
    await settledAs(rig, userSend2.runId!, 'completed');
  });

  it('never overwrites a user-queued pendingMessage slot while retrying a busy session', async () => {
    const rig = await startRoutineRig({
      retryIntervalMs: 20,
      maxRetryWindowMs: 2_000,
    });
    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Non-Preemptive Routine',
      prompt: 'Routine check',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'brt_p' },
      webhookTokenHash: 'e'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    // User starts a turn and queues a pending follow-up message
    const firstSend = await sendOn(rig.first.client, rig.botId, 'First user turn');
    const firstTurn = await startedTurn(rig.runner, 0);
    firstTurn.bindSession(`sdk-${randomUUID()}`);
    const queuedRes = await sendOn(rig.first.client, rig.botId, 'User queued follow-up');
    expect(queuedRes.queued).toBe(true);
    expect(queuedRes.pendingMessage?.content).toBe('User queued follow-up');

    // Routine fires while session is busy and has a user pending message
    const dispatchPromise = rig.server.routineDispatcher.dispatchRoutine(
      routine,
      { triggerKind: 'webhook' },
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(rig.server.orchestrator.hasPendingMessage(rig.botId)).toBe(true);

    // Finish first turn -> user's queued message drains next (not clobbered by routine)
    firstTurn.text('First reply.');
    firstTurn.complete();
    await settledAs(rig, firstSend.runId!, 'completed');

    const queuedTurn = await startedTurn(rig.runner, 1);
    expect(queuedTurn.request.userMessage).toBe('User queued follow-up');
    queuedTurn.text('Follow-up reply.');
    queuedTurn.complete();

    // Only after the user's queued message finishes does the routine run
    const routineTurn = await startedTurn(rig.runner, 2);
    expect(routineTurn.request.userMessage).toContain('Routine check');
    routineTurn.text('Routine done.');
    routineTurn.complete();

    const outcome = await dispatchPromise;
    expect(outcome.outcome).toBe('succeeded');
  });

  it('enforces 60 automatic runs/hour rate limit and records rate_limited', async () => {
    const now = new Date('2026-12-22T12:00:00.000Z');
    const rig = await startRoutineRig({ nowMs: () => now.getTime() });

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Rate Limited Hook',
      prompt: 'Handle event.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_rl1' },
      webhookTokenHash: 'e'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    for (let i = 0; i < MAX_AUTO_RUNS_PER_HOUR_PER_USER; i += 1) {
      await rig.repository.tryConsumeAutomaticRunQuota({
        userId: rig.userId,
        routineId: routine.id,
        triggerKind: 'webhook',
        now: new Date(now.getTime() - i * 1000),
        windowMs: 60 * 60 * 1000,
        maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
      });
    }

    const result = await rig.server.routineDispatcher.dispatchRoutine(routine, {
      triggerKind: 'webhook',
    });
    expect(result.outcome).toBe('rate_limited');
    expect(rig.runner.turns).toHaveLength(0);

    const refreshed = await rig.repository.findRoutineById(routine.id);
    expect(refreshed?.lastRunStatus).toBe('rate_limited');
    expect(refreshed?.enabled).toBe(true);
  });

  it('auto-pauses after 5 consecutive failures and posts a notice to the target conversation', async () => {
    const rig = await startRoutineRig();

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Flaky Monitor',
      prompt: 'Check health.',
      target: { type: 'bot', id: rig.botId },
      trigger: {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
      enabled: true,
      nextRunAt: new Date('2026-12-22T09:00:00.000Z'),
    });

    for (let i = 0; i < 5; i += 1) {
      const current = (await rig.repository.findRoutineById(routine.id))!;
      const p = rig.server.routineDispatcher.dispatchRoutine(current, {
        triggerKind: 'schedule',
      });
      const turn = await startedTurn(rig.runner, i);
      turn.fail(new Error(`Upstream outage #${i + 1}`));
      const res = await p;
      expect(res.outcome).toBe('failed');
      if (res.outcome === 'failed') {
        expect(res.autoPaused).toBe(i === 4);
      }
    }

    const paused = await rig.repository.findRoutineById(routine.id);
    expect(paused?.enabled).toBe(false);
    expect(paused?.nextRunAt).toBeNull();
    expect(paused?.consecutiveFailures).toBe(5);
    expect(paused?.lastRunStatus).toBe('failed');

    // Target Bot Thread contains the auto-pause notice
    const listed = await rig.first.client.ws.call('chat.messages.list', {
      sessionId: rig.botId,
    });
    const notice = listed.messages.find(
      (m: ChatMessageDto) =>
        m.role === 'assistant' &&
        m.content.includes('Flaky Monitor') &&
        m.content.includes('5'),
    );
    expect(notice).toBeDefined();
    // Also verify Group target auto-pause notice
    const group = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Alerts Group',
      memberBotIds: [rig.botId],
    });
    const groupRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Group Monitor',
      prompt: 'Check group alerts.',
      target: { type: 'group', id: group.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_gfail' },
      webhookTokenHash: 'f'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    for (let i = 0; i < 5; i += 1) {
      const current = (await rig.repository.findRoutineById(groupRoutine.id))!;
      const p = rig.server.routineDispatcher.dispatchRoutine(current, {
        triggerKind: 'webhook',
      });
      const turn = await startedTurn(rig.runner, 5 + i);
      turn.fail(new Error(`Group failure #${i + 1}`));
      await p;
    }
    const pausedGroup = await rig.repository.findRoutineById(groupRoutine.id);
    expect(pausedGroup?.enabled).toBe(false);
    const groupMsgs = await rig.first.client.ws.call('chat.messages.list', {
      sessionId: group.id,
    });
    expect(
      groupMsgs.messages.some(
        (m: ChatMessageDto) =>
          m.role === 'assistant' && m.content.includes('Group Monitor'),
      ),
    ).toBe(true);
  });

  it('broadcasts routines.updated when target Bot or Group is deleted', async () => {
    const rig = await startRoutineRig();
    const { bot: derivedBot } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Worker Bot',
      systemPrompt: 'Do work.',
    });
    const group = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Ops Group',
      memberBotIds: [rig.botId, derivedBot.id],
    });

    await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Group Routine',
      prompt: 'Ops check',
      target: { type: 'group', id: group.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_cd1' },
      webhookTokenHash: '1'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Bot Routine',
      prompt: 'Bot check',
      target: { type: 'bot', id: derivedBot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_cd2' },
      webhookTokenHash: '2'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const broadcasts: RoutineDto[][] = [];
    rig.first.client.ws.onEvent('routines.updated', (payload) => {
      broadcasts.push(payload.routines);
    });

    // Delete Group via WS
    await rig.first.client.ws.call('groups.delete', { groupId: group.id });
    await waitFor(() => broadcasts.length >= 1);
    expect(broadcasts[broadcasts.length - 1]!.map((r) => r.name)).toEqual([
      'Bot Routine',
    ]);

    // Delete Bot via Self-Configuration dispatcher
    const dispatcher = createSelfConfigToolDispatcher({
      userId: rig.userId,
      currentBotId: rig.botId,
      repository: rig.repository,
      registry: rig.server.registry,
    });
    const delResult = await dispatcher.invoke('delete_bot', {
      botId: derivedBot.id,
      userConfirmed: true,
    });
    expect(delResult.ok).toBe(true);
    await waitFor(() => broadcasts.length >= 2);
    expect(broadcasts[broadcasts.length - 1]).toEqual([]);
  });

  it('reuses existing in-band Execution Approval during unattended Routine runs (no bypass)', async () => {
    const rig = await startRoutineRig();
    await rig.repository.updateBot(rig.botId, rig.userId, {
      executionEnabled: true,
      targetPreference: 'prefer_desktop',
    });
    await rig.repository.upsertDesktopHost({
      userId: rig.userId,
      machineId: 'mac-1',
      label: 'Test MacBook',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });

    const sentToMachine: string[] = [];
    const mockSocket = {
      readyState: 1,
      OPEN: 1,
      send: (raw: string) => {
        sentToMachine.push(raw);
      },
      close: () => {},
    } as unknown as WebSocket;

    rig.server.machineRegistry.register({
      userId: rig.userId,
      machineId: 'mac-1',
      sessionId: 'auth-sess-1',
      connectionId: 'machine-conn-1',
      socket: mockSocket,
    });

    const approvalRequests: Array<WsEventMap['chat.tool.approval.requested']> =
      [];
    rig.first.client.ws.onEvent('chat.tool.approval.requested', (payload) => {
      approvalRequests.push(payload);
    });

    const routine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Desktop Cleanup',
      prompt: 'Run cleanup command on desktop.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_apr1' },
      webhookTokenHash: '9'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const dispatchPromise = rig.server.routineDispatcher.dispatchRoutine(
      routine,
      { triggerKind: 'webhook' },
    );
    const turn = await startedTurn(rig.runner, 0);
    turn.bindSession(`sdk-${randomUUID()}`);

    // Triggering a side-effect shell command must block awaiting in-band approval
    let resolved = false;
    const toolPromise = turn.request.computerTools!.invoke('shell', {
      command: 'echo hello',
    });
    void toolPromise.then(() => {
      resolved = true;
    });

    await waitFor(() => approvalRequests.length === 1);
    expect(resolved).toBe(false);
    expect(sentToMachine.some((m) => m.includes('tool.call'))).toBe(false);

    const req = approvalRequests[0]!;
    expect(req.category).toBe('shell');
    expect(req.machineId).toBe('mac-1');

    // Deny the approval over standard WS chat.approval.resolve
    await rig.first.client.ws.call('chat.approval.resolve', {
      sessionId: req.sessionId,
      runId: req.runId,
      approvalId: req.approvalId,
      decision: 'deny',
    });

    const toolRes = await toolPromise;
    expect(toolRes.ok).toBe(false);
    expect(sentToMachine.some((m) => m.includes('tool.call'))).toBe(false);

    turn.text('Skipped cleanup because approval was denied.');
    turn.complete();
    const res = await dispatchPromise;
    expect(res.outcome).toBe('succeeded');
  });

  it('passes routine.modelTier to override bot.modelTier and inherits bot.modelTier when null', async () => {
    const rig = await startChatRig({
      routinePollIntervalMs: 60_000,
      envOverrides: {
        BOTS_LLM_MODEL: 'claude-sonnet-default',
        BOTS_LLM_TIER_FAST: 'claude-haiku-fast',
        BOTS_LLM_TIER_DEEP: 'claude-opus-deep',
      },
    });
    closers.push(() => rig.close());

    await rig.repository.updateBot(rig.botId, rig.userId, { modelTier: 'deep' });

    const overrideRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Fast Routine',
      prompt: 'Quick summary.',
      target: { type: 'bot', id: rig.botId },
      modelTier: 'fast',
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_fast' },
      webhookTokenHash: 'c'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const p1 = rig.server.routineDispatcher.dispatchRoutine(overrideRoutine, {
      triggerKind: 'webhook',
    });
    const turn1 = await startedTurn(rig.runner, 0);
    expect(turn1.request.model).toBe('claude-haiku-fast');
    turn1.bindSession(`sdk-${randomUUID()}`);
    turn1.text('Fast done.');
    turn1.complete();
    expect((await p1).outcome).toBe('succeeded');

    const inheritRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Inherit Routine',
      prompt: 'Deep summary.',
      target: { type: 'bot', id: rig.botId },
      modelTier: null,
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_inh1' },
      webhookTokenHash: 'd'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });

    const p2 = rig.server.routineDispatcher.dispatchRoutine(inheritRoutine, {
      triggerKind: 'webhook',
    });
    const turn2 = await startedTurn(rig.runner, 1);
    expect(turn2.request.model).toBe('claude-opus-deep');
    turn2.bindSession(`sdk-${randomUUID()}`);
    turn2.text('Deep done.');
    turn2.complete();
    expect((await p2).outcome).toBe('succeeded');
  });
});
