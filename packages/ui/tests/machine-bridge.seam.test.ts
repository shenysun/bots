import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  DesktopHostMode,
  UserDto,
  WsReqFrame,
} from '@bots/protocol';
import {
  AuthView,
  BotsWorkspace,
  DESKTOP_HOST_MODE_KEY,
  type DesktopHostModeControl,
} from '../src/index.js';

function createMachinesUiChannel(options?: {
  authenticated?: boolean;
  onAuthRequest?: (path: string) => void;
}) {
  const isAuthenticated = options?.authenticated ?? true;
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
      secretIds: [],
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
      if (!isAuthenticated) {
        return new Response(
          JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Not signed in' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ user }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (
      url.endsWith('/api/auth/login') ||
      url.endsWith('/api/auth/register') ||
      url.endsWith('/api/auth/dev-login')
    ) {
      options?.onAuthRequest?.(new URL(url).pathname);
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

function createDeferredHostModeControl(
  initialMode: DesktopHostMode = 'desktop_host',
) {
  const mode = ref<DesktopHostMode>(initialMode);
  const busy = ref(false);
  const error = ref<string | null>(null);
  let resolvePending: (() => void) | null = null;
  let rejectNext: string | null = null;

  const setMode = vi.fn(async (next: DesktopHostMode) => {
    error.value = null;
    busy.value = true;
    await new Promise<void>((resolve) => {
      resolvePending = resolve;
    });
    if (rejectNext) {
      const message = rejectNext;
      rejectNext = null;
      error.value = message;
      busy.value = false;
      return;
    }
    mode.value = next;
    busy.value = false;
  });

  const control: DesktopHostModeControl = { mode, busy, error, setMode };
  return {
    control,
    setMode,
    resolveNext: () => resolvePending?.(),
    failNext: (message: string) => {
      rejectNext = message;
      resolvePending?.();
    },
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

  it('omits Desktop host-mode controls in Web sign-in and Account Settings when desktopHostMode is not provided', async () => {
    const unauthChannel = createMachinesUiChannel({ authenticated: false });
    const unauthClient = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: unauthChannel.bridge,
    });
    clients.push(unauthClient);

    const authWrapper = mount(BotsWorkspace, { props: { client: unauthClient } });
    mountedWrappers.push(authWrapper);

    await unauthClient.initialize();
    await flushPromises();

    expect(authWrapper.find('[data-testid="auth-remote-only-card"]').exists()).toBe(false);
    expect(authWrapper.find('[data-testid="auth-remote-only-toggle"]').exists()).toBe(false);
    await authWrapper.get('[data-testid="mode-register-btn"]').trigger('click');
    await flushPromises();
    expect(authWrapper.find('[data-testid="auth-remote-only-toggle"]').exists()).toBe(false);

    const authedChannel = createMachinesUiChannel({ authenticated: true });
    const authedClient = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: authedChannel.bridge,
    });
    clients.push(authedClient);

    const authedWrapper = mount(BotsWorkspace, { props: { client: authedClient } });
    mountedWrappers.push(authedWrapper);

    await authedClient.initialize();
    await flushPromises();

    await authedWrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();
    expect(authedWrapper.find('[data-testid="settings-host-mode-card"]').exists()).toBe(false);
    expect(authedWrapper.find('[data-testid="settings-host-mode-toggle"]').exists()).toBe(false);
  });

  it('renders Desktop sign-in Remote-Only toggle in login & register modes, blocks auth while busy, and surfaces/clears inline errors', async () => {
    const authRequests: string[] = [];
    const channel = createMachinesUiChannel({
      authenticated: false,
      onAuthRequest: (path) => authRequests.push(path),
    });
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
    });
    clients.push(client);

    const hostMode = createDeferredHostModeControl();
    const wrapper = mount(BotsWorkspace, {
      props: { client, desktopHostMode: hostMode.control },
    });
    mountedWrappers.push(wrapper);

    await client.initialize();
    await flushPromises();

    const card = wrapper.get('[data-testid="auth-remote-only-card"]');
    expect(card.text()).toContain('仅远程控制（不将本机注册为桌面宿主）');
    const toggle = wrapper.get('[data-testid="auth-remote-only-toggle"]');
    expect(toggle.attributes('aria-checked')).toBe('false');

    // Toggle visible in register mode too
    await wrapper.get('[data-testid="mode-register-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="auth-remote-only-toggle"]').exists()).toBe(true);
    await wrapper.get('[data-testid="mode-login-btn"]').trigger('click');
    await flushPromises();

    // Start toggling to remote_only -> busy disables submit + dev login and blocks form submit
    await wrapper.get('[data-testid="email-input"]').setValue('user@bots.local');
    await wrapper.get('[data-testid="password-input"]').setValue('password123');
    await toggle.trigger('click');
    await flushPromises();

    expect(hostMode.setMode).toHaveBeenCalledWith('remote_only');
    expect(toggle.attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="auth-submit-btn"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="dev-login-btn"]').attributes('disabled')).toBeDefined();

    await wrapper.get('form').trigger('submit');
    await wrapper.get('[data-testid="dev-login-btn"]').trigger('click');
    await flushPromises();
    expect(authRequests).toEqual([]);

    // Failing mode change surfaces error in auth-error banner
    hostMode.failNext('保存运行模式失败');
    await flushPromises();
    expect(wrapper.get('[data-testid="auth-error"]').text()).toContain('保存运行模式失败');
    expect(toggle.attributes('aria-checked')).toBe('false');

    // Next toggle clears previous error immediately and commits remote_only
    await toggle.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="auth-error"]').exists()).toBe(false);
    hostMode.resolveNext();
    await flushPromises();

    expect(toggle.attributes('aria-checked')).toBe('true');
    expect(wrapper.get('[data-testid="auth-submit-btn"]').attributes('disabled')).toBeUndefined();
    expect(wrapper.get('[data-testid="dev-login-btn"]').attributes('disabled')).toBeUndefined();
  });

  it('renders 本机运行模式 card above 桌面宿主设备 in AccountSettingsDrawer with badge, toggle, busy/error states, and remote_only offline note', async () => {
    const channel = createMachinesUiChannel({ authenticated: true });
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: channel.bridge,
    });
    clients.push(client);

    const hostMode = createDeferredHostModeControl();
    const wrapper = mount(BotsWorkspace, {
      props: {
        client,
        desktopHostMode: hostMode.control,
      },
    });
    mountedWrappers.push(wrapper);

    await client.initialize();
    await flushPromises();

    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();

    const hostModeCard = wrapper.get('[data-testid="settings-host-mode-card"]');
    const machinesSection = wrapper.get('[data-testid="profile-drawer-machines"]');
    expect(
      hostModeCard.element.compareDocumentPosition(machinesSection.element) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(hostModeCard.text()).toContain('本机运行模式');
    expect(wrapper.get('[data-testid="settings-host-mode-badge"]').text()).toContain('桌面宿主');
    const toggle = wrapper.get('[data-testid="settings-host-mode-toggle"]');
    expect(toggle.attributes('aria-checked')).toBe('false');
    expect(wrapper.find('[data-testid="settings-host-mode-offline-note"]').exists()).toBe(false);

    // Toggle to remote_only -> busy state & error handling
    await toggle.trigger('click');
    await flushPromises();
    expect(hostMode.setMode).toHaveBeenCalledWith('remote_only');
    expect(toggle.attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-testid="settings-host-mode-busy"]').exists()).toBe(true);

    hostMode.failNext('无法写入本机配置');
    await flushPromises();
    expect(wrapper.get('[data-testid="settings-host-mode-error"]').text()).toContain(
      '无法写入本机配置',
    );
    expect(toggle.attributes('aria-checked')).toBe('false');

    // Retry succeeds -> clears error, updates badge & shows offline removal note
    await toggle.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="settings-host-mode-error"]').exists()).toBe(false);
    hostMode.resolveNext();
    await flushPromises();

    expect(toggle.attributes('aria-checked')).toBe('true');
    expect(wrapper.get('[data-testid="settings-host-mode-badge"]').text()).toContain(
      '仅远程模式',
    );
    expect(wrapper.get('[data-testid="settings-host-mode-offline-note"]').text()).toContain(
      '离线',
    );

    // Toggle back to desktop_host
    await toggle.trigger('click');
    await flushPromises();
    expect(hostMode.setMode).toHaveBeenLastCalledWith('desktop_host');
    hostMode.resolveNext();
    await flushPromises();

    expect(toggle.attributes('aria-checked')).toBe('false');
    expect(wrapper.get('[data-testid="settings-host-mode-badge"]').text()).toContain('桌面宿主');
    expect(wrapper.find('[data-testid="settings-host-mode-offline-note"]').exists()).toBe(false);
  });

  it('disables auth-remote-only-toggle while auth isLoading is true and does not call setMode', async () => {
    const setMode = vi.fn(async () => undefined);
    const desktopHostMode: DesktopHostModeControl = {
      mode: ref<DesktopHostMode>('desktop_host'),
      busy: ref(false),
      error: ref<string | null>(null),
      setMode,
    };

    const wrapper = mount(AuthView, {
      props: { isLoading: true, error: null, devLoginEnabled: false },
      global: { provide: { [DESKTOP_HOST_MODE_KEY as symbol]: desktopHostMode } },
    });
    mountedWrappers.push(wrapper);

    const toggle = wrapper.get('[data-testid="auth-remote-only-toggle"]');
    expect(toggle.attributes('disabled')).toBeDefined();
    await toggle.trigger('click');
    await flushPromises();
    expect(setMode).not.toHaveBeenCalled();
  });

  it('prefers props.error over stale desktopHostMode.error while still showing desktopHostMode.error when props.error is null', async () => {
    const desktopHostMode: DesktopHostModeControl = {
      mode: ref<DesktopHostMode>('desktop_host'),
      busy: ref(false),
      error: ref<string | null>('保存运行模式失败'),
      setMode: vi.fn(async () => undefined),
    };

    const wrapper = mount(AuthView, {
      props: { isLoading: false, error: null, devLoginEnabled: false },
      global: { provide: { [DESKTOP_HOST_MODE_KEY as symbol]: desktopHostMode } },
    });
    mountedWrappers.push(wrapper);

    expect(wrapper.get('[data-testid="auth-error"]').text()).toContain('保存运行模式失败');

    await wrapper.setProps({ error: '邮箱或密码错误' });
    await flushPromises();
    expect(wrapper.get('[data-testid="auth-error"]').text()).toContain('邮箱或密码错误');
  });
});
