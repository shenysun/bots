import { z } from 'zod';
import {
  ChatMessageDtoSchema,
  DestructiveActionPreviewSchema,
  ExecutionApprovalCategorySchema,
  ExecutionApprovalOutcomeSchema,
  ExecutionTargetRefSchema,
  RunBudgetStopInfoSchema,
  SubagentTaskProjectionSchema,
  TaintSourceSchema,
} from './domain.js';
import { ProtocolErrorSchema } from './errors.js';

export const ChatRunStartedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  botId: z.string().min(1),
  userMessage: ChatMessageDtoSchema,
});

export const ChatThinkingDeltaPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  delta: z.string(),
});

export const ChatProgressPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  statusText: z.string(),
});

export const ChatSubagentUpdatedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  task: SubagentTaskProjectionSchema,
});

export const ChatTextDeltaPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  delta: z.string(),
});

export const ChatToolStartedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  name: z.string().min(1),
  summary: z.string(),
  input: z.unknown().optional(),
  startedAt: z.string().optional(),
  executionTarget: ExecutionTargetRefSchema.optional(),
});

export const ChatToolCompletedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  name: z.string().min(1),
  summary: z.string(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  isError: z.boolean().optional(),
  completedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  executionTarget: ExecutionTargetRefSchema.optional(),
});

export const ChatToolApprovalRequestedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  approvalId: z.string().min(1),
  category: ExecutionApprovalCategorySchema,
  machineId: z.string().min(1),
  machineLabel: z.string().min(1),
  toolName: z.string().min(1),
  summary: z.string(),
  input: z.unknown().optional(),
  expiresAt: z.string(),
  taintSource: TaintSourceSchema.optional(),
  secretNames: z.array(z.string().min(1)).optional(),
  destructivePreview: DestructiveActionPreviewSchema.optional(),
});

export const ChatToolApprovalResolvedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  approvalId: z.string().min(1),
  outcome: ExecutionApprovalOutcomeSchema,
});

export const ChatRelayStepPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  completedMessage: ChatMessageDtoSchema,
  nextBotId: z.string().min(1),
});

export const ChatRunCompletedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  message: ChatMessageDtoSchema,
});

export const ChatRunFailedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  error: ProtocolErrorSchema,
});

/**
 * Terminal event of a stopped run; `message` holds everything generated
 * before the stop.
 */
export const ChatRunCancelledPayloadSchema = z.object({
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  message: ChatMessageDtoSchema,
  budgetStop: RunBudgetStopInfoSchema.optional(),
});
