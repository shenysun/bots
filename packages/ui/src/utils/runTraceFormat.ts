import type {
  ExecutionTargetRef,
  ToolCallProjection,
  ToolCallStatus,
  TurnRunTrace,
} from '@bots/protocol';
import {
  formatActivityDuration,
  truncateActivityText,
} from './activityFormat.js';

const STOPPED_BY_USER_RESULT = '[Stopped by user]';

export interface ToolStatusMeta {
  readonly label: string;
  readonly badgeClass: string;
}

export interface RunTraceTargetResolution {
  readonly headerTarget: ExecutionTargetRef | undefined;
  readonly showStepTargets: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseTimestampMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

function areTargetsEqual(a: ExecutionTargetRef, b: ExecutionTargetRef): boolean {
  return (
    a.kind === b.kind &&
    a.label === b.label &&
    (a.machineId ?? undefined) === (b.machineId ?? undefined)
  );
}

function extractErrorFromRecord(record: Record<string, unknown>): string | null {
  for (const key of ['message', 'error', 'code'] as const) {
    const val = record[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function formatToolDisplayName(name: string | undefined): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    return '工具';
  }
  const trimmed = name.trim();
  const stripped = trimmed.replace(/^mcp__.+?__/, '');
  return stripped.length > 0 ? stripped : trimmed;
}

export function formatToolStepDetail(
  tool: Pick<ToolCallProjection, 'name' | 'summary'>,
): string | null {
  if (typeof tool.summary !== 'string') return null;
  const summary = tool.summary.trim();
  if (!summary) return null;

  const rawName = typeof tool.name === 'string' ? tool.name.trim() : '';
  const displayName = rawName ? formatToolDisplayName(rawName) : '';
  if (rawName && (summary === rawName || summary === displayName)) {
    return null;
  }

  let detail = summary;
  if (rawName && detail.startsWith(`${rawName}:`)) {
    detail = detail.slice(rawName.length + 1).trim();
  } else if (displayName && detail.startsWith(`${displayName}:`)) {
    detail = detail.slice(displayName.length + 1).trim();
  }

  return truncateActivityText(detail, 120);
}

export function formatLiveToolSummary(
  tool: Pick<ToolCallProjection, 'name' | 'summary'>,
): string {
  const hasName = typeof tool.name === 'string' && tool.name.trim().length > 0;
  const detail = formatToolStepDetail(tool);
  if (!hasName) {
    return detail ?? '工具';
  }
  const displayName = formatToolDisplayName(tool.name);
  if (!detail) return displayName;
  return truncateActivityText(`${displayName}: ${detail}`, 72) ?? displayName;
}

export function formatExecutionTargetLabel(target: ExecutionTargetRef): string {
  if (target.kind === 'cloud_sandbox') {
    return 'Cloud Sandbox';
  }
  const label = typeof target.label === 'string' ? target.label.trim() : '';
  return label.length > 0 && label !== 'Desktop Host'
    ? `Desktop Host · ${label}`
    : 'Desktop Host';
}

export function formatToolStatusMeta(status: ToolCallStatus): ToolStatusMeta {
  switch (status) {
    case 'running':
      return { label: '运行中', badgeClass: 'bg-accent-soft text-accent' };
    case 'awaiting_approval':
      return { label: '待审批', badgeClass: 'bg-warn-soft text-warn-foreground' };
    case 'completed':
      return { label: '已完成', badgeClass: 'bg-ok-soft text-ok-foreground' };
    case 'error':
      return { label: '失败', badgeClass: 'bg-danger-soft text-danger-foreground' };
    case 'cancelled':
      return { label: '已停止', badgeClass: 'bg-hairline text-ink-muted' };
  }
}

export function formatToolErrorSummary(
  tool: Pick<ToolCallProjection, 'status' | 'isError' | 'output'>,
): string | null {
  if (tool.status === 'cancelled') return null;
  if (tool.status !== 'error' && !tool.isError) return null;
  if (tool.output === undefined || tool.output === null) return null;

  let extracted: string | null = null;
  if (typeof tool.output === 'string') {
    const trimmed = tool.output.trim();
    if (!trimmed || trimmed === STOPPED_BY_USER_RESULT) {
      return null;
    }
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          extracted = extractErrorFromRecord(parsed);
        }
      } catch {
        extracted = trimmed;
      }
    }
    if (extracted === null) {
      extracted = trimmed;
    }
  } else if (isRecord(tool.output)) {
    extracted = extractErrorFromRecord(tool.output);
  }

  if (!extracted || extracted === STOPPED_BY_USER_RESULT) {
    return null;
  }

  const singleLine = extracted.replace(/\s+/g, ' ').trim();
  return truncateActivityText(singleLine, 140);
}

export function resolveRunTraceTargets(
  toolCalls: readonly ToolCallProjection[],
  runTrace?: TurnRunTrace,
): RunTraceTargetResolution {
  const stepTargets = toolCalls
    .map((tc) => tc.executionTarget)
    .filter((target): target is ExecutionTargetRef => target !== undefined);

  if (stepTargets.length === 0) {
    return {
      headerTarget: runTrace?.executionTarget,
      showStepTargets: false,
    };
  }

  const first = stepTargets[0]!;
  const allAgree = stepTargets.every((t) => areTargetsEqual(first, t));
  if (!allAgree) {
    return { headerTarget: undefined, showStepTargets: true };
  }

  if (
    runTrace?.executionTarget &&
    !areTargetsEqual(runTrace.executionTarget, first)
  ) {
    return { headerTarget: undefined, showStepTargets: true };
  }

  return {
    headerTarget: runTrace?.executionTarget ?? first,
    showStepTargets: stepTargets.length < toolCalls.length,
  };
}

export function resolveToolStepDurationMs(
  tool: Pick<ToolCallProjection, 'status' | 'startedAt' | 'completedAt' | 'durationMs'>,
  nowMs: number,
): number | null {
  if (typeof tool.durationMs === 'number' && tool.durationMs >= 0) {
    return tool.durationMs;
  }
  const startMs = parseTimestampMs(tool.startedAt);
  if (startMs === null) return null;
  const endMs = parseTimestampMs(tool.completedAt);
  if (endMs !== null) {
    return Math.max(0, endMs - startMs);
  }
  if (tool.status === 'running' || tool.status === 'awaiting_approval') {
    return Math.max(0, nowMs - startMs);
  }
  return null;
}

export function resolveRunTraceDurationMs(
  toolCalls: readonly ToolCallProjection[],
  runTrace: TurnRunTrace | undefined,
  nowMs: number,
): number | null {
  const hasActive = toolCalls.some(
    (tc) => tc.status === 'running' || tc.status === 'awaiting_approval',
  );

  let earliestStart: number | null = null;
  let latestEnd: number | null = null;
  let summedDuration = 0;
  let hasAnyStepDuration = false;

  for (const tc of toolCalls) {
    const startMs = parseTimestampMs(tc.startedAt);
    if (startMs !== null && (earliestStart === null || startMs < earliestStart)) {
      earliestStart = startMs;
    }
    const endMs = parseTimestampMs(tc.completedAt);
    if (endMs !== null && (latestEnd === null || endMs > latestEnd)) {
      latestEnd = endMs;
    }
    if (typeof tc.durationMs === 'number' && tc.durationMs >= 0) {
      summedDuration += tc.durationMs;
      hasAnyStepDuration = true;
    }
  }

  if (hasActive) {
    const traceStart = earliestStart ?? parseTimestampMs(runTrace?.startedAt);
    return traceStart !== null ? Math.max(0, nowMs - traceStart) : null;
  }

  if (typeof runTrace?.durationMs === 'number' && runTrace.durationMs >= 0) {
    return runTrace.durationMs;
  }

  const traceStart = parseTimestampMs(runTrace?.startedAt);
  const traceEnd = parseTimestampMs(runTrace?.completedAt);
  if (traceStart !== null && traceEnd !== null) {
    return Math.max(0, traceEnd - traceStart);
  }

  if (earliestStart !== null && latestEnd !== null) {
    return Math.max(0, latestEnd - earliestStart);
  }

  return hasAnyStepDuration ? summedDuration : null;
}

export function formatRunTraceDuration(durationMs: number | null): string | null {
  return formatActivityDuration(durationMs);
}
