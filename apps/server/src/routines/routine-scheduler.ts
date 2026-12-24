import type { FastifyBaseLogger } from 'fastify';
import type { RoutineRecord } from '../repositories/routine-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  broadcastUserRoutines,
  type WebhookUrlBuilder,
} from './routine-broadcast.js';
import type {
  DispatchRoutineOptions,
  RoutineDispatcher,
  RoutineDispatchResult,
} from './routine-dispatcher.js';
import { evaluateDueSchedule } from './schedule.js';

export const DEFAULT_SCHEDULER_POLL_INTERVAL_MS = 15_000;
const DEFAULT_BATCH_LIMIT = 50;

export interface RoutineSchedulerOptions {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly dispatcher: RoutineDispatcher;
  readonly buildWebhookUrlForId?: WebhookUrlBuilder;
  readonly pollIntervalMs?: number;
  readonly batchLimit?: number;
  readonly nowMs?: () => number;
  readonly logger?: FastifyBaseLogger;
}

/**
 * In-process Routine scheduler backed by atomic conditional DB claims
 * (`next_run_at <= now`). Tracks in-flight dispatches so `stop()` performs
 * clean two-phase async teardown.
 */
export class RoutineScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeTick: Promise<number> | null = null;
  private readonly inFlight = new Set<Promise<RoutineDispatchResult>>();
  private readonly stopController = new AbortController();
  private stopped = false;

  constructor(private readonly options: RoutineSchedulerOptions) {}

  start(): void {
    if (this.timer !== null || this.stopped) {
      return;
    }
    const intervalMs =
      this.options.pollIntervalMs ?? DEFAULT_SCHEDULER_POLL_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.tickOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  /**
   * Phase 1 of shutdown: immediately stops scheduling new ticks, prevents new
   * dispatches, and aborts any busy-retry waits so active turns can be disposed
   * before awaiting `stop()`.
   */
  beginStop(): void {
    this.stopped = true;
    this.stopController.abort();
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async stop(): Promise<void> {
    this.beginStop();
    if (this.activeTick !== null) {
      await this.activeTick.catch(() => undefined);
    }
    await this.waitForIdle();
  }

  async waitForIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  /**
   * Enqueues an asynchronous Routine dispatch (used by scheduler ticks,
   * Webhook 202 Accepted ingress, and `routines.runNow`) and tracks it until
   * settled so shutdown tears down cleanly.
   */
  enqueueDispatch(
    routine: RoutineRecord,
    dispatchOptions: Omit<DispatchRoutineOptions, 'signal'>,
  ): Promise<RoutineDispatchResult> {
    if (this.stopped) {
      if (dispatchOptions.routineRunId) {
        const finishedAt = new Date((this.options.nowMs ?? Date.now)());
        return this.options.repository
          .finishRoutineRun(dispatchOptions.routineRunId, {
            status: 'aborted',
            errorMessage: 'Routine scheduler is stopping',
            finishedAt,
          })
          .then((item) => {
            if (item) {
              this.options.registry.broadcastToUser(
                routine.userId,
                'activity.updated',
                { item },
              );
            }
          })
          .catch(() => undefined)
          .then(() => ({ outcome: 'aborted' as const }));
      }
      return Promise.resolve({ outcome: 'aborted' });
    }
    const task = this.options.dispatcher
      .dispatchRoutine(routine, {
        ...dispatchOptions,
        signal: this.stopController.signal,
      })
      .catch(async (err: unknown): Promise<RoutineDispatchResult> => {
        this.options.logger?.error(
          { err, routineId: routine.id },
          'Background Routine dispatch failed unexpectedly',
        );
        if (dispatchOptions.routineRunId) {
          const finishedAt = new Date((this.options.nowMs ?? Date.now)());
          const item = await this.options.repository
            .finishRoutineRun(dispatchOptions.routineRunId, {
              status: 'failed',
              errorMessage:
                err instanceof Error
                  ? err.message
                  : 'Background Routine dispatch failed unexpectedly',
              finishedAt,
            })
            .catch(() => null);
          if (item) {
            this.options.registry.broadcastToUser(
              routine.userId,
              'activity.updated',
              { item },
            );
          }
        }
        return { outcome: 'failed', runId: 'unstarted', autoPaused: false };
      })
      .finally(() => {
        this.inFlight.delete(task);
      });
    this.inFlight.add(task);
    return task;
  }

  async tickOnce(): Promise<number> {
    if (this.activeTick !== null) {
      return this.activeTick;
    }
    const tick = this.runTick().finally(() => {
      if (this.activeTick === tick) {
        this.activeTick = null;
      }
    });
    this.activeTick = tick;
    return tick;
  }

  private async runTick(): Promise<number> {
    if (this.stopped) {
      return 0;
    }
    const nowMs = this.options.nowMs ?? Date.now;
    const now = new Date(nowMs());
    const batchLimit = this.options.batchLimit ?? DEFAULT_BATCH_LIMIT;
    let claimedCount = 0;

    try {
      const due = await this.options.repository.listDueScheduledRoutines(
        now,
        batchLimit,
      );
      for (const routine of due) {
        if (this.stopped) {
          break;
        }
        if (routine.trigger.kind !== 'schedule' || !routine.nextRunAt) {
          continue;
        }
        const expectedNextRunAt = new Date(routine.nextRunAt);
        let evaluation;
        try {
          evaluation = evaluateDueSchedule(
            routine.trigger,
            expectedNextRunAt,
            now,
          );
        } catch (err) {
          this.options.logger?.warn(
            { err, routineId: routine.id },
            'Failed to evaluate due Routine schedule',
          );
          continue;
        }

        if (evaluation.action === 'missed_once') {
          const errorMessage =
            'One-shot routine missed its 10-minute grace window';
          const claimed = await this.options.repository.claimScheduledRoutine({
            routineId: routine.id,
            expectedNextRunAt,
            nextRunAt: null,
            enabled: false,
            lastRunStatus: 'missed',
            lastRunAt: now,
            lastError: errorMessage,
            now,
          });
          if (claimed) {
            claimedCount += 1;
            const activity = await this.options.repository.recordRoutineRun({
              userId: claimed.userId,
              routineId: claimed.id,
              triggerKind: 'schedule',
              countedTowardQuota: false,
              status: 'missed',
              targetType: claimed.target.type,
              targetId: claimed.target.id,
              errorMessage,
              triggeredAt: now,
              finishedAt: now,
              durationMs: 0,
            });
            this.options.registry.broadcastToUser(
              claimed.userId,
              'activity.updated',
              { item: activity },
            );
            await this.broadcast(claimed.userId);
          }
          continue;
        }

        if (evaluation.action === 'skip_recurring') {
          const claimed = await this.options.repository.claimScheduledRoutine({
            routineId: routine.id,
            expectedNextRunAt,
            nextRunAt: evaluation.nextRunAt,
            now,
          });
          if (claimed) {
            claimedCount += 1;
            await this.broadcast(claimed.userId);
          }
          continue;
        }

        const claimed = await this.options.repository.claimScheduledRoutine({
          routineId: routine.id,
          expectedNextRunAt,
          nextRunAt: evaluation.nextRunAt,
          now,
        });
        if (!claimed) {
          continue;
        }
        claimedCount += 1;
        await this.broadcast(claimed.userId);
        void this.enqueueDispatch(claimed, { triggerKind: 'schedule' });
      }
    } catch (err) {
      this.options.logger?.error({ err }, 'Routine scheduler tick failed');
    }

    return claimedCount;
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
