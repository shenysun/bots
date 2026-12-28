import { afterEach, describe, expect, it } from 'vitest';
import type { BotDto, MemoryDto, UserDto, WsReqFrame } from '@bots/protocol';
import {
  BotsClient,
  INITIAL_CLIENT_STATE,
  WS_READY_STATE,
  createBotsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';

const NOW = '2026-12-25T00:00:00.000Z';
const LATER = '2026-12-25T01:00:00.000Z';

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Prime',
    description: 'Default bot',
    avatar: 'spark',
    systemPrompt: 'Be helpful',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeMemory(overrides: Partial<MemoryDto> = {}): MemoryDto {
  return {
    id: 'mem-1',
    scope: 'user',
    botId: null,
    content: 'Prefers concise Chinese replies',
    categories: ['preference'],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

interface PendingRpc {
  readonly id: string;
  readonly method: string;
  readonly params: unknown;
  resolve(data: unknown): void;
  reject(code: string, message: string): void;
}

function createFakeMemoryServer(initial?: {
  userMemories?: MemoryDto[];
  botMemoriesByBotId?: Record<string, MemoryDto[]>;
}) {
  const user: UserDto = {
    id: 'user-1',
    email: 'mem@bots.local',
    displayName: 'Memory Tester',
    createdAt: NOW,
  };
  const bots: BotDto[] = [
    makeBot({ id: 'bot-1' }),
    makeBot({ id: 'bot-2', name: 'Coder', isDefault: false }),
  ];
  let userMemories = [...(initial?.userMemories ?? [])];
  const botMemoriesByBotId: Record<string, MemoryDto[]> = {
    ...(initial?.botMemoriesByBotId ?? {}),
  };
  const calls: Array<{ method: string; params: unknown }> = [];
  const pendingRpcs: PendingRpc[] = [];
  let holdMethods = new Set<string>();
  let activeSocket: MockWs | null = null;

  class MockWs implements WebSocketLike {
    readyState: number = WS_READY_STATE.CONNECTING;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
    onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    constructor() {
      queueMicrotask(() => {
        this.readyState = WS_READY_STATE.OPEN;
        this.onopen?.({});
        this.emitEvent('connection.ready', {
          user,
          connectionId: 'conn-1',
        });
      });
    }

    emitEvent(event: string, payload: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({ type: 'event', event, payload }),
      });
    }

    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      calls.push({ method: req.method, params: req.params });

      const ok = (payload: unknown) => {
        this.onmessage?.({
          data: JSON.stringify({ type: 'res', id: req.id, ok: true, data: payload }),
        });
      };
      const fail = (code: string, message: string) => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: false,
            error: { code, message },
          }),
        });
      };

      if (holdMethods.has(req.method)) {
        pendingRpcs.push({
          id: req.id,
          method: req.method,
          params: req.params,
          resolve: ok,
          reject: fail,
        });
        return;
      }

      switch (req.method) {
        case 'bots.list':
          ok({ bots });
          return;
        case 'groups.list':
          ok({ groups: [] });
          return;
        case 'machines.list':
          ok({ machines: [] });
          return;
        case 'connectors.list':
          ok({ connectors: [] });
          return;
        case 'skills.list':
          ok({ skills: [] });
          return;
        case 'routines.list':
          ok({ routines: [] });
          return;
        case 'artifacts.list':
          ok({ artifacts: [] });
          return;
        case 'channels.list':
          ok({ channels: [] });
          return;
        case 'attention.list':
          ok({ items: [] });
          return;
        case 'activity.list':
          ok({ items: [] });
          return;
        case 'push.status':
          ok({
            configured: false,
            vapidPublicKey: null,
            subscribed: false,
            subscriptionCount: 0,
          });
          return;
        case 'memories.list': {
          const p = (req.params ?? {}) as { scope?: 'user' | 'bot'; botId?: string };
          if (p.scope === 'bot' && p.botId) {
            ok({ memories: botMemoriesByBotId[p.botId] ?? [] });
            return;
          }
          ok({ memories: userMemories });
          return;
        }
        case 'memories.update': {
          const p = req.params as {
            scope: 'user' | 'bot';
            memoryId: string;
            botId?: string;
            content: string;
          };
          const list =
            p.scope === 'bot' && p.botId
              ? (botMemoriesByBotId[p.botId] ?? [])
              : userMemories;
          const existing = list.find((m) => m.id === p.memoryId);
          if (!existing) {
            fail('NOT_FOUND', 'Memory not found');
            return;
          }
          const updated: MemoryDto = {
            ...existing,
            content: p.content.trim(),
            updatedAt: LATER,
          };
          if (p.scope === 'bot' && p.botId) {
            botMemoriesByBotId[p.botId] = list.map((m) =>
              m.id === p.memoryId ? updated : m,
            );
          } else {
            userMemories = list.map((m) => (m.id === p.memoryId ? updated : m));
          }
          ok({ memory: updated });
          return;
        }
        case 'chat.messages.list': {
          const { sessionId } = req.params as { sessionId: string };
          ok({ sessionId, messages: [] });
          return;
        }
        case 'chat.subscribe': {
          const { sessionId } = req.params as { sessionId: string };
          ok({ mode: 'snapshot', sessionId, runId: null, status: null });
          return;
        }
        default:
          fail('NOT_FOUND', `Unknown method: ${req.method}`);
      }
    }

    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    const path = new URL(url).pathname;
    const jsonRes = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (path === '/healthz') {
      return jsonRes(200, { ok: true, service: 'bots-server', devLoginEnabled: true });
    }
    if (path === '/api/auth/me' || path === '/api/auth/dev-login') {
      return jsonRes(200, { user });
    }
    if (path === '/api/auth/ws-ticket') {
      return jsonRes(200, {
        ticket: 'ticket-1',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
    }
    return jsonRes(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  };

  const storage = new Map<string, string>();
  const bridge: PlatformBridge = {
    fetch: fakeFetch,
    createWebSocket: () => {
      activeSocket = new MockWs();
      return activeSocket;
    },
    storage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => {
        storage.set(k, v);
      },
      removeItem: (k) => {
        storage.delete(k);
      },
    },
    randomUUID: () => crypto.randomUUID(),
  };

  return {
    bridge,
    calls,
    pendingRpcs,
    initialUserMemoryCount: userMemories.length,
    hold(methods: string[]) {
      holdMethods = new Set(methods);
    },
    emitMemoriesUpdated(payload: {
      scope: 'user' | 'bot';
      botId: string | null;
      memories: MemoryDto[];
    }) {
      activeSocket?.emitEvent('memories.updated', payload);
    },
  };
}

describe('BotsClient memories update & sequence-fenced sync', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients) {
      c.dispose();
    }
    clients.length = 0;
  });

  async function loginClient(server: ReturnType<typeof createFakeMemoryServer>) {
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);
    await client.devQuickLogin();
    const isHydrated = (state: ReturnType<BotsClient['getState']>) =>
      state.wsStatus === 'connected' &&
      server.calls.some((c) => c.method === 'memories.list') &&
      state.userMemories.length === server.initialUserMemoryCount;
    if (!isHydrated(client.getState())) {
      await new Promise<void>((resolve) => {
        const unsubscribe = client.subscribe((state) => {
          if (isHydrated(state)) {
            unsubscribe();
            resolve();
          }
        });
      });
    }
    return client;
  }

  it('patches user and bot memories immutably when no broadcast precedes the update reply', async () => {
    const u1 = makeMemory({ id: 'u-1', content: 'Old user preference' });
    const b1 = makeMemory({
      id: 'b-1',
      scope: 'bot',
      botId: 'bot-1',
      content: 'Old bot note',
      categories: ['project'],
    });
    const server = createFakeMemoryServer({
      userMemories: [u1],
      botMemoriesByBotId: { 'bot-1': [b1] },
    });
    const client = await loginClient(server);
    await client.refreshMemories({ scope: 'bot', botId: 'bot-1' });

    // No extra fields added to ClientState
    expect(Object.keys(client.getState()).sort()).toEqual(
      Object.keys(INITIAL_CLIENT_STATE).sort(),
    );

    const prevUserArr = client.getState().userMemories;
    const prevUserItem = prevUserArr[0]!;
    const updatedUser = await client.updateMemory({
      scope: 'user',
      memoryId: 'u-1',
      content: 'New user preference',
    });

    expect(updatedUser.content).toBe('New user preference');
    expect(client.getState().userMemories).not.toBe(prevUserArr);
    expect(prevUserItem.content).toBe('Old user preference');
    expect(client.getState().userMemories[0]?.content).toBe('New user preference');

    // Mutating returned DTO must not mutate state
    updatedUser.content = 'Mutated externally';
    updatedUser.categories?.push('injected');
    expect(client.getState().userMemories[0]?.content).toBe('New user preference');
    expect(client.getState().userMemories[0]?.categories).toEqual(['preference']);

    const prevBotMap = client.getState().botMemoriesByBotId;
    const prevBotArr = prevBotMap['bot-1']!;
    const updatedBot = await client.updateMemory({
      scope: 'bot',
      botId: 'bot-1',
      memoryId: 'b-1',
      content: 'New bot note',
    });
    expect(updatedBot.content).toBe('New bot note');
    expect(client.getState().botMemoriesByBotId).not.toBe(prevBotMap);
    expect(client.getState().botMemoriesByBotId['bot-1']).not.toBe(prevBotArr);
    expect(prevBotArr[0]?.content).toBe('Old bot note');
    expect(client.getState().botMemoriesByBotId['bot-1']?.[0]?.content).toBe(
      'New bot note',
    );
  });

  it('lets memories.updated broadcast win over a late memories.update RPC reply', async () => {
    const u1 = makeMemory({ id: 'u-1', content: 'Initial user text' });
    const b1 = makeMemory({
      id: 'b-1',
      scope: 'bot',
      botId: 'bot-1',
      content: 'Initial bot text',
    });
    const server = createFakeMemoryServer({
      userMemories: [u1],
      botMemoriesByBotId: { 'bot-1': [b1] },
    });
    const client = await loginClient(server);
    await client.refreshMemories({ scope: 'bot', botId: 'bot-1' });

    server.hold(['memories.update']);

    // User scope race
    const userReqPromise = client.updateMemory({
      scope: 'user',
      memoryId: 'u-1',
      content: 'Stale reply text',
    });
    const userPending = server.pendingRpcs.shift()!;
    expect(userPending.method).toBe('memories.update');

    const canonicalUser = makeMemory({
      id: 'u-1',
      content: 'Canonical broadcast text',
      updatedAt: LATER,
    });
    const extraUser = makeMemory({ id: 'u-2', content: 'Second memory' });
    server.emitMemoriesUpdated({
      scope: 'user',
      botId: null,
      memories: [canonicalUser, extraUser],
    });

    userPending.resolve({
      memory: makeMemory({ id: 'u-1', content: 'Stale reply text', updatedAt: LATER }),
    });
    const returnedUser = await userReqPromise;
    expect(returnedUser.content).toBe('Stale reply text');
    expect(client.getState().userMemories).toEqual([canonicalUser, extraUser]);

    // Bot scope race
    const botReqPromise = client.updateMemory({
      scope: 'bot',
      botId: 'bot-1',
      memoryId: 'b-1',
      content: 'Stale bot reply',
    });
    const botPending = server.pendingRpcs.shift()!;

    const canonicalBot = makeMemory({
      id: 'b-1',
      scope: 'bot',
      botId: 'bot-1',
      content: 'Canonical bot broadcast',
      updatedAt: LATER,
    });
    server.emitMemoriesUpdated({
      scope: 'bot',
      botId: 'bot-1',
      memories: [canonicalBot],
    });

    botPending.resolve({
      memory: makeMemory({
        id: 'b-1',
        scope: 'bot',
        botId: 'bot-1',
        content: 'Stale bot reply',
        updatedAt: LATER,
      }),
    });
    await botReqPromise;
    expect(client.getState().botMemoriesByBotId['bot-1']).toEqual([canonicalBot]);
  });

  it('discards stale memories.list replies when broadcast or newer refresh advances the scope, while isolating scopes', async () => {
    const server = createFakeMemoryServer({
      userMemories: [makeMemory({ id: 'u-1', content: 'Initial' })],
    });
    const client = await loginClient(server);

    server.hold(['memories.list']);

    // 1) Broadcast arriving while memories.list is in flight wins for bot-1
    const botListPromise = client.refreshMemories({ scope: 'bot', botId: 'bot-1' });
    const botListRpc = server.pendingRpcs.shift()!;

    const freshBotMem = makeMemory({
      id: 'b-fresh',
      scope: 'bot',
      botId: 'bot-1',
      content: 'Fresh broadcast memory',
    });
    server.emitMemoriesUpdated({
      scope: 'bot',
      botId: 'bot-1',
      memories: [freshBotMem],
    });

    botListRpc.resolve({
      memories: [
        makeMemory({
          id: 'b-stale',
          scope: 'bot',
          botId: 'bot-1',
          content: 'Stale list memory',
        }),
      ],
    });
    await botListPromise;
    expect(client.getState().botMemoriesByBotId['bot-1']).toEqual([freshBotMem]);

    // 2) Newer refreshMemories finishing before older refreshMemories wins for user scope
    const refreshOld = client.refreshMemories({ scope: 'user' });
    const rpcOld = server.pendingRpcs.shift()!;
    const refreshNew = client.refreshMemories({ scope: 'user' });
    const rpcNew = server.pendingRpcs.shift()!;

    const newerUserMem = makeMemory({ id: 'u-new', content: 'Newer snapshot' });
    const olderUserMem = makeMemory({ id: 'u-old', content: 'Older snapshot' });

    rpcNew.resolve({ memories: [newerUserMem] });
    await refreshNew;
    expect(client.getState().userMemories).toEqual([newerUserMem]);

    rpcOld.resolve({ memories: [olderUserMem] });
    await refreshOld;
    expect(client.getState().userMemories).toEqual([newerUserMem]);

    // 3) Cross-scope isolation: broadcasts on user and bot-2 must NOT discard bot-1 refresh
    const isolatedBot1Refresh = client.refreshMemories({
      scope: 'bot',
      botId: 'bot-1',
    });
    const isolatedBot1Rpc = server.pendingRpcs.shift()!;

    server.emitMemoriesUpdated({
      scope: 'user',
      botId: null,
      memories: [makeMemory({ id: 'u-other', content: 'User update' })],
    });
    server.emitMemoriesUpdated({
      scope: 'bot',
      botId: 'bot-2',
      memories: [
        makeMemory({
          id: 'b2-mem',
          scope: 'bot',
          botId: 'bot-2',
          content: 'Bot 2 update',
        }),
      ],
    });

    const bot1Loaded = makeMemory({
      id: 'b1-loaded',
      scope: 'bot',
      botId: 'bot-1',
      content: 'Bot 1 loaded cleanly',
    });
    isolatedBot1Rpc.resolve({ memories: [bot1Loaded] });
    await isolatedBot1Refresh;
    expect(client.getState().botMemoriesByBotId['bot-1']).toEqual([bot1Loaded]);
  });
});
