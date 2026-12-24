import { describe, expect, it, vi } from 'vitest';
import type {
  ActivityItem,
  AttentionItem,
  PushCapability,
  WsReqFrame,
} from '@bots/protocol';
import {
  MAX_ACTIVITY_ITEMS,
  maybeShowHiddenTabNotification,
  notifyFailedActivityItem,
  notifyNewAttentionItems,
  reduceActivityList,
  reduceActivityUpdated,
  reduceAttentionUpdated,
  reducePushCapability,
  subscribeToWebPush,
  unsubscribeFromWebPush,
  urlBase64ToUint8Array,
  type HiddenTabNotificationEnv,
  type PushRegistrationLike,
} from '../src/bots-client-activity.js';
import {
  createBotsClient,
  WS_READY_STATE,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';
import {
  DEFAULT_PUSH_CAPABILITY,
  INITIAL_CLIENT_STATE,
  createUnauthenticatedStatePatch,
  type ClientState,
} from '../src/bots-client-state.js';

function makeAttention(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    kind: 'execution_approval',
    approvalId: 'appr-1',
    sessionId: 'bot-1',
    runId: 'run-1',
    machineId: 'm-1',
    machineLabel: 'Studio Mac',
    toolName: 'bash',
    category: 'shell',
    summary: 'rm -rf dist',
    expiresAt: '2026-12-23T16:10:00.000Z',
    createdAt: '2026-12-23T16:00:00.000Z',
    ...overrides,
  };
}

function makeActivity(overrides: Partial<ActivityItem> = {}): ActivityItem {
  return {
    id: 'rr-1',
    routineId: 'rt-1',
    routineName: 'Morning Brief',
    triggerKind: 'schedule',
    status: 'succeeded',
    chatRunId: 'run-1',
    targetType: 'bot',
    targetId: 'bot-1',
    summary: 'Done',
    errorMessage: null,
    triggeredAt: '2026-12-23T08:00:00.000Z',
    finishedAt: '2026-12-23T08:01:00.000Z',
    durationMs: 60_000,
    ...overrides,
  };
}

describe('@bots/client-core activity/attention reducers', () => {
  it('initializes and resets attentionItems, activityItems, and pushCapability immutably', () => {
    expect(INITIAL_CLIENT_STATE.attentionItems).toEqual([]);
    expect(INITIAL_CLIENT_STATE.activityItems).toEqual([]);
    expect(INITIAL_CLIENT_STATE.pushCapability).toEqual(DEFAULT_PUSH_CAPABILITY);

    const unauth = createUnauthenticatedStatePatch();
    expect(unauth.attentionItems).toEqual([]);
    expect(unauth.activityItems).toEqual([]);
    expect(unauth.pushCapability).toEqual(DEFAULT_PUSH_CAPABILITY);
  });

  it('sorts attentionItems chronologically by createdAt then approvalId without mutating input', () => {
    const a2 = makeAttention({
      approvalId: 'appr-2',
      createdAt: '2026-12-23T16:02:00.000Z',
    });
    const a1b = makeAttention({
      approvalId: 'appr-1b',
      createdAt: '2026-12-23T16:01:00.000Z',
    });
    const a1a = makeAttention({
      approvalId: 'appr-1a',
      createdAt: '2026-12-23T16:01:00.000Z',
    });
    const input = [a2, a1b, a1a];

    const patch = reduceAttentionUpdated(input);
    expect(patch.attentionItems?.map((item) => item.approvalId)).toEqual([
      'appr-1a',
      'appr-1b',
      'appr-2',
    ]);
    expect(patch.attentionItems).not.toBe(input);
    expect(input.map((item) => item.approvalId)).toEqual([
      'appr-2',
      'appr-1b',
      'appr-1a',
    ]);
  });

  it('upserts, sorts newest-first, and caps activityItems immutably', () => {
    const older = makeActivity({
      id: 'rr-1',
      status: 'running',
      triggeredAt: '2026-12-23T08:00:00.000Z',
      finishedAt: null,
      durationMs: null,
    });
    const newer = makeActivity({
      id: 'rr-2',
      status: 'succeeded',
      triggeredAt: '2026-12-23T09:00:00.000Z',
    });

    const listPatch = reduceActivityList([older, newer]);
    expect(listPatch.activityItems?.map((item) => item.id)).toEqual([
      'rr-2',
      'rr-1',
    ]);

    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      activityItems: listPatch.activityItems ?? [],
    };
    const prevRef = state.activityItems;

    const failedUpdate = makeActivity({
      ...older,
      status: 'failed',
      errorMessage: 'Timeout',
      finishedAt: '2026-12-23T08:05:00.000Z',
      durationMs: 300_000,
    });
    const updatedPatch = reduceActivityUpdated(state, failedUpdate);
    expect(updatedPatch.activityItems).not.toBe(prevRef);
    expect(updatedPatch.activityItems?.[1]?.status).toBe('failed');
    expect(state.activityItems[1]?.status).toBe('running');

    const overflowItems = Array.from({ length: MAX_ACTIVITY_ITEMS + 5 }, (_, idx) =>
      makeActivity({
        id: `rr-${String(idx).padStart(3, '0')}`,
        triggeredAt: new Date(Date.UTC(2026, 11, 23, 0, idx)).toISOString(),
      }),
    );
    const capped = reduceActivityList(overflowItems);
    expect(capped.activityItems).toHaveLength(MAX_ACTIVITY_ITEMS);
    expect(capped.activityItems?.[0]?.id).toBe(
      `rr-${String(MAX_ACTIVITY_ITEMS + 4).padStart(3, '0')}`,
    );
  });

  it('clones pushCapability immutably', () => {
    const cap: PushCapability = {
      configured: true,
      vapidPublicKey: 'vapid-key',
      subscribed: true,
      subscriptionCount: 1,
    };
    const patch = reducePushCapability(cap);
    expect(patch.pushCapability).toEqual(cap);
    expect(patch.pushCapability).not.toBe(cap);
  });
});

class FakeActivitySocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  readonly sentFrames: WsReqFrame[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(
    private readonly onRequest: (
      socket: FakeActivitySocket,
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

describe('@bots/client-core hidden-tab Web Notification gating', () => {
  function makeEnv(
    overrides: Partial<{
      hidden: boolean;
      permission: NotificationPermission;
      botsDesktop: unknown;
      userAgent: string;
    }> = {},
  ): { env: HiddenTabNotificationEnv; created: Array<{ title: string; options?: NotificationOptions }> } {
    const created: Array<{ title: string; options?: NotificationOptions }> = [];
    class FakeNotification {
      static permission: NotificationPermission = overrides.permission ?? 'granted';
      constructor(title: string, options?: NotificationOptions) {
        created.push({ title, options });
      }
    }
    const env: HiddenTabNotificationEnv = {
      document: { hidden: overrides.hidden ?? true },
      window:
        overrides.botsDesktop !== undefined
          ? { botsDesktop: overrides.botsDesktop }
          : {},
      navigator: { userAgent: overrides.userAgent ?? 'Mozilla/5.0 Chrome/130.0' },
      Notification: FakeNotification,
    };
    return { env, created };
  }

  it('shows notification when hidden, granted, and strictly outside Electron', () => {
    const { env, created } = makeEnv();
    const shown = maybeShowHiddenTabNotification(
      { title: 'Approval required', body: 'bash on Studio Mac', tag: 'appr-1' },
      env,
    );
    expect(shown).toBe(true);
    expect(created).toEqual([
      {
        title: 'Approval required',
        options: { body: 'bash on Studio Mac', tag: 'appr-1' },
      },
    ]);
  });

  it('suppresses when tab is visible, permission is not granted, or inside Electron', () => {
    const visible = makeEnv({ hidden: false });
    expect(maybeShowHiddenTabNotification({ title: 'T', body: 'B' }, visible.env)).toBe(false);
    expect(visible.created).toHaveLength(0);

    const denied = makeEnv({ permission: 'denied' });
    expect(maybeShowHiddenTabNotification({ title: 'T', body: 'B' }, denied.env)).toBe(false);
    expect(denied.created).toHaveLength(0);

    const bridgeShell = makeEnv({ botsDesktop: {} });
    expect(maybeShowHiddenTabNotification({ title: 'T', body: 'B' }, bridgeShell.env)).toBe(false);
    expect(bridgeShell.created).toHaveLength(0);

    const uaShell = makeEnv({ userAgent: 'Mozilla/5.0 Bots/0.1 Electron/33.0' });
    expect(maybeShowHiddenTabNotification({ title: 'T', body: 'B' }, uaShell.env)).toBe(false);
    expect(uaShell.created).toHaveLength(0);
  });

  it('notifies only for new pending approvals and newly failed routine runs', () => {
    const { env, created } = makeEnv();
    const existingAppr = makeAttention({ approvalId: 'appr-old' });
    const newAppr = makeAttention({ approvalId: 'appr-new', toolName: 'write_file' });
    notifyNewAttentionItems([existingAppr], [existingAppr, newAppr], env);
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toContain('write_file');

    const succeeded = makeActivity({ id: 'rr-ok', status: 'succeeded' });
    notifyFailedActivityItem([], succeeded, env);
    expect(created).toHaveLength(1);

    const failed = makeActivity({ id: 'rr-bad', status: 'failed', errorMessage: 'Crash' });
    notifyFailedActivityItem([], failed, env);
    expect(created).toHaveLength(2);
    expect(created[1]?.options?.body).toBe('Crash');

    // Re-emitting the same failed item does not duplicate
    notifyFailedActivityItem([failed], failed, env);
    expect(created).toHaveLength(2);
  });
});

describe('@bots/client-core push subscription helpers', () => {
  it('converts URL-safe base64 VAPID keys and subscribes/unsubscribes via WS RPC', async () => {
    const bytes = urlBase64ToUint8Array('AQID');
    expect(Array.from(bytes)).toEqual([1, 2, 3]);

    const fakeSub = {
      endpoint: 'https://push.example.com/sub-1',
      toJSON: () => ({
        endpoint: 'https://push.example.com/sub-1',
        keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
      }),
      unsubscribe: vi.fn(async () => true),
    };
    const registration: PushRegistrationLike = {
      pushManager: {
        getSubscription: vi.fn(async () => null),
        subscribe: vi.fn(async () => fakeSub),
      },
    };

    let state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      pushCapability: {
        configured: true,
        vapidPublicKey: 'AQID',
        subscribed: false,
        subscriptionCount: 0,
      },
    };
    const calls: Array<{ method: string; params: unknown }> = [];
    const ctx = {
      ws: {
        call: vi.fn(async (method: string, params: unknown) => {
          calls.push({ method, params });
          if (method === 'push.subscribe') {
            return {
              subscribed: true,
              subscriptionId: 'ps-1',
              capability: {
                configured: true,
                vapidPublicKey: 'AQID',
                subscribed: true,
                subscriptionCount: 1,
              },
            };
          }
          if (method === 'push.unsubscribe') {
            return {
              removed: true,
              capability: {
                configured: true,
                vapidPublicKey: 'AQID',
                subscribed: false,
                subscriptionCount: 0,
              },
            };
          }
          throw new Error(`Unexpected ${method}`);
        }),
      } as unknown as Parameters<typeof subscribeToWebPush>[0]['ws'],
      getState: () => state,
      updateState: (patch: Partial<ClientState>) => {
        state = { ...state, ...patch };
      },
    };

    const subRes = await subscribeToWebPush(ctx, {
      registration,
      deviceLabel: 'Chrome macOS',
    });
    expect(subRes.subscribed).toBe(true);
    expect(state.pushCapability.subscribed).toBe(true);
    expect(calls[0]).toEqual({
      method: 'push.subscribe',
      params: {
        endpoint: 'https://push.example.com/sub-1',
        keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
        deviceLabel: 'Chrome macOS',
      },
    });

    const regWithSub: PushRegistrationLike = {
      pushManager: {
        getSubscription: vi.fn(async () => fakeSub),
        subscribe: vi.fn(async () => fakeSub),
      },
    };
    const unsubRes = await unsubscribeFromWebPush(ctx, {
      registration: regWithSub,
    });
    expect(unsubRes.removed).toBe(true);
    expect(state.pushCapability.subscribed).toBe(false);
    expect(fakeSub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(calls[1]).toEqual({
      method: 'push.unsubscribe',
      params: { endpoint: 'https://push.example.com/sub-1' },
    });
  });

  it('no-ops cleanly when VAPID push is not configured', async () => {
    const registration: PushRegistrationLike = {
      pushManager: {
        getSubscription: vi.fn(async () => null),
        subscribe: vi.fn(),
      },
    };
    let state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      pushCapability: {
        configured: false,
        vapidPublicKey: null,
        subscribed: false,
        subscriptionCount: 0,
      },
    };
    const wsCall = vi.fn(async () => ({
      configured: false,
      vapidPublicKey: null,
      subscribed: false,
      subscriptionCount: 0,
    }));
    const res = await subscribeToWebPush(
      {
        ws: { call: wsCall } as unknown as Parameters<typeof subscribeToWebPush>[0]['ws'],
        getState: () => state,
        updateState: (patch: Partial<ClientState>) => {
          state = { ...state, ...patch };
        },
      },
      { registration },
    );
    expect(res.subscribed).toBe(false);
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
  });
});

describe('@bots/client-core BotsClient hydration & WS event binding', () => {
  it('hydrates attention.list, activity.list, and push.status on connection.ready and reconnect, and handles live updates', async () => {
    const sockets: FakeActivitySocket[] = [];
    const seenMethods: string[] = [];
    let attentionList: AttentionItem[] = [makeAttention({ approvalId: 'appr-init' })];
    let activityList: ActivityItem[] = [makeActivity({ id: 'rr-init', status: 'succeeded' })];
    let seq = 0;

    const bridge: PlatformBridge = {
      fetch: async (input) => {
        const url = String(input);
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
              email: 'u@example.com',
              displayName: 'U',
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
        return createJsonResponse({}, 404);
      },
      createWebSocket: () => {
        const sock = new FakeActivitySocket((s, frame) => {
          seenMethods.push(frame.method);
          if (frame.method === 'attention.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { items: attentionList } });
          } else if (frame.method === 'activity.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { items: activityList } });
          } else if (frame.method === 'push.status') {
            s.deliver({
              type: 'res',
              id: frame.id,
              ok: true,
              data: {
                configured: true,
                vapidPublicKey: 'AQID',
                subscribed: false,
                subscriptionCount: 0,
              },
            });
          } else if (frame.method === 'bots.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { bots: [] } });
          } else if (frame.method === 'groups.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { groups: [] } });
          } else if (frame.method === 'machines.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { machines: [] } });
          } else if (frame.method === 'connectors.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { connectors: [] } });
          } else if (frame.method === 'routines.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { routines: [] } });
          } else if (frame.method === 'memories.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { memories: [] } });
          } else if (frame.method === 'artifacts.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { artifacts: [] } });
          } else if (frame.method === 'skills.list') {
            s.deliver({ type: 'res', id: frame.id, ok: true, data: { skills: [] } });
          }
        });
        sockets.push(sock);
        queueMicrotask(() => {
          sock.open();
          sock.deliver({
            type: 'event',
            event: 'connection.ready',
            seq: ++seq,
            payload: { userId: 'user-1', serverTime: '2026-12-23T16:00:00.000Z' },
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

    await client.initialize();
    await new Promise((r) => setTimeout(r, 20));

    expect(client.getState().authStatus).toBe('authenticated');

    expect(client.getState().attentionItems.map((i) => i.approvalId)).toEqual(['appr-init']);
    expect(client.getState().activityItems.map((i) => i.id)).toEqual(['rr-init']);
    expect(client.getState().pushCapability.configured).toBe(true);

    // Live events update state immutably
    const prevAttention = client.getState().attentionItems;
    const prevActivity = client.getState().activityItems;
    sockets[0]?.deliver({
      type: 'event',
      event: 'attention.updated',
      seq: ++seq,
      payload: {
        items: [
          makeAttention({ approvalId: 'appr-init' }),
          makeAttention({ approvalId: 'appr-live', createdAt: '2026-12-23T16:05:00.000Z' }),
        ],
      },
    });
    sockets[0]?.deliver({
      type: 'event',
      event: 'activity.updated',
      seq: ++seq,
      payload: {
        item: makeActivity({
          id: 'rr-fail',
          status: 'failed',
          errorMessage: 'Boom',
          triggeredAt: '2026-12-23T16:05:00.000Z',
        }),
      },
    });

    expect(client.getState().attentionItems).not.toBe(prevAttention);
    expect(client.getState().attentionItems.map((i) => i.approvalId)).toEqual([
      'appr-init',
      'appr-live',
    ]);
    expect(client.getState().activityItems).not.toBe(prevActivity);
    expect(client.getState().activityItems[0]?.id).toBe('rr-fail');

    // Simulate reconnect with updated server state
    attentionList = [makeAttention({ approvalId: 'appr-after-reconnect' })];
    activityList = [makeActivity({ id: 'rr-overnight', status: 'failed' })];
    sockets[0]?.close(1006, 'dropped');
    await new Promise((r) => setTimeout(r, 40));

    expect(client.getState().attentionItems.map((i) => i.approvalId)).toEqual([
      'appr-after-reconnect',
    ]);
    expect(client.getState().activityItems.map((i) => i.id)).toEqual(['rr-overnight']);
    expect(seenMethods.filter((m) => m === 'attention.list').length).toBeGreaterThanOrEqual(2);
    expect(seenMethods.filter((m) => m === 'activity.list').length).toBeGreaterThanOrEqual(2);
    expect(seenMethods.filter((m) => m === 'push.status').length).toBeGreaterThanOrEqual(2);

    client.dispose();
  });
});
