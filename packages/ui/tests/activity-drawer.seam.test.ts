import { mount } from '@vue/test-utils';
import { createTestClientState } from './support/test-client-state.js';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import type { ClientState } from '@bots/client-core';
import type {
  ActivityItem,
  AttentionItem,
  BotDto,
  ConnectorsSetupRequestedPayload,
  GroupDto,
  PushCapability,
  TaintSource,
  UserDto,
} from '@bots/protocol';
import ActivityDrawer from '../src/components/ActivityDrawer.vue';
import AppShell from '../src/components/AppShell.vue';

const NOW = new Date('2026-12-23T12:00:00.000Z');
const FUTURE_EXPIRY = new Date(NOW.getTime() + 150_000).toISOString();

const USER: UserDto = {
  id: 'user-1',
  email: 'dev@bots.local',
  displayName: 'Dev User',
  createdAt: NOW.toISOString(),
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
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

const REVIEWER_BOT: BotDto = {
  id: 'bot-reviewer',
  userId: 'user-1',
  name: 'Reviewer',
  description: 'Code reviewer',
  avatar: 'shield',
  systemPrompt: 'Review code carefully.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: false,
  targetPreference: 'cloud_only',
  skillIds: [],
  secretIds: [],
  isDefault: false,
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

const ENG_GROUP: GroupDto = {
  id: 'grp-eng',
  userId: 'user-1',
  name: 'Engineering Sync',
  description: 'Engineering group',
  memberBotIds: ['bot-prime', 'bot-reviewer'],
  createdAt: NOW.toISOString(),
  updatedAt: NOW.toISOString(),
};

const ATTENTION_ITEM: AttentionItem = {
  kind: 'execution_approval',
  approvalId: 'appr-1',
  sessionId: 'bot-reviewer',
  runId: 'run-42',
  machineId: 'mac-1',
  machineLabel: 'MacBook Pro',
  toolName: 'bash',
  category: 'shell',
  summary: 'rm -rf ./tmp-cache',
  expiresAt: FUTURE_EXPIRY,
  createdAt: NOW.toISOString(),
};

const ACTIVITY_FAILED: ActivityItem = {
  id: 'act-1',
  routineId: 'rt-1',
  routineName: 'Nightly Backup Check',
  triggerKind: 'schedule',
  status: 'failed',
  chatRunId: 'run-99',
  targetType: 'group',
  targetId: 'grp-eng',
  summary: null,
  errorMessage: 'X'.repeat(220),
  triggeredAt: '2026-12-23T11:55:00.000Z',
  finishedAt: '2026-12-23T11:55:03.400Z',
  durationMs: 3400,
};

const ACTIVITY_SUCCEEDED: ActivityItem = {
  id: 'act-2',
  routineId: 'rt-2',
  routineName: 'PR Digest',
  triggerKind: 'webhook',
  status: 'succeeded',
  chatRunId: 'run-100',
  targetType: 'bot',
  targetId: 'bot-prime',
  summary: 'Posted 3 PR summaries',
  errorMessage: null,
  triggeredAt: '2026-12-23T11:50:00.000Z',
  finishedAt: '2026-12-23T11:50:00.450Z',
  durationMs: 450,
};

const PENDING_CONNECTOR_SETUP: ConnectorsSetupRequestedPayload = {
  requestId: 'req-conn-1',
  botId: 'bot-prime',
  sessionId: 'bot-prime',
  name: 'Linear MCP',
  authType: 'oauth2',
  requiresAuth: true,
  reason: '需要连接 Linear 以读取本周迭代任务',
};

function createClientState(overrides?: Partial<ClientState>): ClientState {
  return createTestClientState({
    user: USER,
    bots: [PRIME_BOT, REVIEWER_BOT],
    groups: [ENG_GROUP],
    selectedSessionId: PRIME_BOT.id,
    ...overrides,
  });
}

describe('ActivityDrawer & Attention Inbox UI Seam', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders pending Execution Approval cards and emits approve once, allow session, deny, and jump', async () => {
    const wrapper = mount(ActivityDrawer, {
      props: {
        open: true,
        attentionItems: [ATTENTION_ITEM],
        activityItems: [],
        bots: [PRIME_BOT, REVIEWER_BOT],
        groups: [ENG_GROUP],
        pushCapability: { configured: false, vapidPublicKey: null, subscribed: false },
        nowMs: NOW.getTime(),
      },
      attachTo: document.body,
    });

    const card = wrapper.get('[data-testid="attention-card-appr-1"]');
    expect(card.text()).toContain('MacBook Pro');
    expect(card.text()).toContain('Reviewer');
    expect(card.text()).toContain('rm -rf ./tmp-cache');
    expect(card.text()).toContain('2m');

    await wrapper.get('[data-testid="attention-allow-once-appr-1"]').trigger('click');
    await wrapper.get('[data-testid="attention-allow-session-appr-1"]').trigger('click');
    await wrapper.get('[data-testid="attention-deny-appr-1"]').trigger('click');
    await wrapper.get('[data-testid="attention-jump-appr-1"]').trigger('click');

    expect(wrapper.emitted('resolveApproval')).toEqual([
      [{ sessionId: 'bot-reviewer', runId: 'run-42', approvalId: 'appr-1', decision: 'allow_once' }],
      [{ sessionId: 'bot-reviewer', runId: 'run-42', approvalId: 'appr-1', decision: 'allow_for_session' }],
      [{ sessionId: 'bot-reviewer', runId: 'run-42', approvalId: 'appr-1', decision: 'deny' }],
    ]);
    expect(wrapper.emitted('jumpToSession')).toEqual([['bot-reviewer']]);

    wrapper.unmount();
  });

  it('renders optional read-only pendingConnectorSetup card when active', async () => {
    const wrapper = mount(ActivityDrawer, {
      props: {
        open: true,
        attentionItems: [],
        activityItems: [],
        pendingConnectorSetup: PENDING_CONNECTOR_SETUP,
        bots: [PRIME_BOT, REVIEWER_BOT],
        groups: [ENG_GROUP],
        pushCapability: { configured: false, vapidPublicKey: null, subscribed: false },
      },
      attachTo: document.body,
    });

    const card = wrapper.get('[data-testid="attention-connector-setup-card"]');
    expect(card.text()).toContain('Linear MCP');
    expect(card.text()).toContain('需要连接 Linear');
    await wrapper.get('[data-testid="attention-connector-jump-btn"]').trigger('click');
    expect(wrapper.emitted('jumpToSession')).toEqual([['bot-prime']]);

    wrapper.unmount();
  });

  it('renders reverse-chronological Activity Feed items with status, duration, trigger kind, truncated text, jump, and retry', async () => {
    const wrapper = mount(ActivityDrawer, {
      props: {
        open: true,
        attentionItems: [],
        activityItems: [ACTIVITY_FAILED, ACTIVITY_SUCCEEDED],
        bots: [PRIME_BOT, REVIEWER_BOT],
        groups: [ENG_GROUP],
        pushCapability: { configured: false, vapidPublicKey: null, subscribed: false },
      },
      attachTo: document.body,
    });

    const failedCard = wrapper.get('[data-testid="activity-card-act-1"]');
    expect(failedCard.text()).toContain('Nightly Backup Check');
    expect(failedCard.text()).toContain('失败');
    expect(failedCard.text()).toContain('定时');
    expect(failedCard.text()).toContain('3.4s');
    const errorText = wrapper.get('[data-testid="activity-message-act-1"]').text();
    expect(errorText.length).toBeLessThan(200);
    expect(errorText.endsWith('…')).toBe(true);

    const okCard = wrapper.get('[data-testid="activity-card-act-2"]');
    expect(okCard.text()).toContain('PR Digest');
    expect(okCard.text()).toContain('成功');
    expect(okCard.text()).toContain('Webhook');
    expect(okCard.text()).toContain('450ms');
    expect(okCard.text()).toContain('Posted 3 PR summaries');

    await wrapper.get('[data-testid="activity-jump-act-1"]').trigger('click');
    await wrapper.get('[data-testid="activity-retry-act-1"]').trigger('click');

    expect(wrapper.emitted('jumpToSession')).toEqual([['grp-eng']]);
    expect(wrapper.emitted('runRoutineNow')).toEqual([['rt-1']]);

    wrapper.unmount();
  });

  it('binds Web Push toggle cleanly to pushCapability and pushSupported', async () => {
    const disabledCap: PushCapability = {
      configured: false,
      vapidPublicKey: null,
      subscribed: false,
      subscriptionCount: 0,
    };
    const wrapper = mount(ActivityDrawer, {
      props: {
        open: true,
        attentionItems: [],
        activityItems: [],
        pushCapability: disabledCap,
        pushSupported: true,
      },
      attachTo: document.body,
    });

    const toggle = wrapper.get('[data-testid="push-toggle-btn"]');
    expect((toggle.element as HTMLButtonElement).disabled).toBe(true);
    expect(toggle.attributes('aria-checked')).toBe('false');

    await wrapper.setProps({
      pushCapability: {
        configured: true,
        vapidPublicKey: 'vapid-pub-123',
        subscribed: false,
        subscriptionCount: 0,
      },
      pushSupported: false,
    });
    expect((wrapper.get('[data-testid="push-toggle-btn"]').element as HTMLButtonElement).disabled).toBe(true);

    await wrapper.setProps({ pushSupported: true });
    const enabledToggle = wrapper.get('[data-testid="push-toggle-btn"]');
    expect((enabledToggle.element as HTMLButtonElement).disabled).toBe(false);
    await enabledToggle.trigger('click');
    expect(wrapper.emitted('togglePush')).toEqual([[true]]);

    await wrapper.setProps({
      pushCapability: {
        configured: true,
        vapidPublicKey: 'vapid-pub-123',
        subscribed: true,
        subscriptionCount: 1,
      },
    });
    expect(wrapper.get('[data-testid="push-toggle-btn"]').attributes('aria-checked')).toBe('true');
    await wrapper.get('[data-testid="push-toggle-btn"]').trigger('click');
    expect(wrapper.emitted('togglePush')).toEqual([[true], [false]]);

    wrapper.unmount();
  });

  it('traps Tab focus inside the drawer, closes on Escape, and restores focus to trigger', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open Activity';
    document.body.appendChild(trigger);
    trigger.focus();

    const wrapper = mount(ActivityDrawer, {
      props: {
        open: false,
        attentionItems: [ATTENTION_ITEM],
        activityItems: [ACTIVITY_SUCCEEDED],
        bots: [PRIME_BOT, REVIEWER_BOT],
        groups: [ENG_GROUP],
        pushCapability: {
          configured: true,
          vapidPublicKey: 'pub-key',
          subscribed: false,
        },
        pushSupported: true,
      },
      attachTo: document.body,
    });

    await wrapper.setProps({ open: true });
    await nextTick();

    const drawer = wrapper.get('[data-testid="activity-drawer"]').element as HTMLElement;
    expect(drawer.getAttribute('role')).toBe('dialog');
    expect(drawer.getAttribute('aria-modal')).toBe('true');

    const closeBtn = wrapper.get('[data-testid="close-activity-drawer-btn"]').element as HTMLElement;
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from first focusable wraps to last focusable inside drawer
    const shiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(shiftTab);
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(closeBtn);

    // Tab from last wraps back to first
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    document.dispatchEvent(tab);
    expect(document.activeElement).toBe(closeBtn);

    // Escape emits close
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.dispatchEvent(esc);
    expect(wrapper.emitted('close')).toHaveLength(1);

    await wrapper.setProps({ open: false });
    await nextTick();
    expect(document.activeElement).toBe(trigger);

    wrapper.unmount();
  });

  it('shows live pending-approval badge in SidebarFooter and AppTopBar and enforces mutually exclusive overlays in AppShell', async () => {
    const state = createClientState({
      attentionItems: [ATTENTION_ITEM],
      activityItems: [ACTIVITY_FAILED],
    });

    const wrapper = mount(AppShell, {
      props: { state },
      attachTo: document.body,
    });

    expect(wrapper.get('[data-testid="sidebar-attention-count"]').text()).toBe('1');
    expect(wrapper.get('[data-testid="topbar-attention-count"]').text()).toBe('1');

    // Open Routines drawer first
    await wrapper.get('[data-testid="open-routines-drawer-btn"]').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="routines-drawer"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="activity-drawer"]').exists()).toBe(false);

    // Opening Activity closes Routines (mutually exclusive)
    await wrapper.get('[data-testid="topbar-activity-btn"]').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="routines-drawer"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="activity-drawer"]').exists()).toBe(true);
    expect(wrapper.emitted('refreshActivity')).toHaveLength(1);

    // Jump to thread closes ActivityDrawer and emits selectSession
    await wrapper.get('[data-testid="attention-jump-appr-1"]').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="activity-drawer"]').exists()).toBe(false);
    expect(wrapper.emitted('selectSession')).toEqual([['bot-reviewer']]);

    // Badge clears when attentionItems becomes empty
    await wrapper.setProps({
      state: createClientState({
        attentionItems: [],
        activityItems: [ACTIVITY_FAILED],
      }),
    });
    expect(wrapper.find('[data-testid="sidebar-attention-count"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="topbar-attention-count"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('renders localized taint banner and hides allow_for_session on tainted Attention Inbox cards while keeping untainted cards unchanged', async () => {
    const cleanItem: AttentionItem = {
      ...ATTENTION_ITEM,
      approvalId: 'appr-clean',
    };
    const taintedItems: AttentionItem[] = (
      [
        ['browser', 'appr-browser'],
        ['webhook', 'appr-webhook'],
        ['web', 'appr-web'],
        ['external_mcp', 'appr-mcp'],
      ] as ReadonlyArray<readonly [TaintSource, string]>
    ).map(([taintSource, approvalId]) => ({
      ...ATTENTION_ITEM,
      approvalId,
      taintSource,
    }));

    const wrapper = mount(ActivityDrawer, {
      props: {
        open: true,
        attentionItems: [cleanItem, ...taintedItems],
        activityItems: [],
        bots: [PRIME_BOT, REVIEWER_BOT],
        groups: [ENG_GROUP],
        pushCapability: { configured: false, vapidPublicKey: null, subscribed: false },
        nowMs: NOW.getTime(),
      },
      attachTo: document.body,
    });

    // Clean item has no taint banner and retains allow-session button
    expect(
      wrapper.find('[data-testid="attention-taint-banner-appr-clean"]').exists(),
    ).toBe(false);
    expect(
      wrapper.find('[data-testid="attention-allow-session-appr-clean"]').exists(),
    ).toBe(true);

    // Tainted items render localized Chinese taint banner and hide allow-session button
    const expectedLabels: ReadonlyArray<readonly [string, string]> = [
      ['appr-browser', '网页浏览内容'],
      ['appr-webhook', 'Webhook 载荷'],
      ['appr-web', '网络搜索/网页抓取'],
      ['appr-mcp', '外部 MCP 返回'],
    ];
    for (const [approvalId, expectedLabel] of expectedLabels) {
      const banner = wrapper.get(
        `[data-testid="attention-taint-banner-${approvalId}"]`,
      );
      expect(banner.text()).toContain(expectedLabel);
      expect(banner.text()).toContain('暂停');
      expect(
        wrapper.findAll(`[data-testid="attention-allow-session-${approvalId}"]`),
      ).toHaveLength(0);
    }

    // Single-shot allow_once and deny still work on tainted Attention Inbox cards
    await wrapper.get('[data-testid="attention-allow-once-appr-browser"]').trigger('click');
    await wrapper.get('[data-testid="attention-deny-appr-webhook"]').trigger('click');
    expect(wrapper.emitted('resolveApproval')).toEqual([
      [
        {
          sessionId: 'bot-reviewer',
          runId: 'run-42',
          approvalId: 'appr-browser',
          decision: 'allow_once',
        },
      ],
      [
        {
          sessionId: 'bot-reviewer',
          runId: 'run-42',
          approvalId: 'appr-webhook',
          decision: 'deny',
        },
      ],
    ]);

    wrapper.unmount();
  });
});
