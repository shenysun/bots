import { randomUUID } from 'node:crypto';
import type { RoutineDto } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import {
  createSelfConfigToolDispatcher,
  SELF_CONFIG_ALLOWED_MCP_TOOLS,
  SELF_CONFIG_TOOL_NAMES,
  type SelfConfigToolName,
} from '../src/mcp/self-config-mcp.js';
import { evaluateModelTierPreflight } from '../src/orchestrator/model-tiers.js';
import { MAX_ACTIVE_ROUTINES_PER_USER } from '../src/repositories/routine-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { buildWebhookUrl, verifyWebhookToken } from '../src/routines/webhook-token.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { startedTurn } from './support/controlled-inference-runner.js';
import { sendOn, startChatRig, type ChatRig } from './support/chat-rig.js';

describe('Self-Configuration Routine MCP tools seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function setupUnitContext() {
    const repository = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const events: Array<{ event: string; payload: unknown }> = [];
    const originalBroadcast = registry.broadcastToUser.bind(registry);
    registry.broadcastToUser = (userId, event, payload) => {
      events.push({ event, payload });
      return originalBroadcast(userId, event, payload);
    };

    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: `sc-routine-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Routine Owner',
    });
    const { bot: specialist } = await repository.createDerivedBot({
      userId: user.id,
      name: 'Ops Specialist',
      systemPrompt: 'Handle ops alerts.',
    });
    const group = await repository.createGroup({
      userId: user.id,
      name: 'Ops War Room',
      memberBotIds: [defaultBot.id, specialist.id],
    });

    const { user: otherUser, defaultBot: otherBot } =
      await repository.createUserWithDefaultBot({
        email: `other-${randomUUID()}@bots.local`,
        passwordHash: await hashPassword('password123'),
        displayName: 'Other User',
      });
    const otherGroup = await repository.createGroup({
      userId: otherUser.id,
      name: 'Other Group',
      memberBotIds: [otherBot.id],
    });

    const buildUrl = (id: string) =>
      buildWebhookUrl(id, { publicBaseUrl: 'https://bots.example.com' });

    return {
      repository,
      registry,
      events,
      user,
      defaultBot,
      specialist,
      group,
      otherUser,
      otherBot,
      otherGroup,
      buildUrl,
    };
  }

  it('registers all 6 routine tools in SELF_CONFIG_TOOL_NAMES and SELF_CONFIG_ALLOWED_MCP_TOOLS', () => {
    const expected: SelfConfigToolName[] = [
      'list_routines',
      'create_routine',
      'update_routine',
      'toggle_routine',
      'rotate_routine_webhook_token',
      'delete_routine',
    ];
    for (const name of expected) {
      expect(SELF_CONFIG_TOOL_NAMES).toContain(name);
      expect(SELF_CONFIG_ALLOWED_MCP_TOOLS).toContain(`mcp__self_config__${name}`);
    }
  });

  it('defaults target to current Bot in 1v1 context, uses clientTimezone, and broadcasts routines.updated after DB persistence', async () => {
    const ctx = await setupUnitContext();
    let dbCountAtBroadcast = -1;
    ctx.registry.broadcastToUser = (_userId, event, payload) => {
      if (event === 'routines.updated') {
        void ctx.repository.listRoutinesByUserId(ctx.user.id).then((rows) => {
          dbCountAtBroadcast = rows.length;
        });
        ctx.events.push({ event, payload });
      }
      return 0;
    };

    const dispatcher = createSelfConfigToolDispatcher({
      userId: ctx.user.id,
      currentBotId: ctx.defaultBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
      clientTimezone: 'Asia/Shanghai',
      routineRuntime: {
        buildWebhookUrlForId: ctx.buildUrl,
        nowMs: () => Date.parse('2026-12-22T01:00:00.000Z'),
      },
    });

    const created = await dispatcher.invoke('create_routine', {
      name: 'Daily Standup Brief',
      prompt: 'Summarize yesterday commits.',
      triggerKind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 9 * * *',
    });

    expect(created.ok).toBe(true);
    expect(created.code).toBe('ROUTINE_CREATED');
    const data = created.data as { routine: RoutineDto };
    expect(data.routine.target).toEqual({ type: 'bot', id: ctx.defaultBot.id });
    expect(data.routine.trigger).toEqual({
      kind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 9 * * *',
      timezone: 'Asia/Shanghai',
    });
    expect(data.routine.nextRunAt).toBe('2026-12-23T01:00:00.000Z');
    expect(ctx.events.some((e) => e.event === 'routines.updated')).toBe(true);
    await Promise.resolve();
    expect(dbCountAtBroadcast).toBe(1);
  });

  it('defaults target to current Group when running inside a Group turn and validates mentionBotIds', async () => {
    const rig: ChatRig = await startChatRig({
      routinePollIntervalMs: 60_000,
    });
    closers.push(() => rig.close());

    const { bot: reviewer } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Reviewer',
      systemPrompt: 'Review changes.',
    });
    const group = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Release Group',
      memberBotIds: [rig.botId, reviewer.id],
    });

    await sendOn(rig.first.client, group.id, 'Set up a routine here');
    const turn = await startedTurn(rig.runner, 0);

    // Non-member mentionBotIds rejected
    const badMention = await turn.request.selfConfigTools.invoke(
      'create_routine',
      {
        name: 'Bad Mention',
        prompt: 'Check status',
        mentionBotIds: ['non-member-bot'],
        triggerKind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
      },
    );
    expect(badMention.ok).toBe(false);
    expect(badMention.code).toBe('VALIDATION_ERROR');

    // Omitting targetType/targetId inside a Group turn defaults to the active Group
    const created = await turn.request.selfConfigTools.invoke('create_routine', {
      name: 'Group Release Check',
      prompt: 'Verify release checklist.',
      mentionBotIds: [reviewer.id],
      triggerKind: 'schedule',
      scheduleKind: 'cron',
      cron: '*/30 * * * *',
    });
    expect(created.ok).toBe(true);
    const routine = (created.data as { routine: RoutineDto }).routine;
    expect(routine.target).toEqual({
      type: 'group',
      id: group.id,
      mentionBotIds: [reviewer.id],
    });

    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('Created group routine.');
    turn.complete();
  });

  it('supports cross-target Bot/Group routines and blocks non-owned targets', async () => {
    const ctx = await setupUnitContext();
    const dispatcher = createSelfConfigToolDispatcher({
      userId: ctx.user.id,
      currentBotId: ctx.defaultBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
      routineRuntime: { buildWebhookUrlForId: ctx.buildUrl },
    });

    // Cross-target to another owned Bot
    const botRes = await dispatcher.invoke('create_routine', {
      name: 'Ops Bot Webhook',
      prompt: 'Handle pager alert.',
      targetType: 'bot',
      targetId: ctx.specialist.id,
      triggerKind: 'webhook',
    });
    expect(botRes.ok).toBe(true);
    const botData = botRes.data as {
      routine: RoutineDto;
      webhookToken: string;
      webhookUrl: string;
    };
    expect(botData.routine.target).toEqual({ type: 'bot', id: ctx.specialist.id });
    expect(botData.webhookToken).toMatch(/^rtk_/);
    expect(botData.webhookUrl).toBe(
      `https://bots.example.com/api/webhooks/routines/${botData.routine.id}`,
    );

    // list_routines never returns plaintext webhookToken
    const listed = await dispatcher.invoke('list_routines', {});
    expect(listed.ok).toBe(true);
    expect(JSON.stringify(listed.data)).not.toContain(botData.webhookToken);

    // Cross-target to another user's Bot or Group must fail
    const foreignBot = await dispatcher.invoke('create_routine', {
      name: 'Steal Bot',
      prompt: 'Hi',
      targetType: 'bot',
      targetId: ctx.otherBot.id,
      triggerKind: 'webhook',
    });
    expect(foreignBot.ok).toBe(false);
    expect(foreignBot.code).toBe('TARGET_NOT_FOUND');

    const foreignGroup = await dispatcher.invoke('create_routine', {
      name: 'Steal Group',
      prompt: 'Hi',
      targetType: 'group',
      targetId: ctx.otherGroup.id,
      triggerKind: 'webhook',
    });
    expect(foreignGroup.ok).toBe(false);
    expect(foreignGroup.code).toBe('TARGET_NOT_FOUND');
  });

  it('supports rotate_routine_webhook_token, update_routine, toggle_routine, and enforces userConfirmed on delete_routine', async () => {
    const ctx = await setupUnitContext();
    const nowMs = Date.parse('2026-12-22T08:00:00.000Z');
    const dispatcher = createSelfConfigToolDispatcher({
      userId: ctx.user.id,
      currentBotId: ctx.defaultBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
      routineRuntime: {
        buildWebhookUrlForId: ctx.buildUrl,
        nowMs: () => nowMs,
      },
    });

    // Reject < 5 minute cron interval
    const fastCron = await dispatcher.invoke('create_routine', {
      name: 'Too Fast',
      prompt: 'Spam',
      triggerKind: 'schedule',
      scheduleKind: 'cron',
      cron: '* * * * *',
    });
    expect(fastCron.ok).toBe(false);
    expect(fastCron.code).toBe('VALIDATION_ERROR');

    // Create webhook routine
    const created = await dispatcher.invoke('create_routine', {
      name: 'Deploy Hook',
      prompt: 'Check deploy.',
      triggerKind: 'webhook',
    });
    expect(created.ok).toBe(true);
    const { routine, webhookToken: firstToken } = created.data as {
      routine: RoutineDto;
      webhookToken: string;
      webhookUrl: string;
    };

    // Rotate webhook token
    const rotated = await dispatcher.invoke('rotate_routine_webhook_token', {
      routineId: routine.id,
    });
    expect(rotated.ok).toBe(true);
    const { webhookToken: secondToken } = rotated.data as {
      routine: RoutineDto;
      webhookToken: string;
      webhookUrl: string;
    };
    expect(secondToken).not.toBe(firstToken);
    const storedAfterRotate = await ctx.repository.findRoutineById(routine.id);
    expect(verifyWebhookToken(firstToken, storedAfterRotate!.webhookTokenHash!)).toBe(false);
    expect(verifyWebhookToken(secondToken, storedAfterRotate!.webhookTokenHash!)).toBe(true);

    // Update routine to cron schedule
    const updated = await dispatcher.invoke('update_routine', {
      routineId: routine.id,
      name: 'Hourly Check',
      triggerKind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 * * * *',
      timezone: 'UTC',
    });
    expect(updated.ok).toBe(true);
    const updatedRoutine = (updated.data as { routine: RoutineDto }).routine;
    expect(updatedRoutine.name).toBe('Hourly Check');
    expect(updatedRoutine.trigger.kind).toBe('schedule');
    expect(updatedRoutine.nextRunAt).toBe('2026-12-22T09:00:00.000Z');

    // Rotating a schedule routine fails cleanly
    const rotateSchedule = await dispatcher.invoke('rotate_routine_webhook_token', {
      routineId: routine.id,
    });
    expect(rotateSchedule.ok).toBe(false);
    expect(rotateSchedule.code).toBe('VALIDATION_ERROR');

    // Toggle off clears nextRunAt; toggle on recomputes nextRunAt
    const toggledOff = await dispatcher.invoke('toggle_routine', {
      routineId: routine.id,
      enabled: false,
    });
    expect(toggledOff.ok).toBe(true);
    expect((toggledOff.data as { routine: RoutineDto }).routine.nextRunAt).toBeNull();

    const toggledOn = await dispatcher.invoke('toggle_routine', {
      routineId: routine.id,
      enabled: true,
    });
    expect(toggledOn.ok).toBe(true);
    expect((toggledOn.data as { routine: RoutineDto }).routine.nextRunAt).toBe(
      '2026-12-22T09:00:00.000Z',
    );

    // delete_routine requires userConfirmed: true
    const delNoConfirm = await dispatcher.invoke('delete_routine', {
      routineId: routine.id,
    });
    expect(delNoConfirm.ok).toBe(false);
    expect(delNoConfirm.code).toBe('USER_CONFIRMATION_REQUIRED');

    const delFalse = await dispatcher.invoke('delete_routine', {
      routineId: routine.id,
      userConfirmed: false,
    });
    expect(delFalse.ok).toBe(false);
    expect(delFalse.code).toBe('USER_CONFIRMATION_REQUIRED');

    // Another user cannot delete this routine
    const otherDispatcher = createSelfConfigToolDispatcher({
      userId: ctx.otherUser.id,
      currentBotId: ctx.otherBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
    });
    const delOther = await otherDispatcher.invoke('delete_routine', {
      routineId: routine.id,
      userConfirmed: true,
    });
    expect(delOther.ok).toBe(false);
    expect(delOther.code).toBe('ROUTINE_NOT_FOUND');

    // Owner deletes with userConfirmed: true
    const delOk = await dispatcher.invoke('delete_routine', {
      routineId: routine.id,
      userConfirmed: true,
    });
    expect(delOk.ok).toBe(true);
    expect(delOk.code).toBe('ROUTINE_DELETED');
    expect(await ctx.repository.findRoutineById(routine.id)).toBeNull();
  });

  it('enforces the 30 active routine limit via create_routine', async () => {
    const ctx = await setupUnitContext();
    const dispatcher = createSelfConfigToolDispatcher({
      userId: ctx.user.id,
      currentBotId: ctx.defaultBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
    });

    for (let i = 0; i < MAX_ACTIVE_ROUTINES_PER_USER; i += 1) {
      const res = await dispatcher.invoke('create_routine', {
        name: `Routine ${i}`,
        prompt: 'Check.',
        triggerKind: 'webhook',
      });
      expect(res.ok).toBe(true);
    }

    const overflow = await dispatcher.invoke('create_routine', {
      name: 'Routine 31',
      prompt: 'Too many.',
      triggerKind: 'webhook',
    });
    expect(overflow.ok).toBe(false);
    expect(overflow.code).toBe('ACTIVE_ROUTINE_LIMIT_EXCEEDED');
  });

  it('parses offset-free once runAt in routine timezone and rejects past once schedules on create, update, and toggle', async () => {
    const ctx = await setupUnitContext();
    let nowMs = Date.parse('2026-12-22T01:00:00.000Z'); // 09:00 Asia/Shanghai
    const dispatcher = createSelfConfigToolDispatcher({
      userId: ctx.user.id,
      currentBotId: ctx.defaultBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
      clientTimezone: 'Asia/Shanghai',
      routineRuntime: {
        buildWebhookUrlForId: ctx.buildUrl,
        nowMs: () => nowMs,
      },
    });

    // Offset-free local time 10:30 Asia/Shanghai -> 02:30Z
    const created = await dispatcher.invoke('create_routine', {
      name: 'Shanghai Once',
      prompt: 'Check release.',
      triggerKind: 'schedule',
      scheduleKind: 'once',
      runAt: '2026-12-22T10:30:00',
    });
    expect(created.ok).toBe(true);
    const createdDto = (created.data as { routine: RoutineDto }).routine;
    expect(createdDto.nextRunAt).toBe('2026-12-22T02:30:00.000Z');
    expect(createdDto.trigger).toEqual({
      kind: 'schedule',
      scheduleKind: 'once',
      runAt: '2026-12-22T02:30:00.000Z',
      timezone: 'Asia/Shanghai',
    });

    // Past offset-free time (08:30 Asia/Shanghai = 00:30Z < 01:00Z) rejected on create
    const pastCreate = await dispatcher.invoke('create_routine', {
      name: 'Past Once',
      prompt: 'Too late.',
      triggerKind: 'schedule',
      scheduleKind: 'once',
      runAt: '2026-12-22T08:30:00',
    });
    expect(pastCreate.ok).toBe(false);
    expect(pastCreate.code).toBe('VALIDATION_ERROR');

    // Past runAt rejected on update_routine
    const pastUpdate = await dispatcher.invoke('update_routine', {
      routineId: createdDto.id,
      runAt: '2026-12-22T08:45:00',
    });
    expect(pastUpdate.ok).toBe(false);
    expect(pastUpdate.code).toBe('VALIDATION_ERROR');

    // Pause, advance clock past 02:30Z, then toggle_routine(true) and update_routine(enabled: true) both fail cleanly
    await dispatcher.invoke('toggle_routine', {
      routineId: createdDto.id,
      enabled: false,
    });
    nowMs = Date.parse('2026-12-22T03:00:00.000Z');

    const reEnableToggle = await dispatcher.invoke('toggle_routine', {
      routineId: createdDto.id,
      enabled: true,
    });
    expect(reEnableToggle.ok).toBe(false);
    expect(reEnableToggle.code).toBe('VALIDATION_ERROR');

    const reEnableUpdate = await dispatcher.invoke('update_routine', {
      routineId: createdDto.id,
      enabled: true,
    });
    expect(reEnableUpdate.ok).toBe(false);
    expect(reEnableUpdate.code).toBe('VALIDATION_ERROR');
  });

  it('supports modelTier in create_routine, update_routine (.refine and null clear), list_routines, and warns on unmapped tier', async () => {
    const ctx = await setupUnitContext();
    const dispatcher = createSelfConfigToolDispatcher({
      userId: ctx.user.id,
      currentBotId: ctx.defaultBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
      modelTiers: { fast: 'claude-haiku-fast' },
      routineRuntime: { buildWebhookUrlForId: ctx.buildUrl },
    });

    // create_routine with mapped tier -> no warning
    const createdMapped = await dispatcher.invoke('create_routine', {
      name: 'Fast Routine',
      prompt: 'Quick check.',
      triggerKind: 'webhook',
      modelTier: 'fast',
    });
    expect(createdMapped.ok).toBe(true);
    const mappedDto = (createdMapped.data as { routine: RoutineDto }).routine;
    expect(mappedDto.modelTier).toBe('fast');
    expect(createdMapped.message.toLowerCase()).not.toContain('not configured');

    // create_routine with unmapped non-null tier -> non-blocking warning
    const createdUnmapped = await dispatcher.invoke('create_routine', {
      name: 'Deep Routine',
      prompt: 'Deep check.',
      triggerKind: 'webhook',
      modelTier: 'deep',
    });
    expect(createdUnmapped.ok).toBe(true);
    const unmappedDto = (createdUnmapped.data as { routine: RoutineDto }).routine;
    expect(unmappedDto.modelTier).toBe('deep');
    expect(createdUnmapped.message.toLowerCase()).toContain('not configured');

    // list_routines includes modelTier
    const listed = await dispatcher.invoke('list_routines', {});
    expect(listed.ok).toBe(true);
    const routines = (listed.data as { routines: RoutineDto[] }).routines;
    expect(routines.find((r) => r.id === mappedDto.id)?.modelTier).toBe('fast');
    expect(routines.find((r) => r.id === unmappedDto.id)?.modelTier).toBe('deep');

    // update_routine modelTier-only patch passes .refine(...) and emits warning when unmapped
    const updatedUnmapped = await dispatcher.invoke('update_routine', {
      routineId: mappedDto.id,
      modelTier: 'balanced',
    });
    expect(updatedUnmapped.ok).toBe(true);
    expect((updatedUnmapped.data as { routine: RoutineDto }).routine.modelTier).toBe('balanced');
    expect(updatedUnmapped.message.toLowerCase()).toContain('not configured');

    // update_routine clears modelTier with explicit null and emits no warning
    const cleared = await dispatcher.invoke('update_routine', {
      routineId: mappedDto.id,
      modelTier: null,
    });
    expect(cleared.ok).toBe(true);
    expect((cleared.data as { routine: RoutineDto }).routine.modelTier).toBeNull();
    expect(cleared.message.toLowerCase()).not.toContain('not configured');
  });

  it('warns on capability-warned mapped tiers for legacy modelTiers-only callers and includes fallback warnings when modelTierPreflight is provided', async () => {
    const ctx = await setupUnitContext();
    const legacyDispatcher = createSelfConfigToolDispatcher({
      userId: ctx.user.id,
      currentBotId: ctx.defaultBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
      modelTiers: {
        fast: 'deepseek-r1',
        balanced: 'o1-mini',
      },
      routineRuntime: { buildWebhookUrlForId: ctx.buildUrl },
    });

    const createdVision = await legacyDispatcher.invoke('create_routine', {
      name: 'Vision Warn Routine',
      prompt: 'Check status.',
      triggerKind: 'webhook',
      modelTier: 'fast',
    });
    expect(createdVision.ok).toBe(true);
    expect(createdVision.message).toContain('missing_vision');
    expect(createdVision.message).not.toContain('missing_tool_use');
    const routineId = (createdVision.data as { routine: RoutineDto }).routine.id;

    const updatedToolVision = await legacyDispatcher.invoke('update_routine', {
      routineId,
      modelTier: 'balanced',
    });
    expect(updatedToolVision.ok).toBe(true);
    expect(updatedToolVision.message).toContain('missing_tool_use');
    expect(updatedToolVision.message).toContain('missing_vision');

    // Legacy modelTiers-only caller: unmapped tier stays narrowed to not configured
    const legacyUnmapped = await legacyDispatcher.invoke('update_routine', {
      routineId,
      modelTier: 'deep',
    });
    expect(legacyUnmapped.ok).toBe(true);
    expect(legacyUnmapped.message.toLowerCase()).toContain('not configured');
    expect(legacyUnmapped.message).not.toContain('missing_vision');
    expect(legacyUnmapped.message).not.toContain('missing_tool_use');
    expect(legacyUnmapped.message).not.toContain('non_chat_model');

    // Direct caller with modelTierPreflight: mapped non_chat_model + unmapped fallback warnings
    const preflight = evaluateModelTierPreflight('o1-mini', {
      deep: 'text-embedding-3-large',
    });
    const preflightDispatcher = createSelfConfigToolDispatcher({
      userId: ctx.user.id,
      currentBotId: ctx.defaultBot.id,
      repository: ctx.repository,
      registry: ctx.registry,
      modelTiers: preflight.tiers,
      modelTierPreflight: preflight,
      routineRuntime: { buildWebhookUrlForId: ctx.buildUrl },
    });

    const nonChatCreate = await preflightDispatcher.invoke('create_routine', {
      name: 'Embed Routine',
      prompt: 'Run embed.',
      triggerKind: 'webhook',
      modelTier: 'deep',
    });
    expect(nonChatCreate.ok).toBe(true);
    expect(nonChatCreate.message).toContain('non_chat_model');

    const fallbackCreate = await preflightDispatcher.invoke('create_routine', {
      name: 'Fallback Create Routine',
      prompt: 'Run fallback.',
      triggerKind: 'webhook',
      modelTier: 'fast',
    });
    expect(fallbackCreate.ok).toBe(true);
    expect(fallbackCreate.message.toLowerCase()).toContain('not configured');
    expect(fallbackCreate.message).toContain('missing_tool_use');
    expect(fallbackCreate.message).toContain('missing_vision');

    const fallbackRoutineId = (fallbackCreate.data as { routine: RoutineDto }).routine.id;
    const fallbackUpdate = await preflightDispatcher.invoke('update_routine', {
      routineId: fallbackRoutineId,
      modelTier: 'balanced',
    });
    expect(fallbackUpdate.ok).toBe(true);
    expect(fallbackUpdate.message.toLowerCase()).toContain('not configured');
    expect(fallbackUpdate.message).toContain('missing_tool_use');
    expect(fallbackUpdate.message).toContain('missing_vision');
  });

  it('propagates SessionOrchestrator modelTierPreflight into buildServer turn runs for create_routine and update_routine', async () => {
    const rig: ChatRig = await startChatRig({
      routinePollIntervalMs: 60_000,
      envOverrides: {
        BOTS_LLM_MODEL: 'o1-mini',
        BOTS_LLM_TIER_FAST: 'deepseek-r1',
        BOTS_LLM_TIER_DEEP: 'text-embedding-3-large',
      },
    });
    closers.push(() => rig.close());

    await sendOn(rig.first.client, rig.sessionId, 'Configure routines');
    const turn = await startedTurn(rig.runner, 0);

    const createdFast = await turn.request.selfConfigTools.invoke(
      'create_routine',
      {
        name: 'Fast Turn Routine',
        prompt: 'Quick summary.',
        triggerKind: 'webhook',
        modelTier: 'fast',
      },
    );
    expect(createdFast.ok).toBe(true);
    expect(createdFast.message).toContain('missing_vision');
    const routineId = (createdFast.data as { routine: RoutineDto }).routine.id;

    const updatedDeep = await turn.request.selfConfigTools.invoke(
      'update_routine',
      {
        routineId,
        modelTier: 'deep',
      },
    );
    expect(updatedDeep.ok).toBe(true);
    expect(updatedDeep.message).toContain('non_chat_model');

    const createdUnmapped = await turn.request.selfConfigTools.invoke(
      'create_routine',
      {
        name: 'Unmapped Turn Routine',
        prompt: 'Fallback check.',
        triggerKind: 'webhook',
        modelTier: 'balanced',
      },
    );
    expect(createdUnmapped.ok).toBe(true);
    expect(createdUnmapped.message.toLowerCase()).toContain('not configured');
    expect(createdUnmapped.message).toContain('missing_tool_use');
    expect(createdUnmapped.message).toContain('missing_vision');

    const updatedUnmapped = await turn.request.selfConfigTools.invoke(
      'update_routine',
      {
        routineId,
        modelTier: 'balanced',
      },
    );
    expect(updatedUnmapped.ok).toBe(true);
    expect(updatedUnmapped.message.toLowerCase()).toContain('not configured');
    expect(updatedUnmapped.message).toContain('missing_tool_use');
    expect(updatedUnmapped.message).toContain('missing_vision');

    turn.bindSession(`sdk-${randomUUID()}`);
    turn.text('Done.');
    turn.complete();
  });
});
