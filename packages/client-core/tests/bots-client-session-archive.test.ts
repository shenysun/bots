import { afterEach, describe, expect, it } from 'vitest';
import type {
  BotDto,
  ChatMessageDto,
  GroupDto,
  SessionSearchHitDto,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import {
  BotsClient,
  WS_READY_STATE,
  createBotsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';
import {
  INITIAL_CLIENT_STATE,
  applyClientStatePatch,
  reduceBotDeleted,
  reduceBotsList,
  reduceGroupDeleted,
  reduceGroupsList,
  type ClientState,
} from '../src/bots-client-state.js';

const NOW = '2026-12-26T00:00:00.000Z';

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-default',
    userId: 'user-1',
    name: 'Prime',
    description: 'Default main bot',
    avatar: 'sparkles',
    systemPrompt: 'Be helpful',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: true,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<GroupDto> = {}): GroupDto {
  return {
    id: 'group-1',
    userId: 'user-1',
    name: 'Review Team',
    description: 'Code review group',
    memberBotIds: ['bot-default'],
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('active-first fallback selection in client-core reducers', () => {
  it('prefers active default Bot, then first active Bot, then first active Group, then any remaining session in reduceBotsList', () => {
    const archivedBot = makeBot({
      id: 'bot-archived',
      name: 'Old Bot',
      isDefault: false,
      archivedAt: NOW,
    });
    const activeDerived = makeBot({
      id: 'bot-active',
      name: 'Coder',
      isDefault: false,
      archivedAt: null,
    });
    const defaultBot = makeBot({
      id: 'bot-default',
      name: 'Prime',
      isDefault: true,
      archivedAt: null,
    });
    const activeGroup = makeGroup({ id: 'group-active', archivedAt: null });
    const archivedGroup = makeGroup({ id: 'group-archived', archivedAt: NOW });

    // 1. Default active Bot wins over earlier archived/derived bots
    const r1 = reduceBotsList(
      { ...INITIAL_CLIENT_STATE, groups: [activeGroup] },
      [archivedBot, activeDerived, defaultBot],
    );
    expect(r1.selectedSessionId).toBe('bot-default');

    // 2. First active Bot wins when no default Bot exists
    const r2 = reduceBotsList(
      { ...INITIAL_CLIENT_STATE, groups: [activeGroup] },
      [archivedBot, activeDerived],
    );
    expect(r2.selectedSessionId).toBe('bot-active');

    // 3. First active Group wins when all Bots are archived
    const r3 = reduceBotsList(
      { ...INITIAL_CLIENT_STATE, groups: [archivedGroup, activeGroup] },
      [archivedBot],
    );
    expect(r3.selectedSessionId).toBe('group-active');

    // 4. Falls back to remaining archived session when nothing is active
    const r4 = reduceBotsList(
      { ...INITIAL_CLIENT_STATE, groups: [archivedGroup] },
      [archivedBot],
    );
    expect(r4.selectedSessionId).toBe('bot-archived');
  });

  it('prefers active sessions in reduceGroupsList when current selection is missing', () => {
    const archivedBot = makeBot({
      id: 'bot-archived',
      isDefault: false,
      archivedAt: NOW,
    });
    const archivedGroup = makeGroup({ id: 'group-archived', archivedAt: NOW });
    const activeGroup = makeGroup({ id: 'group-active', archivedAt: null });

    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [archivedBot],
      selectedSessionId: 'deleted-id',
    };

    const patch = reduceGroupsList(state, [archivedGroup, activeGroup]);
    expect(patch.selectedSessionId).toBe('group-active');
    expect(state.selectedSessionId).toBe('deleted-id');
  });

  it('prefers active Bot or active Group in reduceBotDeleted and reduceGroupDeleted', () => {
    const archivedBot = makeBot({
      id: 'bot-archived',
      isDefault: false,
      archivedAt: NOW,
    });
    const selectedBot = makeBot({
      id: 'bot-selected',
      isDefault: false,
      archivedAt: null,
    });
    const activeGroup = makeGroup({ id: 'group-active', archivedAt: null });
    const archivedGroup = makeGroup({ id: 'group-archived', archivedAt: NOW });

    const botState: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [archivedBot, selectedBot],
      groups: [archivedGroup, activeGroup],
      selectedSessionId: 'bot-selected',
    };

    const botDel = reduceBotDeleted(botState, 'bot-selected');
    expect(botDel.patch.selectedSessionId).toBe('group-active');
    expect(botDel.sessionIdToLoad).toBe('group-active');
    expect(botState.bots).toHaveLength(2);

    const groupState: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [archivedBot],
      groups: [archivedGroup, activeGroup, makeGroup({ id: 'group-selected', archivedAt: null })],
      selectedSessionId: 'group-selected',
    };

    const groupDel = reduceGroupDeleted(groupState, 'group-selected');
    const nextGroupState = applyClientStatePatch(groupState, groupDel.patch, false);
    expect(nextGroupState.selectedSessionId).toBe('group-active');
    expect(groupDel.sessionIdToLoad).toBe('group-active');
    expect(groupState.groups).toHaveLength(3);
  });
});

function makeMessage(id: string, content: string): ChatMessageDto {
  return {
    id,
    role: 'assistant',
    content,
    createdAt: NOW,
  };
}

function createFakeArchiveServer(initial: {
  bots: BotDto[];
  groups?: GroupDto[];
  messagesBySessionId?: Record<string, ChatMessageDto[]>;
  searchHandler?: (query: string) => {
    query: string;
    results: SessionSearchHitDto[];
    truncated: boolean;
  };
  emitBroadcastBeforeRpcReply?: boolean;
}) {
  const user: UserDto = {
    id: 'user-1',
    email: 'archive@bots.local',
    displayName: 'Archive Tester',
    createdAt: NOW,
  };
  let bots = [...initial.bots];
  let groups = [...(initial.groups ?? [])];
  const messagesBySessionId = initial.messagesBySessionId ?? {};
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
        this.emitEvent('connection.ready', { user, connectionId: 'conn-1' });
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
          ok({ groups });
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
          ok({ skills: [] });
          return;
        case 'channels.list':
          ok({ channels: [] });
          return;
        case 'routines.list':
          ok({ routines: [] });
          return;
        case 'artifacts.list':
          ok({ artifacts: [] });
          return;
        case 'attention.list':
          ok({ items: [] });
          return;
        case 'activity.list':
          ok({ items: [] });
          return;
        case 'push.status':
          ok({ configured: false, vapidPublicKey: null, subscribed: false, subscriptionCount: 0 });
          return;
        case 'digest.settings.get':
          ok({ settings: null });
          return;
        case 'sessions.archive': {
          const { sessionId, archived } = req.params as { sessionId: string; archived: boolean };
          const archivedAt = archived ? NOW : null;
          const bot = bots.find((b) => b.id === sessionId);
          if (bot) {
            bots = bots.map((b) => (b.id === sessionId ? { ...b, archivedAt } : b));
            if (initial.emitBroadcastBeforeRpcReply) {
              this.emitEvent('bots.updated', { bots });
            }
            ok({ sessionId, kind: 'bot', archivedAt });
            return;
          }
          const group = groups.find((g) => g.id === sessionId);
          if (group) {
            const updated = { ...group, archivedAt };
            groups = groups.map((g) => (g.id === sessionId ? updated : g));
            if (initial.emitBroadcastBeforeRpcReply) {
              this.emitEvent('groups.updated', { group: updated });
            }
            ok({ sessionId, kind: 'group', archivedAt });
            return;
          }
          fail('NOT_FOUND', 'Session not found');
          return;
        }
        case 'sessions.search': {
          const { query } = req.params as { query: string };
          if (!query.trim()) {
            fail('VALIDATION_ERROR', 'Query must not be empty');
            return;
          }
          const result = initial.searchHandler?.(query) ?? {
            query: query.trim(),
            results: [],
            truncated: false,
          };
          ok(result);
          return;
        }
        case 'chat.messages.list': {
          const { sessionId } = req.params as { sessionId: string };
          ok({ sessionId, messages: messagesBySessionId[sessionId] ?? [] });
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
    emitBotsUpdated(next: BotDto[]) {
      bots = next;
      activeSocket?.emitEvent('bots.updated', { bots: next });
    },
    emitGroupUpdated(group: GroupDto) {
      groups = groups.map((g) => (g.id === group.id ? group : g));
      activeSocket?.emitEvent('groups.updated', { group });
    },
  };
}

describe('BotsClient.archiveSession and remote WS archive handling', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients) {
      c.dispose();
    }
    clients.length = 0;
  });

  it('redirects to default Bot and loads fallback messages when locally archiving the selected Bot', async () => {
    const derivedBot = makeBot({ id: 'bot-derived', name: 'Coder', isDefault: false });
    const defaultBot = makeBot({ id: 'bot-default', name: 'Prime', isDefault: true });
    const server = createFakeArchiveServer({
      bots: [derivedBot],
      messagesBySessionId: {
        'bot-default': [makeMessage('m-default-1', 'Welcome back to Prime')],
      },
      emitBroadcastBeforeRpcReply: true,
    });
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    // Initial selection is derivedBot; now defaultBot arrives without changing selection
    server.emitBotsUpdated([derivedBot, defaultBot]);
    expect(client.getState().selectedSessionId).toBe('bot-derived');
    expect(client.getState().messagesBySessionId['bot-default']).toBeUndefined();

    const prevBotsRef = client.getState().bots;
    const res = await client.archiveSession('bot-derived', true);

    expect(res).toEqual({ sessionId: 'bot-derived', kind: 'bot', archivedAt: NOW });
    expect(server.calls).toContainEqual({
      method: 'sessions.archive',
      params: { sessionId: 'bot-derived', archived: true },
    });
    expect(client.getState().selectedSessionId).toBe('bot-default');
    expect(client.getState().bots).not.toBe(prevBotsRef);
    expect(client.getState().bots.find((b) => b.id === 'bot-derived')?.archivedAt).toBe(NOW);
    expect(server.calls).toContainEqual({
      method: 'chat.messages.list',
      params: { sessionId: 'bot-default' },
    });
    expect(client.getState().messagesBySessionId['bot-default']?.[0]?.content).toBe(
      'Welcome back to Prime',
    );
  });

  it('redirects and loads fallback messages when locally archiving the selected Group, and unarchives cleanly', async () => {
    const activeBot = makeBot({ id: 'bot-active', name: 'Helper', isDefault: false });
    const group = makeGroup({ id: 'group-1', name: 'Design Group', memberBotIds: ['bot-active'] });
    const server = createFakeArchiveServer({
      bots: [],
      groups: [group],
      messagesBySessionId: {
        'bot-active': [makeMessage('m-active-1', 'Helper ready')],
      },
      emitBroadcastBeforeRpcReply: true,
    });
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    server.emitBotsUpdated([activeBot]);
    expect(client.getState().selectedSessionId).toBe('group-1');
    expect(client.getState().messagesBySessionId['bot-active']).toBeUndefined();

    await client.archiveSession('group-1', true);

    expect(client.getState().selectedSessionId).toBe('bot-active');
    expect(client.getState().groups.find((g) => g.id === 'group-1')?.archivedAt).toBe(NOW);
    expect(client.getState().messagesBySessionId['bot-active']?.[0]?.content).toBe('Helper ready');

    // Unarchiving a non-selected group keeps selection unchanged and clears archivedAt
    const unarchiveRes = await client.archiveSession('group-1', false);
    expect(unarchiveRes).toEqual({ sessionId: 'group-1', kind: 'group', archivedAt: null });
    expect(client.getState().selectedSessionId).toBe('bot-active');
    expect(client.getState().groups.find((g) => g.id === 'group-1')?.archivedAt).toBeNull();
  });

  it('keeps the currently open session selected when archived remotely via WS frames', async () => {
    const defaultBot = makeBot({ id: 'bot-default', name: 'Prime', isDefault: true });
    const derivedBot = makeBot({ id: 'bot-derived', name: 'Coder', isDefault: false });
    const group = makeGroup({ id: 'group-1', name: 'Review', memberBotIds: ['bot-default'] });
    const server = createFakeArchiveServer({
      bots: [defaultBot, derivedBot],
      groups: [group],
    });
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    await client.selectSession('bot-derived');
    expect(client.getState().selectedSessionId).toBe('bot-derived');

    // Remote archive via bots.updated keeps derivedBot open
    server.emitBotsUpdated([defaultBot, { ...derivedBot, archivedAt: NOW }]);
    expect(client.getState().selectedSessionId).toBe('bot-derived');
    expect(client.getState().bots.find((b) => b.id === 'bot-derived')?.archivedAt).toBe(NOW);

    // Remote archive via groups.updated keeps group open
    await client.selectSession('group-1');
    server.emitGroupUpdated({ ...group, archivedAt: NOW });
    expect(client.getState().selectedSessionId).toBe('group-1');
    expect(client.getState().groups.find((g) => g.id === 'group-1')?.archivedAt).toBe(NOW);
  });

  it('calls sessions.search RPC via BotsClient.searchSessions and returns hits or surfaces RPC errors', async () => {
    const defaultBot = makeBot({ id: 'bot-default', name: 'Prime', isDefault: true });
    const hits: SessionSearchHitDto[] = [
      {
        sessionId: 'bot-archived',
        kind: 'bot',
        title: 'Old Coder',
        archived: true,
        messageId: 'msg-9',
        role: 'assistant',
        snippet: '…项目复盘清单已完成…',
        matchedAt: NOW,
      },
      {
        sessionId: 'group-1',
        kind: 'group',
        title: 'Review Team',
        archived: false,
        messageId: 'msg-12',
        role: 'assistant',
        senderBotId: 'bot-default',
        snippet: '…项目复盘清单摘要…',
        matchedAt: NOW,
      },
    ];
    const server = createFakeArchiveServer({
      bots: [defaultBot],
      searchHandler: (query) => ({
        query: query.trim(),
        results: hits,
        truncated: true,
      }),
    });
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();

    const result = await client.searchSessions('项目复盘清单');
    expect(server.calls).toContainEqual({
      method: 'sessions.search',
      params: { query: '项目复盘清单' },
    });
    expect(result).toEqual({
      query: '项目复盘清单',
      results: hits,
      truncated: true,
    });

    await expect(client.searchSessions('   ')).rejects.toThrow('Query must not be empty');
  });
});
