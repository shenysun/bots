import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createBotsClient,
  WS_READY_STATE,
  type BotsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type {
  BotDto,
  ChatMessageDto,
  ExecutionTargetStatusCode,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

function createLifecycleUiChannel() {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-ui-life-1',
    email: 'lifecycle-ui@bots.local',
    displayName: 'Lifecycle UI Tester',
    createdAt: now,
  };
  const bots: BotDto[] = [
    {
      id: 'bot-prime',
      userId: user.id,
      name: 'Prime',
      description: 'Default personal Bot',
      avatar: 'sparkles',
      systemPrompt: 'You are Prime.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'auto',
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
  ];
  let activeSocket: InMemoryWs | null = null;

  class InMemoryWs implements WebSocketLike {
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
          connectionId: 'conn-ui-life-1',
          executionTargetStatus: {
            kind: 'cloud_sandbox',
            status: 'uninitialized',
            label: 'Personal Cloud Sandbox',
          },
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
      if (req.method === 'bots.list') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { bots },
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
      } else if (req.method === 'chat.messages.list') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: {
              sessionId: (req.params as { sessionId: string }).sessionId,
              messages: [] satisfies ChatMessageDto[],
            },
          }),
        });
      } else if (req.method === 'chat.subscribe') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: {
              mode: 'snapshot',
              sessionId: (req.params as { sessionId: string }).sessionId,
              runId: null,
              status: null,
            },
          }),
        });
      }
    }

    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    const pathname = new URL(url).pathname;
    const jsonRes = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (pathname === '/healthz') {
      return jsonRes(200, {
        ok: true,
        service: 'bots-server',
        devLoginEnabled: true,
      });
    }
    if (pathname === '/api/auth/me') {
      return jsonRes(200, { user });
    }
    if (pathname === '/api/auth/ws-ticket') {
      return jsonRes(200, {
        ticket: 'ticket-ui-life-1',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
    }
    return jsonRes(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  };

  const storage = new Map<string, string>();
  const bridge: PlatformBridge = {
    fetch: fakeFetch,
    createWebSocket: () => {
      activeSocket = new InMemoryWs();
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
    getSocket: () => activeSocket,
  };
}

describe('Cloud Sandbox Lifecycle Secondary Seam (Profile Drawer Live Updates)', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients.splice(0)) {
      c.dispose();
    }
  });

  it('live-updates Profile Drawer badge and dot across ready -> sleeping -> waking -> recreating -> ready transitions', async () => {
    const channel = createLifecycleUiChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
    });
    clients.push(client);

    await client.initialize();
    await flushPromises();

    const wrapper = mount(BotsWorkspace, {
      props: { client },
    });
    await flushPromises();

    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();

    const statusEl = () =>
      wrapper.get('[data-testid="profile-drawer-target-status"]');
    const dotEl = () =>
      wrapper.get('[data-testid="profile-drawer-target-dot"]');

    expect(statusEl().text()).toBe('Uninitialized');
    expect(dotEl().classes()).toContain('bg-ink-muted');

    const transitions: Array<{
      code: ExecutionTargetStatusCode;
      expectedLabel: string;
      expectedDotClass: string;
      expectPulse: boolean;
    }> = [
      {
        code: 'ready',
        expectedLabel: 'Ready',
        expectedDotClass: 'bg-ok',
        expectPulse: false,
      },
      {
        code: 'sleeping',
        expectedLabel: 'Sleeping',
        expectedDotClass: 'bg-accent',
        expectPulse: false,
      },
      {
        code: 'waking',
        expectedLabel: 'Waking…',
        expectedDotClass: 'bg-warn',
        expectPulse: true,
      },
      {
        code: 'ready',
        expectedLabel: 'Ready',
        expectedDotClass: 'bg-ok',
        expectPulse: false,
      },
      {
        code: 'recreating',
        expectedLabel: 'Recreating…',
        expectedDotClass: 'bg-accent',
        expectPulse: true,
      },
      {
        code: 'ready',
        expectedLabel: 'Ready',
        expectedDotClass: 'bg-ok',
        expectPulse: false,
      },
      {
        code: 'unavailable',
        expectedLabel: 'Unavailable',
        expectedDotClass: 'bg-danger',
        expectPulse: false,
      },
    ];

    const socket = channel.getSocket()!;
    for (const step of transitions) {
      socket.emitEvent('execution.target.updated', {
        status: {
          kind: 'cloud_sandbox',
          status: step.code,
          label: 'Personal Cloud Sandbox',
        },
      });
      await flushPromises();

      expect(statusEl().text()).toBe(step.expectedLabel);
      expect(dotEl().classes()).toContain(step.expectedDotClass);
      if (step.expectPulse) {
        expect(dotEl().classes()).toContain('animate-pulse');
      } else {
        expect(dotEl().classes()).not.toContain('animate-pulse');
      }
    }

    wrapper.unmount();
  });
});
