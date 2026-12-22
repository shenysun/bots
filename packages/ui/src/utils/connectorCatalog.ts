import type {
  McpConnectorAuthType,
  McpConnectorTransport,
} from '@bots/protocol';

export interface ConnectorCatalogTemplate {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly transport: McpConnectorTransport;
  readonly url: string;
  readonly authType: McpConnectorAuthType;
  readonly requiresAuth: boolean;
  readonly defaultHeaderKey?: string;
  readonly tokenPlaceholder?: string;
  readonly authHint: string;
}

/**
 * Curated official remote MCP templates supporting no-auth, OAuth 2.1
 * (PKCE + Dynamic Client Registration), or standard Bearer token headers.
 */
export const CONNECTOR_CATALOG: readonly ConnectorCatalogTemplate[] = [
  {
    id: 'context7',
    name: 'Context7',
    slug: 'context7',
    description: '实时检索主流开源库与框架的最新版官方文档和代码示例。',
    transport: 'http',
    url: 'https://mcp.context7.com/mcp',
    authType: 'headers',
    requiresAuth: false,
    authHint: '免鉴权，点一下即可直接添加并测试连通性。',
  },
  {
    id: 'notion',
    name: 'Notion',
    slug: 'notion',
    description: '搜索、阅读与编辑你的 Notion 页面、数据库和工作区笔记。',
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    authType: 'oauth2',
    requiresAuth: true,
    authHint: '支持 OAuth 2.1 一键浏览器登录授权，自动加密保存并续期令牌。',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    slug: 'sentry',
    description: '排查线上报错堆栈、Issue 趋势与项目性能指标。',
    transport: 'http',
    url: 'https://mcp.sentry.dev/mcp',
    authType: 'oauth2',
    requiresAuth: true,
    authHint: '支持 OAuth 2.1 一键浏览器登录授权，自动加密保存并续期令牌。',
  },
  {
    id: 'linear',
    name: 'Linear',
    slug: 'linear',
    description: '查询与更新 Linear 团队的 Issue、项目进度与周期计划。',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    authType: 'oauth2',
    requiresAuth: true,
    defaultHeaderKey: 'Authorization',
    tokenPlaceholder: 'Bearer lin_api_...',
    authHint: '推荐通过 OAuth 2.1 一键授权，也可切换手动填入 Personal API Key。',
  },
  {
    id: 'github',
    name: 'GitHub',
    slug: 'github',
    description: '读取与操作仓库代码、Issue、Pull Request 与工作流状态。',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    authType: 'headers',
    requiresAuth: true,
    defaultHeaderKey: 'Authorization',
    tokenPlaceholder: 'Bearer ghp_...',
    authHint: '填入 GitHub Personal Access Token（以 Bearer 开头）。',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    slug: 'supabase',
    description: '检查与管理 Supabase 项目表结构、SQL 查询与边缘函数。',
    transport: 'http',
    url: 'https://mcp.supabase.com/mcp',
    authType: 'headers',
    requiresAuth: true,
    defaultHeaderKey: 'Authorization',
    tokenPlaceholder: 'Bearer sbp_...',
    authHint: '在 Supabase Account → Access Tokens 生成令牌（以 Bearer 开头）。',
  },
];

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
