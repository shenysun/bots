import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  DisabledMemoryProvider,
  InMemoryMemoryProvider,
} from '../src/memory/in-memory-provider.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import type { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import {
  handleMemoriesDelete,
  handleMemoriesList,
  handleMemoriesUpdate,
} from '../src/ws/memory-handlers.js';
import { handleReqFrame } from '../src/ws/request-handlers.js';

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

  it('handles memories.update with validation, ownership, NOT_FOUND, State-before-Broadcast, and router dispatch', async () => {
    const { repository, user, derivedBot, registry, broadcasts, memoryProvider } =
      await setup();
    const otherAccount = await repository.createUserWithDefaultBot({
      email: 'other-mem@example.com',
      passwordHash: 'hash',
      displayName: 'Other User',
    });

    const [uMem] = await memoryProvider.save(
      { userId: user.id, scope: 'user' },
      'Likes light theme',
      { category: 'preference' },
    );
    const [bMem] = await memoryProvider.save(
      { userId: user.id, scope: 'bot', botId: derivedBot.id },
      'Uses Jest',
      { category: 'tooling' },
    );
    const [otherMem] = await memoryProvider.save(
      { userId: otherAccount.user.id, scope: 'user' },
      'Other secret fact',
    );

    const runUpdate = async (
      rawParams: unknown,
      options?: {
        provider?: typeof memoryProvider | DisabledMemoryProvider;
        onOk?: () => void;
      },
    ): Promise<{
      okData: unknown;
      errRes: { code: string; message: string } | null;
    }> => {
      let okData: unknown = null;
      let errRes: { code: string; message: string } | null = null;
      await handleMemoriesUpdate({
        conn: { userId: user.id },
        repository,
        registry,
        memoryProvider: options?.provider ?? memoryProvider,
        reply: {
          ok: (d) => {
            options?.onOk?.();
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

    // Validation errors: blank content, oversized content, missing botId for bot scope
    expect(
      (
        await runUpdate({
          scope: 'user',
          memoryId: uMem!.id,
          content: '   ',
        })
      ).errRes?.code,
    ).toBe('VALIDATION_ERROR');
    expect(
      (
        await runUpdate({
          scope: 'user',
          memoryId: uMem!.id,
          content: 'x'.repeat(2_001),
        })
      ).errRes?.code,
    ).toBe('VALIDATION_ERROR');
    expect(
      (
        await runUpdate({
          scope: 'bot',
          memoryId: bMem!.id,
          content: 'Uses Vitest',
        })
      ).errRes?.code,
    ).toBe('VALIDATION_ERROR');

    // Ownership & NOT_FOUND checks: other user's bot, disabled provider, missing/unowned memory
    expect(
      (
        await runUpdate({
          scope: 'bot',
          botId: otherAccount.defaultBot.id,
          memoryId: bMem!.id,
          content: 'Hacked bot memory',
        })
      ).errRes?.code,
    ).toBe('NOT_FOUND');
    expect(
      (
        await runUpdate(
          {
            scope: 'user',
            memoryId: uMem!.id,
            content: 'Disabled update',
          },
          { provider: new DisabledMemoryProvider() },
        )
      ).errRes?.code,
    ).toBe('NOT_FOUND');
    expect(
      (
        await runUpdate({
          scope: 'user',
          memoryId: 'nonexistent',
          content: 'Missing update',
        })
      ).errRes?.code,
    ).toBe('NOT_FOUND');
    expect(
      (
        await runUpdate({
          scope: 'user',
          memoryId: otherMem!.id,
          content: 'IDOR attempt',
        })
      ).errRes?.code,
    ).toBe('NOT_FOUND');
    expect(broadcasts).toHaveLength(0);

    // State-before-Broadcast ordering on user memory update
    const timeline: string[] = [];
    const origUpdate = memoryProvider.update.bind(memoryProvider);
    const origList = memoryProvider.list.bind(memoryProvider);
    vi.spyOn(memoryProvider, 'update').mockImplementationOnce(async (...args) => {
      const res = await origUpdate(...args);
      timeline.push('update');
      return res;
    });
    vi.spyOn(memoryProvider, 'list').mockImplementationOnce(async (...args) => {
      const res = await origList(...args);
      timeline.push('list');
      return res;
    });
    vi.spyOn(registry, 'broadcastToUser').mockImplementationOnce(
      (_userId, event, payload) => {
        timeline.push(`broadcast:${event}`);
        broadcasts.push({ event, payload });
        return 1;
      },
    );

    const userUpdated = await runUpdate(
      {
        scope: 'user',
        memoryId: uMem!.id,
        content: '  Likes dark theme  ',
      },
      { onOk: () => timeline.push('reply.ok') },
    );
    expect(userUpdated.errRes).toBeNull();
    expect(timeline).toEqual([
      'update',
      'list',
      'broadcast:memories.updated',
      'reply.ok',
    ]);
    expect(
      (userUpdated.okData as { memory: { id: string; content: string } }).memory,
    ).toMatchObject({
      id: uMem!.id,
      scope: 'user',
      botId: null,
      content: 'Likes dark theme',
      categories: ['preference'],
    });
    expect(broadcasts.at(-1)).toEqual({
      event: 'memories.updated',
      payload: {
        scope: 'user',
        botId: null,
        memories: [
          expect.objectContaining({
            id: uMem!.id,
            content: 'Likes dark theme',
          }),
        ],
      },
    });

    // Router registration check via handleReqFrame for bot scope
    const sentFrames: Array<Record<string, unknown>> = [];
    const fakeSocket = {
      OPEN: 1,
      readyState: 1,
      send: (raw: string) => {
        sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      },
    } as unknown as WebSocket;

    await handleReqFrame(
      {
        type: 'req',
        id: 'req-upd-bot',
        method: 'memories.update',
        params: {
          scope: 'bot',
          botId: derivedBot.id,
          memoryId: bMem!.id,
          content: 'Uses Vitest',
        },
      },
      {
        connectionId: 'conn-1',
        userId: user.id,
        sessionId: 'sess-1',
        socket: fakeSocket,
      },
      {
        repository,
        registry,
        orchestrator: {} as SessionOrchestrator,
        memoryProvider,
      },
    );

    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]).toMatchObject({
      type: 'res',
      id: 'req-upd-bot',
      ok: true,
      data: {
        memory: {
          id: bMem!.id,
          scope: 'bot',
          botId: derivedBot.id,
          content: 'Uses Vitest',
        },
      },
    });
    expect(broadcasts.at(-1)).toEqual({
      event: 'memories.updated',
      payload: {
        scope: 'bot',
        botId: derivedBot.id,
        memories: [
          expect.objectContaining({
            id: bMem!.id,
            content: 'Uses Vitest',
          }),
        ],
      },
    });
  });
});
