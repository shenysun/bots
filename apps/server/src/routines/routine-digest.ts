import type {
  ActivityItem,
  AttentionItem,
  RoutineDigestCounts,
  RoutineDigestDto,
  RoutineDigestFailure,
  RoutineDigestFailureStatus,
  RoutineDigestHighlight,
} from '@bots/protocol';
import type { ExternalChannelRecord } from '../repositories/channel-types.js';
import { MAX_ROUTINE_RUN_HISTORY_PER_USER } from '../repositories/routine-types.js';
import type { BotsRepository } from '../repositories/types.js';
import { isValidIanaTimezone } from './schedule.js';

export const MAX_DIGEST_HIGHLIGHTS = 20;
export const MAX_DIGEST_FAILURES = 20;

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_FORMAT_MAX_FAILURES = 5;
const DEFAULT_FORMAT_MAX_HIGHLIGHTS = 5;
const DEFAULT_FORMAT_MAX_ATTENTION = 5;
const DEFAULT_FORMAT_MAX_ITEM_CHARS = 180;

export interface DigestApprovalReader {
  listPendingByUser(userId: string): readonly AttentionItem[];
}

export type DigestDmTargetErrorKind =
  | 'binding_not_found'
  | 'not_dm'
  | 'channel_not_found'
  | 'channel_disabled'
  | 'binding_inbound_only';

export type DigestDmTargetResult =
  | {
      readonly ok: true;
      readonly channel: ExternalChannelRecord;
      readonly externalChatId: string;
    }
  | {
      readonly ok: false;
      readonly reason: DigestDmTargetErrorKind;
      readonly message: string;
    };

export interface ComputedUserRoutineDigest {
  readonly digest: RoutineDigestDto;
  readonly attentionItems: readonly AttentionItem[];
}

export async function resolveDigestDmDeliveryTarget(
  repository: Pick<BotsRepository, 'channels'>,
  userId: string,
  channelBindingId: string,
): Promise<DigestDmTargetResult> {
  const binding = await repository.channels.findBindingByIdForUser(
    channelBindingId,
    userId,
  );
  if (!binding) {
    return {
      ok: false,
      reason: 'binding_not_found',
      message: 'Configured digest delivery channel binding was not found',
    };
  }
  if (binding.externalChatType !== 'dm') {
    return {
      ok: false,
      reason: 'not_dm',
      message:
        'Routine Digest can only be delivered to a private DM channel binding',
    };
  }
  if (binding.inboundOnly === true) {
    return {
      ok: false,
      reason: 'binding_inbound_only',
      message:
        'Configured digest delivery channel binding is set to inbound-only (read-only)',
    };
  }
  const channel = await repository.channels.findChannelByIdForUser(
    binding.channelId,
    userId,
  );
  if (!channel || channel.deletedAt !== null) {
    return {
      ok: false,
      reason: 'channel_not_found',
      message: 'Configured digest delivery channel was not found',
    };
  }
  if (!channel.enabled) {
    return {
      ok: false,
      reason: 'channel_disabled',
      message: 'Configured digest delivery channel is disabled',
    };
  }
  return {
    ok: true,
    channel,
    externalChatId: binding.externalChatId,
  };
}

export async function computeUserRoutineDigest(
  repository: Pick<BotsRepository, 'listRoutineRunsByUserInWindow'>,
  approvalCoordinator: DigestApprovalReader | undefined,
  userId: string,
  windowHours: number,
  now: Date,
): Promise<ComputedUserRoutineDigest> {
  const windowStart = new Date(now.getTime() - windowHours * HOUR_MS);
  const runs = await repository.listRoutineRunsByUserInWindow(
    userId,
    windowStart,
    now,
  );
  const attentionItems = approvalCoordinator
    ? approvalCoordinator.listPendingByUser(userId)
    : [];
  const digest = buildRoutineDigest(runs, attentionItems.length, {
    windowStart,
    windowEnd: now,
    windowHours,
    generatedAt: now,
  });
  return { digest, attentionItems };
}

export interface RoutineDigestWindow {
  readonly windowStart: Date | string;
  readonly windowEnd: Date | string;
  readonly windowHours: number;
  readonly generatedAt?: Date | string;
}

export interface FormatRoutineDigestOptions {
  readonly timezone?: string;
  readonly publicBaseUrl?: string;
  readonly maxFailures?: number;
  readonly maxHighlights?: number;
  readonly maxAttention?: number;
  readonly maxItemTextChars?: number;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function isFailureStatus(
  status: ActivityItem['status'],
): status is RoutineDigestFailureStatus {
  return status !== 'succeeded' && status !== 'running';
}

function compareRunsDesc(a: ActivityItem, b: ActivityItem): number {
  const timeDiff = Date.parse(b.triggeredAt) - Date.parse(a.triggeredAt);
  if (Number.isFinite(timeDiff) && timeDiff !== 0) {
    return timeDiff;
  }
  return b.id.localeCompare(a.id);
}

/**
 * Pure rollup builder deriving a `RoutineDigestDto` directly from bounded
 * `bots_routine_runs` rows and the process-local `openAttentionCount`.
 */
export function buildRoutineDigest(
  runs: readonly ActivityItem[],
  openAttentionCount: number,
  window: RoutineDigestWindow,
): RoutineDigestDto {
  let succeeded = 0;
  let failed = 0;
  let skippedBusy = 0;
  let rateLimited = 0;
  let missed = 0;
  let aborted = 0;
  let targetMissing = 0;
  let budgetStopped = 0;
  let running = 0;

  for (const run of runs) {
    switch (run.status) {
      case 'succeeded':
        succeeded += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'skipped_busy':
        skippedBusy += 1;
        break;
      case 'rate_limited':
        rateLimited += 1;
        break;
      case 'missed':
        missed += 1;
        break;
      case 'aborted':
        aborted += 1;
        break;
      case 'target_missing':
        targetMissing += 1;
        break;
      case 'budget_stopped':
        budgetStopped += 1;
        break;
      case 'running':
        running += 1;
        break;
    }
  }

  const sorted = [...runs].sort(compareRunsDesc);
  const highlights: RoutineDigestHighlight[] = [];
  const failures: RoutineDigestFailure[] = [];

  for (const run of sorted) {
    if (run.status === 'succeeded') {
      if (highlights.length < MAX_DIGEST_HIGHLIGHTS) {
        highlights.push({
          runId: run.id,
          routineId: run.routineId,
          routineName: run.routineName,
          targetType: run.targetType,
          targetId: run.targetId,
          chatRunId: run.chatRunId,
          summary: run.summary,
          finishedAt: run.finishedAt,
          durationMs: run.durationMs,
        });
      }
    } else if (isFailureStatus(run.status)) {
      if (failures.length < MAX_DIGEST_FAILURES) {
        failures.push({
          runId: run.id,
          routineId: run.routineId,
          routineName: run.routineName,
          status: run.status,
          targetType: run.targetType,
          targetId: run.targetId,
          chatRunId: run.chatRunId,
          errorMessage: run.errorMessage,
          triggeredAt: run.triggeredAt,
        });
      }
    }
  }

  const counts: RoutineDigestCounts = {
    total: runs.length,
    succeeded,
    failed,
    skippedBusy,
    rateLimited,
    missed,
    aborted,
    targetMissing,
    budgetStopped,
    running,
    openAttention: Math.max(0, Math.trunc(openAttentionCount)),
  };

  const windowEnd = toIsoString(window.windowEnd);
  return {
    windowStart: toIsoString(window.windowStart),
    windowEnd,
    windowHours: window.windowHours,
    generatedAt: window.generatedAt
      ? toIsoString(window.generatedAt)
      : windowEnd,
    counts,
    highlights,
    failures,
    truncated: runs.length >= MAX_ROUTINE_RUN_HISTORY_PER_USER,
  };
}

function formatLocalTimestamp(iso: string, timezone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function sanitizeLine(value: string | null | undefined, maxChars: number): string {
  if (!value) {
    return '';
  }
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 3))}...`;
}

function normalizeBaseUrl(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Formats a `RoutineDigestDto` and live `AttentionItem` list as plain text
 * suitable for Telegram DM delivery (no MarkdownV2 escaping hazards).
 */
export function formatRoutineDigestText(
  digest: RoutineDigestDto,
  attentionItems: readonly AttentionItem[],
  options: FormatRoutineDigestOptions = {},
): string {
  const timezone =
    options.timezone && isValidIanaTimezone(options.timezone)
      ? options.timezone.trim()
      : 'UTC';
  const maxFailures = Math.max(
    1,
    Math.trunc(options.maxFailures ?? DEFAULT_FORMAT_MAX_FAILURES),
  );
  const maxHighlights = Math.max(
    1,
    Math.trunc(options.maxHighlights ?? DEFAULT_FORMAT_MAX_HIGHLIGHTS),
  );
  const maxAttention = Math.max(
    1,
    Math.trunc(options.maxAttention ?? DEFAULT_FORMAT_MAX_ATTENTION),
  );
  const maxItemChars = Math.max(
    20,
    Math.trunc(options.maxItemTextChars ?? DEFAULT_FORMAT_MAX_ITEM_CHARS),
  );

  const startLabel = formatLocalTimestamp(digest.windowStart, timezone);
  const endLabel = formatLocalTimestamp(digest.windowEnd, timezone);
  const lines: string[] = [
    `Routine Digest (last ${digest.windowHours}h · ${timezone})`,
    `Window: ${startLabel} -> ${endLabel}`,
  ];

  const { counts } = digest;
  const openAttentionTotal = Math.max(
    counts.openAttention,
    attentionItems.length,
  );
  const totalFailures =
    counts.failed +
    counts.skippedBusy +
    counts.rateLimited +
    counts.missed +
    counts.aborted +
    counts.targetMissing +
    counts.budgetStopped;

  if (counts.total === 0 && openAttentionTotal === 0) {
    lines.push('No routine runs and no pending attention items in this window.');
  } else {
    const breakdown: string[] = [`${counts.succeeded} succeeded`];
    if (counts.failed > 0) breakdown.push(`${counts.failed} failed`);
    if (counts.budgetStopped > 0)
      breakdown.push(`${counts.budgetStopped} budget-stopped`);
    if (counts.skippedBusy > 0)
      breakdown.push(`${counts.skippedBusy} skipped (busy)`);
    if (counts.rateLimited > 0)
      breakdown.push(`${counts.rateLimited} rate-limited`);
    if (counts.missed > 0) breakdown.push(`${counts.missed} missed`);
    if (counts.aborted > 0) breakdown.push(`${counts.aborted} aborted`);
    if (counts.targetMissing > 0)
      breakdown.push(`${counts.targetMissing} target missing`);
    if (counts.running > 0) breakdown.push(`${counts.running} running`);

    const attentionSuffix =
      openAttentionTotal > 0
        ? ` | ${openAttentionTotal} pending attention`
        : '';
    lines.push(
      `Summary: ${counts.total} runs (${breakdown.join(', ')})${attentionSuffix}`,
    );
    if (digest.truncated) {
      lines.push(
        `Note: Window capped at latest ${MAX_ROUTINE_RUN_HISTORY_PER_USER} runs.`,
      );
    }
  }

  if (attentionItems.length > 0) {
    lines.push('', `Attention Inbox (${openAttentionTotal}):`);
    const shown = attentionItems.slice(0, maxAttention);
    for (const item of shown) {
      const detail =
        sanitizeLine(item.summary, maxItemChars) ||
        sanitizeLine(item.toolName, maxItemChars);
      lines.push(`- [${item.category}] ${item.machineLabel}: ${detail}`);
    }
    const remaining = Math.max(0, openAttentionTotal - shown.length);
    if (remaining > 0) {
      lines.push(`- ... and ${remaining} more`);
    }
  }

  if (digest.failures.length > 0) {
    const failureTotal = Math.max(totalFailures, digest.failures.length);
    lines.push('', `Failures & Issues (${failureTotal}):`);
    const shown = digest.failures.slice(0, maxFailures);
    for (const item of shown) {
      const detail =
        sanitizeLine(item.errorMessage, maxItemChars) || 'No error details';
      lines.push(`- ${item.routineName} [${item.status}]: ${detail}`);
    }
    const remaining = Math.max(0, failureTotal - shown.length);
    if (remaining > 0) {
      lines.push(`- ... and ${remaining} more`);
    }
  }

  if (digest.highlights.length > 0) {
    const succeededTotal = Math.max(counts.succeeded, digest.highlights.length);
    lines.push('', `Highlights (${succeededTotal} succeeded):`);
    const shown = digest.highlights.slice(0, maxHighlights);
    for (const item of shown) {
      const detail =
        sanitizeLine(item.summary, maxItemChars) || 'Completed without summary';
      lines.push(`- ${item.routineName}: ${detail}`);
    }
    const remaining = Math.max(0, succeededTotal - shown.length);
    if (remaining > 0) {
      lines.push(`- ... and ${remaining} more`);
    }
  }

  const baseUrl = normalizeBaseUrl(options.publicBaseUrl);
  if (baseUrl) {
    lines.push('', `Open Bots: ${baseUrl}`);
  }

  return lines.join('\n');
}
