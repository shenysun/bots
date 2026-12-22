import { tool } from '@anthropic-ai/claude-agent-sdk';
import {
  McpConnectorApprovalModeSchema,
  McpConnectorTransportSchema,
} from '@bots/protocol';
import { z } from 'zod';
import { decryptConnectorHeaders } from '../connectors/crypto.js';
import {
  probeMcpConnector,
  recordConnectorToolHints,
} from '../connectors/probe.js';
import {
  ConnectorValidationError,
  validateConnectorUrl,
} from '../connectors/validation.js';
import {
  ListConnectorsShape,
  SetBotConnectorsShape,
  SetupConnectorShape,
} from './self-config-connector-tools.js';
import type {
  SelfConfigToolContext,
  SelfConfigToolDispatcher,
  SelfConfigToolResult,
} from './self-config-mcp.js';

export const UpdateConnectorShape = {
  connectorId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(100).optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  transport: McpConnectorTransportSchema.optional(),
  approvalMode: McpConnectorApprovalModeSchema.optional(),
  enabled: z.boolean().optional(),
};

export const TestConnectorShape = {
  connectorId: z.string().trim().min(1).max(64),
};

export const DeleteConnectorShape = {
  connectorId: z.string().trim().min(1).max(64),
  userConfirmed: z.literal(true),
};

const UpdateConnectorSchema = z
  .object(UpdateConnectorShape)
  .refine(
    (v) =>
      v.name !== undefined ||
      v.url !== undefined ||
      v.transport !== undefined ||
      v.approvalMode !== undefined ||
      v.enabled !== undefined,
    { message: 'At least one field must be provided to update_connector' },
  );
const TestConnectorSchema = z.object(TestConnectorShape);
const DeleteConnectorSchema = z.object(DeleteConnectorShape);

export async function handleUpdateConnector(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = UpdateConnectorSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  let validatedUrl: string | undefined;
  if (parsed.data.url !== undefined) {
    try {
      validatedUrl = validateConnectorUrl(
        parsed.data.url,
        ctx.allowInsecureLocalhost ?? process.env.NODE_ENV !== 'production',
      );
    } catch (err) {
      if (err instanceof ConnectorValidationError) {
        return { ok: false, code: 'VALIDATION_ERROR', message: err.message };
      }
      throw err;
    }
  }

  const updated = await ctx.repository.updateConnector(
    parsed.data.connectorId,
    ctx.userId,
    {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(validatedUrl !== undefined ? { url: validatedUrl } : {}),
      ...(parsed.data.transport !== undefined
        ? { transport: parsed.data.transport }
        : {}),
      ...(parsed.data.approvalMode !== undefined
        ? { approvalMode: parsed.data.approvalMode }
        : {}),
      ...(parsed.data.enabled !== undefined
        ? { enabled: parsed.data.enabled }
        : {}),
    },
  );
  if (!updated) {
    return {
      ok: false,
      code: 'CONNECTOR_NOT_FOUND',
      message: `Connector not found: ${parsed.data.connectorId}`,
    };
  }
  const connectors = await ctx.repository.listConnectorsByUserId(ctx.userId);
  ctx.registry.broadcastToUser(ctx.userId, 'connectors.updated', {
    connectors,
  });
  return {
    ok: true,
    code: 'CONNECTOR_UPDATED',
    message: `Updated connector "${updated.name}" (enabled=${updated.enabled}, approvalMode=${updated.approvalMode}).`,
    data: { connector: updated },
  };
}

export async function handleTestConnector(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = TestConnectorSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  const records = await ctx.repository.listConnectorRecordsByIds(ctx.userId, [
    parsed.data.connectorId,
  ]);
  const record = records[0];
  if (!record) {
    return {
      ok: false,
      code: 'CONNECTOR_NOT_FOUND',
      message: `Connector not found: ${parsed.data.connectorId}`,
    };
  }

  let headers: Record<string, string> = {};
  if (record.authType === 'oauth2' && ctx.connectorOAuthService) {
    try {
      headers = await ctx.connectorOAuthService.resolveConnectorHeaders(record);
    } catch (err) {
      return {
        ok: true,
        code: 'CONNECTOR_TESTED',
        message: `Connector "${record.name}" OAuth authorization is invalid or expired.`,
        data: {
          ok: false,
          latencyMs: 0,
          tools: [],
          error:
            err instanceof Error
              ? err.message
              : 'OAuth authorization is invalid or expired.',
        },
      };
    }
  } else if (record.encryptedHeaders && ctx.connectorEncryptionKey) {
    headers = decryptConnectorHeaders(
      record.encryptedHeaders,
      ctx.connectorEncryptionKey,
    );
  }

  const result = await probeMcpConnector({
    transport: record.transport,
    autoNegotiate: true,
    url: record.url,
    headers,
  });
  if (result.ok) {
    if (result.transport && result.transport !== record.transport) {
      const updated = await ctx.repository.updateConnector(
        record.id,
        ctx.userId,
        { transport: result.transport },
      );
      if (updated) {
        recordConnectorToolHints(updated, result.tools);
        const connectors = await ctx.repository.listConnectorsByUserId(
          ctx.userId,
        );
        ctx.registry.broadcastToUser(ctx.userId, 'connectors.updated', {
          connectors,
        });
      }
    } else {
      recordConnectorToolHints(record, result.tools);
    }
  }

  return {
    ok: true,
    code: 'CONNECTOR_TESTED',
    message: result.ok
      ? `Connected to "${record.name}" via ${result.transport ?? record.transport} (${result.tools.length} tool(s), ${result.latencyMs}ms).`
      : `Failed to connect to "${record.name}": ${result.error ?? 'Unknown error'}`,
    data: result,
  };
}

export async function handleDeleteConnector(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = DeleteConnectorSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'delete_connector requires a valid connectorId and userConfirmed: true after explicit verbal confirmation from the user.',
    };
  }

  const deleted = await ctx.repository.deleteConnector(
    parsed.data.connectorId,
    ctx.userId,
  );
  if (!deleted) {
    return {
      ok: false,
      code: 'CONNECTOR_NOT_FOUND',
      message: `Connector not found: ${parsed.data.connectorId}`,
    };
  }

  const [connectors, bots] = await Promise.all([
    ctx.repository.listConnectorsByUserId(ctx.userId),
    ctx.repository.listBotsByUserId(ctx.userId),
  ]);
  ctx.registry.broadcastToUser(ctx.userId, 'connectors.updated', {
    connectors,
  });
  ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });

  return {
    ok: true,
    code: 'CONNECTOR_DELETED',
    message: `Deleted connector ${parsed.data.connectorId} and unmounted it from all Bots.`,
    data: { deleted: true, connectorId: parsed.data.connectorId },
  };
}

export function createSelfConfigConnectorMcpTools(
  dispatcher: SelfConfigToolDispatcher,
  toMcpResult: (result: SelfConfigToolResult) => {
    content: Array<{ type: 'text'; text: string }>;
    isError: boolean;
  },
) {
  return [
    tool(
      'list_connectors',
      'List all external MCP connectors configured on the user account (including id, name, slug, enabled status, approvalMode, and whether mounted on the current Bot).',
      ListConnectorsShape,
      async () => toMcpResult(await dispatcher.invoke('list_connectors', {})),
    ),
    tool(
      'set_bot_connectors',
      'Mount or unmount external MCP connectors for a Bot (defaults to the current Bot). Call list_connectors first if you need exact connectorIds. Newly mounted connectors take effect on the next turn.',
      SetBotConnectorsShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('set_bot_connectors', args)),
    ),
    tool(
      'setup_connector',
      'Add or set up an external remote MCP connector for the user and mount it to a Bot. For built-in no-auth templates (context7) or no-auth URLs, this registers and mounts immediately. For credentialed templates (github, linear, supabase) or custom MCPs requiring a Bearer token/header, this opens a prefilled secure setup dialog directly in the user UI so the user only enters their token and clicks Save (auto-mounted upon save).',
      SetupConnectorShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('setup_connector', args)),
    ),
    tool(
      'update_connector',
      'Update an external MCP connector on the user account (name, url, transport, approvalMode, or enabled to enable/disable it).',
      UpdateConnectorShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('update_connector', args)),
    ),
    tool(
      'test_connector',
      'Probe/test connectivity of an existing external MCP connector, auto-negotiating Streamable HTTP / SSE transport if needed and returning discovered tools.',
      TestConnectorShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('test_connector', args)),
    ),
    tool(
      'delete_connector',
      'Delete an external MCP connector from the user account and unmount it from all Bots. IMPORTANT: You MUST ask the user for explicit verbal confirmation in conversation first before calling this tool with userConfirmed: true.',
      DeleteConnectorShape,
      async (args) =>
        toMcpResult(await dispatcher.invoke('delete_connector', args)),
    ),
  ];
}
