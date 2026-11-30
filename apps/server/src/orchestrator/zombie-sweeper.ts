import type { FastifyBaseLogger } from 'fastify';
import type { ChatRunRecord } from '../repositories/chat-runs-store.js';
import type { BotsRepository } from '../repositories/types.js';

/** `errorCode` of the runs closed because their owner stopped heartbeating. */
export const STALE_RUN_RECOVERED = 'STALE_RUN_RECOVERED' as const;

const STALE_RUN_MESSAGE =
  'The reply was interrupted because the server that was producing it ' +
  'went away.';

export interface ChatRunSweeperOptions {
  readonly repository: BotsRepository;
  readonly heartbeatIntervalMs: number;
  readonly staleThresholdMs: number;
  readonly sweepIntervalMs: number;
  readonly logger: FastifyBaseLogger;
}

export interface ChatRunSweeperHost {
  /** ids of the runs this instance is executing right now. */
  activeRunIds(): readonly string[];
  /** A `running` record was closed by the sweep. */
  onStaleRunFailed(record: ChatRunRecord): void;
  /** Runs after every sweep, including the one at startup. */
  afterSweep?(): void;
}

type Timer = ReturnType<typeof setInterval>;

/**
 * Keeps the `running` records of this instance's runs heartbeating and closes
 * the ones whose owner went away, which releases the Session's concurrency lock.
 */
export class ChatRunSweeper {
  private heartbeatTimer: Timer | null = null;
  private sweepTimer: Timer | null = null;

  constructor(
    private readonly options: ChatRunSweeperOptions,
    private readonly host: ChatRunSweeperHost,
  ) {}

  /**
   * Sweeps once before returning, so a restart recovers leftovers before the
   * first claim.
   */
  async start(): Promise<void> {
    await this.sweep();
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeat();
    }, this.options.heartbeatIntervalMs);
    this.sweepTimer = setInterval(() => {
      void this.sweep();
    }, this.options.sweepIntervalMs);
    this.heartbeatTimer.unref?.();
    this.sweepTimer.unref?.();
  }

  stop(): void {
    for (const timer of [this.heartbeatTimer, this.sweepTimer]) {
      if (timer) {
        clearInterval(timer);
      }
    }
    this.heartbeatTimer = null;
    this.sweepTimer = null;
  }

  private async heartbeat(): Promise<void> {
    try {
      await this.options.repository.touchChatRunHeartbeats(
        this.host.activeRunIds(),
        new Date(),
      );
    } catch (err) {
      this.options.logger.error(
        { err },
        'Failed to refresh chat run heartbeats',
      );
    }
  }

  private async sweep(): Promise<void> {
    const now = Date.now();
    try {
      // Refreshing this instance's runs first keeps the sweep from closing a
      // live one.
      await this.options.repository.touchChatRunHeartbeats(
        this.host.activeRunIds(),
        new Date(now),
      );
      const failed = await this.options.repository.failStaleChatRuns({
        staleBefore: new Date(now - this.options.staleThresholdMs),
        now: new Date(now),
        errorCode: STALE_RUN_RECOVERED,
        errorMessage: STALE_RUN_MESSAGE,
      });
      for (const record of failed) {
        this.host.onStaleRunFailed(record);
      }
      this.host.afterSweep?.();
    } catch (err) {
      this.options.logger.error({ err }, 'Failed to sweep stale chat runs');
    }
  }
}
