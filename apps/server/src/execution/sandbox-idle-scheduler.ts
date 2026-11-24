export const DEFAULT_SANDBOX_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export interface SandboxTimerHandle {
  readonly id?: number;
}

export interface SandboxClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): SandboxTimerHandle;
  clearTimeout(handle: SandboxTimerHandle): void;
}

export class SystemSandboxClock implements SandboxClock {
  now(): number {
    return Date.now();
  }

  setTimeout(callback: () => void, delayMs: number): SandboxTimerHandle {
    const timer = globalThis.setTimeout(callback, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    return timer as unknown as SandboxTimerHandle;
  }

  clearTimeout(handle: SandboxTimerHandle): void {
    globalThis.clearTimeout(
      handle as unknown as ReturnType<typeof globalThis.setTimeout>,
    );
  }
}

interface FakeTimerEntry {
  id: number;
  fireAtMs: number;
  callback: () => void;
  cancelled: boolean;
}

/**
 * Deterministic virtual clock for testing idle timeouts without real sleeps.
 */
export class FakeSandboxClock implements SandboxClock {
  private currentTimeMs: number;
  private nextTimerId = 1;
  private readonly timers = new Map<number, FakeTimerEntry>();

  constructor(initialNowMs = 1_700_000_000_000) {
    this.currentTimeMs = initialNowMs;
  }

  now(): number {
    return this.currentTimeMs;
  }

  setTimeout(callback: () => void, delayMs: number): SandboxTimerHandle {
    const id = this.nextTimerId++;
    const fireAtMs = this.currentTimeMs + Math.max(0, delayMs);
    this.timers.set(id, { id, fireAtMs, callback, cancelled: false });
    return { id };
  }

  clearTimeout(handle: SandboxTimerHandle): void {
    if (typeof handle.id !== 'number') return;
    const entry = this.timers.get(handle.id);
    if (entry) {
      entry.cancelled = true;
      this.timers.delete(handle.id);
    }
  }

  get activeTimerCount(): number {
    return this.timers.size;
  }

  async advanceBy(ms: number): Promise<void> {
    if (ms < 0) {
      throw new Error('FakeSandboxClock.advanceBy requires non-negative ms');
    }
    const targetTime = this.currentTimeMs + ms;

    while (true) {
      let earliest: FakeTimerEntry | null = null;
      for (const entry of this.timers.values()) {
        if (entry.cancelled || entry.fireAtMs > targetTime) continue;
        if (!earliest || entry.fireAtMs < earliest.fireAtMs) {
          earliest = entry;
        }
      }
      if (!earliest) break;

      this.currentTimeMs = earliest.fireAtMs;
      this.timers.delete(earliest.id);
      earliest.callback();
      // Yield microtasks so async idle handlers can settle or reschedule.
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
    }

    this.currentTimeMs = targetTime;
  }
}

interface UserActivityState {
  inFlightCount: number;
  lastActiveAtMs: number;
  timer: SandboxTimerHandle | null;
}

export interface SandboxIdleSchedulerOptions {
  clock?: SandboxClock;
  idleTimeoutMs?: number;
  onIdleTimeout: (userId: string) => Promise<void>;
}

/**
 * Tracks per-user in-flight tool operations and schedules idle pause timers
 * once all operations complete without further activity for `idleTimeoutMs`.
 */
export class SandboxIdleScheduler {
  readonly clock: SandboxClock;
  readonly idleTimeoutMs: number;
  private readonly onIdleTimeout: (userId: string) => Promise<void>;
  private readonly users = new Map<string, UserActivityState>();
  private readonly pendingIdleTasks = new Set<Promise<void>>();
  private disposed = false;

  constructor(options: SandboxIdleSchedulerOptions) {
    this.clock = options.clock ?? new SystemSandboxClock();
    this.idleTimeoutMs =
      options.idleTimeoutMs ?? DEFAULT_SANDBOX_IDLE_TIMEOUT_MS;
    this.onIdleTimeout = options.onIdleTimeout;
  }

  private getOrCreateState(userId: string): UserActivityState {
    let state = this.users.get(userId);
    if (!state) {
      state = {
        inFlightCount: 0,
        lastActiveAtMs: this.clock.now(),
        timer: null,
      };
      this.users.set(userId, state);
    }
    return state;
  }

  private clearTimer(state: UserActivityState): void {
    if (state.timer !== null) {
      this.clock.clearTimeout(state.timer);
      state.timer = null;
    }
  }

  beginOperation(userId: string): void {
    const state = this.getOrCreateState(userId);
    state.inFlightCount += 1;
    state.lastActiveAtMs = this.clock.now();
    this.clearTimer(state);
  }

  endOperation(userId: string): void {
    const state = this.getOrCreateState(userId);
    state.inFlightCount = Math.max(0, state.inFlightCount - 1);
    state.lastActiveAtMs = this.clock.now();
    if (state.inFlightCount === 0) {
      this.scheduleIdle(userId);
    }
  }

  scheduleIdle(userId: string): void {
    if (this.disposed) return;
    const state = this.getOrCreateState(userId);
    this.clearTimer(state);
    if (state.inFlightCount > 0) return;

    state.lastActiveAtMs = this.clock.now();
    state.timer = this.clock.setTimeout(() => {
      state.timer = null;
      this.triggerIdleCheck(userId);
    }, this.idleTimeoutMs);
  }

  cancel(userId: string): void {
    const state = this.users.get(userId);
    if (!state) return;
    this.clearTimer(state);
  }

  getInFlightCount(userId: string): number {
    return this.users.get(userId)?.inFlightCount ?? 0;
  }

  private triggerIdleCheck(userId: string): void {
    if (this.disposed) return;
    const state = this.users.get(userId);
    if (!state || state.inFlightCount > 0) return;

    const elapsed = this.clock.now() - state.lastActiveAtMs;
    if (elapsed < this.idleTimeoutMs) {
      state.timer = this.clock.setTimeout(() => {
        state.timer = null;
        this.triggerIdleCheck(userId);
      }, this.idleTimeoutMs - elapsed);
      return;
    }

    const task = this.onIdleTimeout(userId)
      .catch(() => undefined)
      .finally(() => {
        this.pendingIdleTasks.delete(task);
      });
    this.pendingIdleTasks.add(task);
  }

  async waitForIdleTasks(): Promise<void> {
    while (this.pendingIdleTasks.size > 0) {
      await Promise.all([...this.pendingIdleTasks]);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const state of this.users.values()) {
      this.clearTimer(state);
    }
    await this.waitForIdleTasks();
    this.users.clear();
  }
}
