import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Ephemeral per-Thread execution context: a private CLAUDE_CONFIG_DIR and the
 * SDK session bound to it. A lease is reused across turns and dropped once it
 * has been idle for `idleTtlMs`, or at once when its run is stopped or its Bot
 * configuration changes.
 */
export interface ThreadLease {
  readonly threadId: string;
  readonly botId: string;
  readonly botConfigFingerprint: string;
  readonly claudeConfigDir: string;
  readonly sdkSessionId: string | null;
  readonly activeRuns: number;
  readonly idleTimer: ReturnType<typeof setTimeout> | null;
}

export class ThreadLeaseManager {
  private readonly leases = new Map<string, ThreadLease>();
  private readonly releasingLeases = new Map<string, Promise<void>>();

  constructor(private readonly idleTtlMs: number) {}

  get count(): number {
    return this.leases.size;
  }

  has(threadId: string): boolean {
    return this.leases.has(threadId) || this.releasingLeases.has(threadId);
  }

  /** Takes the Thread's lease for one more run, creating or recreating it as needed. */
  async acquire(
    threadId: string,
    persistedSessionId: string | null,
    botId = '',
    botConfigFingerprint = '',
  ): Promise<ThreadLease> {
    const releasing = this.releasingLeases.get(threadId);
    if (releasing) {
      await releasing;
    }

    const existing = this.leases.get(threadId);
    if (existing) {
      if (existing.botConfigFingerprint !== botConfigFingerprint) {
        await this.drop(threadId);
      } else {
        if (existing.idleTimer) {
          clearTimeout(existing.idleTimer);
        }
        return this.replace(existing, {
          activeRuns: existing.activeRuns + 1,
          sdkSessionId: existing.sdkSessionId ?? persistedSessionId,
          idleTimer: null,
        });
      }
    }

    const claudeConfigDir = await realpath(
      await mkdtemp(join(tmpdir(), 'bots-claude-cfg-')),
    );
    const created: ThreadLease = {
      threadId,
      botId,
      botConfigFingerprint,
      claudeConfigDir,
      sdkSessionId: persistedSessionId,
      activeRuns: 1,
      idleTimer: null,
    };
    this.leases.set(threadId, created);
    return created;
  }

  bindSession(threadId: string, sdkSessionId: string): void {
    const lease = this.leases.get(threadId);
    if (lease && lease.sdkSessionId !== sdkSessionId) {
      this.replace(lease, { sdkSessionId });
    }
  }

  /**
   * Gives back a run's hold on the lease, which is dropped after the idle TTL.
   */
  release(threadId: string): void {
    const lease = this.leases.get(threadId);
    if (!lease) {
      return;
    }
    const activeRuns = Math.max(0, lease.activeRuns - 1);
    const released = this.replace(lease, { activeRuns });
    if (activeRuns === 0 && !released.idleTimer) {
      const idleTimer = setTimeout(() => {
        void this.drop(threadId);
      }, this.idleTtlMs);
      idleTimer.unref?.();
      this.replace(released, { idleTimer });
    }
  }

  /**
   * Drops the lease at once; `has(threadId)` remains true until the directory
   * removal finishes so callers never observe a half-removed lease.
   */
  async drop(threadId: string): Promise<void> {
    const inFlight = this.releasingLeases.get(threadId);
    if (inFlight) {
      await inFlight;
      return;
    }

    const lease = this.leases.get(threadId);
    if (!lease) {
      return;
    }
    let activeLease = lease;
    if (lease.idleTimer) {
      clearTimeout(lease.idleTimer);
      activeLease = this.replace(lease, { idleTimer: null });
    }

    const releasePromise = rm(activeLease.claudeConfigDir, {
      recursive: true,
      force: true,
    })
      .catch(() => undefined)
      .finally(() => {
        if (this.leases.get(threadId) === activeLease) {
          this.leases.delete(threadId);
        }
        if (this.releasingLeases.get(threadId) === releasePromise) {
          this.releasingLeases.delete(threadId);
        }
      });

    this.releasingLeases.set(threadId, releasePromise);
    await releasePromise;
  }

  /** Drops every lease belonging to `botId` (for immediate config reload). */
  async dropByBotId(botId: string, excludeThreadId?: string): Promise<void> {
    const targets = [...this.leases.values()]
      .filter(
        (lease) =>
          lease.botId === botId &&
          (lease.threadId === excludeThreadId || lease.activeRuns === 0),
      )
      .map((lease) => lease.threadId);
    await Promise.all(targets.map((id) => this.drop(id)));
  }

  async dropAll(): Promise<void> {
    await Promise.all([
      ...[...this.leases.keys()].map((threadId) => this.drop(threadId)),
      ...[...this.releasingLeases.values()],
    ]);
  }

  private replace(
    lease: ThreadLease,
    patch: Partial<ThreadLease>,
  ): ThreadLease {
    const next = { ...lease, ...patch };
    this.leases.set(lease.threadId, next);
    return next;
  }
}
