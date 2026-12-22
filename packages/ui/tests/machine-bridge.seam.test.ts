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
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';

function createMachinesUiChannel() {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-1',
    email: 'machines@bots.local',
    displayName: 'Machines Tester',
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
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
  ];
  let machines: DesktopHostDto[] = [
    {
      id: 'host-1',
      machineId: 'mac-studio-1',
      label: 'Mac Studio',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
      remoteUseEnabled: true,
      online: true,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ];
  let toggleErrorMessage: string | null = null;
  let activeSocket: InMemoryWs | null = null;
  const removedMachineIds: string[] = [];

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
        if (toggleErrorMessage) {
          this.replyError(req.id, 'CONFLICT', toggleErrorMessage);
          return;
        }
        const params = req.params as { machineId: string; enabled: boolean };
        machines = machines.map((m) =>
          m.machineId === params.machineId
            ? { ...m, remoteUseEnabled: params.enabled }
            : m,
        );
        const updated = machines.find((m) => m.machineId === params.machineId)!;
        this.emitEvent('machines.updated', { machines });
        this.reply(req.id, { machine: updated });
      } else if (req.method === 'machines.remove') {
        const params = req.params as { machineId: string };
        removedMachineIds.push(params.machineId);
        machines = machines.filter((m) => m.machineId !== params.machineId);
        this.emitEvent('machines.updated', { machines });
        this.reply(req.id, { removed: true, machineId: params.machineId });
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
      }
    }

    private reply(id: string, data: unknown): void {
      this.onmessage?.({
        data: JSON.stringify({ type: 'res', id, ok: true, data }),
      });
    }

    private replyError(id: string, code: string, message: string): void {
      this.onmessage?.({
        data: JSON.stringify({
          type: 'res',
          id,
          ok: false,
          error: { code, message },
        }),
      });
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
    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), {
      status: 404,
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
    randomUUID: () => 'uuid-1',
  };

  return {
    bridge,
    emitMachinesUpdated: (next: DesktopHostDto[]) => {
      machines = next;
      activeSocket?.emitEvent('machines.updated', { machines: next });
    },
    setToggleError: (message: string | null) => {
      toggleErrorMessage = message;
    },
    getRemovedMachineIds: () => [...removedMachineIds],
  };
}

describe('Machine Bridge UI Seam (ProfileDrawer Desktop Machines)', () => {
  const mountedWrappers: Array<{ unmount: () => void }> = [];
  const clients: BotsClient[] = [];

  afterEach(() => {
    for (const w of mountedWrappers) w.unmount();
    mountedWrappers.length = 0;
    for (const c of clients) c.dispose();
    clients.length = 0;
  });

  it('displays Desktop Machines in ProfileDrawer, toggles Allow Remote Use, receives live updates, and removes machine', async () => {
    const channel = createMachinesUiChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
    });
    clients.push(client);

    const wrapper = mount(BotsWorkspace, { props: { client } });
    mountedWrappers.push(wrapper);

    await client.initialize();
    await flushPromises();

    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="machine-label-mac-studio-1"]').text()).toBe(
      'Mac Studio',
    );
    const toggle = wrapper.get(
      '[data-testid="machine-remote-use-toggle-mac-studio-1"]',
    );
    expect(toggle.attributes('aria-checked')).toBe('true');

    // Online machine remove button is enabled and prompts for confirmation (cancel aborts)
    const removeBtn = wrapper.get('[data-testid="machine-remove-mac-studio-1"]');
    expect(removeBtn.attributes('disabled')).toBeUndefined();
    await removeBtn.trigger('click');
    await flushPromises();
    expect(
      wrapper.find('[data-testid="machine-remove-confirm-bar-mac-studio-1"]').exists(),
    ).toBe(true);
    expect(channel.getRemovedMachineIds()).toEqual([]);

    await wrapper
      .get('[data-testid="machine-remove-cancel-mac-studio-1"]')
      .trigger('click');
    await flushPromises();
    expect(
      wrapper.find('[data-testid="machine-remove-confirm-bar-mac-studio-1"]').exists(),
    ).toBe(false);
    expect(channel.getRemovedMachineIds()).toEqual([]);

    // Toggle failure surfaces inline error in ProfileDrawer
    channel.setToggleError('Remote use toggle temporarily rejected');
    await toggle.trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="profile-drawer-machines-error"]').text(),
    ).toContain('Remote use toggle temporarily rejected');
    channel.setToggleError(null);

    // Toggle off via UI succeeds and clears error
    await toggle.trigger('click');
    await flushPromises();
    expect(toggle.attributes('aria-checked')).toBe('false');
    expect(
      wrapper.find('[data-testid="profile-drawer-machines-error"]').exists(),
    ).toBe(false);

    // Receive live machines.updated event from server (offline)
    const now = new Date().toISOString();
    channel.emitMachinesUpdated([
      {
        id: 'host-1',
        machineId: 'mac-studio-1',
        label: 'Mac Studio',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
        remoteUseEnabled: true,
        online: false,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await flushPromises();
    expect(toggle.attributes('aria-checked')).toBe('true');
    expect(wrapper.get('[data-testid="machine-card-mac-studio-1"]').text()).toContain(
      '离线',
    );
    expect(removeBtn.attributes('disabled')).toBeUndefined();

    // Remove offline machine
    await removeBtn.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="machine-card-mac-studio-1"]').exists()).toBe(
      false,
    );
    expect(
      wrapper.get('[data-testid="profile-drawer-machines-empty"]').text(),
    ).toContain('暂未绑定桌面宿主设备');
  });

  it('removes an online Desktop Host remotely after lightweight confirmation', async () => {
    const channel = createMachinesUiChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
    });
    clients.push(client);

    const wrapper = mount(BotsWorkspace, { props: { client } });
    mountedWrappers.push(wrapper);

    await client.initialize();
    await flushPromises();

    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();

    const removeBtn = wrapper.get('[data-testid="machine-remove-mac-studio-1"]');
    expect(removeBtn.attributes('disabled')).toBeUndefined();

    await removeBtn.trigger('click');
    await flushPromises();
    expect(
      wrapper.find('[data-testid="machine-remove-confirm-bar-mac-studio-1"]').exists(),
    ).toBe(true);
    expect(channel.getRemovedMachineIds()).toEqual([]);

    await wrapper
      .get('[data-testid="machine-remove-confirm-mac-studio-1"]')
      .trigger('click');
    await flushPromises();

    expect(channel.getRemovedMachineIds()).toEqual(['mac-studio-1']);
    expect(wrapper.find('[data-testid="machine-card-mac-studio-1"]').exists()).toBe(
      false,
    );
    expect(
      wrapper.get('[data-testid="profile-drawer-machines-empty"]').text(),
    ).toContain('暂未绑定桌面宿主设备');
  });
});
