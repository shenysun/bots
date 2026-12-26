import { describe, expect, it } from 'vitest';
import type { ModelTierStatuses, WsReqFrame } from '@bots/protocol';
import {
  INITIAL_CLIENT_STATE,
  createUnauthenticatedStatePatch,
} from '../src/bots-client-state.js';
import {
  createBotsClient,
  WS_READY_STATE,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';

const SAMPLE_STATUSES: ModelTierStatuses = {
  default: { configured: true, warnings: [] },
  fast: { configured: true, warnings: ['missing_vision'] },
  balanced: { configured: false, warnings: ['unmapped_tier'] },
  deep: { configured: true, warnings: ['missing_tool_use', 'missing_vision'] },
};

const TEST_USER = {
  id: 'user-1',
  email: 'dev@example.com',
  displayName: 'Dev',
  createdAt: '2026-12-22T00:00:00.000Z',
};

class FakeSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send(data: string): void {
    const frame = JSON.parse(data) as WsReqFrame;
    const emptyLists: Record<string, unknown> = {
      'bots.list': { bots: [] },
      'groups.list': { groups: [] },
      'machines.list': { machines: [] },
      'channels.list': { channels: [] },
      'connectors.list': { connectors: [] },
      'skills.list': { skills: [] },
      'memories.list': { memories: [] },
      'routines.list': { routines: [], routineWriteGuardEnabled: true },
      'artifacts.list': { artifacts: [] },
      'attention.list': { items: [] },
      'activity.list': { items: [] },
    };
    this.deliver({
      type: 'res',
      id: frame.id,
      ok: true,
      data: emptyLists[frame.method] ?? {},
    });
  }

  close(code = 1000, reason = ''): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.onclose?.({ code, reason });
  }

  open(): void {
    this.readyState = WS_READY_STATE.OPEN;
    this.onopen?.({});
  }

  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('ClientState modelTierStatuses hydration and reset', () => {
  it('defaults to null in INITIAL_CLIENT_STATE and resets to null in unauthenticated patch', () => {
    expect(INITIAL_CLIENT_STATE.modelTierStatuses).toBeNull();
    expect(createUnauthenticatedStatePatch().modelTierStatuses).toBeNull();
  });

  it('hydrates modelTierStatuses on BotsClient connection.ready, clears when omitted, and resets on logout', async () => {
    const sockets: FakeSocket[] = [];
    let uuidSeq = 0;

    const bridge: PlatformBridge = {
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/healthz')) {
          return jsonResponse({
            status: 'ok',
            service: 'bots-server',
            time: '2026-12-22T00:00:00.000Z',
            devLoginEnabled: true,
          });
        }
        if (url.endsWith('/api/auth/me')) {
          return jsonResponse({ user: TEST_USER });
        }
        if (url.endsWith('/api/auth/ws-ticket')) {
          return jsonResponse({
            ticket: 'ws-ticket-1',
            expiresAt: '2026-12-22T10:00:00.000Z',
          });
        }
        return jsonResponse({ ok: true });
      },
      createWebSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.open());
        return socket;
      },
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => `uuid-${++uuidSeq}`,
    };

    const client = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge,
      heartbeatIntervalMs: 0,
    });

    await client.initialize();
    await Promise.resolve();
    expect(client.getState().modelTierStatuses).toBeNull();

    sockets[0]!.deliver({
      type: 'event',
      event: 'connection.ready',
      payload: {
        user: TEST_USER,
        connectionId: 'conn-1',
        modelTierStatuses: SAMPLE_STATUSES,
      },
    });
    expect(client.getState().modelTierStatuses).toEqual(SAMPLE_STATUSES);

    // Omitting modelTierStatuses on a subsequent connection.ready resets to null
    sockets[0]!.deliver({
      type: 'event',
      event: 'connection.ready',
      payload: {
        user: TEST_USER,
        connectionId: 'conn-2',
      },
    });
    expect(client.getState().modelTierStatuses).toBeNull();

    // Hydrate again, then logout -> resets to null
    sockets[0]!.deliver({
      type: 'event',
      event: 'connection.ready',
      payload: {
        user: TEST_USER,
        connectionId: 'conn-3',
        modelTierStatuses: SAMPLE_STATUSES,
      },
    });
    expect(client.getState().modelTierStatuses).toEqual(SAMPLE_STATUSES);

    await client.logout();
    expect(client.getState().authStatus).toBe('unauthenticated');
    expect(client.getState().modelTierStatuses).toBeNull();

    client.dispose();
  });
});
