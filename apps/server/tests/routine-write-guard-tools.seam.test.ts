import { describe, expect, it, vi } from 'vitest';
import {
  createSelfConfigToolDispatcher,
  type SelfConfigToolContext,
  type SelfConfigToolResult,
} from '../src/mcp/self-config-mcp.js';
import { InMemoryMemoryProvider } from '../src/memory/in-memory-provider.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';

async function createToolRig(options?: {
  guardRoutineWrite?: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<SelfConfigToolResult | null>;
  disableMemory?: boolean;
}) {
  const repository = new InMemoryBotsRepository();
  const { user, defaultBot } = await repository.createUserWithDefaultBot({
    email: 'guard-tools@bots.local',
    passwordHash: 'hash',
    displayName: 'Guard Tester',
  });
  const derived = await repository.createDerivedBot({
    userId: user.id,
    name: 'Research Bot',
    systemPrompt: 'Initial research prompt',
    memoryNotes: 'Initial notes',
  });
  const broadcasts: Array<{ userId: string; event: string; payload: unknown }> = [];
  const registry = {
    broadcastToUser: (userId: string, event: string, payload: unknown) => {
      broadcasts.push({ userId, event, payload });
      return 1;
    },
  } as unknown as WsConnectionRegistry;
  const memoryProvider = options?.disableMemory
    ? undefined
    : new InMemoryMemoryProvider();
  const onBotMutated = vi.fn();
  const onContinuationRequested = vi.fn();

  const ctx: SelfConfigToolContext = {
    userId: user.id,
    currentBotId: defaultBot.id,
    repository,
    registry,
    memoryProvider,
    onBotMutated,
    onContinuationRequested,
    guardRoutineWrite: options?.guardRoutineWrite,
  };
  return {
    repository,
    user,
    defaultBot,
    derivedBot: derived.bot,
    memoryProvider,
    broadcasts,
    onBotMutated,
    onContinuationRequested,
    dispatcher: createSelfConfigToolDispatcher(ctx),
  };
}

describe('Self-Configuration Routine Write Guard tool seams', () => {
  it('guards memory_save and memory_delete only for scope="user" after validation & memoryProvider checks', async () => {
    const guard = vi.fn(
      async (): Promise<SelfConfigToolResult | null> => ({
        ok: false,
        code: 'APPROVAL_DENIED',
        message: 'Denied by user.',
      }),
    );

    // 1. Disabled memoryProvider returns MEMORY_UNAVAILABLE without invoking guard
    const disabledRig = await createToolRig({
      guardRoutineWrite: guard,
      disableMemory: true,
    });
    expect(
      await disabledRig.dispatcher.invoke('memory_save', {
        scope: 'user',
        content: 'Preference',
      }),
    ).toMatchObject({ ok: false, code: 'MEMORY_UNAVAILABLE' });
    expect(
      await disabledRig.dispatcher.invoke('memory_delete', {
        scope: 'user',
        memoryId: 'mem-1',
      }),
    ).toMatchObject({ ok: false, code: 'MEMORY_UNAVAILABLE' });
    expect(guard).not.toHaveBeenCalled();

    // 2. Validation failures return VALIDATION_ERROR without invoking guard
    const rig = await createToolRig({ guardRoutineWrite: guard });
    expect(
      await rig.dispatcher.invoke('memory_save', {
        scope: 'user',
        content: '   ',
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(
      await rig.dispatcher.invoke('memory_delete', {
        scope: 'user',
        memoryId: '',
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(guard).not.toHaveBeenCalled();

    // 3. Bot Memory (scope="bot") proceeds without invoking guard
    const botSaved = await rig.dispatcher.invoke('memory_save', {
      scope: 'bot',
      content: 'Private bot note',
    });
    expect(botSaved).toMatchObject({ ok: true, code: 'MEMORY_SAVED' });
    const botMemories = await rig.memoryProvider!.list({
      userId: rig.user.id,
      scope: 'bot',
      botId: rig.defaultBot.id,
    });
    expect(botMemories).toHaveLength(1);
    const botDeleted = await rig.dispatcher.invoke('memory_delete', {
      scope: 'bot',
      memoryId: botMemories[0]!.id,
    });
    expect(botDeleted).toMatchObject({ ok: true, code: 'MEMORY_DELETED' });
    expect(guard).not.toHaveBeenCalled();

    // 4. User Memory save & delete invoke guard and do not mutate or broadcast on denial
    rig.broadcasts.length = 0;
    const seededUserMem = await rig.memoryProvider!.save(
      { userId: rig.user.id, scope: 'user' },
      'Existing user preference',
    );
    const saveBlocked = await rig.dispatcher.invoke('memory_save', {
      scope: 'user',
      content: 'New user preference',
    });
    expect(saveBlocked).toEqual({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Denied by user.',
    });
    const deleteBlocked = await rig.dispatcher.invoke('memory_delete', {
      scope: 'user',
      memoryId: seededUserMem[0]!.id,
    });
    expect(deleteBlocked).toEqual({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Denied by user.',
    });
    expect(guard).toHaveBeenCalledTimes(2);
    expect(guard).toHaveBeenNthCalledWith(1, 'memory_save', {
      scope: 'user',
      content: 'New user preference',
    });
    expect(guard).toHaveBeenNthCalledWith(2, 'memory_delete', {
      scope: 'user',
      memoryId: seededUserMem[0]!.id,
    });
    expect(rig.broadcasts).toHaveLength(0);
    const userMemoriesAfter = await rig.memoryProvider!.list({
      userId: rig.user.id,
      scope: 'user',
    });
    expect(userMemoriesAfter.map((m) => m.content)).toEqual([
      'Existing user preference',
    ]);
  });

  it('guards update_self_bot only for systemPrompt/memoryNotes (including cross-Bot botId) after validation and existence check', async () => {
    const guard = vi.fn(
      async (): Promise<SelfConfigToolResult | null> => ({
        ok: false,
        code: 'APPROVAL_DENIED',
        message: 'Persona write denied.',
      }),
    );
    const rig = await createToolRig({ guardRoutineWrite: guard });

    // 1. Validation error does not invoke guard
    expect(
      await rig.dispatcher.invoke('update_self_bot', {}),
    ).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(guard).not.toHaveBeenCalled();

    // 2. Non-existent botId returns BOT_NOT_FOUND without invoking guard
    expect(
      await rig.dispatcher.invoke('update_self_bot', {
        botId: 'non-existent-bot',
        systemPrompt: 'Should fail before guard',
      }),
    ).toMatchObject({ ok: false, code: 'BOT_NOT_FOUND' });
    expect(guard).not.toHaveBeenCalled();

    // 3. Non-persona fields proceed without guard
    const nameUpdate = await rig.dispatcher.invoke('update_self_bot', {
      name: 'Renamed Main Bot',
      description: 'Updated description',
      modelTier: 'fast',
    });
    expect(nameUpdate).toMatchObject({ ok: true, code: 'BOT_UPDATED' });
    expect(guard).not.toHaveBeenCalled();

    // 4. systemPrompt & memoryNotes (including cross-Bot botId) invoke guard; denial blocks mutation & broadcasts
    rig.broadcasts.length = 0;
    rig.onBotMutated.mockClear();
    rig.onContinuationRequested.mockClear();

    const promptBlocked = await rig.dispatcher.invoke('update_self_bot', {
      systemPrompt: 'Hijacked persona',
      continueAfterApply: true,
    });
    expect(promptBlocked).toEqual({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Persona write denied.',
    });

    const crossBotNotesBlocked = await rig.dispatcher.invoke('update_self_bot', {
      botId: rig.derivedBot.id,
      memoryNotes: 'Injected notes',
    });
    expect(crossBotNotesBlocked).toEqual({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Persona write denied.',
    });

    expect(guard).toHaveBeenCalledTimes(2);
    expect(rig.broadcasts).toHaveLength(0);
    expect(rig.onBotMutated).not.toHaveBeenCalled();
    expect(rig.onContinuationRequested).not.toHaveBeenCalled();

    const defaultAfter = await rig.repository.findBotByIdForUser(
      rig.defaultBot.id,
      rig.user.id,
    );
    const derivedAfter = await rig.repository.findBotByIdForUser(
      rig.derivedBot.id,
      rig.user.id,
    );
    expect(defaultAfter?.systemPrompt).toBe(rig.defaultBot.systemPrompt);
    expect(derivedAfter?.memoryNotes).toBe('Initial notes');
  });

  it('guards reset_self_bot and delete_bot after precondition checks and leaves create_bot unguarded', async () => {
    const guard = vi.fn(
      async (): Promise<SelfConfigToolResult | null> => ({
        ok: false,
        code: 'APPROVAL_DENIED',
        message: 'Destructive routine write denied.',
      }),
    );
    const rig = await createToolRig({ guardRoutineWrite: guard });

    // 1. Precondition failures return normal error codes without invoking guard
    expect(
      await rig.dispatcher.invoke('reset_self_bot', { confirmReset: false }),
    ).toMatchObject({ ok: false, code: 'USER_CONFIRMATION_REQUIRED' });
    expect(
      await rig.dispatcher.invoke('reset_self_bot', {
        botId: 'missing-bot',
        confirmReset: true,
      }),
    ).toMatchObject({ ok: false, code: 'BOT_NOT_FOUND' });
    expect(
      await rig.dispatcher.invoke('delete_bot', {
        botId: rig.derivedBot.id,
        userConfirmed: false,
      }),
    ).toMatchObject({ ok: false, code: 'USER_CONFIRMATION_REQUIRED' });
    expect(
      await rig.dispatcher.invoke('delete_bot', {
        botId: 'missing-bot',
        userConfirmed: true,
      }),
    ).toMatchObject({ ok: false, code: 'BOT_NOT_FOUND' });
    expect(
      await rig.dispatcher.invoke('delete_bot', {
        botId: rig.defaultBot.id,
        userConfirmed: true,
      }),
    ).toMatchObject({ ok: false, code: 'DEFAULT_BOT_PROTECTED' });
    expect(guard).not.toHaveBeenCalled();

    // 2. create_bot is out of scope and proceeds without invoking guard
    const created = await rig.dispatcher.invoke('create_bot', {
      name: 'Helper Bot',
      systemPrompt: 'Help with tasks',
    });
    expect(created).toMatchObject({ ok: true, code: 'BOT_CREATED' });
    expect(guard).not.toHaveBeenCalled();

    // 3. Valid reset_self_bot & delete_bot invoke guard; denial blocks mutation & broadcasts
    rig.broadcasts.length = 0;
    const resetBlocked = await rig.dispatcher.invoke('reset_self_bot', {
      botId: rig.derivedBot.id,
      confirmReset: true,
    });
    expect(resetBlocked).toEqual({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Destructive routine write denied.',
    });

    const deleteBlocked = await rig.dispatcher.invoke('delete_bot', {
      botId: rig.derivedBot.id,
      userConfirmed: true,
    });
    expect(deleteBlocked).toEqual({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Destructive routine write denied.',
    });

    expect(guard).toHaveBeenCalledTimes(2);
    expect(rig.broadcasts).toHaveLength(0);
    const derivedAfter = await rig.repository.findBotByIdForUser(
      rig.derivedBot.id,
      rig.user.id,
    );
    expect(derivedAfter).not.toBeNull();
    expect(derivedAfter?.systemPrompt).toBe('Initial research prompt');
    expect(derivedAfter?.memoryNotes).toBe('Initial notes');
  });

  it('includes a static Routine Write Guard guideline bullet in # Self-Configuration Guidelines', () => {
    const prompt = buildBotSystemPrompt({
      id: 'bot-1',
      userId: 'user-1',
      name: 'Main Bot',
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
      connectorIds: [],
      skillIds: [],
      secretIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const sectionStart = prompt.indexOf('# Self-Configuration Guidelines');
    const runtimeStart = prompt.indexOf('# Runtime Context');
    expect(sectionStart).toBeGreaterThan(-1);
    expect(runtimeStart).toBeGreaterThan(sectionStart);
    const selfConfigSection = prompt.slice(sectionStart, runtimeStart);
    expect(selfConfigSection).toMatch(/Routine Write Guard|guarded Routine/i);
    expect(selfConfigSection).toMatch(/User Memory/i);
    expect(selfConfigSection).toMatch(/persona/i);
  });
});
