import type {
  ExecutionTargetRef,
  RunBudgetStopInfo,
  ToolCallProjection,
  TurnRunTrace,
} from '@bots/protocol';
import type { ResolvedExecutionTarget } from '../execution/execution-target-router.js';
import {
  COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS,
  COMPUTER_EXECUTION_TOOL_NAMES,
} from '../mcp/computer-mcp.js';

const EXECUTION_TOOL_NAME_SET: ReadonlySet<string> = new Set([
  ...COMPUTER_EXECUTION_TOOL_NAMES,
  ...COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS,
]);

export function parseValidIsoMs(timestamp: unknown): number | undefined {
  if (typeof timestamp !== 'string' || timestamp.length === 0) {
    return undefined;
  }
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function parseValidIsoTimestamp(timestamp: unknown): string | undefined {
  return parseValidIsoMs(timestamp) !== undefined
    ? (timestamp as string)
    : undefined;
}

function sameExecutionTarget(
  a: ExecutionTargetRef,
  b: ExecutionTargetRef,
): boolean {
  return (
    a.kind === b.kind &&
    a.label === b.label &&
    (a.machineId ?? undefined) === (b.machineId ?? undefined)
  );
}

/**
 * Classifies a tool name into a canonical `ExecutionTargetRef` when it targets
 * `Cloud Sandbox` or `Desktop Host`. Non-execution tools return `undefined`.
 */
export function resolveToolExecutionTarget(
  toolName: string,
  resolved: ResolvedExecutionTarget | null | undefined,
): ExecutionTargetRef | undefined {
  if (!resolved || !EXECUTION_TOOL_NAME_SET.has(toolName)) {
    return undefined;
  }
  if (resolved.kind === 'cloud_sandbox') {
    return { kind: 'cloud_sandbox', label: 'Cloud Sandbox' };
  }
  const label =
    resolved.machineLabel && resolved.machineLabel.length > 0
      ? resolved.machineLabel
      : resolved.promptContext.kind === 'desktop_host' &&
          resolved.promptContext.label &&
          resolved.promptContext.label.length > 0
        ? resolved.promptContext.label
        : 'Desktop Host';
  return {
    kind: 'desktop_host',
    label,
    ...(resolved.machineId ? { machineId: resolved.machineId } : {}),
  };
}

/**
 * Returns the agreed `ExecutionTargetRef` only when at least one tool has an
 * `executionTarget` and all such tools agree on `(kind, label, machineId)`.
 */
export function deriveTurnExecutionTarget(
  toolCalls: readonly ToolCallProjection[],
): ExecutionTargetRef | undefined {
  let agreed: ExecutionTargetRef | undefined;
  for (const tool of toolCalls) {
    const target = tool.executionTarget;
    if (!target) {
      continue;
    }
    if (!agreed) {
      agreed = target;
    } else if (!sameExecutionTarget(agreed, target)) {
      return undefined;
    }
  }
  return agreed ? { ...agreed } : undefined;
}

/**
 * Computes non-negative wall-clock duration in milliseconds when both inputs
 * are valid ISO timestamps; otherwise returns `undefined`.
 */
export function computeDurationMs(
  startedAt: string | undefined,
  completedAt: string | undefined,
): number | undefined {
  const startMs = parseValidIsoMs(startedAt);
  const endMs = parseValidIsoMs(completedAt);
  if (startMs === undefined || endMs === undefined) {
    return undefined;
  }
  return Math.max(0, endMs - startMs);
}

/**
 * Computes turn-level `TurnRunTrace` summary from ordered `toolCalls` and an
 * optional `budgetStop`. Returns `undefined` when both are absent.
 */
export function buildTurnRunTrace(
  toolCalls: readonly ToolCallProjection[],
  fallbackStartedAt?: string,
  fallbackCompletedAt?: string,
  budgetStop?: RunBudgetStopInfo,
): TurnRunTrace | undefined {
  if (toolCalls.length === 0 && !budgetStop) {
    return undefined;
  }

  let earliestStart: { iso: string; ms: number } | undefined;
  let latestEnd: { iso: string; ms: number } | undefined;

  for (const tool of toolCalls) {
    const startMs = parseValidIsoMs(tool.startedAt);
    if (
      startMs !== undefined &&
      (!earliestStart || startMs < earliestStart.ms)
    ) {
      earliestStart = { iso: tool.startedAt!, ms: startMs };
    }
    const endMs = parseValidIsoMs(tool.completedAt);
    if (endMs !== undefined && (!latestEnd || endMs > latestEnd.ms)) {
      latestEnd = { iso: tool.completedAt!, ms: endMs };
    }
  }

  const startedAt =
    earliestStart?.iso ?? parseValidIsoTimestamp(fallbackStartedAt);
  const completedAt =
    latestEnd?.iso ?? parseValidIsoTimestamp(fallbackCompletedAt);
  const durationMs = computeDurationMs(startedAt, completedAt);
  const executionTarget = deriveTurnExecutionTarget(toolCalls);

  return {
    ...(executionTarget ? { executionTarget } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(budgetStop ? { budgetStop: { ...budgetStop } } : {}),
  };
}
