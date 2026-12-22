import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import type { McpConnectorDto, ToolCallProjection } from '@bots/protocol';
import ConnectorModal from '../src/components/ConnectorModal.vue';
import ConnectorSetupCard from '../src/components/ConnectorSetupCard.vue';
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
    authType: 'headers',
    oauthStatus: 'none',
    headerKeys: ['Authorization'],
    approvalMode: 'write_only',
    enabled: true,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  };

  it('supports built-in catalog quick-add, real probe testing, custom multi-header form, and toggle/delete in ConnectorModal', async () => {
    const testConnector = vi.fn(async () => ({
      ok: true,
      latencyMs: 42,
      tools: [
        { name: 'list_issues', description: 'List issues' },
        { name: 'create_issue', description: 'Create issue' },
      ],
    }));

    const wrapper = mount(ConnectorModal, {
      props: {
        open: true,
        connectors: [sampleConnector],
        testConnector,
      },
    });

    // Installed connector card + probe test
    expect(wrapper.find('[data-testid="connector-card-conn-1"]').exists()).toBe(
      true,
    );
    await wrapper.find('[data-testid="connector-test-conn-1"]').trigger('click');
    await flushPromises();
    expect(testConnector).toHaveBeenCalledWith({ connectorId: 'conn-1' });
    expect(
      wrapper.find('[data-testid="connector-test-result-conn-1"]').text(),
    ).toContain('发现 2 个工具');

    // Quick-add no-auth catalog template (Context7)
    await wrapper
      .find('[data-testid="connector-template-add-context7"]')
      .trigger('click');
    const created = wrapper.emitted('createConnector');
    expect(created).toHaveLength(1);
    expect(created![0]![0]).toMatchObject({
      name: 'Context7',
      slug: 'context7',
      url: 'https://mcp.context7.com/mcp',
    });

    // Custom connector form with raw token (auto-Bearer prefix) and auto-negotiated transport (omitted by default)
    await wrapper
      .find('[data-testid="connector-custom-add-btn"]')
      .trigger('click');
    // mcp.json import tab is removed per CODING_STANDARDS.md §5
    expect(wrapper.find('[data-testid="connector-tab-json"]').exists()).toBe(
      false,
    );
    await wrapper
      .find('[data-testid="connector-name-input"]')
      .setValue('Linear');
    await wrapper
      .find('[data-testid="connector-url-input"]')
      .setValue('https://mcp.linear.app/mcp');
    await wrapper
      .find('[data-testid="connector-add-header-btn"]')
      .trigger('click');
    await wrapper
      .find('[data-testid="connector-header-key-0"]')
      .setValue('Authorization');
    await wrapper
      .find('[data-testid="connector-header-value-0"]')
      .setValue('lin_raw_123');
    await wrapper
      .find('[data-testid="connector-create-form"]')
      .trigger('submit');
    await flushPromises();

    const customPayload = wrapper.emitted('createConnector')?.[1]?.[0];
    expect(customPayload).toMatchObject({
      name: 'Linear',
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer lin_raw_123' },
    });
    expect(customPayload).not.toHaveProperty('transport');

    // Auto-probe triggers automatically when the newly saved connector arrives in props
    const createdLinear: McpConnectorDto = {
      ...sampleConnector,
      id: 'conn-linear',
      name: 'Linear',
      slug: 'linear',
      url: 'https://mcp.linear.app/mcp',
    };
    await wrapper.setProps({ connectors: [sampleConnector, createdLinear] });
    await flushPromises();
    expect(testConnector).toHaveBeenCalledWith({ connectorId: 'conn-linear' });

    // Enable toggle
    await wrapper
      .find('[data-testid="connector-enable-toggle-conn-1"]')
      .trigger('click');
    expect(wrapper.emitted('updateConnector')?.[0]?.[0]).toEqual({
      connectorId: 'conn-1',
      enabled: false,
    });

    // Lightweight delete confirmation: first click opens confirm bar without deleting
    await wrapper
      .find('[data-testid="connector-delete-conn-1"]')
      .trigger('click');
    expect(wrapper.emitted('deleteConnector')).toBeUndefined();
    expect(
      wrapper.find('[data-testid="connector-delete-confirm-bar-conn-1"]').exists(),
    ).toBe(true);
    await wrapper
      .find('[data-testid="connector-delete-confirm-conn-1"]')
      .trigger('click');
    expect(wrapper.emitted('deleteConnector')?.[0]).toEqual(['conn-1']);
  });

  it('renders mounted connectors as read-only badges in ProfileDrawer without manual toggles', () => {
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
          connectorIds: ['conn-1'],
          skillIds: [],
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

    expect(
      wrapper.find('[data-testid="bot-connector-badge-conn-1"]').text(),
    ).toContain('GitHub');
    expect(
      wrapper.find('[data-testid="bot-connector-toggle-conn-1"]').exists(),
    ).toBe(false);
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

  it('renders inline ConnectorSetupCard with single token input, auto-Bearer prefix, probe, and settled morph', async () => {
    const testConnector = vi.fn(async () => ({
      ok: true,
      latencyMs: 35,
      tools: [{ name: 'list_repos' }],
    }));
    const onSave = vi.fn(async () => true);

    const wrapper = mount(ConnectorSetupCard, {
      props: {
        setup: {
          requestId: 'req-1',
          botId: 'bot-prime',
          templateId: 'github',
          name: 'GitHub',
          slug: 'github',
          transport: 'http',
          url: 'https://api.githubcopilot.com/mcp/',
          requiresAuth: true,
        },
        testConnector,
        onSave,
      },
    });

    // Details are collapsed by default for known preset
    expect(
      wrapper.find('[data-testid="connector-inline-url-input"]').exists(),
    ).toBe(false);

    // Paste raw token without "Bearer " prefix
    await wrapper
      .find('[data-testid="connector-inline-token-input"]')
      .setValue('ghp_rawtoken123');

    await wrapper
      .find('[data-testid="connector-inline-test-btn"]')
      .trigger('click');
    await flushPromises();
    expect(testConnector).toHaveBeenCalledWith({
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ghp_rawtoken123' },
    });
    expect(
      wrapper.find('[data-testid="connector-inline-test-result"]').text(),
    ).toContain('发现 1 个工具');

    await wrapper
      .find('[data-testid="connector-setup-form"]')
      .trigger('submit');
    await flushPromises();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'GitHub',
        slug: 'github',
        headers: { Authorization: 'Bearer ghp_rawtoken123' },
        mountBotId: 'bot-prime',
      }),
    );

    // Morphs into 1-line settled confirmation pill
    expect(
      wrapper.find('[data-testid="connector-setup-settled"]').text(),
    ).toContain('GitHub 已加密保存并挂载');
  });

  it('launches OAuth directly in one click from OAuth catalog templates without intermediate form', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const startOAuth = vi.fn(async () => ({
      connector: {
        ...sampleConnector,
        id: 'conn-notion',
        name: 'Notion',
        slug: 'notion',
        url: 'https://mcp.notion.com/mcp',
        authType: 'oauth2' as const,
        oauthStatus: 'pending' as const,
        headerKeys: [],
      },
      authorizationUrl: 'https://mcp.notion.com/oauth/authorize?state=st-direct',
      state: 'st-direct',
    }));

    const wrapper = mount(ConnectorModal, {
      props: {
        open: true,
        connectors: [],
        startOAuth,
      },
    });

    await wrapper
      .find('[data-testid="connector-template-add-notion"]')
      .trigger('click');
    await flushPromises();

    // Launched OAuth directly without opening intermediate form
    expect(wrapper.find('[data-testid="connector-create-form"]').exists()).toBe(
      false,
    );
    expect(startOAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Notion',
        slug: 'notion',
        url: 'https://mcp.notion.com/mcp',
      }),
    );
    expect(openSpy).toHaveBeenCalledWith(
      'https://mcp.notion.com/oauth/authorize?state=st-direct',
      '_blank',
      'noopener,noreferrer',
    );
    openSpy.mockRestore();
  });

  it('supports OAuth 2.1 one-click authorize and settled morph in ConnectorSetupCard and ConnectorModal', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const oauthConnector: McpConnectorDto = {
      id: 'conn-notion',
      userId: 'user-1',
      name: 'Notion',
      slug: 'notion',
      transport: 'http',
      url: 'https://mcp.notion.com/mcp',
      authType: 'oauth2',
      oauthStatus: 'pending',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    };
    const startOAuth = vi.fn(async () => ({
      connector: oauthConnector,
      authorizationUrl: 'https://mcp.notion.com/oauth/authorize?state=st1',
      state: 'st1',
    }));

    const card = mount(ConnectorSetupCard, {
      props: {
        setup: {
          requestId: 'req-oauth-1',
          botId: 'bot-prime',
          templateId: 'notion',
          name: 'Notion',
          slug: 'notion',
          transport: 'http',
          url: 'https://mcp.notion.com/mcp',
          authType: 'oauth2',
          requiresAuth: true,
        },
        startOAuth,
        onSave: vi.fn(async () => true),
      },
    });

    expect(
      card.find('[data-testid="connector-inline-oauth-panel"]').exists(),
    ).toBe(true);
    await card.find('[data-testid="connector-setup-form"]').trigger('submit');
    await flushPromises();

    expect(startOAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Notion',
        slug: 'notion',
        mountBotId: 'bot-prime',
      }),
    );
    expect(openSpy).toHaveBeenCalledWith(
      'https://mcp.notion.com/oauth/authorize?state=st1',
      '_blank',
      'noopener,noreferrer',
    );
    expect(
      card.find('[data-testid="connector-inline-oauth-waiting"]').exists(),
    ).toBe(true);

    // Simulate WS connectors.oauth.completed push
    await card.setProps({
      oauthResult: { connectorId: 'conn-notion', ok: true },
    });
    expect(
      card.find('[data-testid="connector-setup-settled"]').text(),
    ).toContain('Notion 已加密保存并挂载');

    // ConnectorModal shows OAuth badge + reauthorize + revoke buttons
    const revokeOAuth = vi.fn(async () => undefined);
    const modal = mount(ConnectorModal, {
      props: {
        open: true,
        connectors: [{ ...oauthConnector, oauthStatus: 'expired' }],
        startOAuth,
        revokeOAuth,
      },
    });
    expect(
      modal.find('[data-testid="connector-oauth-badge-conn-notion"]').text(),
    ).toContain('OAuth 已过期');
    await modal
      .find('[data-testid="connector-reauth-conn-notion"]')
      .trigger('click');
    await flushPromises();
    expect(startOAuth).toHaveBeenCalledWith(
      expect.objectContaining({ connectorId: 'conn-notion' }),
    );
    await modal
      .find('[data-testid="connector-revoke-conn-notion"]')
      .trigger('click');
    await flushPromises();
    expect(revokeOAuth).toHaveBeenCalledWith('conn-notion');
    openSpy.mockRestore();
  });

  it('auto-dismisses settled setup banner after a short timeout or when user sends a new message, and forwards sessionId', async () => {
    vi.useFakeTimers();
    try {
      const onSave = vi.fn(async () => true);
      const wrapper = mount(ConnectorSetupCard, {
        props: {
          setup: {
            requestId: 'req-auto-dismiss-1',
            botId: 'bot-prime',
            sessionId: 'group-ops',
            templateId: 'github',
            name: 'GitHub',
            slug: 'github',
            transport: 'http',
            url: 'https://api.githubcopilot.com/mcp/',
            requiresAuth: true,
          },
          dismissSignal: 0,
          onSave,
        },
      });

      // Sending a message before settling must NOT dismiss the active setup form
      await wrapper.setProps({ dismissSignal: 1 });
      expect(wrapper.emitted('dismiss')).toBeUndefined();

      // Save token -> morphs to settled pill and forwards sessionId
      await wrapper
        .find('[data-testid="connector-inline-token-input"]')
        .setValue('ghp_abc');
      await wrapper
        .find('[data-testid="connector-setup-form"]')
        .trigger('submit');
      await flushPromises();
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          mountBotId: 'bot-prime',
          sessionId: 'group-ops',
        }),
      );
      expect(
        wrapper.find('[data-testid="connector-setup-settled"]').exists(),
      ).toBe(true);

      // Auto-dismisses after short timeout without manual click
      vi.advanceTimersByTime(4500);
      expect(wrapper.emitted('dismiss')).toHaveLength(1);

      // New setup request resets settled state; sending a new message while settled dismisses immediately
      await wrapper.setProps({
        setup: {
          requestId: 'req-auto-dismiss-2',
          botId: 'bot-prime',
          templateId: 'github',
          name: 'GitHub',
          slug: 'github',
          transport: 'http',
          url: 'https://api.githubcopilot.com/mcp/',
          requiresAuth: true,
        },
        dismissSignal: 1,
      });
      await wrapper
        .find('[data-testid="connector-inline-token-input"]')
        .setValue('ghp_xyz');
      await wrapper
        .find('[data-testid="connector-setup-form"]')
        .trigger('submit');
      await flushPromises();
      expect(
        wrapper.find('[data-testid="connector-setup-settled"]').exists(),
      ).toBe(true);

      await wrapper.setProps({ dismissSignal: 2 });
      expect(wrapper.emitted('dismiss')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('awaits saveConnectorUpdate completion before auto-probing edited connectors and skips probe on failure', async () => {
    const testConnector = vi.fn(async () => ({
      ok: true,
      latencyMs: 25,
      tools: [{ name: 'search_docs' }],
    }));

    let resolveSave!: (ok: boolean) => void;
    const saveConnectorUpdate = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const wrapper = mount(ConnectorModal, {
      props: {
        open: true,
        connectors: [sampleConnector],
        testConnector,
        saveConnectorUpdate,
      },
    });

    await wrapper
      .find('[data-testid="connector-edit-conn-1"]')
      .trigger('click');
    await wrapper
      .find('[data-testid="connector-url-input"]')
      .setValue('https://updated.example.com/mcp');
    await wrapper
      .find('[data-testid="connector-create-form"]')
      .trigger('submit');
    await flushPromises();

    // Update is still in flight: probe must NOT have fired yet.
    expect(saveConnectorUpdate).toHaveBeenCalledTimes(1);
    expect(testConnector).not.toHaveBeenCalled();

    // Complete update successfully -> now auto-probe runs once.
    resolveSave(true);
    await flushPromises();
    expect(testConnector).toHaveBeenCalledTimes(1);
    expect(testConnector).toHaveBeenCalledWith({ connectorId: 'conn-1' });

    // Failed update must NOT trigger auto-probe.
    const failingSave = vi.fn(async () => false);
    await wrapper.setProps({ saveConnectorUpdate: failingSave });
    await wrapper
      .find('[data-testid="connector-edit-conn-1"]')
      .trigger('click');
    await wrapper
      .find('[data-testid="connector-create-form"]')
      .trigger('submit');
    await flushPromises();
    expect(failingSave).toHaveBeenCalledTimes(1);
    expect(testConnector).toHaveBeenCalledTimes(1);
  });
});
