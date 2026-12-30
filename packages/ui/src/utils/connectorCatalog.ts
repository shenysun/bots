import {
  CURATED_CONNECTOR_PRESETS,
  OAUTH_CALLBACK_PATH,
  isOfficialGoogleWorkspaceMcpUrl,
  type ConnectorOAuthScopeBundles,
  type ConnectorOAuthScopeLevel,
  type ConnectorsOAuthStartParams,
  type CuratedConnectorPresetId,
  type McpConnectorApprovalMode,
  type McpConnectorAuthType,
  type McpConnectorTransport,
  type OAuthConfiguredProvider,
} from '@bots/protocol';

export { OAUTH_CALLBACK_PATH };

interface ConnectorCatalogUiCopy {
  readonly description: string;
  readonly authHint: string;
  readonly defaultHeaderKey?: string;
  readonly tokenPlaceholder?: string;
}

const PRESET_UI_COPY: Record<CuratedConnectorPresetId, ConnectorCatalogUiCopy> = {
  context7: {
    description: '实时检索主流开源库与框架的最新版官方文档和代码示例。',
    authHint: '免鉴权，点一下即可直接添加并测试连通性。',
  },
  notion: {
    description: '搜索、阅读与编辑你的 Notion 页面、数据库和工作区笔记。',
    authHint: '支持 OAuth 2.1 一键浏览器登录授权，自动加密保存并续期令牌。',
  },
  sentry: {
    description: '排查线上报错堆栈、Issue 趋势与项目性能指标。',
    authHint: '支持 OAuth 2.1 一键浏览器登录授权，自动加密保存并续期令牌。',
  },
  linear: {
    description: '查询与更新 Linear 团队的 Issue、项目进度与周期计划。',
    defaultHeaderKey: 'Authorization',
    tokenPlaceholder: 'Bearer lin_api_...',
    authHint: '推荐通过 OAuth 2.1 一键授权，也可切换手动填入 Personal API Key。',
  },
  github: {
    description: '读取与操作仓库代码、Issue、Pull Request 与工作流状态。',
    defaultHeaderKey: 'Authorization',
    tokenPlaceholder: 'Bearer ghp_...',
    authHint: '填入 GitHub Personal Access Token（以 Bearer 开头）。',
  },
  supabase: {
    description: '检查与管理 Supabase 项目表结构、SQL 查询与边缘函数。',
    defaultHeaderKey: 'Authorization',
    tokenPlaceholder: 'Bearer sbp_...',
    authHint: '在 Supabase Account → Access Tokens 生成令牌（以 Bearer 开头）。',
  },
  google_calendar: {
    description: '查看日程安排、搜索会议并在授权后创建或更新 Google 日历事件。',
    authHint:
      '通过 Google Workspace 官方远程 MCP 连接（/mcp/v1self），默认只读权限。',
  },
  google_gmail: {
    description: '检索与阅读 Gmail 邮件，并在授权读写后起草或整理邮件。',
    authHint:
      '通过 Google Workspace 官方远程 MCP 连接（/mcp/v1self），默认只读权限。',
  },
};

export interface ConnectorCatalogTemplate {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly transport: McpConnectorTransport;
  readonly url: string;
  readonly authType: McpConnectorAuthType;
  readonly requiresAuth: boolean;
  readonly defaultApprovalMode?: McpConnectorApprovalMode;
  readonly oauthProvider?: OAuthConfiguredProvider;
  readonly oauthScopes?: ConnectorOAuthScopeBundles;
  readonly defaultHeaderKey?: string;
  readonly tokenPlaceholder?: string;
  readonly authHint: string;
}

/**
 * Curated official remote MCP templates derived from `@bots/protocol`'s
 * canonical preset registry with Chinese UI copy attached by preset ID.
 */
export const CONNECTOR_CATALOG: readonly ConnectorCatalogTemplate[] =
  CURATED_CONNECTOR_PRESETS.map((preset) => ({
    ...preset,
    ...PRESET_UI_COPY[preset.id],
  }));

/** Non-grouped catalog entries shown directly as individual cards. */
export const STANDALONE_CONNECTOR_CATALOG: readonly ConnectorCatalogTemplate[] =
  CONNECTOR_CATALOG.filter((tpl) => tpl.oauthProvider !== 'google_workspace');

/** Official Google Workspace MCP presets grouped under the Workspace picker. */
export const GOOGLE_WORKSPACE_PRESETS: readonly ConnectorCatalogTemplate[] =
  CONNECTOR_CATALOG.filter((tpl) => tpl.oauthProvider === 'google_workspace');

export function isGoogleWorkspaceTemplate(
  template?: Pick<ConnectorCatalogTemplate, 'oauthProvider' | 'url'> | null,
): boolean {
  if (!template) return false;
  return (
    template.oauthProvider === 'google_workspace' ||
    isOfficialGoogleWorkspaceMcpUrl(template.url)
  );
}

export function findGoogleWorkspacePresetByUrl(
  rawUrl: string,
): ConnectorCatalogTemplate | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  return GOOGLE_WORKSPACE_PRESETS.find((preset) => preset.url === trimmed);
}

function parseHttpOrigin(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // Ignore non-URL or opaque origins (e.g. file:// in Electron renderer)
  }
  return undefined;
}

/**
 * Resolves the HTTP(S) origin used for OAuth callbacks. Prefers an explicit
 * server origin (needed by Desktop where `window.location` may be `file://`)
 * and falls back to `window.location.origin` on Web.
 */
export function resolveOAuthClientOrigin(
  preferredOrigin?: string,
): string | undefined {
  const fromPreferred = parseHttpOrigin(preferredOrigin);
  if (fromPreferred) return fromPreferred;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return parseHttpOrigin(window.location.origin);
  }
  return undefined;
}

export function buildOAuthCallbackUri(preferredOrigin?: string): string {
  const origin = resolveOAuthClientOrigin(preferredOrigin);
  return origin ? `${origin}${OAUTH_CALLBACK_PATH}` : OAUTH_CALLBACK_PATH;
}

export type PreparedConnectorOAuthStart =
  | { readonly ok: true; readonly params: ConnectorsOAuthStartParams }
  | { readonly ok: false; readonly error: string };

/**
 * Validates Google Workspace BYO credentials and builds the shared
 * `connectors.oauth.start` payload across picker, modal form, and inline card.
 */
export function buildConnectorOAuthStartParams(input: {
  readonly existingConnectorId?: string;
  readonly name?: string;
  readonly slug?: string;
  readonly transport?: McpConnectorTransport;
  readonly url?: string;
  readonly approvalMode?: McpConnectorApprovalMode;
  readonly mountBotId?: string;
  readonly sessionId?: string;
  readonly isGoogleWorkspace: boolean;
  readonly isProviderConfigured: boolean;
  readonly matchedGooglePreset?: Pick<ConnectorCatalogTemplate, 'oauthScopes'>;
  readonly scopeLevel: ConnectorOAuthScopeLevel;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly callbackOrigin?: string;
}): PreparedConnectorOAuthStart {
  const trimmedClientId = input.clientId.trim();
  const trimmedClientSecret = input.clientSecret.trim();
  if (
    input.isGoogleWorkspace &&
    !input.existingConnectorId &&
    !input.isProviderConfigured &&
    !trimmedClientId
  ) {
    return {
      ok: false,
      error:
        '当前服务未预配置 Google OAuth，请先填写你的 Google Cloud OAuth Client ID',
    };
  }

  const clientOrigin = resolveOAuthClientOrigin(input.callbackOrigin);
  const scope = input.isGoogleWorkspace
    ? input.matchedGooglePreset?.oauthScopes?.[input.scopeLevel]
    : undefined;
  const common = {
    ...(clientOrigin ? { clientOrigin } : {}),
    ...(scope ? { scope } : {}),
    ...(trimmedClientId ? { clientId: trimmedClientId } : {}),
    ...(trimmedClientSecret ? { clientSecret: trimmedClientSecret } : {}),
    ...(input.mountBotId ? { mountBotId: input.mountBotId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  };

  if (input.existingConnectorId) {
    return {
      ok: true,
      params: { connectorId: input.existingConnectorId, ...common },
    };
  }

  const trimmedSlug = input.slug?.trim();
  return {
    ok: true,
    params: {
      name: input.name ?? '',
      ...(trimmedSlug ? { slug: trimmedSlug } : {}),
      ...(input.transport ? { transport: input.transport } : {}),
      url: input.url ?? '',
      approvalMode: input.approvalMode ?? 'write_only',
      ...common,
    },
  };
}

/**
 * Auto-prepends `Bearer ` when a user pastes a raw token (no whitespace) into
 * an `Authorization` header, consistent across inline setup cards and forms.
 */
export function normalizeConnectorHeaderValue(
  key: string,
  raw: string,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (key.trim().toLowerCase() === 'authorization' && !/\s/.test(trimmed)) {
    return `Bearer ${trimmed}`;
  }
  return trimmed;
}
