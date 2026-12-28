import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotDto, ChatMessageDto, SkillDto, UserDto, WsReqFrame } from '@bots/protocol';
import {
  BotsClient,
  WS_READY_STATE,
  WsClient,
  WsRpcError,
  createBotsClient,
  hasSettledMessages,
  reduceSkillDeleted,
  reduceSkillsUpdated,
  type ClientState,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';
import {
  INITIAL_CLIENT_STATE,
  applyClientStatePatch,
  createUnauthenticatedStatePatch,
  reduceBotDeleted,
  reduceBotsList,
  reduceBotsMerged,
} from '../src/bots-client-state.js';

const NOW = '2026-12-22T00:00:00.000Z';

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

function makeSkill(overrides: Partial<SkillDto> = {}): SkillDto {
  return {
    id: 'skill-1',
    name: 'Code Review Playbook',
    slug: 'code-review',
    description: 'Structured review checklist',
    content: '# Code Review\n\n- Check invariants\n- Verify tests',
    mountedBotIds: ['bot-1'],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function createFakeSkillServer(options?: { failSkillsList?: boolean }) {
  const user: UserDto = {
    id: 'user-1',
    email: 'skills@bots.local',
    displayName: 'Skill Tester',
    createdAt: NOW,
  };
  let bots: BotDto[] = [makeBot({ id: 'bot-1', skillIds: ['skill-1'] })];
  let skills: SkillDto[] = [makeSkill()];
  const calls: Array<{ method: string; params: unknown }> = [];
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
        case 'memories.list':
          ok({ memories: [] });
          return;
        case 'skills.list':
          if (options?.failSkillsList) {
            fail('BAD_REQUEST', 'Unknown method: skills.list');
          } else {
            ok({ skills });
          }
          return;
        case 'skills.delete': {
          const { skillId } = req.params as { skillId: string };
          skills = skills.filter((s) => s.id !== skillId);
          bots = bots.map((b) => ({
            ...b,
            skillIds: (b.skillIds ?? []).filter((id) => id !== skillId),
          }));
          ok({ deleted: true, skillId });
          return;
        }
        case 'skills.draftFromSession':
          ok({
            draft: { name: 'Drafted', slug: 'drafted', description: 'd', content: '# D' },
            redactions: [],
            warnings: [],
            sourceMessageCount: 2,
            truncated: false,
          });
          return;
        case 'skills.create': {
          const created = makeSkill({
            id: 'skill-new',
            slug: 'created',
            mountedBotIds: (req.params as { mountBotIds?: string[] }).mountBotIds ?? [],
          });
          ok({ skill: created });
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
          fail('BAD_REQUEST', `Unknown method: ${req.method}`);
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
    setSkills(next: SkillDto[]) {
      skills = next;
    },
    emitSkillsUpdated(next: SkillDto[]) {
      skills = next;
      activeSocket?.emitEvent('skills.updated', { skills: next });
    },
    emitBotsUpdated(next: BotDto[]) {
      bots = next;
      activeSocket?.emitEvent('bots.updated', { bots: next });
    },
    dropSocket() {
      activeSocket?.close(1006, 'network drop');
    },
  };
}

describe('client-core skills immutable reducers', () => {
  it('updates skills immutably without aliasing input arrays or mutating prior state', () => {
    const initial = INITIAL_CLIENT_STATE;
    expect(initial.skills).toEqual([]);

    const incoming = [makeSkill({ id: 's1', mountedBotIds: ['bot-1'] })];
    const patch = reduceSkillsUpdated(incoming);
    const next = applyClientStatePatch(initial, patch, false);

    expect(next.skills).toEqual(incoming);
    expect(next.skills).not.toBe(incoming);
    expect(next.skills[0]).not.toBe(incoming[0]);
    expect(next.skills[0]?.mountedBotIds).not.toBe(incoming[0]?.mountedBotIds);
    expect(initial.skills).toEqual([]);
  });

  it('removes a deleted skill and strips its id from mounted bots immutably', () => {
    const bot1 = makeBot({ id: 'bot-1', skillIds: ['s1', 's2'] });
    const bot2 = makeBot({ id: 'bot-2', isDefault: false, skillIds: ['s2'] });
    const skill1 = makeSkill({ id: 's1', slug: 'one', mountedBotIds: ['bot-1'] });
    const skill2 = makeSkill({ id: 's2', slug: 'two', mountedBotIds: ['bot-1', 'bot-2'] });

    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [bot1, bot2],
      skills: [skill1, skill2],
    };

    const next = applyClientStatePatch(state, reduceSkillDeleted(state, 's1'), false);

    expect(next.skills.map((s) => s.id)).toEqual(['s2']);
    expect(next.bots.find((b) => b.id === 'bot-1')?.skillIds).toEqual(['s2']);
    expect(next.bots.find((b) => b.id === 'bot-2')?.skillIds).toEqual(['s2']);
    // Original state must remain untouched
    expect(state.skills.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(state.bots.find((b) => b.id === 'bot-1')?.skillIds).toEqual(['s1', 's2']);
  });

  it('cleans deleted bot id from skill mountedBotIds and preserves bot.skillIds across bots updates', () => {
    const bot1 = makeBot({ id: 'bot-1', skillIds: ['s1'] });
    const bot2 = makeBot({ id: 'bot-2', isDefault: false, skillIds: ['s1', 's2'] });
    const skill1 = makeSkill({ id: 's1', mountedBotIds: ['bot-1', 'bot-2'] });

    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [bot1, bot2],
      skills: [skill1],
    };

    const afterBotsList = applyClientStatePatch(
      INITIAL_CLIENT_STATE,
      reduceBotsList(INITIAL_CLIENT_STATE, [bot1, bot2]),
      false,
    );
    expect(afterBotsList.bots.find((b) => b.id === 'bot-2')?.skillIds).toEqual(['s1', 's2']);

    const afterBotsMerged = applyClientStatePatch(
      state,
      reduceBotsMerged(state, [{ ...bot2, skillIds: ['s2'] }]),
      false,
    );
    expect(afterBotsMerged.bots.find((b) => b.id === 'bot-1')?.skillIds).toEqual(['s1']);
    expect(afterBotsMerged.bots.find((b) => b.id === 'bot-2')?.skillIds).toEqual(['s2']);
    expect(state.bots.find((b) => b.id === 'bot-2')?.skillIds).toEqual(['s1', 's2']);

    const afterBotDeleted = reduceBotDeleted(state, 'bot-2');
    const nextAfterDelete = applyClientStatePatch(state, afterBotDeleted.patch, false);
    expect(nextAfterDelete.skills[0]?.mountedBotIds).toEqual(['bot-1']);
    expect(state.skills[0]?.mountedBotIds).toEqual(['bot-1', 'bot-2']);

    expect(createUnauthenticatedStatePatch().skills).toEqual([]);
  });
});

describe('BotsClient skills hydration, live WS events, and deleteSkill', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients) {
      c.dispose();
    }
    clients.length = 0;
  });

  it('hydrates skills on connect, stays live on skills.updated and bots.updated, and deletes via skills.delete', async () => {
    const server = createFakeSkillServer();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    // Wait for non-blocking skills.list hydration microtask
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(client.getState().skills.map((s) => s.slug)).toEqual(['code-review']);
    expect(client.getState().bots[0]?.skillIds).toEqual(['skill-1']);

    // Live skills.updated + bots.updated events
    const secondSkill = makeSkill({
      id: 'skill-2',
      name: 'Release Checklist',
      slug: 'release-checklist',
      mountedBotIds: ['bot-1'],
    });
    server.emitSkillsUpdated([makeSkill(), secondSkill]);
    server.emitBotsUpdated([makeBot({ id: 'bot-1', skillIds: ['skill-1', 'skill-2'] })]);

    expect(client.getState().skills.map((s) => s.id)).toEqual(['skill-1', 'skill-2']);
    expect(client.getState().bots[0]?.skillIds).toEqual(['skill-1', 'skill-2']);

    // Explicit deleteSkill sends skills.delete and updates local state immutably
    await client.deleteSkill('skill-1');
    expect(server.calls).toContainEqual({
      method: 'skills.delete',
      params: { skillId: 'skill-1' },
    });
    expect(client.getState().skills.map((s) => s.id)).toEqual(['skill-2']);
    expect(client.getState().bots[0]?.skillIds).toEqual(['skill-2']);

    // Explicit refreshSkills hydrates fresh server snapshot and returns an isolated clone
    const refreshed = [
      makeSkill({
        id: 'skill-3',
        name: 'SQL Audit',
        slug: 'sql-audit',
        mountedBotIds: ['bot-1'],
      }),
    ];
    server.setSkills(refreshed);
    const result = await client.refreshSkills();
    expect(result).toEqual(refreshed);
    expect(client.getState().skills.map((s) => s.id)).toEqual(['skill-3']);

    // Mutating returned array/objects must not mutate ClientState.skills
    result[0]!.name = 'Mutated Locally';
    result[0]!.mountedBotIds.push('bot-injected');
    result.push(makeSkill({ id: 'skill-injected' }));
    expect(client.getState().skills).toHaveLength(1);
    expect(client.getState().skills[0]?.name).toBe('SQL Audit');
    expect(client.getState().skills[0]?.mountedBotIds).toEqual(['bot-1']);
  });

  it('does not block login when skills.list fails on older/fake servers', async () => {
    const server = createFakeSkillServer({ failSkillsList: true });
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(client.getState().authStatus).toBe('authenticated');
    expect(client.getState().bots.length).toBe(1);
    expect(client.getState().skills).toEqual([]);
  });

  it('re-hydrates skills via skills.list after WebSocket reconnect', async () => {
    const server = createFakeSkillServer();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
      baseReconnectDelayMs: 10,
    });
    clients.push(client);

    await client.devQuickLogin();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(client.getState().skills.map((s) => s.id)).toEqual(['skill-1']);

    const updated = [
      makeSkill({ id: 'skill-reconnected', name: 'Post Reconnect', slug: 'post-reconnect' }),
    ];
    server.setSkills(updated);
    server.dropSocket();

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(client.getState().skills.map((s) => s.id)).toEqual(['skill-reconnected']);
  });
});

describe('WsClient.call per-call timeoutMs and legacy 3-arg compatibility', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function createControlledWsClient() {
    let socket: (WebSocketLike & {
      sent: string[];
      emitRaw: (frame: unknown) => void;
    }) | null = null;

    class ControlledSocket implements WebSocketLike {
      readyState: number = WS_READY_STATE.CONNECTING;
      sent: string[] = [];
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
      onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;

      constructor() {
        queueMicrotask(() => {
          this.readyState = WS_READY_STATE.OPEN;
          this.onopen?.({});
        });
      }

      send(data: string): void {
        this.sent.push(data);
      }

      close(code = 1000, reason = ''): void {
        this.readyState = WS_READY_STATE.CLOSED;
        this.onclose?.({ code, reason });
      }

      emitRaw(frame: unknown): void {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }

    const bridge: PlatformBridge = {
      fetch: globalThis.fetch,
      createWebSocket: () => {
        socket = new ControlledSocket();
        return socket;
      },
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => `req-${Math.random().toString(16).slice(2)}`,
    };

    const ws = new WsClient({
      wsUrl: 'ws://localhost/ws',
      bridge,
      getTicket: async () => 'ticket-1',
      heartbeatIntervalMs: 0,
    });

    return {
      ws,
      getSocket: () => socket!,
    };
  }

  it('preserves legacy 3-arg onResult ordering and default 15,000 ms timeout', async () => {
    vi.useFakeTimers();
    const { ws, getSocket } = createControlledWsClient();
    await ws.connect();

    const order: string[] = [];
    ws.onEvent('skills.updated', () => {
      order.push('event');
    });

    const callPromise = ws.call('skills.list', {}, (result) => {
      order.push(`onResult:${result.skills.length}`);
    });
    const sent = JSON.parse(getSocket().sent[0]!) as WsReqFrame;

    getSocket().emitRaw({
      type: 'res',
      id: sent.id,
      ok: true,
      data: { skills: [] },
    });
    getSocket().emitRaw({
      type: 'event',
      event: 'skills.updated',
      payload: { skills: [] },
    });

    await callPromise;
    expect(order).toEqual(['onResult:0', 'event']);

    // Default timeout still expires at 15,000 ms
    const pendingDefault = ws.call('skills.list', {});
    const defaultRejection = pendingDefault.catch((err) => err);
    await vi.advanceTimersByTimeAsync(14_999);
    let settled = false;
    void pendingDefault.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const err = await defaultRejection;
    expect(err).toBeInstanceOf(WsRpcError);
    expect((err as WsRpcError).code).toBe('REQUEST_TIMEOUT');

    ws.disconnect();
  });

  it('applies custom 4th-arg timeoutMs for both shorter and longer RPC deadlines', async () => {
    vi.useFakeTimers();
    const { ws } = createControlledWsClient();
    await ws.connect();

    // Shorter custom timeout (500 ms)
    const shortCall = ws.call('skills.list', {}, undefined, { timeoutMs: 500 });
    const shortRejection = shortCall.catch((err) => err);
    await vi.advanceTimersByTimeAsync(500);
    const shortErr = await shortRejection;
    expect(shortErr).toBeInstanceOf(WsRpcError);
    expect((shortErr as WsRpcError).code).toBe('REQUEST_TIMEOUT');

    // Longer custom timeout (45,000 ms) survives past 15,000 ms default
    const longCall = ws.call(
      'skills.draftFromSession',
      { sessionId: 'bot-1' },
      undefined,
      { timeoutMs: 45_000 },
    );
    const longRejection = longCall.catch((err) => err);
    let longSettled = false;
    void longCall.then(
      () => {
        longSettled = true;
      },
      () => {
        longSettled = true;
      },
    );

    await vi.advanceTimersByTimeAsync(15_000);
    await Promise.resolve();
    expect(longSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(29_999);
    await Promise.resolve();
    expect(longSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const longErr = await longRejection;
    expect(longErr).toBeInstanceOf(WsRpcError);
    expect((longErr as WsRpcError).code).toBe('REQUEST_TIMEOUT');

    ws.disconnect();
  });
});

describe('BotsClient Skill Workshop RPCs', () => {
  it('draftSkillFromSession forwards params through skills.draftFromSession', async () => {
    const server = createFakeSkillServer();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    await client.devQuickLogin();
    const result = await client.draftSkillFromSession({ sessionId: 'bot-1', focusHint: 'tests' });
    expect(result.draft.slug).toBe('drafted');
    expect(server.calls.find((c) => c.method === 'skills.draftFromSession')?.params).toEqual({
      sessionId: 'bot-1',
      focusHint: 'tests',
    });
    client.dispose();
  });

  it('createSkill returns the SkillDto without merging it into local state itself', async () => {
    const server = createFakeSkillServer();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    await client.devQuickLogin();
    await new Promise((r) => setTimeout(r, 0));
    const before = client.getState().skills.map((x) => x.id);
    const skill = await client.createSkill({
      name: 'N',
      description: '',
      content: '# C',
      mountBotIds: ['bot-1'],
    });
    expect(skill.id).toBe('skill-new');
    expect(skill.mountedBotIds).toEqual(['bot-1']);
    expect(client.getState().skills.map((x) => x.id)).toEqual(before);
    client.dispose();
  });
});

describe('hasSettledMessages', () => {
  const msg = (id: string, role: ChatMessageDto['role'] = 'user'): ChatMessageDto => ({
    id,
    role,
    content: id,
    createdAt: NOW,
  });
  const withRun = (messages: ChatMessageDto[], promptId?: string): ClientState => ({
    ...INITIAL_CLIENT_STATE,
    messagesBySessionId: { s1: messages },
    activeRunBySessionId: promptId
      ? ({ s1: { prompt: msg(promptId) } } as unknown as ClientState['activeRunBySessionId'])
      : {},
  });

  it('is false for null and empty sessions', () => {
    expect(hasSettledMessages(INITIAL_CLIENT_STATE, null)).toBe(false);
    expect(hasSettledMessages(withRun([]), 's1')).toBe(false);
  });

  it('is false for a first-turn in-flight Thread (only the prompt)', () => {
    expect(hasSettledMessages(withRun([msg('p1')], 'p1'), 's1')).toBe(false);
  });

  it('is false for a first-turn in-flight Group with relay messages after the prompt', () => {
    const state = withRun([msg('p1'), msg('r1', 'assistant'), msg('r2', 'assistant')], 'p1');
    expect(hasSettledMessages(state, 's1')).toBe(false);
  });

  it('is true when a message predates the active run, or no run is active', () => {
    expect(hasSettledMessages(withRun([msg('old'), msg('p2')], 'p2'), 's1')).toBe(true);
    expect(hasSettledMessages(withRun([msg('old')]), 's1')).toBe(true);
  });
});
