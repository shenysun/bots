import type { RoutineTriggerKind, RoutineTriggerMeta } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import {
  SessionBusyError,
  SessionNotFoundError,
  type SessionOrchestrator,
} from '../orchestrator/session-orchestrator.js';
import {
  AUTO_PAUSE_FAILURE_THRESHOLD,
  AUTO_RUN_QUOTA_WINDOW_MS,
  MAX_AUTO_RUNS_PER_HOUR_PER_USER,
  type RoutineRecord,
} from '../repositories/routine-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  broadcastUserRoutines,
  type WebhookUrlBuilder,
} from './routine-broadcast.js';
import { postRoutineAutoPauseNotice } from './routine-notice.js';

export const DEFAULT_BUSY_RETRY_INTERVAL_MS = 15_000;
export const DEFAULT_BUSY_MAX_WINDOW_MS = 120_000;

export interface RoutineDispatcherOptions {
  readonly repository: BotsRepository;
  readonly sessionStore: BotsSessionStore;
  readonly orchestrator: SessionOrchestrator;
  readonly registry: WsConnectionRegistry;
  readonly buildWebhookUrlForId?: WebhookUrlBuilder;
  readonly logger?: FastifyBaseLogger;
  readonly nowMs?: () => number;
  readonly retryIntervalMs?: number;
  readonly maxRetryWindowMs?: number;
}

export interface DispatchRoutineOptions {
  readonly triggerKind: RoutineTriggerKind;
  readonly promptOverride?: string;
  readonly manual?: boolean;
  readonly quotaAlreadyConsumed?: boolean;
  readonly signal?: AbortSignal;
}

export type RoutineDispatchResult =
  | { readonly outcome: 'succeeded'; readonly runId: string }
  | {
      readonly outcome: 'failed';
      readonly runId: string;
      readonly autoPaused: boolean;
    }
  | { readonly outcome: 'skipped_busy' }
  | { readonly outcome: 'rate_limited' }
  | { readonly outcome: 'target_missing' }
  | { readonly outcome: 'aborted' };

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (ms <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function shouldDisableScheduledOnce(
  routine: RoutineRecord,
  manual?: boolean,
): boolean {
  return (
    !manual &&
    routine.trigger.kind === 'schedule' &&
    routine.trigger.scheduleKind === 'once' &&
    routine.nextRunAt === null
  );
}

function isRoutineDispatchable(
  routine: RoutineRecord | null,
  manual?: boolean,
): routine is RoutineRecord {
  if (!routine || routine.deletedAt !== null) {
    return false;
  }
  return manual ? true : routine.enabled;
}

/**
 * Dispatches a Routine trigger into its target Bot Thread or Group main stream
 * without touching any user pending message slot, retrying boundedly on
 * `SessionBusyError` and enforcing hourly rate-limit and 5-failure auto-pause
 * guardrails.
 */
export class RoutineDispatcher {
  private readonly nowMs: () => number;
  private readonly retryIntervalMs: number;
  private readonly maxRetryWindowMs: number;

  constructor(private readonly options: RoutineDispatcherOptions) {
    this.nowMs = options.nowMs ?? Date.now;
    this.retryIntervalMs =
      options.retryIntervalMs ?? DEFAULT_BUSY_RETRY_INTERVAL_MS;
    this.maxRetryWindowMs =
      options.maxRetryWindowMs ?? DEFAULT_BUSY_MAX_WINDOW_MS;
  }

  /**
   * Atomically consumes one slot of the user's 60/hour automatic Routine run
   * quota. When rejected, records `rate_limited` and broadcasts `routines.updated`.
   */
  async consumeAutomaticQuotaOrRecordLimited(
    routine: RoutineRecord,
    triggerKind: RoutineTriggerKind,
  ): Promise<boolean> {
    const now = new Date(this.nowMs());
    const allowed = await this.options.repository.tryConsumeAutomaticRunQuota({
      userId: routine.userId,
      routineId: routine.id,
      triggerKind,
      now,
      windowMs: AUTO_RUN_QUOTA_WINDOW_MS,
      maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
    });
    if (!allowed) {
      await this.options.repository.recordRoutineRunOutcome(routine.id, {
        lastRunStatus: 'rate_limited',
        lastRunAt: now,
        lastError: `Hourly automatic routine run limit (${MAX_AUTO_RUNS_PER_HOUR_PER_USER}/hour) exceeded`,
        ...(shouldDisableScheduledOnce(routine, false)
          ? { enabled: false, nextRunAt: null }
          : {}),
        now,
      });
      await this.broadcast(routine.userId);
    }
    return allowed;
  }

  async dispatchRoutine(
    routine: RoutineRecord,
    dispatchOptions: DispatchRoutineOptions,
  ): Promise<RoutineDispatchResult> {
    const { triggerKind, promptOverride, manual, quotaAlreadyConsumed, signal } =
      dispatchOptions;

    if (signal?.aborted) {
      return { outcome: 'aborted' };
    }

    if (!manual && !quotaAlreadyConsumed) {
      const allowed = await this.consumeAutomaticQuotaOrRecordLimited(
        routine,
        triggerKind,
      );
      if (!allowed) {
        return { outcome: 'rate_limited' };
      }
    }

    const startedAtMs = this.nowMs();
    let waitedMs = 0;

    for (;;) {
      if (signal?.aborted) {
        return { outcome: 'aborted' };
      }
      const fresh = await this.options.repository.findRoutineById(routine.id);
      if (!isRoutineDispatchable(fresh, manual)) {
        return { outcome: 'aborted' };
      }

      const effectivePrompt = promptOverride ?? fresh.prompt;
      const triggeredAtIso = new Date(this.nowMs()).toISOString();
      const routineMeta: RoutineTriggerMeta = {
        routineId: fresh.id,
        routineName: fresh.name,
        triggerKind,
        triggeredAt: triggeredAtIso,
      };

      try {
        const started = await this.options.orchestrator.startRoutineTurn({
          userId: fresh.userId,
          sessionId: fresh.target.id,
          content: effectivePrompt,
          ...(fresh.target.type === 'group' &&
          fresh.target.mentionBotIds &&
          fresh.target.mentionBotIds.length > 0
            ? { mentionBotIds: [...fresh.target.mentionBotIds] }
            : {}),
          routineMeta,
          routineModelTier: fresh.modelTier,
        });
        return await this.settleStartedRun(
          fresh.id,
          started.runId,
          started.done,
          manual,
        );
      } catch (err) {
        if (err instanceof SessionBusyError) {
          const elapsedMs = Math.max(
            0,
            this.nowMs() - startedAtMs,
            waitedMs,
          );
          if (elapsedMs >= this.maxRetryWindowMs) {
            const latestBeforeSkip =
              await this.options.repository.findRoutineById(routine.id);
            if (!isRoutineDispatchable(latestBeforeSkip, manual)) {
              return { outcome: 'aborted' };
            }
            const now = new Date(this.nowMs());
            await this.options.repository.recordRoutineRunOutcome(
              latestBeforeSkip.id,
              {
                lastRunStatus: 'skipped_busy',
                lastRunAt: now,
                lastError: 'Target conversation remained busy for 2 minutes',
                ...(shouldDisableScheduledOnce(latestBeforeSkip, manual)
                  ? { enabled: false, nextRunAt: null }
                  : {}),
                now,
              },
            );
            await this.broadcast(latestBeforeSkip.userId);
            return { outcome: 'skipped_busy' };
          }
          const sleepMs = Math.min(
            this.retryIntervalMs,
            this.maxRetryWindowMs - elapsedMs,
          );
          const resumed = await abortableSleep(sleepMs, signal);
          if (!resumed) {
            return { outcome: 'aborted' };
          }
          waitedMs += sleepMs;
          continue;
        }

        if (err instanceof SessionNotFoundError) {
          await this.options.repository.cascadeDeleteRoutinesByTarget(
            fresh.target.type,
            fresh.target.id,
            fresh.userId,
            new Date(this.nowMs()),
          );
          await this.broadcast(fresh.userId);
          return { outcome: 'target_missing' };
        }

        this.options.logger?.error(
          { err, routineId: fresh.id },
          'Unexpected error while starting Routine turn',
        );
        return await this.recordFailureOutcome(
          fresh.id,
          'unstarted',
          err instanceof Error ? err.message : 'Routine dispatch failed',
          manual,
        );
      }
    }
  }

  private async settleStartedRun(
    routineId: string,
    runId: string,
    done: Promise<void>,
    manual?: boolean,
  ): Promise<RoutineDispatchResult> {
    await done;
    const runRecord = await this.options.repository.findChatRunById(runId);
    const latest = await this.options.repository.findRoutineById(routineId);
    if (!latest) {
      return { outcome: 'target_missing' };
    }

    const finishedAt = new Date(this.nowMs());
    if (runRecord?.status === 'completed') {
      const isOnce =
        latest.trigger.kind === 'schedule' &&
        latest.trigger.scheduleKind === 'once';
      await this.options.repository.recordRoutineRunOutcome(routineId, {
        lastRunStatus: 'succeeded',
        lastRunAt: finishedAt,
        lastError: null,
        consecutiveFailures: 0,
        ...(isOnce ? { enabled: false, nextRunAt: null } : {}),
        now: finishedAt,
      });
      await this.broadcast(latest.userId);
      return { outcome: 'succeeded', runId };
    }

    const errorMessage =
      runRecord?.errorMessage ??
      (runRecord?.status === 'cancelled'
        ? 'Routine run was cancelled'
        : 'Routine execution failed');
    return this.recordFailureOutcome(routineId, runId, errorMessage, manual);
  }

  private async recordFailureOutcome(
    routineId: string,
    runId: string,
    rawError: string,
    manual?: boolean,
  ): Promise<RoutineDispatchResult> {
    const latest = await this.options.repository.findRoutineById(routineId);
    if (!latest) {
      return { outcome: 'target_missing' };
    }
    const finishedAt = new Date(this.nowMs());
    const nextFailures = latest.consecutiveFailures + 1;
    const autoPaused = nextFailures >= AUTO_PAUSE_FAILURE_THRESHOLD;
    const shouldDisable =
      autoPaused || shouldDisableScheduledOnce(latest, manual);
    const lastError = rawError.slice(0, 500);

    await this.options.repository.recordRoutineRunOutcome(routineId, {
      lastRunStatus: 'failed',
      lastRunAt: finishedAt,
      lastError,
      consecutiveFailures: nextFailures,
      ...(shouldDisable ? { enabled: false, nextRunAt: null } : {}),
      now: finishedAt,
    });

    let noticeMessage = null;
    if (autoPaused) {
      try {
        noticeMessage = await postRoutineAutoPauseNotice({
          repository: this.options.repository,
          sessionStore: this.options.sessionStore,
          routine: latest,
          lastError,
          now: finishedAt,
        });
      } catch (err) {
        this.options.logger?.warn(
          { err, routineId },
          'Failed to post Routine auto-pause notice to target conversation',
        );
      }
    }

    if (noticeMessage) {
      this.options.registry.broadcastToUser(
        latest.userId,
        'routines.notice.posted',
        {
          sessionId: latest.target.id,
          routineId: latest.id,
          message: noticeMessage,
        },
      );
    }
    await this.broadcast(latest.userId);
    return { outcome: 'failed', runId, autoPaused };
  }

  private async broadcast(userId: string): Promise<void> {
    await broadcastUserRoutines(
      this.options.repository,
      this.options.registry,
      userId,
      this.options.buildWebhookUrlForId,
    );
  }
}
