import { randomUUID } from 'node:crypto';
import {
  cloneDestructiveActionPreview,
  type BotDto,
  type ChatMessageDto,
  type ModelTier,
  type RoutineTriggerMeta,
  type RunBudgetStopInfo,
  type SubagentTaskProjection,
  type TaintSource,
  type ToolCallProjection,
  type TurnOverrides,
} from '@bots/protocol';
import type { ResolvedExecutionTarget } from '../execution/execution-target-router.js';
import {
  resolveInitialTaintSource,
  TurnTaintTracker,
} from '../execution/turn-taint.js';
import { TurnMemorySuppressionGuard } from '../execution/turn-memory-guard.js';
import {
  toAttachmentDto,
  type AttachmentRecord,
} from '../repositories/attachment-types.js';
import {
  escapeUserRoutineTag,
  wrapPromptWithRoutineMeta,
} from '../routines/routine-prompt.js';
import {
  computeDurationMs,
  resolveToolExecutionTarget,
} from '../transcript/tool-target.js';
import type { ChatRunEnvelope, RunBuffer } from './run-buffer.js';
import type { RoutineBudgetOverride } from './pending-messages.js';
import type { RunBudgetGuard } from './run-budget-guard.js';
import {
  applyApprovalRequested,
  applyApprovalResolved,
  mergeProjectionToolCalls,
  settleToolCall,
  stopRunningToolCalls,
  toAssistantMessage,
  upsertRunningToolCall,
} from './run-projection-helpers.js';
import type {
  SettledRunContinuation,
  SettledRunSecurity,
} from './session-orchestrator-types.js';
import type { InferenceStreamEvent } from './types.js';

export { mergeProjectionToolCalls, stopRunningToolCalls, toAssistantMessage };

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
  /** True for subsequent responder hops (`i > 0`) inside the same group relay turn. */
  readonly isGroupRelayStep?: boolean;
  /** Server-internal Routine model tier override (never exposed on public chat.send). */
  readonly routineModelTier?: ModelTier | null;
  /** Server-internal Routine budget override (never exposed on public chat.send). */
  readonly routineBudget?: RoutineBudgetOverride;
  /** Optional shared RunBudgetGuard injected for multi-step relays. */
  readonly runBudgetGuard?: RunBudgetGuard;
  /** Ephemeral per-turn Composer overrides (never persisted onto Bot rows). */
  readonly turnOverrides?: TurnOverrides;
  /** Routine provenance for background/manual Routine runs and their continuations. */
  readonly routineMeta?: RoutineTriggerMeta;
  /** Bound attachments for this turn, if any. */
  readonly attachments?: readonly AttachmentRecord[];
  readonly userMessage: ChatMessageDto;
  readonly controller: AbortController;
  /** Run-scoped taint tracker shared across tool calls and responders in this turn. */
  readonly taintTracker: TurnTaintTracker;
  /** Run-scoped guard suppressing automatic post-turn memory extraction on Google Workspace turns. */
  readonly memorySuppressionGuard: TurnMemorySuppressionGuard;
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
  | { readonly kind: 'completed'; readonly message: ChatMessageDto; readonly estimatedCostUsd?: number }
  | { readonly kind: 'cancelled'; readonly budgetStop?: RunBudgetStopInfo; readonly estimatedCostUsd?: number }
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
    | 'userMessage'
    | 'controller'
    | 'buffer'
    | 'projection'
    | 'taintTracker'
    | 'memorySuppressionGuard'
  > & {
    readonly userMessageId?: string;
    readonly routineMeta?: RoutineTriggerMeta;
    readonly initialTaintSource?: TaintSource;
    readonly initialMemoryExtractionSuppressed?: boolean;
  },
  buffer: RunBuffer,
): ActiveRun {
  const {
    userMessageId,
    routineMeta,
    initialTaintSource,
    initialMemoryExtractionSuppressed,
    ...rest
  } = seed;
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
    taintTracker: new TurnTaintTracker(
      resolveInitialTaintSource(routineMeta, initialTaintSource),
    ),
    memorySuppressionGuard: new TurnMemorySuppressionGuard(
      initialMemoryExtractionSuppressed,
    ),
    buffer,
    projection: EMPTY_RUN_PROJECTION,
  };
}

/** Reads final run-scoped security latches and optional continuation metadata at settlement. */
export function extractSettledRunOutcome(
  run: ActiveRun,
  continuationBotId?: string,
): {
  readonly continuation?: SettledRunContinuation;
  readonly security: SettledRunSecurity;
} {
  const taintSource = run.taintTracker.getSource();
  const memoryExtractionSuppressed = run.memorySuppressionGuard.isSuppressed();
  const security: SettledRunSecurity = {
    ...(taintSource ? { taintSource } : {}),
    ...(memoryExtractionSuppressed ? { memoryExtractionSuppressed: true } : {}),
  };
  const continuation: SettledRunContinuation | undefined = continuationBotId
    ? {
        depth: run.continuationDepth ?? 0,
        botId: continuationBotId,
        ...(run.routineModelTier !== undefined
          ? { routineModelTier: run.routineModelTier }
          : {}),
        ...(run.routineBudget ? { routineBudget: run.routineBudget } : {}),
        ...(run.routineMeta ? { routineMeta: run.routineMeta } : {}),
        ...security,
      }
    : undefined;
  return { continuation, security };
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
 * Enriches live `tool_started` and `tool_completed` events with timestamps,
 * wall-clock duration, and canonical `ExecutionTargetRef` before folding or
 * publishing. Preserves existing `startedAt` and `executionTarget` on upsert
 * refreshes.
 */
export function enrichRunEvent(
  run: OpenedRun,
  event: InferenceStreamEvent,
  nowIso?: string,
): InferenceStreamEvent {
  if (event.type === 'tool_started') {
    const existing = run.projection.toolCalls.find(
      (tc) => tc.id === event.toolCallId,
    );
    const startedAt =
      existing?.startedAt ?? event.startedAt ?? nowIso ?? new Date().toISOString();
    const executionTarget =
      existing?.executionTarget ??
      event.executionTarget ??
      resolveToolExecutionTarget(event.name, run.resolvedExecutionTarget);
    return {
      ...event,
      startedAt,
      ...(executionTarget ? { executionTarget: { ...executionTarget } } : {}),
    };
  }
  if (event.type === 'tool_completed') {
    const existing = run.projection.toolCalls.find(
      (tc) => tc.id === event.toolCallId,
    );
    const completedAt = event.completedAt ?? nowIso ?? new Date().toISOString();
    const durationMs =
      event.durationMs ?? computeDurationMs(existing?.startedAt, completedAt);
    const executionTarget =
      existing?.executionTarget ??
      event.executionTarget ??
      resolveToolExecutionTarget(event.name, run.resolvedExecutionTarget);
    return {
      ...event,
      completedAt,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(executionTarget ? { executionTarget: { ...executionTarget } } : {}),
    };
  }
  return event;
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
        toolCalls: upsertRunningToolCall(projection.toolCalls, event),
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
    case 'budget_stopped':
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
    case 'budget_stopped':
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
          ...(event.startedAt !== undefined ? { startedAt: event.startedAt } : {}),
          ...(event.executionTarget
            ? { executionTarget: { ...event.executionTarget } }
            : {}),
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
          ...(event.input !== undefined ? { input: event.input } : {}),
          ...(event.output !== undefined ? { output: event.output } : {}),
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
          ...(event.completedAt !== undefined
            ? { completedAt: event.completedAt }
            : {}),
          ...(event.durationMs !== undefined
            ? { durationMs: event.durationMs }
            : {}),
          ...(event.executionTarget
            ? { executionTarget: { ...event.executionTarget } }
            : {}),
        },
      };
  }
}
