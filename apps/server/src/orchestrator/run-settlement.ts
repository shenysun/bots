import { randomUUID } from 'node:crypto';
import type { ChatRunStatus, ThreadMessageDto } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import type { BotsRepository } from '../repositories/types.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import type { ChatRunEnvelope, RunEventLog } from './run-buffer.js';
import {
  stopRunningToolCalls,
  toAssistantMessage,
  type ActiveRun,
  type OpenedRun,
} from './run-state.js';
import { persistInterruptedTurn } from './run-transcript.js';
import type { RunTurnDeps } from './run-turn.js';
import type { ThreadLeaseManager } from './thread-leases.js';

export type TerminalRunStatus = Exclude<ChatRunStatus, 'running'>;

export interface RunFailure {
  readonly errorCode: string;
  readonly errorMessage: string;
}

export interface RunSettlementHost {
  readonly repository: BotsRepository;
  readonly sessionStore: BotsSessionStore;
  readonly registry: WsConnectionRegistry;
  readonly logger: FastifyBaseLogger;
  readonly leases: ThreadLeaseManager;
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
 * Finalizes a completed turn: flushes transcripts, applies auto-title, drops
 * any mutated Bot leases, publishes `chat.run.completed`, and records finish.
 */
export async function settleCompletedRun(
  host: RunSettlementHost,
  run: OpenedRun,
  message: ThreadMessageDto,
  mutatedBotIds: ReadonlySet<string>,
): Promise<void> {
  // "Completed" tells clients the transcript is final, so its last flush
  // must land first, and any mutated Bot lease must drop before broadcast.
  await host.sessionStore.settle();
  await applyAutoTitle(host, run);
  await releaseOrDropLeases(host.leases, run.threadId, mutatedBotIds);
  await host.finish(run, 'completed');
  host.publishOutcome(run, 'completed', {
    event: 'chat.run.completed',
    payload: { threadId: run.threadId, runId: run.runId, message },
  });
}

/**
 * Closes a stopped run: what it generated is persisted, announced, and kept
 * on screen.
 */
export async function settleCancelledRun(
  host: RunSettlementHost,
  run: OpenedRun,
): Promise<void> {
  const thread = await host.repository.findThreadByIdForUser(
    run.threadId,
    run.userId,
  );
  if (!thread) {
    // Deleted mid-run: no Thread is left to persist into or announce to.
    host.runLog.finish(run.threadId, run.runId, 'cancelled', Date.now());
    await host.leases.drop(run.threadId);
    await host.finish(run, 'cancelled');
    return;
  }
  try {
    await persistInterruptedTurn(run, thread.sdkSessionId, host.runDeps);
  } catch (err) {
    await settleFailedRun(host, run, err, new Set());
    return;
  }

  const projection = {
    ...run.projection,
    toolCalls: stopRunningToolCalls(run.projection.toolCalls),
  };
  // Dropped rather than released: the next turn starts from a clean context.
  await host.leases.drop(run.threadId);
  await host.finish(run, 'cancelled');
  host.publishOutcome(run, 'cancelled', {
    event: 'chat.run.cancelled',
    payload: {
      threadId: run.threadId,
      runId: run.runId,
      message: toAssistantMessage(projection, randomUUID()),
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
  await releaseOrDropLeases(host.leases, run.threadId, mutatedBotIds);
  await host.finish(run, 'failed', failure);
  host.publishOutcome(run, 'failed', {
    event: 'chat.run.failed',
    payload: {
      threadId: run.threadId,
      runId: run.runId,
      error: { code: 'INTERNAL_ERROR', message: failure.errorMessage },
    },
  });
}

async function releaseOrDropLeases(
  leases: ThreadLeaseManager,
  threadId: string,
  mutatedBotIds: ReadonlySet<string>,
): Promise<void> {
  if (mutatedBotIds.size > 0) {
    await Promise.all(
      [...mutatedBotIds].map((botId) => leases.dropByBotId(botId, threadId)),
    );
    return;
  }
  leases.release(threadId);
}

async function applyAutoTitle(
  host: RunSettlementHost,
  run: ActiveRun,
): Promise<void> {
  if (run.autoTitle === null) {
    return;
  }
  try {
    const updated = await host.repository.updateThreadTitle(
      run.threadId,
      run.userId,
      run.autoTitle,
    );
    if (!updated) {
      return;
    }
    const threads = await host.repository.listThreadsByBotId(
      run.botId,
      run.userId,
    );
    host.registry.broadcastToUser(run.userId, 'threads.updated', {
      botId: run.botId,
      threads,
    });
  } catch (err) {
    // The turn itself succeeded; a missing title must not fail it.
    host.logger.error(
      { err, threadId: run.threadId },
      'Failed to title the Thread after its first turn',
    );
  }
}
