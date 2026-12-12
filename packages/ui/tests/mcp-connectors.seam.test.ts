import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { McpConnectorDto, ToolCallProjection } from '@bots/protocol';
import AccountSettingsDrawer from '../src/components/AccountSettingsDrawer.vue';
import ExecutionApprovalCard from '../src/components/ExecutionApprovalCard.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';

describe('MCP Connectors UI Seam', () => {
  const sampleConnector: McpConnectorDto = {
    id: 'conn-1',
    userId: 'user-1',
    name: 'GitHub',
    slug: 'github',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    headerKeys: ['Authorization'],
    approvalMode: 'write_only',
    enabled: true,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  };

  it('renders connector form & list in AccountSettingsDrawer and emits create/update/delete', async () => {
    const wrapper = mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: {
          id: 'user-1',
          email: 'u@bots.local',
          displayName: 'Tester',
          createdAt: '2026-12-09T00:00:00.000Z',
        },
        wsStatus: 'connected',
        connectors: [sampleConnector],
      },
    });

    expect(wrapper.find('[data-testid="connector-card-conn-1"]').exists()).toBe(
      true,
    );
    expect(wrapper.text()).toContain('Authorization');

    await wrapper
      .find('[data-testid="connector-add-toggle-btn"]')
      .trigger('click');
    await wrapper
      .find('[data-testid="connector-name-input"]')
      .setValue('Linear');
    await wrapper
      .find('[data-testid="connector-url-input"]')
      .setValue('https://mcp.linear.app/sse');
    await wrapper
      .find('[data-testid="connector-header-value-input"]')
      .setValue('Bearer lin_123');
    await wrapper
      .find('[data-testid="connector-create-form"]')
      .trigger('submit');
    await flushPromises();

    const created = wrapper.emitted('createConnector');
    expect(created).toHaveLength(1);
    expect(created![0]![0]).toMatchObject({
      name: 'Linear',
      url: 'https://mcp.linear.app/sse',
      headers: { Authorization: 'Bearer lin_123' },
    });

    await wrapper
      .find('[data-testid="connector-enable-toggle-conn-1"]')
      .trigger('click');
    expect(wrapper.emitted('updateConnector')?.[0]?.[0]).toEqual({
      connectorId: 'conn-1',
      enabled: false,
    });

    await wrapper
      .find('[data-testid="connector-delete-conn-1"]')
      .trigger('click');
    expect(wrapper.emitted('deleteConnector')?.[0]).toEqual(['conn-1']);
  });

  it('toggles Bot connector mounting in ProfileDrawer', async () => {
    const wrapper = mount(ProfileDrawer, {
      props: {
        open: true,
        bot: {
          id: 'bot-1',
          userId: 'user-1',
          name: 'Prime',
          description: '',
          avatar: 'sparkles',
          systemPrompt: 'You are Prime.',
          memoryNotes: '',
          executionEnabled: true,
          webSearchEnabled: true,
          targetPreference: 'auto',
          connectorIds: [],
          isDefault: true,
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
        connectors: [sampleConnector],
        executionTargetStatus: {
          kind: 'cloud_sandbox',
          status: 'ready',
          label: 'Cloud Sandbox',
        },
      },
    });

    await wrapper
      .find('[data-testid="bot-connector-toggle-conn-1"]')
      .trigger('click');
    expect(wrapper.emitted('setBotConnectors')?.[0]).toEqual([
      'bot-1',
      ['conn-1'],
    ]);
  });

  it('renders external_mcp category badge in ExecutionApprovalCard', () => {
    const toolCall: ToolCallProjection = {
      id: 'tc-1',
      name: 'mcp__github__create_issue',
      status: 'awaiting_approval',
      summary: 'create_issue',
      input: { title: 'Test' },
      approval: {
        approvalId: 'app-1',
        category: 'external_mcp',
        machineId: 'mcp:conn-1',
        machineLabel: 'GitHub',
        toolName: 'create_issue',
        summary: 'create_issue',
        expiresAt: '2026-12-09T01:00:00.000Z',
      },
    };
    const wrapper = mount(ExecutionApprovalCard, {
      props: {
        toolCalls: [toolCall],
      },
    });
    expect(wrapper.text()).toContain('外部 MCP');
    expect(wrapper.text()).toContain('GitHub');
  });
});
