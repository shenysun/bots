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
  ExecutionApprovalDecision,
  TaintSource,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

function createApprovalUiChannel() {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-1',
    email: 'approval@bots.local',
    displayName: 'Approval Tester',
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
  const resolvedCalls: Array<{
    sessionId: string;
    runId: string;
    approvalId: string;
    decision: ExecutionApprovalDecision;
  }> = [];
  let activeSocket: InMemoryWs | null = null;
  let failNextResolve = false;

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

    private nextSeq = 1;

    emitEvent(event: string, payload: unknown, withSeq = false): void {
      this.onmessage?.({
        data: JSON.stringify({
          type: 'event',
          event,
          payload,
          ...(withSeq ? { seq: this.nextSeq++ } : {}),
        }),
      });
    }

    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      if (req.method === 'bots.list') {
        this.reply(req.id, { bots });
      } else if (req.method === 'groups.list') {
        this.reply(req.id, { groups: [] });
      } else if (req.method === 'machines.list') {
        this.reply(req.id, { machines: [] });
      } else if (req.method === 'chat.messages.list') {
        this.reply(req.id, {
          sessionId: (req.params as { sessionId: string }).sessionId,
          messages: [] satisfies ChatMessageDto[],
        });
      } else if (req.method === 'chat.subscribe') {
        this.reply(req.id, {
          mode: 'snapshot',
          sessionId: (req.params as { sessionId: string }).sessionId,
          runId: null,
          status: null,
        });
      } else if (req.method === 'chat.approval.resolve') {
        const params = req.params as {
          sessionId: string;
          runId: string;
          approvalId: string;
          decision: ExecutionApprovalDecision;
        };
        if (failNextResolve) {
          failNextResolve = false;
          this.onmessage?.({
            data: JSON.stringify({
              type: 'res',
              id: req.id,
              ok: false,
              error: { code: 'INTERNAL_ERROR', message: 'Temporary failure' },
            }),
          });
          return;
        }
        resolvedCalls.push(params);
        this.reply(req.id, {
          resolved: true,
          approvalId: params.approvalId,
          outcome: params.decision,
        });
        this.emitEvent(
          'chat.tool.approval.resolved',
          {
            sessionId: params.sessionId,
            runId: params.runId,
            toolCallId: params.approvalId.replace('approval-', 'tc-'),
            approvalId: params.approvalId,
            outcome: params.decision,
          },
          true,
        );
      }
    }

    private reply(id: string, data: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({ type: 'res', id, ok: true, data }),
      });
    }

    close(): void {
      this.readyState = WS_READY_STATE.CLOSED;
    }
  }

  const bridge: PlatformBridge = {
    sessionToken: {
      get: () => null,
      set: () => undefined,
      clear: () => undefined,
    },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/healthz')) {
        return new Response(
          JSON.stringify({ ok: true, service: 'bots-server', devLoginEnabled: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/auth/me')) {
        return new Response(JSON.stringify({ user }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/auth/ws-ticket')) {
        return new Response(
          JSON.stringify({
            ticket: 'ticket-1',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    },
    createWebSocket: () => {
      activeSocket = new InMemoryWs();
      return activeSocket;
    },
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    randomUUID: () => 'uuid-1',
  };

  return {
    bridge,
    resolvedCalls,
    failNextResolveOnce: () => {
      failNextResolve = true;
    },
    emitEvent: (event: string, payload: unknown) => {
      activeSocket?.emitEvent(event, payload, event.startsWith('chat.'));
    },
  };
}

describe('Execution Approval UI Seam', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  async function mountReadyWorkspace(): Promise<{
    wrapper: ReturnType<typeof mount>;
    client: BotsClient;
    channel: ReturnType<typeof createApprovalUiChannel>;
  }> {
    const channel = createApprovalUiChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost:3100',
      wsUrl: 'ws://localhost:3100/ws',
      bridge: channel.bridge,
    });
    const wrapper = mount(BotsWorkspace, { props: { client } });
    cleanups.push(() => {
      wrapper.unmount();
      client.dispose();
    });

    await client.initialize();
    await flushPromises();
    return { wrapper, client, channel };
  }

  function emitPendingShellApproval(
    channel: ReturnType<typeof createApprovalUiChannel>,
    approvalId: string,
    toolCallId: string,
    startRun: boolean,
    taintSource?: TaintSource,
  ): void {
    if (startRun) {
      channel.emitEvent('chat.run.started', {
        sessionId: 'bot-prime',
        runId: 'run-1',
        botId: 'bot-prime',
        userMessage: {
          id: 'msg-user-1',
          role: 'user',
          content: 'run pwd',
          createdAt: new Date().toISOString(),
        },
      });
    }
    channel.emitEvent('chat.tool.started', {
      sessionId: 'bot-prime',
      runId: 'run-1',
      toolCallId,
      toolName: 'mcp__computer__shell',
      summary: 'shell: pwd',
      input: { command: 'pwd' },
    });
    channel.emitEvent('chat.tool.approval.requested', {
      sessionId: 'bot-prime',
      runId: 'run-1',
      toolCallId,
      approvalId,
      category: 'shell',
      machineId: 'mac-1',
      machineLabel: 'Alice MacBook',
      toolName: 'shell',
      summary: 'pwd',
      input: { command: 'pwd' },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ...(taintSource ? { taintSource } : {}),
    });
  }

  it('renders inline approval card, sends allow_once / allow_for_session / deny, transitions status, and allows retry after RPC failure', async () => {
    const { wrapper, client, channel } = await mountReadyWorkspace();

    emitPendingShellApproval(channel, 'approval-once', 'tc-once', true);
    await flushPromises();

    const card = wrapper.get('[data-testid="execution-approval-card"]');
    expect(card.text()).toContain('Shell');
    expect(card.text()).toContain('Alice MacBook');
    expect(card.text()).toContain('pwd');

    // Simulate a transient RPC failure: button should re-enable and allow retry.
    channel.failNextResolveOnce();
    await wrapper.get('[data-testid="approval-allow-once"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="execution-approval-card"]').exists()).toBe(true);
    expect(
      (wrapper.get('[data-testid="approval-allow-once"]').element as HTMLButtonElement)
        .disabled,
    ).toBe(false);

    await wrapper.get('[data-testid="approval-allow-once"]').trigger('click');
    await flushPromises();

    expect(channel.resolvedCalls).toEqual([
      {
        sessionId: 'bot-prime',
        runId: 'run-1',
        approvalId: 'approval-once',
        decision: 'allow_once',
      },
    ]);
    expect(wrapper.find('[data-testid="execution-approval-card"]').exists()).toBe(false);
    expect(
      client.getState().activeRunBySessionId['bot-prime']?.toolCalls.find(
        (tc) => tc.id === 'tc-once',
      )?.status,
    ).toBe('running');

    // Second approval: allow_for_session
    emitPendingShellApproval(channel, 'approval-session', 'tc-session', false);
    await flushPromises();
    await wrapper.get('[data-testid="approval-allow-session"]').trigger('click');
    await flushPromises();

    expect(channel.resolvedCalls[1]).toEqual({
      sessionId: 'bot-prime',
      runId: 'run-1',
      approvalId: 'approval-session',
      decision: 'allow_for_session',
    });
    expect(wrapper.find('[data-testid="execution-approval-card"]').exists()).toBe(false);
    expect(
      client.getState().activeRunBySessionId['bot-prime']?.toolCalls.find(
        (tc) => tc.id === 'tc-session',
      )?.status,
    ).toBe('running');

    // Third approval: deny
    emitPendingShellApproval(channel, 'approval-deny', 'tc-deny', false);
    await flushPromises();
    await wrapper.get('[data-testid="approval-deny"]').trigger('click');
    await flushPromises();

    expect(channel.resolvedCalls[2]).toEqual({
      sessionId: 'bot-prime',
      runId: 'run-1',
      approvalId: 'approval-deny',
      decision: 'deny',
    });
    expect(wrapper.find('[data-testid="execution-approval-card"]').exists()).toBe(false);
    expect(
      client.getState().activeRunBySessionId['bot-prime']?.toolCalls.find(
        (tc) => tc.id === 'tc-deny',
      )?.status,
    ).toBe('error');
  });

  it('renders human-readable badge and summary for browser_action approval cards', async () => {
    const { wrapper, channel } = await mountReadyWorkspace();

    channel.emitEvent('chat.run.started', {
      sessionId: 'bot-prime',
      runId: 'run-browser',
      botId: 'bot-prime',
      userMessage: {
        id: 'msg-user-browser',
        role: 'user',
        content: 'click sign in',
        createdAt: new Date().toISOString(),
      },
    });
    channel.emitEvent('chat.tool.started', {
      sessionId: 'bot-prime',
      runId: 'run-browser',
      toolCallId: 'tc-browser-1',
      toolName: 'mcp__computer__browser_act',
      summary: 'browser_act click ref=e12',
      input: { action: 'click', ref: 'e12' },
    });
    channel.emitEvent('chat.tool.approval.requested', {
      sessionId: 'bot-prime',
      runId: 'run-browser',
      toolCallId: 'tc-browser-1',
      approvalId: 'approval-browser-1',
      category: 'browser_action',
      machineId: 'mac-1',
      machineLabel: 'Alice MacBook',
      toolName: 'browser_act',
      summary: 'browser_act click ref=e12',
      input: { action: 'click', ref: 'e12' },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await flushPromises();

    const card = wrapper.get('[data-testid="execution-approval-card"]');
    expect(card.text()).toContain('浏览器操作');
    expect(card.text()).not.toContain('写入文件');
    expect(card.text()).toContain('browser_act click ref=e12');
    expect(card.text()).toContain('Alice MacBook');
  });

  it('hides allow_for_session and renders Resume / Decline Handoff labels for human_handoff cards', async () => {
    const { wrapper, channel } = await mountReadyWorkspace();

    channel.emitEvent('chat.run.started', {
      sessionId: 'bot-prime',
      runId: 'run-handoff',
      botId: 'bot-prime',
      userMessage: {
        id: 'msg-user-handoff',
        role: 'user',
        content: 'sign in to portal',
        createdAt: new Date().toISOString(),
      },
    });
    channel.emitEvent('chat.tool.started', {
      sessionId: 'bot-prime',
      runId: 'run-handoff',
      toolCallId: 'tc-handoff-1',
      toolName: 'mcp__computer__browser_request_handoff',
      summary: '2FA required',
      input: { reason: '2FA required', prompt: 'Enter your verification code.' },
    });
    channel.emitEvent('chat.tool.approval.requested', {
      sessionId: 'bot-prime',
      runId: 'run-handoff',
      toolCallId: 'tc-handoff-1',
      approvalId: 'approval-handoff-1',
      category: 'human_handoff',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      toolName: 'browser_request_handoff',
      summary: '2FA required',
      input: { reason: '2FA required', prompt: 'Enter your verification code.' },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await flushPromises();

    const card = wrapper.get('[data-testid="execution-approval-card"]');
    expect(card.text()).toContain('人工接管');
    expect(card.text()).toContain('2FA required');
    expect(card.find('[data-testid="approval-allow-session"]').exists()).toBe(false);
    expect(card.get('[data-testid="approval-allow-once"]').text()).toBe('已完成，继续执行');
    expect(card.get('[data-testid="approval-deny"]').text()).toBe('拒绝接管并交还 Bot');

    await card.get('[data-testid="approval-allow-once"]').trigger('click');
    await flushPromises();
    expect(channel.resolvedCalls).toEqual([
      {
        sessionId: 'bot-prime',
        runId: 'run-handoff',
        approvalId: 'approval-handoff-1',
        decision: 'allow_once',
      },
    ]);
  });

  it('renders localized taint banner and hides allow_for_session on tainted approvals while keeping allow_once and deny working', async () => {
    const { wrapper, channel } = await mountReadyWorkspace();

    // Untainted approval renders allow_for_session and no taint banner
    emitPendingShellApproval(channel, 'approval-clean', 'tc-clean', true);
    await flushPromises();
    expect(wrapper.find('[data-testid="approval-taint-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="approval-allow-session"]').exists()).toBe(true);
    await wrapper.get('[data-testid="approval-allow-once"]').trigger('click');
    await flushPromises();

    // Every TaintSource renders its localized Chinese label and hides allow_for_session
    const cases: ReadonlyArray<readonly [TaintSource, string, ExecutionApprovalDecision]> = [
      ['browser', '网页浏览内容', 'allow_once'],
      ['webhook', 'Webhook 载荷', 'deny'],
      ['web', '网络搜索/网页抓取', 'allow_once'],
      ['external_mcp', '外部 MCP 返回', 'deny'],
    ];

    for (const [source, expectedLabel, decision] of cases) {
      const approvalId = `approval-taint-${source}`;
      emitPendingShellApproval(channel, approvalId, `tc-${source}`, false, source);
      await flushPromises();

      const banner = wrapper.get('[data-testid="approval-taint-banner"]');
      expect(banner.text()).toContain(expectedLabel);
      expect(banner.text()).toContain('暂停');
      expect(wrapper.findAll('[data-testid="approval-allow-session"]')).toHaveLength(0);
      expect(wrapper.get('[data-testid="approval-allow-once"]').text()).toBe('仅本次允许');
      expect(wrapper.get('[data-testid="approval-deny"]').text()).toBe('拒绝');

      const btnTestId =
        decision === 'allow_once' ? 'approval-allow-once' : 'approval-deny';
      await wrapper.get(`[data-testid="${btnTestId}"]`).trigger('click');
      await flushPromises();
      expect(channel.resolvedCalls.at(-1)).toEqual({
        sessionId: 'bot-prime',
        runId: 'run-1',
        approvalId,
        decision,
      });
    }
  });
});
