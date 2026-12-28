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
  GroupDto,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

interface HardeningChannelOptions {
  failCreateGroupOnce?: boolean;
  failDeleteGroupOnce?: boolean;
  failSendOnce?: boolean;
  failStopOnce?: boolean;
  failApprovalOnce?: boolean;
  deferCreateGroup?: boolean;
  initialGroups?: GroupDto[];
}

function createHardeningChannel(options: HardeningChannelOptions = {}) {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-1',
    email: 'harden@bots.local',
    displayName: 'Harden Tester',
    createdAt: now,
  };
  const bots: BotDto[] = [
    {
      id: 'bot-prime',
      userId: user.id,
      name: 'Prime',
      description: 'Coordinator',
      avatar: 'sparkles',
      systemPrompt: 'You are Prime.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'bot-coder',
      userId: user.id,
      name: 'Coder',
      description: 'Engineer',
      avatar: 'code',
      systemPrompt: 'You are Coder.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
  ];

  let groups: GroupDto[] = options.initialGroups
    ? [...options.initialGroups]
    : [];
  let createAttempts = 0;
  let deleteAttempts = 0;
  let sendAttempts = 0;
  let stopAttempts = 0;
  let approvalAttempts = 0;
  let uuidCounter = 0;
  let pendingCreateResolve: (() => void) | null = null;
  let activeSocket: InMemoryWs | null = null;
  let seq = 1;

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
          connectionId: 'conn-harden',
        });
      });
    }

    emitEvent(event: string, payload: unknown, withSeq = false): void {
      this.onmessage?.({
        data: JSON.stringify({
          type: 'event',
          event,
          payload,
          ...(withSeq ? { seq: seq++ } : {}),
        }),
      });
    }

    reply(id: string, data: unknown): void {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({ type: 'res', id, ok: true, data }),
        });
      });
    }

    replyError(id: string, code: string, message: string): void {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id,
            ok: false,
            error: { code, message },
          }),
        });
      });
    }

    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      if (req.method === 'bots.list') {
        this.reply(req.id, { bots });
      } else if (req.method === 'groups.list') {
        this.reply(req.id, { groups });
      } else if (req.method === 'machines.list') {
        this.reply(req.id, { machines: [] });
      } else if (req.method === 'chat.messages.list') {
        const sessionId = (req.params as { sessionId: string }).sessionId;
        this.reply(req.id, { sessionId, messages: [] });
      } else if (req.method === 'chat.subscribe') {
        const sessionId = (req.params as { sessionId: string }).sessionId;
        this.reply(req.id, {
          mode: 'snapshot',
          sessionId,
          runId: null,
          status: null,
        });
      } else if (req.method === 'groups.create') {
        createAttempts += 1;
        const params = req.params as {
          name: string;
          description?: string;
          memberBotIds: string[];
        };
        const finish = () => {
          if (options.failCreateGroupOnce && createAttempts === 1) {
            this.replyError(req.id, 'INTERNAL_ERROR', '群组创建服务暂时不可用');
            return;
          }
          const created: GroupDto = {
            id: `group-${createAttempts}`,
            userId: user.id,
            name: params.name,
            description: params.description ?? '',
            memberBotIds: [...params.memberBotIds],
            createdAt: now,
            updatedAt: now,
          };
          groups = [...groups, created];
          this.emitEvent('groups.created', { group: created });
          this.reply(req.id, { group: created });
        };
        if (options.deferCreateGroup) {
          pendingCreateResolve = finish;
        } else {
          finish();
        }
      } else if (req.method === 'groups.delete') {
        deleteAttempts += 1;
        if (options.failDeleteGroupOnce && deleteAttempts === 1) {
          this.replyError(req.id, 'INTERNAL_ERROR', '删除群组失败，请稍后重试');
          return;
        }
        const params = req.params as { groupId: string };
        groups = groups.filter((g) => g.id !== params.groupId);
        this.emitEvent('groups.deleted', { groupId: params.groupId });
        this.reply(req.id, { deleted: true });
      } else if (req.method === 'chat.send') {
        sendAttempts += 1;
        const params = req.params as { sessionId: string };
        if (options.failSendOnce && sendAttempts === 1) {
          this.replyError(req.id, 'INTERNAL_ERROR', '网络超时，未能发送消息');
          return;
        }
        this.reply(req.id, {
          runId: `run-${sendAttempts}`,
          sessionId: params.sessionId,
          deduplicated: false,
        });
      } else if (req.method === 'chat.stop') {
        stopAttempts += 1;
        if (options.failStopOnce && stopAttempts === 1) {
          this.replyError(req.id, 'INTERNAL_ERROR', '停止指令送达失败');
          return;
        }
        this.reply(req.id, { stopped: true });
      } else if (req.method === 'chat.approval.resolve') {
        approvalAttempts += 1;
        const params = req.params as {
          sessionId: string;
          runId: string;
          approvalId: string;
          decision: string;
        };
        if (options.failApprovalOnce && approvalAttempts === 1) {
          this.replyError(req.id, 'INTERNAL_ERROR', '审批网关连接失败');
          return;
        }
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
            toolCallId: 'tc-1',
            approvalId: params.approvalId,
            outcome: params.decision,
          },
          true,
        );
      }
    }

    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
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
          ticket: 'ticket-harden',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const bridge: PlatformBridge = {
    sessionToken: { get: () => null, set: () => {}, clear: () => {} },
    fetch: fakeFetch,
    createWebSocket: () => {
      activeSocket = new InMemoryWs();
      return activeSocket;
    },
    storage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    randomUUID: () => `uuid-${++uuidCounter}`,
  };

  return {
    bridge,
    user,
    bots,
    getSocket: () => activeSocket,
    resolveDeferredCreate: () => {
      const fn = pendingCreateResolve;
      pendingCreateResolve = null;
      fn?.();
    },
    getCounts: () => ({
      createAttempts,
      deleteAttempts,
      sendAttempts,
      stopAttempts,
      approvalAttempts,
    }),
  };
}

let activeClient: BotsClient | null = null;

afterEach(() => {
  activeClient?.dispose();
  activeClient = null;
  document.body.innerHTML = '';
});

function createMountedClient(bridge: PlatformBridge): BotsClient {
  const client = createBotsClient({
    baseUrl: 'http://localhost:3000',
    wsUrl: 'ws://localhost:3000/ws',
    bridge,
  });
  activeClient = client;
  return client;
}

describe('Issue #15 hardening interactions & accessibility', () => {
  it('keeps GroupModal open with user input and error alert on create failure, blocks close while submitting, and closes on success', async () => {
    const channel = createHardeningChannel({
      failCreateGroupOnce: true,
      deferCreateGroup: true,
    });
    const client = createMountedClient(channel.bridge);

    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    await client.initialize();
    await flushPromises();

    await wrapper.get('[data-testid="create-group-btn"]').trigger('click');
    await flushPromises();

    const nameInput = document.body.querySelector<HTMLInputElement>(
      '[data-testid="group-name-input"]',
    );
    expect(nameInput).not.toBeNull();
    nameInput!.value = '核心评审组';
    nameInput!.dispatchEvent(new Event('input'));
    await flushPromises();

    // Submit while deferred: modal stays open, submit disabled, Escape blocked
    document.body
      .querySelector<HTMLButtonElement>('[data-testid="group-submit-btn"]')!
      .click();
    await flushPromises();

    expect(
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="group-submit-btn"]',
      )?.disabled,
    ).toBe(true);
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await flushPromises();
    expect(document.body.querySelector('[data-testid="group-modal"]')).not.toBeNull();

    // Reject first attempt -> modal stays open, input preserved, alert shown
    channel.resolveDeferredCreate();
    await flushPromises();

    expect(document.body.querySelector('[data-testid="group-modal"]')).not.toBeNull();
    expect(
      document.body.querySelector<HTMLInputElement>(
        '[data-testid="group-name-input"]',
      )?.value,
    ).toBe('核心评审组');
    const errorEl = document.body.querySelector(
      '[data-testid="group-modal-error"]',
    );
    expect(errorEl?.getAttribute('role')).toBe('alert');
    expect(errorEl?.textContent).toContain('群组创建服务暂时不可用');

    // Retry submit -> succeeds and closes modal
    document.body
      .querySelector<HTMLButtonElement>('[data-testid="group-submit-btn"]')!
      .click();
    await flushPromises();
    channel.resolveDeferredCreate();
    await flushPromises();

    expect(document.body.querySelector('[data-testid="group-modal"]')).toBeNull();
    expect(channel.getCounts().createAttempts).toBe(2);
    wrapper.unmount();
  });

  it('surfaces sendMessage and stopRun failures with actionable retry banners', async () => {
    const channel = createHardeningChannel({
      failSendOnce: true,
      failStopOnce: true,
    });
    const client = createMountedClient(channel.bridge);

    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    await client.initialize();
    await flushPromises();

    // Send fails first time
    const input = wrapper.get('[data-testid="chat-input"]');
    await input.setValue('帮我检查构建');
    await wrapper.get('[data-testid="chat-send-btn"]').trigger('submit');
    await flushPromises();

    const errorBanner = wrapper.get('[data-testid="chat-error-banner"]');
    expect(errorBanner.attributes('role')).toBe('alert');
    expect(errorBanner.text()).toContain('网络超时，未能发送消息');

    // Click retry -> succeeds and clears banner
    await wrapper.get('[data-testid="chat-error-retry-btn"]').trigger('click');
    await flushPromises();
    expect(channel.getCounts().sendAttempts).toBe(2);
    expect(wrapper.find('[data-testid="chat-error-banner"]').exists()).toBe(false);

    // Emit an active run and fail stopRun once
    channel.getSocket()!.emitEvent(
      'chat.run.started',
      {
        sessionId: 'bot-prime',
        botId: 'bot-prime',
        runId: 'run-active',
        userMessage: {
          id: 'u-stop-1',
          role: 'user',
          content: '帮我检查构建',
          createdAt: new Date().toISOString(),
        },
      },
      true,
    );
    await flushPromises();

    await wrapper.get('[data-testid="chat-stop-btn"]').trigger('click');
    await flushPromises();

    const stopBanner = wrapper.get('[data-testid="chat-error-banner"]');
    expect(stopBanner.attributes('role')).toBe('alert');
    expect(stopBanner.text()).toContain('停止指令送达失败');

    await wrapper.get('[data-testid="chat-error-retry-btn"]').trigger('click');
    await flushPromises();
    expect(channel.getCounts().stopAttempts).toBe(2);
    expect(wrapper.find('[data-testid="chat-error-banner"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('surfaces inline error inside approval card on failure and allows immediate retry', async () => {
    const channel = createHardeningChannel({ failApprovalOnce: true });
    const client = createMountedClient(channel.bridge);

    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    await client.initialize();
    await flushPromises();

    channel.getSocket()!.emitEvent(
      'chat.run.started',
      {
        sessionId: 'bot-prime',
        botId: 'bot-prime',
        runId: 'run-approval',
        userMessage: {
          id: 'u-apr-1',
          role: 'user',
          content: '请帮我跑一下测试',
          createdAt: new Date().toISOString(),
        },
      },
      true,
    );
    channel.getSocket()!.emitEvent(
      'chat.tool.started',
      {
        sessionId: 'bot-prime',
        botId: 'bot-prime',
        runId: 'run-approval',
        toolCallId: 'tc-1',
        toolName: 'run_shell',
        summary: 'Run pnpm test',
        input: { command: 'pnpm test' },
      },
      true,
    );
    channel.getSocket()!.emitEvent(
      'chat.tool.approval.requested',
      {
        sessionId: 'bot-prime',
        runId: 'run-approval',
        toolCallId: 'tc-1',
        approvalId: 'apr-1',
        category: 'shell',
        machineId: 'mac-1',
        machineLabel: 'MacBook Pro',
        toolName: 'shell',
        summary: 'pnpm test',
        input: { command: 'pnpm test' },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      true,
    );
    await flushPromises();

    const allowBtn = wrapper.get('[data-testid="approval-allow-once"]');
    await allowBtn.trigger('click');
    await flushPromises();

    const approvalErr = wrapper.get('[data-testid="execution-approval-error"]');
    expect(approvalErr.attributes('role')).toBe('alert');
    expect(approvalErr.text()).toContain('审批网关连接失败');
    expect((allowBtn.element as HTMLButtonElement).disabled).toBe(false);

    // Retry succeeds and clears inline error
    await allowBtn.trigger('click');
    await flushPromises();
    expect(channel.getCounts().approvalAttempts).toBe(2);
    expect(
      wrapper.find('[data-testid="execution-approval-error"]').exists(),
    ).toBe(false);

    wrapper.unmount();
  });

  it('enforces inert/aria-hidden on hidden sidebars, Escape + focus restoration on overlays, and touch-accessible group edit button', async () => {
    const now = new Date().toISOString();
    const initialGroups: GroupDto[] = [
      {
        id: 'group-1',
        userId: 'user-1',
        name: '产品设计组',
        description: '协作群',
        memberBotIds: ['bot-prime', 'bot-coder'],
        createdAt: now,
        updatedAt: now,
      },
    ];
    const channel = createHardeningChannel({ initialGroups });
    const client = createMountedClient(channel.bridge);

    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    await client.initialize();
    await flushPromises();

    // 1. Mobile drawer is inert & hidden by default
    const mobileDrawer = wrapper.get('[data-testid="mobile-drawer"]');
    expect(mobileDrawer.attributes('inert')).toBeDefined();
    expect(mobileDrawer.attributes('aria-hidden')).toBe('true');

    // Open mobile drawer -> inert removed, Escape closes and restores focus
    const mobileToggle = wrapper.get('[data-testid="mobile-drawer-toggle"]');
    (mobileToggle.element as HTMLButtonElement).focus();
    await mobileToggle.trigger('click');
    await flushPromises();

    expect(mobileDrawer.attributes('inert')).toBeUndefined();
    expect(mobileDrawer.attributes('aria-hidden')).toBeUndefined();

    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await flushPromises();
    expect(mobileDrawer.attributes('data-open')).toBe('false');
    expect(mobileDrawer.attributes('inert')).toBeDefined();
    expect(document.activeElement).toBe(mobileToggle.element);

    // 2. Desktop sidebar collapse sets inert & aria-hidden
    const desktopSidebar = wrapper.get('[data-testid="desktop-sidebar"]');
    expect(desktopSidebar.attributes('inert')).toBeUndefined();
    await wrapper.get('button[aria-label="收起侧边栏"]').trigger('click');
    await flushPromises();
    expect(desktopSidebar.attributes('inert')).toBeDefined();
    expect(desktopSidebar.attributes('aria-hidden')).toBe('true');
    // Re-open sidebar for next checks
    await wrapper.get('button[aria-label="展开侧边栏"]').trigger('click');
    await flushPromises();

    // 3. ProfileDrawer Escape closes and restores focus to trigger
    const profileBtn = wrapper.get('[data-testid="open-profile-drawer-btn"]');
    (profileBtn.element as HTMLButtonElement).focus();
    await profileBtn.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(true);

    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await flushPromises();
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(false);
    expect(document.activeElement).toBe(profileBtn.element);

    // 4. Group edit button is NOT display:none (no 'hidden' class) and opens modal directly; delete requires lightweight confirmation
    const editBtn = wrapper.get('[data-testid="edit-group-btn"]');
    expect(editBtn.classes()).not.toContain('hidden');
    expect(editBtn.classes()).toContain('w-11');
    expect(editBtn.classes()).toContain('h-11');

    (editBtn.element as HTMLButtonElement).focus();
    await editBtn.trigger('click');
    await flushPromises();
    expect(document.body.querySelector('[data-testid="group-modal"]')).not.toBeNull();

    // First click opens lightweight confirmation; second click confirms deletion
    document.body
      .querySelector<HTMLButtonElement>('[data-testid="group-delete-btn"]')!
      .click();
    await flushPromises();
    expect(channel.getCounts().deleteAttempts).toBe(0);
    document.body
      .querySelector<HTMLButtonElement>('[data-testid="group-delete-confirm-btn"]')!
      .click();
    await flushPromises();
    expect(channel.getCounts().deleteAttempts).toBe(1);
    expect(document.body.querySelector('[data-testid="group-modal"]')).toBeNull();

    wrapper.unmount();
  });
});
