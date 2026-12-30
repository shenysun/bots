import { afterEach, describe, expect, it } from 'vitest';
import type {
  BotDto,
  McpConnectorDto,
  OAuthConfiguredProvider,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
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
import { createUnauthenticatedStatePatch } from '../src/bots-client-state.js';

const NOW = '2026-12-29T00:00:00.000Z';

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
    connectorIds: [],
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeConnector(
  overrides: Partial<McpConnectorDto> = {},
): McpConnectorDto {
  return {
    id: 'conn-1',
    userId: 'user-1',
    name: 'Google Calendar',
    slug: 'google_calendar',
    transport: 'http',
    url: 'https://calendarmcp.googleapis.com/mcp/v1self',
    authType: 'oauth2',
    oauthStatus: 'connected',
    headerKeys: [],
    approvalMode: 'write_only',
    enabled: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function createFakeConnectorServer(options?: {
  initialProviders?: OAuthConfiguredProvider[];
  initialConnectors?: McpConnectorDto[];
}) {
  const user: UserDto = {
    id: 'user-1',
    email: 'connectors@bots.local',
    displayName: 'Connector Tester',
    createdAt: NOW,
  };
  let connectors: McpConnectorDto[] = [...(options?.initialConnectors ?? [])];
  let oauthProvidersConfigured: OAuthConfiguredProvider[] | undefined =
    options?.initialProviders ? [...options.initialProviders] : [];
  let activeSocket: MockWs | null = null;
  let connectorsListCalls = 0;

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
          connectionId: `conn-${connectorsListCalls + 1}`,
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
      const ok = (payload: unknown) => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: payload,
          }),
        });
      };

      switch (req.method) {
        case 'bots.list':
          ok({ bots: [makeBot()] });
          return;
        case 'groups.list':
          ok({ groups: [] });
          return;
        case 'machines.list':
          ok({ machines: [] });
          return;
        case 'channels.list':
          ok({ channels: [] });
          return;
        case 'connectors.list':
          connectorsListCalls += 1;
          ok({
            connectors,
            ...(oauthProvidersConfigured !== undefined
              ? { oauthProvidersConfigured }
              : {}),
          });
          return;
        case 'secrets.list':
          ok({ secrets: [] });
          return;
        case 'routines.list':
          ok({ routines: [] });
          return;
        case 'memories.list':
          ok({ memories: [] });
          return;
        case 'artifacts.list':
          ok({ artifacts: [] });
          return;
        case 'skills.list':
          ok({ skills: [] });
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
        case 'digest.settings.get':
          ok({
            settings: {
              enabled: false,
              frequency: 'daily',
              sendHourLocal: 9,
              timezone: 'UTC',
            },
          });
          return;
        case 'chat.messages.list':
          ok({ sessionId: (req.params as { sessionId: string }).sessionId, messages: [] });
          return;
        case 'chat.subscribe':
          ok({
            mode: 'snapshot',
            sessionId: (req.params as { sessionId: string }).sessionId,
            runId: null,
            status: null,
          });
          return;
        default:
          ok({});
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
    if (path === '/api/auth/logout') {
      return jsonRes(200, { ok: true });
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
    storage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => {
        storage.set(k, v);
      },
      removeItem: (k) => {
        storage.delete(k);
      },
    },
    createWebSocket: () => {
      activeSocket = new MockWs();
      return activeSocket;
    },
    randomUUID: () => 'uuid-1',
  };

  return {
    bridge,
    setProviders(next: OAuthConfiguredProvider[] | undefined) {
      oauthProvidersConfigured = next ? [...next] : undefined;
    },
    setConnectors(next: McpConnectorDto[]) {
      connectors = [...next];
    },
    getSocket: () => activeSocket,
    getConnectorsListCalls: () => connectorsListCalls,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('BotsClient connectors & oauthProvidersConfigured sync', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients.splice(0)) {
      c.dispose();
    }
  });

  it('defaults oauthProvidersConfigured to [] in INITIAL_CLIENT_STATE and unauthenticated patch', () => {
    expect(INITIAL_CLIENT_STATE.oauthProvidersConfigured).toEqual([]);
    expect(createUnauthenticatedStatePatch().oauthProvidersConfigured).toEqual(
      [],
    );
  });

  it('syncs oauthProvidersConfigured on connect, resets on disconnect, re-syncs on reconnect, and preserves across connectors.updated', async () => {
    const server = createFakeConnectorServer({
      initialProviders: ['google_workspace'],
      initialConnectors: [makeConnector()],
    });
    const client = createBotsClient({
      baseUrl: 'https://bots.example.com/',
      wsUrl: 'wss://bots.example.com/ws',
      bridge: server.bridge,
      baseReconnectDelayMs: 15,
    });
    clients.push(client);

    expect(client.baseUrl).toBe('https://bots.example.com');

    await client.devQuickLogin();
    await waitFor(() => client.getState().oauthProvidersConfigured.length === 1);
    expect(client.getState().oauthProvidersConfigured).toEqual([
      'google_workspace',
    ]);
    expect(client.getState().connectors).toHaveLength(1);

    // connectors.updated push updates connectors without clobbering oauthProvidersConfigured
    const updatedConnector = makeConnector({ id: 'conn-2', slug: 'google_gmail', name: 'Gmail' });
    server.getSocket()!.emitEvent('connectors.updated', {
      connectors: [makeConnector(), updatedConnector],
    });
    expect(client.getState().connectors).toHaveLength(2);
    expect(client.getState().oauthProvidersConfigured).toEqual([
      'google_workspace',
    ]);

    // Simulate server restart without Google OAuth configured: disconnect resets capability immediately
    server.setProviders([]);
    const listCallsBeforeDrop = server.getConnectorsListCalls();
    server.getSocket()!.close(1012, 'Server restarting');

    expect(client.getState().wsStatus).not.toBe('connected');
    expect(client.getState().oauthProvidersConfigured).toEqual([]);

    // Wait for reconnect + resync
    await waitFor(
      () =>
        client.getState().wsStatus === 'connected' &&
        server.getConnectorsListCalls() > listCallsBeforeDrop,
    );
    expect(client.getState().oauthProvidersConfigured).toEqual([]);

    // Simulate server restart WITH Google OAuth newly configured: reconnect populates capability
    server.setProviders(['google_workspace']);
    const listCallsBeforeSecondDrop = server.getConnectorsListCalls();
    server.getSocket()!.close(1012, 'Server restarting');
    expect(client.getState().oauthProvidersConfigured).toEqual([]);

    await waitFor(
      () =>
        client.getState().wsStatus === 'connected' &&
        server.getConnectorsListCalls() > listCallsBeforeSecondDrop &&
        client.getState().oauthProvidersConfigured.includes('google_workspace'),
    );
    expect(client.getState().oauthProvidersConfigured).toEqual([
      'google_workspace',
    ]);

    // Logout resets oauthProvidersConfigured to []
    await client.logout();
    expect(client.getState().oauthProvidersConfigured).toEqual([]);
  });

  it('defaults oauthProvidersConfigured to [] when older servers omit the field in connectors.list', async () => {
    const server = createFakeConnectorServer({ initialProviders: ['google_workspace'] });
    const client = createBotsClient({
      baseUrl: 'https://bots.example.com',
      wsUrl: 'wss://bots.example.com/ws',
      bridge: server.bridge,
    });
    clients.push(client);

    await client.devQuickLogin();
    await waitFor(() => client.getState().oauthProvidersConfigured.length === 1);

    server.setProviders(undefined);
    await client.refreshConnectors();
    expect(client.getState().oauthProvidersConfigured).toEqual([]);
  });
});
