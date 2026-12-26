import { randomUUID } from 'node:crypto';
import {
  McpConnectorAuthTypeSchema,
  McpConnectorTransportSchema,
  type McpConnectorAuthType,
} from '@bots/protocol';
import { z } from 'zod';
import { detectRemoteMcpAuthType } from '../connectors/oauth-helpers.js';
import {
  ConnectorValidationError,
  deriveConnectorSlug,
  validateConnectorUrl,
} from '../connectors/validation.js';
import { ConnectorNotFoundError } from '../repositories/types.js';
import type {
  SelfConfigToolContext,
  SelfConfigToolResult,
} from './self-config-mcp.js';

interface BuiltinConnectorPreset {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly transport: 'http' | 'sse';
  readonly url: string;
  readonly authType: McpConnectorAuthType;
  readonly requiresAuth: boolean;
}

const BUILTIN_PRESETS: Readonly<Record<string, BuiltinConnectorPreset>> = {
  context7: {
    id: 'context7',
    name: 'Context7',
    slug: 'context7',
    transport: 'http',
    url: 'https://mcp.context7.com/mcp',
    authType: 'headers',
    requiresAuth: false,
  },
  notion: {
    id: 'notion',
    name: 'Notion',
    slug: 'notion',
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    authType: 'oauth2',
    requiresAuth: true,
  },
  sentry: {
    id: 'sentry',
    name: 'Sentry',
    slug: 'sentry',
    transport: 'http',
    url: 'https://mcp.sentry.dev/mcp',
    authType: 'oauth2',
    requiresAuth: true,
  },
  linear: {
    id: 'linear',
    name: 'Linear',
    slug: 'linear',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    authType: 'oauth2',
    requiresAuth: true,
  },
  github: {
    id: 'github',
    name: 'GitHub',
    slug: 'github',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    authType: 'headers',
    requiresAuth: true,
  },
  supabase: {
    id: 'supabase',
    name: 'Supabase',
    slug: 'supabase',
    transport: 'http',
    url: 'https://mcp.supabase.com/mcp',
    authType: 'headers',
    requiresAuth: true,
  },
};

export const ListConnectorsShape = {};

export const SetBotConnectorsShape = {
  botId: z.string().trim().min(1).optional(),
  connectorIds: z.array(z.string().trim().min(1)).max(50),
  continueAfterApply: z.boolean().optional(),
};

export const SetupConnectorShape = {
  templateId: z
    .enum(['context7', 'notion', 'sentry', 'linear', 'github', 'supabase'])
    .optional(),
  name: z.string().trim().min(1).max(100).optional(),
  slug: z.string().trim().min(1).max(64).optional(),
  transport: McpConnectorTransportSchema.optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  authType: McpConnectorAuthTypeSchema.optional(),
  requiresAuth: z.boolean().optional(),
  botId: z.string().trim().min(1).optional(),
  reason: z.string().trim().max(300).optional(),
  continueAfterApply: z.boolean().optional(),
};

const SetBotConnectorsSchema = z.object(SetBotConnectorsShape);
const SetupConnectorSchema = z.object(SetupConnectorShape);

export async function handleListConnectors(
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const [connectors, bots] = await Promise.all([
    ctx.repository.listConnectorsByUserId(ctx.userId),
    ctx.repository.listBotsByUserId(ctx.userId),
  ]);
  const mountedBotIdsByConnectorId = new Map<string, string[]>();
  for (const bot of bots) {
    for (const connectorId of bot.connectorIds ?? []) {
      const list = mountedBotIdsByConnectorId.get(connectorId);
      if (list) {
        list.push(bot.id);
      } else {
        mountedBotIdsByConnectorId.set(connectorId, [bot.id]);
      }
    }
  }
  return {
    ok: true,
    code: 'CONNECTORS_LISTED',
    message: `Found ${connectors.length} connector(s).`,
    data: {
      connectors: connectors.map((c) => {
        const mountedBotIds = mountedBotIdsByConnectorId.get(c.id) ?? [];
        return {
          id: c.id,
          name: c.name,
          slug: c.slug,
          transport: c.transport,
          authType: c.authType,
          oauthStatus: c.oauthStatus,
          enabled: c.enabled,
          approvalMode: c.approvalMode,
          mountedOnCurrentBot: mountedBotIds.includes(ctx.currentBotId),
          mountedBotIds,
        };
      }),
    },
  };
}

export async function handleSetBotConnectors(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = SetBotConnectorsSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const targetBotId = parsed.data.botId ?? ctx.currentBotId;
  let updated;
  try {
    updated = await ctx.repository.setBotConnectors(
      targetBotId,
      ctx.userId,
      parsed.data.connectorIds,
    );
  } catch (err) {
    if (err instanceof ConnectorNotFoundError) {
      return {
        ok: false,
        code: 'CONNECTOR_NOT_FOUND',
        message: err.message,
      };
    }
    throw err;
  }
  if (!updated) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${targetBotId}`,
    };
  }
  await ctx.onBotMutated?.(updated.id);
  if (parsed.data.continueAfterApply) {
    ctx.onContinuationRequested?.();
  }
  const bots = await ctx.repository.listBotsByUserId(ctx.userId);
  ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  return {
    ok: true,
    code: 'BOT_CONNECTORS_UPDATED',
    message: `Updated mounted connectors for Bot "${updated.name}". Newly mounted connectors will be active starting on the next turn.`,
    data: { bot: updated },
  };
}

async function mountConnectorOnBot(
  botId: string,
  connectorId: string,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult | null> {
  let updated;
  try {
    updated = await ctx.repository.attachConnectorToBot(
      botId,
      ctx.userId,
      connectorId,
    );
  } catch (err) {
    if (err instanceof ConnectorNotFoundError) {
      return {
        ok: false,
        code: 'CONNECTOR_NOT_FOUND',
        message: err.message,
      };
    }
    throw err;
  }
  if (updated) {
    await ctx.onBotMutated?.(updated.id);
    const bots = await ctx.repository.listBotsByUserId(ctx.userId);
    ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  }
  return null;
}

export async function handleSetupConnector(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = SetupConnectorSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  const preset = parsed.data.templateId
    ? BUILTIN_PRESETS[parsed.data.templateId]
    : undefined;
  const targetBotId = parsed.data.botId ?? ctx.currentBotId;
  const name = parsed.data.name ?? preset?.name;
  const transport = parsed.data.transport ?? preset?.transport ?? 'http';
  const rawUrl = parsed.data.url ?? preset?.url;
  let authType = parsed.data.authType ?? preset?.authType ?? 'headers';
  let requiresAuth = parsed.data.requiresAuth ?? preset?.requiresAuth ?? true;

  // Auto-detect auth requirement for custom remote MCP URLs when not specified.
  if (
    !preset &&
    rawUrl &&
    parsed.data.authType === undefined &&
    parsed.data.requiresAuth === undefined &&
    process.env.NODE_ENV !== 'test'
  ) {
    try {
      const validated = validateConnectorUrl(
        rawUrl,
        process.env.NODE_ENV !== 'production',
      );
      const detected = await detectRemoteMcpAuthType(
        validated,
        process.env.NODE_ENV !== 'production',
      );
      if (detected === 'none') {
        authType = 'headers';
        requiresAuth = false;
      } else if (detected === 'oauth2') {
        authType = 'oauth2';
        requiresAuth = true;
      }
    } catch {
      // Let downstream URL validation handle invalid URLs.
    }
  }

  let slug: string | undefined;
  if (preset) {
    slug = preset.slug;
  } else if (name || parsed.data.slug) {
    try {
      slug = deriveConnectorSlug(name ?? 'connector', parsed.data.slug);
    } catch (err) {
      if (err instanceof ConnectorValidationError) {
        return { ok: false, code: 'VALIDATION_ERROR', message: err.message };
      }
      throw err;
    }
  }

  // 1. If already registered on account, mount immediately.
  if (slug) {
    const existingList = await ctx.repository.listConnectorsByUserId(ctx.userId);
    const existing = existingList.find((c) => c.slug === slug);
    if (existing) {
      const mountError = await mountConnectorOnBot(targetBotId, existing.id, ctx);
      if (mountError) return mountError;
      if (parsed.data.continueAfterApply) {
        ctx.onContinuationRequested?.();
      }
      return {
        ok: true,
        code: 'CONNECTOR_MOUNTED',
        message: `Connector "${existing.name}" is already registered and has been mounted to this Bot. Its tools will be callable on the next turn.`,
        data: { connector: existing },
      };
    }
  }

  // 2. No-auth connector with URL: register & mount directly in one step.
  if (!requiresAuth && name && rawUrl && slug) {
    let validatedUrl: string;
    try {
      validatedUrl = validateConnectorUrl(
        rawUrl,
        process.env.NODE_ENV !== 'production',
      );
    } catch (err) {
      if (err instanceof ConnectorValidationError) {
        return { ok: false, code: 'VALIDATION_ERROR', message: err.message };
      }
      throw err;
    }
    const created = await ctx.repository.createConnector({
      userId: ctx.userId,
      name,
      slug,
      transport,
      url: validatedUrl,
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const connectors = await ctx.repository.listConnectorsByUserId(ctx.userId);
    ctx.registry.broadcastToUser(ctx.userId, 'connectors.updated', {
      connectors,
    });
    const mountError = await mountConnectorOnBot(targetBotId, created.id, ctx);
    if (mountError) return mountError;
    if (parsed.data.continueAfterApply) {
      ctx.onContinuationRequested?.();
    }
    return {
      ok: true,
      code: 'CONNECTOR_CREATED_AND_MOUNTED',
      message: `Registered and mounted "${created.name}" (${created.url}). Its tools will be active on the next turn.`,
      data: { connector: created },
    };
  }

  // 3. Requires credentials (or custom URL input): open prefilled secure dialog in UI.
  const requestId = randomUUID();
  const originSessionId = ctx.sessionId ?? targetBotId;
  ctx.onConnectorSetupPrompted?.({
    sessionId: originSessionId,
    botId: targetBotId,
  });
  ctx.registry.broadcastToUser(ctx.userId, 'connectors.setup.requested', {
    requestId,
    botId: targetBotId,
    sessionId: originSessionId,
    ...(preset ? { templateId: preset.id } : {}),
    ...(name ? { name } : {}),
    ...(slug ? { slug } : {}),
    transport,
    ...(rawUrl ? { url: rawUrl } : {}),
    authType,
    requiresAuth,
    ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
  });

  const authSummary =
    authType === 'oauth2'
      ? 'Once the user clicks Authorize in the inline card and completes browser OAuth 2.1 login, tokens will be encrypted and automatically mounted to this Bot.'
      : 'Once the user enters their API token and clicks Save on that card, credentials will be encrypted and automatically mounted to this Bot.';

  return {
    ok: true,
    code: 'CONNECTOR_SETUP_PROMPTED',
    message: `Displayed an inline connector setup card directly above the composer${name ? ` prefilled for "${name}"` : ''}. ${authSummary} Remember: remote HTTP/SSE MCP supports OAuth 2.1 (PKCE + DCR) and API Token/Header auth; local stdio MCP is not supported.`,
    data: { requestId, templateId: preset?.id, name, botId: targetBotId, authType },
  };
}
