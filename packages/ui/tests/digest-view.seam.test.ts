import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import {
  createBotsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
  WS_READY_STATE,
} from '@bots/client-core';
import type {
  AttentionItem,
  BotDto,
  DigestSettingsDto,
  ExternalChannelDto,
  GroupDto,
  RoutineDigestCounts,
  RoutineDigestDto,
  UserDto,
} from '@bots/protocol';
import ActivityDigestView from '../src/components/ActivityDigestView.vue';
import ActivityDrawer from '../src/components/ActivityDrawer.vue';
import AppShell from '../src/components/AppShell.vue';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import { createTestClientState } from './support/test-client-state.js';
import {
  DIGEST_WINDOW_PRESETS,
  buildDigestSummaryPills,
  formatDigestWindowLabel,
  listEligibleDigestDmBindings,
  resolveSavedDigestBindingStatus,
} from '../src/utils/digestFormat.js';

const NOW_ISO = '2026-12-23T12:00:00.000Z';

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

const ENG_GROUP: GroupDto = {
  id: 'grp-eng',
  userId: 'user-1',
  name: 'Engineering Sync',
  description: 'Engineering group',
  memberBotIds: ['bot-prime'],
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

function makeDigest(overrides: Partial<RoutineDigestDto> = {}): RoutineDigestDto {
  return {
    windowStart: '2026-12-22T12:00:00.000Z',
    windowEnd: NOW_ISO,
    windowHours: 24,
    generatedAt: NOW_ISO,
    counts: {
      total: 3,
      succeeded: 1,
      failed: 1,
      skippedBusy: 1,
      rateLimited: 0,
      missed: 0,
      aborted: 0,
      targetMissing: 0,
      budgetStopped: 0,
      running: 0,
      openAttention: 7,
    },
    highlights: [
      {
        runId: 'run-ok-1',
        routineId: 'rt-ok-1',
        routineName: 'Morning PR Summary',
        targetType: 'bot',
        targetId: 'bot-prime',
        chatRunId: 'chat-ok-1',
        summary: 'Merged 4 PRs overnight and flagged 1 flaky check.',
        finishedAt: '2026-12-23T07:30:00.000Z',
        durationMs: 2400,
      },
    ],
    failures: [
      {
        runId: 'run-fail-1',
        routineId: 'rt-fail-1',
        routineName: 'Nightly Backup',
        status: 'failed',
        targetType: 'group',
        targetId: 'grp-eng',
        chatRunId: 'chat-fail-1',
        errorMessage: 'E'.repeat(210),
        triggeredAt: '2026-12-23T03:00:00.000Z',
      },
    ],
    truncated: false,
    ...overrides,
  };
}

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

describe('digestFormat helpers', () => {
  it('exposes 12h / 24h / 72h window presets and formats window labels', () => {
    expect(DIGEST_WINDOW_PRESETS.map((p) => p.hours)).toEqual([12, 24, 72]);
    expect(DIGEST_WINDOW_PRESETS.map((p) => p.shortLabel)).toEqual([
      '12h',
      '24h',
      '72h',
    ]);
    expect(formatDigestWindowLabel(12)).toBe('近 12 小时');
    expect(formatDigestWindowLabel(24)).toBe('近 24 小时');
    expect(formatDigestWindowLabel(72)).toBe('近 72 小时');
    expect(formatDigestWindowLabel(6)).toBe('近 6 小时');
  });

  it('builds summary pills driving pending-attention strictly from live attentionCount', () => {
    const counts: RoutineDigestCounts = {
      total: 10,
      succeeded: 4,
      failed: 2,
      skippedBusy: 1,
      rateLimited: 1,
      missed: 0,
      aborted: 1,
      targetMissing: 0,
      budgetStopped: 1,
      running: 0,
      openAttention: 99,
    };

    const pills = buildDigestSummaryPills(counts, 3);
    expect(pills.map((p) => [p.key, p.count])).toEqual([
      ['succeeded', 4],
      ['failed', 2],
      ['other', 4],
      ['attention', 3],
    ]);
  });

  it('filters eligible DM-only bindings on enabled channels and classifies saved binding status', () => {
    const enabledCh = makeChannel({
      id: 'ch-1',
      name: 'Personal TG',
      enabled: true,
      bindings: [
        {
          id: 'bind-dm-ok',
          channelId: 'ch-1',
          userId: 'user-1',
          externalChatId: '1001',
          externalChatType: 'dm',
          externalChatTitle: 'Alice DM',
          ownerExternalUserId: '1001',
          targetType: 'bot',
          targetId: 'bot-prime',
          notifyProactive: false,
          inboundOnly: false,
          preferredMachineId: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
        {
          id: 'bind-grp-excluded',
          channelId: 'ch-1',
          userId: 'user-1',
          externalChatId: '-2002',
          externalChatType: 'group',
          externalChatTitle: 'Team Group',
          ownerExternalUserId: '1001',
          targetType: 'group',
          targetId: 'grp-eng',
          notifyProactive: true,
          inboundOnly: false,
          preferredMachineId: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    });

    const disabledCh = makeChannel({
      id: 'ch-2',
      name: 'Paused TG',
      enabled: false,
      bindings: [
        {
          id: 'bind-dm-disabled',
          channelId: 'ch-2',
          userId: 'user-1',
          externalChatId: '3003',
          externalChatType: 'dm',
          externalChatTitle: null,
          ownerExternalUserId: '3003',
          targetType: 'bot',
          targetId: 'bot-prime',
          notifyProactive: true,
          inboundOnly: false,
          preferredMachineId: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        },
      ],
    });

    const eligible = listEligibleDigestDmBindings([enabledCh, disabledCh]);
    expect(eligible).toHaveLength(1);
    expect(eligible[0]).toMatchObject({
      bindingId: 'bind-dm-ok',
      channelId: 'ch-1',
      channelName: 'Personal TG',
      channelEnabled: true,
      label: 'Personal TG · Alice DM',
    });

    expect(resolveSavedDigestBindingStatus([enabledCh, disabledCh], null)).toEqual({
      kind: 'none',
    });
    expect(
      resolveSavedDigestBindingStatus([enabledCh, disabledCh], 'bind-dm-ok'),
    ).toMatchObject({
      kind: 'eligible',
      option: { bindingId: 'bind-dm-ok' },
    });
    expect(
      resolveSavedDigestBindingStatus([enabledCh, disabledCh], 'bind-dm-disabled'),
    ).toMatchObject({
      kind: 'channel_disabled',
      option: {
        bindingId: 'bind-dm-disabled',
        label: 'Paused TG · 3003',
      },
    });
    expect(
      resolveSavedDigestBindingStatus([enabledCh, disabledCh], 'bind-grp-excluded'),
    ).toEqual({
      kind: 'missing',
    });
    expect(
      resolveSavedDigestBindingStatus([enabledCh, disabledCh], 'bind-gone'),
    ).toEqual({
      kind: 'missing',
    });
  });
});

describe('ActivityDigestView UI Seam', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders window presets, live attention pill, truncation banner, failures with jump/retry, and succeeded highlights', async () => {
    const wrapper = mount(ActivityDigestView, {
      props: {
        digest: makeDigest({ truncated: true }),
        windowHours: 24,
        attentionCount: 2,
        bots: [PRIME_BOT],
        groups: [ENG_GROUP],
      },
      slots: {
        settings: '<div data-testid="injected-settings-slot">Settings Slot</div>',
      },
    });

    // Window presets highlight 24h and emit selectWindow on click
    expect(
      wrapper.get('[data-testid="digest-window-preset-24"]').attributes('aria-pressed'),
    ).toBe('true');
    await wrapper.get('[data-testid="digest-window-preset-72"]').trigger('click');
    await wrapper.get('[data-testid="digest-window-preset-12"]').trigger('click');
    expect(wrapper.emitted('selectWindow')).toEqual([[72], [12]]);

    // 200-run truncation banner shown when truncated === true
    expect(wrapper.find('[data-testid="digest-truncated-banner"]').exists()).toBe(true);

    // Summary count pills use live attentionCount (2), NOT stale digest.counts.openAttention (7)
    expect(wrapper.get('[data-testid="digest-pill-succeeded"]').text()).toContain('1');
    expect(wrapper.get('[data-testid="digest-pill-failed"]').text()).toContain('1');
    expect(wrapper.get('[data-testid="digest-pill-other"]').text()).toContain('1');
    expect(wrapper.get('[data-testid="digest-pill-attention"]').text()).toContain('2');
    expect(wrapper.get('[data-testid="digest-pill-attention"]').text()).not.toContain('7');

    // Failures section: status badge, truncated error, Jump-to-Thread, Retry
    const failCard = wrapper.get('[data-testid="digest-failure-run-fail-1"]');
    expect(failCard.text()).toContain('Nightly Backup');
    expect(failCard.text()).toContain('失败');
    const errText = wrapper.get('[data-testid="digest-failure-error-run-fail-1"]').text();
    expect(errText.length).toBeLessThan(200);
    expect(errText.endsWith('…')).toBe(true);

    await wrapper.get('[data-testid="digest-failure-jump-run-fail-1"]').trigger('click');
    await wrapper.get('[data-testid="digest-failure-retry-run-fail-1"]').trigger('click');
    expect(wrapper.emitted('jumpToSession')).toEqual([['grp-eng']]);
    expect(wrapper.emitted('runRoutineNow')).toEqual([['rt-fail-1']]);

    // Succeeded highlights section: captured summary, duration, Jump-to-Thread
    const highlightCard = wrapper.get('[data-testid="digest-highlight-run-ok-1"]');
    expect(highlightCard.text()).toContain('Morning PR Summary');
    expect(highlightCard.text()).toContain('Merged 4 PRs overnight');
    expect(highlightCard.text()).toContain('2.4s');
    await wrapper.get('[data-testid="digest-highlight-jump-run-ok-1"]').trigger('click');
    expect(wrapper.emitted('jumpToSession')).toEqual([['grp-eng'], ['bot-prime']]);

    // #settings slot renders
    expect(wrapper.get('[data-testid="injected-settings-slot"]').text()).toBe(
      'Settings Slot',
    );
  });

  it('renders empty state when zero runs occurred while preserving live attention pill and #settings slot', () => {
    const emptyDigest = makeDigest({
      windowHours: 12,
      counts: {
        total: 0,
        succeeded: 0,
        failed: 0,
        skippedBusy: 0,
        rateLimited: 0,
        missed: 0,
        aborted: 0,
        targetMissing: 0,
        budgetStopped: 0,
        running: 0,
        openAttention: 0,
      },
      highlights: [],
      failures: [],
      truncated: false,
    });

    const wrapper = mount(ActivityDigestView, {
      props: {
        digest: emptyDigest,
        windowHours: 12,
        attentionCount: 1,
        bots: [PRIME_BOT],
        groups: [ENG_GROUP],
      },
      slots: {
        settings: '<div data-testid="empty-settings-slot">Delivery Panel</div>',
      },
    });

    expect(wrapper.find('[data-testid="digest-truncated-banner"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="digest-empty-state"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="digest-empty-state"]').text()).toContain('12 小时');
    expect(wrapper.find('[data-testid="digest-failures-section"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="digest-highlights-section"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="digest-pill-attention"]').text()).toContain('1');
    expect(wrapper.get('[data-testid="empty-settings-slot"]').text()).toBe(
      'Delivery Panel',
    );
  });
});

const LIVE_ATTENTION: AttentionItem = {
  kind: 'execution_approval',
  approvalId: 'appr-live-1',
  sessionId: 'bot-prime',
  runId: 'run-appr-1',
  machineId: 'mac-1',
  machineLabel: 'MacBook Pro',
  toolName: 'bash',
  category: 'shell',
  summary: 'ls -la',
  expiresAt: '2026-12-23T12:05:00.000Z',
  createdAt: NOW_ISO,
};

describe('ActivityDrawer Tabs & Pinned Attention Inbox Seam', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('defaults to 动态 tab with Attention Inbox pinned above tabs, switches to 摘要, and drives pending-attention pill from live attentionItems', async () => {
    const wrapper = mount(ActivityDrawer, {
      props: {
        open: true,
        attentionItems: [LIVE_ATTENTION],
        activityItems: [],
        routineDigest: makeDigest(),
        bots: [PRIME_BOT],
        groups: [ENG_GROUP],
        pushCapability: { configured: false, vapidPublicKey: null, subscribed: false },
        nowMs: Date.parse(NOW_ISO),
      },
      slots: {
        'digest-settings': '<div data-testid="drawer-digest-settings">DM Settings</div>',
      },
      attachTo: document.body,
    });

    // Attention Inbox is pinned ABOVE the segmented tabs
    const inboxEl = wrapper.get('[data-testid="attention-inbox-section"]').element;
    const tabsEl = wrapper.get('[data-testid="activity-drawer-tabs"]').element;
    expect(
      Boolean(inboxEl.compareDocumentPosition(tabsEl) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Default tab is feed (动态)
    expect(wrapper.get('[data-testid="activity-tab-feed"]').attributes('aria-selected')).toBe('true');
    expect(wrapper.get('[data-testid="activity-tab-digest"]').attributes('aria-selected')).toBe('false');
    expect(wrapper.find('[data-testid="activity-feed-section"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="activity-digest-section"]').exists()).toBe(false);

    // Switch to 摘要 tab -> keeps Attention Inbox visible, mounts ActivityDigestView, emits refreshDigest
    await wrapper.get('[data-testid="activity-tab-digest"]').trigger('click');
    expect(wrapper.find('[data-testid="attention-card-appr-live-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="activity-feed-section"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="activity-digest-section"]').exists()).toBe(true);
    expect(wrapper.emitted('refreshDigest')).toEqual([[24]]);

    // Pending-attention pill reflects live attentionItems.length (1), NOT stale digest.counts.openAttention (7)
    expect(wrapper.get('[data-testid="digest-pill-attention"]').text()).toContain('1');
    expect(wrapper.get('[data-testid="drawer-digest-settings"]').text()).toBe('DM Settings');

    // Window switch inside digest tab emits refreshDigest with selected hours
    await wrapper.get('[data-testid="digest-window-preset-72"]').trigger('click');
    expect(wrapper.emitted('refreshDigest')).toEqual([[24], [72]]);

    // Live attention update immediately updates digest pill without refetching digest
    await wrapper.setProps({ attentionItems: [] });
    expect(wrapper.get('[data-testid="digest-pill-attention"]').text()).toContain('0');

    // Switch back to 动态 tab
    await wrapper.get('[data-testid="activity-tab-feed"]').trigger('click');
    expect(wrapper.find('[data-testid="activity-feed-section"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="activity-digest-section"]').exists()).toBe(false);

    wrapper.unmount();
  });
});

const USER: UserDto = {
  id: 'user-1',
  email: 'dev@bots.local',
  displayName: 'Dev User',
  createdAt: NOW_ISO,
};

const DEFAULT_SETTINGS: DigestSettingsDto = {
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
};

describe('AppShell & BotsWorkspace Digest Wiring Seam', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('forwards digest state, window refresh, retry, and jump-to-session through AppShell', async () => {
    const state = createTestClientState({
      user: USER,
      bots: [PRIME_BOT],
      groups: [ENG_GROUP],
      selectedSessionId: PRIME_BOT.id,
      attentionItems: [LIVE_ATTENTION],
      routineDigest: makeDigest(),
    });

    const wrapper = mount(AppShell, {
      props: {
        state,
        digestUi: { windowHours: 24, loading: false, error: null },
      },
      attachTo: document.body,
    });

    await wrapper.get('[data-testid="topbar-activity-btn"]').trigger('click');
    await nextTick();
    expect(wrapper.emitted('refreshActivity')).toHaveLength(1);

    await wrapper.get('[data-testid="activity-tab-digest"]').trigger('click');
    expect(wrapper.emitted('refreshDigest')).toEqual([[24]]);
    expect(wrapper.get('[data-testid="digest-pill-attention"]').text()).toContain('1');

    await wrapper.get('[data-testid="digest-window-preset-12"]').trigger('click');
    expect(wrapper.emitted('refreshDigest')).toEqual([[24], [12]]);

    await wrapper.get('[data-testid="digest-failure-retry-run-fail-1"]').trigger('click');
    expect(wrapper.emitted('runRoutineNow')).toEqual([['rt-fail-1']]);

    await wrapper.get('[data-testid="digest-failure-jump-run-fail-1"]').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="activity-drawer"]').exists()).toBe(false);
    expect(wrapper.emitted('selectSession')).toEqual([['grp-eng']]);

    wrapper.unmount();
  });

  it('refreshes routineDigest and digestSettings on drawer open, tab switch, and window change in BotsWorkspace', async () => {
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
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
        if (url.endsWith('/api/auth/me')) {
          return jsonRes({ user: USER });
        }
        if (url.endsWith('/api/auth/ws-ticket')) {
          return jsonRes({ ticket: 't-digest', expiresAt: '2026-12-23T13:00:00.000Z' });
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
                return ok({ groups: [ENG_GROUP] });
              case 'machines.list':
                return ok({ machines: [] });
              case 'channels.list':
                return ok({ channels: [] });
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
              case 'activity.digest': {
                const hours =
                  (req.params as { windowHours?: number } | undefined)?.windowHours ??
                  24;
                return ok(
                  makeDigest({
                    windowHours: hours,
                    highlights: [
                      {
                        runId: `run-ok-${hours}`,
                        routineId: 'rt-ok-1',
                        routineName: `Digest ${hours}h Summary`,
                        targetType: 'group',
                        targetId: 'grp-eng',
                        chatRunId: null,
                        summary: `Window ${hours}h output`,
                        finishedAt: NOW_ISO,
                        durationMs: 900,
                      },
                    ],
                  }),
                );
              }
              case 'digest.settings.get':
                return ok(DEFAULT_SETTINGS);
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

    // Opening ActivityDrawer refreshes both routineDigest and digestSettings
    await wrapper.get('[data-testid="topbar-activity-btn"]').trigger('click');
    await flushPromises();
    expect(
      rpcCalls.filter((c) => c.method === 'activity.digest'),
    ).toEqual([{ method: 'activity.digest', params: { windowHours: 24 } }]);
    expect(
      rpcCalls.filter((c) => c.method === 'digest.settings.get'),
    ).toHaveLength(1);
    expect(client.getState().digestSettings).toEqual(DEFAULT_SETTINGS);

    // Switching to 摘要 refreshes again and shows 24h digest
    await wrapper.get('[data-testid="activity-tab-digest"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="digest-highlight-run-ok-24"]').text(),
    ).toContain('Window 24h output');
    expect(
      rpcCalls.filter((c) => c.method === 'activity.digest'),
    ).toHaveLength(2);
    expect(
      rpcCalls.filter((c) => c.method === 'digest.settings.get'),
    ).toHaveLength(2);

    // Changing window preset to 72h fetches { windowHours: 72 } and renders it
    await wrapper.get('[data-testid="digest-window-preset-72"]').trigger('click');
    await flushPromises();
    expect(
      rpcCalls.filter((c) => c.method === 'activity.digest').at(-1),
    ).toEqual({ method: 'activity.digest', params: { windowHours: 72 } });
    expect(
      wrapper.get('[data-testid="digest-highlight-run-ok-72"]').text(),
    ).toContain('Window 72h output');

    // Jump-to-Thread from digest selects grp-eng and closes drawer
    await wrapper.get('[data-testid="digest-highlight-jump-run-ok-72"]').trigger('click');
    await flushPromises();
    expect(client.getState().selectedSessionId).toBe('grp-eng');
    expect(wrapper.find('[data-testid="activity-drawer"]').exists()).toBe(false);

    wrapper.unmount();
    client.dispose();
  });
});
