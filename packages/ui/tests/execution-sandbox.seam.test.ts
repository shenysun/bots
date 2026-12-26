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

function createSandboxUiChannel() {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-ui-1',
    email: 'sandbox-ui@bots.local',
    displayName: 'Sandbox UI Tester',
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
          connectionId: 'conn-ui-1',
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
      } else if (req.method === 'chat.send') {
        const params = req.params as { sessionId: string; content: string };
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: req.id,
            ok: true,
            data: { runId: 'run-ui-1', sessionId: params.sessionId },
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
        ticket: 'ticket-ui-1',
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

describe('Execution Sandbox & Tool Capsule Secondary Seam', () => {
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const c of clients.splice(0)) {
      c.dispose();
    }
  });

  it('updates Profile Drawer from Uninitialized to Ready on execution.target.updated and toggles multi-step sandbox tool capsule', async () => {
    const channel = createSandboxUiChannel();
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

    // Open Profile Drawer
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();

    const targetBox = wrapper.get('[data-testid="profile-drawer-execution-target"]');
    expect(targetBox.text()).toContain('Personal Cloud Sandbox');
    expect(targetBox.text()).toContain('待启动');

    // Simulate WS push when sandbox lazily provisions
    const socket = channel.getSocket()!;
    socket.emitEvent('execution.target.updated', {
      status: {
        kind: 'cloud_sandbox',
        status: 'ready',
        label: 'Personal Cloud Sandbox',
      },
    });
    await flushPromises();

    expect(
      wrapper.get('[data-testid="profile-drawer-execution-target"]').text(),
    ).toContain('就绪');

    // Simulate a multi-step sandbox tool execution turn in chat
    socket.emitEvent('chat.run.started', {
      sessionId: 'bot-prime',
      runId: 'run-ui-1',
      botId: 'bot-prime',
      userMessage: {
        id: 'msg-user-1',
        role: 'user',
        content: 'Write a file and run pwd',
        createdAt: new Date().toISOString(),
      },
    });
    socket.emitEvent('chat.tool.started', {
      sessionId: 'bot-prime',
      runId: 'run-ui-1',
      toolCallId: 'tc-1',
      name: 'mcp__computer__write_file',
      summary: 'write_file: hello.txt',
      input: { path: 'hello.txt', content: 'hi' },
    });
    socket.emitEvent('chat.tool.completed', {
      sessionId: 'bot-prime',
      runId: 'run-ui-1',
      toolCallId: 'tc-1',
      name: 'mcp__computer__write_file',
      summary: 'write_file: FILE_WRITTEN',
      output: { ok: true, code: 'FILE_WRITTEN' },
      isError: false,
    });
    socket.emitEvent('chat.tool.started', {
      sessionId: 'bot-prime',
      runId: 'run-ui-1',
      toolCallId: 'tc-2',
      name: 'mcp__computer__shell',
      summary: 'shell: pwd',
      input: { command: 'pwd' },
    });
    socket.emitEvent('chat.tool.completed', {
      sessionId: 'bot-prime',
      runId: 'run-ui-1',
      toolCallId: 'tc-2',
      name: 'mcp__computer__shell',
      summary: 'shell: SHELL_OK',
      output: { ok: true, code: 'SHELL_OK', data: { stdout: '/home/user/workspace/bots/bot-prime\n' } },
      isError: false,
    });
    socket.emitEvent('chat.run.completed', {
      sessionId: 'bot-prime',
      runId: 'run-ui-1',
      message: {
        id: 'msg-assistant-1',
        role: 'assistant',
        content: 'File written and pwd checked.',
        toolCalls: [
          {
            id: 'tc-1',
            name: 'mcp__computer__write_file',
            status: 'completed',
            summary: 'write_file: FILE_WRITTEN',
            input: { path: 'hello.txt', content: 'hi' },
            output: { ok: true, code: 'FILE_WRITTEN' },
          },
          {
            id: 'tc-2',
            name: 'mcp__computer__shell',
            status: 'completed',
            summary: 'shell: SHELL_OK',
            input: { command: 'pwd' },
            output: { ok: true, code: 'SHELL_OK' },
          },
        ],
        createdAt: new Date().toISOString(),
      },
    });
    await flushPromises();

    // Chat hides tool call details and only shows the assistant's final result
    expect(wrapper.find('[data-testid="tool-capsule"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-capsule-toggle"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-capsule-details"]').exists()).toBe(false);
    const assistantMsg = wrapper.get('[data-testid="assistant-message"]');
    expect(assistantMsg.text()).toContain('File written and pwd checked.');
    expect(assistantMsg.text()).not.toContain('write_file: FILE_WRITTEN');
    expect(assistantMsg.text()).not.toContain('shell: SHELL_OK');
    expect(assistantMsg.text()).not.toContain('hello.txt');

    wrapper.unmount();
  });
});
