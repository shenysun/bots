import {
  RESERVED_MCP_SERVER_SLUGS,
  type BotDto,
  type McpConnectorApprovalMode,
  type McpConnectorDto,
} from '@bots/protocol';

export type ConnectorRuntimeStateKind =
  | 'conflict'
  | 'disabled'
  | 'pending_auth'
  | 'unauthenticated'
  | 'expired'
  | 'auth_error'
  | 'active';

export type ConnectorRuntimeTone = 'ok' | 'accent' | 'danger' | 'muted';

export interface ConnectorRuntimeState {
  readonly kind: ConnectorRuntimeStateKind;
  readonly tone: ConnectorRuntimeTone;
  readonly label: string;
  readonly dotClass: string;
  readonly badgeClass: string;
  readonly detail?: string;
}

const RESERVED_SLUG_SET: ReadonlySet<string> = new Set(
  RESERVED_MCP_SERVER_SLUGS,
);

const TONE_CLASSES: Readonly<
  Record<ConnectorRuntimeTone, { readonly dotClass: string; readonly badgeClass: string }>
> = {
  ok: {
    dotClass: 'bg-ok',
    badgeClass: 'bg-ok-soft text-ok-foreground',
  },
  accent: {
    dotClass: 'bg-accent',
    badgeClass: 'bg-accent-soft text-accent',
  },
  danger: {
    dotClass: 'bg-danger',
    badgeClass: 'bg-danger-soft text-danger-foreground',
  },
  muted: {
    dotClass: 'bg-ink-muted',
    badgeClass: 'bg-ink/[0.06] text-ink-muted',
  },
};

function makeState(
  kind: ConnectorRuntimeStateKind,
  tone: ConnectorRuntimeTone,
  label: string,
  detail?: string,
): ConnectorRuntimeState {
  return {
    kind,
    tone,
    label,
    ...TONE_CLASSES[tone],
    ...(detail ? { detail } : {}),
  };
}

export function resolveConnectorRuntimeState(
  connector: Pick<McpConnectorDto, 'enabled' | 'authType' | 'oauthStatus' | 'slug'>,
): ConnectorRuntimeState {
  if (RESERVED_SLUG_SET.has(connector.slug.trim().toLowerCase())) {
    return makeState(
      'conflict',
      'danger',
      '名称冲突',
      '标识与系统内置服务名称冲突，无法在运行时生效，请删除后重新创建。',
    );
  }
  if (!connector.enabled) {
    return makeState('disabled', 'muted', '已停用');
  }
  if (connector.authType === 'oauth2') {
    switch (connector.oauthStatus) {
      case 'pending':
        return makeState('pending_auth', 'accent', '等待授权');
      case 'none':
        return makeState('unauthenticated', 'danger', '未授权');
      case 'expired':
        return makeState('expired', 'danger', 'OAuth 已过期');
      case 'error':
        return makeState('auth_error', 'danger', '授权失败');
      case 'connected':
        break;
    }
  }
  return makeState('active', 'ok', '已生效');
}

export function formatApprovalMode(mode: McpConnectorApprovalMode): string {
  switch (mode) {
    case 'always_ask':
      return '每次审批';
    case 'write_only':
      return '写入审批';
    case 'auto_allow':
      return '自动放行';
  }
}

export function resolveBotsMountingConnector(
  connectorId: string,
  bots: readonly BotDto[],
): BotDto[] {
  if (!connectorId || bots.length === 0) {
    return [];
  }
  return bots.filter((bot) => (bot.connectorIds ?? []).includes(connectorId));
}
