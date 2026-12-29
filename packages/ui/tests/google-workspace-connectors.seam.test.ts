import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import type { BotsClient, ClientState } from '@bots/client-core';
import {
  CURATED_CONNECTOR_PRESETS,
  type BotDto,
  type McpConnectorDto,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import ConnectorModal from '../src/components/ConnectorModal.vue';
import ConnectorSetupCard from '../src/components/ConnectorSetupCard.vue';
import { CONNECTOR_CATALOG } from '../src/utils/connectorCatalog.js';
import { createTestClientState } from './support/test-client-state.js';

function makeGoogleConnector(
  overrides: Partial<McpConnectorDto> = {},
): McpConnectorDto {
  return {
    id: 'conn-gcal',
    userId: 'user-1',
    name: 'Google Calendar',
    slug: 'google_calendar',
    transport: 'http',
    url: 'https://calendarmcp.googleapis.com/mcp/v1self',
    authType: 'oauth2',
    oauthStatus: 'pending',
    headerKeys: [],
    approvalMode: 'write_only',
    enabled: true,
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  };
}

describe('Google Workspace MCP Connectors UI Seam', () => {
  it('derives CONNECTOR_CATALOG directly from @bots/protocol CURATED_CONNECTOR_PRESETS', () => {
    expect(CONNECTOR_CATALOG.map((t) => t.id)).toEqual(
      CURATED_CONNECTOR_PRESETS.map((p) => p.id),
    );
    const cal = CONNECTOR_CATALOG.find((t) => t.id === 'google_calendar');
    const gmail = CONNECTOR_CATALOG.find((t) => t.id === 'google_gmail');
    expect(cal).toMatchObject({
      slug: 'google_calendar',
      url: 'https://calendarmcp.googleapis.com/mcp/v1self',
      authType: 'oauth2',
      oauthProvider: 'google_workspace',
    });
    expect(gmail).toMatchObject({
      slug: 'google_gmail',
      url: 'https://gmailmcp.googleapis.com/mcp/v1self',
      authType: 'oauth2',
      oauthProvider: 'google_workspace',
    });
  });

  it('shows a grouped Google Workspace entry in ConnectorModal and opens Calendar & Gmail picker with read-only default and one-click OAuth when configured', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const startOAuth = vi.fn(async (input) => ({
      connector: makeGoogleConnector({
        id: input && 'slug' in input && input.slug === 'google_gmail' ? 'conn-gmail' : 'conn-gcal',
        name: input && 'name' in input ? input.name : 'Google Calendar',
        slug: input && 'slug' in input && input.slug ? input.slug : 'google_calendar',
        url: input && 'url' in input ? input.url : 'https://calendarmcp.googleapis.com/mcp/v1self',
      }),
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=st-gw',
      state: 'st-gw',
    }));

    try {
      const wrapper = mount(ConnectorModal, {
        props: {
          open: true,
          connectors: [],
          oauthProvidersConfigured: ['google_workspace'],
          oauthCallbackOrigin: 'https://bots.example.com',
          startOAuth,
        },
      });

      // Catalog renders single grouped Google Workspace entry, not separate flat Calendar/Gmail cards
      expect(
        wrapper.find('[data-testid="connector-template-google_workspace"]').exists(),
      ).toBe(true);
      expect(
        wrapper.find('[data-testid="connector-template-google_calendar"]').exists(),
      ).toBe(false);
      expect(
        wrapper.find('[data-testid="connector-template-google_gmail"]').exists(),
      ).toBe(false);
      // Existing standalone catalog entries remain intact
      expect(
        wrapper.find('[data-testid="connector-template-context7"]').exists(),
      ).toBe(true);

      // Open grouped Google Workspace picker
      await wrapper
        .get('[data-testid="connector-template-add-google_workspace"]')
        .trigger('click');

      expect(
        wrapper.find('[data-testid="google-workspace-picker"]').exists(),
      ).toBe(true);

      // Retention & compliance notice is visible before authorization
      const noticeText = wrapper
        .get('[data-testid="google-workspace-retention-notice"]')
        .text();
      expect(noticeText).toContain('只读');
      expect(noticeText).toContain('记忆');
      expect(noticeText).toContain('30');

      // Configured deployment shows one-click badge and does NOT require upfront BYO inputs
      expect(
        wrapper.find('[data-testid="google-workspace-one-click-badge"]').exists(),
      ).toBe(true);
      expect(
        wrapper.find('[data-testid="google-workspace-byo-section"]').exists(),
      ).toBe(false);

      // Scope defaults to 只读（推荐） and distinguishes from Bots write_only approvalMode
      const readOnlyBtn = wrapper.get('[data-testid="google-workspace-scope-read-only"]');
      const readWriteBtn = wrapper.get('[data-testid="google-workspace-scope-read-write"]');
      expect(readOnlyBtn.attributes('aria-pressed')).toBe('true');
      expect(readWriteBtn.attributes('aria-pressed')).toBe('false');
      expect(
        wrapper.get('[data-testid="google-workspace-scope-selector"]').text(),
      ).toContain('write_only');

      // One-click Calendar connect sends read-only Calendar scope
      const calBtn = wrapper.get(
        '[data-testid="google-workspace-connect-google_calendar"]',
      );
      expect(calBtn.text()).toContain('一键 OAuth 授权');
      await calBtn.trigger('click');
      await flushPromises();

      expect(startOAuth).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          name: 'Google Calendar',
          slug: 'google_calendar',
          url: 'https://calendarmcp.googleapis.com/mcp/v1self',
          approvalMode: 'write_only',
          clientOrigin: 'https://bots.example.com',
          scope: 'https://www.googleapis.com/auth/calendar.readonly',
        }),
      );
      expect(startOAuth.mock.calls[0]?.[0]).not.toHaveProperty('clientId');

      // Switch to 读写 and connect Gmail -> sends Gmail read_write scope bundle
      await readWriteBtn.trigger('click');
      expect(readWriteBtn.attributes('aria-pressed')).toBe('true');
      await wrapper
        .get('[data-testid="google-workspace-connect-google_gmail"]')
        .trigger('click');
      await flushPromises();

      expect(startOAuth).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          name: 'Gmail',
          slug: 'google_gmail',
          url: 'https://gmailmcp.googleapis.com/mcp/v1self',
          approvalMode: 'write_only',
          clientOrigin: 'https://bots.example.com',
          scope:
            'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.modify',
        }),
      );
      expect(openSpy).toHaveBeenCalledTimes(2);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('shows upfront BYO Google Cloud OAuth prerequisite, callback URI, and AI-agent flag instruction when unconfigured, reusing BYO credentials across Calendar & Gmail', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const startOAuth = vi.fn(async () => ({
      connector: makeGoogleConnector(),
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=st-byo',
      state: 'st-byo',
    }));

    try {
      const wrapper = mount(ConnectorModal, {
        props: {
          open: true,
          connectors: [],
          oauthProvidersConfigured: [],
          oauthCallbackOrigin: 'https://bots.selfhost.dev',
          startOAuth,
        },
      });

      await wrapper
        .get('[data-testid="connector-template-add-google_workspace"]')
        .trigger('click');

      const byoSection = wrapper.get('[data-testid="google-workspace-byo-section"]');
      expect(byoSection.text()).toContain('AI');
      expect(
        wrapper.get('[data-testid="google-workspace-callback-uri"]').text(),
      ).toContain('https://bots.selfhost.dev/api/connectors/oauth/callback');

      // Clicking authorize without BYO Client ID shows validation error and does not call startOAuth
      await wrapper
        .get('[data-testid="google-workspace-connect-google_calendar"]')
        .trigger('click');
      expect(startOAuth).not.toHaveBeenCalled();
      expect(wrapper.get('[data-testid="google-workspace-picker-error"]').text()).toContain(
        'Client ID',
      );

      // Enter BYO credentials once, authorize Calendar and then Gmail
      await wrapper
        .get('[data-testid="google-workspace-client-id-input"]')
        .setValue('my-google-client.apps.googleusercontent.com');
      await wrapper
        .get('[data-testid="google-workspace-client-secret-input"]')
        .setValue('GOCSPX-my-secret');

      await wrapper
        .get('[data-testid="google-workspace-connect-google_calendar"]')
        .trigger('click');
      await flushPromises();

      await wrapper
        .get('[data-testid="google-workspace-connect-google_gmail"]')
        .trigger('click');
      await flushPromises();

      expect(startOAuth).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          slug: 'google_calendar',
          scope: 'https://www.googleapis.com/auth/calendar.readonly',
          clientId: 'my-google-client.apps.googleusercontent.com',
          clientSecret: 'GOCSPX-my-secret',
          clientOrigin: 'https://bots.selfhost.dev',
        }),
      );
      expect(startOAuth).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          slug: 'google_gmail',
          scope: 'https://www.googleapis.com/auth/gmail.readonly',
          clientId: 'my-google-client.apps.googleusercontent.com',
          clientSecret: 'GOCSPX-my-secret',
          clientOrigin: 'https://bots.selfhost.dev',
        }),
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('supports inline ConnectorSetupCard parity for google_calendar (configured one-click, default read-only vs read-write, retention notice, settled morph)', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const startOAuth = vi.fn(async () => ({
      connector: makeGoogleConnector(),
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=st-inline-cal',
      state: 'st-inline-cal',
    }));

    try {
      const card = mount(ConnectorSetupCard, {
        props: {
          setup: {
            requestId: 'req-gcal-1',
            botId: 'bot-prime',
            sessionId: 'bot-prime',
            templateId: 'google_calendar',
            name: 'Google Calendar',
            slug: 'google_calendar',
            transport: 'http',
            url: 'https://calendarmcp.googleapis.com/mcp/v1self',
            authType: 'oauth2',
            requiresAuth: true,
          },
          oauthProvidersConfigured: ['google_workspace'],
          oauthCallbackOrigin: 'https://bots.example.com',
          startOAuth,
          onSave: vi.fn(async () => true),
        },
      });

      expect(
        card.find('[data-testid="google-workspace-oauth-section"]').exists(),
      ).toBe(true);
      expect(
        card.find('[data-testid="google-workspace-one-click-badge"]').exists(),
      ).toBe(true);
      expect(
        card.find('[data-testid="google-workspace-byo-section"]').exists(),
      ).toBe(false);
      expect(
        card.get('[data-testid="google-workspace-retention-notice"]').text(),
      ).toContain('记忆');
      expect(
        card.get('[data-testid="connector-inline-oauth-btn"]').text(),
      ).toContain('一键 OAuth 授权');

      // Default read-only submission
      await card.get('[data-testid="connector-setup-form"]').trigger('submit');
      await flushPromises();
      expect(startOAuth).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          name: 'Google Calendar',
          slug: 'google_calendar',
          url: 'https://calendarmcp.googleapis.com/mcp/v1self',
          approvalMode: 'write_only',
          mountBotId: 'bot-prime',
          sessionId: 'bot-prime',
          clientOrigin: 'https://bots.example.com',
          scope: 'https://www.googleapis.com/auth/calendar.readonly',
        }),
      );

      // Toggle to read-write and re-submit
      await card
        .get('[data-testid="google-workspace-scope-read-write"]')
        .trigger('click');
      await card.get('[data-testid="connector-setup-form"]').trigger('submit');
      await flushPromises();
      expect(startOAuth).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          scope:
            'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events',
        }),
      );

      // Settled morph on OAuth completion event
      await card.setProps({
        oauthResult: { connectorId: 'conn-gcal', ok: true },
      });
      expect(
        card.get('[data-testid="connector-setup-settled"]').text(),
      ).toContain('Google Calendar 已加密保存并挂载');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('supports inline ConnectorSetupCard BYO fallback for google_gmail when unconfigured', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const startOAuth = vi.fn(async () => ({
      connector: makeGoogleConnector({
        id: 'conn-gmail',
        name: 'Gmail',
        slug: 'google_gmail',
        url: 'https://gmailmcp.googleapis.com/mcp/v1self',
      }),
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=st-inline-gmail',
      state: 'st-inline-gmail',
    }));

    try {
      const card = mount(ConnectorSetupCard, {
        props: {
          setup: {
            requestId: 'req-gmail-1',
            botId: 'bot-prime',
            templateId: 'google_gmail',
            requiresAuth: true,
          },
          oauthProvidersConfigured: [],
          oauthCallbackOrigin: 'https://bots.selfhost.dev',
          startOAuth,
          onSave: vi.fn(async () => true),
        },
      });

      expect(
        card.find('[data-testid="google-workspace-byo-section"]').exists(),
      ).toBe(true);
      expect(
        card.get('[data-testid="google-workspace-callback-uri"]').text(),
      ).toContain('https://bots.selfhost.dev/api/connectors/oauth/callback');

      // Blocks empty Client ID
      await card.get('[data-testid="connector-setup-form"]').trigger('submit');
      expect(startOAuth).not.toHaveBeenCalled();
      expect(card.get('[data-testid="connector-inline-error"]').text()).toContain(
        'Client ID',
      );

      // Submit with BYO credentials
      await card
        .get('[data-testid="google-workspace-client-id-input"]')
        .setValue('gmail-client.apps.googleusercontent.com');
      await card
        .get('[data-testid="google-workspace-client-secret-input"]')
        .setValue('GOCSPX-gmail-secret');
      await card.get('[data-testid="connector-setup-form"]').trigger('submit');
      await flushPromises();

      expect(startOAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Gmail',
          slug: 'google_gmail',
          url: 'https://gmailmcp.googleapis.com/mcp/v1self',
          approvalMode: 'write_only',
          mountBotId: 'bot-prime',
          clientOrigin: 'https://bots.selfhost.dev',
          scope: 'https://www.googleapis.com/auth/gmail.readonly',
          clientId: 'gmail-client.apps.googleusercontent.com',
          clientSecret: 'GOCSPX-gmail-secret',
        }),
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('wires oauthProvidersConfigured and reconnect capability sync through BotsWorkspace -> AppShell -> ConnectorModal & ConnectorSetupCard', async () => {
    const bot: BotDto = {
      id: 'bot-prime',
      userId: 'user-1',
      name: 'Prime',
      description: '',
      avatar: 'sparkles',
      systemPrompt: 'Prime',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'auto',
      connectorIds: [],
      skillIds: [],
      secretIds: [],
      isDefault: true,
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
    };

    const listeners = new Set<(next: ClientState) => void>();
    let currentState = createTestClientState({
      authStatus: 'authenticated',
      wsStatus: 'connected',
      user: {
        id: 'user-1',
        email: 'tester@example.com',
        displayName: 'Tester',
        createdAt: '2026-12-29T00:00:00.000Z',
      },
      bots: [bot],
      selectedSessionId: bot.id,
      oauthProvidersConfigured: [],
      pendingConnectorSetup: {
        requestId: 'req-sync-1',
        botId: bot.id,
        templateId: 'google_calendar',
        requiresAuth: true,
      },
    });

    const emitState = (patch: Partial<ClientState>) => {
      currentState = { ...currentState, ...patch };
      for (const listener of listeners) {
        listener(currentState);
      }
    };

    const fakeClient = {
      baseUrl: 'https://desktop-target.bots.dev',
      getState: () => currentState,
      subscribe: (listener: (next: ClientState) => void) => {
        listeners.add(listener);
        listener(currentState);
        return () => listeners.delete(listener);
      },
      startConnectorOAuth: vi.fn(async () => ({
        connector: makeGoogleConnector(),
        authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=st-ws',
        state: 'st-ws',
      })),
      revokeConnectorOAuth: vi.fn(async () => makeGoogleConnector()),
      testConnector: vi.fn(async () => ({ ok: true, latencyMs: 10, tools: [] })),
      clearPendingConnectorSetup: vi.fn(),
    } as unknown as BotsClient;

    const wrapper = mount(BotsWorkspace, {
      attachTo: document.body,
      props: { client: fakeClient },
    });

    try {
      await flushPromises();

      // Inline setup card initially sees unconfigured BYO section with client.baseUrl callback URI
      expect(
        wrapper.find('[data-testid="google-workspace-byo-section"]').exists(),
      ).toBe(true);
      expect(
        wrapper.get('[data-testid="google-workspace-callback-uri"]').text(),
      ).toContain('https://desktop-target.bots.dev/api/connectors/oauth/callback');

      // Open ConnectorModal -> Google Workspace picker also reflects unconfigured state
      await wrapper.get('[data-testid="open-connectors-modal-btn"]').trigger('click');
      await flushPromises();
      await wrapper
        .get('[data-testid="connector-template-add-google_workspace"]')
        .trigger('click');
      expect(
        wrapper.findAll('[data-testid="google-workspace-byo-section"]').length,
      ).toBeGreaterThanOrEqual(2);

      // Simulate reconnect where server now reports oauthProvidersConfigured: ['google_workspace']
      emitState({ oauthProvidersConfigured: ['google_workspace'] });
      await flushPromises();

      expect(
        wrapper.find('[data-testid="google-workspace-byo-section"]').exists(),
      ).toBe(false);
      expect(
        wrapper.findAll('[data-testid="google-workspace-one-click-badge"]').length,
      ).toBeGreaterThanOrEqual(2);

      // Simulate disconnect resetting oauthProvidersConfigured back to []
      emitState({ wsStatus: 'reconnecting', oauthProvidersConfigured: [] });
      await flushPromises();
      expect(
        wrapper.findAll('[data-testid="google-workspace-byo-section"]').length,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps ConnectorFormView in parity when ConnectorModal opens with a Google Workspace pendingSetup', async () => {
    const startOAuth = vi.fn(async () => ({
      connector: makeGoogleConnector(),
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=st-form',
      state: 'st-form',
    }));
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    try {
      const wrapper = mount(ConnectorModal, {
        props: {
          open: true,
          connectors: [],
          oauthProvidersConfigured: ['google_workspace'],
          oauthCallbackOrigin: 'https://bots.example.com',
          pendingSetup: {
            requestId: 'req-modal-form',
            botId: 'bot-prime',
            templateId: 'google_calendar',
            requiresAuth: true,
          },
          startOAuth,
        },
      });

      expect(wrapper.find('[data-testid="connector-create-form"]').exists()).toBe(
        true,
      );
      expect(
        wrapper.find('[data-testid="google-workspace-oauth-section"]').exists(),
      ).toBe(true);
      await wrapper
        .get('[data-testid="connector-create-form"]')
        .trigger('submit');
      await flushPromises();

      expect(startOAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          slug: 'google_calendar',
          scope: 'https://www.googleapis.com/auth/calendar.readonly',
          clientOrigin: 'https://bots.example.com',
        }),
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('passes state.oauthProvidersConfigured through AppShell into ConnectorSetupCard using createTestClientState', () => {
    const state = createTestClientState({
      authStatus: 'authenticated',
      user: {
        id: 'user-1',
        email: 'tester@example.com',
        displayName: 'Tester',
        createdAt: '2026-12-29T00:00:00.000Z',
      },
      bots: [
        {
          id: 'bot-1',
          userId: 'user-1',
          name: 'Prime',
          description: '',
          avatar: 'sparkles',
          systemPrompt: 'Prime',
          memoryNotes: '',
          executionEnabled: true,
          webSearchEnabled: true,
          targetPreference: 'auto',
          connectorIds: [],
          skillIds: [],
          secretIds: [],
          isDefault: true,
          createdAt: '2026-12-29T00:00:00.000Z',
          updatedAt: '2026-12-29T00:00:00.000Z',
        },
      ],
      selectedSessionId: 'bot-1',
      oauthProvidersConfigured: ['google_workspace'],
      pendingConnectorSetup: {
        requestId: 'req-shell-1',
        botId: 'bot-1',
        templateId: 'google_gmail',
        requiresAuth: true,
      },
    });

    const wrapper = mount(AppShell, {
      props: {
        state,
        startConnectorOAuth: vi.fn(async () => ({
          connector: makeGoogleConnector({ slug: 'google_gmail', name: 'Gmail' }),
          authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
          state: 's1',
        })),
      },
    });

    expect(
      wrapper.find('[data-testid="google-workspace-one-click-badge"]').exists(),
    ).toBe(true);
    expect(
      wrapper.find('[data-testid="google-workspace-byo-section"]').exists(),
    ).toBe(false);
  });

  it('allows picker re-auth of an existing BYO connector without re-entering clientId while still requiring clientId for brand-new apps', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const startOAuth = vi.fn(async (_input: unknown) => ({
      connector: makeGoogleConnector({ oauthStatus: 'pending' }),
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=st-reauth',
      state: 'st-reauth',
    }));

    try {
      const wrapper = mount(ConnectorModal, {
        props: {
          open: true,
          connectors: [
            makeGoogleConnector({
              id: 'conn-gcal-err',
              slug: 'google_calendar',
              oauthStatus: 'error',
            }),
          ],
          oauthProvidersConfigured: [],
          oauthCallbackOrigin: 'https://bots.selfhost.dev',
          startOAuth,
        },
      });

      await wrapper
        .get('[data-testid="connector-template-add-google_workspace"]')
        .trigger('click');

      // Re-authorizing existing error-state Calendar connector proceeds without re-typing clientId
      await wrapper
        .get('[data-testid="google-workspace-connect-google_calendar"]')
        .trigger('click');
      await flushPromises();

      expect(startOAuth).toHaveBeenCalledTimes(1);
      expect(startOAuth).toHaveBeenCalledWith(
        expect.objectContaining({
          connectorId: 'conn-gcal-err',
          clientOrigin: 'https://bots.selfhost.dev',
          scope: 'https://www.googleapis.com/auth/calendar.readonly',
        }),
      );
      expect(startOAuth.mock.calls[0]?.[0]).not.toHaveProperty('clientId');

      // Brand-new Gmail connector still requires BYO clientId
      await wrapper
        .get('[data-testid="google-workspace-connect-google_gmail"]')
        .trigger('click');
      await flushPromises();

      expect(startOAuth).toHaveBeenCalledTimes(1);
      expect(
        wrapper.get('[data-testid="google-workspace-picker-error"]').text(),
      ).toContain('Client ID');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('hides the no-op read-only/read-write scope toggle for manual official Workspace hosts without preset scope bundles (e.g. Drive)', () => {
    const startOAuth = vi.fn(async () => ({
      connector: makeGoogleConnector({
        id: 'conn-drive',
        name: 'Google Drive',
        slug: 'google_drive',
        url: 'https://drivemcp.googleapis.com/mcp/v1self',
      }),
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=st-drive',
      state: 'st-drive',
    }));

    const driveSetup = {
      requestId: 'req-drive-1',
      botId: 'bot-prime',
      name: 'Google Drive',
      url: 'https://drivemcp.googleapis.com/mcp/v1self',
      authType: 'oauth2' as const,
      requiresAuth: true,
    };

    const card = mount(ConnectorSetupCard, {
      props: {
        setup: driveSetup,
        oauthProvidersConfigured: [],
        oauthCallbackOrigin: 'https://bots.selfhost.dev',
        startOAuth,
        onSave: vi.fn(async () => true),
      },
    });
    expect(
      card.find('[data-testid="google-workspace-oauth-section"]').exists(),
    ).toBe(true);
    expect(
      card.find('[data-testid="google-workspace-byo-section"]').exists(),
    ).toBe(true);
    expect(
      card.find('[data-testid="google-workspace-retention-notice"]').exists(),
    ).toBe(true);
    expect(
      card.find('[data-testid="google-workspace-scope-selector"]').exists(),
    ).toBe(false);

    const modal = mount(ConnectorModal, {
      props: {
        open: true,
        connectors: [],
        oauthProvidersConfigured: [],
        oauthCallbackOrigin: 'https://bots.selfhost.dev',
        pendingSetup: driveSetup,
        startOAuth,
      },
    });
    expect(
      modal.find('[data-testid="google-workspace-oauth-section"]').exists(),
    ).toBe(true);
    expect(
      modal.find('[data-testid="google-workspace-byo-section"]').exists(),
    ).toBe(true);
    expect(
      modal.find('[data-testid="google-workspace-retention-notice"]').exists(),
    ).toBe(true);
    expect(
      modal.find('[data-testid="google-workspace-scope-selector"]').exists(),
    ).toBe(false);
  });
});
