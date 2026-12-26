import {
  RUN_BUDGET_EXCEEDED_ERROR_CODE,
  RUN_LOOP_DETECTED_ERROR_CODE,
  type ActivityItem,
  type ActivityItemStatus,
  type RoutineTriggerKind,
  type RoutineTriggerMeta,
} from '@bots/protocol';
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
  type ConsumeAutomaticRunQuotaResult,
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
import {
  createRoutineSummaryCapture,
  type RoutineSummaryCapture,
} from './routine-summary-capture.js';

export const DEFAULT_BUSY_RETRY_INTERVAL_MS = 15_000;
export const DEFAULT_BUSY_MAX_WINDOW_MS = 120_000;

export interface RoutineTerminalAlert {
  readonly userId: string;
  readonly routine: RoutineRecord;
  readonly activity: ActivityItem;
  readonly autoPaused: boolean;
}

export interface RoutineDispatcherOptions {
  readonly repository: BotsRepository;
  readonly sessionStore: BotsSessionStore;
  readonly orchestrator: SessionOrchestrator;
  readonly registry: WsConnectionRegistry;
  readonly buildWebhookUrlForId?: WebhookUrlBuilder;
  readonly onTerminalAlert?: (alert: RoutineTerminalAlert) => void | Promise<void>;
  readonly logger?: FastifyBaseLogger;
  readonly nowMs?: () => number;
  readonly retryIntervalMs?: number;
  readonly maxRetryWindowMs?: number;
}

export interface DispatchRoutineOptions {
  readonly triggerKind: RoutineTriggerKind;
  readonly promptOverride?: string;
  readonly manual?: boolean;
  readonly routineRunId?: string;
  readonly signal?: AbortSignal;
}

export type RoutineDispatchResult =
  | { readonly outcome: 'succeeded'; readonly runId: string }
  | {
      readonly outcome: 'failed' | 'budget_stopped';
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
   * quota. When rejected, records a non-quota `rate_limited` history row and
   * broadcasts `routines.updated` and `activity.updated`.
   */
  async consumeAutomaticQuotaOrRecordLimited(
    routine: RoutineRecord,
    triggerKind: RoutineTriggerKind,
  ): Promise<ConsumeAutomaticRunQuotaResult> {
    const now = new Date(this.nowMs());
    const quota = await this.options.repository.tryConsumeAutomaticRunQuota({
      userId: routine.userId,
      routineId: routine.id,
      triggerKind,
      targetType: routine.target.type,
      targetId: routine.target.id,
      now,
      windowMs: AUTO_RUN_QUOTA_WINDOW_MS,
      maxRuns: MAX_AUTO_RUNS_PER_HOUR_PER_USER,
    });
    if (!quota.allowed) {
      const errorMessage = `Hourly automatic routine run limit (${MAX_AUTO_RUNS_PER_HOUR_PER_USER}/hour) exceeded`;
      await this.options.repository.recordRoutineRunOutcome(routine.id, {
        lastRunStatus: 'rate_limited',
        lastRunAt: now,
        lastError: errorMessage,
        ...(shouldDisableScheduledOnce(routine, false)
          ? { enabled: false, nextRunAt: null }
          : {}),
        now,
      });
      const activity = await this.options.repository.recordRoutineRun({
        userId: routine.userId,
        routineId: routine.id,
        triggerKind,
        countedTowardQuota: false,
        status: 'rate_limited',
        targetType: routine.target.type,
        targetId: routine.target.id,
        errorMessage,
        triggeredAt: now,
        finishedAt: now,
        durationMs: 0,
      });
      this.emitActivityUpdated(routine.userId, activity);
      await this.broadcast(routine.userId);
    }
    return quota;
  }

  async dispatchRoutine(
    routine: RoutineRecord,
    dispatchOptions: DispatchRoutineOptions,
  ): Promise<RoutineDispatchResult> {
    const { triggerKind, promptOverride, manual, signal } = dispatchOptions;
    let activeRoutineRunId = dispatchOptions.routineRunId;

    if (signal?.aborted) {
      await this.finalizeRun(routine.userId, activeRoutineRunId, {
        status: 'aborted',
        errorMessage: 'Routine dispatch aborted',
      });
      return { outcome: 'aborted' };
    }

    if (!manual && !activeRoutineRunId) {
      const quota = await this.consumeAutomaticQuotaOrRecordLimited(
        routine,
        triggerKind,
      );
      if (!quota.allowed) {
        return { outcome: 'rate_limited' };
      }
      activeRoutineRunId = quota.routineRunId;
    } else if (manual && !activeRoutineRunId) {
      const created = await this.options.repository.recordRoutineRun({
        userId: routine.userId,
        routineId: routine.id,
        triggerKind: 'manual',
        countedTowardQuota: false,
        status: 'running',
        targetType: routine.target.type,
        targetId: routine.target.id,
        triggeredAt: new Date(this.nowMs()),
      });
      activeRoutineRunId = created.id;
      this.emitActivityUpdated(routine.userId, created);
    }

    const startedAtMs = this.nowMs();
    let waitedMs = 0;

    for (;;) {
      if (signal?.aborted) {
        await this.finalizeRun(routine.userId, activeRoutineRunId, {
          status: 'aborted',
          errorMessage: 'Routine dispatch aborted',
        });
        return { outcome: 'aborted' };
      }
      const fresh = await this.options.repository.findRoutineById(routine.id);
      if (!isRoutineDispatchable(fresh, manual)) {
        await this.finalizeRun(routine.userId, activeRoutineRunId, {
          status: 'aborted',
          errorMessage: 'Routine was paused or deleted before running',
        });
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
        const summaryCapture = createRoutineSummaryCapture(
          this.options.registry,
          fresh.userId,
          fresh.target.id,
        );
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
            routineBudget: {
              maxSteps: fresh.maxSteps,
              maxSpendUsd: fresh.maxSpendUsd,
            },
          });
          return await this.settleStartedRun(
            fresh.id,
            fresh.userId,
            started.runId,
            started.done,
            summaryCapture,
            manual,
            activeRoutineRunId,
          );
        } finally {
          summaryCapture.detach();
        }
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
              await this.finalizeRun(routine.userId, activeRoutineRunId, {
                status: 'aborted',
                errorMessage: 'Routine was paused or deleted before running',
              });
              return { outcome: 'aborted' };
            }
            const now = new Date(this.nowMs());
            const errorMessage =
              'Target conversation remained busy for 2 minutes';
            await this.options.repository.recordRoutineRunOutcome(
              latestBeforeSkip.id,
              {
                lastRunStatus: 'skipped_busy',
                lastRunAt: now,
                lastError: errorMessage,
                ...(shouldDisableScheduledOnce(latestBeforeSkip, manual)
                  ? { enabled: false, nextRunAt: null }
                  : {}),
                now,
              },
            );
            await this.finalizeRun(latestBeforeSkip.userId, activeRoutineRunId, {
              status: 'skipped_busy',
              errorMessage,
              finishedAt: now,
            });
            await this.broadcast(latestBeforeSkip.userId);
            return { outcome: 'skipped_busy' };
          }
          const sleepMs = Math.min(
            this.retryIntervalMs,
            this.maxRetryWindowMs - elapsedMs,
          );
          const resumed = await abortableSleep(sleepMs, signal);
          if (!resumed) {
            await this.finalizeRun(routine.userId, activeRoutineRunId, {
              status: 'aborted',
              errorMessage: 'Routine dispatch aborted',
            });
            return { outcome: 'aborted' };
          }
          waitedMs += sleepMs;
          continue;
        }

        if (err instanceof SessionNotFoundError) {
          const now = new Date(this.nowMs());
          await this.options.repository.cascadeDeleteRoutinesByTarget(
            fresh.target.type,
            fresh.target.id,
            fresh.userId,
            now,
          );
          await this.finalizeRun(fresh.userId, activeRoutineRunId, {
            status: 'target_missing',
            errorMessage: 'Target conversation was not found',
            finishedAt: now,
          });
          await this.broadcast(fresh.userId);
          return { outcome: 'target_missing' };
        }

        this.options.logger?.error(
          { err, routineId: fresh.id },
          'Unexpected error while starting Routine turn',
        );
        return await this.recordFailureOutcome(
          fresh.id,
          fresh.userId,
          'unstarted',
          err instanceof Error ? err.message : 'Routine dispatch failed',
          manual,
          activeRoutineRunId,
        );
      }
    }
  }

  private async settleStartedRun(
    routineId: string,
    userId: string,
    runId: string,
    done: Promise<void>,
    summaryCapture: RoutineSummaryCapture,
    manual?: boolean,
    routineRunId?: string,
  ): Promise<RoutineDispatchResult> {
    await done;
    const runRecord = await this.options.repository.findChatRunById(runId);
    const latest = await this.options.repository.findRoutineById(routineId);
    if (!latest) {
      await this.finalizeRun(userId, routineRunId, {
        status: 'target_missing',
        chatRunId: runId,
        errorMessage: 'Routine was deleted while running',
      });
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
      await this.finalizeRun(latest.userId, routineRunId, {
        status: 'succeeded',
        chatRunId: runId,
        summary: summaryCapture.resolve(runId),
        errorMessage: null,
        finishedAt,
      });
      await this.broadcast(latest.userId);
      return { outcome: 'succeeded', runId };
    }

    const isBudgetStopped =
      runRecord?.errorCode === RUN_BUDGET_EXCEEDED_ERROR_CODE ||
      runRecord?.errorCode === RUN_LOOP_DETECTED_ERROR_CODE;
    const outcome: 'failed' | 'budget_stopped' = isBudgetStopped
      ? 'budget_stopped'
      : 'failed';
    const errorMessage =
      runRecord?.errorMessage ??
      (isBudgetStopped
        ? 'Routine run stopped by budget limit'
        : runRecord?.status === 'cancelled'
          ? 'Routine run was cancelled'
          : 'Routine execution failed');
    return this.recordFailureOutcome(
      routineId,
      latest.userId,
      runId,
      errorMessage,
      manual,
      routineRunId,
      outcome,
    );
  }

  private async recordFailureOutcome(
    routineId: string,
    userId: string,
    runId: string,
    rawError: string,
    manual?: boolean,
    routineRunId?: string,
    outcome: 'failed' | 'budget_stopped' = 'failed',
  ): Promise<RoutineDispatchResult> {
    const latest = await this.options.repository.findRoutineById(routineId);
    const chatRunId = runId === 'unstarted' ? null : runId;
    if (!latest) {
      await this.finalizeRun(userId, routineRunId, {
        status: 'target_missing',
        chatRunId,
        errorMessage: rawError,
      });
      return { outcome: 'target_missing' };
    }
    const finishedAt = new Date(this.nowMs());
    const nextFailures = latest.consecutiveFailures + 1;
    const autoPaused = nextFailures >= AUTO_PAUSE_FAILURE_THRESHOLD;
    const shouldDisable =
      autoPaused || shouldDisableScheduledOnce(latest, manual);
    const lastError = rawError.slice(0, 500);

    await this.options.repository.recordRoutineRunOutcome(routineId, {
      lastRunStatus: outcome,
      lastRunAt: finishedAt,
      lastError,
      consecutiveFailures: nextFailures,
      ...(shouldDisable ? { enabled: false, nextRunAt: null } : {}),
      now: finishedAt,
    });

    const activity = await this.finalizeRun(latest.userId, routineRunId, {
      status: outcome,
      chatRunId,
      errorMessage: lastError,
      finishedAt,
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
    if (activity && this.options.onTerminalAlert) {
      try {
        await this.options.onTerminalAlert({
          userId: latest.userId,
          routine: latest,
          activity,
          autoPaused,
        });
      } catch (err) {
        this.options.logger?.warn(
          { err, routineId },
          'Failed to emit Routine terminal alert',
        );
      }
    }
    return { outcome, runId, autoPaused };
  }

  private async finalizeRun(
    userId: string,
    routineRunId: string | undefined,
    input: {
      status: ActivityItemStatus;
      chatRunId?: string | null;
      summary?: string | null;
      errorMessage?: string | null;
      finishedAt?: Date;
    },
  ): Promise<ActivityItem | null> {
    if (!routineRunId) {
      return null;
    }
    const activity = await this.options.repository.finishRoutineRun(
      routineRunId,
      {
        status: input.status,
        ...(input.chatRunId !== undefined
          ? { chatRunId: input.chatRunId }
          : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.errorMessage !== undefined
          ? { errorMessage: input.errorMessage }
          : {}),
        finishedAt: input.finishedAt ?? new Date(this.nowMs()),
      },
    );
    if (activity) {
      this.emitActivityUpdated(userId, activity);
    }
    return activity;
  }

  private emitActivityUpdated(userId: string, item: ActivityItem): void {
    this.options.registry.broadcastToUser(userId, 'activity.updated', {
      item,
    });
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
