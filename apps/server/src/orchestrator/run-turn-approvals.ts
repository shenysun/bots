import type { ToolCallProjection } from '@bots/protocol';
import {
  createExternalMcpCanUseTool,
  resolveExternalMcpRuntimeConfig,
} from '../connectors/can-use-tool.js';
import { createConnectorToolHintResolver } from '../connectors/probe.js';
import type { DesktopHostExecutionTargetOptions } from '../execution/desktop-target-adapter.js';
import { COMPUTER_MCP_SERVER_NAME } from '../mcp/computer-mcp.js';
import type { ActiveRun, OpenedRun } from './run-state.js';
import type { ApprovalAlertNotice, RunTurnDeps } from './run-turn.js';
import type { InferenceStreamEvent } from './types.js';

function broadcastAttention(deps: RunTurnDeps, userId: string): void {
  const coordinator = deps.approvalCoordinator;
  if (!coordinator) {
    return;
  }
  deps.registry.broadcastToUser(userId, 'attention.updated', {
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

function findMatchingToolCallId(
  toolCalls: readonly ToolCallProjection[],
  toolName: string,
  fallbackId: string,
): string {
  const mcpName = `mcp__${COMPUTER_MCP_SERVER_NAME}__${toolName}`;
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const tc = toolCalls[i]!;
    if (
      tc.status === 'running' &&
      (tc.name === mcpName || tc.name === toolName)
    ) {
      return tc.id;
    }
  }
  return fallbackId;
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
    });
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
    onRequested: (notice) => {
      const toolCallId = findMatchingToolCallId(
        sink.getToolCalls(),
        notice.toolName,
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
        toolName: notice.toolName,
        summary: notice.summary,
        input: notice.input,
        expiresAt: notice.expiresAt,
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
