import { describe, expect, it } from 'vitest';
import {
  CURATED_CONNECTOR_PRESET_IDS,
  CURATED_CONNECTOR_PRESETS,
  ConnectorsListResultSchema,
  ConnectorsOAuthStartParamsSchema,
  CuratedConnectorPresetIdSchema,
  ErrorCodeSchema,
  OFFICIAL_GOOGLE_WORKSPACE_MCP_HOSTS,
  OAuthConfiguredProviderSchema,
  RESERVED_MCP_SERVER_SLUGS,
  findCuratedConnectorPreset,
  isOfficialGoogleWorkspaceMcpHost,
  isOfficialGoogleWorkspaceMcpUrl,
} from '../src/index.js';

describe('@bots/protocol connector presets and Google Workspace allowlist', () => {
  it('publishes all 8 curated presets including google_calendar and google_gmail /mcp/v1self with read_only default scopes', () => {
    expect(CURATED_CONNECTOR_PRESET_IDS).toEqual([
      'context7',
      'notion',
      'sentry',
      'linear',
      'github',
      'supabase',
      'google_calendar',
      'google_gmail',
    ]);
    expect(CURATED_CONNECTOR_PRESETS.map((p) => p.id)).toEqual([
      ...CURATED_CONNECTOR_PRESET_IDS,
    ]);

    const slugs = CURATED_CONNECTOR_PRESETS.map((p) => p.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of slugs) {
      expect(RESERVED_MCP_SERVER_SLUGS).not.toContain(slug);
    }

    const calendar = findCuratedConnectorPreset('google_calendar');
    expect(calendar).toMatchObject({
      id: 'google_calendar',
      name: 'Google Calendar',
      slug: 'google_calendar',
      transport: 'http',
      url: 'https://calendarmcp.googleapis.com/mcp/v1self',
      authType: 'oauth2',
      requiresAuth: true,
      defaultApprovalMode: 'write_only',
      oauthProvider: 'google_workspace',
    });
    expect(calendar?.oauthScopes?.defaultLevel).toBe('read_only');
    expect(calendar?.oauthScopes?.read_only).toContain('calendar.readonly');
    expect(calendar?.oauthScopes?.read_write).toContain('calendar.events');
    expect(calendar?.oauthScopes?.read_only).not.toBe(
      calendar?.oauthScopes?.read_write,
    );

    const gmail = findCuratedConnectorPreset('google_gmail');
    expect(gmail).toMatchObject({
      id: 'google_gmail',
      name: 'Gmail',
      slug: 'google_gmail',
      transport: 'http',
      url: 'https://gmailmcp.googleapis.com/mcp/v1self',
      authType: 'oauth2',
      requiresAuth: true,
      defaultApprovalMode: 'write_only',
      oauthProvider: 'google_workspace',
    });
    expect(gmail?.oauthScopes?.defaultLevel).toBe('read_only');
    expect(gmail?.oauthScopes?.read_only).toContain('gmail.readonly');
    expect(gmail?.oauthScopes?.read_write).toContain('gmail.modify');
    expect(gmail?.oauthScopes?.read_only).not.toBe(
      gmail?.oauthScopes?.read_write,
    );

    expect(findCuratedConnectorPreset('unknown_preset')).toBeUndefined();
    expect(CuratedConnectorPresetIdSchema.safeParse('google_calendar').success).toBe(true);
    expect(CuratedConnectorPresetIdSchema.safeParse('google_gmail').success).toBe(true);
    expect(CuratedConnectorPresetIdSchema.safeParse('unknown').success).toBe(false);
  });

  it('matches only the exact 8 official Google Workspace MCP hostnames', () => {
    expect(OFFICIAL_GOOGLE_WORKSPACE_MCP_HOSTS).toEqual([
      'gmailmcp.googleapis.com',
      'calendarmcp.googleapis.com',
      'drivemcp.googleapis.com',
      'docsmcp.googleapis.com',
      'sheetsmcp.googleapis.com',
      'slidesmcp.googleapis.com',
      'chatmcp.googleapis.com',
      'tasksmcp.googleapis.com',
    ]);

    for (const host of OFFICIAL_GOOGLE_WORKSPACE_MCP_HOSTS) {
      expect(isOfficialGoogleWorkspaceMcpHost(host)).toBe(true);
      expect(isOfficialGoogleWorkspaceMcpHost(host.toUpperCase())).toBe(true);
      expect(isOfficialGoogleWorkspaceMcpUrl(`https://${host}/mcp/v1self`)).toBe(true);
      expect(isOfficialGoogleWorkspaceMcpUrl(`https://${host}:443/mcp/v1`)).toBe(true);
    }

    const nonAllowlistedHosts = [
      'fcm.googleapis.com',
      'calendar.googleapis.com',
      'gmail.googleapis.com',
      'evil.gmailmcp.googleapis.com',
      'gmailmcp.googleapis.com.evil.example',
      'mcp.notion.com',
      '',
    ];
    for (const host of nonAllowlistedHosts) {
      expect(isOfficialGoogleWorkspaceMcpHost(host)).toBe(false);
      if (host) {
        expect(isOfficialGoogleWorkspaceMcpUrl(`https://${host}/mcp/v1self`)).toBe(false);
      }
    }
    expect(isOfficialGoogleWorkspaceMcpUrl('not a url')).toBe(false);
  });

  it('extends ConnectorsListResultSchema with optional oauthProvidersConfigured and raises OAuth scope limit to 1024', () => {
    expect(OAuthConfiguredProviderSchema.parse('google_workspace')).toBe(
      'google_workspace',
    );
    expect(
      OAuthConfiguredProviderSchema.safeParse('other_provider').success,
    ).toBe(false);

    expect(
      ConnectorsListResultSchema.parse({
        connectors: [],
        oauthProvidersConfigured: ['google_workspace'],
      }),
    ).toEqual({
      connectors: [],
      oauthProvidersConfigured: ['google_workspace'],
    });
    expect(ConnectorsListResultSchema.parse({ connectors: [] })).toEqual({
      connectors: [],
    });

    const scope700 = 'a'.repeat(700);
    const scope1024 = 'a'.repeat(1024);
    const scope1025 = 'a'.repeat(1025);

    expect(
      ConnectorsOAuthStartParamsSchema.safeParse({
        connectorId: 'conn-1',
        scope: scope700,
      }).success,
    ).toBe(true);
    expect(
      ConnectorsOAuthStartParamsSchema.safeParse({
        connectorId: 'conn-1',
        scope: scope1024,
      }).success,
    ).toBe(true);
    expect(
      ConnectorsOAuthStartParamsSchema.safeParse({
        connectorId: 'conn-1',
        scope: scope1025,
      }).success,
    ).toBe(false);

    expect(
      ConnectorsOAuthStartParamsSchema.safeParse({
        name: 'Gmail',
        url: 'https://gmailmcp.googleapis.com/mcp/v1self',
        scope: scope1024,
      }).success,
    ).toBe(true);
    expect(
      ConnectorsOAuthStartParamsSchema.safeParse({
        name: 'Gmail',
        url: 'https://gmailmcp.googleapis.com/mcp/v1self',
        scope: scope1025,
      }).success,
    ).toBe(false);
  });

  it('includes OAUTH_CLIENT_NOT_CONFIGURED and DCR_UNSUPPORTED in ErrorCodeSchema', () => {
    expect(ErrorCodeSchema.parse('OAUTH_CLIENT_NOT_CONFIGURED')).toBe(
      'OAUTH_CLIENT_NOT_CONFIGURED',
    );
    expect(ErrorCodeSchema.parse('DCR_UNSUPPORTED')).toBe('DCR_UNSUPPORTED');
  });
});
