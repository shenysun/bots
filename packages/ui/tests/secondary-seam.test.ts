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
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

function createFakeServerChannel(options: { devLoginEnabled: boolean }) {
  let currentUser: UserDto | null = null;
  let bots: BotDto[] = [];
  let messagesBySession: Record<string, ChatMessageDto[]> = {};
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
          this.emitEvent('connection.ready', {
            user: currentUser,
            connectionId: 'conn-1',
          });
        }
      });
    }

    emitEvent(event: string, payload: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({
          type: 'event',
          event,
          payload,
        }),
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
        const params = req.params as { sessionId: string };
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: {
              sessionId: params.sessionId,
              messages: messagesBySession[params.sessionId] ?? [],
            },
          }),
        });
      } else if (req.method === 'chat.subscribe') {
        const params = req.params as { sessionId: string };
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: {
              mode: 'snapshot',
              sessionId: params.sessionId,
              runId: null,
              status: null,
            },
          }),
        });
      } else if (req.method === 'chat.send') {
        const params = req.params as { sessionId: string; content: string };
        const userMessage: ChatMessageDto = {
          id: `user-msg-${crypto.randomUUID().slice(0, 8)}`,
          role: 'user',
          content: params.content,
          createdAt: new Date().toISOString(),
        };
        const runId = 'run-stream-1';
        messagesBySession = {
          ...messagesBySession,
          [params.sessionId]: [
            ...(messagesBySession[params.sessionId] ?? []),
            userMessage,
          ],
        };
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: {
              runId,
              sessionId: params.sessionId,
              userMessage,
            },
          }),
        });
        this.emitEvent('chat.run.started', {
          sessionId: params.sessionId,
          botId: params.sessionId,
          runId,
          userMessage,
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
    const primeBot: BotDto = {
      id: 'bot-prime',
      userId: user.id,
      name: 'Prime',
      description: 'Default personal Bot',
      avatar: 'sparkles',
      systemPrompt: 'Helpful',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    };
    const coderBot: BotDto = {
      id: 'bot-coder',
      userId: user.id,
      name: 'Coder',
      description: 'Coding specialist',
      avatar: 'terminal',
      systemPrompt: 'Write clean TypeScript',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    };
    currentUser = user;
    bots = [primeBot, coderBot];
    messagesBySession = {
      [primeBot.id]: [],
      [coderBot.id]: [],
    };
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

  it('registers user, renders default main Bot session, toggles mobile drawer, and logs out cleanly', async () => {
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

    // Workspace renders default main Bot session in unified sidebar
    expect(wrapper.find('[data-testid="stage-bot-name"]').text()).toBe('Prime');
    expect(wrapper.findAll('[data-testid="bot-item"]').length).toBeGreaterThan(0);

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

  it('switches Bot sessions with isolated messages, renders streaming deltas incrementally, and collapses tool calls into RunTraceCard', async () => {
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

    // Quick Dev Login
    await wrapper.find('[data-testid="dev-login-btn"]').trigger('click');
    await flushPromises();

    const desktopSidebar = wrapper.find('aside');
    const sessionId = client.getState().selectedSessionId!;
    expect(sessionId).toBe('bot-prime');

    // 1. Send a message via composer
    await wrapper.find('[data-testid="chat-input"]').setValue('Run tool test');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    expect(wrapper.findAll('[data-testid="user-message"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="user-message"]').text()).toContain(
      'Run tool test',
    );

    // 2. Emit streaming events incrementally via InMemoryWs
    const ws = channel.getActiveSocket() as unknown as {
      emitEvent: (event: string, payload: unknown) => void;
    };
    const runId = 'run-stream-1';

    ws.emitEvent('chat.thinking.delta', {
      sessionId,
      runId,
      delta: 'Checking tools...',
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="streaming-turn"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="streaming-thinking"]').text()).toContain(
      'Checking tools...',
    );

    ws.emitEvent('chat.progress', {
      sessionId,
      runId,
      statusText: '正在后台并行检索资料…',
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="streaming-thinking"]').text()).toContain(
      '正在后台并行检索资料…',
    );

    ws.emitEvent('chat.tool.started', {
      sessionId,
      runId,
      toolCallId: 'tool-1',
      name: 'sandbox_exec',
      summary: 'sandbox_exec: uname -a',
      input: { command: 'uname -a' },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="tool-capsule"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-capsule-toggle"]').exists()).toBe(
      false,
    );
    const liveTraceCard = wrapper.find('[data-testid="run-trace-card"]');
    expect(liveTraceCard.exists()).toBe(true);
    expect(wrapper.find('[data-testid="run-trace-list"]').exists()).toBe(false);
    expect(liveTraceCard.text()).toContain('sandbox_exec: uname -a');

    // Incremental text delta typing
    ws.emitEvent('chat.text.delta', {
      sessionId,
      runId,
      delta: 'Hello ',
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="streaming-text"]').text()).toBe('Hello');

    ws.emitEvent('chat.text.delta', {
      sessionId,
      runId,
      delta: 'world!',
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="streaming-text"]').text()).toBe(
      'Hello world!',
    );

    ws.emitEvent('chat.tool.completed', {
      sessionId,
      runId,
      toolCallId: 'tool-1',
      name: 'sandbox_exec',
      summary: 'sandbox_exec: uname -a',
      output: 'Darwin 27.2.0',
      isError: false,
    });

    ws.emitEvent('chat.run.completed', {
      sessionId,
      runId,
      message: {
        id: 'assistant-msg-1',
        role: 'assistant',
        content: 'Hello world!',
        thinking: 'Checking tools...',
        toolCalls: [
          {
            id: 'tool-1',
            name: 'sandbox_exec',
            status: 'completed',
            summary: 'sandbox_exec: uname -a',
            input: { command: 'uname -a' },
            output: 'Darwin 27.2.0',
            isError: false,
          },
        ],
        createdAt: new Date().toISOString(),
      },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="streaming-turn"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="assistant-message"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="assistant-message"]').text()).toContain(
      'Hello world!',
    );

    // 3. Tool calls remain hidden in persisted assistant messages; only the result is shown
    expect(wrapper.find('[data-testid="tool-capsule"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-capsule-toggle"]').exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-testid="tool-capsule-details"]').exists()).toBe(
      false,
    );
    expect(
      wrapper.find('[data-testid="assistant-message"]').text(),
    ).not.toContain('Darwin 27.2.0');

    // 4. Switch to Coder Bot session and verify messages isolate per Bot
    const botItems = desktopSidebar.findAll('[data-testid="bot-item"]');
    expect(botItems).toHaveLength(2);
    await botItems[1]!.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="stage-bot-name"]').text()).toBe('Coder');
    expect(wrapper.findAll('[data-testid="assistant-message"]')).toHaveLength(0);

    wrapper.unmount();
  });
});
