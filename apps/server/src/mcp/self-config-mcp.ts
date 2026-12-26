import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from '@anthropic-ai/claude-agent-sdk';
import { SELF_CONFIG_MCP_SERVER_NAME } from '@bots/protocol';
import type { AttachmentStorage } from '../attachments/types.js';
import type { RunBudgetDefaults } from '../config/env.js';
import type { ConnectorOAuthService } from '../connectors/oauth-service.js';
import type { MemoryProvider } from '../memory/types.js';
import type {
  ModelTierMap,
  ModelTierPreflight,
} from '../orchestrator/model-tiers.js';
import type { BotsRepository } from '../repositories/types.js';
import type { RoutineRuntimeConfig } from '../routines/routine-broadcast.js';
import type { WsConnectionRegistry } from '../ws/gateway.js';
import {
  CreateBotShape,
  DeleteBotShape,
  ResetSelfBotShape,
  UpdateSelfBotShape,
  handleCreateBot,
  handleDeleteBot,
  handleResetSelfBot,
  handleUpdateSelfBot,
} from './self-config-bot-tools.js';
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
  createSelfConfigRoutineMcpTools,
  handleCreateRoutine,
  handleDeleteRoutine,
  handleListRoutines,
  handleRotateRoutineWebhookToken,
  handleToggleRoutine,
  handleUpdateRoutine,
} from './self-config-routine-tools.js';
import {
  SELF_CONFIG_SKILL_TOOL_NAMES,
  createSelfConfigSkillMcpTools,
  handleSelfConfigSkillTool,
} from './self-config-skill-tools.js';

export {
  CreateBotShape,
  DeleteBotShape,
  ResetSelfBotShape,
  SELF_CONFIG_MCP_SERVER_NAME,
  UpdateSelfBotShape,
};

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
  'list_routines',
  'create_routine',
  'update_routine',
  'toggle_routine',
  'rotate_routine_webhook_token',
  'delete_routine',
] as const;

export type SelfConfigToolName = (typeof SELF_CONFIG_TOOL_NAMES)[number];

export const SELF_CONFIG_ALLOWED_MCP_TOOLS = SELF_CONFIG_TOOL_NAMES.map(
  (name) => `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__${name}`,
);

export interface SelfConfigToolContext {
  userId: string;
  currentBotId: string;
  currentGroupId?: string;
  clientTimezone?: string;
  sessionId?: string;
  repository: BotsRepository;
  registry: WsConnectionRegistry;
  connectorEncryptionKey?: Buffer;
  connectorOAuthService?: ConnectorOAuthService;
  allowInsecureLocalhost?: boolean;
  memoryProvider?: MemoryProvider;
  attachmentStorage?: AttachmentStorage;
  routineRuntime?: RoutineRuntimeConfig;
  modelTiers?: ModelTierMap;
  modelTierPreflight?: ModelTierPreflight;
  runBudgetDefaults?: RunBudgetDefaults;
  onBotMutated?: (botId: string) => Promise<void> | void;
  onGroupDeleted?: (groupId: string) => Promise<void> | void;
  onSessionInvalidated?: (sessionId: string) => Promise<void> | void;
  onContinuationRequested?: () => void;
  onConnectorSetupPrompted?: (info: {
    sessionId: string;
    botId: string;
  }) => void;
  readonly guardRoutineWrite?: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<SelfConfigToolResult | null>;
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
        case 'list_routines':
          return handleListRoutines(rawArgs, ctx);
        case 'create_routine':
          return handleCreateRoutine(rawArgs, ctx);
        case 'update_routine':
          return handleUpdateRoutine(rawArgs, ctx);
        case 'toggle_routine':
          return handleToggleRoutine(rawArgs, ctx);
        case 'rotate_routine_webhook_token':
          return handleRotateRoutineWebhookToken(rawArgs, ctx);
        case 'delete_routine':
          return handleDeleteRoutine(rawArgs, ctx);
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
        'Incrementally update any owned Bot configuration (optional botId defaults to the current Bot; supports name, description, avatar, systemPrompt, memoryNotes, executionEnabled, webSearchEnabled, targetPreference, preferredMachineId, modelTier, maxSteps, maxSpendUsd, connectorIds). modelTier accepts "fast", "balanced", "deep", or null to inherit the server default. maxSteps (1..200) and maxSpendUsd (0.01..1000) set per-run Run Budget overrides, or null to inherit server defaults (never disables caps). Pass continueAfterApply: true when the user asked to immediately perform a task requiring the newly applied capabilities, connectors, or Execution Target.',
        UpdateSelfBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('update_self_bot', args)),
      ),
      tool(
        'create_bot',
        'Create a new derived specialist Bot (isDefault=false) for the current user. Supports optional modelTier ("fast", "balanced", "deep", or null) and per-run Run Budget overrides maxSteps (1..200 or null) and maxSpendUsd (0.01..1000 or null) to inherit server defaults.',
        CreateBotShape,
        async (args) => toMcpResult(await dispatcher.invoke('create_bot', args)),
      ),
      tool(
        'reset_self_bot',
        'Reset any owned Bot (optional botId defaults to the current Bot) back to factory default persona instructions, capability toggles, modelTier (null), maxSteps (null), maxSpendUsd (null), and cleared memoryNotes. IMPORTANT: Requires explicit user confirmation and confirmReset: true.',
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
        'List all available Bots for the current user (including their id, name, description, isDefault, modelTier, maxSteps, and maxSpendUsd) so you can reference accurate botIds when creating or updating groups.',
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
      ...createSelfConfigRoutineMcpTools(dispatcher, toMcpResult),
    ],
  });
}
