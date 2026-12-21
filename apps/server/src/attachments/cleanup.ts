import type { FastifyBaseLogger } from 'fastify';
import type {
  AttachmentRecord,
  AttachmentScopeType,
} from '../repositories/attachment-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { AttachmentStorage } from './types.js';

export const DEFAULT_ORPHAN_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_SWEEP_BATCH_LIMIT = 100;
const MAX_SWEEP_BATCHES_PER_PASS = 50;

export interface AttachmentCleanupDeps {
  readonly repository: BotsRepository;
  readonly attachmentStorage: AttachmentStorage;
  readonly logger?: FastifyBaseLogger;
}

/**
 * Deletes the given attachment records from underlying storage (resiliently,
 * logging warnings on failure without blocking DB cleanup) and from the DB.
 */
export async function deleteAttachmentRecords(
  records: readonly AttachmentRecord[],
  deps: AttachmentCleanupDeps,
): Promise<number> {
  if (records.length === 0) {
    return 0;
  }
  await Promise.all(
    records.map(async (record) => {
      try {
        await deps.attachmentStorage.deleteObject(record.storageKey);
      } catch (err) {
        deps.logger?.warn(
          { err, attachmentId: record.id, storageKey: record.storageKey },
          'Failed to delete attachment object from storage during cleanup',
        );
      }
    }),
  );
  return deps.repository.deleteAttachmentsByIds(records.map((r) => r.id));
}

/**
 * Cascade-deletes every attachment bound to a Thread (`scopeType: 'thread'`)
 * or Group (`scopeType: 'group'`) from both storage and DB.
 */
export async function purgeAttachmentsForScope(
  scopeType: AttachmentScopeType,
  scopeId: string,
  deps: AttachmentCleanupDeps,
): Promise<number> {
  const records = await deps.repository.listAttachmentsByScope(
    scopeType,
    scopeId,
  );
  return deleteAttachmentRecords(records, deps);
}

export interface AttachmentCleanupSweeperOptions extends AttachmentCleanupDeps {
  readonly orphanTtlMs: number;
  readonly sweepIntervalMs?: number;
  readonly batchLimit?: number;
  readonly nowMs?: () => number;
}

/**
 * Periodically removes unbound (`pending`) attachments older than `orphanTtlMs`
 * from both `AttachmentStorage` and `bots_attachments`. Bound attachments are
 * never touched.
 */
export class AttachmentCleanupSweeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeSweep: Promise<number> | null = null;
  private stopped = false;

  constructor(private readonly options: AttachmentCleanupSweeperOptions) {}

  start(): void {
    if (this.timer !== null || this.stopped) {
      return;
    }
    const intervalMs =
      this.options.sweepIntervalMs ?? DEFAULT_ORPHAN_SWEEP_INTERVAL_MS;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeSweep !== null) {
      await this.activeSweep.catch(() => undefined);
    }
  }

  async sweepOnce(): Promise<number> {
    if (this.activeSweep !== null) {
      return this.activeSweep;
    }
    const sweep = this.runSweep().finally(() => {
      if (this.activeSweep === sweep) {
        this.activeSweep = null;
      }
    });
    this.activeSweep = sweep;
    return sweep;
  }

  private async runSweep(): Promise<number> {
    const nowMs = this.options.nowMs ?? Date.now;
    const batchLimit = this.options.batchLimit ?? DEFAULT_SWEEP_BATCH_LIMIT;
    const cutoff = new Date(nowMs() - this.options.orphanTtlMs);
    let totalDeleted = 0;

    try {
      for (let i = 0; i < MAX_SWEEP_BATCHES_PER_PASS; i += 1) {
        if (this.stopped) {
          break;
        }
        const expired =
          await this.options.repository.listExpiredPendingAttachments(
            cutoff,
            batchLimit,
          );
        if (expired.length === 0) {
          break;
        }
        totalDeleted += await deleteAttachmentRecords(expired, this.options);
        if (expired.length < batchLimit) {
          break;
        }
      }
    } catch (err) {
      this.options.logger?.error(
        { err },
        'Failed to sweep expired orphan attachments',
      );
    }
    return totalDeleted;
  }
}
