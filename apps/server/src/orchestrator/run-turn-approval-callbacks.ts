import type { ToolCallProjection } from '@bots/protocol';
import type { RequestApprovalInput } from '../execution/approval-coordinator.js';
import { COMPUTER_MCP_SERVER_NAME } from '../mcp/computer-mcp.js';
import type { RunTurnDeps } from './run-turn.js';
import type { ApprovalAlertNotice, InferenceStreamEvent } from './types.js';

export interface LiveApprovalSink {
  getToolCalls(): readonly ToolCallProjection[];
  emit(event: InferenceStreamEvent): void;
}

export function broadcastAttention(deps: RunTurnDeps, userId: string): void {
  const coordinator = deps.approvalCoordinator;
  if (!coordinator) {
    return;
  }
  deps.registry?.broadcastToUser(userId, 'attention.updated', {
    items: [...coordinator.listPendingByUser(userId)],
  });
}

export function notifyApprovalAlert(
  deps: RunTurnDeps,
  notice: ApprovalAlertNotice,
): void {
  try {
    deps.onApprovalRequested?.(notice);
  } catch {
    // Alert delivery failures must never abort interactive approval requests.
  }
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

export function createApprovalCallbacks(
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
        ...(notice.secretNames?.length
          ? { secretNames: [...notice.secretNames] }
          : {}),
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
        ...(notice.secretNames?.length
          ? { secretNames: [...notice.secretNames] }
          : {}),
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
