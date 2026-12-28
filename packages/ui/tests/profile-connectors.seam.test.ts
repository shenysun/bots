import { afterEach, describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { BotDto, McpConnectorDto } from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';
import { createTestClientState } from './support/test-client-state.js';

const NOW = '2026-12-26T00:00:00.000Z';

const READY_TARGET = {
  kind: 'cloud_sandbox',
  status: 'ready',
  label: 'Cloud Sandbox',
} as const;

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-1',
    userId: 'u1',
    name: 'Prime',
    description: 'Default Bot',
    avatar: 'sparkles',
    systemPrompt: 'You are Prime.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    connectorIds: [],
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeConnector(overrides: Partial<McpConnectorDto> = {}): McpConnectorDto {
  return {
    id: 'conn-1',
    userId: 'u1',
    name: 'GitHub',
    slug: 'github',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    authType: 'headers',
    oauthStatus: 'none',
    headerKeys: ['Authorization'],
    approvalMode: 'write_only',
    enabled: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('ProfileDrawer — Read-Only MCP Connectors Section', () => {
  const wrappers: Array<ReturnType<typeof mount>> = [];

  afterEach(() => {
    for (const w of wrappers) {
      w.unmount();
    }
    wrappers.length = 0;
  });

  it('always renders the connector section with empty state when 0 connectors are mounted, showing mounted/total count only when account connectors exist', async () => {
    const wrapper = mount(ProfileDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        bot: makeBot({ connectorIds: [] }),
        connectors: [],
        executionTargetStatus: READY_TARGET,
      },
    });
    wrappers.push(wrapper);

    expect(wrapper.find('[data-testid="profile-drawer-connectors"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="profile-drawer-connectors-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="profile-drawer-connectors-count"]').exists()).toBe(false);

    // Account has connectors, but none mounted on this Bot -> still empty state, count shows "0 / 2"
    await wrapper.setProps({
      connectors: [
        makeConnector({ id: 'conn-1', name: 'GitHub', slug: 'github' }),
        makeConnector({ id: 'conn-2', name: 'Notion', slug: 'notion' }),
      ],
    });
    expect(wrapper.find('[data-testid="profile-drawer-connectors-empty"]').exists()).toBe(true);
    expect(
      wrapper.get('[data-testid="profile-drawer-connectors-count"]').text().trim(),
    ).toBe('0 / 2');
  });

  it('renders mounted/total count, truthful status dots/labels across all 7 states, approvalMode pills, and stays strictly read-only', () => {
    const connectors: McpConnectorDto[] = [
      makeConnector({
        id: 'c-active-headers',
        name: 'GitHub',
        slug: 'github',
        authType: 'headers',
        oauthStatus: 'none',
        enabled: true,
        approvalMode: 'write_only',
      }),
      makeConnector({
        id: 'c-active-oauth',
        name: 'Linear',
        slug: 'linear',
        authType: 'oauth2',
        oauthStatus: 'connected',
        enabled: true,
        approvalMode: 'auto_allow',
      }),
      makeConnector({
        id: 'c-disabled',
        name: 'Slack',
        slug: 'slack',
        authType: 'headers',
        oauthStatus: 'none',
        enabled: false,
        approvalMode: 'always_ask',
      }),
      makeConnector({
        id: 'c-pending',
        name: 'Notion Pending',
        slug: 'notion-pending',
        authType: 'oauth2',
        oauthStatus: 'pending',
        enabled: true,
        approvalMode: 'write_only',
      }),
      makeConnector({
        id: 'c-unauth',
        name: 'Figma Unauth',
        slug: 'figma-unauth',
        authType: 'oauth2',
        oauthStatus: 'none',
        enabled: true,
        approvalMode: 'always_ask',
      }),
      makeConnector({
        id: 'c-expired',
        name: 'Jira Expired',
        slug: 'jira-expired',
        authType: 'oauth2',
        oauthStatus: 'expired',
        enabled: true,
        approvalMode: 'write_only',
      }),
      makeConnector({
        id: 'c-error',
        name: 'Sentry Error',
        slug: 'sentry-error',
        authType: 'oauth2',
        oauthStatus: 'error',
        enabled: true,
        approvalMode: 'auto_allow',
      }),
      makeConnector({
        id: 'c-conflict',
        name: 'Legacy Artifacts',
        slug: 'artifacts',
        authType: 'headers',
        oauthStatus: 'none',
        enabled: true,
        approvalMode: 'write_only',
      }),
      // Account connector NOT mounted on this Bot
      makeConnector({
        id: 'c-unmounted',
        name: 'Unmounted Svc',
        slug: 'unmounted-svc',
      }),
    ];

    const mountedIds = connectors.slice(0, 8).map((c) => c.id);

    const wrapper = mount(ProfileDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        bot: makeBot({ connectorIds: mountedIds }),
        connectors,
        executionTargetStatus: READY_TARGET,
      },
    });
    wrappers.push(wrapper);

    expect(
      wrapper.get('[data-testid="profile-drawer-connectors-count"]').text().trim(),
    ).toBe('8 / 9');
    expect(wrapper.find('[data-testid="bot-connector-badge-c-unmounted"]').exists()).toBe(false);

    const expectedMatrix: Array<{
      id: string;
      label: string;
      dotClass: string;
      approval: string;
      isActive: boolean;
    }> = [
      { id: 'c-active-headers', label: '已生效', dotClass: 'bg-ok', approval: '写入审批', isActive: true },
      { id: 'c-active-oauth', label: '已生效', dotClass: 'bg-ok', approval: '自动放行', isActive: true },
      { id: 'c-disabled', label: '已停用', dotClass: 'bg-ink-muted', approval: '每次审批', isActive: false },
      { id: 'c-pending', label: '等待授权', dotClass: 'bg-accent', approval: '写入审批', isActive: false },
      { id: 'c-unauth', label: '未授权', dotClass: 'bg-danger', approval: '每次审批', isActive: false },
      { id: 'c-expired', label: 'OAuth 已过期', dotClass: 'bg-danger', approval: '写入审批', isActive: false },
      { id: 'c-error', label: '授权失败', dotClass: 'bg-danger', approval: '自动放行', isActive: false },
      { id: 'c-conflict', label: '名称冲突', dotClass: 'bg-danger', approval: '写入审批', isActive: false },
    ];

    for (const row of expectedMatrix) {
      const card = wrapper.get(`[data-testid="bot-connector-badge-${row.id}"]`);
      const dot = card.get(`[data-testid="bot-connector-status-dot-${row.id}"]`);
      expect(dot.classes()).toContain(row.dotClass);
      if (!row.isActive) {
        expect(dot.classes()).not.toContain('bg-ok');
      }
      expect(card.get(`[data-testid="bot-connector-status-${row.id}"]`).text().trim()).toBe(
        row.label,
      );
      expect(card.get(`[data-testid="bot-connector-approval-${row.id}"]`).text().trim()).toBe(
        row.approval,
      );
    }

    // Conflict row displays actionable explanation
    const conflictDetail = wrapper.get('[data-testid="bot-connector-detail-c-conflict"]');
    expect(conflictDetail.text()).toContain('内置');
    expect(conflictDetail.text()).toContain('删除');

    // Strictly read-only: zero switches/toggles/inputs inside the connectors section
    const section = wrapper.get('[data-testid="profile-drawer-connectors"]');
    expect(section.findAll('[role="switch"], input, select, form').length).toBe(0);
    expect(section.find('[data-testid^="bot-connector-toggle-"]').exists()).toBe(false);
  });

  it('emits openConnectors when clicking the manage connectors shortcut button', async () => {
    const wrapper = mount(ProfileDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        bot: makeBot({ connectorIds: [] }),
        connectors: [],
        executionTargetStatus: READY_TARGET,
      },
    });
    wrappers.push(wrapper);

    await wrapper.get('[data-testid="profile-drawer-manage-connectors-btn"]').trigger('click');
    expect(wrapper.emitted('openConnectors')).toHaveLength(1);
  });

  it('opens ConnectorModal from the ProfileDrawer manage connectors shortcut inside AppShell', async () => {
    const bot = makeBot({ id: 'bot-1', connectorIds: ['conn-1'] });
    const connector = makeConnector({ id: 'conn-1', name: 'GitHub', slug: 'github' });
    const state = createTestClientState({
      bots: [bot],
      selectedSessionId: bot.id,
      connectors: [connector],
    });

    const wrapper = mount(AppShell, {
      attachTo: document.body,
      props: { state },
    });
    wrappers.push(wrapper);

    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="connector-modal"]').exists()).toBe(false);

    await wrapper
      .get('[data-testid="profile-drawer-manage-connectors-btn"]')
      .trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="connector-modal"]').exists()).toBe(true);
  });
});
