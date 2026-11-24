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
import type { BotDto, ThreadDto, UserDto, WsReqFrame } from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

function createFakeServerChannel(options: { devLoginEnabled: boolean }) {
  let currentUser: UserDto | null = null;
  let bots: BotDto[] = [];
  let threadsByBot: Record<string, ThreadDto[]> = {};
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
        if (currentUser) {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'event',
              event: 'connection.ready',
              payload: { user: currentUser, connectionId: 'conn-1' },
            }),
          });
        }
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
      } else if (req.method === 'threads.list') {
        const botId = (req.params as { botId: string }).botId;
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { threads: threadsByBot[botId] ?? [] },
          }),
        });
      } else if (req.method === 'system.ping') {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: {
              pong: true,
              ts: (req.params as { ts: number }).ts,
              serverTime: new Date().toISOString(),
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

  function seedUser(email: string, displayName: string): UserDto {
    const now = new Date().toISOString();
    const user: UserDto = {
      id: 'user-1',
      email,
      displayName,
      createdAt: now,
    };
    const bot: BotDto = {
      id: 'bot-prime',
      userId: user.id,
      name: 'Prime',
      description: 'Default personal Bot',
      avatar: 'sparkles',
      systemPrompt: 'Helpful',
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    };
    const thread: ThreadDto = {
      id: 'thread-welcome',
      botId: bot.id,
      userId: user.id,
      title: 'Welcome to Bots',
      createdAt: now,
      updatedAt: now,
    };
    currentUser = user;
    bots = [bot];
    threadsByBot = { [bot.id]: [thread] };
    return user;
  }

  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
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
        devLoginEnabled: options.devLoginEnabled,
      });
    }
    if (path === '/api/auth/me') {
      if (!currentUser) {
        return jsonRes(401, {
          error: { code: 'UNAUTHORIZED', message: 'Not logged in' },
        });
      }
      return jsonRes(200, { user: currentUser });
    }
    if (path === '/api/auth/register') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        email: string;
        displayName?: string;
      };
      const user = seedUser(body.email, body.displayName ?? 'User');
      return jsonRes(201, { user });
    }
    if (path === '/api/auth/login') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { email: string };
      const user = seedUser(body.email, 'Alice');
      return jsonRes(200, { user });
    }
    if (path === '/api/auth/dev-login') {
      const user = seedUser('dev@bots.local', 'Dev Explorer');
      return jsonRes(200, { user });
    }
    if (path === '/api/auth/ws-ticket') {
      if (!currentUser) {
        return jsonRes(401, {
          error: { code: 'UNAUTHORIZED', message: 'Not logged in' },
        });
      }
      return jsonRes(200, {
        ticket: 'fake-ws-ticket',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
    }
    if (path === '/api/auth/logout') {
      currentUser = null;
      return jsonRes(200, { ok: true });
    }

    return jsonRes(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  };

  const bridge: PlatformBridge = {
    fetch: fakeFetch,
    createWebSocket: () => {
      activeSocket = new InMemoryWs();
      return activeSocket;
    },
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    randomUUID: () => crypto.randomUUID(),
  };

  return {
    bridge,
    getActiveSocket: () => activeSocket,
  };
}

describe('Secondary Seam: Real Vue 3 UI + Real client-core over In-Memory WS Channel', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients) {
      c.dispose();
    }
    clients.length = 0;
  });

  it('registers user, renders default main Bot & Thread, toggles mobile drawer, and logs out cleanly', async () => {
    const channel = createFakeServerChannel({ devLoginEnabled: true });
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
      heartbeatIntervalMs: 0,
    });
    clients.push(client);

    const wrapper = mount(BotsWorkspace, {
      props: { client },
    });

    await client.initialize();
    await flushPromises();

    // Initially on AuthView in login mode; switch to register mode
    expect(wrapper.find('[data-testid="mode-register-btn"]').exists()).toBe(true);
    await wrapper.find('[data-testid="mode-register-btn"]').trigger('click');

    await wrapper.find('[data-testid="display-name-input"]').setValue('Alice');
    await wrapper.find('[data-testid="email-input"]').setValue('alice@example.com');
    await wrapper.find('[data-testid="password-input"]').setValue('password123');
    await wrapper.find('form').trigger('submit.prevent');

    await flushPromises();

    // Workspace renders default main Bot & initial Thread
    expect(wrapper.find('[data-testid="stage-bot-name"]').text()).toBe('Prime');
    expect(wrapper.find('[data-testid="stage-thread-title"]').text()).toContain(
      'Welcome to Bots',
    );
    expect(wrapper.findAll('[data-testid="bot-item"]').length).toBeGreaterThan(0);
    expect(wrapper.findAll('[data-testid="thread-item"]').length).toBeGreaterThan(0);

    // Narrow-screen mobile drawer toggle
    const drawer = wrapper.find('[data-testid="mobile-drawer"]');
    expect(drawer.attributes('data-open')).toBe('false');
    await wrapper.find('[data-testid="mobile-drawer-toggle"]').trigger('click');
    expect(drawer.attributes('data-open')).toBe('true');
    await wrapper.find('[data-testid="mobile-drawer-close"]').trigger('click');
    expect(drawer.attributes('data-open')).toBe('false');

    // Logout clears state and returns to AuthView
    await wrapper.find('[data-testid="logout-btn"]').trigger('click');
    await flushPromises();

    expect(client.getState().authStatus).toBe('unauthenticated');
    expect(client.getState().wsStatus).toBe('disconnected');
    expect(wrapper.find('[data-testid="auth-submit-btn"]').exists()).toBe(true);

    wrapper.unmount();
  });

  it('supports Quick Dev Login button when devLoginEnabled is true', async () => {
    const channel = createFakeServerChannel({ devLoginEnabled: true });
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
      heartbeatIntervalMs: 0,
    });
    clients.push(client);

    const wrapper = mount(BotsWorkspace, {
      props: { client },
    });

    await client.initialize();
    await flushPromises();

    const devBtn = wrapper.find('[data-testid="dev-login-btn"]');
    expect(devBtn.exists()).toBe(true);
    await devBtn.trigger('click');
    await flushPromises();

    expect(client.getState().authStatus).toBe('authenticated');
    expect(client.getState().user?.email).toBe('dev@bots.local');
    expect(wrapper.find('[data-testid="stage-bot-name"]').text()).toBe('Prime');

    wrapper.unmount();
  });
});
