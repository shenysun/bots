import {
  pickPreferredMachine,
  resolveExecutionTargetStatus,
  type BotDto,
  type DesktopPlatform,
  type ExecutionTargetKind,
  type ExecutionTargetStatus,
  type TurnTargetOverride,
} from '@bots/protocol';
import {
  resolveEffectiveTargetPrefs,
  type EffectiveTargetPrefs,
} from '../orchestrator/turn-overrides.js';
import type {
  BotsRepository,
  DesktopHostRecord,
} from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import type { MachineCallCoordinator } from '../ws/machine-call-coordinator.js';
import type {
  MachineRegistry,
  RegisteredMachineConnection,
} from '../ws/machine-registry.js';
import type { CloudSandboxManager } from './cloud-sandbox-manager.js';
import {
  createDesktopHostExecutionTarget,
  type DesktopHostExecutionTargetOptions,
} from './desktop-target-adapter.js';
import { ExecutionTargetError, type ExecutionTarget } from './types.js';

export type ExecutionWorkspacePromptContext =
  | {
      readonly kind: 'cloud_sandbox';
      readonly botId: string;
    }
  | {
      readonly kind: 'desktop_host';
      readonly available: true;
      readonly label: string;
      readonly platform: DesktopPlatform;
      readonly arch: string;
      readonly defaultCwd: string;
    }
  | {
      readonly kind: 'desktop_host';
      readonly available: false;
      readonly reason: 'remote_use_disabled' | 'offline';
      readonly label?: string;
    };

export interface ResolvedExecutionTarget {
  readonly kind: ExecutionTargetKind;
  readonly targetKey: string;
  readonly available: boolean;
  readonly target: ExecutionTarget;
  readonly promptContext: ExecutionWorkspacePromptContext;
  readonly machineId?: string;
  readonly machineLabel?: string;
}

export interface ExecutionTargetRouterDeps {
  readonly repository: BotsRepository;
  readonly cloudSandboxManager: CloudSandboxManager;
  readonly machineRegistry: MachineRegistry;
  readonly machineCallCoordinator: MachineCallCoordinator;
  readonly registry: WsConnectionRegistry;
}

interface ConnectedDesktopCandidate {
  readonly record: DesktopHostRecord;
  readonly conn: RegisteredMachineConnection;
  readonly activityMs: number;
}

function createUnavailableExecutionTarget(message: string): ExecutionTarget {
  const fail = async (): Promise<never> => {
    throw new ExecutionTargetError('SANDBOX_UNAVAILABLE', message);
  };
  return {
    shell: fail,
    readFile: fail,
    writeFile: fail,
    editFile: fail,
    listDirectory: fail,
    findFiles: fail,
    searchContent: fail,
    browserNavigate: fail,
    browserSnapshot: fail,
    browserScreenshot: fail,
    browserAct: fail,
    deletePath: fail,
  };
}

function compareCandidates(
  a: ConnectedDesktopCandidate,
  b: ConnectedDesktopCandidate,
): number {
  if (b.activityMs !== a.activityMs) {
    return b.activityMs - a.activityMs;
  }
  const idDiff = a.record.machineId.localeCompare(b.record.machineId);
  return idDiff !== 0 ? idDiff : b.conn.generation - a.conn.generation;
}

function selectDesktopCandidate(
  candidates: readonly ConnectedDesktopCandidate[],
  effective: Pick<
    EffectiveTargetPrefs,
    'preferredMachineId' | 'strictPreferredMachine'
  >,
): ConnectedDesktopCandidate | null {
  return effective.strictPreferredMachine
    ? (candidates.find(
        (c) => c.record.machineId === effective.preferredMachineId,
      ) ?? null)
    : pickPreferredMachine(
        candidates,
        effective.preferredMachineId,
        (c) => c.record.machineId,
      );
}

function isSocketOpen(conn: RegisteredMachineConnection | null): conn is RegisteredMachineConnection {
  return conn !== null && conn.socket.readyState === conn.socket.OPEN;
}

/**
 * Resolves and locks the per-turn Execution Target for a Bot according to its
 * `targetPreference` (`auto` / `cloud_only` / `prefer_desktop`) and live
 * Desktop Host availability.
 */
export class ExecutionTargetRouter {
  private readonly broadcastQueueByUser = new Map<string, Promise<void>>();

  constructor(private readonly deps: ExecutionTargetRouterDeps) {}

  async resolveForTurn(input: {
    readonly userId: string;
    readonly bot: BotDto;
    readonly signal?: AbortSignal;
    readonly approvalGate?: DesktopHostExecutionTargetOptions['approvalGate'];
    readonly targetOverride?: TurnTargetOverride;
  }): Promise<ResolvedExecutionTarget | null> {
    const { userId, bot, signal, approvalGate, targetOverride } = input;
    if (!bot.executionEnabled) {
      return null;
    }
    const effective = resolveEffectiveTargetPrefs(bot, targetOverride);
    if (effective.targetPreference === 'cloud_only') {
      return this.buildCloudTarget(userId, bot.id);
    }

    const { candidates, records } = await this.listOnlineCandidates(userId);
    const activeDesktop = selectDesktopCandidate(
      candidates.filter((c) => c.record.remoteUseEnabled),
      effective,
    );
    if (activeDesktop) {
      return this.buildDesktopTarget(userId, activeDesktop, signal, approvalGate);
    }

    if (effective.targetPreference === 'auto') {
      return this.buildCloudTarget(userId, bot.id);
    }

    const onlineDisabled = selectDesktopCandidate(
      candidates.filter((c) => !c.record.remoteUseEnabled),
      effective,
    );
    const pinnedOfflineRecord =
      effective.strictPreferredMachine && !onlineDisabled
        ? (records.find((r) => r.machineId === effective.preferredMachineId) ??
          null)
        : null;
    return this.buildUnavailableDesktopTarget(
      onlineDisabled?.record ?? null,
      pinnedOfflineRecord,
    );
  }

  async getStatusForUser(
    userId: string,
    botId?: string,
    precomputedCloudStatus?: ExecutionTargetStatus,
  ): Promise<{
    readonly status: ExecutionTargetStatus;
    readonly cloudSandboxStatus: ExecutionTargetStatus;
  }> {
    const [cloudSandboxStatus, records, targetBot] = await Promise.all([
      precomputedCloudStatus
        ? Promise.resolve(precomputedCloudStatus)
        : this.deps.cloudSandboxManager.getExecutionTargetStatus(userId),
      this.deps.repository.listDesktopHostsByUserId(userId),
      this.resolveBotForStatus(userId, botId),
    ]);
    const machines = this.deps.machineRegistry.listDtos(records);
    const status = resolveExecutionTargetStatus({
      targetPreference: targetBot?.targetPreference ?? 'auto',
      preferredMachineId: targetBot?.preferredMachineId ?? null,
      cloudSandboxStatus,
      machines,
    });
    return { status, cloudSandboxStatus };
  }

  broadcastStatus(
    userId: string,
    precomputedCloudStatus?: ExecutionTargetStatus,
  ): Promise<void> {
    const previous = this.broadcastQueueByUser.get(userId) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(async () => {
        const { status, cloudSandboxStatus } = await this.getStatusForUser(
          userId,
          undefined,
          precomputedCloudStatus,
        );
        this.deps.registry.broadcastToUser(userId, 'execution.target.updated', {
          status,
          cloudSandboxStatus,
        });
      })
      .finally(() => {
        if (this.broadcastQueueByUser.get(userId) === current) {
          this.broadcastQueueByUser.delete(userId);
        }
      });
    this.broadcastQueueByUser.set(userId, current);
    return current;
  }

  private async resolveBotForStatus(
    userId: string,
    botId?: string,
  ): Promise<BotDto | null> {
    if (botId) {
      return this.deps.repository.findBotByIdForUser(botId, userId);
    }
    const bots = await this.deps.repository.listBotsByUserId(userId);
    return (
      bots.find((b) => b.isDefault && !b.archivedAt) ??
      bots.find((b) => !b.archivedAt) ??
      bots.find((b) => b.isDefault) ??
      bots[0] ??
      null
    );
  }

  private async listOnlineCandidates(userId: string): Promise<{
    readonly candidates: ConnectedDesktopCandidate[];
    readonly records: DesktopHostRecord[];
  }> {
    const records = await this.deps.repository.listDesktopHostsByUserId(userId);
    const candidates: ConnectedDesktopCandidate[] = [];
    for (const record of records) {
      const conn = this.deps.machineRegistry.getConnection(
        userId,
        record.machineId,
      );
      if (!isSocketOpen(conn)) {
        continue;
      }
      const recordMs = Date.parse(record.lastSeenAt) || 0;
      candidates.push({
        record,
        conn,
        activityMs: Math.max(recordMs, conn.lastActivityAt),
      });
    }
    return { candidates: candidates.sort(compareCandidates), records };
  }

  private buildCloudTarget(
    userId: string,
    botId: string,
  ): ResolvedExecutionTarget {
    return {
      kind: 'cloud_sandbox',
      targetKey: 'cloud_sandbox',
      available: true,
      target: this.deps.cloudSandboxManager.getTargetForBot(userId, botId),
      promptContext: { kind: 'cloud_sandbox', botId },
    };
  }

  private buildDesktopTarget(
    userId: string,
    candidate: ConnectedDesktopCandidate,
    signal?: AbortSignal,
    approvalGate?: DesktopHostExecutionTargetOptions['approvalGate'],
  ): ResolvedExecutionTarget {
    const { record, conn } = candidate;
    return {
      kind: 'desktop_host',
      targetKey: JSON.stringify([
        'desktop_host',
        record.machineId,
        record.platform,
        conn.defaultCwd,
      ]),
      available: true,
      machineId: record.machineId,
      machineLabel: record.label,
      target: createDesktopHostExecutionTarget({
        userId,
        machineId: record.machineId,
        expectedGeneration: conn.generation,
        capabilities: conn.capabilities,
        coordinator: this.deps.machineCallCoordinator,
        signal,
        approvalGate,
      }),
      promptContext: {
        kind: 'desktop_host',
        available: true,
        label: record.label,
        platform: record.platform,
        arch: record.arch,
        defaultCwd: conn.defaultCwd,
      },
    };
  }

  private buildUnavailableDesktopTarget(
    onlineDisabledRecord: DesktopHostRecord | null,
    pinnedOfflineRecord: DesktopHostRecord | null = null,
  ): ResolvedExecutionTarget {
    if (onlineDisabledRecord) {
      const message =
        `Desktop host "${onlineDisabledRecord.label}" is online, but "Allow Remote Use" is disabled. ` +
        'Enable remote use on that computer to execute tools on it (prefer_desktop will not fall back to Cloud Sandbox).';
      return {
        kind: 'desktop_host',
        targetKey: 'desktop_host:unavailable:remote_use_disabled',
        available: false,
        machineId: onlineDisabledRecord.machineId,
        machineLabel: onlineDisabledRecord.label,
        target: createUnavailableExecutionTarget(message),
        promptContext: {
          kind: 'desktop_host',
          available: false,
          reason: 'remote_use_disabled',
          label: onlineDisabledRecord.label,
        },
      };
    }

    const message = pinnedOfflineRecord
      ? `Desktop host "${pinnedOfflineRecord.label}" is currently offline ` +
        '(prefer_desktop will not fall back to another host or Cloud Sandbox).'
      : 'No Desktop Host is currently online for this account ' +
        '(prefer_desktop will not fall back to Cloud Sandbox).';
    return {
      kind: 'desktop_host',
      targetKey: 'desktop_host:unavailable:offline',
      available: false,
      ...(pinnedOfflineRecord
        ? {
            machineId: pinnedOfflineRecord.machineId,
            machineLabel: pinnedOfflineRecord.label,
          }
        : {}),
      target: createUnavailableExecutionTarget(message),
      promptContext: {
        kind: 'desktop_host',
        available: false,
        reason: 'offline',
        ...(pinnedOfflineRecord ? { label: pinnedOfflineRecord.label } : {}),
      },
    };
  }
}
