import type { RoutineScheduleTrigger } from '@bots/protocol';
import { Cron } from 'croner';

export const MIN_RECURRING_INTERVAL_MS = 5 * 60 * 1000;
export const ONCE_GRACE_WINDOW_MS = 10 * 60 * 1000;
export const RECURRING_MISSED_THRESHOLD_MS = 2 * 60 * 1000;

const MIN_INTERVAL_SAMPLE_COUNT = 25;

export class InvalidRoutineScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRoutineScheduleError';
  }
}

export function isValidIanaTimezone(timezone: string): boolean {
  const trimmed = timezone.trim();
  if (trimmed.length === 0) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export type CronValidationResult =
  | { readonly ok: true; readonly nextRunAt: Date }
  | { readonly ok: false; readonly reason: string };

export function validateCronExpression(
  cronExpression: string,
  timezone: string,
  now: Date = new Date(),
): CronValidationResult {
  const trimmedCron = cronExpression.trim();
  if (trimmedCron.length === 0) {
    return { ok: false, reason: 'Cron expression is required' };
  }
  if (!isValidIanaTimezone(timezone)) {
    return { ok: false, reason: `Invalid IANA timezone: ${timezone}` };
  }

  let job: Cron;
  try {
    job = new Cron(trimmedCron, { timezone: timezone.trim(), paused: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid cron syntax';
    return { ok: false, reason: `Invalid cron expression: ${message}` };
  }

  const runs = job.nextRuns(MIN_INTERVAL_SAMPLE_COUNT, now);
  const first = runs[0];
  if (!first) {
    return {
      ok: false,
      reason: 'Cron expression produces no future occurrences',
    };
  }

  for (let i = 1; i < runs.length; i += 1) {
    const prev = runs[i - 1]!;
    const curr = runs[i]!;
    if (curr.getTime() - prev.getTime() < MIN_RECURRING_INTERVAL_MS) {
      return {
        ok: false,
        reason: 'Minimum recurring schedule interval is 5 minutes',
      };
    }
  }

  return { ok: true, nextRunAt: first };
}

const OFFSET_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const ISO_WITH_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const ISO_LOCAL_RE =
  /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?)(?:\.(\d{1,3}))?$/;

/**
 * Parses a one-shot `runAt` ISO timestamp:
 * - Explicit `Z` or `±HH:MM` offsets are preserved as exact instants.
 * - Offset-free ISO timestamps are interpreted in `timezone` via `croner`
 *   (never the server host's OS local timezone).
 */
export function parseOnceRunAt(runAt: string, timezone: string): Date {
  const tz = timezone.trim();
  if (!isValidIanaTimezone(tz)) {
    throw new InvalidRoutineScheduleError(`Invalid IANA timezone: ${timezone}`);
  }
  const trimmed = runAt.trim();
  if (OFFSET_SUFFIX_RE.test(trimmed)) {
    if (!ISO_WITH_OFFSET_RE.test(trimmed)) {
      throw new InvalidRoutineScheduleError(
        `Invalid runAt timestamp: ${runAt}`,
      );
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new InvalidRoutineScheduleError(
        `Invalid runAt timestamp: ${runAt}`,
      );
    }
    return parsed;
  }

  const localMatch = ISO_LOCAL_RE.exec(trimmed);
  if (!localMatch || !localMatch[1]) {
    throw new InvalidRoutineScheduleError(`Invalid runAt timestamp: ${runAt}`);
  }
  const baseIso = localMatch[1];
  const ms = localMatch[2] ? Number(localMatch[2].padEnd(3, '0')) : 0;

  let resolved: Date | null;
  try {
    const job = new Cron(baseIso, { timezone: tz, paused: true });
    resolved = job.nextRun(new Date(0));
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'invalid timestamp';
    throw new InvalidRoutineScheduleError(
      `Invalid runAt timestamp "${runAt}" for timezone "${tz}": ${detail}`,
    );
  }
  if (!resolved || Number.isNaN(resolved.getTime())) {
    throw new InvalidRoutineScheduleError(`Invalid runAt timestamp: ${runAt}`);
  }
  return ms > 0 ? new Date(resolved.getTime() + ms) : resolved;
}

export function computeInitialNextRunAt(
  trigger: RoutineScheduleTrigger,
  now: Date = new Date(),
): Date {
  if (!isValidIanaTimezone(trigger.timezone)) {
    throw new InvalidRoutineScheduleError(
      `Invalid IANA timezone: ${trigger.timezone}`,
    );
  }

  if (trigger.scheduleKind === 'cron') {
    const validation = validateCronExpression(
      trigger.cron,
      trigger.timezone,
      now,
    );
    if (!validation.ok) {
      throw new InvalidRoutineScheduleError(validation.reason);
    }
    return validation.nextRunAt;
  }

  const parsed = parseOnceRunAt(trigger.runAt, trigger.timezone);
  if (parsed.getTime() <= now.getTime()) {
    throw new InvalidRoutineScheduleError(
      'One-shot routine runAt must be in the future',
    );
  }
  return parsed;
}

export type DueScheduleEvaluation =
  | { readonly action: 'run'; readonly nextRunAt: Date | null }
  | { readonly action: 'skip_recurring'; readonly nextRunAt: Date }
  | { readonly action: 'missed_once' };

/**
 * Evaluates a due scheduled Routine (`scheduledAt <= now`):
 * - Recurring (`cron`): skips offline missed occurrences (> 2m late) and
 *   advances directly to the next future slot; otherwise runs and advances.
 * - One-shot (`once`): runs if within the 10-minute grace window; otherwise
 *   marks `missed` and disables.
 */
export function evaluateDueSchedule(
  trigger: RoutineScheduleTrigger,
  scheduledAt: Date,
  now: Date,
): DueScheduleEvaluation {
  const latenessMs = Math.max(0, now.getTime() - scheduledAt.getTime());

  if (trigger.scheduleKind === 'once') {
    if (latenessMs > ONCE_GRACE_WINDOW_MS) {
      return { action: 'missed_once' };
    }
    return { action: 'run', nextRunAt: null };
  }

  const job = new Cron(trigger.cron.trim(), {
    timezone: trigger.timezone.trim(),
    paused: true,
  });
  const nextFuture = job.nextRun(now);
  if (!nextFuture) {
    throw new InvalidRoutineScheduleError(
      'Cron expression produced no future occurrence',
    );
  }

  if (latenessMs > RECURRING_MISSED_THRESHOLD_MS) {
    return { action: 'skip_recurring', nextRunAt: nextFuture };
  }
  return { action: 'run', nextRunAt: nextFuture };
}
