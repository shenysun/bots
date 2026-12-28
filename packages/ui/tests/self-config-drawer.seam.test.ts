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
  GroupDto,
  ToolCallProjection,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

function createSelfConfigChannel() {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-1',
    email: 'drawer@bots.local',
    displayName: 'Drawer Tester',
    createdAt: now,
  };
  let bots: BotDto[] = [
    {
      id: 'bot-prime',
      userId: user.id,
      name: 'Prime',
      description: 'Default personal Bot',
      avatar: 'sparkles',
      systemPrompt: 'You are Prime, helpful and concise.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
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
          connectionId: 'conn-1',
        });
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
        const sessionId = (req.params as { sessionId: string }).sessionId;
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { sessionId, messages: [] satisfies ChatMessageDto[] },
          }),
        });
      } else if (req.method === 'chat.subscribe') {
        const sessionId = (req.params as { sessionId: string }).sessionId;
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { mode: 'snapshot', sessionId, runId: null, status: null },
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
    emitBotsUpdated(nextBots: BotDto[]) {
      bots = nextBots;
      activeSocket?.emitEvent('bots.updated', { bots });
    },
    emitBotCreated(bot: BotDto) {
      bots = [...bots, bot];
      activeSocket?.emitEvent('bots.created', { bot });
    },
    emitBotDeleted(botId: string) {
      bots = bots.filter((b) => b.id !== botId);
      activeSocket?.emitEvent('bots.deleted', { botId });
    },
    emitGroupCreated(group: GroupDto) {
      activeSocket?.emitEvent('groups.created', { group });
    },
    emitChatMessage(
      sessionId: string,
      content: string,
      toolCalls?: ToolCallProjection[],
    ) {
      const msg: ChatMessageDto = {
        id: `msg-${crypto.randomUUID().slice(0, 8)}`,
        role: 'assistant',
        content,
        ...(toolCalls ? { toolCalls } : {}),
        createdAt: new Date().toISOString(),
      };
      const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
      activeSocket?.emitEvent('chat.run.started', {
        sessionId,
        runId,
        botId: 'bot-prime',
        userMessage: {
          id: `user-${crypto.randomUUID().slice(0, 8)}`,
          role: 'user',
          content: 'Update config',
          createdAt: new Date().toISOString(),
        },
      });
      activeSocket?.emitEvent('chat.run.completed', {
        sessionId,
        runId,
        message: msg,
      });
    },
  };
}

describe('Secondary Seam: Read-only Profile Drawer & Live WS Sync', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const client of clients) {
      client.dispose();
    }
    clients.length = 0;
  });

  it('opens/closes read-only Profile Drawer and updates live on bots.updated, bots.created, and bots.deleted without inline undo cards', async () => {
    const channel = createSelfConfigChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: channel.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    const wrapper = mount(BotsWorkspace, { props: { client } });
    await flushPromises();

    // Drawer is closed initially
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(false);

    // Click top bar Bot name to open Profile Drawer
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();

    const drawer = wrapper.get('[data-testid="profile-drawer"]');
    expect(drawer.get('[data-testid="profile-drawer-name"]').text()).toBe('Prime');
    expect(drawer.get('[data-testid="profile-drawer-role"]').text()).toBe('主 Bot');
    expect(drawer.get('[data-testid="capability-web-search"]').text()).toContain('开启');
    expect(drawer.get('[data-testid="capability-execution"]').text()).toContain('开启');
    expect(drawer.get('[data-testid="capability-target-preference"]').text()).toContain('自动选择');
    expect(drawer.get('[data-testid="profile-drawer-memory-notes"]').text()).toContain(
      '暂无记忆笔记',
    );
    expect(drawer.get('[data-testid="profile-drawer-execution-target"]').text()).toContain(
      'Cloud Sandbox',
    );
    // Read-only: no editable inputs/forms inside profile drawer
    expect(drawer.findAll('input, textarea, select').length).toBe(0);

    // Live update while drawer is open
    const updatedPrime: BotDto = {
      ...client.getState().bots[0]!,
      name: 'Coach Nova',
      description: 'Architecture reviewer',
      systemPrompt: 'Be concise and strict.',
      memoryNotes: 'User prefers TypeScript strict mode.',
      webSearchEnabled: false,
      targetPreference: 'prefer_desktop',
      updatedAt: new Date().toISOString(),
    };
    channel.emitBotsUpdated([updatedPrime]);
    channel.emitChatMessage(
      'bot-prime',
      'I have updated my name to Coach Nova and disabled web search.',
    );
    await flushPromises();

    expect(drawer.get('[data-testid="profile-drawer-name"]').text()).toBe('Coach Nova');
    expect(drawer.get('[data-testid="profile-drawer-description"]').text()).toBe(
      'Architecture reviewer',
    );
    expect(drawer.get('[data-testid="profile-drawer-system-prompt"]').text()).toContain(
      'Be concise and strict.',
    );
    expect(drawer.get('[data-testid="profile-drawer-memory-notes"]').text()).toContain(
      'User prefers TypeScript strict mode.',
    );
    expect(drawer.get('[data-testid="capability-web-search"]').text()).toContain('关闭');
    expect(drawer.get('[data-testid="capability-target-preference"]').text()).toContain(
      '优先桌面',
    );
    // Sidebar reflects new name
    expect(wrapper.get('[data-testid="bot-item"]').text()).toContain('Coach Nova');
    // Message stream stays pure (no inline config undo card)
    expect(wrapper.find('[data-testid="assistant-message-text"]').text()).toContain(
      'Coach Nova',
    );
    expect(wrapper.find('[data-testid="self-config-undo-card"]').exists()).toBe(false);

    // Derived bot created broadcast
    const now = new Date().toISOString();
    const derivedBot: BotDto = {
      id: 'bot-sql',
      userId: 'user-1',
      name: 'SQL Expert',
      description: 'MySQL specialist',
      avatar: 'search',
      systemPrompt: 'Check indexes.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    };
    channel.emitBotCreated(derivedBot);
    await flushPromises();

    const botItems = wrapper.findAll('[data-testid="mobile-drawer"] [data-testid="bot-item"]');
    expect(botItems.length).toBe(2);
    expect(botItems[1]!.text()).toContain('SQL Expert');

    // Select derived bot, verify drawer switches to it, then delete broadcast falls back to Main Bot
    await botItems[1]!.trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="profile-drawer-name"]').text()).toBe('SQL Expert');

    channel.emitBotDeleted(derivedBot.id);
    await flushPromises();
    expect(
      wrapper.findAll('[data-testid="mobile-drawer"] [data-testid="bot-item"]').length,
    ).toBe(1);
    expect(wrapper.get('[data-testid="profile-drawer-name"]').text()).toBe('Coach Nova');

    // Close drawer
    await wrapper.get('[data-testid="close-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(false);
  });

  it('keeps user on current Thread and shows inline one-click jump cards after conversational Bot or Group creation', async () => {
    const channel = createSelfConfigChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: channel.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);

    await client.devQuickLogin();
    const wrapper = mount(BotsWorkspace, { props: { client } });
    await flushPromises();

    expect(client.getState().selectedSessionId).toBe('bot-prime');

    const now = new Date().toISOString();
    const createdBot: BotDto = {
      id: 'bot-architect',
      userId: 'user-1',
      name: 'Architect',
      description: 'System design specialist',
      avatar: 'sparkles',
      systemPrompt: 'Design clean modules.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    };
    const createdGroup: GroupDto = {
      id: 'group-review',
      userId: 'user-1',
      name: '架构评审群',
      description: '多 Bot 协同评审',
      memberBotIds: ['bot-prime', 'bot-architect'],
      createdAt: now,
      updatedAt: now,
    };

    channel.emitBotCreated(createdBot);
    channel.emitGroupCreated(createdGroup);
    channel.emitChatMessage(
      'bot-prime',
      '已为你创建专项 Bot「Architect」和群组「架构评审群」。',
      [
        {
          id: 'tc-bot',
          name: 'mcp__self_config__create_bot',
          status: 'completed',
          summary: 'create_bot',
          output: JSON.stringify({
            ok: true,
            code: 'BOT_CREATED',
            data: { bot: createdBot },
          }),
        },
        {
          id: 'tc-group',
          name: 'mcp__self_config__create_group',
          status: 'completed',
          summary: 'create_group',
          output: {
            ok: true,
            code: 'GROUP_CREATED',
            data: { group: createdGroup },
          },
        },
      ],
    );
    await flushPromises();

    // Active session must NOT be hijacked
    expect(client.getState().selectedSessionId).toBe('bot-prime');

    // Both inline one-click jump cards render beneath the reply
    const botJumpCard = wrapper.get(
      `[data-testid="created-session-jump-card-${createdBot.id}"]`,
    );
    const groupJumpCard = wrapper.get(
      `[data-testid="created-session-jump-card-${createdGroup.id}"]`,
    );
    expect(botJumpCard.text()).toContain('Architect');
    expect(groupJumpCard.text()).toContain('架构评审群');

    // Clicking the group jump card opens the new group session
    await groupJumpCard.trigger('click');
    await flushPromises();
    expect(client.getState().selectedSessionId).toBe(createdGroup.id);
  });
});
