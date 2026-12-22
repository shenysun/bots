import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import {
  SELF_CONFIG_MCP_SERVER_NAME,
  TargetPreferenceSchema,
} from '@bots/protocol';
import { z } from 'zod';
import { purgeAttachmentsForScope } from '../attachments/cleanup.js';
import type { AttachmentStorage } from '../attachments/types.js';
import type { ConnectorOAuthService } from '../connectors/oauth-service.js';
import type { MemoryProvider } from '../memory/types.js';
import { deleteGroupMessages } from '../orchestrator/group-history.js';
import {
  DefaultBotProtectedError,
  type BotsRepository,
} from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/gateway.js';
import {
  createSelfConfigConnectorMcpTools,
  handleDeleteConnector,
  handleTestConnector,
  handleUpdateConnector,
} from './self-config-connector-lifecycle.js';
import {
  handleListConnectors,
  handleSetBotConnectors,
  handleSetupConnector,
} from './self-config-connector-tools.js';
import {
  CreateGroupShape,
  DeleteGroupShape,
  ListBotsShape,
  ListGroupsShape,
  UpdateGroupShape,
  handleCreateGroup,
  handleDeleteGroup,
  handleListBots,
  handleListGroups,
  handleUpdateGroup,
} from './self-config-group-tools.js';

import {
  MemoryDeleteShape,
  MemorySaveShape,
  MemorySearchShape,
  handleMemoryDelete,
  handleMemorySave,
  handleMemorySearch,
} from './self-config-memory-tools.js';
import {
  SELF_CONFIG_SKILL_TOOL_NAMES,
  createSelfConfigSkillMcpTools,
  handleSelfConfigSkillTool,
} from './self-config-skill-tools.js';

export { SELF_CONFIG_MCP_SERVER_NAME };

export const SELF_CONFIG_TOOL_NAMES = [
  'update_self_bot',
  'create_bot',
  'reset_self_bot',
  'delete_bot',
  'list_bots',
  'list_groups',
  'create_group',
  'update_group',
  'delete_group',
  'list_connectors',
  'set_bot_connectors',
  'setup_connector',
  'update_connector',
  'test_connector',
  'delete_connector',
  'memory_search',
  'memory_save',
  'memory_delete',
  ...SELF_CONFIG_SKILL_TOOL_NAMES,
] as const;

export type SelfConfigToolName = (typeof SELF_CONFIG_TOOL_NAMES)[number];

export const SELF_CONFIG_ALLOWED_MCP_TOOLS = SELF_CONFIG_TOOL_NAMES.map(
  (name) => `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__${name}`,
);

export const UpdateSelfBotShape = {
  botId: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  avatar: z.string().trim().min(1).max(64).optional(),
  systemPrompt: z.string().trim().min(1).max(16_000).optional(),
  memoryNotes: z.string().max(16_000).optional(),
  executionEnabled: z.boolean().optional(),
  webSearchEnabled: z.boolean().optional(),
  targetPreference: TargetPreferenceSchema.optional(),
  preferredMachineId: z.string().trim().min(1).max(64).nullable().optional(),
  connectorIds: z.array(z.string().trim().min(1)).max(50).optional(),
  continueAfterApply: z.boolean().optional(),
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
  preferredMachineId: z.string().trim().min(1).max(64).nullable().optional(),
  connectorIds: z.array(z.string().trim().min(1)).max(50).optional(),
  continueAfterApply: z.boolean().optional(),
};

export const ResetSelfBotShape = {
  botId: z.string().trim().min(1).max(64).optional(),
  confirmReset: z.literal(true),
  continueAfterApply: z.boolean().optional(),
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
      v.targetPreference !== undefined ||
      v.preferredMachineId !== undefined ||
      v.connectorIds !== undefined,
    { message: 'At least one field must be provided to update_self_bot' },
  );

const CreateBotSchema = z.object(CreateBotShape);
const ResetSelfBotSchema = z.object(ResetSelfBotShape);
const DeleteBotSchema = z.object(DeleteBotShape);

export interface SelfConfigToolContext {
  userId: string;
  currentBotId: string;
  sessionId?: string;
  repository: BotsRepository;
  registry: WsConnectionRegistry;
  connectorEncryptionKey?: Buffer;
  connectorOAuthService?: ConnectorOAuthService;
  allowInsecureLocalhost?: boolean;
  memoryProvider?: MemoryProvider;
  attachmentStorage?: AttachmentStorage;
  onBotMutated?: (botId: string) => Promise<void> | void;
  onGroupDeleted?: (groupId: string) => Promise<void> | void;
  onContinuationRequested?: () => void;
  onConnectorSetupPrompted?: (info: {
    sessionId: string;
    botId: string;
  }) => void;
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
  const { botId, connectorIds, continueAfterApply, ...botPatch } = parsed.data;
  const targetBotId = botId ?? ctx.currentBotId;
  const hasBotFields = Object.values(botPatch).some((v) => v !== undefined);

  let updated = hasBotFields
    ? await ctx.repository.updateBot(targetBotId, ctx.userId, botPatch)
    : await ctx.repository.findBotByIdForUser(targetBotId, ctx.userId);
  if (!updated) {
    return {
      ok: false,
      code: 'BOT_NOT_FOUND',
      message: `Bot not found: ${targetBotId}`,
    };
  }
  if (connectorIds !== undefined) {
    const withConnectors = await ctx.repository.setBotConnectors(
      targetBotId,
      ctx.userId,
      connectorIds,
    );
    if (!withConnectors) {
      return {
        ok: false,
        code: 'BOT_NOT_FOUND',
        message: `Bot not found: ${targetBotId}`,
      };
    }
    updated = withConnectors;
  }
  await ctx.onBotMutated?.(updated.id);
  if (continueAfterApply) {
    ctx.onContinuationRequested?.();
  }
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
  const { connectorIds, continueAfterApply, ...createFields } = parsed.data;
  const created = await ctx.repository.createDerivedBot({
    userId: ctx.userId,
    ...createFields,
  });
  let finalBot = created.bot;
  if (connectorIds && connectorIds.length > 0) {
    const withConnectors = await ctx.repository.setBotConnectors(
      created.bot.id,
      ctx.userId,
      connectorIds,
    );
    if (withConnectors) {
      finalBot = withConnectors;
    }
  }
  if (continueAfterApply === true) {
    ctx.onContinuationRequested?.();
  }
  ctx.registry.broadcastToUser(ctx.userId, 'bots.created', {
    bot: finalBot,
  });
  return {
    ok: true,
    code: 'BOT_CREATED',
    message: `Created derived Bot "${finalBot.name}".`,
    data: { bot: finalBot },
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
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'reset_self_bot requires confirmReset: true after explicit verbal confirmation from the user.',
    };
  }
  const targetBotId = parsed.data.botId ?? ctx.currentBotId;
  const existing = await ctx.repository.findBotByIdForUser(targetBotId, ctx.userId);
  if (!existing) {
    return { ok: false, code: 'BOT_NOT_FOUND', message: `Bot not found: ${targetBotId}` };
  }
  const hadSkills = existing.skillIds.length > 0;
  const reset = await ctx.repository.resetBotToDefaults(targetBotId, ctx.userId);
  if (!reset) {
    return { ok: false, code: 'BOT_NOT_FOUND', message: `Bot not found: ${targetBotId}` };
  }
  await ctx.memoryProvider?.clearBotMemories(ctx.userId, reset.id);
  await ctx.onBotMutated?.(reset.id);
  if (parsed.data.continueAfterApply) {
    ctx.onContinuationRequested?.();
  }
  const [bots, skills] = await Promise.all([
    ctx.repository.listBotsByUserId(ctx.userId),
    hadSkills ? ctx.repository.listSkillsByUserId(ctx.userId) : Promise.resolve(null),
  ]);
  ctx.registry.broadcastToUser(ctx.userId, 'bots.updated', { bots });
  ctx.registry.broadcastToUser(ctx.userId, 'memories.updated', {
    scope: 'bot',
    botId: reset.id,
    memories: [],
  });
  if (skills) {
    ctx.registry.broadcastToUser(ctx.userId, 'skills.updated', { skills });
  }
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

  await ctx.memoryProvider?.clearBotMemories(ctx.userId, target.id);
  await ctx.onBotMutated?.(target.id);
  const { updatedGroups, deletedGroupIds } =
    await ctx.repository.removeBotFromGroups(target.id, ctx.userId);
  if (ctx.attachmentStorage) {
    await purgeAttachmentsForScope('thread', target.id, {
      repository: ctx.repository,
      attachmentStorage: ctx.attachmentStorage,
    });
  }
  for (const groupId of deletedGroupIds) {
    await deleteGroupMessages(ctx.repository, groupId);
    if (ctx.attachmentStorage) {
      await purgeAttachmentsForScope('group', groupId, {
        repository: ctx.repository,
        attachmentStorage: ctx.attachmentStorage,
      });
    }
  }
  const skills =
    target.skillIds.length > 0
      ? await ctx.repository.listSkillsByUserId(ctx.userId)
      : null;
  ctx.registry.broadcastToUser(ctx.userId, 'bots.deleted', {
    botId: target.id,
  });
  ctx.registry.broadcastToUser(ctx.userId, 'memories.updated', {
    scope: 'bot',
    botId: target.id,
    memories: [],
  });
  if (skills) {
    ctx.registry.broadcastToUser(ctx.userId, 'skills.updated', { skills });
  }
  for (const group of updatedGroups) {
    ctx.registry.broadcastToUser(ctx.userId, 'groups.updated', { group });
  }
  for (const groupId of deletedGroupIds) {
    ctx.registry.broadcastToUser(ctx.userId, 'groups.deleted', { groupId });
  }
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
        case 'list_bots':
          return handleListBots(ctx);
        case 'list_groups':
          return handleListGroups(ctx);
        case 'create_group':
          return handleCreateGroup(rawArgs, ctx);
        case 'update_group':
          return handleUpdateGroup(rawArgs, ctx);
        case 'delete_group':
          return handleDeleteGroup(rawArgs, ctx);
        case 'list_connectors':
          return handleListConnectors(ctx);
        case 'set_bot_connectors':
          return handleSetBotConnectors(rawArgs, ctx);
        case 'setup_connector':
          return handleSetupConnector(rawArgs, ctx);
        case 'update_connector':
          return handleUpdateConnector(rawArgs, ctx);
        case 'test_connector':
          return handleTestConnector(rawArgs, ctx);
        case 'delete_connector':
          return handleDeleteConnector(rawArgs, ctx);
        case 'memory_search':
          return handleMemorySearch(rawArgs, ctx);
        case 'memory_save':
          return handleMemorySave(rawArgs, ctx);
        case 'memory_delete':
          return handleMemoryDelete(rawArgs, ctx);
        case 'list_skills':
        case 'create_skill':
        case 'update_skill':
        case 'delete_skill':
        case 'set_bot_skills':
          return handleSelfConfigSkillTool(name, rawArgs, ctx);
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
        'Incrementally update any owned Bot configuration (optional botId defaults to the current Bot; supports name, description, avatar, systemPrompt, memoryNotes, executionEnabled, webSearchEnabled, targetPreference, preferredMachineId, connectorIds). Pass continueAfterApply: true when the user asked to immediately perform a task requiring the newly applied capabilities, connectors, or Execution Target.',
        UpdateSelfBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('update_self_bot', args)),
      ),
      tool(
        'create_bot',
        'Create a new derived specialist Bot (isDefault=false) for the current user.',
        CreateBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('create_bot', args)),
      ),
      tool(
        'reset_self_bot',
        'Reset any owned Bot (optional botId defaults to the current Bot) back to factory default persona instructions, capability toggles, and cleared memoryNotes. IMPORTANT: Requires explicit user confirmation and confirmReset: true.',
        ResetSelfBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('reset_self_bot', args)),
      ),
      tool(
        'delete_bot',
        'Soft-delete a derived Bot. IMPORTANT: You MUST ask the user for explicit verbal confirmation in conversation first before calling this tool with userConfirmed: true. Never pass userConfirmed: true without prior user agreement. Default main Bot cannot be deleted.',
        DeleteBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('delete_bot', args)),
      ),
      tool(
        'list_bots',
        'List all available Bots for the current user (including their id, name, description, and isDefault) so you can reference accurate botIds when creating or updating groups.',
        ListBotsShape,
        async () => toMcpResult(await dispatcher.invoke('list_bots', {})),
      ),
      tool(
        'list_groups',
        'List all multi-Bot groups belonging to the current user (including groupId, name, description, and memberBotIds).',
        ListGroupsShape,
        async () => toMcpResult(await dispatcher.invoke('list_groups', {})),
      ),
      tool(
        'create_group',
        'Create a new multi-Bot collaboration group for the current user. Omit memberBotIds to default to the current Bot, or pass specific botIds obtained from list_bots or create_bot.',
        CreateGroupShape,
        async (args) => toMcpResult(await dispatcher.invoke('create_group', args)),
      ),
      tool(
        'update_group',
        'Update an existing multi-Bot group (name, description, or memberBotIds).',
        UpdateGroupShape,
        async (args) => toMcpResult(await dispatcher.invoke('update_group', args)),
      ),
      tool(
        'delete_group',
        'Delete a multi-Bot group and its chat history. IMPORTANT: You MUST ask the user for explicit verbal confirmation in conversation first before calling this tool with userConfirmed: true.',
        DeleteGroupShape,
        async (args) => toMcpResult(await dispatcher.invoke('delete_group', args)),
      ),
      ...createSelfConfigConnectorMcpTools(dispatcher, toMcpResult),
      ...createSelfConfigSkillMcpTools(dispatcher, toMcpResult),
      tool(
        'memory_search',
        'Search or list long-term memories across User Memory (shared across all of the user’s Bots) and Bot Memory (private to the current Bot).',
        MemorySearchShape,
        async (args) =>
          toMcpResult(await dispatcher.invoke('memory_search', args)),
      ),
      tool(
        'memory_save',
        'Save a durable structured memory. Use scope="user" for cross-Bot personal preferences, profile, terminology, or communication style; use scope="bot" for this Bot’s private project conventions or decisions.',
        MemorySaveShape,
        async (args) =>
          toMcpResult(await dispatcher.invoke('memory_save', args)),
      ),
      tool(
        'memory_delete',
        'Delete a specific User Memory or Bot Memory entry by memoryId (call memory_search first if you need exact memoryIds).',
        MemoryDeleteShape,
        async (args) =>
          toMcpResult(await dispatcher.invoke('memory_delete', args)),
      ),
    ],
  });
}
