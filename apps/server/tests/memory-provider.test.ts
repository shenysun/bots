import { describe, expect, it, vi } from 'vitest';
import { MemoryNotFoundError } from 'mem0ai';
import {
  DisabledMemoryProvider,
  InMemoryMemoryProvider,
} from '../src/memory/in-memory-provider.js';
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

  it('updates memories immutably in place with ownership checks and without merging duplicates', async () => {
    const provider = new InMemoryMemoryProvider();
    const [memA] = await provider.save(
      { userId: 'u1', scope: 'user' },
      'Prefers dark mode',
      { category: 'preference' },
    );
    const [memB] = await provider.save(
      { userId: 'u1', scope: 'user' },
      'Prefers light mode',
      { category: 'theme' },
    );
    const [botMem] = await provider.save(
      { userId: 'u1', scope: 'bot', botId: 'b1' },
      'Uses pnpm',
      { category: 'tooling' },
    );

    const snapshotBefore = (await provider.list({ userId: 'u1', scope: 'user' })).find(
      (m) => m.id === memA!.id,
    )!;

    // Invalid target (bot scope without botId)
    await expect(
      provider.update({ userId: 'u1', scope: 'bot' }, botMem!.id, 'Updated'),
    ).rejects.toThrow(/botId/i);

    // Blank text rejected
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, memA!.id, '   \n  '),
    ).toBeNull();

    // Cross-user, cross-bot, and cross-scope IDOR rejected
    expect(
      await provider.update({ userId: 'u2', scope: 'user' }, memA!.id, 'Hacked'),
    ).toBeNull();
    expect(
      await provider.update(
        { userId: 'u1', scope: 'bot', botId: 'b2' },
        botMem!.id,
        'Hacked',
      ),
    ).toBeNull();
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, botMem!.id, 'Hacked'),
    ).toBeNull();
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'missing-id', 'Nope'),
    ).toBeNull();

    // Valid update preserves id, createdAt, categories; trims content; updates updatedAt immutably
    const updated = await provider.update(
      { userId: 'u1', scope: 'user' },
      memA!.id,
      '  Prefers high-contrast dark mode  ',
    );
    expect(updated).not.toBeNull();
    expect(updated?.id).toBe(memA!.id);
    expect(updated?.content).toBe('Prefers high-contrast dark mode');
    expect(updated?.createdAt).toBe(memA!.createdAt);
    expect(updated?.categories).toEqual(['preference']);
    expect(Date.parse(updated!.updatedAt)).not.toBeNaN();
    expect(updated!.updatedAt >= memA!.updatedAt).toBe(true);
    // Prior snapshot untouched (immutable replacement)
    expect(snapshotBefore.content).toBe('Prefers dark mode');

    // Editing memB to the exact same text as memA must NOT merge or delete either row
    const duplicateTextUpdated = await provider.update(
      { userId: 'u1', scope: 'user' },
      memB!.id,
      'Prefers high-contrast dark mode',
    );
    expect(duplicateTextUpdated?.id).toBe(memB!.id);
    expect(duplicateTextUpdated?.categories).toEqual(['theme']);
    const listed = await provider.list({ userId: 'u1', scope: 'user' });
    expect(listed.map((m) => m.id).sort()).toEqual([memA!.id, memB!.id].sort());
  });
});

describe('DisabledMemoryProvider', () => {
  it('returns null from update', async () => {
    const provider = new DisabledMemoryProvider();
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'm1', 'Updated'),
    ).toBeNull();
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
      update: vi.fn(async () => []),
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

    // Null or undefined get results are handled safely without deleting
    vi.mocked(client.get).mockResolvedValueOnce(null);
    expect(
      await provider.delete({ userId: 'u1', scope: 'user' }, 'null-mem'),
    ).toBe(false);
    vi.mocked(client.get).mockResolvedValueOnce(undefined);
    expect(
      await provider.delete({ userId: 'u1', scope: 'user' }, 'undef-mem'),
    ).toBe(false);
    expect(client.delete).toHaveBeenCalledTimes(1);
  });

  it('verifies ownership, handles errors/nulls, and normalizes array/object/ack shapes on update', async () => {
    const client = createMockClient();
    const provider = new Mem0CloudMemoryProvider({
      apiKey: 'test-key',
      client,
    });

    // Blank text rejected before hitting client
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'm1', '   '),
    ).toBeNull();
    expect(client.get).not.toHaveBeenCalled();
    expect(client.update).not.toHaveBeenCalled();

    // Null / undefined get rejected
    vi.mocked(client.get).mockResolvedValueOnce(null);
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'm-null', 'New'),
    ).toBeNull();
    vi.mocked(client.get).mockResolvedValueOnce(undefined);
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'm-undef', 'New'),
    ).toBeNull();

    // IDOR rejection (other user and bot-owned memory queried under user scope)
    vi.mocked(client.get).mockResolvedValueOnce({
      id: 'm-other',
      memory: 'Other user fact',
      userId: 'u2',
    });
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'm-other', 'Hacked'),
    ).toBeNull();
    vi.mocked(client.get).mockResolvedValueOnce({
      id: 'm-bot',
      memory: 'Bot fact',
      userId: 'u1',
      agentId: resolveBotAgentKey('u1', 'b1'),
    });
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'm-bot', 'Hacked'),
    ).toBeNull();
    expect(client.update).not.toHaveBeenCalled();

    // MemoryNotFoundError on get -> null
    vi.mocked(client.get).mockRejectedValueOnce(
      new MemoryNotFoundError('Missing on get', 'NOT_FOUND'),
    );
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'm-missing', 'New'),
    ).toBeNull();

    // MemoryNotFoundError on update -> null
    vi.mocked(client.get).mockResolvedValueOnce({
      id: 'm-race',
      memory: 'Old',
      userId: 'u1',
    });
    vi.mocked(client.update).mockRejectedValueOnce(
      new MemoryNotFoundError('Missing on update', 'NOT_FOUND'),
    );
    expect(
      await provider.update({ userId: 'u1', scope: 'user' }, 'm-race', 'New'),
    ).toBeNull();
    expect(client.update).toHaveBeenCalledWith('m-race', { text: 'New' });

    // Array response normalization
    vi.mocked(client.get).mockResolvedValueOnce({
      id: 'm-arr',
      memory: 'Old array text',
      userId: 'u1',
      categories: ['pref'],
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    vi.mocked(client.update).mockResolvedValueOnce([
      {
        id: 'm-arr',
        memory: 'Updated array text',
        categories: ['pref'],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-02-01T00:00:00.000Z'),
      },
    ]);
    const fromArray = await provider.update(
      { userId: 'u1', scope: 'user' },
      'm-arr',
      '  Updated array text  ',
    );
    expect(client.update).toHaveBeenLastCalledWith('m-arr', {
      text: 'Updated array text',
    });
    expect(fromArray).toEqual({
      id: 'm-arr',
      scope: 'user',
      botId: null,
      content: 'Updated array text',
      categories: ['pref'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
    });

    // Single-object response normalization (preserving createdAt & categories if omitted)
    vi.mocked(client.get).mockResolvedValueOnce({
      id: 'm-obj',
      memory: 'Old bot fact',
      agentId: resolveBotAgentKey('u1', 'b1'),
      categories: ['workflow'],
      createdAt: new Date('2026-01-05T00:00:00.000Z'),
    });
    vi.mocked(client.update).mockResolvedValueOnce({
      id: 'm-obj',
      data: { memory: 'Updated bot fact' },
      updatedAt: new Date('2026-02-05T00:00:00.000Z'),
    });
    const fromObject = await provider.update(
      { userId: 'u1', scope: 'bot', botId: 'b1' },
      'm-obj',
      'Updated bot fact',
    );
    expect(fromObject).toEqual({
      id: 'm-obj',
      scope: 'bot',
      botId: 'b1',
      content: 'Updated bot fact',
      categories: ['workflow'],
      createdAt: '2026-01-05T00:00:00.000Z',
      updatedAt: '2026-02-05T00:00:00.000Z',
    });

    // Acknowledgement response ({ message }) -> synthesizes fallback DTO from verified existing record
    vi.mocked(client.get).mockResolvedValueOnce({
      id: 'm-ack',
      memory: 'Old ack text',
      userId: 'u1',
      categories: ['bio'],
      createdAt: new Date('2026-01-10T00:00:00.000Z'),
    });
    vi.mocked(client.update).mockResolvedValueOnce({
      message: 'Memory updated successfully!',
    });
    const fromAck = await provider.update(
      { userId: 'u1', scope: 'user' },
      'm-ack',
      'Updated ack text',
    );
    expect(fromAck).toMatchObject({
      id: 'm-ack',
      scope: 'user',
      botId: null,
      content: 'Updated ack text',
      categories: ['bio'],
      createdAt: '2026-01-10T00:00:00.000Z',
    });
    expect(Date.parse(fromAck!.updatedAt)).not.toBeNaN();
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
