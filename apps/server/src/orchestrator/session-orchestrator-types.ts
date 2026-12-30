import type { ModelTier, RoutineTriggerMeta, TaintSource } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import type { AttachmentStorage } from '../attachments/types.js';
import type { RunBudgetDefaults } from '../config/env.js';
import type { ConnectorOAuthService } from '../connectors/oauth-service.js';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import type { ExecutionTargetRouter } from '../execution/execution-target-router.js';
import type { HandoffRegistry } from '../execution/handoff-registry.js';
import type { MemoryProvider } from '../memory/types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { RoutineRuntimeConfig } from '../routines/routine-broadcast.js';
import type { BotsSessionStore } from '../transcript/session-store.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import type { MachineRegistry } from '../ws/machine-registry.js';
import type { GroupResponderRouter } from './group-router.js';
import type { ModelTierMap, ModelTierPreflight } from './model-tiers.js';
import type { LoopBreakerThresholds } from './run-budget-guard.js';
import type { RoutineBudgetOverride } from './pending-messages.js';
import type { ActiveRun } from './run-state.js';
import type { ApprovalAlertNotice } from './run-turn.js';
import type { InferenceRunner } from './types.js';

/**
 * What a claimed run is launched with; the rest of its state is created at
 * launch.
 */
export type RunSeed = Omit<
  ActiveRun,
  | 'userMessage'
  | 'controller'
  | 'buffer'
  | 'projection'
  | 'taintTracker'
  | 'memorySuppressionGuard'
> & {
  readonly userMessageId?: string;
  readonly initialTaintSource?: TaintSource;
  readonly initialMemoryExtractionSuppressed?: boolean;
};

/** Security latches carried across a settled run into continuation hops. */
export interface SettledRunSecurity {
  readonly taintSource?: TaintSource;
  readonly memoryExtractionSuppressed?: boolean;
}

/** Metadata handed from a settled run to `AutoContinuationCoordinator`. */
export interface SettledRunContinuation extends SettledRunSecurity {
  readonly depth: number;
  readonly botId: string;
  readonly routineModelTier?: ModelTier | null;
  readonly routineBudget?: RoutineBudgetOverride;
  readonly routineMeta?: RoutineTriggerMeta;
}

/** Context recorded when a Bot emits an inline `setup_connector` prompt. */
export interface ConnectorSetupPromptInfo extends SettledRunSecurity {
  readonly userId: string;
  readonly sessionId: string;
  readonly botId: string;
  readonly routineMeta?: RoutineTriggerMeta;
  readonly routineModelTier?: ModelTier | null;
  readonly routineBudget?: RoutineBudgetOverride;
}

export interface TrackedRun {
  readonly run: ActiveRun;
  /** Settles once the run's outcome is recorded. It never rejects. */
  readonly done: Promise<void>;
  /** For group runs, message count settled before this run started. */
  readonly groupBaselineCount?: number;
}

export interface SessionOrchestratorOptions {
  repository: BotsRepository;
  sessionStore: BotsSessionStore;
  runner: InferenceRunner;
  registry: WsConnectionRegistry;
  model: string;
  modelTiers?: ModelTierMap;
  readonly modelTierPreflight?: ModelTierPreflight;
  readonly runBudgetDefaults?: Partial<RunBudgetDefaults>;
  logger: FastifyBaseLogger;
  /** Identity of this process, recorded as the owner of each run. */
  instanceId?: string;
  leaseTtlMs: number;
  heartbeatIntervalMs: number;
  staleThresholdMs: number;
  sweepIntervalMs: number;
  bufferRetentionMs: number;
  cloudSandboxManager?: CloudSandboxManager;
  executionTargetRouter?: ExecutionTargetRouter;
  approvalCoordinator?: ApprovalCoordinator;
  handoffRegistry?: HandoffRegistry;
  awaitHandoffTeardown?: (approvalId: string, reason?: string) => Promise<void>;
  machineRegistry?: MachineRegistry;
  connectorEncryptionKey?: Buffer;
  secretEncryptionKey?: Buffer;
  connectorOAuthService?: ConnectorOAuthService;
  memoryProvider?: MemoryProvider;
  attachmentStorage?: AttachmentStorage;
  attachmentSignedUrlTtlSec?: number;
  attachmentMaxPerMessage?: number;
  groupResponderRouter?: GroupResponderRouter;
  routineRuntime?: RoutineRuntimeConfig;
  loopThresholds?: LoopBreakerThresholds;
  onApprovalRequested?: (notice: ApprovalAlertNotice) => void;
}
