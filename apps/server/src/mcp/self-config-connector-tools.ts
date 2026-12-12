import { randomUUID } from 'node:crypto';
import { McpConnectorTransportSchema } from '@bots/protocol';
import { z } from 'zod';
import {
  ConnectorValidationError,
  deriveConnectorSlug,
  validateConnectorUrl,
} from '../connectors/validation.js';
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
  readonly requiresAuth: boolean;
}

const BUILTIN_PRESETS: Readonly<Record<string, BuiltinConnectorPreset>> = {
  context7: {
    id: 'context7',
    name: 'Context7',
    slug: 'context7',
    transport: 'http',
    url: 'https://mcp.context7.com/mcp',
    requiresAuth: false,
  },
  github: {
    id: 'github',
    name: 'GitHub',
    slug: 'github',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    requiresAuth: true,
  },
  linear: {
    id: 'linear',
    name: 'Linear',
    slug: 'linear',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    requiresAuth: true,
  },
  supabase: {
    id: 'supabase',
    name: 'Supabase',
    slug: 'supabase',
    transport: 'http',
    url: 'https://mcp.supabase.com/mcp',
    requiresAuth: true,
  },
};

export const ListConnectorsShape = {};

export const SetBotConnectorsShape = {
  botId: z.string().trim().min(1).optional(),
  connectorIds: z.array(z.string().trim().min(1)).max(50),
};

export const SetupConnectorShape = {
  templateId: z.enum(['context7', 'github', 'linear', 'supabase']).optional(),
  name: z.string().trim().min(1).max(100).optional(),
  slug: z.string().trim().min(1).max(64).optional(),
  transport: McpConnectorTransportSchema.optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  requiresAuth: z.boolean().optional(),
  botId: z.string().trim().min(1).optional(),
  reason: z.string().trim().max(300).optional(),
};

const SetBotConnectorsSchema = z.object(SetBotConnectorsShape);
const SetupConnectorSchema = z.object(SetupConnectorShape);

export async function handleListConnectors(
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const [connectors, bot] = await Promise.all([
    ctx.repository.listConnectorsByUserId(ctx.userId),
    ctx.repository.findBotByIdForUser(ctx.currentBotId, ctx.userId),
  ]);
  const mountedSet = new Set(bot?.connectorIds ?? []);
  return {
    ok: true,
    code: 'CONNECTORS_LISTED',
    message: `Found ${connectors.length} connector(s).`,
    data: {
      connectors: connectors.map((c) => ({
        id: c.id,
        name: c.name,
        slug: c.slug,
        transport: c.transport,
        enabled: c.enabled,
        approvalMode: c.approvalMode,
        mountedOnCurrentBot: mountedSet.has(c.id),
      })),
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
  const updated = await ctx.repository.setBotConnectors(
    targetBotId,
    ctx.userId,
    parsed.data.connectorIds,
  );
  if (!updated) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${targetBotId}`,
    };
  }
  await ctx.onBotMutated?.(updated.id);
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
): Promise<void> {
  const bot = await ctx.repository.findBotByIdForUser(botId, ctx.userId);
  if (!bot) return;
  const nextIds = Array.from(new Set([...(bot.connectorIds ?? []), connectorId]));
  const updated = await ctx.repository.setBotConnectors(
    botId,
    ctx.userId,
    nextIds,
  );
  if (updated) {
    await ctx.onBotMutated?.(updated.id);
    const bots = await ctx.repository.listBotsByUserId(ctx.userId);
    ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  }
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
  const requiresAuth = parsed.data.requiresAuth ?? preset?.requiresAuth ?? true;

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
      await mountConnectorOnBot(targetBotId, existing.id, ctx);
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
    await mountConnectorOnBot(targetBotId, created.id, ctx);
    return {
      ok: true,
      code: 'CONNECTOR_CREATED_AND_MOUNTED',
      message: `Registered and mounted "${created.name}" (${created.url}). Its tools will be active on the next turn.`,
      data: { connector: created },
    };
  }

  // 3. Requires credentials (or custom URL input): open prefilled secure dialog in UI.
  const requestId = randomUUID();
  ctx.registry.broadcastToUser(ctx.userId, 'connectors.setup.requested', {
    requestId,
    botId: targetBotId,
    ...(preset ? { templateId: preset.id } : {}),
    ...(name ? { name } : {}),
    ...(slug ? { slug } : {}),
    transport,
    ...(rawUrl ? { url: rawUrl } : {}),
    requiresAuth,
    ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
  });

  return {
    ok: true,
    code: 'CONNECTOR_SETUP_PROMPTED',
    message: `Displayed an inline connector setup card directly below this message in the chat stream${name ? ` prefilled for "${name}"` : ''}. Once the user enters their API token and clicks Save on that card, credentials will be encrypted and automatically mounted to this Bot. Remember: only remote HTTP/SSE + API Token/Header auth is supported (do NOT mention OAuth login or a popup modal).`,
    data: { requestId, templateId: preset?.id, name, botId: targetBotId },
  };
}
