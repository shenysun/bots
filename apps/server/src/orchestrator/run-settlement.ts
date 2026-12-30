import { randomUUID } from 'node:crypto';
import {
  RUN_BUDGET_EXCEEDED_ERROR_CODE,
  RUN_LOOP_DETECTED_ERROR_CODE,
  type ChatMessageDto,
  type ChatRunStatus,
  type RunBudgetStopInfo,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import type { ChatRunRecord } from '../repositories/chat-runs-store.js';
import type { BotsRepository } from '../repositories/types.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
import { buildTurnRunTrace } from '../transcript/tool-target.js';
import {
  appendTurnTrace,
  buildTurnTraceRecord,
} from '../transcript/turn-traces.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import type { ChatRunEnvelope, RunEventLog } from './run-buffer.js';
import {
  stopRunningToolCalls,
  toAssistantMessage,
  type ActiveRun,
  type OpenedRun,
} from './run-state.js';
import { persistInterruptedTurn } from './run-transcript.js';
import { stripSyntheticBudgetApprovalToolCalls } from './run-turn-approvals.js';
import { streamRunTurn, type RunTurnDeps, type RunTurnSinks } from './run-turn.js';
import type { SessionLeaseManager } from './session-leases.js';

export type TerminalRunStatus = Exclude<ChatRunStatus, 'running'>;

export interface RunFailure {
  readonly errorCode: string;
  readonly errorMessage: string;
}

export function budgetStopToRunFailure(
  budgetStop: RunBudgetStopInfo,
): RunFailure {
  const isLoop =
    budgetStop.reason === 'loop_identical_call' ||
    budgetStop.reason === 'loop_consecutive_errors';
  return {
    errorCode: isLoop
      ? RUN_LOOP_DETECTED_ERROR_CODE
      : RUN_BUDGET_EXCEEDED_ERROR_CODE,
    errorMessage: budgetStop.summary,
  };
}

export interface RunSettlementHost {
  readonly repository: BotsRepository;
  readonly sessionStore: BotsSessionStore;
  readonly registry: WsConnectionRegistry;
  readonly logger: FastifyBaseLogger;
  readonly leases: SessionLeaseManager;
  readonly runLog: RunEventLog;
  readonly runDeps: RunTurnDeps;
  publishOutcome(
    run: ActiveRun,
    status: TerminalRunStatus,
    envelope: ChatRunEnvelope,
  ): void;
  finish(
    run: ActiveRun,
    status: TerminalRunStatus,
    failure?: RunFailure,
  ): Promise<void>;
}

/**
 * Finalizes a completed turn: flushes transcripts, persists sidecar Run Trace
 * if the turn invoked tools, drops any mutated Bot leases, records finish, and
 * publishes `chat.run.completed`.
 */
export async function settleCompletedRun(
  host: RunSettlementHost,
  run: OpenedRun,
  message: ChatMessageDto,
  mutatedBotIds: ReadonlySet<string>,
): Promise<void> {
  // "Completed" tells clients the transcript is final, so its last flush and
  // sidecar trace must land first, and any mutated Bot lease must drop before broadcast.
  const completedAt = message.createdAt || new Date().toISOString();
  const toolCalls = message.toolCalls;
  const runTrace =
    toolCalls && toolCalls.length > 0
      ? buildTurnRunTrace(toolCalls, run.userMessage.createdAt, completedAt)
      : undefined;
  const settledMessage: ChatMessageDto = runTrace
    ? { ...message, runTrace }
    : message;

  await host.sessionStore.settle();
  if (toolCalls && toolCalls.length > 0) {
    await appendTurnTrace(
      host.repository,
      run.sessionId,
      buildTurnTraceRecord(run.runId, toolCalls, runTrace),
    );
  }
  await releaseOrDropLeases(host.leases, run.sessionId, mutatedBotIds);
  await host.finish(run, 'completed');
  host.publishOutcome(run, 'completed', {
    event: 'chat.run.completed',
    payload: {
      sessionId: run.sessionId,
      runId: run.runId,
      message: settledMessage,
    },
  });
  schedulePostTurnMemoryExtraction(host, run, settledMessage);
}

export function schedulePostTurnMemoryExtraction(
  host: RunSettlementHost,
  run: OpenedRun,
  message: ChatMessageDto,
): void {
  if (run.memorySuppressionGuard.isSuppressed()) {
    return;
  }
  const provider = host.runDeps.memoryProvider;
  if (!provider || provider.kind === 'disabled' || provider.kind === 'in_memory') {
    return;
  }
  const scope = run.bot.isDefault ? ('user' as const) : ('bot' as const);
  const target = {
    userId: run.userId,
    scope,
    ...(scope === 'bot' ? { botId: run.bot.id } : {}),
  };
  void (async () => {
    if (run.routineMeta !== undefined && scope === 'user') {
      const guardEnabled = await host.repository.getRoutineWriteGuardEnabled(
        run.userId,
      );
      if (guardEnabled !== false) {
        return;
      }
    }
    const extracted = await provider.extractFromTurn(target, [
      { role: 'user', content: run.prompt },
      { role: 'assistant', content: message.content },
    ]);
    if (extracted.length === 0) {
      return;
    }
    const memories = await provider.list(target);
    host.registry.broadcastToUser(run.userId, 'memories.updated', {
      scope,
      botId: scope === 'bot' ? run.bot.id : null,
      memories,
    });
  })().catch((err: unknown) => {
    host.logger.warn(
      { err, userId: run.userId, botId: run.bot.id, scope },
      'Post-turn memory extraction failed',
    );
  });
}

/**
 * Closes a stopped run: what it generated is persisted, announced, and kept
 * on screen.
 */
export async function settleCancelledRun(
  host: RunSettlementHost,
  run: OpenedRun,
  budgetStop?: RunBudgetStopInfo,
): Promise<void> {
  const failure = budgetStop ? budgetStopToRunFailure(budgetStop) : undefined;
  const bot = await host.repository.findBotRecordByIdForUser(
    run.botId,
    run.userId,
  );
  if (!bot) {
    // Deleted mid-run: no Bot is left to persist into or announce to.
    host.runLog.finish(run.sessionId, run.runId, 'cancelled', Date.now());
    await host.leases.drop(run.sessionId);
    await host.finish(run, 'cancelled', failure);
    return;
  }
  let message: ChatMessageDto;
  try {
    const fallbackAssistantId = randomUUID();
    const persistedAssistantId = await persistInterruptedTurn(
      run,
      bot.sdkSessionId,
      host.runDeps,
      budgetStop ? { forceAssistantEntryId: fallbackAssistantId } : undefined,
    );
    const stoppedAt = new Date().toISOString();
    const realToolCalls = stripSyntheticBudgetApprovalToolCalls(
      run.projection.toolCalls,
    );
    const toolCalls = stopRunningToolCalls(realToolCalls, stoppedAt);
    const runTrace = buildTurnRunTrace(
      toolCalls,
      run.userMessage.createdAt,
      stoppedAt,
      budgetStop,
    );
    const assistantMessageId = persistedAssistantId ?? fallbackAssistantId;
    const baseMessage = toAssistantMessage(
      { ...run.projection, toolCalls },
      assistantMessageId,
    );
    message = runTrace ? { ...baseMessage, runTrace } : baseMessage;
    if (toolCalls.length > 0 || budgetStop !== undefined) {
      await appendTurnTrace(
        host.repository,
        run.sessionId,
        buildTurnTraceRecord(run.runId, toolCalls, runTrace, assistantMessageId),
      );
    }
  } catch (err) {
    await settleFailedRun(host, run, err, new Set());
    return;
  }

  // Dropped rather than released: the next turn starts from a clean context.
  await host.leases.drop(run.sessionId);
  await host.finish(run, 'cancelled', failure);
  host.publishOutcome(run, 'cancelled', {
    event: 'chat.run.cancelled',
    payload: {
      sessionId: run.sessionId,
      runId: run.runId,
      message,
      ...(budgetStop ? { budgetStop } : {}),
    },
  });
}

/** Finalizes a failed run, releasing/dropping leases and publishing the error. */
export async function settleFailedRun(
  host: RunSettlementHost,
  run: ActiveRun,
  error: unknown,
  mutatedBotIds: ReadonlySet<string>,
): Promise<void> {
  const message =
    error instanceof Error ? error.message : 'Inference turn failed';
  const failure: RunFailure = {
    errorCode: 'INTERNAL_ERROR',
    errorMessage: message,
  };
  await releaseOrDropLeases(host.leases, run.sessionId, mutatedBotIds);
  await host.finish(run, 'failed', failure);
  host.publishOutcome(run, 'failed', {
    event: 'chat.run.failed',
    payload: {
      sessionId: run.sessionId,
      runId: run.runId,
      error: { code: 'INTERNAL_ERROR', message: failure.errorMessage },
    },
  });
}

async function releaseOrDropLeases(
  leases: SessionLeaseManager,
  sessionId: string,
  mutatedBotIds: ReadonlySet<string>,
): Promise<void> {
  if (mutatedBotIds.size > 0) {
    await Promise.all(
      [...mutatedBotIds].map((botId) => leases.dropByBotId(botId, sessionId)),
    );
  }
  // Safe no-op if sessionId's lease was dropped above; releases it if another Bot was mutated.
  leases.release(sessionId);
}

/**
 * Streams a single-Bot thread run and settles its terminal outcome. Returns
 * `true` when the completed turn requested bounded auto-continuation.
 */
export async function executeAndSettleThreadRun(
  host: RunSettlementHost,
  run: ActiveRun,
  sinks: RunTurnSinks,
): Promise<boolean> {
  try {
    const result = await streamRunTurn(run, host.runDeps, sinks);
    if (result.kind === 'completed') {
      await settleCompletedRun(
        host,
        result.run,
        result.message,
        result.mutatedBotIds,
      );
      return result.continuationRequested === true;
    }
    if (result.kind === 'cancelled') {
      await settleCancelledRun(host, result.run, result.budgetStop);
    } else {
      await settleFailedRun(host, result.run, result.error, result.mutatedBotIds);
    }
  } catch (err) {
    await settleFailedRun(host, run, err, new Set());
  }
  return false;
}

/** Broadcasts a terminal failure notice for a stale run swept on recovery. */
export function announceStaleChatRun(
  registry: WsConnectionRegistry,
  record: ChatRunRecord,
): void {
  registry.broadcastToUser(record.userId, 'chat.run.failed', {
    sessionId: record.sessionId,
    runId: record.id,
    error: {
      code: 'INTERNAL_ERROR',
      message: record.errorMessage ?? 'The reply was interrupted.',
      details: { reason: record.errorCode },
    },
  });
}
