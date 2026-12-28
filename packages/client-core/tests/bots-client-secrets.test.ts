import { afterEach, describe, expect, it } from 'vitest';
import type {
  BotDto,
  ExecutionSecretDto,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import {
  BotsClient,
  WS_READY_STATE,
  createBotsClient,
  reduceSecretDeleted,
  reduceSecretUpserted,
  reduceSecretsUpdated,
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
} from '../src/bots-client-state.js';

const NOW = '2026-12-26T00:00:00.000Z';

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

function makeSecret(
  overrides: Partial<ExecutionSecretDto> = {},
): ExecutionSecretDto {
  return {
    id: 'sec-1',
    name: 'API_TOKEN',
    description: 'External API token',
    targetScope: 'both',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function createFakeSecretServer(options?: { failSecretsList?: boolean }) {
  const user: UserDto = {
    id: 'user-1',
    email: 'secrets@bots.local',
    displayName: 'Secrets Tester',
    createdAt: NOW,
  };
  let bots: BotDto[] = [makeBot({ id: 'bot-1', secretIds: ['sec-1'] })];
  let secrets: ExecutionSecretDto[] = [makeSecret()];
  let seq = 2;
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
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: payload,
          }),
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
        case 'channels.list':
          ok({ channels: [] });
          return;
        case 'connectors.list':
          ok({ connectors: [] });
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
        case 'secrets.list':
          if (options?.failSecretsList) {
            fail('BAD_REQUEST', 'Unknown method: secrets.list');
          } else {
            ok({ secrets });
          }
          return;
        case 'secrets.create': {
          const params = req.params as {
            name: string;
            value: string;
            description?: string;
            targetScope?: ExecutionSecretDto['targetScope'];
          };
          const created: ExecutionSecretDto = {
            id: `sec-${seq++}`,
            name: params.name,
            description: params.description ?? '',
            targetScope: params.targetScope ?? 'both',
            createdAt: NOW,
            updatedAt: NOW,
          };
          secrets = [...secrets, created];
          ok({ secret: created });
          return;
        }
        case 'secrets.update': {
          const params = req.params as {
            secretId: string;
            name?: string;
            value?: string;
            description?: string;
            targetScope?: ExecutionSecretDto['targetScope'];
          };
          const existing = secrets.find((s) => s.id === params.secretId);
          if (!existing) {
            fail('NOT_FOUND', 'Secret not found');
            return;
          }
          const updated: ExecutionSecretDto = {
            ...existing,
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.description !== undefined
              ? { description: params.description }
              : {}),
            ...(params.targetScope !== undefined
              ? { targetScope: params.targetScope }
              : {}),
            updatedAt: '2026-12-26T01:00:00.000Z',
          };
          secrets = secrets.map((s) => (s.id === updated.id ? updated : s));
          ok({ secret: updated });
          return;
        }
        case 'secrets.delete': {
          const { secretId } = req.params as { secretId: string };
          secrets = secrets.filter((s) => s.id !== secretId);
          bots = bots.map((b) => ({
            ...b,
            secretIds: b.secretIds.filter((id) => id !== secretId),
          }));
          ok({ deleted: true, secretId });
          return;
        }
        case 'bots.setSecrets': {
          const { botId, secretIds } = req.params as {
            botId: string;
            secretIds: string[];
          };
          const target = bots.find((b) => b.id === botId);
          if (!target) {
            fail('NOT_FOUND', 'Bot not found');
            return;
          }
          const updatedBot: BotDto = {
            ...target,
            secretIds: [...secretIds],
          };
          bots = bots.map((b) => (b.id === botId ? updatedBot : b));
          ok({ bot: updatedBot });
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
      return jsonRes(200, {
        ok: true,
        service: 'bots-server',
        devLoginEnabled: true,
      });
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
    setSecrets(next: ExecutionSecretDto[]) {
      secrets = next;
    },
    emitSecretsUpdated(next: ExecutionSecretDto[]) {
      secrets = next;
      activeSocket?.emitEvent('secrets.updated', { secrets: next });
    },
    dropSocket() {
      activeSocket?.close(1006, 'network drop');
    },
  };
}

describe('client-core secrets immutable reducers', () => {
  it('updates secrets immutably without aliasing inputs', () => {
    expect(INITIAL_CLIENT_STATE.secrets).toEqual([]);
    expect(createUnauthenticatedStatePatch().secrets).toEqual([]);

    const incoming = [makeSecret({ id: 'sec-1', name: 'DEPLOY_KEY' })];
    const next = applyClientStatePatch(
      INITIAL_CLIENT_STATE,
      reduceSecretsUpdated(incoming),
      false,
    );

    expect(next.secrets).toEqual(incoming);
    expect(next.secrets).not.toBe(incoming);
    expect(next.secrets[0]).not.toBe(incoming[0]);
    expect(INITIAL_CLIENT_STATE.secrets).toEqual([]);
  });

  it('upserts and deletes secrets immutably while pruning deleted secretIds from bots', () => {
    const s1 = makeSecret({ id: 'sec-1', name: 'API_TOKEN' });
    const s2 = makeSecret({
      id: 'sec-2',
      name: 'CLOUD_KEY',
      targetScope: 'cloud_sandbox',
    });
    const bot1 = makeBot({ id: 'bot-1', secretIds: ['sec-1', 'sec-2'] });
    const bot2 = makeBot({
      id: 'bot-2',
      isDefault: false,
      secretIds: ['sec-2'],
    });
    const base: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [bot1, bot2],
      secrets: [s1],
    };

    const afterInsert = applyClientStatePatch(
      base,
      reduceSecretUpserted(base, s2),
      false,
    );
    expect(afterInsert.secrets.map((s) => s.id)).toEqual(['sec-1', 'sec-2']);
    expect(base.secrets.map((s) => s.id)).toEqual(['sec-1']);

    const rotated = { ...s2, description: 'Rotated key', targetScope: 'desktop_host' as const };
    const afterUpdate = applyClientStatePatch(
      afterInsert,
      reduceSecretUpserted(afterInsert, rotated),
      false,
    );
    expect(afterUpdate.secrets[1]?.targetScope).toBe('desktop_host');
    expect(afterUpdate.secrets[1]?.description).toBe('Rotated key');

    const afterDelete = applyClientStatePatch(
      afterUpdate,
      reduceSecretDeleted(afterUpdate, 'sec-1'),
      false,
    );
    expect(afterDelete.secrets.map((s) => s.id)).toEqual(['sec-2']);
    expect(afterDelete.bots.find((b) => b.id === 'bot-1')?.secretIds).toEqual([
      'sec-2',
    ]);
    expect(afterDelete.bots.find((b) => b.id === 'bot-2')?.secretIds).toEqual([
      'sec-2',
    ]);
    // Original state untouched
    expect(afterUpdate.bots.find((b) => b.id === 'bot-1')?.secretIds).toEqual([
      'sec-1',
      'sec-2',
    ]);
  });
});

describe('BotsClient secrets hydration, CRUD, mount toggles, WS events, and logout reset', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients) {
      c.dispose();
    }
    clients.length = 0;
  });

  it('hydrates secrets on connect, performs create/update/rotate/delete/setBotSecrets, handles secrets.updated, and clears on logout', async () => {
    const server = createFakeSecretServer();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: server.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(client.getState().secrets.map((s) => s.name)).toEqual(['API_TOKEN']);
    expect(client.getState().bots[0]?.secretIds).toEqual(['sec-1']);

    // Create secret (write-only value never echoed in DTO)
    const created = await client.createSecret({
      name: 'STRIPE_KEY',
      value: 'sec_test_stripe_value_9999',
      description: 'Billing API',
      targetScope: 'cloud_sandbox',
    });
    expect(created.name).toBe('STRIPE_KEY');
    expect(created.targetScope).toBe('cloud_sandbox');
    expect('value' in created).toBe(false);
    expect(client.getState().secrets.map((s) => s.name)).toEqual([
      'API_TOKEN',
      'STRIPE_KEY',
    ]);

    // Update & rotate secret
    const updated = await client.updateSecret({
      secretId: created.id,
      value: 'sec_test_stripe_rotated_8888',
      description: 'Rotated billing API',
      targetScope: 'desktop_host',
    });
    expect(updated.targetScope).toBe('desktop_host');
    expect(updated.description).toBe('Rotated billing API');
    expect(
      client.getState().secrets.find((s) => s.id === created.id)?.targetScope,
    ).toBe('desktop_host');

    // Mount on bot via setBotSecrets
    const updatedBot = await client.setBotSecrets('bot-1', [
      'sec-1',
      created.id,
    ]);
    expect(updatedBot.secretIds).toEqual(['sec-1', created.id]);
    expect(client.getState().bots[0]?.secretIds).toEqual(['sec-1', created.id]);

    // Hard-delete secret prunes local secret and bot mount
    await client.deleteSecret(created.id);
    expect(server.calls).toContainEqual({
      method: 'secrets.delete',
      params: { secretId: created.id },
    });
    expect(client.getState().secrets.map((s) => s.id)).toEqual(['sec-1']);
    expect(client.getState().bots[0]?.secretIds).toEqual(['sec-1']);

    // Live secrets.updated push event
    const pushed = [
      makeSecret({
        id: 'sec-live',
        name: 'LIVE_TOKEN',
        targetScope: 'desktop_host',
      }),
    ];
    server.emitSecretsUpdated(pushed);
    expect(client.getState().secrets).toEqual(pushed);

    // Explicit listSecrets returns an isolated clone
    const listed = await client.listSecrets();
    expect(listed).toEqual(pushed);
    listed[0]!.description = 'Mutated';
    expect(client.getState().secrets[0]?.description).toBe(
      'External API token',
    );

    // Logout clears secrets
    await client.logout();
    expect(client.getState().secrets).toEqual([]);
  });

  it('does not block login when secrets.list fails and re-hydrates on reconnect', async () => {
    const serverFail = createFakeSecretServer({ failSecretsList: true });
    const clientFail = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: serverFail.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(clientFail);

    await clientFail.devQuickLogin();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(clientFail.getState().authStatus).toBe('authenticated');
    expect(clientFail.getState().secrets).toEqual([]);

    const server = createFakeSecretServer();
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
    expect(client.getState().secrets.map((s) => s.id)).toEqual(['sec-1']);

    server.setSecrets([
      makeSecret({ id: 'sec-reconnected', name: 'RECONNECTED_KEY' }),
    ]);
    server.dropSocket();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(client.getState().secrets.map((s) => s.id)).toEqual([
      'sec-reconnected',
    ]);
  });
});
