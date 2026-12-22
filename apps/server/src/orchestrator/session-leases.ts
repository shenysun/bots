import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Ephemeral per-Session execution context: a private CLAUDE_CONFIG_DIR and the
 * SDK session bound to it. A lease is reused across turns and dropped once it
 * has been idle for `idleTtlMs`, or at once when its run is stopped or its Bot
 * configuration changes.
 */
export interface SessionLease {
  readonly sessionId: string;
  readonly botId: string;
  readonly botConfigFingerprint: string;
  readonly claudeConfigDir: string;
  readonly sdkSessionId: string | null;
  readonly activeRuns: number;
  readonly idleTimer: ReturnType<typeof setTimeout> | null;
}

export class SessionLeaseManager {
  private readonly leases = new Map<string, SessionLease>();
  private readonly releasingLeases = new Map<string, Promise<void>>();

  constructor(private readonly idleTtlMs: number) {}

  get count(): number {
    return this.leases.size;
  }

  has(sessionId: string): boolean {
    return this.leases.has(sessionId) || this.releasingLeases.has(sessionId);
  }

  /** Takes the Session's lease for one more run, creating or recreating it as needed. */
  async acquire(
    sessionId: string,
    persistedSessionId: string | null,
    botId = '',
    botConfigFingerprint = '',
    onLeaseCreated?: (claudeConfigDir: string) => Promise<void>,
  ): Promise<SessionLease> {
    const releasing = this.releasingLeases.get(sessionId);
    if (releasing) {
      await releasing;
    }

    const existing = this.leases.get(sessionId);
    if (existing) {
      if (existing.botConfigFingerprint !== botConfigFingerprint) {
        await this.drop(sessionId);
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
    if (onLeaseCreated) {
      try {
        await onLeaseCreated(claudeConfigDir);
      } catch (err) {
        await rm(claudeConfigDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
        throw err;
      }
    }
    const created: SessionLease = {
      sessionId,
      botId,
      botConfigFingerprint,
      claudeConfigDir,
      sdkSessionId: persistedSessionId,
      activeRuns: 1,
      idleTimer: null,
    };
    this.leases.set(sessionId, created);
    return created;
  }

  bindSession(sessionId: string, sdkSessionId: string): void {
    const lease = this.leases.get(sessionId);
    if (lease && lease.sdkSessionId !== sdkSessionId) {
      this.replace(lease, { sdkSessionId });
    }
  }

  /**
   * Gives back a run's hold on the lease, which is dropped after the idle TTL.
   */
  release(sessionId: string): void {
    const lease = this.leases.get(sessionId);
    if (!lease) {
      return;
    }
    const activeRuns = Math.max(0, lease.activeRuns - 1);
    const released = this.replace(lease, { activeRuns });
    if (activeRuns === 0 && !released.idleTimer) {
      const idleTimer = setTimeout(() => {
        void this.drop(sessionId);
      }, this.idleTtlMs);
      idleTimer.unref?.();
      this.replace(released, { idleTimer });
    }
  }

  /**
   * Drops the lease at once; `has(sessionId)` remains true until the directory
   * removal finishes so callers never observe a half-removed lease.
   */
  async drop(sessionId: string): Promise<void> {
    const inFlight = this.releasingLeases.get(sessionId);
    if (inFlight) {
      await inFlight;
      return;
    }

    const lease = this.leases.get(sessionId);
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
        if (this.leases.get(sessionId) === activeLease) {
          this.leases.delete(sessionId);
        }
        if (this.releasingLeases.get(sessionId) === releasePromise) {
          this.releasingLeases.delete(sessionId);
        }
      });

    this.releasingLeases.set(sessionId, releasePromise);
    await releasePromise;
  }

  /** Drops every lease belonging to `botId` (for immediate config reload). */
  async dropByBotId(botId: string, excludeSessionId?: string): Promise<void> {
    const targets = [...this.leases.values()]
      .filter(
        (lease) =>
          lease.botId === botId &&
          (lease.sessionId === excludeSessionId || lease.activeRuns === 0),
      )
      .map((lease) => lease.sessionId);
    await Promise.all(targets.map((id) => this.drop(id)));
  }

  async dropAll(): Promise<void> {
    await Promise.all([
      ...[...this.leases.keys()].map((sessionId) => this.drop(sessionId)),
      ...[...this.releasingLeases.values()],
    ]);
  }

  private replace(
    lease: SessionLease,
    patch: Partial<SessionLease>,
  ): SessionLease {
    const next = { ...lease, ...patch };
    this.leases.set(lease.sessionId, next);
    return next;
  }
}
