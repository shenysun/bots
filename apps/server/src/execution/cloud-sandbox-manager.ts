import type {
  ExecutionTargetStatus,
  ExecutionTargetStatusCode,
} from '@bots/protocol';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/gateway.js';
import {
  SandboxIdleScheduler,
  type SandboxClock,
} from './sandbox-idle-scheduler.js';
import { createBotExecutionTarget } from './sandbox-target-adapter.js';
import {
  ExecutionTargetError,
  type ExecutionTarget,
  type SandboxDriver,
  type SandboxInstance,
} from './types.js';
import {
  getBotWorkspaceDir,
  getSharedWorkspaceDir,
  WORKSPACE_ROOT,
} from './workspace-paths.js';

export interface CloudSandboxManagerOptions {
  repository: BotsRepository;
  driver: SandboxDriver;
  registry: WsConnectionRegistry;
  sandboxTemplate?: string;
  sandboxTimeoutMs?: number;
  clock?: SandboxClock;
  idleTimeoutMs?: number;
  onStatusChange?: (userId: string, status: ExecutionTargetStatus) => void;
}

interface EnsureSandboxResult {
  instance: SandboxInstance;
  recreated: boolean;
}

export interface AcquiredStreamingSandbox {
  readonly instance: SandboxInstance;
  readonly recreated: boolean;
  readonly release: () => void;
}

const SANDBOX_LABEL = 'Personal Cloud Sandbox';

function mapStatusToDto(
  status: ExecutionTargetStatusCode,
): ExecutionTargetStatus {
  return {
    kind: 'cloud_sandbox',
    status,
    label: SANDBOX_LABEL,
  };
}

function isSandboxExpiredError(err: unknown): boolean {
  return (
    err instanceof ExecutionTargetError &&
    (err.code === 'SANDBOX_EXPIRED' || err.code === 'NOT_FOUND')
  );
}

export class CloudSandboxManager {
  private readonly creationLocks = new Map<
    string,
    Promise<EnsureSandboxResult>
  >();
  private readonly pauseLocks = new Map<string, Promise<void>>();
  private readonly activeInstances = new Map<string, SandboxInstance>();
  private readonly initializedDirs = new Set<string>();
  private readonly idleScheduler: SandboxIdleScheduler;

  constructor(private readonly deps: CloudSandboxManagerOptions) {
    this.idleScheduler = new SandboxIdleScheduler({
      clock: deps.clock,
      idleTimeoutMs: deps.idleTimeoutMs,
      onIdleTimeout: (userId) => this.pauseForIdle(userId),
    });
  }

  async getExecutionTargetStatus(userId: string): Promise<ExecutionTargetStatus> {
    const record = await this.deps.repository.findCloudSandboxByUserId(userId);
    if (!record) {
      return mapStatusToDto('uninitialized');
    }
    return mapStatusToDto(record.status);
  }

  async waitForIdleTasks(): Promise<void> {
    await this.idleScheduler.waitForIdleTasks();
  }

  async dispose(): Promise<void> {
    await this.idleScheduler.dispose();
    this.activeInstances.clear();
    this.initializedDirs.clear();
  }

  async acquireStreamingInstance(
    userId: string,
  ): Promise<AcquiredStreamingSandbox> {
    this.idleScheduler.beginOperation(userId);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.idleScheduler.endOperation(userId);
    };
    try {
      const ensured = await this.ensureSandboxReady(userId);
      return {
        instance: ensured.instance,
        recreated: ensured.recreated,
        release,
      };
    } catch (err) {
      release();
      throw err;
    }
  }

  getTargetForBot(userId: string, botId: string): ExecutionTarget {
    const manager = this;

    async function runWithRecovery<T>(
      operation: (
        instance: SandboxInstance,
        context: { recreated: boolean },
      ) => Promise<T>,
    ): Promise<{ result: T; recreated: boolean }> {
      manager.idleScheduler.beginOperation(userId);
      try {
        const ensured = await manager.ensureSandboxReady(userId);
        await manager.ensureWorkspaceDirs(userId, ensured.instance, botId);

        let instance = ensured.instance;
        const recreated = ensured.recreated;

        try {
          const result = await operation(instance, { recreated });
          await manager.deps.repository
            .touchCloudSandboxActivity(userId)
            .catch(() => undefined);
          return { result, recreated };
        } catch (err) {
          if (
            err instanceof ExecutionTargetError &&
            err.code === 'SANDBOX_EXPIRED'
          ) {
            instance = await manager.recoverExpiredSandbox(userId, instance);
            await manager.ensureWorkspaceDirs(userId, instance, botId);
            const result = await operation(instance, { recreated: true });
            await manager.deps.repository
              .touchCloudSandboxActivity(userId)
              .catch(() => undefined);
            return { result, recreated: true };
          }
          throw err;
        }
      } finally {
        manager.idleScheduler.endOperation(userId);
      }
    }

    return createBotExecutionTarget(botId, runWithRecovery);
  }

  private broadcastStatus(
    userId: string,
    status: ExecutionTargetStatusCode,
  ): void {
    const dto = mapStatusToDto(status);
    if (this.deps.onStatusChange) {
      this.deps.onStatusChange(userId, dto);
      return;
    }
    this.deps.registry.broadcastToUser(userId, 'execution.target.updated', {
      status: dto,
    });
  }

  private clearInitializedDirsForUser(userId: string): void {
    const prefix = `${userId}:`;
    for (const key of this.initializedDirs) {
      if (key.startsWith(prefix)) {
        this.initializedDirs.delete(key);
      }
    }
  }

  private async pauseForIdle(userId: string): Promise<void> {
    if (this.idleScheduler.getInFlightCount(userId) > 0) {
      return;
    }
    const existingPause = this.pauseLocks.get(userId);
    if (existingPause) {
      await existingPause;
      return;
    }

    const pausePromise = this.performIdlePause(userId).finally(() => {
      if (this.pauseLocks.get(userId) === pausePromise) {
        this.pauseLocks.delete(userId);
      }
    });
    this.pauseLocks.set(userId, pausePromise);
    await pausePromise;
  }

  private async performIdlePause(userId: string): Promise<void> {
    const inFlightCreation = this.creationLocks.get(userId);
    if (inFlightCreation) {
      await inFlightCreation.catch(() => undefined);
    }
    if (this.idleScheduler.getInFlightCount(userId) > 0) {
      return;
    }

    const instance = this.activeInstances.get(userId);
    if (!instance) {
      return;
    }

    this.activeInstances.delete(userId);

    try {
      await instance.pause();
      await this.deps.repository.updateCloudSandboxStatus(userId, 'sleeping');
      this.broadcastStatus(userId, 'sleeping');
    } catch {
      this.clearInitializedDirsForUser(userId);
      await this.deps.repository
        .updateCloudSandboxStatus(userId, 'unavailable')
        .catch(() => undefined);
      this.broadcastStatus(userId, 'unavailable');
    }
  }

  private async ensureSandboxReady(
    userId: string,
  ): Promise<EnsureSandboxResult> {
    const pendingPause = this.pauseLocks.get(userId);
    if (pendingPause) {
      await pendingPause;
    }

    const cached = this.activeInstances.get(userId);
    if (cached) {
      return { instance: cached, recreated: false };
    }

    const inFlight = this.creationLocks.get(userId);
    if (inFlight) {
      return inFlight;
    }

    const lockPromise = this.provisionOrReconnect(userId).finally(() => {
      if (this.creationLocks.get(userId) === lockPromise) {
        this.creationLocks.delete(userId);
      }
    });

    this.creationLocks.set(userId, lockPromise);
    return lockPromise;
  }

  private async provisionOrReconnect(
    userId: string,
  ): Promise<EnsureSandboxResult> {
    const existing = await this.deps.repository.findCloudSandboxByUserId(userId);
    if (existing) {
      if (existing.status !== 'ready') {
        this.broadcastStatus(userId, 'waking');
      }
      try {
        const instance = await this.deps.driver.connectSandbox(
          existing.sandboxId,
          { timeoutMs: this.deps.sandboxTimeoutMs },
        );
        this.activeInstances.set(userId, instance);
        if (existing.status !== 'ready') {
          await this.deps.repository.updateCloudSandboxStatus(userId, 'ready');
          this.broadcastStatus(userId, 'ready');
        }
        this.idleScheduler.scheduleIdle(userId);
        return { instance, recreated: false };
      } catch (err) {
        if (!isSandboxExpiredError(err)) {
          throw err;
        }
        return this.createAndPersistSandbox(userId, true);
      }
    }

    return this.createAndPersistSandbox(userId, false);
  }

  private async recoverExpiredSandbox(
    userId: string,
    failedInstance: SandboxInstance,
  ): Promise<SandboxInstance> {
    const current = this.activeInstances.get(userId);
    if (current && current !== failedInstance) {
      return current;
    }
    if (current === failedInstance) {
      this.activeInstances.delete(userId);
      this.clearInitializedDirsForUser(userId);
    }

    const inFlight = this.creationLocks.get(userId);
    if (inFlight) {
      const res = await inFlight;
      return res.instance;
    }

    const lockPromise = this.createAndPersistSandbox(userId, true).finally(
      () => {
        if (this.creationLocks.get(userId) === lockPromise) {
          this.creationLocks.delete(userId);
        }
      },
    );
    this.creationLocks.set(userId, lockPromise);
    const res = await lockPromise;
    return res.instance;
  }

  private async createAndPersistSandbox(
    userId: string,
    isRecreation: boolean,
  ): Promise<EnsureSandboxResult> {
    if (isRecreation) {
      this.clearInitializedDirsForUser(userId);
      await this.deps.repository
        .updateCloudSandboxStatus(userId, 'recreating')
        .catch(() => undefined);
      this.broadcastStatus(userId, 'recreating');
    }

    const instance = await this.deps.driver.createSandbox({
      template: this.deps.sandboxTemplate,
      timeoutMs: this.deps.sandboxTimeoutMs,
    });
    await instance.makeDir(WORKSPACE_ROOT);
    await instance.makeDir(getSharedWorkspaceDir());

    await this.deps.repository.upsertCloudSandbox({
      userId,
      sandboxId: instance.sandboxId,
      workspaceRoot: WORKSPACE_ROOT,
      status: 'ready',
    });

    this.activeInstances.set(userId, instance);
    this.idleScheduler.scheduleIdle(userId);
    this.broadcastStatus(userId, 'ready');

    return { instance, recreated: isRecreation };
  }

  private async ensureWorkspaceDirs(
    userId: string,
    instance: SandboxInstance,
    botId: string,
  ): Promise<void> {
    const key = `${userId}:${botId}`;
    if (this.initializedDirs.has(key)) {
      return;
    }
    await instance.makeDir(getSharedWorkspaceDir());
    await instance.makeDir(getBotWorkspaceDir(botId));
    this.initializedDirs.add(key);
  }
}
