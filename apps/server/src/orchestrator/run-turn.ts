import { randomUUID } from 'node:crypto';
import type {
  ChatMessageDto,
  ModelTier,
  RoutineTriggerMeta,
  RunBudgetStopInfo,
  TaintSource,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import {
  buildMultimodalUserContent,
  type MultimodalUserContent,
} from '../attachments/multimodal-prompt.js';
import type { AttachmentStorage } from '../attachments/types.js';
import type { RunBudgetDefaults } from '../config/env.js';
import type { ConnectorOAuthService } from '../connectors/oauth-service.js';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import type { HandoffRegistry } from '../execution/handoff-registry.js';
import type {
  ExecutionTargetRouter,
  ResolvedExecutionTarget,
} from '../execution/execution-target-router.js';
import { createSecretExecutionBoundary } from '../execution/secret-execution-boundary.js';
import type { MachineRegistry } from '../ws/machine-registry.js';
import { createArtifactMcpServer, createArtifactToolDispatcher } from '../mcp/artifact-mcp.js';
import {
  createComputerMcpServer,
  createComputerToolDispatcher,
  type ActiveComputerTargetSummary,
  type ComputerMachinesSnapshot,
} from '../mcp/computer-mcp.js';
import {
  createSelfConfigMcpServer,
  createSelfConfigToolDispatcher,
} from '../mcp/self-config-mcp.js';
import { recallTurnMemoriesWithTimeout } from '../memory/memory-prompt.js';
import type { MemoryProvider } from '../memory/types.js';
import type { RoutineRuntimeConfig } from '../routines/routine-broadcast.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  computeAllowedTools,
  computeDisallowedTools,
} from './claude-sdk-runner.js';
import type { RoutineBudgetOverride } from './pending-messages.js';
import type { LoopBreakerThresholds } from './run-budget-guard.js';
import {
  mergeProjectionToolCalls,
  toAssistantMessage,
  type ActiveRun,
  type OpenedRun,
  type StreamOutcome,
} from './run-state.js';
import type { InterruptedTurnDeps } from './run-transcript.js';
import {
  buildApprovalGate,
  buildAutoHandoffSuppressionHooks,
  buildCloudSecretApprovalGate,
  buildGuardRoutineWrite,
  buildHumanHandoffGate,
  createTurnRunBudgetGuard,
  resolveExternalMcpSetup,
  stripSyntheticBudgetApprovalToolCalls,
  type LiveApprovalSink,
} from './run-turn-approvals.js';
import {
  resolveEffectiveModel,
  type ModelTierMap,
  type ModelTierPreflight,
} from './model-tiers.js';
import { materializeSkillsToConfigDir } from './skill-materializer.js';
import {
  buildBotSystemPrompt,
  computeBotConfigFingerprint,
  resolveEffectiveTimezone,
} from './system-prompt.js';
import {
  buildTurnOverrideRuntimeLines,
  resolveEffectiveTargetPrefs,
} from './turn-overrides.js';
import type {
  ApprovalAlertNotice,
  InferenceRunner,
  InferenceStreamEvent,
} from './types.js';

export type { ApprovalAlertNotice } from './types.js';

/** What running a turn needs, and what writing its transcript needs. */
export interface RunTurnDeps extends InterruptedTurnDeps {
  readonly runner: InferenceRunner;
  readonly registry: WsConnectionRegistry;
  readonly model: string;
  readonly modelTiers?: ModelTierMap;
  readonly modelTierPreflight?: ModelTierPreflight;
  readonly runBudgetDefaults?: RunBudgetDefaults;
  readonly cloudSandboxManager?: CloudSandboxManager;
  readonly executionTargetRouter?: ExecutionTargetRouter;
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly handoffRegistry?: HandoffRegistry;
  readonly awaitHandoffTeardown?: (
    approvalId: string,
    reason?: string,
  ) => Promise<void>;
  readonly machineRegistry?: MachineRegistry;
  readonly connectorEncryptionKey?: Buffer;
  readonly secretEncryptionKey?: Buffer;
  readonly connectorOAuthService?: ConnectorOAuthService;
  readonly memoryProvider?: MemoryProvider;
  readonly attachmentStorage?: AttachmentStorage;
  readonly attachmentSignedUrlTtlSec?: number;
  readonly routineRuntime?: RoutineRuntimeConfig;
  readonly loopThresholds?: LoopBreakerThresholds;
  readonly logger?: FastifyBaseLogger;
  readonly onApprovalRequested?: (notice: ApprovalAlertNotice) => void;
  readonly onConnectorSetupPrompted?: (info: {
    userId: string;
    sessionId: string;
    botId: string;
    routineMeta?: RoutineTriggerMeta;
    routineModelTier?: ModelTier | null;
    routineBudget?: RoutineBudgetOverride;
    taintSource?: TaintSource;
  }) => void;
}

type WithRun<Outcome, Run> = Outcome & {
  readonly run: Run;
  readonly mutatedBotIds: ReadonlySet<string>;
  readonly continuationRequested?: boolean;
};

/**
 * How a turn ended, with the run as that left it. A run that failed before its
 * lease was taken never opened, so nothing of it streamed.
 */
export type TurnResult =
  | WithRun<Extract<StreamOutcome, { kind: 'completed' }>, OpenedRun>
  | WithRun<Extract<StreamOutcome, { kind: 'cancelled' }>, OpenedRun>
  | WithRun<Extract<StreamOutcome, { kind: 'failed' }>, ActiveRun>;

/** What a turn reports to its orchestrator as it goes. */
export interface RunTurnSinks {
  /**
   * Called once the run's lease is open, before anything of the turn is
   * written.
   */
  onOpen(run: OpenedRun, approvalSink: LiveApprovalSink): void;
  /** Called per model event, and returns the run as that event changed it. */
  onEvent(run: OpenedRun, event: InferenceStreamEvent): OpenedRun;
}

/**
 * Streams one turn of `run` to its end and reports how it ended. The run is
 * opened first, then each of its model events is handed to `onEvent`.
 */
export async function streamRunTurn(
  run: ActiveRun,
  deps: RunTurnDeps,
  sinks: RunTurnSinks,
): Promise<TurnResult> {
  const mutatedBotIds = new Set<string>();
  const continuationState = { requested: false };
  let latestRun: OpenedRun | null = null;
  const liveSink: LiveApprovalSink = {
    getToolCalls: () => latestRun?.projection.toolCalls ?? [],
    emit: (event) => {
      if (latestRun) {
        latestRun = sinks.onEvent(latestRun, event);
      }
    },
  };
  try {
    const opened = await openRun(run, deps, liveSink);
    latestRun = opened;
    sinks.onOpen(opened, liveSink);
    return await pumpTurn(
      opened,
      deps,
      liveSink,
      (current, event) => {
        const next = sinks.onEvent(current, event);
        latestRun = next;
        return next;
      },
      (sdkSessionId) => {
        const current = latestRun ?? opened;
        latestRun =
          current.sdkSessionId === sdkSessionId
            ? current
            : { ...current, sdkSessionId };
        return latestRun;
      },
      mutatedBotIds,
      continuationState,
      () => latestRun ?? opened,
    );
  } catch (error) {
    return { kind: 'failed', run, error, mutatedBotIds };
  }
}

async function resolveTurnExecutionTarget(
  run: ActiveRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
): Promise<ResolvedExecutionTarget | null> {
  const targetOverride = run.turnOverrides?.target;
  if (deps.executionTargetRouter) {
    let resolvedMeta: { machineId?: string; machineLabel?: string } = {};
    const target = await deps.executionTargetRouter.resolveForTurn({
      userId: run.userId,
      bot: run.bot,
      signal: run.controller.signal,
      approvalGate: buildApprovalGate(run, deps, sink, () => resolvedMeta),
      ...(targetOverride ? { targetOverride } : {}),
    });
    if (target) {
      resolvedMeta = {
        machineId: target.machineId,
        machineLabel: target.machineLabel,
      };
    }
    return target;
  }
  const effectiveTarget = resolveEffectiveTargetPrefs(run.bot, targetOverride);
  if (
    run.bot.executionEnabled &&
    effectiveTarget.targetPreference !== 'prefer_desktop' &&
    deps.cloudSandboxManager
  ) {
    return {
      kind: 'cloud_sandbox',
      targetKey: 'cloud_sandbox',
      available: true,
      target: deps.cloudSandboxManager.getTargetForBot(run.userId, run.bot.id),
      promptContext: { kind: 'cloud_sandbox', botId: run.bot.id },
    };
  }
  return null;
}

/**
 * Takes the Session's lease and notes where the turn's own transcript entries
 * start.
 */
async function openRun(
  run: ActiveRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
): Promise<OpenedRun> {
  if ((run.continuationDepth ?? 0) === 0 && !run.isGroupRelayStep) {
    deps.handoffRegistry?.clearAutoHandoffSuppressionsForThread(
      run.userId,
      run.sessionId,
    );
  }
  const [resolvedExecutionTarget, mountedSkills, mountedSecrets] = await Promise.all([
    resolveTurnExecutionTarget(run, deps, sink),
    run.bot.skillIds.length > 0
      ? deps.repository.listSkillsByIds(run.userId, run.bot.skillIds)
      : Promise.resolve([]),
    (run.bot.secretIds?.length ?? 0) > 0
      ? deps.repository.listSecretsByIds(run.userId, run.bot.secretIds)
      : Promise.resolve([]),
  ]);
  const fingerprint = computeBotConfigFingerprint(
    run.bot,
    resolvedExecutionTarget?.targetKey,
    mountedSkills,
    mountedSecrets,
  );
  const lease = await deps.leases.acquire(
    run.sessionId,
    run.sdkSessionId,
    run.bot.id,
    fingerprint,
    mountedSkills.length > 0
      ? async (dir) => { await materializeSkillsToConfigDir(dir, mountedSkills); }
      : undefined,
  );
  const transcript = lease.sdkSessionId
    ? await deps.sessionStore.loadMainTranscript(lease.sdkSessionId)
    : null;
  const [accountConnectors, recalledMemories] = await Promise.all([
    deps.repository.listConnectorsByUserId(run.userId),
    recallTurnMemoriesWithTimeout(deps.memoryProvider, {
      userId: run.userId,
      botId: run.bot.id,
      query: run.prompt,
    }),
  ]);
  const hasRecalledMemories =
    recalledMemories.userMemories.length > 0 ||
    recalledMemories.botMemories.length > 0;
  const runtimeContextExtraLines = buildTurnOverrideRuntimeLines({
    turnOverrides: run.turnOverrides,
    bot: run.bot,
    resolvedExecutionTarget,
  });
  const baseSystemPrompt =
    resolvedExecutionTarget ||
    accountConnectors.length > 0 ||
    mountedSecrets.length > 0 ||
    hasRecalledMemories ||
    runtimeContextExtraLines.length > 0
      ? buildBotSystemPrompt(run.bot, {
          workspaceContext: resolvedExecutionTarget?.promptContext,
          accountConnectors,
          mountedSecrets,
          recalledMemories,
          clientTimezone: run.clientTimezone,
          runtimeContextExtraLines,
        })
      : run.systemPrompt;
  const systemPrompt = run.systemPromptSuffix
    ? `${baseSystemPrompt}\n\n${run.systemPromptSuffix}`
    : baseSystemPrompt;
  return {
    ...run,
    systemPrompt,
    sdkSessionId: lease.sdkSessionId,
    claudeConfigDir: lease.claudeConfigDir,
    baselineEntryCount: transcript?.length ?? 0,
    resolvedExecutionTarget,
    mountedSkillSlugs: mountedSkills.map((skill) => skill.slug),
  };
}

function summarizeActiveComputerTarget(
  resolved: ResolvedExecutionTarget | null | undefined,
): ActiveComputerTargetSummary {
  if (!resolved) {
    return {
      kind: 'none',
      available: false,
      reason: 'execution_disabled',
    };
  }
  if (resolved.kind === 'cloud_sandbox') {
    return { kind: 'cloud_sandbox', available: true };
  }
  const promptCtx = resolved.promptContext;
  return {
    kind: 'desktop_host',
    available: resolved.available,
    ...(resolved.machineId ? { machineId: resolved.machineId } : {}),
    ...(resolved.machineLabel ? { label: resolved.machineLabel } : {}),
    ...(promptCtx.kind === 'desktop_host' && !promptCtx.available
      ? { reason: promptCtx.reason }
      : {}),
  };
}

function buildListMachinesQuery(
  run: OpenedRun,
  deps: RunTurnDeps,
): () => Promise<ComputerMachinesSnapshot> {
  return async () => {
    const records = await deps.repository.listDesktopHostsByUserId(run.userId);
    const machines = deps.machineRegistry
      ? deps.machineRegistry.listDtos(records)
      : records.map(({ userId: _userId, ...rest }) => ({
          ...rest,
          online: false,
        }));
    const effectiveTarget = resolveEffectiveTargetPrefs(
      run.bot,
      run.turnOverrides?.target,
    );
    return {
      executionEnabled: run.bot.executionEnabled,
      targetPreference: effectiveTarget.targetPreference,
      activeTarget: summarizeActiveComputerTarget(run.resolvedExecutionTarget),
      machines,
    };
  };
}

function buildTurnRunnerInput(
  run: OpenedRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
  mutatedBotIds: Set<string>,
  continuationState: { requested: boolean },
  multimodal?: MultimodalUserContent,
) {
  const guardRoutineWrite = buildGuardRoutineWrite(run, deps, sink);
  const selfConfigCtx = {
    userId: run.userId,
    currentBotId: run.bot.id,
    ...(run.groupId ? { currentGroupId: run.groupId } : {}),
    clientTimezone: resolveEffectiveTimezone(run.clientTimezone),
    sessionId: run.sessionId,
    repository: deps.repository,
    registry: deps.registry,
    connectorEncryptionKey: deps.connectorEncryptionKey,
    connectorOAuthService: deps.connectorOAuthService,
    memoryProvider: deps.memoryProvider,
    attachmentStorage: deps.attachmentStorage,
    routineRuntime: deps.routineRuntime,
    modelTiers: deps.modelTiers,
    modelTierPreflight: deps.modelTierPreflight,
    runBudgetDefaults: deps.runBudgetDefaults,
    onBotMutated: async (mutatedBotId: string) => {
      mutatedBotIds.add(mutatedBotId);
      await deps.leases.dropByBotId(mutatedBotId);
      await deps.executionTargetRouter?.broadcastStatus(run.userId);
    },
    onGroupDeleted: async (deletedGroupId: string) => {
      if (deletedGroupId !== run.sessionId) await deps.leases.drop(deletedGroupId);
      deps.approvalCoordinator?.invalidateSession(run.userId, deletedGroupId, 'Group deleted');
      deps.handoffRegistry?.settleBySession(run.userId, deletedGroupId);
    },
    onSessionInvalidated: (invalidatedSessionId: string) => {
      deps.approvalCoordinator?.invalidateSession(run.userId, invalidatedSessionId, 'Session invalidated');
      deps.handoffRegistry?.settleBySession(run.userId, invalidatedSessionId);
    },
    onContinuationRequested: () => {
      continuationState.requested = true;
    },
    onConnectorSetupPrompted: (info: { sessionId: string; botId: string }) => {
      const taintSource = run.taintTracker.getSource();
      deps.onConnectorSetupPrompted?.({
        userId: run.userId,
        ...info,
        ...(run.routineMeta ? { routineMeta: run.routineMeta } : {}),
        ...(run.routineModelTier !== undefined ? { routineModelTier: run.routineModelTier } : {}),
        ...(run.routineBudget ? { routineBudget: run.routineBudget } : {}),
        ...(taintSource ? { taintSource } : {}),
      });
    },
    ...(guardRoutineWrite ? { guardRoutineWrite } : {}),
  };
  const executionEnabled = Boolean(run.resolvedExecutionTarget);
  const hasMountedSkills = (run.mountedSkillSlugs?.length ?? 0) > 0;
  const requestHumanHandoff = buildHumanHandoffGate(run, deps, sink);
  const autoHandoffSuppression = buildAutoHandoffSuppressionHooks(run, deps);
  const onExternalContentRead = (source: TaintSource) => {
    run.taintTracker.markTainted(source);
  };
  const wrappedTarget = run.resolvedExecutionTarget
    ? createSecretExecutionBoundary({
        target: run.resolvedExecutionTarget.target,
        targetKind: run.resolvedExecutionTarget.kind,
        userId: run.userId,
        botId: run.bot.id,
        repository: deps.repository,
        secretEncryptionKey: deps.secretEncryptionKey,
        getTaintSource: () => run.taintTracker.getSource(),
        cloudSecretApprovalGate: buildCloudSecretApprovalGate(run, deps, sink),
      })
    : undefined;
  const computerCtx = {
    executionEnabled,
    target: wrappedTarget,
    threadId: run.sessionId,
    listMachines: buildListMachinesQuery(run, deps),
    ...(requestHumanHandoff ? { requestHumanHandoff } : {}),
    ...(autoHandoffSuppression ? { autoHandoffSuppression } : {}),
    onExternalContentRead,
  };
  const artifactCtx = { userId: run.userId, authorBotId: run.bot.id, sourceSessionId: run.sessionId, runId: run.runId, repository: deps.repository, registry: deps.registry };
  return {
    sessionId: run.sessionId,
    bot: run.bot,
    userMessage: multimodal ? multimodal.textPrompt : run.prompt,
    ...(multimodal ? { userContentBlocks: multimodal.contentBlocks } : {}),
    systemPrompt: run.systemPrompt,
    model: resolveEffectiveModel(
      deps.model,
      deps.modelTiers ?? {},
      run.bot.modelTier,
      run.routineModelTier,
      run.turnOverrides?.modelTier,
    ),
    resumeSessionId: run.sdkSessionId,
    claudeConfigDir: run.claudeConfigDir,
    sessionStore: deps.sessionStore,
    signal: run.controller.signal,
    onExternalContentRead,
    disallowedTools: computeDisallowedTools(run.bot.webSearchEnabled, executionEnabled),
    allowedTools: computeAllowedTools(run.bot.webSearchEnabled, executionEnabled),
    ...(hasMountedSkills ? { mountedSkillSlugs: run.mountedSkillSlugs } : {}),
    selfConfigMcpServer: createSelfConfigMcpServer(selfConfigCtx),
    selfConfigTools: createSelfConfigToolDispatcher(selfConfigCtx),
    computerMcpServer: createComputerMcpServer(computerCtx),
    computerTools: createComputerToolDispatcher(computerCtx),
    artifactMcpServer: createArtifactMcpServer(artifactCtx),
    artifactTools: createArtifactToolDispatcher(artifactCtx),
  };
}

async function pumpTurn(
  initial: OpenedRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
  onEvent: RunTurnSinks['onEvent'],
  onSessionBound: (sdkSessionId: string) => OpenedRun,
  mutatedBotIds: Set<string>,
  continuationState: { requested: boolean },
  getLatestRun: () => OpenedRun,
): Promise<TurnResult> {
  let run = initial;
  let completedMessage: ChatMessageDto | null = null;
  let budgetStop: RunBudgetStopInfo | undefined;
  let estimatedCostUsd: number | undefined;
  const budgetGuard = createTurnRunBudgetGuard(run, deps, sink);

  try {
    const [externalMcp, multimodal] = await Promise.all([
      resolveExternalMcpSetup(run, deps, sink),
      run.attachments && run.attachments.length > 0 && deps.attachmentStorage
        ? buildMultimodalUserContent({
            userText: run.prompt,
            attachments: run.attachments,
            attachmentStorage: deps.attachmentStorage,
            signedUrlTtlSec: deps.attachmentSignedUrlTtlSec,
          })
        : Promise.resolve(undefined),
    ]);
    const stream = deps.runner.runTurn({
      ...buildTurnRunnerInput(run, deps, sink, mutatedBotIds, continuationState, multimodal),
      ...externalMcp,
      runBudgetGuard: budgetGuard,
      maxBudgetUsd: budgetGuard.getRemainingSpendUsd(),
      budgetApprovalTimeoutMs: deps.approvalCoordinator?.timeoutMs,
    });
    for await (const event of stream) {
      run = getLatestRun();
      if (event.type === 'budget_stopped') {
        budgetStop = event.budgetStop;
        if (event.estimatedCostUsd !== undefined) estimatedCostUsd = event.estimatedCostUsd;
      } else if (event.type === 'completed') {
        completedMessage = event.message;
        if (event.estimatedCostUsd !== undefined) estimatedCostUsd = event.estimatedCostUsd;
      } else if (event.type === 'session_id') {
        await bindSession(run, event.sessionId, deps);
        run = onSessionBound(event.sessionId);
      } else {
        run = onEvent(run, event);
      }
    }
  } catch (error) {
    run = getLatestRun();
    const latchedStop = budgetStop ?? budgetGuard.getBudgetStop() ?? undefined;
    if (latchedStop) {
      return {
        kind: 'cancelled', run, budgetStop: latchedStop, mutatedBotIds,
        ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      };
    }
    return run.controller.signal.aborted
      ? { kind: 'cancelled', run, mutatedBotIds }
      : { kind: 'failed', run, error, mutatedBotIds };
  }

  run = getLatestRun();
  const latchedStop = budgetStop ?? budgetGuard.getBudgetStop() ?? undefined;
  if (latchedStop) {
    return {
      kind: 'cancelled', run, budgetStop: latchedStop, mutatedBotIds,
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    };
  }
  if (run.controller.signal.aborted) {
    return { kind: 'cancelled', run, mutatedBotIds };
  }
  const realToolCalls = stripSyntheticBudgetApprovalToolCalls(run.projection.toolCalls);
  const fallback = toAssistantMessage({ ...run.projection, toolCalls: realToolCalls }, randomUUID());
  const finalMessage: ChatMessageDto =
    completedMessage === null
      ? fallback
      : mergeProjectionToolCalls(completedMessage, realToolCalls);
  return {
    kind: 'completed', run, message: finalMessage, mutatedBotIds,
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    continuationRequested: continuationState.requested,
  };
}

async function bindSession(
  run: OpenedRun,
  sdkSessionId: string,
  deps: RunTurnDeps,
): Promise<OpenedRun> {
  deps.leases.bindSession(run.sessionId, sdkSessionId);
  if (run.persistBotSdkSession === false || sdkSessionId === run.sdkSessionId) {
    return run;
  }
  await deps.repository.updateBotSdkSessionId(
    run.botId,
    run.userId,
    sdkSessionId,
  );
  return { ...run, sdkSessionId };
}
