import { z } from 'zod';
import { DestructiveActionPreviewSchema } from './destructive-preview.js';

export * from './destructive-preview.js';

export const RoutineTriggerKindSchema = z.enum(['schedule', 'webhook']);
export type RoutineTriggerKind = z.infer<typeof RoutineTriggerKindSchema>;

export const RoutineTriggerMetaSchema = z.object({
  routineId: z.string().min(1),
  routineName: z.string().min(1).max(120),
  triggerKind: RoutineTriggerKindSchema,
  triggeredAt: z.string().optional(),
});
export type RoutineTriggerMeta = z.infer<typeof RoutineTriggerMetaSchema>;

export const UserDtoSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  displayName: z.string().min(1).max(100),
  createdAt: z.string(),
});

export type UserDto = z.infer<typeof UserDtoSchema>;

export const ModelTierSchema = z.enum(['fast', 'balanced', 'deep']);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const ModelTierWarningCodeSchema = z.enum([
  'unmapped_tier',
  'missing_tool_use',
  'missing_vision',
  'non_chat_model',
]);
export type ModelTierWarningCode = z.infer<typeof ModelTierWarningCodeSchema>;

export const ModelTierStatusSchema = z.object({
  configured: z.boolean(),
  warnings: z.array(ModelTierWarningCodeSchema),
});
export type ModelTierStatus = z.infer<typeof ModelTierStatusSchema>;

export const ModelTierStatusesSchema = z.object({
  default: ModelTierStatusSchema,
  fast: ModelTierStatusSchema,
  balanced: ModelTierStatusSchema,
  deep: ModelTierStatusSchema,
});
export type ModelTierStatuses = z.infer<typeof ModelTierStatusesSchema>;

export const TargetPreferenceSchema = z.enum([
  'auto',
  'cloud_only',
  'prefer_desktop',
]);

export type TargetPreference = z.infer<typeof TargetPreferenceSchema>;

export const ExecutionTargetKindSchema = z.enum([
  'cloud_sandbox',
  'desktop_host',
]);

export type ExecutionTargetKind = z.infer<typeof ExecutionTargetKindSchema>;

export const ExecutionTargetRefSchema = z.object({
  kind: ExecutionTargetKindSchema,
  label: z.string().min(1),
  machineId: z.string().min(1).optional(),
});

export type ExecutionTargetRef = z.infer<typeof ExecutionTargetRefSchema>;

export const RUN_BUDGET_MIN_STEPS = 1;
export const RUN_BUDGET_MAX_STEPS = 200;
export const RUN_BUDGET_MIN_SPEND_CENTS = 1;
export const RUN_BUDGET_MAX_SPEND_CENTS = 100_000;
export const RUN_BUDGET_MIN_SPEND_USD = 0.01;
export const RUN_BUDGET_MAX_SPEND_USD = 1000;
export const RUN_BUDGET_EXCEEDED_ERROR_CODE = 'RUN_BUDGET_EXCEEDED' as const;
export const RUN_LOOP_DETECTED_ERROR_CODE = 'RUN_LOOP_DETECTED' as const;

export const RunBudgetMaxStepsSchema = z
  .number()
  .int()
  .min(RUN_BUDGET_MIN_STEPS)
  .max(RUN_BUDGET_MAX_STEPS);

export const RunBudgetMaxSpendUsdSchema = z
  .number()
  .finite()
  .min(RUN_BUDGET_MIN_SPEND_USD)
  .max(RUN_BUDGET_MAX_SPEND_USD);

export const RunBudgetStopReasonSchema = z.enum([
  'step_cap',
  'spend_cap',
  'turn_cap',
  'loop_identical_call',
  'loop_consecutive_errors',
]);
export type RunBudgetStopReason = z.infer<typeof RunBudgetStopReasonSchema>;

export const RunBudgetStopInfoSchema = z.object({
  reason: RunBudgetStopReasonSchema,
  stepsUsed: z.number().int().nonnegative(),
  stepCap: z.number().int().positive().optional(),
  spendCapUsd: z.number().finite().positive().optional(),
  estimatedCostUsd: z.number().finite().nonnegative().optional(),
  summary: z.string().min(1),
});
export type RunBudgetStopInfo = z.infer<typeof RunBudgetStopInfoSchema>;

export const TurnRunTraceSchema = z.object({
  executionTarget: ExecutionTargetRefSchema.optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  budgetStop: RunBudgetStopInfoSchema.optional(),
});

export type TurnRunTrace = z.infer<typeof TurnRunTraceSchema>;

export const DesktopPlatformSchema = z.enum(['darwin', 'win32', 'linux']);

export type DesktopPlatform = z.infer<typeof DesktopPlatformSchema>;

export const DesktopHostDtoSchema = z.object({
  id: z.string().min(1),
  machineId: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  platform: DesktopPlatformSchema,
  arch: z.string().min(1).max(32),
  appVersion: z.string().min(1).max(64),
  online: z.boolean(),
  remoteUseEnabled: z.boolean(),
  lastSeenAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type DesktopHostDto = z.infer<typeof DesktopHostDtoSchema>;

export const ExecutionTargetStatusCodeSchema = z.enum([
  'uninitialized',
  'sleeping',
  'waking',
  'recreating',
  'ready',
  'connected',
  'offline',
  'unavailable',
]);

export type ExecutionTargetStatusCode = z.infer<
  typeof ExecutionTargetStatusCodeSchema
>;

export const ExecutionTargetStatusSchema = z.object({
  kind: ExecutionTargetKindSchema,
  status: ExecutionTargetStatusCodeSchema,
  label: z.string().min(1).max(160),
});

export type ExecutionTargetStatus = z.infer<typeof ExecutionTargetStatusSchema>;

export const McpConnectorTransportSchema = z.enum(['http', 'sse']);
export type McpConnectorTransport = z.infer<
  typeof McpConnectorTransportSchema
>;

export const McpConnectorApprovalModeSchema = z.enum([
  'always_ask',
  'write_only',
  'auto_allow',
]);
export type McpConnectorApprovalMode = z.infer<
  typeof McpConnectorApprovalModeSchema
>;

export const McpConnectorAuthTypeSchema = z.enum(['headers', 'oauth2']);
export type McpConnectorAuthType = z.infer<typeof McpConnectorAuthTypeSchema>;

export const McpConnectorOAuthStatusSchema = z.enum([
  'none',
  'pending',
  'connected',
  'expired',
  'error',
]);
export type McpConnectorOAuthStatus = z.infer<
  typeof McpConnectorOAuthStatusSchema
>;

export const McpConnectorDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(64),
  transport: McpConnectorTransportSchema,
  url: z.string().min(1).max(2048),
  authType: McpConnectorAuthTypeSchema,
  oauthStatus: McpConnectorOAuthStatusSchema,
  oauthExpiresAt: z.string().optional(),
  headerKeys: z.array(z.string().min(1)),
  approvalMode: McpConnectorApprovalModeSchema,
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type McpConnectorDto = z.infer<typeof McpConnectorDtoSchema>;

export const BotDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1).max(100),
  description: z.string().max(500),
  avatar: z.string().min(1).max(64),
  systemPrompt: z.string(),
  memoryNotes: z.string(),
  executionEnabled: z.boolean(),
  webSearchEnabled: z.boolean(),
  targetPreference: TargetPreferenceSchema,
  preferredMachineId: z.string().trim().min(1).max(64).nullable().optional(),
  modelTier: ModelTierSchema.nullable().optional(),
  maxSteps: RunBudgetMaxStepsSchema.nullable().optional(),
  maxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
  connectorIds: z.array(z.string().min(1)).optional(),
  skillIds: z.array(z.string().min(1)).default([]),
  secretIds: z.array(z.string().min(1)).default([]),
  isDefault: z.boolean(),
  archivedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type BotDto = z.infer<typeof BotDtoSchema>;

export const GroupDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1).max(100),
  description: z.string().max(500),
  memberBotIds: z.array(z.string().min(1)).min(1),
  archivedAt: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type GroupDto = z.infer<typeof GroupDtoSchema>;

export const ExecutionApprovalCategorySchema = z.enum([
  'file_write',
  'file_delete',
  'shell',
  'external_mcp',
  'browser_action',
  'human_handoff',
  'routine_write',
  'run_budget',
]);
export type ExecutionApprovalCategory = z.infer<
  typeof ExecutionApprovalCategorySchema
>;

export const TaintSourceSchema = z.enum([
  'webhook',
  'browser',
  'web',
  'external_mcp',
]);
export type TaintSource = z.infer<typeof TaintSourceSchema>;

export function isSessionExemptibleApprovalCategory(
  category: ExecutionApprovalCategory,
): boolean {
  return (
    category !== 'human_handoff' &&
    category !== 'routine_write' &&
    category !== 'file_delete' &&
    category !== 'run_budget'
  );
}

export function isApprovalSessionExemptible(
  category: ExecutionApprovalCategory,
  taintSource?: TaintSource,
  secretNames?: readonly string[],
): boolean {
  return (
    isSessionExemptibleApprovalCategory(category) &&
    taintSource === undefined &&
    (secretNames === undefined || secretNames.length === 0)
  );
}

export const ExecutionApprovalDecisionSchema = z.enum([
  'allow_once',
  'allow_for_session',
  'deny',
]);
export type ExecutionApprovalDecision = z.infer<
  typeof ExecutionApprovalDecisionSchema
>;

export const ExecutionApprovalOutcomeSchema = z.enum([
  'allow_once',
  'allow_for_session',
  'deny',
  'timed_out',
  'cancelled',
]);
export type ExecutionApprovalOutcome = z.infer<
  typeof ExecutionApprovalOutcomeSchema
>;

export const ToolApprovalMetadataSchema = z.object({
  approvalId: z.string().min(1),
  category: ExecutionApprovalCategorySchema,
  machineId: z.string().min(1),
  machineLabel: z.string().min(1),
  toolName: z.string().min(1),
  summary: z.string(),
  expiresAt: z.string(),
  outcome: ExecutionApprovalOutcomeSchema.optional(),
  taintSource: TaintSourceSchema.optional(),
  secretNames: z.array(z.string().min(1)).optional(),
  destructivePreview: DestructiveActionPreviewSchema.optional(),
});
export type ToolApprovalMetadata = z.infer<typeof ToolApprovalMetadataSchema>;

/**
 * `cancelled` marks a tool call that was still running when its chat run was
 * stopped.
 */
export const ToolCallStatusSchema = z.enum([
  'running',
  'awaiting_approval',
  'completed',
  'error',
  'cancelled',
]);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;

export const ToolCallProjectionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: ToolCallStatusSchema,
  summary: z.string(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  isError: z.boolean().optional(),
  approval: ToolApprovalMetadataSchema.optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  executionTarget: ExecutionTargetRefSchema.optional(),
});

export type ToolCallProjection = z.infer<typeof ToolCallProjectionSchema>;

export const SubagentTaskStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'stopped',
]);
export type SubagentTaskStatus = z.infer<typeof SubagentTaskStatusSchema>;

export const SubagentTaskProjectionSchema = z.object({
  taskId: z.string().min(1),
  title: z.string(),
  summary: z.string().optional(),
  status: SubagentTaskStatusSchema,
  startedAt: z.string(),
  completedAt: z.string().optional(),
});
export type SubagentTaskProjection = z.infer<
  typeof SubagentTaskProjectionSchema
>;

export const AttachmentKindSchema = z.enum(['image', 'file']);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const AttachmentDtoSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(255),
  kind: AttachmentKindSchema,
  sizeBytes: z.number().int().nonnegative(),
  url: z.string().min(1),
  createdAt: z.string(),
});
export type AttachmentDto = z.infer<typeof AttachmentDtoSchema>;

export const ChatMessageRoleSchema = z.enum(['user', 'assistant']);
export type ChatMessageRole = z.infer<typeof ChatMessageRoleSchema>;

export const ChatMessageDtoSchema = z.object({
  id: z.string().min(1),
  role: ChatMessageRoleSchema,
  content: z.string(),
  senderBotId: z.string().min(1).optional(),
  thinking: z.string().optional(),
  toolCalls: z.array(ToolCallProjectionSchema).optional(),
  attachments: z.array(AttachmentDtoSchema).optional(),
  routineMeta: RoutineTriggerMetaSchema.optional(),
  runTrace: TurnRunTraceSchema.optional(),
  createdAt: z.string(),
});

export type ChatMessageDto = z.infer<typeof ChatMessageDtoSchema>;
