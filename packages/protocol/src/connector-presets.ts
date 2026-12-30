import { z } from 'zod';
import type {
  McpConnectorApprovalMode,
  McpConnectorAuthType,
  McpConnectorTransport,
} from './domain.js';

export const OAUTH_CALLBACK_PATH = '/api/connectors/oauth/callback';

export const OAuthConfiguredProviderSchema = z.enum(['google_workspace']);
export type OAuthConfiguredProvider = z.infer<
  typeof OAuthConfiguredProviderSchema
>;

export const ConnectorOAuthScopeLevelSchema = z.enum([
  'read_only',
  'read_write',
]);
export type ConnectorOAuthScopeLevel = z.infer<
  typeof ConnectorOAuthScopeLevelSchema
>;

export interface ConnectorOAuthScopeBundles {
  readonly defaultLevel: ConnectorOAuthScopeLevel;
  readonly read_only: string;
  readonly read_write: string;
}

export const CURATED_CONNECTOR_PRESET_IDS = [
  'context7',
  'notion',
  'sentry',
  'linear',
  'github',
  'supabase',
  'google_calendar',
  'google_gmail',
] as const;

export const CuratedConnectorPresetIdSchema = z.enum(
  CURATED_CONNECTOR_PRESET_IDS,
);
export type CuratedConnectorPresetId = z.infer<
  typeof CuratedConnectorPresetIdSchema
>;

export interface CuratedConnectorPreset {
  readonly id: CuratedConnectorPresetId;
  readonly name: string;
  readonly slug: string;
  readonly transport: McpConnectorTransport;
  readonly url: string;
  readonly authType: McpConnectorAuthType;
  readonly requiresAuth: boolean;
  readonly defaultApprovalMode: McpConnectorApprovalMode;
  readonly oauthProvider?: OAuthConfiguredProvider;
  readonly oauthScopes?: ConnectorOAuthScopeBundles;
}

export const CURATED_CONNECTOR_PRESETS: readonly CuratedConnectorPreset[] = [
  {
    id: 'context7',
    name: 'Context7',
    slug: 'context7',
    transport: 'http',
    url: 'https://mcp.context7.com/mcp',
    authType: 'headers',
    requiresAuth: false,
    defaultApprovalMode: 'write_only',
  },
  {
    id: 'notion',
    name: 'Notion',
    slug: 'notion',
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    authType: 'oauth2',
    requiresAuth: true,
    defaultApprovalMode: 'write_only',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    slug: 'sentry',
    transport: 'http',
    url: 'https://mcp.sentry.dev/mcp',
    authType: 'oauth2',
    requiresAuth: true,
    defaultApprovalMode: 'write_only',
  },
  {
    id: 'linear',
    name: 'Linear',
    slug: 'linear',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    authType: 'oauth2',
    requiresAuth: true,
    defaultApprovalMode: 'write_only',
  },
  {
    id: 'github',
    name: 'GitHub',
    slug: 'github',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    authType: 'headers',
    requiresAuth: true,
    defaultApprovalMode: 'write_only',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    slug: 'supabase',
    transport: 'http',
    url: 'https://mcp.supabase.com/mcp',
    authType: 'headers',
    requiresAuth: true,
    defaultApprovalMode: 'write_only',
  },
  {
    id: 'google_calendar',
    name: 'Google Calendar',
    slug: 'google_calendar',
    transport: 'http',
    url: 'https://calendarmcp.googleapis.com/mcp/v1self',
    authType: 'oauth2',
    requiresAuth: true,
    defaultApprovalMode: 'write_only',
    oauthProvider: 'google_workspace',
    oauthScopes: {
      defaultLevel: 'read_only',
      read_only: 'https://www.googleapis.com/auth/calendar.readonly',
      read_write:
        'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/calendar.events',
    },
  },
  {
    id: 'google_gmail',
    name: 'Gmail',
    slug: 'google_gmail',
    transport: 'http',
    url: 'https://gmailmcp.googleapis.com/mcp/v1self',
    authType: 'oauth2',
    requiresAuth: true,
    defaultApprovalMode: 'write_only',
    oauthProvider: 'google_workspace',
    oauthScopes: {
      defaultLevel: 'read_only',
      read_only: 'https://www.googleapis.com/auth/gmail.readonly',
      read_write:
        'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.modify',
    },
  },
];

const CURATED_CONNECTOR_PRESETS_BY_ID: ReadonlyMap<
  string,
  CuratedConnectorPreset
> = new Map(CURATED_CONNECTOR_PRESETS.map((preset) => [preset.id, preset]));

export function findCuratedConnectorPreset(
  id: string,
): CuratedConnectorPreset | undefined {
  return CURATED_CONNECTOR_PRESETS_BY_ID.get(id);
}

/**
 * Exact allowlist of official Google Workspace remote MCP server hosts (ADR-0029).
 * Deliberately excludes broad `*.googleapis.com` matching.
 */
export const OFFICIAL_GOOGLE_WORKSPACE_MCP_HOSTS = [
  'gmailmcp.googleapis.com',
  'calendarmcp.googleapis.com',
  'drivemcp.googleapis.com',
  'docsmcp.googleapis.com',
  'sheetsmcp.googleapis.com',
  'slidesmcp.googleapis.com',
  'chatmcp.googleapis.com',
  'tasksmcp.googleapis.com',
] as const;

export type OfficialGoogleWorkspaceMcpHost =
  (typeof OFFICIAL_GOOGLE_WORKSPACE_MCP_HOSTS)[number];

const OFFICIAL_GOOGLE_WORKSPACE_MCP_HOST_SET: ReadonlySet<string> = new Set(
  OFFICIAL_GOOGLE_WORKSPACE_MCP_HOSTS,
);

export function isOfficialGoogleWorkspaceMcpHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.$/, '');
  return OFFICIAL_GOOGLE_WORKSPACE_MCP_HOST_SET.has(normalized);
}

export function isOfficialGoogleWorkspaceMcpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return isOfficialGoogleWorkspaceMcpHost(parsed.hostname);
  } catch {
    return false;
  }
}
