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

function createSubagentUiChannel() {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-sub-1',
    email: 'subagent-ui@bots.local',
    displayName: 'Subagent Tester',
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
          connectionId: 'conn-sub-1',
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
          data: JSON.stringify({ type: 'res', id: req.id, ok: true, data: { bots } }),
        });
      } else if (req.method === 'groups.list') {
        this.onmessage?.({
          data: JSON.stringify({ type: 'res', id: req.id, ok: true, data: { groups: [] } }),
        });
      } else if (req.method === 'machines.list') {
        this.onmessage?.({
          data: JSON.stringify({ type: 'res', id: req.id, ok: true, data: { machines: [] } }),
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
      return jsonRes(200, { ok: true, service: 'bots-server', devLoginEnabled: true });
    }
    if (pathname === '/api/auth/me') {
      return jsonRes(200, { user });
    }
    if (pathname === '/api/auth/ws-ticket') {
      return jsonRes(200, {
        ticket: 'ticket-sub-1',
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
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
    getSocket: () => activeSocket,
  };
}

describe('Subagent Activity Card UI Seam', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients.splice(0)) {
      c.dispose();
    }
  });

  it('displays parallel subagent tasks with live progress, auto-collapses on text streaming, and clears cleanly on completion', async () => {
    const channel = createSubagentUiChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
      heartbeatIntervalMs: 0,
    });
    clients.push(client);

    await client.initialize();
    await flushPromises();

    const wrapper = mount(BotsWorkspace, { props: { client } });
    await flushPromises();

    const socket = channel.getSocket()!;
    const startedAt = new Date().toISOString();

    socket.emitEvent('chat.run.started', {
      sessionId: 'bot-prime',
      runId: 'run-sub-1',
      botId: 'bot-prime',
      userMessage: {
        id: 'msg-u-1',
        role: 'user',
        content: '并行调研两个主题',
        createdAt: startedAt,
      },
    });

    // Two parallel subagents start
    socket.emitEvent('chat.subagent.updated', {
      sessionId: 'bot-prime',
      runId: 'run-sub-1',
      task: {
        taskId: 'sub-a',
        title: '调研 WebSocket 重连策略',
        status: 'running',
        startedAt,
      },
    });
    socket.emitEvent('chat.subagent.updated', {
      sessionId: 'bot-prime',
      runId: 'run-sub-1',
      task: {
        taskId: 'sub-b',
        title: '对比 SSE 与 WebSocket',
        status: 'running',
        startedAt,
      },
    });
    await flushPromises();

    // Expanded by default while no streaming text yet; single-line thinking bar hidden
    expect(wrapper.find('[data-testid="streaming-thinking"]').exists()).toBe(false);
    const card = wrapper.get('[data-testid="subagent-activity-card"]');
    expect(card.text()).toContain('2 个子代理并行协作中');
    expect(wrapper.get('[data-testid="subagent-activity-counter"]').text()).toBe('0/2');
    expect(wrapper.findAll('[data-testid="subagent-task-item"]')).toHaveLength(2);

    // Subagent A emits progress summary, then completes
    socket.emitEvent('chat.subagent.updated', {
      sessionId: 'bot-prime',
      runId: 'run-sub-1',
      task: {
        taskId: 'sub-a',
        title: '调研 WebSocket 重连策略',
        summary: '正在整理指数退避与心跳超时方案',
        status: 'running',
        startedAt,
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="subagent-task-summary"]').text()).toContain(
      '正在整理指数退避与心跳超时方案',
    );

    socket.emitEvent('chat.subagent.updated', {
      sessionId: 'bot-prime',
      runId: 'run-sub-1',
      task: {
        taskId: 'sub-a',
        title: '调研 WebSocket 重连策略',
        summary: '正在整理指数退避与心跳超时方案',
        status: 'completed',
        startedAt,
        completedAt: new Date().toISOString(),
      },
    });
    await flushPromises();

    expect(card.text()).toContain('1 个子代理协作中');
    expect(wrapper.get('[data-testid="subagent-activity-counter"]').text()).toBe('1/2');
    expect(
      wrapper.findAll('[data-testid="subagent-task-item"]')[0]!.attributes('data-status'),
    ).toBe('completed');

    // Subagent B completes -> synthesis phase
    socket.emitEvent('chat.subagent.updated', {
      sessionId: 'bot-prime',
      runId: 'run-sub-1',
      task: {
        taskId: 'sub-b',
        title: '对比 SSE 与 WebSocket',
        status: 'completed',
        startedAt,
        completedAt: new Date().toISOString(),
      },
    });
    await flushPromises();
    expect(card.text()).toContain('子代理已完成 · 正在整合最终结果…');
    expect(wrapper.get('[data-testid="subagent-activity-counter"]').text()).toBe('2/2');

    // Main agent starts streaming text -> card auto-collapses so reading stays focused
    socket.emitEvent('chat.text.delta', {
      sessionId: 'bot-prime',
      runId: 'run-sub-1',
      delta: '综合对比如下：',
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="subagent-activity-list"]').exists()).toBe(false);
    expect(card.text()).toContain('已完成 2 个子代理协作');
    expect(wrapper.get('[data-testid="streaming-text"]').text()).toContain('综合对比如下：');

    // User can still manually re-expand
    await wrapper.get('[data-testid="subagent-activity-toggle"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="subagent-activity-list"]').exists()).toBe(true);

    // Run completes -> activity card disappears and final assistant message remains
    socket.emitEvent('chat.run.completed', {
      sessionId: 'bot-prime',
      runId: 'run-sub-1',
      message: {
        id: 'msg-a-1',
        role: 'assistant',
        content: '综合对比如下：WebSocket 适合双向实时通信。',
        createdAt: new Date().toISOString(),
      },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="subagent-activity-card"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="assistant-message"]').text()).toContain(
      '综合对比如下：WebSocket 适合双向实时通信。',
    );

    wrapper.unmount();
  });
});
