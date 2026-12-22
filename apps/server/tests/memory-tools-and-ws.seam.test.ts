import { describe, expect, it, vi } from 'vitest';
import { InMemoryMemoryProvider } from '../src/memory/in-memory-provider.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { handleMemoriesDelete, handleMemoriesList } from '../src/ws/memory-handlers.js';

describe('Memory MCP tools & WS handlers', () => {
  async function setup() {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'mem@example.com',
      passwordHash: 'hash',
      displayName: 'Memory User',
    });
    const derived = await repository.createDerivedBot({
      userId: user.id,
      name: 'Coder',
      systemPrompt: 'Code helper',
    });
    const registry = new WsConnectionRegistry();
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    vi.spyOn(registry, 'broadcastToUser').mockImplementation(
      (_userId, event, payload) => {
        broadcasts.push({ event, payload });
        return 1;
      },
    );
    const memoryProvider = new InMemoryMemoryProvider();
    return {
      repository,
      user,
      defaultBot,
      derivedBot: derived.bot,
      registry,
      broadcasts,
      memoryProvider,
    };
  }

  it('saves, searches, deletes User and Bot memories and broadcasts memories.updated', async () => {
    const { repository, user, defaultBot, registry, broadcasts, memoryProvider } =
      await setup();
    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry,
      memoryProvider,
    });

    const saveUser = await dispatcher.invoke('memory_save', {
      scope: 'user',
      content: 'Prefers concise Chinese answers',
      category: 'preference',
    });
    expect(saveUser.ok).toBe(true);
    expect(broadcasts.at(-1)?.event).toBe('memories.updated');

    const saveBot = await dispatcher.invoke('memory_save', {
      scope: 'bot',
      content: 'Use pnpm check before commit',
      category: 'workflow',
    });
    expect(saveBot.ok).toBe(true);

    const searchAll = await dispatcher.invoke('memory_search', {
      scope: 'all',
      query: 'pnpm',
    });
    expect(searchAll.ok).toBe(true);
    const data = searchAll.data as {
      memories: Array<{ id: string; scope: string; content: string }>;
    };
    expect(data.memories).toHaveLength(1);
    expect(data.memories[0]?.scope).toBe('bot');

    const del = await dispatcher.invoke('memory_delete', {
      scope: 'bot',
      memoryId: data.memories[0]!.id,
    });
    expect(del.ok).toBe(true);
    expect(
      await memoryProvider.list({
        userId: user.id,
        scope: 'bot',
        botId: defaultBot.id,
      }),
    ).toEqual([]);
    expect(
      await memoryProvider.list({ userId: user.id, scope: 'user' }),
    ).toHaveLength(1);
  });

  it('reset_self_bot clears Bot Memory without touching User Memory', async () => {
    const { repository, user, defaultBot, registry, memoryProvider } =
      await setup();
    await memoryProvider.save(
      { userId: user.id, scope: 'user' },
      'Account-wide preference',
    );
    await memoryProvider.save(
      { userId: user.id, scope: 'bot', botId: defaultBot.id },
      'Bot-only project detail',
    );

    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry,
      memoryProvider,
    });
    const res = await dispatcher.invoke('reset_self_bot', {
      confirmReset: true,
    });
    expect(res.ok).toBe(true);
    expect(
      await memoryProvider.list({
        userId: user.id,
        scope: 'bot',
        botId: defaultBot.id,
      }),
    ).toEqual([]);
    expect(
      await memoryProvider.list({ userId: user.id, scope: 'user' }),
    ).toHaveLength(1);
  });

  it('handles memories.list and memories.delete over WS with ownership validation', async () => {
    const { repository, user, derivedBot, registry, broadcasts, memoryProvider } =
      await setup();
    const [uMem] = await memoryProvider.save(
      { userId: user.id, scope: 'user' },
      'Likes dark theme',
    );
    const [bMem] = await memoryProvider.save(
      { userId: user.id, scope: 'bot', botId: derivedBot.id },
      'Uses Vitest',
    );

    const runHandler = async (
      fn: typeof handleMemoriesList,
      rawParams: unknown,
    ): Promise<{
      okData: unknown;
      errRes: { code: string; message: string } | null;
    }> => {
      let okData: unknown = null;
      let errRes: { code: string; message: string } | null = null;
      await fn({
        conn: {
          userId: user.id,
        },
        repository,
        registry,
        memoryProvider,
        reply: {
          ok: (d) => {
            okData = d;
          },
          error: (code, message) => {
            errRes = { code, message };
          },
          params: (schema, message) => {
            const parsed = schema.safeParse(rawParams ?? {});
            if (!parsed.success) {
              errRes = { code: 'VALIDATION_ERROR', message };
              return null;
            }
            return parsed.data;
          },
        },
      });
      return { okData, errRes };
    };

    const userList = await runHandler(handleMemoriesList, { scope: 'user' });
    expect((userList.okData as { memories: unknown[] }).memories).toHaveLength(1);

    const botList = await runHandler(handleMemoriesList, {
      scope: 'bot',
      botId: derivedBot.id,
    });
    expect((botList.okData as { memories: unknown[] }).memories).toHaveLength(1);

    const delBot = await runHandler(handleMemoriesDelete, {
      scope: 'bot',
      botId: derivedBot.id,
      memoryId: bMem!.id,
    });
    expect(delBot.okData).toEqual({ deleted: true, memoryId: bMem!.id });
    expect(broadcasts.at(-1)?.event).toBe('memories.updated');

    const delMissing = await runHandler(handleMemoriesDelete, {
      scope: 'user',
      memoryId: 'nonexistent',
    });
    expect(delMissing.errRes?.code).toBe('NOT_FOUND');

    const delUser = await runHandler(handleMemoriesDelete, {
      scope: 'user',
      memoryId: uMem!.id,
    });
    expect(delUser.okData).toEqual({ deleted: true, memoryId: uMem!.id });
  });
});
