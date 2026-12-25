import { describe, expect, it } from 'vitest';
import type { RoutineDto, WsReqFrame } from '@bots/protocol';
import {
  createBotsClient,
  reduceRotatedRoutineWebhook,
  reduceRoutineDeleted,
  reduceRoutineNoticePosted,
  reduceRoutinesUpdated,
  reduceRoutineUpserted,
  reduceRoutineWriteGuardUpdated,
  WS_READY_STATE,
  type ClientState,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';
import {
  INITIAL_CLIENT_STATE,
  createUnauthenticatedStatePatch,
} from '../src/bots-client-state.js';

function makeRoutine(overrides: Partial<RoutineDto> = {}): RoutineDto {
  const ts = '2026-12-22T09:00:00.000Z';
  return {
    id: 'rt-1',
    userId: 'user-1',
    name: 'Daily Standup Brief',
    prompt: 'Summarize yesterday commits',
    target: { type: 'bot', id: 'bot-1' },
    trigger: {
      kind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
    },
    enabled: true,
    nextRunAt: '2026-12-23T01:00:00.000Z',
    lastRunAt: '2026-12-22T01:00:00.000Z',
    lastRunStatus: 'succeeded',
    lastError: null,
    consecutiveFailures: 0,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

class FakeRoutineSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  readonly sentFrames: WsReqFrame[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(
    private readonly onRequest: (socket: FakeRoutineSocket, frame: WsReqFrame) => void,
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

describe('@bots/client-core routines store reducers', () => {
  it('applies immutable updates for routines list, upsert, delete, and rotated webhook secret', () => {
    const r1 = makeRoutine({ id: 'rt-1', name: 'Morning Brief' });
    const r2 = makeRoutine({
      id: 'rt-2',
      name: 'GitHub Push Hook',
      trigger: { kind: 'webhook', tokenPrefix: 'brt_abc1', webhookUrl: 'http://127.0.0.1:3000/api/webhooks/routines/rt-2' },
    });

    const initial: ClientState = {
      ...INITIAL_CLIENT_STATE,
      routines: [r1],
    };
    const prevRoutinesRef = initial.routines;

    const updatedPatch = reduceRoutinesUpdated(initial, [r1, r2]);
    expect(updatedPatch.routines).toEqual([r1, r2]);
    expect(updatedPatch.routines).not.toBe(prevRoutinesRef);
    expect(initial.routines).toEqual([r1]);

    const stateWithBoth: ClientState = {
      ...initial,
      ...updatedPatch,
      ...reduceRotatedRoutineWebhook({
        routineId: 'rt-2',
        routineName: 'GitHub Push Hook',
        webhookToken: 'brt_secret_once',
        webhookUrl: 'http://127.0.0.1:3000/api/webhooks/routines/rt-2',
      }),
    };

    const toggledR1 = { ...r1, enabled: false };
    const upsertedPatch = reduceRoutineUpserted(stateWithBoth, toggledR1);
    expect(upsertedPatch.routines).toEqual([toggledR1, r2]);
    expect(upsertedPatch.routines).not.toBe(stateWithBoth.routines);
    expect(stateWithBoth.routines[0]?.enabled).toBe(true);

    // Deleting rt-2 removes it and clears matching rotatedRoutineWebhook
    const deletedPatch = reduceRoutineDeleted(stateWithBoth, 'rt-2');
    expect(deletedPatch.routines).toEqual([r1]);
    expect(deletedPatch.routines).not.toBe(stateWithBoth.routines);
    expect(deletedPatch.rotatedRoutineWebhook).toBeNull();

    // Unauthenticated reset clears routines, rotated secret, and restores routineWriteGuardEnabled default true
    const unauthPatch = createUnauthenticatedStatePatch();
    expect(unauthPatch.routines).toEqual([]);
    expect(unauthPatch.rotatedRoutineWebhook).toBeNull();
    expect(INITIAL_CLIENT_STATE.routineWriteGuardEnabled).toBe(true);
    expect(unauthPatch.routineWriteGuardEnabled).toBe(true);
    expect(reduceRoutineWriteGuardUpdated(false)).toEqual({
      routineWriteGuardEnabled: false,
    });
  });

  it('clears rotatedRoutineWebhook when routines.updated omits that routine', () => {
    const r1 = makeRoutine({ id: 'rt-1' });
    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      routines: [r1],
      rotatedRoutineWebhook: {
        routineId: 'rt-1',
        routineName: r1.name,
        webhookToken: 'brt_secret',
        webhookUrl: 'http://127.0.0.1:3000/api/webhooks/routines/rt-1',
      },
    };
    const patch = reduceRoutinesUpdated(state, []);
    expect(patch.routines).toEqual([]);
    expect(patch.rotatedRoutineWebhook).toBeNull();
  });

  it('immutably appends and deduplicates routines.notice.posted messages', () => {
    const notice = {
      id: 'notice-1',
      role: 'assistant' as const,
      content: 'Routine "Monitor" paused after 5 consecutive failures.',
      createdAt: '2026-12-22T10:00:00.000Z',
    };
    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      messagesBySessionId: { 'bot-1': [] },
    };
    const firstPatch = reduceRoutineNoticePosted(state, {
      sessionId: 'bot-1',
      routineId: 'rt-1',
      message: notice,
    });
    expect(firstPatch.messagesBySessionId?.['bot-1']).toEqual([notice]);
    expect(firstPatch.messagesBySessionId).not.toBe(state.messagesBySessionId);

    const nextState: ClientState = { ...state, ...firstPatch };
    const dupPatch = reduceRoutineNoticePosted(nextState, {
      sessionId: 'bot-1',
      routineId: 'rt-1',
      message: notice,
    });
    expect(dupPatch.messagesBySessionId?.['bot-1']).toEqual([notice]);
  });
});

describe('@bots/client-core BotsClient routines seam', () => {
  it('hydrates routines on auth, handles routines.updated live, executes toggle/runNow/rotate/delete, and clears on reset', async () => {
    const r1 = makeRoutine({ id: 'rt-1', name: 'Daily Brief', enabled: true });
    const r2 = makeRoutine({
      id: 'rt-2',
      name: 'Deploy Hook',
      target: { type: 'group', id: 'grp-1' },
      trigger: {
        kind: 'webhook',
        tokenPrefix: 'brt_old1',
        webhookUrl: 'http://127.0.0.1:3000/api/webhooks/routines/rt-2',
      },
    });
    let serverRoutines: RoutineDto[] = [r1, r2];
    let serverWriteGuardEnabled = false;
    const sockets: FakeRoutineSocket[] = [];
    let uuidSeq = 0;

    const bridge: PlatformBridge = {
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/healthz')) {
          return createJsonResponse({
            status: 'ok',
            service: 'bots-server',
            time: '2026-12-22T00:00:00.000Z',
            devLoginEnabled: true,
          });
        }
        if (url.endsWith('/api/auth/me')) {
          return createJsonResponse({
            user: {
              id: 'user-1',
              email: 'dev@example.com',
              displayName: 'Dev',
              createdAt: '2026-12-22T00:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/auth/ws-ticket')) {
          return createJsonResponse({
            ticket: 'ws-ticket-1',
            expiresAt: '2026-12-22T10:00:00.000Z',
          });
        }
        return createJsonResponse({ ok: true });
      },
      createWebSocket: () => {
        const socket = new FakeRoutineSocket((sock, frame) => {
          switch (frame.method) {
            case 'bots.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { bots: [] } });
              return;
            case 'groups.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { groups: [] } });
              return;
            case 'machines.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { machines: [] } });
              return;
            case 'connectors.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { connectors: [] } });
              return;
            case 'memories.list':
              sock.deliver({ type: 'res', id: frame.id, ok: true, data: { memories: [] } });
              return;
            case 'routines.list':
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: {
                  routines: serverRoutines,
                  routineWriteGuardEnabled: serverWriteGuardEnabled,
                },
              });
              return;
            case 'routines.writeGuard.set': {
              const params = frame.params as { enabled: boolean };
              serverWriteGuardEnabled = params.enabled;
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { enabled: serverWriteGuardEnabled },
              });
              return;
            }
            case 'routines.toggle': {
              const params = frame.params as { routineId: string; enabled: boolean };
              serverRoutines = serverRoutines.map((r) =>
                r.id === params.routineId ? { ...r, enabled: params.enabled } : r,
              );
              const updated = serverRoutines.find((r) => r.id === params.routineId)!;
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { routine: updated },
              });
              return;
            }
            case 'routines.runNow': {
              const params = frame.params as { routineId: string };
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { accepted: true, routineId: params.routineId },
              });
              return;
            }
            case 'routines.rotateWebhookToken': {
              const params = frame.params as { routineId: string };
              serverRoutines = serverRoutines.map((r) =>
                r.id === params.routineId && r.trigger.kind === 'webhook'
                  ? {
                      ...r,
                      trigger: { ...r.trigger, tokenPrefix: 'brt_new9' },
                    }
                  : r,
              );
              const updated = serverRoutines.find((r) => r.id === params.routineId)!;
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: {
                  routine: updated,
                  webhookToken: 'brt_new9_full_secret_token',
                  webhookUrl: 'http://127.0.0.1:3000/api/webhooks/routines/rt-2',
                },
              });
              return;
            }
            case 'routines.delete': {
              const params = frame.params as { routineId: string };
              serverRoutines = serverRoutines.filter((r) => r.id !== params.routineId);
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: true,
                data: { deleted: true, routineId: params.routineId },
              });
              return;
            }
            default:
              sock.deliver({
                type: 'res',
                id: frame.id,
                ok: false,
                error: { code: 'BAD_REQUEST', message: `Unhandled: ${frame.method}` },
              });
          }
        });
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
    // Wait a microtask tick for fire-and-forget hydration
    await Promise.resolve();
    await Promise.resolve();

    expect(client.getState().authStatus).toBe('authenticated');
    expect(client.getState().routines.map((r) => r.id)).toEqual(['rt-1', 'rt-2']);

    // Toggle routine
    const prevRef = client.getState().routines;
    const toggled = await client.toggleRoutine('rt-1', false);
    expect(toggled.enabled).toBe(false);
    expect(client.getState().routines).not.toBe(prevRef);
    expect(client.getState().routines.find((r) => r.id === 'rt-1')?.enabled).toBe(false);

    // Run Now
    const runRes = await client.runRoutineNow('rt-1');
    expect(runRes).toEqual({ accepted: true, routineId: 'rt-1' });

    // Rotate webhook token surfaces one-time secret in state
    const rotated = await client.rotateRoutineWebhookToken('rt-2');
    expect(rotated.webhookToken).toBe('brt_new9_full_secret_token');
    expect(client.getState().rotatedRoutineWebhook).toEqual({
      routineId: 'rt-2',
      routineName: 'Deploy Hook',
      webhookToken: 'brt_new9_full_secret_token',
      webhookUrl: 'http://127.0.0.1:3000/api/webhooks/routines/rt-2',
    });
    expect(
      client.getState().routines.find((r) => r.id === 'rt-2')?.trigger,
    ).toMatchObject({ kind: 'webhook', tokenPrefix: 'brt_new9' });

    client.clearRotatedRoutineWebhook();
    expect(client.getState().rotatedRoutineWebhook).toBeNull();

    // Live routines.updated push replaces routines immutably
    const r3 = makeRoutine({ id: 'rt-3', name: 'Pushed Routine' });
    const beforePush = client.getState().routines;
    sockets[0]!.deliver({
      type: 'event',
      event: 'routines.updated',
      payload: { routines: [r1, r2, r3] },
    });
    expect(client.getState().routines).not.toBe(beforePush);
    expect(client.getState().routines.map((r) => r.id)).toEqual(['rt-1', 'rt-2', 'rt-3']);

    // Live chat.run.started with routineMeta preserves routineMeta on live user message
    sockets[0]!.deliver({
      type: 'event',
      event: 'chat.run.started',
      seq: 1,
      payload: {
        sessionId: 'bot-1',
        runId: 'run-rt-1',
        botId: 'bot-1',
        userMessage: {
          id: 'msg-rt-1',
          role: 'user',
          content: 'Summarize yesterday commits',
          routineMeta: {
            routineId: 'rt-1',
            routineName: 'Daily Brief',
            triggerKind: 'schedule',
          },
          createdAt: '2026-12-22T09:00:00.000Z',
        },
      },
    });
    expect(
      client.getState().messagesBySessionId['bot-1']?.[0]?.routineMeta,
    ).toEqual({
      routineId: 'rt-1',
      routineName: 'Daily Brief',
      triggerKind: 'schedule',
    });

    // Live routines.notice.posted pushes auto-pause notice immediately into target timeline
    sockets[0]!.deliver({
      type: 'event',
      event: 'routines.notice.posted',
      payload: {
        sessionId: 'bot-1',
        routineId: 'rt-1',
        message: {
          id: 'msg-notice-1',
          role: 'assistant',
          content: 'Routine "Daily Brief" has been automatically paused after 5 consecutive failures.',
          createdAt: '2026-12-22T09:30:00.000Z',
        },
      },
    });
    expect(
      client.getState().messagesBySessionId['bot-1']?.some(
        (m) => m.id === 'msg-notice-1' && m.content.includes('automatically paused'),
      ),
    ).toBe(true);

    // Delete routine
    await client.deleteRoutine('rt-2');
    expect(client.getState().routines.map((r) => r.id)).toEqual(['rt-1', 'rt-3']);

    // routines.list hydrated serverWriteGuardEnabled === false
    expect(client.getState().routineWriteGuardEnabled).toBe(false);

    // connection.ready with routineWriteGuardEnabled updates state; omitting preserves current value
    sockets[0]!.deliver({
      type: 'event',
      event: 'connection.ready',
      payload: {
        user: {
          id: 'user-1',
          email: 'dev@example.com',
          displayName: 'Dev',
          createdAt: '2026-12-22T00:00:00.000Z',
        },
        connectionId: 'conn-1',
        routineWriteGuardEnabled: true,
      },
    });
    expect(client.getState().routineWriteGuardEnabled).toBe(true);

    // setRoutineWriteGuard RPC updates state and returns persisted boolean
    const disabled = await client.setRoutineWriteGuard(false);
    expect(disabled).toBe(false);
    expect(client.getState().routineWriteGuardEnabled).toBe(false);

    // Backward-compatible connection.ready without routineWriteGuardEnabled preserves current value
    sockets[0]!.deliver({
      type: 'event',
      event: 'connection.ready',
      payload: {
        user: {
          id: 'user-1',
          email: 'dev@example.com',
          displayName: 'Dev',
          createdAt: '2026-12-22T00:00:00.000Z',
        },
        connectionId: 'conn-2',
      },
    });
    expect(client.getState().routineWriteGuardEnabled).toBe(false);

    // Live routines.writeGuard.updated broadcast syncs across clients
    sockets[0]!.deliver({
      type: 'event',
      event: 'routines.writeGuard.updated',
      payload: { enabled: true },
    });
    expect(client.getState().routineWriteGuardEnabled).toBe(true);

    // Flip off again before logout/reset so we verify reset restores default true
    sockets[0]!.deliver({
      type: 'event',
      event: 'routines.writeGuard.updated',
      payload: { enabled: false },
    });
    expect(client.getState().routineWriteGuardEnabled).toBe(false);

    // Reset session clears routines and restores routineWriteGuardEnabled default true
    client.resetSessionState('signed out');
    expect(client.getState().routines).toEqual([]);
    expect(client.getState().rotatedRoutineWebhook).toBeNull();
    expect(client.getState().routineWriteGuardEnabled).toBe(true);

    client.dispose();
  });
});
