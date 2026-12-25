import type { AttentionItem } from '@bots/protocol';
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
  buildRoutineDigest,
  formatRoutineDigestText,
} from './routine-digest.js';

export const DEFAULT_DIGEST_POLL_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_LIMIT = 50;
const HOUR_MS = 60 * 60 * 1000;

export interface DigestApprovalReader {
  listPendingByUser(userId: string): readonly AttentionItem[];
}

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
    const windowStart = new Date(
      windowEnd.getTime() - claimed.lookbackHours * HOUR_MS,
    );
    const runs = await this.options.repository.listRoutineRunsByUserInWindow(
      claimed.userId,
      windowStart,
      windowEnd,
    );
    const attentionItems = this.options.approvalCoordinator.listPendingByUser(
      claimed.userId,
    );

    if (claimed.skipIfEmpty && runs.length === 0 && attentionItems.length === 0) {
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

    const binding = await this.options.repository.channels.findBindingByIdForUser(
      claimed.channelBindingId,
      claimed.userId,
    );
    if (!binding) {
      await this.persistFailureAndBroadcast(
        claimed,
        'Configured digest delivery channel binding was not found',
      );
      return;
    }
    if (binding.externalChatType !== 'dm') {
      await this.persistFailureAndBroadcast(
        claimed,
        'Routine Digest can only be delivered to a private DM channel binding',
      );
      return;
    }

    const channel = await this.options.repository.channels.findChannelByIdForUser(
      binding.channelId,
      claimed.userId,
    );
    if (!channel || channel.deletedAt !== null) {
      await this.persistFailureAndBroadcast(
        claimed,
        'Configured digest delivery channel was not found',
      );
      return;
    }
    if (!channel.enabled) {
      await this.persistFailureAndBroadcast(
        claimed,
        'Configured digest delivery channel is disabled',
      );
      return;
    }

    const digest = buildRoutineDigest(runs, attentionItems.length, {
      windowStart,
      windowEnd,
      windowHours: claimed.lookbackHours,
      generatedAt: windowEnd,
    });
    const text = formatRoutineDigestText(digest, attentionItems, {
      timezone: claimed.timezone,
      publicBaseUrl: this.options.publicBaseUrl,
    });

    try {
      await this.options.channelBridge.sendTextOrThrow(
        channel.id,
        binding.externalChatId,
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
