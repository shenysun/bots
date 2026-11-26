import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import { TargetPreferenceSchema } from '@bots/protocol';
import { z } from 'zod';
import {
  DefaultBotProtectedError,
  type BotsRepository,
} from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/gateway.js';

export const SELF_CONFIG_MCP_SERVER_NAME = 'self_config';

export const SELF_CONFIG_TOOL_NAMES = [
  'update_self_bot',
  'create_bot',
  'reset_self_bot',
  'delete_bot',
] as const;

export type SelfConfigToolName = (typeof SELF_CONFIG_TOOL_NAMES)[number];

export const SELF_CONFIG_ALLOWED_MCP_TOOLS = SELF_CONFIG_TOOL_NAMES.map(
  (name) => `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__${name}`,
);

export const UpdateSelfBotShape = {
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  avatar: z.string().trim().min(1).max(64).optional(),
  systemPrompt: z.string().trim().min(1).max(16_000).optional(),
  memoryNotes: z.string().max(16_000).optional(),
  executionEnabled: z.boolean().optional(),
  webSearchEnabled: z.boolean().optional(),
  targetPreference: TargetPreferenceSchema.optional(),
};

export const CreateBotShape = {
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  avatar: z.string().trim().min(1).max(64).optional(),
  systemPrompt: z.string().trim().min(1).max(16_000),
  memoryNotes: z.string().max(16_000).optional(),
  executionEnabled: z.boolean().optional(),
  webSearchEnabled: z.boolean().optional(),
  targetPreference: TargetPreferenceSchema.optional(),
  initialThreadTitle: z.string().trim().min(1).max(200).optional(),
};

export const ResetSelfBotShape = {
  confirmReset: z.boolean().optional(),
};

export const DeleteBotShape = {
  botId: z.string().trim().min(1).max(64),
  userConfirmed: z.literal(true),
};

const UpdateSelfBotSchema = z
  .object(UpdateSelfBotShape)
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.avatar !== undefined ||
      v.systemPrompt !== undefined ||
      v.memoryNotes !== undefined ||
      v.executionEnabled !== undefined ||
      v.webSearchEnabled !== undefined ||
      v.targetPreference !== undefined,
    { message: 'At least one field must be provided to update_self_bot' },
  );

const CreateBotSchema = z.object(CreateBotShape);
const ResetSelfBotSchema = z.object(ResetSelfBotShape);
const DeleteBotSchema = z.object(DeleteBotShape);

export interface SelfConfigToolContext {
  userId: string;
  currentBotId: string;
  repository: BotsRepository;
  registry: WsConnectionRegistry;
  onBotMutated?: (botId: string) => Promise<void> | void;
}

export interface SelfConfigToolResult {
  ok: boolean;
  code: string;
  message: string;
  data?: unknown;
}

export interface SelfConfigToolDispatcher {
  invoke(
    name: SelfConfigToolName,
    rawArgs: unknown,
  ): Promise<SelfConfigToolResult>;
}

function toMcpResult(result: SelfConfigToolResult) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    isError: !result.ok,
  };
}

async function handleUpdateSelfBot(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = UpdateSelfBotSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const updated = await ctx.repository.updateBot(
    ctx.currentBotId,
    ctx.userId,
    parsed.data,
  );
  if (!updated) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${ctx.currentBotId}`,
    };
  }
  await ctx.onBotMutated?.(updated.id);
  const bots = await ctx.repository.listBotsByUserId(ctx.userId);
  ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  return {
    ok: true,
    code: 'BOT_UPDATED',
    message: `Updated Bot "${updated.name}".`,
    data: { bot: updated },
  };
}

async function handleCreateBot(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = CreateBotSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const created = await ctx.repository.createDerivedBotWithInitialThread({
    userId: ctx.userId,
    ...parsed.data,
  });
  ctx.registry.broadcastToUser(ctx.userId, 'bots.created', {
    bot: created.bot,
    initialThread: created.initialThread,
  });
  return {
    ok: true,
    code: 'BOT_CREATED',
    message: `Created derived Bot "${created.bot.name}" with initial thread "${created.initialThread.title}".`,
    data: created,
  };
}

async function handleResetSelfBot(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = ResetSelfBotSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const reset = await ctx.repository.resetBotToDefaults(
    ctx.currentBotId,
    ctx.userId,
  );
  if (!reset) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${ctx.currentBotId}`,
    };
  }
  await ctx.onBotMutated?.(reset.id);
  const bots = await ctx.repository.listBotsByUserId(ctx.userId);
  ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  return {
    ok: true,
    code: 'BOT_RESET',
    message: `Reset Bot "${reset.name}" to factory defaults and cleared memoryNotes.`,
    data: { bot: reset },
  };
}

async function handleDeleteBot(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = DeleteBotSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'delete_bot requires a valid botId and userConfirmed: true after explicit verbal confirmation from the user.',
    };
  }

  const target = await ctx.repository.findBotByIdForUser(
    parsed.data.botId,
    ctx.userId,
  );
  if (!target) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${parsed.data.botId}`,
    };
  }
  if (target.isDefault) {
    return {
      ok: false,
      code: 'DEFAULT_BOT_PROTECTED',
      message:
        'The default main Bot cannot be deleted. Offer or run reset_self_bot to restore factory defaults and clear memoryNotes instead.',
    };
  }

  try {
    const deleted = await ctx.repository.deleteBot(target.id, ctx.userId);
    if (!deleted) {
      return {
        ok: false,
        code: 'BOT_NOT_FOUND',
        message: `Bot not found: ${target.id}`,
      };
    }
  } catch (err) {
    if (err instanceof DefaultBotProtectedError) {
      return {
        ok: false,
        code: 'DEFAULT_BOT_PROTECTED',
        message:
          'The default main Bot cannot be deleted. Offer or run reset_self_bot to restore factory defaults and clear memoryNotes instead.',
      };
    }
    throw err;
  }

  await ctx.onBotMutated?.(target.id);
  ctx.registry.broadcastToUser(ctx.userId, 'bots.deleted', {
    botId: target.id,
  });
  return {
    ok: true,
    code: 'BOT_DELETED',
    message: `Soft-deleted derived Bot "${target.name}".`,
    data: { botId: target.id },
  };
}

export function createSelfConfigToolDispatcher(
  ctx: SelfConfigToolContext,
): SelfConfigToolDispatcher {
  return {
    async invoke(name, rawArgs) {
      switch (name) {
        case 'update_self_bot':
          return handleUpdateSelfBot(rawArgs, ctx);
        case 'create_bot':
          return handleCreateBot(rawArgs, ctx);
        case 'reset_self_bot':
          return handleResetSelfBot(rawArgs, ctx);
        case 'delete_bot':
          return handleDeleteBot(rawArgs, ctx);
      }
    },
  };
}

export function createSelfConfigMcpServer(
  ctx: SelfConfigToolContext,
): McpSdkServerConfigWithInstance {
  const dispatcher = createSelfConfigToolDispatcher(ctx);

  return createSdkMcpServer({
    name: SELF_CONFIG_MCP_SERVER_NAME,
    version: '1.0.0',
    alwaysLoad: true,
    tools: [
      tool(
        'update_self_bot',
        'Incrementally update the current Bot configuration (name, description, avatar, systemPrompt, cross-thread memoryNotes, executionEnabled, webSearchEnabled, targetPreference).',
        UpdateSelfBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('update_self_bot', args)),
      ),
      tool(
        'create_bot',
        'Create a new derived specialist Bot (isDefault=false) for the current user and initialize its first Thread.',
        CreateBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('create_bot', args)),
      ),
      tool(
        'reset_self_bot',
        'Reset the current Bot back to factory default persona instructions and capability toggles, and clear memoryNotes.',
        ResetSelfBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('reset_self_bot', args)),
      ),
      tool(
        'delete_bot',
        'Soft-delete a derived Bot. IMPORTANT: You MUST ask the user for explicit verbal confirmation in conversation first before calling this tool with userConfirmed: true. Never pass userConfirmed: true without prior user agreement. Default main Bot cannot be deleted.',
        DeleteBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('delete_bot', args)),
      ),
    ],
  });
}
