import { describe, expect, it, vi } from 'vitest';
import type {
  DigestSendNowResult,
  DigestSettingsDto,
  RoutineDigestDto,
  WsReqFrame,
} from '@bots/protocol';
import {
  INITIAL_CLIENT_STATE,
  createUnauthenticatedStatePatch,
} from '../src/bots-client-state.js';
import {
  createBotsClient,
  detectClientTimezone,
  reduceDigestSettings,
  reduceRoutineDigest,
  refreshDigestInClient,
  refreshDigestSettingsInClient,
  sendDigestNowInClient,
  updateDigestSettingsInClient,
  WS_READY_STATE,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';

function makeDigest(
  overrides: Partial<RoutineDigestDto> = {},
): RoutineDigestDto {
  return {
    windowStart: '2026-12-23T08:00:00.000Z',
    windowEnd: '2026-12-24T08:00:00.000Z',
    windowHours: 24,
    generatedAt: '2026-12-24T08:00:01.000Z',
    counts: {
      total: 3,
      succeeded: 2,
      failed: 1,
      skippedBusy: 0,
      rateLimited: 0,
      missed: 0,
      aborted: 0,
      targetMissing: 0,
      budgetStopped: 0,
      running: 0,
      openAttention: 1,
    },
    highlights: [
      {
        runId: 'rr-1',
        routineId: 'rt-1',
        routineName: 'Overnight CI',
        targetType: 'bot',
        targetId: 'bot-1',
        chatRunId: 'run-1',
        summary: 'All 42 suites passed.',
        finishedAt: '2026-12-24T03:00:00.000Z',
        durationMs: 12_500,
      },
    ],
    failures: [
      {
        runId: 'rr-2',
        routineId: 'rt-2',
        routineName: 'Sync Billing',
        status: 'failed',
        targetType: 'group',
        targetId: 'grp-1',
        chatRunId: 'run-2',
        errorMessage: 'Upstream 503',
        triggeredAt: '2026-12-24T04:00:00.000Z',
      },
    ],
    truncated: false,
    ...overrides,
  };
}

function makeSettings(
  overrides: Partial<DigestSettingsDto> = {},
): DigestSettingsDto {
  return {
    enabled: true,
    schedulerEnabled: true,
    deliveryTimeLocal: '08:00',
    timezone: 'Asia/Shanghai',
    lookbackHours: 24,
    skipIfEmpty: true,
    channelBindingId: 'bind-dm-1',
    nextDeliveryAt: '2026-12-25T00:00:00.000Z',
    lastDeliveredAt: '2026-12-24T00:00:00.000Z',
    lastError: null,
    ...overrides,
  };
}

describe('@bots/client-core Routine Digest reducers & state defaults', () => {
  it('initializes and resets routineDigest and digestSettings to null', () => {
    expect(INITIAL_CLIENT_STATE.routineDigest).toBeNull();
    expect(INITIAL_CLIENT_STATE.digestSettings).toBeNull();

    const unauth = createUnauthenticatedStatePatch();
    expect(unauth.routineDigest).toBeNull();
    expect(unauth.digestSettings).toBeNull();
  });

  it('reduces routineDigest immutably without sharing nested references', () => {
    const input = makeDigest();
    const patch = reduceRoutineDigest(input);

    expect(patch.routineDigest).toEqual(input);
    expect(patch.routineDigest).not.toBe(input);
    expect(patch.routineDigest?.counts).not.toBe(input.counts);
    expect(patch.routineDigest?.highlights).not.toBe(input.highlights);
    expect(patch.routineDigest?.highlights[0]).not.toBe(input.highlights[0]);
    expect(patch.routineDigest?.failures).not.toBe(input.failures);
    expect(patch.routineDigest?.failures[0]).not.toBe(input.failures[0]);

    // Mutating caller input does not affect reduced state
    input.counts.succeeded = 99;
    input.highlights[0]!.summary = 'mutated';
    input.failures[0]!.errorMessage = 'mutated';
    expect(patch.routineDigest?.counts.succeeded).toBe(2);
    expect(patch.routineDigest?.highlights[0]?.summary).toBe(
      'All 42 suites passed.',
    );
    expect(patch.routineDigest?.failures[0]?.errorMessage).toBe('Upstream 503');

    expect(reduceRoutineDigest(null)).toEqual({ routineDigest: null });
  });

  it('reduces digestSettings immutably without sharing input reference', () => {
    const input = makeSettings();
    const patch = reduceDigestSettings(input);

    expect(patch.digestSettings).toEqual(input);
    expect(patch.digestSettings).not.toBe(input);

    input.deliveryTimeLocal = '23:59';
    expect(patch.digestSettings?.deliveryTimeLocal).toBe('08:00');

    expect(reduceDigestSettings(null)).toEqual({ digestSettings: null });
  });
});

class FakeDigestSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  readonly sentFrames: WsReqFrame[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(
    private readonly onRequest: (
      socket: FakeDigestSocket,
      frame: WsReqFrame,
    ) => void,
  ) {}

  send(data: string): void {
    const frame = JSON.parse(data) as WsReqFrame;
    this.sentFrames.push(frame);
    this.onRequest(this, frame);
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

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createDigestTestClient(
  onRequest: (socket: FakeDigestSocket, frame: WsReqFrame) => void,
) {
  let seq = 0;
  const sockets: FakeDigestSocket[] = [];
  const bridge: PlatformBridge = {
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/healthz')) {
        return createJsonResponse({
          status: 'ok',
          service: 'bots-server',
          time: '2026-12-23T00:00:00.000Z',
          devLoginEnabled: true,
        });
      }
      if (url.endsWith('/api/auth/me')) {
        return createJsonResponse({
          user: {
            id: 'user-1',
            email: 'alice@example.com',
            displayName: 'Alice',
            createdAt: '2026-12-23T00:00:00.000Z',
          },
        });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return createJsonResponse({
          ticket: 'tkt-1',
          expiresAt: '2026-12-24T00:00:00.000Z',
        });
      }
      if (url.endsWith('/api/auth/logout')) {
        return createJsonResponse({ ok: true });
      }
      return createJsonResponse({}, 404);
    },
    createWebSocket: () => {
      const sock = new FakeDigestSocket((s, frame) => {
        if (frame.method === 'bots.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { bots: [] } });
          return;
        }
        if (frame.method === 'groups.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { groups: [] } });
          return;
        }
        if (frame.method === 'machines.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { machines: [] } });
          return;
        }
        if (frame.method === 'channels.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { channels: [] } });
          return;
        }
        if (frame.method === 'connectors.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { connectors: [] } });
          return;
        }
        if (frame.method === 'routines.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { routines: [] } });
          return;
        }
        if (frame.method === 'memories.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { memories: [] } });
          return;
        }
        if (frame.method === 'artifacts.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { artifacts: [] } });
          return;
        }
        if (frame.method === 'skills.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { skills: [] } });
          return;
        }
        if (frame.method === 'attention.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { items: [] } });
          return;
        }
        if (frame.method === 'activity.list') {
          s.deliver({ type: 'res', id: frame.id, ok: true, data: { items: [] } });
          return;
        }
        if (frame.method === 'push.status') {
          s.deliver({
            type: 'res',
            id: frame.id,
            ok: true,
            data: {
              configured: false,
              vapidPublicKey: null,
              subscribed: false,
              subscriptionCount: 0,
            },
          });
          return;
        }
        onRequest(s, frame);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        sock.open();
        sock.deliver({
          type: 'event',
          event: 'connection.ready',
          seq: ++seq,
          payload: { userId: 'user-1', serverTime: '2026-12-24T08:00:00.000Z' },
        });
      });
      return sock;
    },
    randomUUID: () => `uuid-${++seq}`,
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  };

  const client = createBotsClient({
    baseUrl: 'http://localhost:3000',
    wsUrl: 'ws://localhost:3000/ws',
    bridge,
    heartbeatIntervalMs: 0,
    baseReconnectDelayMs: 5,
  });

  return { client, sockets, nextSeq: () => ++seq };
}

describe('@bots/client-core Routine Digest RPCs', () => {
  it('calls activity.digest, digest.settings.get, digest.settings.update, and digest.sendNow and updates state immutably', async () => {
    const sentDigestCalls: Array<{ method: string; params: unknown }> = [];
    const initialSettings = makeSettings({
      enabled: false,
      deliveryTimeLocal: '08:00',
      lastDeliveredAt: null,
    });
    const updatedSettings = makeSettings({
      enabled: true,
      deliveryTimeLocal: '07:30',
      timezone: 'America/New_York',
      lookbackHours: 12,
      skipIfEmpty: false,
      channelBindingId: 'bind-dm-2',
    });
    const digest12h = makeDigest({ windowHours: 12 });
    const deliveredDigest = makeDigest({
      windowHours: 24,
      generatedAt: '2026-12-24T09:00:00.000Z',
    });
    const deliveredSettings = makeSettings({
      ...updatedSettings,
      lastDeliveredAt: '2026-12-24T09:00:01.000Z',
      lastError: null,
    });
    const failedSettings = makeSettings({
      ...updatedSettings,
      lastError: 'Telegram 502 Bad Gateway',
    });
    let sendCount = 0;

    const { client } = createDigestTestClient((sock, frame) => {
      sentDigestCalls.push({ method: frame.method, params: frame.params });
      if (frame.method === 'digest.settings.get') {
        sock.deliver({
          type: 'res',
          id: frame.id,
          ok: true,
          data: initialSettings,
        });
      } else if (frame.method === 'activity.digest') {
        sock.deliver({
          type: 'res',
          id: frame.id,
          ok: true,
          data: digest12h,
        });
      } else if (frame.method === 'digest.settings.update') {
        sock.deliver({
          type: 'res',
          id: frame.id,
          ok: true,
          data: updatedSettings,
        });
      } else if (frame.method === 'digest.sendNow') {
        sendCount += 1;
        const result: DigestSendNowResult =
          sendCount === 1
            ? {
                delivered: true,
                deliveredAt: '2026-12-24T09:00:01.000Z',
                digest: deliveredDigest,
                settings: deliveredSettings,
              }
            : {
                delivered: false,
                error: 'Telegram 502 Bad Gateway',
                digest: deliveredDigest,
                settings: failedSettings,
              };
        sock.deliver({ type: 'res', id: frame.id, ok: true, data: result });
      }
    });

    await client.initialize();

    const digest = await client.refreshDigest({ windowHours: 12 });
    expect(digest).toEqual(digest12h);
    expect(client.getState().routineDigest).toEqual(digest12h);
    expect(client.getState().routineDigest).not.toBe(digest);
    expect(
      sentDigestCalls.find((c) => c.method === 'activity.digest')?.params,
    ).toEqual({ windowHours: 12 });

    const fetchedSettings = await client.refreshDigestSettings();
    expect(fetchedSettings).toEqual(initialSettings);
    expect(client.getState().digestSettings).toEqual(initialSettings);
    expect(client.getState().digestSettings).not.toBe(fetchedSettings);

    const prevSettingsRef = client.getState().digestSettings;
    const saved = await client.updateDigestSettings({
      enabled: true,
      deliveryTimeLocal: '07:30',
      timezone: 'America/New_York',
      lookbackHours: 12,
      skipIfEmpty: false,
      channelBindingId: 'bind-dm-2',
    });
    expect(saved).toEqual(updatedSettings);
    expect(client.getState().digestSettings).toEqual(updatedSettings);
    expect(client.getState().digestSettings).not.toBe(prevSettingsRef);
    expect(
      sentDigestCalls.find((c) => c.method === 'digest.settings.update')?.params,
    ).toEqual({
      enabled: true,
      deliveryTimeLocal: '07:30',
      timezone: 'America/New_York',
      lookbackHours: 12,
      skipIfEmpty: false,
      channelBindingId: 'bind-dm-2',
    });

    const sendOk = await client.sendDigestNow({ windowHours: 24 });
    expect(sendOk.delivered).toBe(true);
    expect(client.getState().routineDigest).toEqual(deliveredDigest);
    expect(client.getState().digestSettings).toEqual(deliveredSettings);
    expect(
      sentDigestCalls.find((c) => c.method === 'digest.sendNow')?.params,
    ).toEqual({ windowHours: 24 });

    const sendFail = await client.sendDigestNow();
    expect(sendFail.delivered).toBe(false);
    if (!sendFail.delivered) {
      expect(sendFail.error).toBe('Telegram 502 Bad Gateway');
    }
    expect(client.getState().digestSettings?.lastError).toBe(
      'Telegram 502 Bad Gateway',
    );

    client.dispose();
  });

  it('hydrates digestSettings on connection.ready and reconnect, handles digest.settings.updated, and resets on logout', async () => {
    let settingsGetCalls = 0;
    let currentSettings = makeSettings({
      enabled: false,
      deliveryTimeLocal: '08:00',
    });

    const { client, sockets, nextSeq } = createDigestTestClient((sock, frame) => {
      if (frame.method === 'digest.settings.get') {
        settingsGetCalls += 1;
        sock.deliver({
          type: 'res',
          id: frame.id,
          ok: true,
          data: currentSettings,
        });
      } else if (frame.method === 'activity.digest') {
        sock.deliver({
          type: 'res',
          id: frame.id,
          ok: true,
          data: makeDigest(),
        });
      }
    });

    await client.initialize();
    await new Promise((r) => setTimeout(r, 20));

    // Hydrated automatically on connection.ready
    expect(settingsGetCalls).toBeGreaterThanOrEqual(1);
    expect(client.getState().digestSettings).toEqual(currentSettings);

    // Live digest.settings.updated event updates state immutably
    const prevSettings = client.getState().digestSettings;
    const pushedSettings = makeSettings({
      enabled: true,
      deliveryTimeLocal: '09:15',
      channelBindingId: 'bind-dm-live',
    });
    sockets[0]?.deliver({
      type: 'event',
      event: 'digest.settings.updated',
      seq: nextSeq(),
      payload: { settings: pushedSettings },
    });
    expect(client.getState().digestSettings).toEqual(pushedSettings);
    expect(client.getState().digestSettings).not.toBe(prevSettings);
    expect(client.getState().digestSettings).not.toBe(pushedSettings);

    // Populate routineDigest too so we can verify logout clears both fields
    await client.refreshDigest();
    expect(client.getState().routineDigest).not.toBeNull();

    // Reconnect re-hydrates digestSettings via connection.ready
    const callsBeforeReconnect = settingsGetCalls;
    currentSettings = makeSettings({
      enabled: false,
      channelBindingId: null,
      lastError: 'Binding removed',
    });
    sockets[0]?.close(1006, 'dropped');
    await new Promise((r) => setTimeout(r, 40));

    expect(settingsGetCalls).toBeGreaterThan(callsBeforeReconnect);
    expect(client.getState().digestSettings).toEqual(currentSettings);

    // Logout resets both routineDigest and digestSettings back to null
    await client.logout();
    expect(client.getState().routineDigest).toBeNull();
    expect(client.getState().digestSettings).toBeNull();

    client.dispose();
  });
});

describe('@bots/client-core public digest & timezone exports', () => {
  it('re-exports digest RPC helpers and detectClientTimezone from package entry', () => {
    expect(typeof refreshDigestInClient).toBe('function');
    expect(typeof refreshDigestSettingsInClient).toBe('function');
    expect(typeof updateDigestSettingsInClient).toBe('function');
    expect(typeof sendDigestNowInClient).toBe('function');

    const detected = detectClientTimezone();
    expect(typeof detected).toBe('string');
    expect(detected!.length).toBeGreaterThan(0);

    const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
      throw new Error('Intl unavailable');
    });
    try {
      expect(detectClientTimezone()).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
