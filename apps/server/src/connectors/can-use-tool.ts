import type {
  CanUseTool,
  McpHttpServerConfig,
  McpSSEServerConfig,
} from '@anthropic-ai/claude-agent-sdk';
import type { TaintSource } from '@bots/protocol';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { McpConnectorRecord } from '../repositories/types.js';
import { decryptConnectorHeaders } from './crypto.js';
import type { ConnectorOAuthService } from './oauth-service.js';
import { isReadOnlyMcpTool, isReservedMcpServerSlug } from './validation.js';

export type ExternalMcpServerConfig = McpHttpServerConfig | McpSSEServerConfig;

export interface ExternalMcpRuntimeConfig {
  readonly servers: Record<string, ExternalMcpServerConfig>;
  readonly connectorsBySlug: ReadonlyMap<string, McpConnectorRecord>;
}

export interface ExternalMcpApprovalContext {
  readonly userId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly connectorsBySlug: ReadonlyMap<string, McpConnectorRecord>;
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly toolReadOnlyHints?: ReadonlyMap<string, ReadonlyMap<string, boolean>>;
  readonly resolveToolReadOnlyHint?: (
    connector: McpConnectorRecord,
    bareToolName: string,
  ) => boolean | undefined | Promise<boolean | undefined>;
  readonly getTaintSource?: () => TaintSource | undefined;
  readonly onExternalContentRead?: (source: TaintSource) => void;
  readonly onConnectorToolAllowed?: (connector: McpConnectorRecord) => void;
  readonly onRequested: (notice: {
    approvalId: string;
    category: 'external_mcp';
    machineId: string;
    machineLabel: string;
    serverName: string;
    toolName: string;
    summary: string;
    input: Record<string, unknown>;
    expiresAt: string;
    taintSource?: TaintSource;
  }) => void;
  readonly onResolved: (notice: {
    approvalId: string;
    outcome: 'allow_once' | 'allow_for_session' | 'deny' | 'timed_out' | 'cancelled';
  }) => void;
}

/**
 * Builds SDK `mcpServers` entries for a Bot's enabled external connectors.
 */
export function buildExternalMcpRuntimeConfig(
  records: readonly McpConnectorRecord[],
  encryptionKey: Buffer,
): ExternalMcpRuntimeConfig {
  const servers: Record<string, ExternalMcpServerConfig> = {};
  const connectorsBySlug = new Map<string, McpConnectorRecord>();

  for (const record of records) {
    if (!record.enabled || isReservedMcpServerSlug(record.slug)) {
      continue;
    }
    const headers = decryptConnectorHeaders(
      record.encryptedHeaders,
      encryptionKey,
    );
    const hasHeaders = Object.keys(headers).length > 0;
    const base = {
      url: record.url,
      ...(hasHeaders ? { headers } : {}),
    };
    servers[record.slug] =
      record.transport === 'sse'
        ? { type: 'sse', ...base }
        : { type: 'http', ...base };
    connectorsBySlug.set(record.slug, record);
  }

  return { servers, connectorsBySlug };
}

/**
 * Async variant of `buildExternalMcpRuntimeConfig` that resolves and refreshes
 * OAuth 2.1 access tokens for `authType === 'oauth2'` connectors. Unauthorized
 * or expired OAuth connectors are skipped so healthy connectors remain usable.
 */
export async function resolveExternalMcpRuntimeConfig(
  records: readonly McpConnectorRecord[],
  encryptionKey: Buffer,
  oauthService?: ConnectorOAuthService,
): Promise<ExternalMcpRuntimeConfig> {
  const servers: Record<string, ExternalMcpServerConfig> = {};
  const connectorsBySlug = new Map<string, McpConnectorRecord>();

  for (const record of records) {
    if (!record.enabled || isReservedMcpServerSlug(record.slug)) {
      continue;
    }
    let headers: Record<string, string>;
    if (record.authType === 'oauth2') {
      if (!oauthService || record.oauthStatus !== 'connected') {
        continue;
      }
      try {
        headers = await oauthService.resolveConnectorHeaders(record);
      } catch {
        continue;
      }
    } else {
      headers = decryptConnectorHeaders(record.encryptedHeaders, encryptionKey);
    }
    const hasHeaders = Object.keys(headers).length > 0;
    const base = {
      url: record.url,
      ...(hasHeaders ? { headers } : {}),
    };
    servers[record.slug] =
      record.transport === 'sse'
        ? { type: 'sse', ...base }
        : { type: 'http', ...base };
    connectorsBySlug.set(record.slug, record);
  }

  return { servers, connectorsBySlug };
}

function matchConnector(
  toolName: string,
  mcpServerName: string | undefined,
  connectorsBySlug: ReadonlyMap<string, McpConnectorRecord>,
): { connector: McpConnectorRecord; bareToolName: string } | null {
  if (mcpServerName) {
    const byName = connectorsBySlug.get(mcpServerName);
    if (byName) {
      const prefix = `mcp__${byName.slug}__`;
      const bareToolName = toolName.startsWith(prefix)
        ? toolName.slice(prefix.length)
        : toolName;
      return { connector: byName, bareToolName };
    }
  }

  for (const [slug, connector] of connectorsBySlug.entries()) {
    const prefix = `mcp__${slug}__`;
    if (toolName.startsWith(prefix)) {
      return { connector, bareToolName: toolName.slice(prefix.length) };
    }
  }
  return null;
}

/**
 * Classifies whether an external MCP tool is read-only under `write_only`
 * approval mode: honors MCP `ToolAnnotations.readOnlyHint` when present and
 * falls back to the name-prefix heuristic only when `readOnlyHint` is absent.
 */
export function isExternalMcpToolReadOnly(
  toolName: string,
  readOnlyHint?: boolean,
): boolean {
  if (typeof readOnlyHint === 'boolean') {
    return readOnlyHint;
  }
  return isReadOnlyMcpTool(toolName);
}

/**
 * Creates a `CanUseTool` gate for external MCP connectors. In-process SDK
 * servers are always allowed; external MCP tools obey each connector's
 * `approvalMode` and route interactive approvals through `ApprovalCoordinator`.
 */
export function createExternalMcpCanUseTool(
  ctx: ExternalMcpApprovalContext,
): CanUseTool {
  return async (toolName, input, options) => {
    if (options.mcpServer?.source === 'sdk') {
      return { behavior: 'allow', updatedInput: input };
    }
    if (toolName === 'Skill' && !options.mcpServer) {
      return { behavior: 'allow', updatedInput: input };
    }

    const matched = matchConnector(
      toolName,
      options.mcpServer?.name,
      ctx.connectorsBySlug,
    );
    if (!matched) {
      return {
        behavior: 'deny',
        message: `Tool "${toolName}" is not permitted.`,
      };
    }

    const { connector, bareToolName } = matched;
    let taintSource = ctx.getTaintSource?.();
    if (!taintSource && connector.approvalMode === 'auto_allow') {
      ctx.onExternalContentRead?.('external_mcp');
      ctx.onConnectorToolAllowed?.(connector);
      return { behavior: 'allow', updatedInput: input };
    }
    if (!taintSource && connector.approvalMode === 'write_only') {
      const staticHint = ctx.toolReadOnlyHints
        ?.get(connector.slug)
        ?.get(bareToolName);
      const readOnlyHint =
        typeof staticHint === 'boolean'
          ? staticHint
          : await ctx.resolveToolReadOnlyHint?.(connector, bareToolName);
      taintSource = ctx.getTaintSource?.();
      if (!taintSource && isExternalMcpToolReadOnly(toolName, readOnlyHint)) {
        ctx.onExternalContentRead?.('external_mcp');
        ctx.onConnectorToolAllowed?.(connector);
        return { behavior: 'allow', updatedInput: input };
      }
    }

    if (!ctx.approvalCoordinator) {
      return {
        behavior: 'deny',
        message: `Interactive approval is unavailable for "${connector.name}".`,
      };
    }

    try {
      await ctx.approvalCoordinator.requestApproval({
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        machineId: `mcp:${connector.id}`,
        machineLabel: connector.name,
        tool: bareToolName,
        category: 'external_mcp',
        ...(taintSource ? { taintSource } : {}),
        args: input,
        signal: options.signal,
        onRequested: (notice) => {
          ctx.onRequested({
            approvalId: notice.approvalId,
            category: 'external_mcp',
            machineId: notice.machineId,
            machineLabel: notice.machineLabel,
            serverName: connector.slug,
            toolName: notice.tool,
            summary: notice.summary,
            input: notice.input,
            expiresAt: notice.expiresAt,
            ...(notice.taintSource ? { taintSource: notice.taintSource } : {}),
          });
        },
        onResolved: (notice) => {
          ctx.onResolved({
            approvalId: notice.approvalId,
            outcome: notice.outcome,
          });
        },
      });
      ctx.onExternalContentRead?.('external_mcp');
      ctx.onConnectorToolAllowed?.(connector);
      return { behavior: 'allow', updatedInput: input };
    } catch (err) {
      return {
        behavior: 'deny',
        message:
          err instanceof Error
            ? err.message
            : `Execution denied for "${connector.name}".`,
      };
    }
  };
}
