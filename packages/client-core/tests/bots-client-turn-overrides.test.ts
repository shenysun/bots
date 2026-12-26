import { describe, expect, it } from 'vitest';
import type {
  PendingChatMessage,
  TurnOverrides,
  WsReqFrame,
} from '@bots/protocol';
import {
  INITIAL_CLIENT_STATE,
  applyClientStatePatch,
} from '../src/bots-client-state.js';
import {
  createBotsClient,
  WS_READY_STATE,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '../src/index.js';
import { pendingUpdated } from '../src/run-events.js';

const TEST_USER = {
  id: 'user-1',
  email: 'dev@example.com',
  displayName: 'Dev',
  createdAt: '2026-12-26T00:00:00.000Z',
};

class FakeSocket implements WebSocketLike {
  readyState: number = WS_READY_STATE.CONNECTING;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
  onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sentFrames: WsReqFrame[] = [];

  send(data: string): void {
    const frame = JSON.parse(data) as WsReqFrame;
    this.sentFrames.push(frame);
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
    const responseData =
      frame.method === 'chat.send'
        ? {
            runId: 'run-1',
            sessionId: (frame.params as { sessionId: string }).sessionId,
          }
        : (emptyLists[frame.method] ?? {});
    this.deliver({
      type: 'res',
      id: frame.id,
      ok: true,
      data: responseData,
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

async function createInitializedClient() {
  const sockets: FakeSocket[] = [];
  let uuidSeq = 0;

  const bridge: PlatformBridge = {
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/healthz')) {
        return jsonResponse({
          status: 'ok',
          service: 'bots-server',
          time: '2026-12-26T00:00:00.000Z',
          devLoginEnabled: true,
        });
      }
      if (url.endsWith('/api/auth/me')) {
        return jsonResponse({ user: TEST_USER });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return jsonResponse({
          ticket: 'ws-ticket-1',
          expiresAt: '2026-12-26T10:00:00.000Z',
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
  return { client, socket: sockets[0]! };
}

describe('pendingUpdated error propagation', () => {
  it('writes payload.error.message into chatErrorBySessionId immutably when present and leaves it untouched when omitted', () => {
    const pending: PendingChatMessage = {
      id: 'pending-1',
      sessionId: 'bot-1',
      content: 'Run deploy skill',
      turnOverrides: { skillSlug: 'deploy' },
      createdAt: '2026-12-26T00:00:01.000Z',
    };
    const seeded = applyClientStatePatch(
      {
        ...INITIAL_CLIENT_STATE,
        chatErrorBySessionId: { 'bot-2': 'Unrelated session error' },
      },
      pendingUpdated(INITIAL_CLIENT_STATE, {
        sessionId: 'bot-1',
        pendingMessage: pending,
      }),
      false,
    );

    expect(seeded.pendingMessageBySessionId['bot-1']).toEqual(pending);
    expect(seeded.chatErrorBySessionId['bot-1']).toBeUndefined();
    expect(seeded.chatErrorBySessionId['bot-2']).toBe(
      'Unrelated session error',
    );

    const patch = pendingUpdated(seeded, {
      sessionId: 'bot-1',
      pendingMessage: null,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Skill "deploy" is no longer mounted on this Bot',
      },
    });
    const next = applyClientStatePatch(seeded, patch, false);

    expect(next.pendingMessageBySessionId['bot-1']).toBeUndefined();
    expect(next.chatErrorBySessionId['bot-1']).toBe(
      'Skill "deploy" is no longer mounted on this Bot',
    );
    expect(next.chatErrorBySessionId['bot-2']).toBe('Unrelated session error');
    // Original state must remain unmutated
    expect(seeded.chatErrorBySessionId['bot-1']).toBeUndefined();
  });

  it('propagates chat.pending.updated error into BotsClient chatErrorBySessionId', async () => {
    const { client, socket } = await createInitializedClient();
    try {
      socket.deliver({
        type: 'event',
        event: 'chat.pending.updated',
        payload: {
          sessionId: 'bot-1',
          pendingMessage: null,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Desktop Host "machine-1" is no longer registered',
          },
        },
      });

      expect(client.getState().pendingMessageBySessionId['bot-1']).toBeUndefined();
      expect(client.getState().chatErrorBySessionId['bot-1']).toBe(
        'Desktop Host "machine-1" is no longer registered',
      );
    } finally {
      client.dispose();
    }
  });
});

describe('BotsClient.sendMessage turnOverrides forwarding', () => {
  it('forwards turnOverrides on chat.send when provided and omits it when absent', async () => {
    const { client, socket } = await createInitializedClient();
    try {
      const overrides: TurnOverrides = {
        skillSlug: 'deploy-checklist',
        target: {
          targetPreference: 'prefer_desktop',
          preferredMachineId: 'machine-studio',
        },
        modelTier: null,
      };

      await client.sendMessage('bot-1', 'Run release checks', {
        clientMessageId: 'cm-1',
        turnOverrides: overrides,
      });

      const withOverridesFrame = socket.sentFrames.find(
        (frame) =>
          frame.method === 'chat.send' &&
          (frame.params as { clientMessageId?: string }).clientMessageId ===
            'cm-1',
      );
      expect(withOverridesFrame?.params).toMatchObject({
        sessionId: 'bot-1',
        content: 'Run release checks',
        clientMessageId: 'cm-1',
        turnOverrides: overrides,
      });

      await client.sendMessage('bot-1', 'Plain message', {
        clientMessageId: 'cm-2',
      });

      const plainFrame = socket.sentFrames.find(
        (frame) =>
          frame.method === 'chat.send' &&
          (frame.params as { clientMessageId?: string }).clientMessageId ===
            'cm-2',
      );
      expect(plainFrame?.params).toMatchObject({
        sessionId: 'bot-1',
        content: 'Plain message',
        clientMessageId: 'cm-2',
      });
      expect(
        'turnOverrides' in (plainFrame?.params as Record<string, unknown>),
      ).toBe(false);
    } finally {
      client.dispose();
    }
  });
});
