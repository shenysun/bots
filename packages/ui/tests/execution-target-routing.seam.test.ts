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
  DesktopHostDto,
  ExecutionTargetStatus,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

function createRoutingUiChannel() {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-1',
    email: 'routing@bots.local',
    displayName: 'Routing Tester',
    createdAt: now,
  };
  const bots: BotDto[] = [
    {
      id: 'bot-auto',
      userId: user.id,
      name: 'Auto Bot',
      description: 'Routes automatically',
      avatar: 'sparkles',
      systemPrompt: 'You are Auto.',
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
    {
      id: 'bot-cloud',
      userId: user.id,
      name: 'Cloud Bot',
      description: 'Always cloud',
      avatar: 'bot',
      systemPrompt: 'You are Cloud.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'cloud_only',
      skillIds: [],
      secretIds: [],
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'bot-desktop',
      userId: user.id,
      name: 'Desktop Bot',
      description: 'Prefers desktop',
      avatar: 'terminal',
      systemPrompt: 'You are Desktop.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'prefer_desktop',
      skillIds: [],
      secretIds: [],
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    },
  ];
  let machines: DesktopHostDto[] = [];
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
          executionTargetStatus: {
            kind: 'cloud_sandbox',
            status: 'uninitialized',
            label: 'Personal Cloud Sandbox',
          },
          cloudSandboxStatus: {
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
        this.reply(req.id, { bots });
      } else if (req.method === 'groups.list') {
        this.reply(req.id, { groups: [] });
      } else if (req.method === 'machines.list') {
        this.reply(req.id, { machines });
      } else if (req.method === 'machines.toggleRemoteUse') {
        const params = req.params as { machineId: string; enabled: boolean };
        machines = machines.map((m) =>
          m.machineId === params.machineId
            ? { ...m, remoteUseEnabled: params.enabled }
            : m,
        );
        const updated = machines.find((m) => m.machineId === params.machineId)!;
        this.emitEvent('machines.updated', { machines });
        this.reply(req.id, { machine: updated });
      } else if (req.method === 'chat.messages.list') {
        this.reply(req.id, {
          sessionId: (req.params as { sessionId: string }).sessionId,
          messages: [] satisfies ChatMessageDto[],
        });
      } else if (req.method === 'chat.subscribe') {
        const params = req.params as { sessionId: string };
        this.reply(req.id, {
          mode: 'snapshot',
          sessionId: params.sessionId,
          runId: null,
          status: null,
        });
      }
    }

    private reply(id: string, data: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({ type: 'res', id, ok: true, data }),
      });
    }

    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  const bridge: PlatformBridge = {
    sessionToken: {
      get: () => 'test-token',
      set: () => undefined,
      clear: () => undefined,
    },
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/healthz')) {
        return new Response(
          JSON.stringify({ ok: true, service: 'bots-server', devLoginEnabled: true }),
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
      return new Response(JSON.stringify({ error: 'unexpected' }), {
        status: 404,
      });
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
    randomUUID: () => crypto.randomUUID(),
  };

  return {
    bridge,
    setMachinesAndBroadcast(next: DesktopHostDto[]) {
      machines = next;
      activeSocket?.emitEvent('machines.updated', { machines: next });
    },
    emitCloudStatus(status: ExecutionTargetStatus) {
      activeSocket?.emitEvent('execution.target.updated', {
        status,
        cloudSandboxStatus: status,
      });
    },
  };
}

describe('Secondary Seam: Per-Bot Execution Target Routing View', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('updates ProfileDrawer execution target per selected Bot and live machine/cloud events', async () => {
    const channel = createRoutingUiChannel();
    const client: BotsClient = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: channel.bridge,
    });
    cleanups.push(() => client.dispose());

    const wrapper = mount(BotsWorkspace, { props: { client } });
    cleanups.push(() => wrapper.unmount());

    await client.initialize();
    await flushPromises();

    async function selectBotByName(name: string): Promise<void> {
      const btn = wrapper
        .findAll('[data-testid="bot-item"]')
        .find((el) => el.text().includes(name));
      if (!btn) {
        throw new Error(`Bot button not found: ${name}`);
      }
      await btn.trigger('click');
      await flushPromises();
    }

    // Open ProfileDrawer
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();

    // 1. Offline: Auto Bot -> Personal Cloud Sandbox (待启动)
    expect(wrapper.get('[data-testid="capability-target-preference"]').text()).toBe(
      '运行环境：自动选择',
    );
    expect(wrapper.get('[data-testid="profile-drawer-execution-target"]').text()).toContain(
      'Personal Cloud Sandbox',
    );
    expect(wrapper.get('[data-testid="profile-drawer-target-status"]').text()).toBe(
      '待启动',
    );

    // 2. Switch to Desktop Bot while offline -> Desktop Host (已离线)
    await selectBotByName('Desktop Bot');
    expect(wrapper.get('[data-testid="capability-target-preference"]').text()).toBe(
      '运行环境：优先桌面',
    );
    expect(wrapper.get('[data-testid="profile-drawer-execution-target"]').text()).toContain(
      'Desktop Host',
    );
    expect(wrapper.get('[data-testid="profile-drawer-target-status"]').text()).toBe(
      '已离线',
    );

    // 3. Desktop host comes online with remoteUseEnabled: true
    const now = new Date().toISOString();
    channel.setMachinesAndBroadcast([
      {
        id: 'host-1',
        machineId: 'mac-1',
        label: 'Alice MacBook',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.2.0',
        remoteUseEnabled: true,
        online: true,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await flushPromises();
    expect(wrapper.get('[data-testid="profile-drawer-execution-target"]').text()).toContain(
      'Alice MacBook',
    );
    expect(wrapper.get('[data-testid="profile-drawer-target-status"]').text()).toBe(
      '已连接',
    );

    // 4. Switch to Auto Bot -> now shows Alice MacBook (已连接)
    await selectBotByName('Auto Bot');
    expect(wrapper.get('[data-testid="profile-drawer-execution-target"]').text()).toContain(
      'Alice MacBook',
    );
    expect(wrapper.get('[data-testid="profile-drawer-target-status"]').text()).toBe(
      '已连接',
    );

    // 5. Cloud sandbox status updates to Ready -> Auto Bot stays on Alice MacBook
    channel.emitCloudStatus({
      kind: 'cloud_sandbox',
      status: 'ready',
      label: 'Personal Cloud Sandbox',
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="profile-drawer-execution-target"]').text()).toContain(
      'Alice MacBook',
    );
    expect(wrapper.get('[data-testid="profile-drawer-target-status"]').text()).toBe(
      '已连接',
    );

    // 6. Switch to Cloud Only Bot -> shows Personal Cloud Sandbox (就绪)
    await selectBotByName('Cloud Bot');
    expect(wrapper.get('[data-testid="capability-target-preference"]').text()).toBe(
      '运行环境：仅云端',
    );
    expect(wrapper.get('[data-testid="profile-drawer-execution-target"]').text()).toContain(
      'Personal Cloud Sandbox',
    );
    expect(wrapper.get('[data-testid="profile-drawer-target-status"]').text()).toBe(
      '就绪',
    );

    // 7. Toggle remoteUse off on Alice MacBook in Account Settings Drawer while on Auto Bot -> falls back to Personal Cloud Sandbox (就绪)
    await selectBotByName('Auto Bot');
    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper
      .get('[data-testid="machine-remote-use-toggle-mac-1"]')
      .trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="profile-drawer-execution-target"]').text()).toContain(
      'Personal Cloud Sandbox',
    );
    expect(wrapper.get('[data-testid="profile-drawer-target-status"]').text()).toBe(
      '就绪',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await flushPromises();
  });
});
