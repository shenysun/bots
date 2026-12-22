import { randomUUID } from 'node:crypto';
import type { ChatMessageDto, ToolCallProjection } from '@bots/protocol';
import {
  buildMultimodalUserContent,
  type MultimodalUserContent,
} from '../attachments/multimodal-prompt.js';
import type { AttachmentStorage } from '../attachments/types.js';
import {
  createExternalMcpCanUseTool,
  resolveExternalMcpRuntimeConfig,
} from '../connectors/can-use-tool.js';
import type { ConnectorOAuthService } from '../connectors/oauth-service.js';
import { createConnectorToolHintResolver } from '../connectors/probe.js';
import type { ApprovalCoordinator } from '../execution/approval-coordinator.js';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import type { DesktopHostExecutionTargetOptions } from '../execution/desktop-target-adapter.js';
import type {
  ExecutionTargetRouter,
  ResolvedExecutionTarget,
} from '../execution/execution-target-router.js';
import type { MachineRegistry } from '../ws/machine-registry.js';
import {
  COMPUTER_MCP_SERVER_NAME,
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
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  computeAllowedTools,
  computeDisallowedTools,
} from './claude-sdk-runner.js';
import {
  toAssistantMessage,
  type ActiveRun,
  type OpenedRun,
  type StreamOutcome,
} from './run-state.js';
import type { InterruptedTurnDeps } from './run-transcript.js';
import { materializeSkillsToConfigDir } from './skill-materializer.js';
import {
  buildBotSystemPrompt,
  computeBotConfigFingerprint,
} from './system-prompt.js';
import type { InferenceRunner, InferenceStreamEvent } from './types.js';

/** What running a turn needs, and what writing its transcript needs. */
export interface RunTurnDeps extends InterruptedTurnDeps {
  readonly runner: InferenceRunner;
  readonly registry: WsConnectionRegistry;
  readonly model: string;
  readonly cloudSandboxManager?: CloudSandboxManager;
  readonly executionTargetRouter?: ExecutionTargetRouter;
  readonly approvalCoordinator?: ApprovalCoordinator;
  readonly machineRegistry?: MachineRegistry;
  readonly connectorEncryptionKey?: Buffer;
  readonly connectorOAuthService?: ConnectorOAuthService;
  readonly memoryProvider?: MemoryProvider;
  readonly attachmentStorage?: AttachmentStorage;
  readonly attachmentSignedUrlTtlSec?: number;
  readonly onConnectorSetupPrompted?: (info: {
    userId: string;
    sessionId: string;
    botId: string;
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

interface LiveApprovalSink {
  getToolCalls(): readonly ToolCallProjection[];
  emit(event: InferenceStreamEvent): void;
}

function findMatchingToolCallId(
  toolCalls: readonly ToolCallProjection[],
  toolName: string,
  fallbackId: string,
): string {
  const mcpName = `mcp__${COMPUTER_MCP_SERVER_NAME}__${toolName}`;
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const tc = toolCalls[i]!;
    if (tc.status === 'running' && (tc.name === mcpName || tc.name === toolName)) {
      return tc.id;
    }
  }
  return fallbackId;
}

function buildApprovalGate(
  run: ActiveRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
  getTargetMeta: () => { machineId?: string; machineLabel?: string },
): DesktopHostExecutionTargetOptions['approvalGate'] | undefined {
  const coordinator = deps.approvalCoordinator;
  if (!coordinator) {
    return undefined;
  }
  const toolCallIdByApprovalId = new Map<string, string>();
  return async ({ tool, args, signal }) => {
    const meta = getTargetMeta();
    const label = meta.machineLabel ?? 'Desktop Host';
    const machineId = meta.machineId ?? 'unknown';
    await coordinator.requestApproval({
      userId: run.userId,
      sessionId: run.sessionId,
      runId: run.runId,
      machineId,
      machineLabel: label,
      tool,
      args,
      signal,
      onRequested: (notice) => {
        const toolCallId = findMatchingToolCallId(
          sink.getToolCalls(),
          notice.tool,
          notice.approvalId,
        );
        toolCallIdByApprovalId.set(notice.approvalId, toolCallId);
        sink.emit({
          type: 'tool_approval_requested',
          toolCallId,
          approvalId: notice.approvalId,
          category: notice.category,
          machineId: notice.machineId,
          machineLabel: notice.machineLabel,
          toolName: notice.tool,
          summary: notice.summary,
          input: notice.input,
          expiresAt: notice.expiresAt,
        });
        deps.machineRegistry?.sendToMachine(notice.userId, notice.machineId, {
          type: 'machine.approval.requested',
          approvalId: notice.approvalId,
          sessionId: notice.sessionId,
          runId: notice.runId,
          toolName: notice.tool,
          category: notice.category,
          summary: notice.summary,
          expiresAt: notice.expiresAt,
        });
      },
      onResolved: (notice) => {
        const toolCallId =
          toolCallIdByApprovalId.get(notice.approvalId) ?? notice.approvalId;
        toolCallIdByApprovalId.delete(notice.approvalId);
        sink.emit({
          type: 'tool_approval_resolved',
          toolCallId,
          approvalId: notice.approvalId,
          outcome: notice.outcome,
        });
      },
    });
  };
}

/** What a turn reports to its orchestrator as it goes. */
export interface RunTurnSinks {
  /**
   * Called once the run's lease is open, before anything of the turn is
   * written.
   */
  onOpen(run: OpenedRun): void;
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
    sinks.onOpen(opened);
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
  if (deps.executionTargetRouter) {
    let resolvedMeta: { machineId?: string; machineLabel?: string } = {};
    const target = await deps.executionTargetRouter.resolveForTurn({
      userId: run.userId,
      bot: run.bot,
      signal: run.controller.signal,
      approvalGate: buildApprovalGate(run, deps, sink, () => resolvedMeta),
    });
    if (target) {
      resolvedMeta = {
        machineId: target.machineId,
        machineLabel: target.machineLabel,
      };
    }
    return target;
  }
  if (
    run.bot.executionEnabled &&
    run.bot.targetPreference !== 'prefer_desktop' &&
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
  const [resolvedExecutionTarget, mountedSkills] = await Promise.all([
    resolveTurnExecutionTarget(run, deps, sink),
    run.bot.skillIds.length > 0
      ? deps.repository.listSkillsByIds(run.userId, run.bot.skillIds)
      : Promise.resolve([]),
  ]);
  const fingerprint = computeBotConfigFingerprint(
    run.bot,
    resolvedExecutionTarget?.targetKey,
    mountedSkills,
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
  const baseSystemPrompt =
    resolvedExecutionTarget || accountConnectors.length > 0 || hasRecalledMemories
      ? buildBotSystemPrompt(
          run.bot,
          resolvedExecutionTarget?.promptContext,
          accountConnectors,
          recalledMemories,
        )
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
    return {
      executionEnabled: run.bot.executionEnabled,
      targetPreference: run.bot.targetPreference,
      activeTarget: summarizeActiveComputerTarget(run.resolvedExecutionTarget),
      machines,
    };
  };
}

function buildTurnRunnerInput(
  run: OpenedRun,
  deps: RunTurnDeps,
  mutatedBotIds: Set<string>,
  continuationState: { requested: boolean },
  multimodal?: MultimodalUserContent,
) {
  const selfConfigCtx = {
    userId: run.userId,
    currentBotId: run.bot.id,
    sessionId: run.sessionId,
    repository: deps.repository,
    registry: deps.registry,
    connectorEncryptionKey: deps.connectorEncryptionKey,
    connectorOAuthService: deps.connectorOAuthService,
    memoryProvider: deps.memoryProvider,
    attachmentStorage: deps.attachmentStorage,
    onBotMutated: async (mutatedBotId: string) => {
      mutatedBotIds.add(mutatedBotId);
      await deps.leases.dropByBotId(mutatedBotId);
      await deps.executionTargetRouter?.broadcastStatus(run.userId);
    },
    onGroupDeleted: async (deletedGroupId: string) => {
      if (deletedGroupId !== run.sessionId) {
        await deps.leases.drop(deletedGroupId);
      }
    },
    onContinuationRequested: () => {
      continuationState.requested = true;
    },
    onConnectorSetupPrompted: (info: { sessionId: string; botId: string }) => {
      deps.onConnectorSetupPrompted?.({ userId: run.userId, ...info });
    },
  };
  const executionEnabled = Boolean(run.resolvedExecutionTarget);
  const hasMountedSkills = (run.mountedSkillSlugs?.length ?? 0) > 0;
  const computerCtx = {
    executionEnabled,
    target: run.resolvedExecutionTarget?.target,
    listMachines: buildListMachinesQuery(run, deps),
  };
  return {
    sessionId: run.sessionId,
    bot: run.bot,
    userMessage: multimodal ? multimodal.textPrompt : run.prompt,
    ...(multimodal ? { userContentBlocks: multimodal.contentBlocks } : {}),
    systemPrompt: run.systemPrompt,
    model: deps.model,
    resumeSessionId: run.sdkSessionId,
    claudeConfigDir: run.claudeConfigDir,
    sessionStore: deps.sessionStore,
    signal: run.controller.signal,
    disallowedTools: computeDisallowedTools(run.bot.webSearchEnabled, executionEnabled),
    allowedTools: computeAllowedTools(run.bot.webSearchEnabled, executionEnabled, hasMountedSkills),
    ...(hasMountedSkills ? { mountedSkillSlugs: run.mountedSkillSlugs } : {}),
    selfConfigMcpServer: createSelfConfigMcpServer(selfConfigCtx),
    selfConfigTools: createSelfConfigToolDispatcher(selfConfigCtx),
    computerMcpServer: createComputerMcpServer(computerCtx),
    computerTools: createComputerToolDispatcher(computerCtx),
  };
}

async function resolveExternalMcpSetup(
  run: OpenedRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
) {
  const connectorIds = run.bot.connectorIds ?? [];
  if (connectorIds.length === 0 || !deps.connectorEncryptionKey) {
    return {};
  }
  const records = await deps.repository.listConnectorRecordsByIds(
    run.userId,
    connectorIds,
  );
  const runtime = await resolveExternalMcpRuntimeConfig(
    records,
    deps.connectorEncryptionKey,
    deps.connectorOAuthService,
  );
  if (Object.keys(runtime.servers).length === 0) {
    return {};
  }
  const toolCallIdByApprovalId = new Map<string, string>();
  const canUseTool = createExternalMcpCanUseTool({
    userId: run.userId,
    sessionId: run.sessionId,
    runId: run.runId,
    connectorsBySlug: runtime.connectorsBySlug,
    approvalCoordinator: deps.approvalCoordinator,
    resolveToolReadOnlyHint: createConnectorToolHintResolver(runtime.servers),
    onRequested: (notice) => {
      const toolCallId = findMatchingToolCallId(
        sink.getToolCalls(), notice.toolName, notice.approvalId,
      );
      toolCallIdByApprovalId.set(notice.approvalId, toolCallId);
      sink.emit({
        type: 'tool_approval_requested', toolCallId,
        approvalId: notice.approvalId, category: notice.category,
        machineId: notice.machineId, machineLabel: notice.machineLabel,
        toolName: notice.toolName, summary: notice.summary,
        input: notice.input, expiresAt: notice.expiresAt,
      });
      deps.machineRegistry?.broadcastToUser(run.userId, {
        type: 'machine.approval.requested', approvalId: notice.approvalId,
        sessionId: run.sessionId, runId: run.runId, toolName: notice.toolName,
        category: notice.category, summary: notice.summary, expiresAt: notice.expiresAt,
      });
    },
    onResolved: (notice) => {
      const toolCallId = toolCallIdByApprovalId.get(notice.approvalId) ?? notice.approvalId;
      toolCallIdByApprovalId.delete(notice.approvalId);
      sink.emit({
        type: 'tool_approval_resolved', toolCallId,
        approvalId: notice.approvalId, outcome: notice.outcome,
      });
    },
  });
  return {
    externalMcpServers: runtime.servers,
    canUseTool,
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
      ...buildTurnRunnerInput(run, deps, mutatedBotIds, continuationState, multimodal),
      ...externalMcp,
    });
    for await (const event of stream) {
      run = getLatestRun();
      if (event.type === 'completed') {
        completedMessage = event.message;
      } else if (event.type === 'session_id') {
        await bindSession(run, event.sessionId, deps);
        run = onSessionBound(event.sessionId);
      } else {
        run = onEvent(run, event);
      }
    }
  } catch (error) {
    run = getLatestRun();
    // A stop aborts the stream, which surfaces as an error: it is a cancel.
    return run.controller.signal.aborted
      ? { kind: 'cancelled', run, mutatedBotIds }
      : { kind: 'failed', run, error, mutatedBotIds };
  }

  run = getLatestRun();
  if (run.controller.signal.aborted) {
    return { kind: 'cancelled', run, mutatedBotIds };
  }
  const fallback = toAssistantMessage(run.projection, randomUUID());
  const finalMessage: ChatMessageDto =
    completedMessage === null
      ? fallback
      : run.projection.toolCalls.length > 0 &&
          (!completedMessage.toolCalls || completedMessage.toolCalls.length === 0)
        ? { ...completedMessage, toolCalls: [...run.projection.toolCalls] }
        : completedMessage;
  return {
    kind: 'completed',
    run,
    message: finalMessage,
    mutatedBotIds,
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
