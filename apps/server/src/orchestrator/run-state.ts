import { randomUUID } from 'node:crypto';
import type {
  BotDto,
  ChatMessageDto,
  ModelTier,
  RoutineTriggerMeta,
  SubagentTaskProjection,
  ToolCallProjection,
} from '@bots/protocol';
import type { ResolvedExecutionTarget } from '../execution/execution-target-router.js';
import {
  toAttachmentDto,
  type AttachmentRecord,
} from '../repositories/attachment-types.js';
import {
  escapeUserRoutineTag,
  wrapPromptWithRoutineMeta,
} from '../routines/routine-prompt.js';
import type { ChatRunEnvelope, RunBuffer } from './run-buffer.js';
import type { InferenceStreamEvent } from './types.js';

/**
 * A claimed turn while its record is `running`, from launch until its outcome
 * is settled.
 */
export interface ActiveRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly botId: string;
  readonly bot: BotDto;
  /** Present when this run executes inside a multi-Bot Group conversation. */
  readonly groupId?: string;
  /** Validated IANA timezone sent by the client for this turn, if any. */
  readonly clientTimezone?: string;
  readonly systemPrompt: string;
  /** Optional extra system prompt section appended even when target context rebuilds the base prompt. */
  readonly systemPromptSuffix?: string;
  /** Whether SDK session IDs should be persisted back onto the Bot record (false for group relays). */
  readonly persistBotSdkSession?: boolean;
  /** The turn's prompt, as sent to the model. */
  readonly prompt: string;
  /** Number of consecutive auto-continuation hops (0 = user turn, max 1). */
  readonly continuationDepth?: number;
  /** Server-internal Routine model tier override (never exposed on public chat.send). */
  readonly routineModelTier?: ModelTier | null;
  /** Routine provenance for background/manual Routine runs and their continuations. */
  readonly routineMeta?: RoutineTriggerMeta;
  /** Bound attachments for this turn, if any. */
  readonly attachments?: readonly AttachmentRecord[];
  readonly userMessage: ChatMessageDto;
  readonly controller: AbortController;
  /** Buffer of the run's published events, numbered by `seq`. */
  readonly buffer: RunBuffer;
  readonly sdkSessionId: string | null;
  readonly projection: RunProjection;
}

/** A run whose lease is open, so its turn can stream. */
export interface OpenedRun extends ActiveRun {
  readonly claudeConfigDir: string;
  /** Transcript length when the run opened: the turn's entries follow. */
  readonly baselineEntryCount: number;
  readonly resolvedExecutionTarget?: ResolvedExecutionTarget | null;
  readonly mountedSkillSlugs?: readonly string[];
}

/** Whether a run has opened its lease, from when its own entries start. */
export function isOpenedRun(run: ActiveRun): run is OpenedRun {
  return 'baselineEntryCount' in run;
}

export type StreamOutcome =
  | { readonly kind: 'completed'; readonly message: ChatMessageDto }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly error: unknown };

/** Everything a run has generated so far, rebuilt from its stream events. */
export interface RunProjection {
  readonly thinking: string;
  readonly statusText?: string;
  readonly content: string;
  readonly toolCalls: readonly ToolCallProjection[];
  readonly subagents: readonly SubagentTaskProjection[];
}

export const EMPTY_RUN_PROJECTION: RunProjection = {
  thinking: '',
  content: '',
  toolCalls: [],
  subagents: [],
};

export function createActiveRun(
  seed: Omit<
    ActiveRun,
    'userMessage' | 'controller' | 'buffer' | 'projection'
  > & {
    readonly userMessageId?: string;
    readonly routineMeta?: RoutineTriggerMeta;
  },
  buffer: RunBuffer,
): ActiveRun {
  const { userMessageId, routineMeta, ...rest } = seed;
  const isContinuation = (seed.continuationDepth ?? 0) > 0;
  const attachmentDtos = seed.attachments?.map(toAttachmentDto);
  const modelPrompt = isContinuation
    ? seed.prompt
    : routineMeta
      ? wrapPromptWithRoutineMeta(seed.prompt, routineMeta)
      : escapeUserRoutineTag(seed.prompt);
  return {
    ...rest,
    ...(routineMeta ? { routineMeta } : {}),
    prompt: modelPrompt,
    userMessage: {
      id: userMessageId ?? randomUUID(),
      role: 'user',
      content: isContinuation ? '' : seed.prompt,
      ...(attachmentDtos && attachmentDtos.length > 0
        ? { attachments: attachmentDtos }
        : {}),
      ...(!isContinuation && routineMeta ? { routineMeta } : {}),
      createdAt: new Date().toISOString(),
    },
    controller: new AbortController(),
    buffer,
    projection: EMPTY_RUN_PROJECTION,
  };
}

function upsertSubagent(
  subagents: readonly SubagentTaskProjection[],
  task: SubagentTaskProjection,
): SubagentTaskProjection[] {
  const exists = subagents.some((item) => item.taskId === task.taskId);
  if (exists) {
    return subagents.map((item) =>
      item.taskId === task.taskId ? task : item,
    );
  }
  return [...subagents, task];
}

/**
 * Folds one stream event into the run's state; `session_id` and `completed`
 * change nothing.
 */
export function applyRunEvent(
  projection: RunProjection,
  event: InferenceStreamEvent,
): RunProjection {
  switch (event.type) {
    case 'thinking_delta':
      return { ...projection, thinking: projection.thinking + event.delta };
    case 'progress':
      return { ...projection, statusText: event.statusText };
    case 'subagent_updated':
      return {
        ...projection,
        subagents: upsertSubagent(projection.subagents, event.task),
      };
    case 'text_delta': {
      const { statusText: _cleared, ...rest } = projection;
      return { ...rest, content: projection.content + event.delta };
    }
    case 'tool_started':
      return {
        ...projection,
        toolCalls: [...projection.toolCalls, toRunningToolCall(event)],
      };
    case 'tool_approval_requested':
      return {
        ...projection,
        toolCalls: applyApprovalRequested(projection.toolCalls, event),
      };
    case 'tool_approval_resolved':
      return {
        ...projection,
        toolCalls: projection.toolCalls.map((toolCall) =>
          applyApprovalResolved(toolCall, event),
        ),
      };
    case 'tool_completed':
      return {
        ...projection,
        toolCalls: projection.toolCalls.map((toolCall) =>
          settleToolCall(toolCall, event),
        ),
      };
    case 'session_id':
    case 'completed':
      return projection;
  }
}

/**
 * The event frame a stream event is published as, or `null` for the events the
 * orchestrator handles itself (`session_id`, `completed`).
 */
export function toRunEnvelope(
  event: InferenceStreamEvent,
  scope: { readonly sessionId: string; readonly runId: string },
): ChatRunEnvelope | null {
  const { sessionId, runId } = scope;
  switch (event.type) {
    case 'session_id':
    case 'completed':
      return null;
    case 'thinking_delta':
      return {
        event: 'chat.thinking.delta',
        payload: { sessionId, runId, delta: event.delta },
      };
    case 'progress':
      return {
        event: 'chat.progress',
        payload: { sessionId, runId, statusText: event.statusText },
      };
    case 'subagent_updated':
      return {
        event: 'chat.subagent.updated',
        payload: { sessionId, runId, task: event.task },
      };
    case 'text_delta':
      return {
        event: 'chat.text.delta',
        payload: { sessionId, runId, delta: event.delta },
      };
    case 'tool_started':
      return {
        event: 'chat.tool.started',
        payload: {
          sessionId,
          runId,
          toolCallId: event.toolCallId,
          name: event.name,
          summary: event.summary,
          ...(event.input !== undefined ? { input: event.input } : {}),
        },
      };
    case 'tool_approval_requested':
      return {
        event: 'chat.tool.approval.requested',
        payload: {
          sessionId,
          runId,
          toolCallId: event.toolCallId,
          approvalId: event.approvalId,
          category: event.category,
          machineId: event.machineId,
          machineLabel: event.machineLabel,
          toolName: event.toolName,
          summary: event.summary,
          ...(event.input !== undefined ? { input: event.input } : {}),
          expiresAt: event.expiresAt,
        },
      };
    case 'tool_approval_resolved':
      return {
        event: 'chat.tool.approval.resolved',
        payload: {
          sessionId,
          runId,
          toolCallId: event.toolCallId,
          approvalId: event.approvalId,
          outcome: event.outcome,
        },
      };
    case 'tool_completed':
      return {
        event: 'chat.tool.completed',
        payload: {
          sessionId,
          runId,
          toolCallId: event.toolCallId,
          name: event.name,
          summary: event.summary,
          ...(event.output !== undefined ? { output: event.output } : {}),
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
        },
      };
  }
}

/** Marks the tool calls that were still running or awaiting approval when stopped. */
export function stopRunningToolCalls(
  toolCalls: readonly ToolCallProjection[],
): ToolCallProjection[] {
  return toolCalls.map((toolCall) => {
    if (toolCall.status !== 'running' && toolCall.status !== 'awaiting_approval') {
      return toolCall;
    }
    return {
      ...toolCall,
      status: 'cancelled',
      ...(toolCall.approval && !toolCall.approval.outcome
        ? { approval: { ...toolCall.approval, outcome: 'cancelled' } }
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

function applyApprovalRequested(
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

function applyApprovalResolved(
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
      ...toolCall.approval,
      outcome: event.outcome,
    },
  };
}

function toRunningToolCall(event: ToolStartedEvent): ToolCallProjection {
  return {
    id: event.toolCallId,
    name: event.name,
    status: 'running',
    summary: event.summary,
    ...(event.input !== undefined ? { input: event.input } : {}),
  };
}

/**
 * The tool call as the event left it, or as it was if the event was not its
 * own.
 */
function settleToolCall(
  toolCall: ToolCallProjection,
  event: ToolCompletedEvent,
): ToolCallProjection {
  if (toolCall.id !== event.toolCallId) {
    return toolCall;
  }
  return {
    ...toolCall,
    status: event.isError === true ? 'error' : 'completed',
    summary: event.summary,
    ...(event.output !== undefined ? { output: event.output } : {}),
    ...(event.isError !== undefined ? { isError: event.isError } : {}),
  };
}
