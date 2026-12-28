import {
  cloneDestructiveActionPreview,
  type ChatMessageDto,
  type ToolApprovalMetadata,
  type ToolCallProjection,
} from '@bots/protocol';
import { computeDurationMs } from '../transcript/tool-target.js';
import type { RunProjection } from './run-state.js';
import type { InferenceStreamEvent } from './types.js';

type ToolStartedEvent = Extract<InferenceStreamEvent, { type: 'tool_started' }>;
type ToolCompletedEvent = Extract<
  InferenceStreamEvent,
  { type: 'tool_completed' }
>;
type ToolApprovalRequestedEvent = Extract<
  InferenceStreamEvent,
  { type: 'tool_approval_requested' }
>;
type ToolApprovalResolvedEvent = Extract<
  InferenceStreamEvent,
  { type: 'tool_approval_resolved' }
>;

function cloneApprovalMetadata(
  approval: ToolApprovalMetadata,
): ToolApprovalMetadata {
  return {
    ...approval,
    ...(approval.secretNames
      ? { secretNames: [...approval.secretNames] }
      : {}),
    ...(approval.destructivePreview
      ? {
          destructivePreview: cloneDestructiveActionPreview(
            approval.destructivePreview,
          ),
        }
      : {}),
  };
}

/** Marks the tool calls that were still running or awaiting approval when stopped. */
export function stopRunningToolCalls(
  toolCalls: readonly ToolCallProjection[],
  stoppedAt: string = new Date().toISOString(),
): ToolCallProjection[] {
  return toolCalls.map((toolCall) => {
    if (
      toolCall.status !== 'running' &&
      toolCall.status !== 'awaiting_approval'
    ) {
      return toolCall;
    }
    const durationMs = computeDurationMs(toolCall.startedAt, stoppedAt);
    return {
      ...toolCall,
      status: 'cancelled',
      completedAt: stoppedAt,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(toolCall.approval && !toolCall.approval.outcome
        ? {
            approval: {
              ...cloneApprovalMetadata(toolCall.approval),
              outcome: 'cancelled',
            },
          }
        : {}),
    };
  });
}

export function toAssistantMessage(
  projection: RunProjection,
  id: string,
): ChatMessageDto {
  return {
    id,
    role: 'assistant',
    content: projection.content,
    ...(projection.thinking.length > 0
      ? { thinking: projection.thinking }
      : {}),
    ...(projection.toolCalls.length > 0
      ? { toolCalls: [...projection.toolCalls] }
      : {}),
    createdAt: new Date().toISOString(),
  };
}

function cloneToolCallProjection(tc: ToolCallProjection): ToolCallProjection {
  return {
    ...tc,
    ...(tc.executionTarget
      ? { executionTarget: { ...tc.executionTarget } }
      : {}),
    ...(tc.approval ? { approval: cloneApprovalMetadata(tc.approval) } : {}),
  };
}

/**
 * Merges enriched trace fields (`startedAt`, `completedAt`, `durationMs`,
 * `executionTarget`, `approval`, fallback `input`) from `projectionToolCalls`
 * onto `completed.toolCalls` by `id`, or populates `toolCalls` when omitted.
 */
export function mergeProjectionToolCalls(
  completed: ChatMessageDto,
  projectionToolCalls: readonly ToolCallProjection[],
): ChatMessageDto {
  if (projectionToolCalls.length === 0) {
    return completed;
  }
  if (!completed.toolCalls || completed.toolCalls.length === 0) {
    return {
      ...completed,
      toolCalls: projectionToolCalls.map(cloneToolCallProjection),
    };
  }
  const byId = new Map(projectionToolCalls.map((tc) => [tc.id, tc]));
  return {
    ...completed,
    toolCalls: completed.toolCalls.map((tc) => {
      const projected = byId.get(tc.id);
      if (!projected) {
        return cloneToolCallProjection(tc);
      }
      const startedAt = tc.startedAt ?? projected.startedAt;
      const completedAt = tc.completedAt ?? projected.completedAt;
      const durationMs =
        tc.durationMs ??
        projected.durationMs ??
        computeDurationMs(startedAt, completedAt);
      const target = tc.executionTarget ?? projected.executionTarget;
      const approval = tc.approval ?? projected.approval;
      const input = tc.input !== undefined ? tc.input : projected.input;
      return {
        ...tc,
        ...(input !== undefined ? { input } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(target ? { executionTarget: { ...target } } : {}),
        ...(approval ? { approval: cloneApprovalMetadata(approval) } : {}),
      };
    }),
  };
}

export function applyApprovalRequested(
  toolCalls: readonly ToolCallProjection[],
  event: ToolApprovalRequestedEvent,
): ToolCallProjection[] {
  const approval = {
    approvalId: event.approvalId,
    category: event.category,
    machineId: event.machineId,
    machineLabel: event.machineLabel,
    toolName: event.toolName,
    summary: event.summary,
    expiresAt: event.expiresAt,
    ...(event.taintSource ? { taintSource: event.taintSource } : {}),
    ...(event.secretNames?.length
      ? { secretNames: [...event.secretNames] }
      : {}),
    ...(event.destructivePreview
      ? {
          destructivePreview: cloneDestructiveActionPreview(
            event.destructivePreview,
          ),
        }
      : {}),
  };
  const found = toolCalls.some((tc) => tc.id === event.toolCallId);
  if (found) {
    return toolCalls.map((tc) =>
      tc.id === event.toolCallId
        ? { ...tc, status: 'awaiting_approval', approval }
        : tc,
    );
  }
  return [
    ...toolCalls,
    {
      id: event.toolCallId,
      name: event.toolName,
      status: 'awaiting_approval',
      summary: event.summary,
      ...(event.input !== undefined ? { input: event.input } : {}),
      approval,
    },
  ];
}

function statusForApprovalOutcome(
  outcome: ToolApprovalResolvedEvent['outcome'],
): ToolCallProjection['status'] {
  if (outcome === 'allow_once' || outcome === 'allow_for_session') {
    return 'running';
  }
  return outcome === 'cancelled' ? 'cancelled' : 'error';
}

export function applyApprovalResolved(
  toolCall: ToolCallProjection,
  event: ToolApprovalResolvedEvent,
): ToolCallProjection {
  if (toolCall.id !== event.toolCallId || !toolCall.approval) {
    return toolCall;
  }
  return {
    ...toolCall,
    status:
      toolCall.status === 'awaiting_approval'
        ? statusForApprovalOutcome(event.outcome)
        : toolCall.status,
    approval: {
      ...cloneApprovalMetadata(toolCall.approval),
      outcome: event.outcome,
    },
  };
}

function toRunningToolCall(
  event: ToolStartedEvent,
  existing?: ToolCallProjection,
): ToolCallProjection {
  const startedAt = existing?.startedAt ?? event.startedAt;
  const target = existing?.executionTarget ?? event.executionTarget;
  return {
    ...(existing ?? {
      id: event.toolCallId,
      name: event.name,
      status: 'running' as const,
    }),
    summary: event.summary,
    ...(event.input !== undefined ? { input: event.input } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(target ? { executionTarget: { ...target } } : {}),
  };
}

export function upsertRunningToolCall(
  toolCalls: readonly ToolCallProjection[],
  event: ToolStartedEvent,
): ToolCallProjection[] {
  const exists = toolCalls.some((tc) => tc.id === event.toolCallId);
  if (exists) {
    return toolCalls.map((tc) =>
      tc.id === event.toolCallId ? toRunningToolCall(event, tc) : tc,
    );
  }
  return [...toolCalls, toRunningToolCall(event)];
}

/**
 * The tool call as the event left it, or as it was if the event was not its
 * own.
 */
export function settleToolCall(
  toolCall: ToolCallProjection,
  event: ToolCompletedEvent,
): ToolCallProjection {
  if (toolCall.id !== event.toolCallId) {
    return toolCall;
  }
  const target = event.executionTarget ?? toolCall.executionTarget;
  return {
    ...toolCall,
    status: event.isError === true ? 'error' : 'completed',
    summary: event.summary,
    ...(event.input !== undefined ? { input: event.input } : {}),
    ...(event.output !== undefined ? { output: event.output } : {}),
    ...(event.isError !== undefined ? { isError: event.isError } : {}),
    ...(event.completedAt !== undefined
      ? { completedAt: event.completedAt }
      : {}),
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    ...(target ? { executionTarget: { ...target } } : {}),
  };
}
