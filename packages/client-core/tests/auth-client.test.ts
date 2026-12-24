import { describe, expect, it } from 'vitest';
import {
  AuthClient,
  WS_READY_STATE,
  createBotsClient,
  type PlatformBridge,
  type SessionTokenStore,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';

const TEST_USER = {
  id: 'user-1',
  email: 'alice@example.com',
  displayName: 'Alice',
  createdAt: '2026-01-01T00:00:00.000Z',
};

interface RecordedCall {
  readonly path: string;
  readonly authorization: string | null;
  readonly credentials: RequestCredentials | undefined;
}

class MemoryTokenStore implements SessionTokenStore {
  value: string | null = null;
  clearCount = 0;

  get(): string | null {
    return this.value;
  }

  set(token: string): void {
    this.value = token;
  }

  clear(): void {
    this.value = null;
    this.clearCount += 1;
  }
}

class AutoReadySocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor() {
    queueMicrotask(() => {
      this.readyState = WS_READY_STATE.OPEN;
      this.onopen?.({});
      this.onmessage?.({
        data: JSON.stringify({
          type: 'event',
          event: 'connection.ready',
          payload: { user: TEST_USER, connectionId: 'conn-1' },
        }),
      });
    });
  }

  send(data: string): void {
    const req = JSON.parse(data) as { id: string; method: string };
    queueMicrotask(() => {
      if (req.method === 'bots.list') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { bots: [] },
          }),
        });
      } else if (req.method === 'groups.list') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { groups: [] },
          }),
        });
      } else if (req.method === 'machines.list') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { machines: [] },
          }),
        });
      } else if (req.method === 'connectors.list') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { connectors: [] },
          }),
        });
      } else if (req.method === 'routines.list') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { routines: [] },
          }),
        });
      }
    });
  }

  close(code = 1000, reason = ''): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.({ code, reason });
  }
}

function createBearerTestHarness(initialServerToken: string | null = 'tok-live') {
  let validToken = initialServerToken;
  const tokenStore = new MemoryTokenStore();
  const calls: RecordedCall[] = [];
  const sockets: AutoReadySocket[] = [];

  const respond = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const bridge: PlatformBridge = {
    sessionToken: tokenStore,
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      const authorization = headers.get('authorization');
      calls.push({
        path,
        authorization,
        credentials: init?.credentials,
      });

      const isAuthed =
        validToken !== null && authorization === `Bearer ${validToken}`;

      switch (path) {
        case '/healthz':
          return respond(200, {
            ok: true,
            service: 'bots-server',
            devLoginEnabled: true,
          });
        case '/api/auth/login':
        case '/api/auth/register':
        case '/api/auth/dev-login':
          validToken = 'tok-issued-1';
          return respond(path === '/api/auth/register' ? 201 : 200, {
            user: TEST_USER,
            sessionToken: validToken,
          });
        case '/api/auth/me':
          return isAuthed
            ? respond(200, { user: TEST_USER })
            : respond(401, {
                error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
              });
        case '/api/auth/ws-ticket':
          return isAuthed
            ? respond(200, {
                ticket: 'client-ticket-1',
                expiresAt: '2026-01-01T00:01:00.000Z',
                purpose: 'client',
              })
            : respond(401, {
                error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
              });
        case '/api/auth/machine-ticket':
          return isAuthed
            ? respond(200, {
                ticket: 'machine-ticket-1',
                expiresAt: '2026-01-01T00:01:00.000Z',
                purpose: 'machine',
              })
            : respond(401, {
                error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
              });
        case '/api/auth/logout':
          if (isAuthed) {
            validToken = null;
          }
          return respond(200, { ok: true });
        default:
          return respond(404, {
            error: { code: 'NOT_FOUND', message: 'Not found' },
          });
      }
    },
    createWebSocket: () => {
      const s = new AutoReadySocket();
      sockets.push(s);
      return s;
    },
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    randomUUID: () => 'uuid-1',
  };

  return {
    bridge,
    tokenStore,
    calls,
    sockets,
    getValidToken: () => validToken,
    setValidToken: (next: string | null) => {
      validToken = next;
    },
  };
}

describe('@bots/client-core Bearer session token bridge', () => {
  it('persists sessionToken on login, attaches Bearer header with credentials=omit, issues machine ticket, and wipes token on logout', async () => {
    const harness = createBearerTestHarness(null);
    const client = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge: harness.bridge,
      heartbeatIntervalMs: 0,
    });

    await client.login({ email: 'alice@example.com', password: 'password123' });

    expect(harness.tokenStore.value).toBe('tok-issued-1');
    expect(client.getState().authStatus).toBe('authenticated');

    const wsTicketCall = harness.calls.find((c) => c.path === '/api/auth/ws-ticket');
    expect(wsTicketCall?.authorization).toBe('Bearer tok-issued-1');
    expect(wsTicketCall?.credentials).toBe('omit');

    const authClient = new AuthClient('http://127.0.0.1:3000', harness.bridge);
    const machineTicket = await authClient.issueMachineTicket();
    expect(machineTicket.ticket).toBe('machine-ticket-1');
    expect(machineTicket.purpose).toBe('machine');

    await client.logout();

    const logoutCall = harness.calls.find((c) => c.path === '/api/auth/logout');
    expect(logoutCall?.authorization).toBe('Bearer tok-issued-1');
    expect(harness.getValidToken()).toBeNull();
    expect(harness.tokenStore.value).toBeNull();
    expect(client.getState().authStatus).toBe('unauthenticated');
    client.dispose();
  });

  it('restores session from stored Bearer token on initialize and clears stale token on 401', async () => {
    const harness = createBearerTestHarness('tok-persisted');
    harness.tokenStore.set('tok-persisted');

    const client = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge: harness.bridge,
      heartbeatIntervalMs: 0,
    });

    await client.initialize();
    expect(client.getState().authStatus).toBe('authenticated');
    client.dispose();

    // Now simulate server revoking token before next app startup
    harness.setValidToken(null);
    const clientAfterRevoke = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge: harness.bridge,
      heartbeatIntervalMs: 0,
    });

    await clientAfterRevoke.initialize();
    expect(clientAfterRevoke.getState().authStatus).toBe('unauthenticated');
    expect(harness.tokenStore.value).toBeNull();
    clientAfterRevoke.dispose();
  });

  it('does not clear a newer stored token when an in-flight initialize() receives a stale 401', async () => {
    const tokenStore = new MemoryTokenStore();
    tokenStore.set('tok-old');

    let resolveMe!: (response: Response) => void;
    const mePromise = new Promise<Response>((resolve) => {
      resolveMe = resolve;
    });
    let resolveMeCalled!: () => void;
    const meCalled = new Promise<void>((resolve) => {
      resolveMeCalled = resolve;
    });

    const bridge: PlatformBridge = {
      sessionToken: tokenStore,
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === '/healthz') {
          return new Response(
            JSON.stringify({ ok: true, service: 'bots-server', devLoginEnabled: true }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (path === '/api/auth/me') {
          resolveMeCalled();
          return mePromise;
        }
        return new Response('{}', { status: 404 });
      },
      createWebSocket: () => new AutoReadySocket(),
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => 'uuid-stale',
    };

    const client = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge,
      heartbeatIntervalMs: 0,
    });

    const initPromise = client.initialize();
    // Wait until /api/auth/me has actually read and sent 'tok-old'.
    await meCalled;
    // Simulate main window signing in and saving a newer token while /api/auth/me is in flight.
    tokenStore.set('tok-new');

    resolveMe(
      new Response(
        JSON.stringify({
          error: { code: 'UNAUTHORIZED', message: 'Stale token' },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    );

    await initPromise;
    expect(tokenStore.value).toBe('tok-new');
    expect(tokenStore.clearCount).toBe(0);
    expect(client.getState().authStatus).not.toBe('unauthenticated');
    client.dispose();
  });

  it('preserves token and auth state when sessionToken.get() throws during 401 handling', async () => {
    let shouldThrow = false;
    let clearCount = 0;
    const bridge: PlatformBridge = {
      sessionToken: {
        get: () => {
          if (shouldThrow) throw new Error('keychain locked');
          return 'tok-live';
        },
        set: () => undefined,
        clear: () => {
          clearCount += 1;
        },
      },
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === '/healthz') {
          return new Response(
            JSON.stringify({ ok: true, service: 'bots-server', devLoginEnabled: true }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (path === '/api/auth/me') {
          shouldThrow = true;
          return new Response(
            JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Expired' } }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      },
      createWebSocket: () => new AutoReadySocket(),
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => 'uuid-throw',
    };

    const client = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge,
      heartbeatIntervalMs: 0,
    });

    await client.initialize();
    expect(clearCount).toBe(0);
    expect(client.getState().authStatus).toBe('unknown');
    client.dispose();
  });
});
