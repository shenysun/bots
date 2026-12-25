import { DIGEST_DELIVERY_TIME_REGEX } from '@bots/protocol';
import { Cron } from 'croner';
import { isValidIanaTimezone } from './schedule.js';

export const DIGEST_GRACE_WINDOW_MS = 30 * 60 * 1000;

export class InvalidDigestScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDigestScheduleError';
  }
}

export type DigestScheduleValidationResult =
  | { readonly ok: true; readonly nextDeliveryAt: Date }
  | { readonly ok: false; readonly reason: string };

export type DueDigestEvaluation =
  | { readonly action: 'deliver'; readonly nextDeliveryAt: Date }
  | { readonly action: 'skip_missed'; readonly nextDeliveryAt: Date };

function parseDeliveryTime(
  value: string,
): { readonly hour: number; readonly minute: number } | null {
  const match = DIGEST_DELIVERY_TIME_REGEX.exec(value);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return {
    hour: Number(match[1]),
    minute: Number(match[2]),
  };
}

export function isValidDigestDeliveryTime(value: string): boolean {
  return parseDeliveryTime(value) !== null;
}

export function validateDigestSchedule(
  deliveryTimeLocal: string,
  timezone: string,
  now: Date = new Date(),
): DigestScheduleValidationResult {
  const parsed = parseDeliveryTime(deliveryTimeLocal);
  if (!parsed) {
    return {
      ok: false,
      reason: `Invalid deliveryTimeLocal "${deliveryTimeLocal}": expected HH:MM (00:00..23:59)`,
    };
  }
  const tz = timezone.trim();
  if (!isValidIanaTimezone(tz)) {
    return {
      ok: false,
      reason: `Invalid IANA timezone: ${timezone}`,
    };
  }

  let nextDeliveryAt: Date | null;
  try {
    const job = new Cron(`${parsed.minute} ${parsed.hour} * * *`, {
      timezone: tz,
      paused: true,
    });
    nextDeliveryAt = job.nextRun(now);
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'invalid schedule';
    return {
      ok: false,
      reason: `Invalid digest schedule: ${detail}`,
    };
  }

  if (!nextDeliveryAt || Number.isNaN(nextDeliveryAt.getTime())) {
    return {
      ok: false,
      reason: 'Digest schedule produced no future delivery time',
    };
  }

  return { ok: true, nextDeliveryAt };
}

export function computeNextDigestDeliveryAt(
  deliveryTimeLocal: string,
  timezone: string,
  now: Date = new Date(),
): Date {
  const validation = validateDigestSchedule(deliveryTimeLocal, timezone, now);
  if (!validation.ok) {
    throw new InvalidDigestScheduleError(validation.reason);
  }
  return validation.nextDeliveryAt;
}

/**
 * Evaluates a due scheduled Routine Digest (`scheduledAt <= now`):
 * - Within the 30-minute offline grace window (`lateness <= 30m`): `deliver`
 *   and advance to the next future daily slot.
 * - Beyond the 30-minute grace window: `skip_missed` (no stale catch-up) and
 *   advance directly to the next future daily slot.
 */
export function evaluateDueDigest(
  deliveryTimeLocal: string,
  timezone: string,
  scheduledAt: Date,
  now: Date = new Date(),
): DueDigestEvaluation {
  const latenessMs = Math.max(0, now.getTime() - scheduledAt.getTime());
  const reference = new Date(Math.max(now.getTime(), scheduledAt.getTime()));
  const nextDeliveryAt = computeNextDigestDeliveryAt(
    deliveryTimeLocal,
    timezone,
    reference,
  );
  if (latenessMs > DIGEST_GRACE_WINDOW_MS) {
    return { action: 'skip_missed', nextDeliveryAt };
  }
  return { action: 'deliver', nextDeliveryAt };
}
