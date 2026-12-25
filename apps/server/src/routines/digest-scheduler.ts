import type { FastifyBaseLogger } from 'fastify';
import {
  toDigestSettingsDto,
  truncateDigestError,
  type DigestSettingsRecord,
} from '../repositories/digest-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  evaluateDueDigest,
  type DueDigestEvaluation,
} from './digest-schedule.js';
import {
  computeUserRoutineDigest,
  formatRoutineDigestText,
  resolveDigestDmDeliveryTarget,
  type DigestApprovalReader,
} from './routine-digest.js';

export const DEFAULT_DIGEST_POLL_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_LIMIT = 50;

export type { DigestApprovalReader };

export interface DigestChannelSender {
  sendTextOrThrow(
    channelId: string,
    chatId: string,
    text: string,
  ): Promise<void>;
}

export interface DigestSchedulerOptions {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly approvalCoordinator: DigestApprovalReader;
  readonly channelBridge: DigestChannelSender;
  readonly publicBaseUrl?: string;
  readonly pollIntervalMs?: number;
  readonly batchLimit?: number;
  readonly nowMs?: () => number;
  readonly schedulerEnabled?: boolean;
  readonly logger?: FastifyBaseLogger;
}

/**
 * In-process Routine Digest scheduler backed by atomic conditional DB claims
 * (`next_delivery_at <= now`). Tracks in-flight deliveries so `beginStop()` /
 * `stop()` performs clean two-phase async teardown before channel/DB shutdown.
 */
export class DigestScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeTick: Promise<number> | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly options: DigestSchedulerOptions) {}

  start(): void {
    if (this.timer !== null || this.stopped) {
      return;
    }
    const intervalMs =
      this.options.pollIntervalMs ?? DEFAULT_DIGEST_POLL_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.tickOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  /**
   * Phase 1 of shutdown: immediately stops scheduling new ticks and prevents
   * claiming additional due digests while in-flight deliveries settle.
   */
  beginStop(): void {
    this.stopped = true;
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
    const tickTasks: Promise<void>[] = [];

    try {
      const due = await this.options.repository.digest.listDue(now, batchLimit);
      for (const setting of due) {
        if (this.stopped) {
          break;
        }
        if (!setting.enabled || !setting.nextDeliveryAt) {
          continue;
        }
        const expectedNextDeliveryAt = new Date(setting.nextDeliveryAt);
        let evaluation: DueDigestEvaluation;
        try {
          evaluation = evaluateDueDigest(
            setting.deliveryTimeLocal,
            setting.timezone,
            expectedNextDeliveryAt,
            now,
          );
        } catch (err) {
          this.options.logger?.warn(
            { err, userId: setting.userId },
            'Failed to evaluate due Digest schedule',
          );
          continue;
        }

        const claimed = await this.options.repository.digest.claimDue({
          userId: setting.userId,
          expectedNextDeliveryAt,
          nextDeliveryAt: evaluation.nextDeliveryAt,
          now,
        });
        if (!claimed) {
          continue;
        }
        claimedCount += 1;

        if (evaluation.action === 'skip_missed') {
          this.broadcastSettings(claimed);
          continue;
        }

        const task = this.deliverClaimedDigest(claimed, now)
          .catch((err: unknown) => {
            this.options.logger?.error(
              { err, userId: claimed.userId },
              'Scheduled Routine Digest delivery failed unexpectedly',
            );
          })
          .finally(() => {
            this.inFlight.delete(task);
          });
        this.inFlight.add(task);
        tickTasks.push(task);
      }

      if (tickTasks.length > 0) {
        await Promise.allSettled(tickTasks);
      }
    } catch (err) {
      this.options.logger?.error({ err }, 'Digest scheduler tick failed');
    }

    return claimedCount;
  }

  private async deliverClaimedDigest(
    claimed: DigestSettingsRecord,
    windowEnd: Date,
  ): Promise<void> {
    const { digest, attentionItems } = await computeUserRoutineDigest(
      this.options.repository,
      this.options.approvalCoordinator,
      claimed.userId,
      claimed.lookbackHours,
      windowEnd,
    );

    if (
      claimed.skipIfEmpty &&
      digest.counts.total === 0 &&
      attentionItems.length === 0
    ) {
      this.broadcastSettings(claimed);
      return;
    }

    if (!claimed.channelBindingId) {
      await this.persistFailureAndBroadcast(
        claimed,
        'No digest delivery channel binding configured',
      );
      return;
    }

    const target = await resolveDigestDmDeliveryTarget(
      this.options.repository,
      claimed.userId,
      claimed.channelBindingId,
    );
    if (!target.ok) {
      await this.persistFailureAndBroadcast(claimed, target.message);
      return;
    }

    const text = formatRoutineDigestText(digest, attentionItems, {
      timezone: claimed.timezone,
      publicBaseUrl: this.options.publicBaseUrl,
    });

    try {
      await this.options.channelBridge.sendTextOrThrow(
        target.channel.id,
        target.externalChatId,
        text,
      );
    } catch (err) {
      const errorMessage =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Failed to deliver Routine Digest';
      await this.persistFailureAndBroadcast(claimed, errorMessage);
      return;
    }

    const deliveredAt = new Date((this.options.nowMs ?? Date.now)());
    const updated =
      await this.options.repository.digest.recordDeliveryOutcome(
        claimed.userId,
        {
          lastDeliveredAt: deliveredAt,
          lastError: null,
          now: deliveredAt,
        },
      );
    this.broadcastSettings(updated ?? claimed);
  }

  private async persistFailureAndBroadcast(
    claimed: DigestSettingsRecord,
    errorMessage: string,
  ): Promise<void> {
    const failedAt = new Date((this.options.nowMs ?? Date.now)());
    const updated =
      await this.options.repository.digest.recordDeliveryOutcome(
        claimed.userId,
        {
          lastError: truncateDigestError(errorMessage),
          now: failedAt,
        },
      );
    this.broadcastSettings(updated ?? claimed);
  }

  private broadcastSettings(record: DigestSettingsRecord): void {
    const settings = toDigestSettingsDto(
      record,
      this.options.schedulerEnabled ?? true,
    );
    this.options.registry.broadcastToUser(
      record.userId,
      'digest.settings.updated',
      { settings },
    );
  }
}
