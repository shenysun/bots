import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createBotsClient, type BotsClient } from '@bots/client-core';
import type { BotDto, RoutineDto, RoutineTarget } from '@bots/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv, type RunBudgetDefaults } from '../src/config/env.js';
import {
  createSelfConfigToolDispatcher,
  type SelfConfigToolContext,
  type SelfConfigToolName,
  type SelfConfigToolResult,
} from '../src/mcp/self-config-mcp.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';
import { waitFor } from './support/async.js';
import { createRecordingPlatformBridge } from './support/node-platform-bridge.js';

async function createBudgetToolRig(options?: {
  guardRoutineWrite?: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<SelfConfigToolResult | null>;
  runBudgetDefaults?: RunBudgetDefaults;
}) {
  const repository = new InMemoryBotsRepository();
  const { user, defaultBot } = await repository.createUserWithDefaultBot({
    email: `budget-${randomUUID()}@bots.local`,
    passwordHash: 'hash',
    displayName: 'Budget Tester',
  });
  const broadcasts: Array<{ userId: string; event: string; payload: unknown }> = [];
  const registry = {
    broadcastToUser: (userId: string, event: string, payload: unknown) => {
      broadcasts.push({ userId, event, payload });
      return 1;
    },
  } as unknown as WsConnectionRegistry;
  const ctx: SelfConfigToolContext = {
    userId: user.id,
    currentBotId: defaultBot.id,
    repository,
    registry,
    guardRoutineWrite: options?.guardRoutineWrite,
    runBudgetDefaults: options?.runBudgetDefaults,
  };
  const seedWebhookRoutine = (
    name: string,
    target: RoutineTarget,
    caps?: { maxSteps?: number | null; maxSpendUsd?: number | null },
  ) =>
    repository.createRoutine({
      userId: user.id,
      name,
      prompt: 'Run',
      target,
      maxSteps: caps?.maxSteps,
      maxSpendUsd: caps?.maxSpendUsd,
      trigger: { kind: 'webhook', tokenPrefix: 'tok' },
      webhookTokenHash: 'hash',
      enabled: true,
      nextRunAt: null,
    });
  return {
    repository,
    user,
    defaultBot,
    broadcasts,
    seedWebhookRoutine,
    dispatcher: createSelfConfigToolDispatcher(ctx),
  };
}

describe('Self-Configuration Run Budget caps', () => {
  it('supports Bot maxSteps/maxSpendUsd CRUD, validation, list_bots, reset_self_bot, and Bot Listing omission', async () => {
    const rig = await createBudgetToolRig();

    for (const invalidArgs of [
      { name: 'Bad', systemPrompt: 'p', maxSteps: 0 },
      { name: 'Bad', systemPrompt: 'p', maxSteps: 201 },
      { name: 'Bad', systemPrompt: 'p', maxSteps: 10.5 },
      { name: 'Bad', systemPrompt: 'p', maxSpendUsd: 0 },
      { name: 'Bad', systemPrompt: 'p', maxSpendUsd: 0.005 },
      { name: 'Bad', systemPrompt: 'p', maxSpendUsd: 1000.01 },
    ]) {
      expect(await rig.dispatcher.invoke('create_bot', invalidArgs)).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
      });
    }
    for (const invalidPatch of [
      { maxSteps: 0 },
      { maxSteps: 201 },
      { maxSteps: 3.2 },
      { maxSpendUsd: 0 },
      { maxSpendUsd: 1001 },
    ]) {
      expect(await rig.dispatcher.invoke('update_self_bot', invalidPatch)).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
      });
    }

    const created = await rig.dispatcher.invoke('create_bot', {
      name: 'Budgeted Researcher',
      systemPrompt: 'Research within budget.',
      maxSteps: 35,
      maxSpendUsd: 2.5,
    });
    expect(created).toMatchObject({ ok: true, code: 'BOT_CREATED' });
    const createdBot = (created.data as { bot: BotDto }).bot;
    expect(createdBot).toMatchObject({ maxSteps: 35, maxSpendUsd: 2.5 });

    const listed = await rig.dispatcher.invoke('list_bots', {});
    const listedBots = (listed.data as { bots: Array<{ id: string; maxSteps: number | null; maxSpendUsd: number | null }> }).bots;
    expect(listedBots.find((b) => b.id === createdBot.id)).toMatchObject({
      maxSteps: 35,
      maxSpendUsd: 2.5,
    });

    const updated = await rig.dispatcher.invoke('update_self_bot', {
      botId: createdBot.id,
      maxSteps: 12,
      maxSpendUsd: 0.75,
    });
    expect(updated).toMatchObject({ ok: true, code: 'BOT_UPDATED' });
    expect((updated.data as { bot: BotDto }).bot).toMatchObject({ maxSteps: 12, maxSpendUsd: 0.75 });

    const cleared = await rig.dispatcher.invoke('update_self_bot', {
      botId: createdBot.id,
      maxSteps: null,
      maxSpendUsd: null,
    });
    expect((cleared.data as { bot: BotDto }).bot).toMatchObject({ maxSteps: null, maxSpendUsd: null });

    // Marketplace Bot Listing preview/publish/install omit maxSteps & maxSpendUsd
    await rig.dispatcher.invoke('update_self_bot', {
      botId: createdBot.id,
      maxSteps: 42,
      maxSpendUsd: 3.25,
    });
    const preview = await rig.repository.previewListing(createdBot.id, rig.user.id);
    expect('maxSteps' in preview).toBe(false);
    expect('maxSpendUsd' in preview).toBe(false);
    const published = await rig.repository.publishListing(createdBot.id, rig.user.id);
    expect('maxSteps' in published).toBe(false);
    expect('maxSpendUsd' in published).toBe(false);

    const { user: installer } = await rig.repository.createUserWithDefaultBot({
      email: `installer-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Installer',
    });
    const installed = await rig.repository.installListing(published.id, installer.id);
    expect(installed.bot.maxSteps).toBeNull();
    expect(installed.bot.maxSpendUsd).toBeNull();

    // reset_self_bot clears maxSteps & maxSpendUsd back to null
    const reset = await rig.dispatcher.invoke('reset_self_bot', {
      botId: createdBot.id,
      confirmReset: true,
    });
    expect(reset).toMatchObject({ ok: true, code: 'BOT_RESET' });
    expect((reset.data as { bot: BotDto }).bot).toMatchObject({ maxSteps: null, maxSpendUsd: null });
  });

  it('supports Routine maxSteps/maxSpendUsd CRUD and validation on create_routine and update_routine', async () => {
    const rig = await createBudgetToolRig();

    for (const bad of [{ maxSteps: 0 }, { maxSteps: 201 }, { maxSteps: 5.5 }, { maxSpendUsd: 0 }, { maxSpendUsd: 0.001 }, { maxSpendUsd: 1000.01 }]) {
      expect(
        await rig.dispatcher.invoke('create_routine', {
          name: 'Bad Routine',
          prompt: 'Do work',
          triggerKind: 'webhook',
          ...bad,
        }),
      ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    }

    const created = await rig.dispatcher.invoke('create_routine', {
      name: 'Hourly Digest',
      prompt: 'Summarize inbox',
      triggerKind: 'webhook',
      maxSteps: 15,
      maxSpendUsd: 0.8,
    });
    expect(created).toMatchObject({ ok: true, code: 'ROUTINE_CREATED' });
    const routine = (created.data as { routine: RoutineDto }).routine;
    expect(routine).toMatchObject({ maxSteps: 15, maxSpendUsd: 0.8 });

    const listed = await rig.dispatcher.invoke('list_routines', {});
    expect((listed.data as { routines: RoutineDto[] }).routines.find((r) => r.id === routine.id)).toMatchObject({
      maxSteps: 15,
      maxSpendUsd: 0.8,
    });

    for (const bad of [{ maxSteps: 0 }, { maxSteps: 201 }, { maxSpendUsd: 0 }, { maxSpendUsd: 1000.5 }]) {
      expect(await rig.dispatcher.invoke('update_routine', { routineId: routine.id, ...bad })).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
      });
    }

    const updated = await rig.dispatcher.invoke('update_routine', {
      routineId: routine.id,
      maxSteps: 30,
      maxSpendUsd: 2.25,
    });
    expect((updated.data as { routine: RoutineDto }).routine).toMatchObject({ maxSteps: 30, maxSpendUsd: 2.25 });

    const cleared = await rig.dispatcher.invoke('update_routine', {
      routineId: routine.id,
      maxSteps: null,
      maxSpendUsd: null,
    });
    expect((cleared.data as { routine: RoutineDto }).routine).toMatchObject({ maxSteps: null, maxSpendUsd: null });
  });

  it('guards update_self_bot and create_bot against budget self-escalation while allowing tightening', async () => {
    const denyResult: SelfConfigToolResult = {
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Budget escalation denied.',
    };
    const guard = vi.fn(async (): Promise<SelfConfigToolResult | null> => denyResult);
    const rig = await createBudgetToolRig({ guardRoutineWrite: guard });

    // Preconditions fail before guard
    expect(await rig.dispatcher.invoke('update_self_bot', { maxSteps: 999 })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(await rig.dispatcher.invoke('update_self_bot', { botId: 'missing-bot', maxSteps: 100 })).toMatchObject({ ok: false, code: 'BOT_NOT_FOUND' });
    expect(await rig.dispatcher.invoke('create_bot', { name: 'Bad', systemPrompt: 'p', maxSteps: 999 })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(guard).not.toHaveBeenCalled();

    // Tightening and leaving unchanged pass without guard
    expect(await rig.dispatcher.invoke('update_self_bot', { maxSteps: 20, maxSpendUsd: 1 })).toMatchObject({ ok: true, code: 'BOT_UPDATED' });
    expect(await rig.dispatcher.invoke('update_self_bot', { maxSteps: 10, maxSpendUsd: 0.5 })).toMatchObject({ ok: true, code: 'BOT_UPDATED' });
    expect(await rig.dispatcher.invoke('update_self_bot', { maxSteps: 10, maxSpendUsd: 0.5 })).toMatchObject({ ok: true, code: 'BOT_UPDATED' });
    expect(guard).not.toHaveBeenCalled();

    // Raising or clearing stricter cap invokes guard and blocks mutation/broadcasts
    rig.broadcasts.length = 0;
    expect(await rig.dispatcher.invoke('update_self_bot', { maxSteps: 15 })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_self_bot', { maxSpendUsd: 0.75 })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_self_bot', { maxSteps: null })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_self_bot', { maxSpendUsd: null })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(4);
    expect(rig.broadcasts).toHaveLength(0);
    expect(await rig.repository.findBotByIdForUser(rig.defaultBot.id, rig.user.id)).toMatchObject({ maxSteps: 10, maxSpendUsd: 0.5 });

    // Combined persona + budget mutation invokes guard once
    guard.mockClear();
    expect(await rig.dispatcher.invoke('update_self_bot', { systemPrompt: 'Changed', maxSteps: 100 })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(1);

    // Clearing looser maxSteps (80 -> null) passes; clearing $5 -> null when interactive default is unlimited is guarded
    guard.mockClear();
    const { bot: looseBot } = await rig.repository.createDerivedBot({
      userId: rig.user.id,
      name: 'Loose Bot',
      systemPrompt: 'Prompt',
      maxSteps: 80,
      maxSpendUsd: 5,
    });
    expect(await rig.dispatcher.invoke('update_self_bot', { botId: looseBot.id, maxSteps: null })).toMatchObject({ ok: true, code: 'BOT_UPDATED' });
    expect(guard).not.toHaveBeenCalled();
    expect(await rig.dispatcher.invoke('update_self_bot', { botId: looseBot.id, maxSpendUsd: null })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(1);

    // On bot inheriting null, setting cap looser than routine default (20 / $1.00) is guarded
    guard.mockClear();
    const { bot: defaultBot2 } = await rig.repository.createDerivedBot({
      userId: rig.user.id,
      name: 'Default Bot',
      systemPrompt: 'Prompt',
    });
    expect(await rig.dispatcher.invoke('update_self_bot', { botId: defaultBot2.id, maxSteps: 30 })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_self_bot', { botId: defaultBot2.id, maxSpendUsd: 2 })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(2);

    // create_bot: omitted, null, or <= stricter default passes; > server default is guarded
    guard.mockClear();
    expect(await rig.dispatcher.invoke('create_bot', { name: 'Tight', systemPrompt: 'p', maxSteps: 20, maxSpendUsd: 1 })).toMatchObject({ ok: true, code: 'BOT_CREATED' });
    expect(await rig.dispatcher.invoke('create_bot', { name: 'Inherit', systemPrompt: 'p', maxSteps: null, maxSpendUsd: null })).toMatchObject({ ok: true, code: 'BOT_CREATED' });
    expect(guard).not.toHaveBeenCalled();

    rig.broadcasts.length = 0;
    expect(await rig.dispatcher.invoke('create_bot', { name: 'EscSteps', systemPrompt: 'p', maxSteps: 21 })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('create_bot', { name: 'EscSpend', systemPrompt: 'p', maxSpendUsd: 1.01 })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(rig.broadcasts).toHaveLength(0);
  });

  it('guards create_routine and update_routine against budget self-escalation respecting Bot/Group inheritance', async () => {
    const denyResult: SelfConfigToolResult = {
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Routine budget escalation denied.',
    };
    const guard = vi.fn(async (): Promise<SelfConfigToolResult | null> => denyResult);
    const rig = await createBudgetToolRig({ guardRoutineWrite: guard });

    // Preconditions fail before guard
    expect(
      await rig.dispatcher.invoke('create_routine', {
        name: 'Bad Target',
        prompt: 'p',
        triggerKind: 'webhook',
        targetType: 'bot',
        targetId: 'missing-bot',
        maxSteps: 100,
      }),
    ).toMatchObject({ ok: false, code: 'TARGET_NOT_FOUND' });
    expect(await rig.dispatcher.invoke('update_routine', { routineId: 'missing-routine', maxSteps: 100 })).toMatchObject({ ok: false, code: 'ROUTINE_NOT_FOUND' });
    expect(guard).not.toHaveBeenCalled();

    // create_routine: omitted or <= routine default (20 / $1.00) passes
    const tightCreated = await rig.dispatcher.invoke('create_routine', {
      name: 'Tight Routine',
      prompt: 'Run safely',
      triggerKind: 'webhook',
      maxSteps: 15,
      maxSpendUsd: 0.75,
    });
    expect(tightCreated).toMatchObject({ ok: true, code: 'ROUTINE_CREATED' });
    const tightRoutine = (tightCreated.data as { routine: RoutineDto }).routine;
    expect(await rig.dispatcher.invoke('create_routine', { name: 'Default', prompt: 'Run', triggerKind: 'webhook' })).toMatchObject({ ok: true, code: 'ROUTINE_CREATED' });
    expect(guard).not.toHaveBeenCalled();

    // create_routine: explicit cap > routine default invokes guard
    rig.broadcasts.length = 0;
    expect(await rig.dispatcher.invoke('create_routine', { name: 'LooseS', prompt: 'Run', triggerKind: 'webhook', maxSteps: 21 })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('create_routine', { name: 'LooseD', prompt: 'Run', triggerKind: 'webhook', maxSpendUsd: 1.5 })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(rig.broadcasts).toHaveLength(0);

    // update_routine: tightening & unchanged pass
    guard.mockClear();
    expect(await rig.dispatcher.invoke('update_routine', { routineId: tightRoutine.id, maxSteps: 10, maxSpendUsd: 0.5 })).toMatchObject({ ok: true, code: 'ROUTINE_UPDATED' });
    expect(await rig.dispatcher.invoke('update_routine', { routineId: tightRoutine.id, maxSteps: 10, maxSpendUsd: 0.5 })).toMatchObject({ ok: true, code: 'ROUTINE_UPDATED' });
    expect(guard).not.toHaveBeenCalled();

    // update_routine: raising or clearing stricter cap invokes guard
    rig.broadcasts.length = 0;
    expect(await rig.dispatcher.invoke('update_routine', { routineId: tightRoutine.id, maxSteps: 12 })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_routine', { routineId: tightRoutine.id, maxSpendUsd: 0.6 })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_routine', { routineId: tightRoutine.id, maxSteps: null })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_routine', { routineId: tightRoutine.id, maxSpendUsd: null })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(4);
    expect(rig.broadcasts).toHaveLength(0);

    // Target Bot with strict override (8 / $0.40): raising inheriting routine above Bot cap is guarded
    guard.mockClear();
    const { bot: strictBot } = await rig.repository.createDerivedBot({
      userId: rig.user.id,
      name: 'Strict Bot',
      systemPrompt: 'Prompt',
      maxSteps: 8,
      maxSpendUsd: 0.4,
    });
    const strictTargetRoutine = await rig.seedWebhookRoutine('Inherits Strict', { type: 'bot', id: strictBot.id });
    expect(await rig.dispatcher.invoke('update_routine', { routineId: strictTargetRoutine.id, maxSteps: 12 })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_routine', { routineId: strictTargetRoutine.id, maxSpendUsd: 0.6 })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(2);

    // Target Bot with loose override (60 / $4): clearing stricter routine cap (30 / $2 -> null) inherits Bot cap and is guarded
    guard.mockClear();
    const { bot: looseBot } = await rig.repository.createDerivedBot({
      userId: rig.user.id,
      name: 'Loose Bot 2',
      systemPrompt: 'Prompt',
      maxSteps: 60,
      maxSpendUsd: 4,
    });
    const cappedOnLoose = await rig.seedWebhookRoutine('Capped On Loose', { type: 'bot', id: looseBot.id }, { maxSteps: 30, maxSpendUsd: 2 });
    expect(await rig.dispatcher.invoke('update_routine', { routineId: cappedOnLoose.id, maxSteps: null })).toEqual(denyResult);
    expect(await rig.dispatcher.invoke('update_routine', { routineId: cappedOnLoose.id, maxSpendUsd: null })).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(2);

    // Group target with only inheriting members: clearing loose routine cap (40 / $3 -> null) inherits routine default (20 / $1) -> tightening, passes
    guard.mockClear();
    const { bot: inheritingBot } = await rig.repository.createDerivedBot({
      userId: rig.user.id,
      name: 'Inheriting Bot',
      systemPrompt: 'Prompt',
    });
    const defaultGroup = await rig.repository.createGroup({
      userId: rig.user.id,
      name: 'Default Ops Group',
      memberBotIds: [rig.defaultBot.id, inheritingBot.id],
    });
    const looseDefaultGroupRoutine = await rig.seedWebhookRoutine(
      'Loose Default Group',
      { type: 'group', id: defaultGroup.id },
      { maxSteps: 40, maxSpendUsd: 3 },
    );
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: looseDefaultGroupRoutine.id,
        maxSteps: null,
        maxSpendUsd: null,
      }),
    ).toMatchObject({ ok: true, code: 'ROUTINE_UPDATED' });
    expect(guard).not.toHaveBeenCalled();

    // Group target with a looser member (60 / $4): clearing routine cap (40 / $3 -> null) escalates and MUST be guarded
    guard.mockClear();
    const looseGroup = await rig.repository.createGroup({
      userId: rig.user.id,
      name: 'Loose Ops Group',
      memberBotIds: [rig.defaultBot.id, looseBot.id],
    });
    const cappedLooseGroupRoutine = await rig.seedWebhookRoutine(
      'Capped Loose Group',
      { type: 'group', id: looseGroup.id },
      { maxSteps: 40, maxSpendUsd: 3 },
    );
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: cappedLooseGroupRoutine.id,
        maxSteps: null,
      }),
    ).toEqual(denyResult);
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: cappedLooseGroupRoutine.id,
        maxSpendUsd: null,
      }),
    ).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(2);

    // Group target with a stricter member (8 / $0.40): raising inheriting routine above strict member cap is guarded; tightening passes
    guard.mockClear();
    const strictGroup = await rig.repository.createGroup({
      userId: rig.user.id,
      name: 'Strict Ops Group',
      memberBotIds: [rig.defaultBot.id, strictBot.id],
    });
    const inheritingStrictGroupRoutine = await rig.seedWebhookRoutine(
      'Inheriting Strict Group',
      { type: 'group', id: strictGroup.id },
    );
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: inheritingStrictGroupRoutine.id,
        maxSteps: 12,
      }),
    ).toEqual(denyResult);
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: inheritingStrictGroupRoutine.id,
        maxSpendUsd: 0.6,
      }),
    ).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(2);
    guard.mockClear();
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: inheritingStrictGroupRoutine.id,
        maxSteps: 8,
        maxSpendUsd: 0.4,
      }),
    ).toMatchObject({ ok: true, code: 'ROUTINE_UPDATED' });
    expect(guard).not.toHaveBeenCalled();

    // Group target mentionBotIds narrowing from [strictBot, looseBot] (8 / $0.40) to [looseBot] (60 / $4) without cap fields is guarded
    guard.mockClear();
    const mixedGroup = await rig.repository.createGroup({
      userId: rig.user.id,
      name: 'Mixed Ops Group',
      memberBotIds: [strictBot.id, looseBot.id],
    });
    const mentionedMixedRoutine = await rig.seedWebhookRoutine(
      'Mentioned Mixed Group',
      { type: 'group', id: mixedGroup.id, mentionBotIds: [strictBot.id, looseBot.id] },
    );
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: mentionedMixedRoutine.id,
        mentionBotIds: [looseBot.id],
      }),
    ).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(1);

    // Retargeting a Routine with null caps from a strict Bot (8 / $0.40) to a looser Bot (60 / $4) or loose Group without cap fields MUST be guarded
    guard.mockClear();
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: strictTargetRoutine.id,
        targetType: 'bot',
        targetId: looseBot.id,
      }),
    ).toEqual(denyResult);
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: strictTargetRoutine.id,
        targetType: 'group',
        targetId: looseGroup.id,
      }),
    ).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(2);

    // Retargeting from loose Bot to strict Bot (tightening) OR retargeting with explicit tight caps passes without guard
    guard.mockClear();
    const inheritingLooseRoutine = await rig.seedWebhookRoutine(
      'Inherits Loose',
      { type: 'bot', id: looseBot.id },
    );
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: inheritingLooseRoutine.id,
        targetType: 'bot',
        targetId: strictBot.id,
      }),
    ).toMatchObject({ ok: true, code: 'ROUTINE_UPDATED' });
    expect(
      await rig.dispatcher.invoke('update_routine', {
        routineId: strictTargetRoutine.id,
        targetType: 'bot',
        targetId: looseBot.id,
        maxSteps: 8,
        maxSpendUsd: 0.4,
      }),
    ).toMatchObject({ ok: true, code: 'ROUTINE_UPDATED' });
    expect(guard).not.toHaveBeenCalled();

    // create_routine targeting a Group with a looser member (60 / $4): omitted caps inherit > routine defaults (guarded); explicit safe caps pass
    guard.mockClear();
    expect(
      await rig.dispatcher.invoke('create_routine', {
        name: 'Loose Group Routine',
        prompt: 'Run',
        triggerKind: 'webhook',
        targetType: 'group',
        targetId: looseGroup.id,
      }),
    ).toEqual(denyResult);
    expect(guard).toHaveBeenCalledTimes(1);
    guard.mockClear();
    expect(
      await rig.dispatcher.invoke('create_routine', {
        name: 'Safe Loose Group Routine',
        prompt: 'Run',
        triggerKind: 'webhook',
        targetType: 'group',
        targetId: looseGroup.id,
        maxSteps: 15,
        maxSpendUsd: 0.75,
      }),
    ).toMatchObject({ ok: true, code: 'ROUTINE_CREATED' });
    expect(guard).not.toHaveBeenCalled();
  });

  describe('server env runBudgetDefaults wiring into live guarded Routine runs', () => {
    let serverCtx: BotsServerContext | null = null;
    const clients: BotsClient[] = [];

    afterEach(async () => {
      for (const c of clients) c.dispose();
      clients.length = 0;
      if (serverCtx) {
        await serverCtx.app.close();
        serverCtx = null;
      }
    });

    it('uses configured BOTS_RUN_ROUTINE_* env defaults in Routine Write Guard during live routines.runNow', async () => {
      const env = parseServerEnv({
        NODE_ENV: 'test',
        SESSION_SECRET: 'test-secret-value-at-least-16',
        BOTS_SESSION_LEASE_TTL_MS: '60000',
        BOTS_RUN_ROUTINE_MAX_STEPS: '12',
        BOTS_RUN_ROUTINE_MAX_SPEND_USD: '0.5',
      });
      const repository = new InMemoryBotsRepository();
      const recordedResults: Array<{ name: SelfConfigToolName; result: SelfConfigToolResult }> = [];
      const plannedCalls: Array<{ name: SelfConfigToolName; args: unknown }> = [
        { name: 'create_routine', args: { name: 'Within Default', prompt: 'Ok', triggerKind: 'webhook', maxSteps: 10, maxSpendUsd: 0.5 } },
        { name: 'create_routine', args: { name: 'Above Default', prompt: 'Escalated', triggerKind: 'webhook', maxSteps: 15 } },
      ];

      const runner: InferenceRunner = {
        async *runTurn(request: InferenceRunRequest): AsyncIterable<InferenceStreamEvent> {
          yield { type: 'session_id', sessionId: request.resumeSessionId ?? `sdk-${randomUUID()}` };
          for (const call of plannedCalls) {
            const result = await request.selfConfigTools.invoke(call.name, call.args);
            recordedResults.push({ name: call.name, result });
          }
          yield { type: 'text_delta', delta: 'Done.' };
          yield {
            type: 'completed',
            message: { id: randomUUID(), role: 'assistant', content: 'Done.', createdAt: new Date().toISOString() },
          };
        },
      };

      serverCtx = await buildServer({ env, repository, inferenceRunner: runner });
      await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
      const addr = serverCtx.app.server.address() as AddressInfo;

      const client = createBotsClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
        bridge: createRecordingPlatformBridge().bridge,
      });
      clients.push(client);
      await client.register({
        email: `budget-live-${randomUUID()}@bots.local`,
        password: 'password123',
        displayName: 'Budget Live Tester',
      });
      const botId = client.getState().selectedSessionId!;
      const userId = client.getState().user!.id;

      const routine = await repository.createRoutine({
        userId,
        name: 'Guarded Routine',
        prompt: 'Check budgets',
        target: { type: 'bot', id: botId },
        trigger: { kind: 'webhook', tokenPrefix: 'tok' },
        webhookTokenHash: 'hash',
        enabled: true,
        nextRunAt: null,
      });

      await client.runRoutineNow(routine.id);

      await waitFor(() => client.getState().attentionItems.length === 1);
      const pending = client.getState().attentionItems[0]!;
      expect(pending.category).toBe('routine_write');
      expect(pending.toolName).toBe('create_routine');
      await client.ws.call('chat.approval.resolve', {
        sessionId: pending.sessionId,
        runId: pending.runId,
        approvalId: pending.approvalId,
        decision: 'deny',
      });

      await waitFor(() => recordedResults.length === 2 && !client.getState().activeRunBySessionId[botId]);
      expect(recordedResults[0]!.result).toMatchObject({ ok: true, code: 'ROUTINE_CREATED' });
      expect(recordedResults[1]!.result).toMatchObject({ ok: false, code: 'APPROVAL_DENIED' });
    });
  });

  it('documents Run Budget maxSteps/maxSpendUsd, null inheritance, and Routine Write Guard boundary in system prompt', () => {
    const prompt = buildBotSystemPrompt({
      id: 'bot-budget',
      userId: 'user-1',
      name: 'Budget Bot',
      description: '',
      avatar: 'sparkles',
      systemPrompt: 'Be helpful.',
      memoryNotes: '',
      isDefault: true,
      executionEnabled: false,
      webSearchEnabled: false,
      targetPreference: 'auto',
      preferredMachineId: null,
      modelTier: null,
      maxSteps: null,
      maxSpendUsd: null,
      connectorIds: [],
      secretIds: [],
      skillIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const sectionStart = prompt.indexOf('# Self-Configuration Guidelines');
    const runtimeStart = prompt.indexOf('# Runtime Context');
    expect(sectionStart).toBeGreaterThan(-1);
    expect(runtimeStart).toBeGreaterThan(sectionStart);
    const selfConfigSection = prompt.slice(sectionStart, runtimeStart);

    expect(selfConfigSection).toContain('maxSteps');
    expect(selfConfigSection).toContain('maxSpendUsd');
    expect(selfConfigSection).toMatch(/1\.\.200/);
    expect(selfConfigSection).toMatch(/0\.01\.\.1000/);
    expect(selfConfigSection).toMatch(/null.*inherit/i);
    expect(selfConfigSection).toMatch(/never disables|does not disable/i);
    expect(selfConfigSection).toMatch(/Routine Write Guard.*(maxSteps|maxSpendUsd|budget)/is);
    expect(selfConfigSection).toMatch(/create_bot.*create_routine/i);
    expect(selfConfigSection).toMatch(/update_self_bot.*update_routine/i);
  });
});
