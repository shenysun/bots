import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick } from 'vue';
import {
  createBotsClient,
  type BotsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
  WS_READY_STATE,
} from '@bots/client-core';
import type {
  BotDto,
  DigestSendNowResult,
  DigestSettingsDto,
  DigestSettingsUpdateParams,
  ExternalChannelDto,
  RoutineDigestDto,
  UserDto,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import DigestSettingsPanel from '../src/components/DigestSettingsPanel.vue';
import {
  resolveDigestFormTimezone,
  useDigestActions,
} from '../src/composables/useDigestActions.js';
import { listEligibleDigestDmBindings } from '../src/utils/digestFormat.js';
import { createTestClientState } from './support/test-client-state.js';

const NOW_ISO = '2026-12-23T12:00:00.000Z';

function makeSettings(
  overrides: Partial<DigestSettingsDto> = {},
): DigestSettingsDto {
  return {
    enabled: false,
    schedulerEnabled: true,
    deliveryTimeLocal: '08:00',
    timezone: 'UTC',
    lookbackHours: 24,
    skipIfEmpty: true,
    channelBindingId: null,
    nextDeliveryAt: null,
    lastDeliveredAt: null,
    lastError: null,
    ...overrides,
  };
}

function makeDigest(overrides: Partial<RoutineDigestDto> = {}): RoutineDigestDto {
  return {
    windowStart: '2026-12-22T12:00:00.000Z',
    windowEnd: NOW_ISO,
    windowHours: 24,
    generatedAt: NOW_ISO,
    counts: { total: 1, succeeded: 1, failed: 0, skippedBusy: 0, rateLimited: 0, missed: 0, aborted: 0, targetMissing: 0, budgetStopped: 0, running: 0, openAttention: 0 },
    highlights: [],
    failures: [],
    truncated: false,
    ...overrides,
  };
}

describe('useDigestActions seam', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('prefills timezone via detectClientTimezone for null or untouched defaults while preserving saved timezones', () => {
    expect(resolveDigestFormTimezone(null, 'Asia/Shanghai')).toBe('Asia/Shanghai');
    expect(resolveDigestFormTimezone(null, null)).toBe('UTC');
    expect(resolveDigestFormTimezone(makeSettings(), 'Asia/Shanghai')).toBe('Asia/Shanghai');
    expect(resolveDigestFormTimezone(makeSettings({ timezone: 'America/New_York' }), 'Asia/Shanghai')).toBe('America/New_York');
    expect(resolveDigestFormTimezone(makeSettings({ timezone: 'UTC', channelBindingId: 'bind-dm-1' }), 'Asia/Shanghai')).toBe('UTC');
    expect(resolveDigestFormTimezone(makeSettings({ timezone: 'UTC', deliveryTimeLocal: '09:15' }), 'Asia/Shanghai')).toBe('UTC');
    expect(resolveDigestFormTimezone(makeSettings({ timezone: 'UTC', lookbackHours: 12 }), 'Asia/Shanghai')).toBe('UTC');
    expect(resolveDigestFormTimezone(makeSettings({ timezone: 'UTC', skipIfEmpty: false }), 'Asia/Shanghai')).toBe('UTC');
  });

  it('guards concurrent digest.sendNow calls via isSendingDigest and exposes delivered / error feedback', async () => {
    let resolveSend!: (value: DigestSendNowResult) => void;
    const sendCalls: Array<{ windowHours?: number } | undefined> = [];
    const updateCalls: DigestSettingsUpdateParams[] = [];

    const fakeClient = {
      refreshDigest: vi.fn(async () => makeDigest()),
      refreshDigestSettings: vi.fn(async () => makeSettings()),
      updateDigestSettings: vi.fn(async (params: DigestSettingsUpdateParams) => {
        updateCalls.push(params);
        return makeSettings({
          ...params,
          channelBindingId: params.channelBindingId ?? null,
        });
      }),
      sendDigestNow: vi.fn((params?: { windowHours?: number }) => {
        sendCalls.push(params);
        return new Promise<DigestSendNowResult>((resolve) => {
          resolveSend = resolve;
        });
      }),
    } as unknown as BotsClient;

    let api!: ReturnType<typeof useDigestActions>;
    const Harness = defineComponent({
      setup() {
        api = useDigestActions(() => fakeClient);
        return () => null;
      },
    });
    const wrapper = mount(Harness);

    // Save settings succeeds and sets feedback
    const ok = await api.handleUpdateDigestSettings({
      enabled: true,
      deliveryTimeLocal: '07:30',
      timezone: 'Asia/Shanghai',
      lookbackHours: 24,
      skipIfEmpty: false,
      channelBindingId: 'bind-dm-1',
    });
    expect(ok).toBe(true);
    expect(updateCalls).toHaveLength(1);
    expect(api.digestUi.value.settingsError).toBeNull();
    expect(api.digestUi.value.settingsFeedback).toBeTruthy();

    // Concurrent sendNow calls are collapsed by isSendingDigest
    const firstSend = api.handleSendDigestNow(24);
    expect(api.digestUi.value.isSendingDigest).toBe(true);
    const secondSend = api.handleSendDigestNow(24);
    expect(sendCalls).toEqual([{ windowHours: 24 }]);

    resolveSend({
      delivered: true,
      deliveredAt: NOW_ISO,
      digest: makeDigest(),
      settings: makeSettings({
        channelBindingId: 'bind-dm-1',
        lastDeliveredAt: NOW_ISO,
      }),
    });
    await Promise.all([firstSend, secondSend]);
    await flushPromises();

    expect(api.digestUi.value.isSendingDigest).toBe(false);
    expect(api.digestUi.value.sendError).toBeNull();
    expect(api.digestUi.value.sendFeedback).toBeTruthy();

    // Delivered: false surfaces truthful error
    fakeClient.sendDigestNow = vi.fn(async () => ({
      delivered: false as const,
      error: 'Telegram chat unavailable',
      digest: makeDigest(),
      settings: makeSettings({
        channelBindingId: 'bind-dm-1',
        lastError: 'Telegram chat unavailable',
      }),
    }));
    await api.handleSendDigestNow(12);
    expect(api.digestUi.value.isSendingDigest).toBe(false);
    expect(api.digestUi.value.sendFeedback).toBeNull();
    expect(api.digestUi.value.sendError).toBe('Telegram chat unavailable');

    wrapper.unmount();
  });
});

function makeChannel(
  overrides: Partial<ExternalChannelDto> & { id: string; name: string },
): ExternalChannelDto {
  return {
    userId: 'user-1',
    provider: 'telegram',
    credentialHint: '***1234',
    enabled: true,
    status: 'connected',
    lastError: null,
    bindings: [],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeSampleChannels(): ExternalChannelDto[] {
  return [
    makeChannel({
      id: 'ch-enabled',
      name: 'Personal TG',
      enabled: true,
      bindings: [
        {
          id: 'bind-dm-ok',
          channelId: 'ch-enabled',
          userId: 'user-1',
          externalChatId: '1001',
          externalChatType: 'dm',
          externalChatTitle: 'Alice DM',
          ownerExternalUserId: '1001',
          targetType: 'bot',
          targetId: 'bot-prime',
          notifyProactive: false, inboundOnly: false, preferredMachineId: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
        {
          id: 'bind-group-excluded',
          channelId: 'ch-enabled',
          userId: 'user-1',
          externalChatId: '-2002',
          externalChatType: 'group',
          externalChatTitle: 'Team Group',
          ownerExternalUserId: '1001',
          targetType: 'group',
          targetId: 'grp-eng',
          notifyProactive: true, inboundOnly: false, preferredMachineId: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    }),
    makeChannel({
      id: 'ch-disabled',
      name: 'Paused TG',
      enabled: false,
      bindings: [
        {
          id: 'bind-dm-disabled',
          channelId: 'ch-disabled',
          userId: 'user-1',
          externalChatId: '3003',
          externalChatType: 'dm',
          externalChatTitle: 'Paused DM',
          ownerExternalUserId: '3003',
          targetType: 'bot',
          targetId: 'bot-prime',
          notifyProactive: true, inboundOnly: false, preferredMachineId: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    }),
  ];
}

describe('DigestSettingsPanel UI seam', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('expands collapsible panel, excludes group/disabled bindings, prefills detectClientTimezone, and emits save payload', async () => {
    const origDtf = Intl.DateTimeFormat;
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(((...args: unknown[]) => {
      const real = new origDtf(
        ...(args as ConstructorParameters<typeof Intl.DateTimeFormat>),
      );
      return {
        ...real,
        format: real.format.bind(real),
        resolvedOptions: () => ({
          ...real.resolvedOptions(),
          timeZone: 'Asia/Tokyo',
        }),
      };
    }) as typeof Intl.DateTimeFormat);

    const wrapper = mount(DigestSettingsPanel, {
      props: {
        settings: makeSettings(),
        channels: makeSampleChannels(),
        windowHours: 24,
      },
    });

    // Collapsed by default, expands on toggle click
    expect(wrapper.find('[data-testid="digest-settings-body"]').exists()).toBe(false);
    await wrapper.get('[data-testid="digest-settings-toggle"]').trigger('click');
    expect(wrapper.find('[data-testid="digest-settings-body"]').exists()).toBe(true);

    // Timezone input prefilled from detectClientTimezone()
    const tzInput = wrapper.get('[data-testid="digest-timezone-input"]');
    expect((tzInput.element as HTMLInputElement).value).toBe('Asia/Tokyo');

    // Dropdown only exposes enabled DM bindings (group binding excluded, disabled channel excluded)
    const optionValues = wrapper
      .findAll('[data-testid="digest-binding-select"] option')
      .map((opt) => (opt.element as HTMLOptionElement).value);
    expect(optionValues).toEqual(['', 'bind-dm-ok']);
    const selectText = wrapper.get('[data-testid="digest-binding-select"]').text();
    expect(selectText).not.toContain('Team Group');
    expect(selectText).not.toContain('Paused DM');

    // Configure fields and submit
    await wrapper.get('[data-testid="digest-binding-select"]').setValue('bind-dm-ok');
    await wrapper.get('[data-testid="digest-enabled-switch"]').trigger('click');
    await wrapper.get('[data-testid="digest-time-input"]').setValue('07:45');
    await wrapper.get('[data-testid="digest-skip-empty-switch"]').trigger('click');
    await wrapper.get('[data-testid="digest-save-btn"]').trigger('click');

    expect(wrapper.emitted('save')).toEqual([
      [
        {
          enabled: true,
          deliveryTimeLocal: '07:45',
          timezone: 'Asia/Tokyo',
          lookbackHours: 24,
          skipIfEmpty: false,
          channelBindingId: 'bind-dm-ok',
        },
      ],
    ]);
  });

  it('preserves explicitly saved UTC timezone when non-scheduled preferences differ from defaults', () => {
    const wrapper = mount(DigestSettingsPanel, {
      props: {
        settings: makeSettings({
          enabled: false,
          channelBindingId: null,
          timezone: 'UTC',
          deliveryTimeLocal: '09:15',
          lookbackHours: 12,
          skipIfEmpty: false,
        }),
        channels: makeSampleChannels(),
        defaultTimezone: 'Asia/Tokyo',
        defaultExpanded: true,
      },
    });
    const tzInput = wrapper.get('[data-testid="digest-timezone-input"]');
    expect((tzInput.element as HTMLInputElement).value).toBe('UTC');
  });

  it('shows server-disabled notice and disables enable switch when schedulerEnabled is false', async () => {
    const wrapper = mount(DigestSettingsPanel, {
      props: {
        settings: makeSettings({
          schedulerEnabled: false,
          channelBindingId: 'bind-dm-ok',
        }),
        channels: makeSampleChannels(),
        defaultExpanded: true,
      },
    });

    expect(
      wrapper.find('[data-testid="digest-scheduler-disabled-notice"]').exists(),
    ).toBe(true);
    const enableSwitch = wrapper.get('[data-testid="digest-enabled-switch"]');
    expect((enableSwitch.element as HTMLButtonElement).disabled).toBe(true);
    await enableSwitch.trigger('click');
    expect(enableSwitch.attributes('aria-checked')).toBe('false');
  });

  it('shows clear hints when no DM binding exists or saved binding channel is disabled, and disables Send Now', () => {
    const groupOnlyChannels = [
      makeChannel({
        id: 'ch-grp',
        name: 'Group Only TG',
        enabled: true,
        bindings: [
          {
            id: 'bind-grp-only',
            channelId: 'ch-grp',
            userId: 'user-1',
            externalChatId: '-999',
            externalChatType: 'group',
            externalChatTitle: 'Ops Group',
            ownerExternalUserId: '1001',
            targetType: 'group',
            targetId: 'grp-eng',
            notifyProactive: true, inboundOnly: false, preferredMachineId: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      }),
    ];

    const noDmWrapper = mount(DigestSettingsPanel, {
      props: {
        settings: makeSettings(),
        channels: groupOnlyChannels,
        defaultExpanded: true,
      },
    });
    expect(noDmWrapper.find('[data-testid="digest-no-dm-hint"]').exists()).toBe(true);
    expect(
      (noDmWrapper.get('[data-testid="digest-send-now-btn"]').element as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    const disabledSavedWrapper = mount(DigestSettingsPanel, {
      props: {
        settings: makeSettings({ channelBindingId: 'bind-dm-disabled' }),
        channels: makeSampleChannels(),
        defaultExpanded: true,
      },
    });
    expect(
      disabledSavedWrapper.find('[data-testid="digest-binding-disabled-hint"]').exists(),
    ).toBe(true);
    expect(
      (
        disabledSavedWrapper.get('[data-testid="digest-send-now-btn"]')
          .element as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it('excludes inbound-only DM bindings, warns on a saved one, disables Send Now and blocks enabling while keeping the reference', async () => {
    const tg = makeSampleChannels()[0]!;
    const channels = [{ ...tg, bindings: tg.bindings.map((b) => ({ ...b, inboundOnly: true })) }];
    expect(listEligibleDigestDmBindings(channels)).toEqual([]);
    const props = { settings: makeSettings({ channelBindingId: 'bind-dm-ok' }), channels, defaultExpanded: true };
    const wrapper = mount(DigestSettingsPanel, { props });
    expect(wrapper.find('[data-testid="digest-binding-inbound-only-hint"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('（只读入站）');
    expect((wrapper.get('[data-testid="digest-send-now-btn"]').element as HTMLButtonElement).disabled).toBe(true);
    await wrapper.get('[data-testid="digest-save-btn"]').trigger('click');
    expect(wrapper.emitted('save')?.[0]?.[0]).not.toHaveProperty('channelBindingId');
  });

  it('renders lastDeliveredAt, lastError alert banner, and Send Now in-flight disable + feedback', async () => {
    const wrapper = mount(DigestSettingsPanel, {
      props: {
        settings: makeSettings({
          enabled: true,
          channelBindingId: 'bind-dm-ok',
          timezone: 'Asia/Shanghai',
          lastDeliveredAt: '2026-12-23T00:00:00.000Z',
          lastError: 'Telegram HTTP 403: bot was blocked by the user',
        }),
        channels: makeSampleChannels(),
        windowHours: 12,
        defaultExpanded: true,
      },
    });

    expect(wrapper.find('[data-testid="digest-last-delivered"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="digest-last-error"]').text()).toContain(
      'Telegram HTTP 403',
    );

    const sendBtn = wrapper.get('[data-testid="digest-send-now-btn"]');
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(false);
    await sendBtn.trigger('click');
    expect(wrapper.emitted('sendNow')).toEqual([[12]]);

    // In-flight disables Send Now
    await wrapper.setProps({ sendingNow: true });
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(sendBtn.text()).toContain('发送中');

    // Delivered feedback
    await wrapper.setProps({
      sendingNow: false,
      sendFeedback: '摘要已发送到私聊',
      sendError: null,
    });
    expect(wrapper.get('[data-testid="digest-send-feedback"]').text()).toContain(
      '摘要已发送到私聊',
    );

    // Send error feedback
    await wrapper.setProps({
      sendFeedback: null,
      sendError: '请稍后再试（冷却中）',
    });
    expect(wrapper.get('[data-testid="digest-send-error"]').text()).toContain(
      '请稍后再试',
    );
  });
});

const USER: UserDto = {
  id: 'user-1',
  email: 'dev@bots.local',
  displayName: 'Dev User',
  createdAt: NOW_ISO,
};

const PRIME_BOT: BotDto = {
  id: 'bot-prime',
  userId: 'user-1',
  name: 'Prime',
  description: 'Default personal Bot',
  avatar: 'sparkles',
  systemPrompt: 'Helpful assistant.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto',
  skillIds: [],
  secretIds: [],
  isDefault: true,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

describe('AppShell & BotsWorkspace Digest Settings Wiring Seam', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('mounts DigestSettingsPanel in AppShell Digest tab and forwards updateDigestSettings and sendDigestNow', async () => {
    const state = createTestClientState({
      user: USER,
      bots: [PRIME_BOT],
      selectedSessionId: PRIME_BOT.id,
      channels: makeSampleChannels(),
      routineDigest: makeDigest(),
      digestSettings: makeSettings({
        enabled: true,
        channelBindingId: 'bind-dm-ok',
        timezone: 'Asia/Shanghai',
      }),
    });

    const wrapper = mount(AppShell, {
      props: {
        state,
        digestUi: {
          windowHours: 24,
          loading: false,
          error: null,
          isSendingDigest: false,
        },
      },
      attachTo: document.body,
    });

    await wrapper.get('[data-testid="topbar-activity-btn"]').trigger('click');
    await nextTick();
    await wrapper.get('[data-testid="activity-tab-digest"]').trigger('click');
    await nextTick();

    await wrapper.get('[data-testid="digest-settings-toggle"]').trigger('click');
    await wrapper.get('[data-testid="digest-time-input"]').setValue('09:15');
    await wrapper.get('[data-testid="digest-save-btn"]').trigger('click');

    expect(wrapper.emitted('updateDigestSettings')).toEqual([
      [
        {
          enabled: true,
          deliveryTimeLocal: '09:15',
          timezone: 'Asia/Shanghai',
          lookbackHours: 24,
          skipIfEmpty: true,
          channelBindingId: 'bind-dm-ok',
        },
      ],
    ]);

    await wrapper.get('[data-testid="digest-send-now-btn"]').trigger('click');
    expect(wrapper.emitted('sendDigestNow')).toEqual([[24]]);

    await wrapper.setProps({
      digestUi: {
        windowHours: 24,
        loading: false,
        error: null,
        isSendingDigest: true,
      },
    });
    expect(
      (
        wrapper.get('[data-testid="digest-send-now-btn"]')
          .element as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    wrapper.unmount();
  });

  it('saves digest settings and sends digest now with in-flight guard and feedback through BotsWorkspace', async () => {
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    let currentSettings: DigestSettingsDto = makeSettings({
      timezone: 'Asia/Shanghai',
    });
    const pendingSend: {
      deliver: ((res: DigestSendNowResult) => void) | null;
    } = { deliver: null };
    let uuidSeq = 0;

    const jsonRes = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const bridge: PlatformBridge = {
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/healthz')) {
          return jsonRes({
            status: 'ok',
            service: 'bots-server',
            time: NOW_ISO,
            devLoginEnabled: true,
          });
        }
        if (url.endsWith('/api/auth/me')) return jsonRes({ user: USER });
        if (url.endsWith('/api/auth/ws-ticket')) {
          return jsonRes({
            ticket: 't-digest-settings',
            expiresAt: '2026-12-23T13:00:00.000Z',
          });
        }
        return jsonRes({ ok: true });
      },
      createWebSocket: () => {
        const sock: Omit<WebSocketLike, 'readyState'> & {
          readyState: number;
          deliver: (frame: unknown) => void;
        } = {
          readyState: WS_READY_STATE.CONNECTING,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          deliver(frame) {
            this.onmessage?.({
              data: JSON.stringify(frame),
            } as WebSocketMessageEventLike);
          },
          send(data: string) {
            const req = JSON.parse(data) as {
              type: string;
              id: string;
              method: string;
              params?: unknown;
            };
            if (req.type !== 'req') return;
            rpcCalls.push({ method: req.method, params: req.params });
            const ok = (payload: unknown) =>
              queueMicrotask(() =>
                sock.deliver({ type: 'res', id: req.id, ok: true, data: payload }),
              );
            switch (req.method) {
              case 'bots.list':
                return ok({ bots: [PRIME_BOT] });
              case 'groups.list':
                return ok({ groups: [] });
              case 'machines.list':
                return ok({ machines: [] });
              case 'channels.list':
                return ok({ channels: makeSampleChannels() });
              case 'connectors.list':
                return ok({ connectors: [] });
              case 'routines.list':
                return ok({ routines: [] });
              case 'memories.list':
                return ok({ memories: [] });
              case 'artifacts.list':
                return ok({ artifacts: [] });
              case 'skills.list':
                return ok({ skills: [] });
              case 'chat.history':
                return ok({ messages: [] });
              case 'attention.list':
                return ok({ items: [] });
              case 'activity.list':
                return ok({ items: [] });
              case 'push.status':
                return ok({
                  configured: false,
                  vapidPublicKey: null,
                  subscribed: false,
                  subscriptionCount: 0,
                });
              case 'activity.digest':
                return ok(makeDigest());
              case 'digest.settings.get':
                return ok(currentSettings);
              case 'digest.settings.update': {
                const patch = req.params as DigestSettingsUpdateParams;
                currentSettings = {
                  ...currentSettings,
                  ...patch,
                  channelBindingId:
                    patch.channelBindingId !== undefined
                      ? patch.channelBindingId
                      : currentSettings.channelBindingId,
                };
                return ok(currentSettings);
              }
              case 'digest.sendNow': {
                pendingSend.deliver = (result) => {
                  currentSettings = result.settings;
                  sock.deliver({ type: 'res', id: req.id, ok: true, data: result });
                };
                return;
              }
              default:
                return ok({});
            }
          },
          close(code = 1000, reason = '') {
            this.readyState = WS_READY_STATE.CLOSED;
            this.onclose?.({ code, reason } as WebSocketCloseEventLike);
          },
        };
        queueMicrotask(() => {
          sock.readyState = WS_READY_STATE.OPEN;
          sock.onopen?.({} as WebSocketMessageEventLike);
        });
        return sock;
      },
      storage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      randomUUID: () => `u-${++uuidSeq}`,
    };

    const client = createBotsClient({
      baseUrl: 'http://127.0.0.1:3000',
      wsUrl: 'ws://127.0.0.1:3000/ws',
      bridge,
      heartbeatIntervalMs: 0,
    });

    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    await client.initialize();
    await flushPromises();

    await wrapper.get('[data-testid="topbar-activity-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="activity-tab-digest"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="digest-settings-toggle"]').trigger('click');

    // Initially Send Now is disabled because no DM binding is saved
    const sendBtn = wrapper.get('[data-testid="digest-send-now-btn"]');
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true);

    // Select DM binding, enable daily delivery, and save
    await wrapper.get('[data-testid="digest-binding-select"]').setValue('bind-dm-ok');
    await wrapper.get('[data-testid="digest-enabled-switch"]').trigger('click');
    await wrapper.get('[data-testid="digest-save-btn"]').trigger('click');
    await flushPromises();

    expect(
      rpcCalls.filter((c) => c.method === 'digest.settings.update'),
    ).toEqual([
      {
        method: 'digest.settings.update',
        params: {
          enabled: true,
          deliveryTimeLocal: '08:00',
          timezone: 'Asia/Shanghai',
          lookbackHours: 24,
          skipIfEmpty: true,
          channelBindingId: 'bind-dm-ok',
        },
      },
    ]);
    expect(wrapper.get('[data-testid="digest-settings-feedback"]').text()).toContain(
      '已保存',
    );

    // Send Now is enabled after saving DM binding; clicking disables button while in-flight
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(false);
    await sendBtn.trigger('click');
    await nextTick();
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true);
    await sendBtn.trigger('click');
    expect(rpcCalls.filter((c) => c.method === 'digest.sendNow')).toHaveLength(1);

    // Resolve delivered response
    pendingSend.deliver?.({
      delivered: true,
      deliveredAt: NOW_ISO,
      digest: makeDigest(),
      settings: { ...currentSettings, lastDeliveredAt: NOW_ISO, lastError: null },
    });
    await flushPromises();

    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(false);
    expect(wrapper.get('[data-testid="digest-send-feedback"]').text()).toContain(
      '已发送',
    );
    expect(wrapper.find('[data-testid="digest-last-delivered"]').exists()).toBe(true);

    wrapper.unmount();
    client.dispose();
  });
});
