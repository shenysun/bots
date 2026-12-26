import { randomUUID } from 'node:crypto';
import {
  normalizeChallengeOrigin,
  SELF_CONFIG_MCP_SERVER_NAME,
  type ToolCallProjection,
} from '@bots/protocol';
import {
  createExternalMcpCanUseTool,
  resolveExternalMcpRuntimeConfig,
} from '../connectors/can-use-tool.js';
import { createConnectorToolHintResolver } from '../connectors/probe.js';
import {
  HANDOFF_TIMEOUT_MS,
  sanitizeApprovalSummaryText,
  type RequestApprovalInput,
} from '../execution/approval-coordinator.js';
import type { DesktopHostExecutionTargetOptions } from '../execution/desktop-target-adapter.js';
import type { AutoHandoffSuppressionHooks } from '../execution/handoff-registry.js';
import { ExecutionTargetError } from '../execution/types.js';
import {
  COMPUTER_MCP_SERVER_NAME,
  type HumanHandoffRequest,
} from '../mcp/computer-mcp.js';
import type { SelfConfigToolResult } from '../mcp/self-config-mcp.js';
import {
  resolveEffectiveRunBudget,
  RunBudgetGuard,
  type RunBudgetApprovalDecision,
  type RunBudgetApprovalRequest,
} from './run-budget-guard.js';
import type { ActiveRun, OpenedRun } from './run-state.js';
import type { ApprovalAlertNotice, RunTurnDeps } from './run-turn.js';
import type { InferenceStreamEvent } from './types.js';

function broadcastAttention(deps: RunTurnDeps, userId: string): void {
  const coordinator = deps.approvalCoordinator;
  if (!coordinator) {
    return;
  }
  deps.registry?.broadcastToUser(userId, 'attention.updated', {
    items: [...coordinator.listPendingByUser(userId)],
  });
}

function notifyApprovalAlert(
  deps: RunTurnDeps,
  notice: ApprovalAlertNotice,
): void {
  try {
    deps.onApprovalRequested?.(notice);
  } catch {
    // Alert delivery failures must never abort interactive approval requests.
  }
}

export interface LiveApprovalSink {
  getToolCalls(): readonly ToolCallProjection[];
  emit(event: InferenceStreamEvent): void;
}

export function findMatchingToolCallId(
  toolCalls: readonly ToolCallProjection[],
  toolName: string,
  fallbackId: string,
  serverName = COMPUTER_MCP_SERVER_NAME,
  claimedToolCallIds?: ReadonlySet<string>,
): string {
  const mcpName = `mcp__${serverName}__${toolName}`;
  for (const tc of toolCalls) {
    if (
      tc.status === 'running' &&
      !claimedToolCallIds?.has(tc.id) &&
      (tc.name === mcpName || tc.name === toolName)
    ) {
      return tc.id;
    }
  }
  return fallbackId;
}

function createApprovalCallbacks(
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
  serverName = COMPUTER_MCP_SERVER_NAME,
  preferredToolCallId?: string,
): Pick<RequestApprovalInput, 'onRequested' | 'onResolved'> {
  const toolCallIdByApprovalId = new Map<string, string>();
  return {
    onRequested: (notice) => {
      const toolCalls = sink.getToolCalls();
      const matchedPreferred =
        preferredToolCallId &&
        toolCalls.some((tc) => tc.id === preferredToolCallId)
          ? preferredToolCallId
          : undefined;
      const toolCallId =
        matchedPreferred ??
        findMatchingToolCallId(
          toolCalls,
          notice.tool,
          notice.approvalId,
          serverName,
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
        ...(notice.taintSource ? { taintSource: notice.taintSource } : {}),
        ...(notice.destructivePreview
          ? { destructivePreview: notice.destructivePreview }
          : {}),
      });
      deps.machineRegistry?.broadcastToUser(notice.userId, {
        type: 'machine.approval.requested',
        approvalId: notice.approvalId,
        sessionId: notice.sessionId,
        runId: notice.runId,
        toolName: notice.tool,
        category: notice.category,
        summary: notice.summary,
        expiresAt: notice.expiresAt,
      });
      broadcastAttention(deps, notice.userId);
      notifyApprovalAlert(deps, {
        approvalId: notice.approvalId,
        userId: notice.userId,
        sessionId: notice.sessionId,
        runId: notice.runId,
        machineId: notice.machineId,
        machineLabel: notice.machineLabel,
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
      broadcastAttention(deps, notice.userId);
    },
  };
}

export function stripSyntheticBudgetApprovalToolCalls(
  toolCalls: readonly ToolCallProjection[],
): ToolCallProjection[] {
  return toolCalls.filter((tc) => !(tc.name === 'run_budget' && tc.approval?.category === 'run_budget'));
}

export function buildRunBudgetApprovalGate(
  run: ActiveRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
): ((request: RunBudgetApprovalRequest) => Promise<RunBudgetApprovalDecision>) | undefined {
  const coordinator = deps.approvalCoordinator;
  if (!coordinator) return undefined;
  const machineId = run.routineMeta ? `routine:${run.routineMeta.routineId}` : `bot:${run.botId}`;
  const machineLabel = sanitizeApprovalSummaryText(
    run.routineMeta ? `Routine: ${run.routineMeta.routineName}` : run.bot.name,
  );
  return async (request) => {
    const callbacks = createApprovalCallbacks(deps, sink, COMPUTER_MCP_SERVER_NAME, request.toolUseId);
    const signal = AbortSignal.any([run.controller.signal, request.signal]);
    try {
      await coordinator.requestApproval({
        userId: run.userId,
        sessionId: run.sessionId,
        runId: run.runId,
        machineId,
        machineLabel,
        tool: 'run_budget',
        category: 'run_budget',
        args: {
          reason: request.reason,
          toolName: request.toolName,
          ...(request.toolUseId ? { toolUseId: request.toolUseId } : {}),
          ...(request.agentId ? { agentId: request.agentId } : {}),
          laneId: request.laneId,
          stepsUsed: request.stepsUsed,
          stepCap: request.stepCap,
          stepGrant: request.stepGrant,
          ...(request.consecutiveCount !== undefined ? { consecutiveCount: request.consecutiveCount } : {}),
          summary: request.summary,
        },
        signal,
        ...callbacks,
      });
      return 'continue';
    } catch {
      return 'stop';
    }
  };
}

export function createTurnRunBudgetGuard(
  run: ActiveRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
): RunBudgetGuard {
  if (run.runBudgetGuard) return run.runBudgetGuard;
  const effective = resolveEffectiveRunBudget({
    isRoutine: run.routineMeta !== undefined,
    bot: { maxSteps: run.bot.maxSteps ?? null, maxSpendUsd: run.bot.maxSpendUsd ?? null },
    routine: run.routineBudget ?? null,
    defaults: deps.runBudgetDefaults,
  });
  return new RunBudgetGuard({
    maxSteps: effective.maxSteps,
    maxSpendUsd: effective.maxSpendUsd,
    loopThresholds: deps.loopThresholds,
    requestApproval: buildRunBudgetApprovalGate(run, deps, sink),
  });
}

export function buildRoutineWriteApprovalGate(
  run: ActiveRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
): ((req: { tool: string; args: Record<string, unknown> }) => Promise<void>) | undefined {
  const coordinator = deps.approvalCoordinator;
  const routineMeta = run.routineMeta;
  if (!coordinator || !routineMeta) {
    return undefined;
  }
  const machineId = `routine:${routineMeta.routineId}`;
  const machineLabel = sanitizeApprovalSummaryText(`Routine: ${routineMeta.routineName}`);
  const callbacks = createApprovalCallbacks(
    deps,
    sink,
    SELF_CONFIG_MCP_SERVER_NAME,
  );
  return async ({ tool, args }) => {
    await coordinator.requestApproval({
      userId: run.userId,
      sessionId: run.sessionId,
      runId: run.runId,
      machineId,
      machineLabel,
      tool,
      category: 'routine_write',
      args,
      signal: run.controller.signal,
      ...callbacks,
    });
  };
}

export function buildGuardRoutineWrite(
  run: OpenedRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
): ((tool: string, args: Record<string, unknown>) => Promise<SelfConfigToolResult | null>) | undefined {
  if (!run.routineMeta) {
    return undefined;
  }
  const approvalGate = buildRoutineWriteApprovalGate(run, deps, sink);
  return async (tool, args) => {
    const enabled = await deps.repository.getRoutineWriteGuardEnabled(run.userId);
    if (enabled === false) {
      return null;
    }
    if (enabled === null) {
      deps.logger?.warn(
        { userId: run.userId, runId: run.runId, tool },
        'Routine Write Guard user lookup returned null; failing closed',
      );
    }
    if (!approvalGate) {
      return {
        ok: false,
        code: 'APPROVAL_UNAVAILABLE',
        message: 'Routine Write Guard requires interactive approval, but the approval gate is unavailable.',
      };
    }
    try {
      await approvalGate({ tool, args });
      return null;
    } catch (err) {
      if (err instanceof ExecutionTargetError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  };
}

export function buildApprovalGate(
  run: ActiveRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
  getTargetMeta: () => { machineId?: string; machineLabel?: string },
): DesktopHostExecutionTargetOptions['approvalGate'] | undefined {
  const coordinator = deps.approvalCoordinator;
  if (!coordinator) {
    return undefined;
  }
  const callbacks = createApprovalCallbacks(deps, sink);
  return async ({ tool, args, signal, destructivePreview }) => {
    const meta = getTargetMeta();
    const label = meta.machineLabel ?? 'Desktop Host';
    const machineId = meta.machineId ?? 'unknown';
    const taintSource = run.taintTracker.getSource();
    await coordinator.requestApproval({
      userId: run.userId,
      sessionId: run.sessionId,
      runId: run.runId,
      machineId,
      machineLabel: label,
      tool,
      ...(taintSource ? { taintSource } : {}),
      ...(destructivePreview ? { destructivePreview } : {}),
      args,
      signal,
      ...callbacks,
    });
  };
}

const HTTP_URL_TOKEN_RE = /https?:\/\/[^\s]+/gi;

function sanitizeAutoHandoffText(raw: string): string {
  const redacted = raw.replace(HTTP_URL_TOKEN_RE, (token) => {
    const trailingMatch = /[.,;!?)\]]+$/.exec(token);
    const trailing = trailingMatch ? trailingMatch[0] : '';
    const candidate = trailing ? token.slice(0, -trailing.length) : token;
    const safeOrigin = normalizeChallengeOrigin(candidate);
    return safeOrigin ? `${safeOrigin}${trailing}` : '';
  });
  return sanitizeApprovalSummaryText(redacted, 512);
}

function buildHumanHandoffApprovalArgs(
  req: HumanHandoffRequest,
): Record<string, unknown> {
  if (req.autoTriggered !== true) {
    return {
      reason: req.reason,
      prompt: req.prompt,
      url: req.url,
      title: req.title ?? '',
    };
  }
  const safeOrigin = normalizeChallengeOrigin(req.origin ?? req.url);
  return {
    reason: sanitizeAutoHandoffText(req.reason),
    prompt: sanitizeAutoHandoffText(req.prompt),
    ...(safeOrigin ? { url: safeOrigin } : {}),
  };
}

export function buildHumanHandoffGate(
  run: OpenedRun,
  deps: RunTurnDeps,
  sink: LiveApprovalSink,
): ((req: HumanHandoffRequest) => Promise<void>) | undefined {
  const coordinator = deps.approvalCoordinator;
  if (!coordinator || run.resolvedExecutionTarget?.kind !== 'cloud_sandbox') {
    return undefined;
  }
  const claimedToolCallIds = new Set<string>();
  return async (req) => {
    const liveSessionId = randomUUID();
    const tool = req.sourceTool ?? 'browser_request_handoff';
    const explicitToolCallId = req.toolCallId?.trim() || undefined;
    let toolCallId = '';
    let approvalId = '';
    await coordinator.requestApproval({
      userId: run.userId,
      sessionId: run.sessionId,
      runId: run.runId,
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      tool,
      category: 'human_handoff',
      timeoutMs: HANDOFF_TIMEOUT_MS,
      args: buildHumanHandoffApprovalArgs(req),
      signal: run.controller.signal,
      onRequested: (notice) => {
        approvalId = notice.approvalId;
        deps.handoffRegistry?.register({
          userId: run.userId,
          threadId: run.sessionId,
          runId: run.runId,
          botId: run.bot.id,
          approvalId: notice.approvalId,
          liveSessionId,
          tabId: req.tabId,
          expiresAt: notice.expiresAt,
        });
        toolCallId =
          explicitToolCallId ??
          findMatchingToolCallId(
            sink.getToolCalls(),
            notice.tool,
            notice.approvalId,
            COMPUTER_MCP_SERVER_NAME,
            claimedToolCallIds,
          );
        claimedToolCallIds.add(toolCallId);
        // Intentionally never send Desktop `machine.approval.requested` notices.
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
        broadcastAttention(deps, notice.userId);
        notifyApprovalAlert(deps, {
          approvalId: notice.approvalId,
          userId: notice.userId,
          sessionId: notice.sessionId,
          runId: notice.runId,
          machineId: notice.machineId,
          machineLabel: notice.machineLabel,
          toolName: notice.tool,
          category: notice.category,
          summary: notice.summary,
          expiresAt: notice.expiresAt,
        });
      },
      onResolved: (notice) => {
        deps.handoffRegistry?.settle(
          notice.approvalId,
          notice.outcome === 'allow_for_session' ? 'allow_once' : notice.outcome,
        );
        sink.emit({
          type: 'tool_approval_resolved',
          toolCallId: toolCallId || notice.approvalId,
          approvalId: notice.approvalId,
          outcome: notice.outcome,
        });
        broadcastAttention(deps, notice.userId);
      },
    });
    if (approvalId && deps.awaitHandoffTeardown) {
      try {
        await deps.awaitHandoffTeardown(approvalId, 'Handoff completed');
      } catch {
        // Teardown failures must never abort a resumed turn.
      }
    }
  };
}

export function buildAutoHandoffSuppressionHooks(
  run: OpenedRun,
  deps: RunTurnDeps,
): AutoHandoffSuppressionHooks | undefined {
  const registry = deps.handoffRegistry;
  if (!registry || run.resolvedExecutionTarget?.kind !== 'cloud_sandbox') {
    return undefined;
  }
  return {
    get: (tabId, origin) =>
      registry.getAutoHandoffSuppression(run.userId, run.sessionId, tabId, origin),
    record: (input) =>
      registry.suppressAutoHandoff({
        userId: run.userId,
        threadId: run.sessionId,
        tabId: input.tabId,
        origin: input.origin,
        reason: input.reason,
        ...(input.provider ? { provider: input.provider } : {}),
      }),
  };
}

export async function resolveExternalMcpSetup(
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
    getTaintSource: () => run.taintTracker.getSource(),
    onExternalContentRead: (source) => {
      run.taintTracker.markTainted(source);
    },
    onRequested: (notice) => {
      const toolCallId = findMatchingToolCallId(
        sink.getToolCalls(),
        notice.toolName,
        notice.approvalId,
        notice.serverName,
      );
      toolCallIdByApprovalId.set(notice.approvalId, toolCallId);
      sink.emit({
        type: 'tool_approval_requested',
        toolCallId,
        approvalId: notice.approvalId,
        category: notice.category,
        machineId: notice.machineId,
        machineLabel: notice.machineLabel,
        toolName: notice.toolName,
        summary: notice.summary,
        input: notice.input,
        expiresAt: notice.expiresAt,
        ...(notice.taintSource ? { taintSource: notice.taintSource } : {}),
      });
      deps.machineRegistry?.broadcastToUser(run.userId, {
        type: 'machine.approval.requested',
        approvalId: notice.approvalId,
        sessionId: run.sessionId,
        runId: run.runId,
        toolName: notice.toolName,
        category: notice.category,
        summary: notice.summary,
        expiresAt: notice.expiresAt,
      });
      broadcastAttention(deps, run.userId);
      notifyApprovalAlert(deps, {
        approvalId: notice.approvalId,
        userId: run.userId,
        sessionId: run.sessionId,
        runId: run.runId,
        machineId: notice.machineId,
        machineLabel: notice.machineLabel,
        toolName: notice.toolName,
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
      broadcastAttention(deps, run.userId);
    },
  });
  return {
    externalMcpServers: runtime.servers,
    canUseTool,
  };
}
