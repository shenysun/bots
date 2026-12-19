import { describe, expect, it, vi } from 'vitest';
import { MemoryNotFoundError } from 'mem0ai';
import { InMemoryMemoryProvider } from '../src/memory/in-memory-provider.js';
import {
  Mem0CloudMemoryProvider,
  type Mem0CloudClientLike,
} from '../src/memory/mem0-cloud-provider.js';
import {
  buildRecalledMemoriesPromptSection,
  recallTurnMemoriesWithTimeout,
} from '../src/memory/memory-prompt.js';
import { resolveBotAgentKey } from '../src/memory/types.js';

describe('InMemoryMemoryProvider', () => {
  it('isolates user memories and bot memories across bots and users', async () => {
    const provider = new InMemoryMemoryProvider();

    await provider.save(
      { userId: 'u1', scope: 'user' },
      'Prefers concise Chinese replies',
      { category: 'preference' },
    );
    await provider.save(
      { userId: 'u1', scope: 'bot', botId: 'b1' },
      'Uses pnpm workspace',
      { category: 'project' },
    );
    await provider.save(
      { userId: 'u1', scope: 'bot', botId: 'b2' },
      'Handles travel bookings',
    );
    await provider.save(
      { userId: 'u2', scope: 'user' },
      'Other user memory',
    );

    const u1User = await provider.list({ userId: 'u1', scope: 'user' });
    const u1Bot1 = await provider.list({
      userId: 'u1',
      scope: 'bot',
      botId: 'b1',
    });
    const u1Bot2 = await provider.list({
      userId: 'u1',
      scope: 'bot',
      botId: 'b2',
    });

    expect(u1User).toHaveLength(1);
    expect(u1User[0]?.content).toBe('Prefers concise Chinese replies');
    expect(u1User[0]?.botId).toBeNull();
    expect(u1Bot1).toHaveLength(1);
    expect(u1Bot1[0]?.content).toBe('Uses pnpm workspace');
    expect(u1Bot1[0]?.botId).toBe('b1');
    expect(u1Bot2).toHaveLength(1);
    expect(u1Bot2[0]?.content).toBe('Handles travel bookings');
  });

  it('supports keyword search, scoped delete, and clearBotMemories without touching user memories', async () => {
    const provider = new InMemoryMemoryProvider();
    const [uMem] = await provider.save(
      { userId: 'u1', scope: 'user' },
      'Always use TypeScript strict mode',
    );
    const [bMem] = await provider.save(
      { userId: 'u1', scope: 'bot', botId: 'b1' },
      'Repo uses Vitest and Drizzle',
    );

    const hits = await provider.search(
      { userId: 'u1', scope: 'bot', botId: 'b1' },
      'drizzle',
    );
    expect(hits.map((m) => m.id)).toEqual([bMem!.id]);

    // Cross-scope delete is rejected.
    expect(
      await provider.delete({ userId: 'u1', scope: 'bot', botId: 'b2' }, bMem!.id),
    ).toBe(false);

    // clearBotMemories removes b1 memories only.
    await provider.clearBotMemories('u1', 'b1');
    expect(
      await provider.list({ userId: 'u1', scope: 'bot', botId: 'b1' }),
    ).toEqual([]);
    expect(
      await provider.list({ userId: 'u1', scope: 'user' }),
    ).toHaveLength(1);

    // Explicit delete removes user memory.
    expect(
      await provider.delete({ userId: 'u1', scope: 'user' }, uMem!.id),
    ).toBe(true);
    expect(await provider.list({ userId: 'u1', scope: 'user' })).toEqual([]);
  });
});

describe('Mem0CloudMemoryProvider', () => {
  function createMockClient(): Mem0CloudClientLike {
    return {
      add: vi.fn(async () => []),
      get: vi.fn(),
      getAll: vi.fn(async () => ({
        count: 0,
        next: null,
        previous: null,
        results: [],
      })),
      search: vi.fn(async () => ({ results: [] })),
      delete: vi.fn(async () => ({ message: 'deleted' })),
      deleteAll: vi.fn(async () => ({ message: 'deleted' })),
    };
  }

  it('uses isolated user_id vs agent_id filters and infer flags', async () => {
    const client = createMockClient();
    const provider = new Mem0CloudMemoryProvider({
      apiKey: 'test-key',
      client,
    });

    await provider.save(
      { userId: 'u1', scope: 'user' },
      'Prefers dark mode',
      { category: 'preference' },
    );
    expect(client.add).toHaveBeenCalledWith(
      [{ role: 'user', content: 'Prefers dark mode' }],
      expect.objectContaining({
        userId: 'u1',
        infer: false,
      }),
    );

    await provider.extractFromTurn(
      { userId: 'u1', scope: 'bot', botId: 'b1' },
      [
        { role: 'user', content: 'We deploy on Node 22' },
        { role: 'assistant', content: 'Noted.' },
      ],
    );
    expect(client.add).toHaveBeenLastCalledWith(
      [
        { role: 'user', content: 'We deploy on Node 22' },
        { role: 'assistant', content: 'Noted.' },
      ],
      expect.objectContaining({
        agentId: resolveBotAgentKey('u1', 'b1'),
        infer: true,
      }),
    );

    await provider.search(
      { userId: 'u1', scope: 'bot', botId: 'b1' },
      'node version',
      { limit: 5 },
    );
    expect(client.search).toHaveBeenCalledWith('node version', {
      filters: { agent_id: resolveBotAgentKey('u1', 'b1') },
      topK: 5,
    });

    await provider.list({ userId: 'u1', scope: 'user' }, { limit: 20 });
    expect(client.getAll).toHaveBeenCalledWith({
      filters: { user_id: 'u1' },
      page: 1,
      pageSize: 20,
    });
  });

  it('verifies memory ownership before deleting and handles missing memories safely', async () => {
    const client = createMockClient();
    const provider = new Mem0CloudMemoryProvider({
      apiKey: 'test-key',
      client,
    });

    vi.mocked(client.get).mockResolvedValueOnce({
      id: 'm1',
      memory: 'Belongs to another user',
      userId: 'other-user',
    });
    expect(
      await provider.delete({ userId: 'u1', scope: 'user' }, 'm1'),
    ).toBe(false);
    expect(client.delete).not.toHaveBeenCalled();

    vi.mocked(client.get).mockRejectedValueOnce(
      new MemoryNotFoundError('Not found', 'NOT_FOUND'),
    );
    expect(
      await provider.delete({ userId: 'u1', scope: 'user' }, 'missing'),
    ).toBe(false);

    vi.mocked(client.get).mockResolvedValueOnce({
      id: 'm2',
      memory: 'Bot fact',
      agentId: resolveBotAgentKey('u1', 'b1'),
    });
    expect(
      await provider.delete({ userId: 'u1', scope: 'bot', botId: 'b1' }, 'm2'),
    ).toBe(true);
    expect(client.delete).toHaveBeenCalledWith('m2');
  });
});

describe('memory-prompt budget & timeout', () => {
  it('truncates recalled memories by item count and appends omitted hint', () => {
    const now = new Date().toISOString();
    const many = Array.from({ length: 12 }, (_, idx) => ({
      id: `m-${idx}`,
      scope: 'user' as const,
      botId: null,
      content: `User preference #${idx}`,
      createdAt: now,
      updatedAt: now,
    }));

    const section = buildRecalledMemoriesPromptSection({
      userMemories: many,
      botMemories: [],
    });
    expect(section).toContain('# Recalled User Memory');
    expect(section).toContain('User preference #0');
    expect(section).toContain('User preference #9');
    expect(section).not.toContain('User preference #10');
    expect(section).toContain('2 more memories omitted');
  });

  it('degrades gracefully to empty recall when provider times out', async () => {
    const slowProvider = new InMemoryMemoryProvider();
    vi.spyOn(slowProvider, 'search').mockImplementation(
      () => new Promise(() => undefined),
    );
    const recalled = await recallTurnMemoriesWithTimeout(slowProvider, {
      userId: 'u1',
      botId: 'b1',
      query: 'hello',
      timeoutMs: 25,
    });
    expect(recalled).toEqual({ userMemories: [], botMemories: [] });
  });
});
