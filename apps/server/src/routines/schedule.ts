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
    if (!trigger.cron) {
      throw new InvalidRoutineScheduleError(
        'Cron expression is required for recurring schedule triggers',
      );
    }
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

  if (!trigger.runAt) {
    throw new InvalidRoutineScheduleError(
      'runAt ISO timestamp is required for one-shot schedule triggers',
    );
  }
  const parsed = new Date(trigger.runAt);
  if (Number.isNaN(parsed.getTime())) {
    throw new InvalidRoutineScheduleError(
      `Invalid runAt timestamp: ${trigger.runAt}`,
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

  if (!trigger.cron) {
    throw new InvalidRoutineScheduleError(
      'Cron expression is missing on recurring schedule trigger',
    );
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
