import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { truncateWebhookPayloadUtf8 } from '../src/routes/routine-webhooks.js';
import {
  InvalidRoutineScheduleError,
  MIN_RECURRING_INTERVAL_MS,
  ONCE_GRACE_WINDOW_MS,
  RECURRING_MISSED_THRESHOLD_MS,
  computeInitialNextRunAt,
  evaluateDueSchedule,
  isValidIanaTimezone,
  parseOnceRunAt,
  validateCronExpression,
} from '../src/routines/schedule.js';

const FC_OPTS = { seed: 5203, numRuns: 100 } as const;

const VALID_TIMEZONES = [
  'UTC',
  'Asia/Shanghai',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Australia/Sydney',
  'Pacific/Auckland',
] as const;

const arbTimezone = fc.constantFrom(...VALID_TIMEZONES);

// Includes normal dates plus spring-forward / fall-back DST transition windows
const arbNow = fc.oneof(
  fc.integer({
    min: Date.UTC(2025, 0, 1),
    max: Date.UTC(2028, 11, 31),
  }),
  // US spring-forward (2026-03-08) & fall-back (2026-11-01)
  fc.integer({
    min: Date.UTC(2026, 2, 7, 12, 0, 0),
    max: Date.UTC(2026, 2, 9, 12, 0, 0),
  }),
  fc.integer({
    min: Date.UTC(2026, 9, 31, 12, 0, 0),
    max: Date.UTC(2026, 10, 2, 12, 0, 0),
  }),
  // Europe spring-forward (2026-03-29) & fall-back (2026-10-25)
  fc.integer({
    min: Date.UTC(2026, 2, 28, 12, 0, 0),
    max: Date.UTC(2026, 2, 30, 12, 0, 0),
  }),
  fc.integer({
    min: Date.UTC(2026, 9, 24, 12, 0, 0),
    max: Date.UTC(2026, 9, 26, 12, 0, 0),
  }),
).map((ms) => new Date(ms));

const arbValidCron = fc.oneof(
  fc.constantFrom(5, 6, 10, 12, 15, 20, 30).map((step) => `*/${step} * * * *`),
  fc
    .tuple(fc.integer({ min: 0, max: 59 }), fc.integer({ min: 0, max: 23 }))
    .map(([m, h]) => `${m} ${h} * * *`),
  fc
    .tuple(
      fc.integer({ min: 0, max: 59 }),
      fc.integer({ min: 0, max: 23 }),
      fc.integer({ min: 0, max: 6 }),
    )
    .map(([m, h, dow]) => `${m} ${h} * * ${dow}`),
  fc
    .tuple(
      fc.integer({ min: 0, max: 59 }),
      fc.integer({ min: 0, max: 23 }),
      fc.integer({ min: 1, max: 28 }),
    )
    .map(([m, h, dom]) => `${m} ${h} ${dom} * *`),
);

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatWallClockInTimezone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const byType = new Map(parts.map((p) => [p.type, p.value]));
  return `${byType.get('year')}-${byType.get('month')}-${byType.get('day')}T${byType.get('hour')}:${byType.get('minute')}:${byType.get('second')}`;
}

describe('Routine schedule property invariants', () => {
  it('guarantees strictly monotonic future nextRunAt and >= 5m interval floor across timezones and DST', async () => {
    await fc.assert(
      fc.property(arbValidCron, arbTimezone, arbNow, (cron, timezone, now) => {
        expect(isValidIanaTimezone(timezone)).toBe(true);

        const validation = validateCronExpression(cron, timezone, now);
        expect(validation.ok).toBe(true);
        if (!validation.ok) return;

        const trigger = {
          kind: 'schedule' as const,
          scheduleKind: 'cron' as const,
          cron,
          timezone,
        };
        const initial = computeInitialNextRunAt(trigger, now);
        expect(initial.getTime()).toBe(validation.nextRunAt.getTime());
        expect(initial.getTime()).toBeGreaterThan(now.getTime());

        let prev = initial;
        for (let step = 0; step < 5; step += 1) {
          const evalResult = evaluateDueSchedule(trigger, prev, prev);
          expect(evalResult.action).toBe('run');
          if (evalResult.action !== 'run' || !evalResult.nextRunAt) {
            throw new Error('Expected cron evaluation to return nextRunAt');
          }
          expect(evalResult.nextRunAt.getTime()).toBeGreaterThan(prev.getTime());
          expect(evalResult.nextRunAt.getTime() - prev.getTime()).toBeGreaterThanOrEqual(
            MIN_RECURRING_INTERVAL_MS,
          );
          prev = evalResult.nextRunAt;
        }
      }),
      FC_OPTS,
    );
  });

  it('rejects every sub-5-minute cron expression', async () => {
    const arbSub5MinCron = fc.oneof(
      fc.constant('* * * * *'),
      fc.integer({ min: 1, max: 4 }).map((step) => `*/${step} * * * *`),
      fc
        .tuple(fc.integer({ min: 0, max: 54 }), fc.integer({ min: 1, max: 4 }))
        .map(([start, gap]) => `${start},${start + gap} * * * *`),
    );

    await fc.assert(
      fc.property(arbSub5MinCron, arbTimezone, arbNow, (cron, timezone, now) => {
        const res = validateCronExpression(cron, timezone, now);
        expect(res.ok).toBe(false);
        expect(() =>
          computeInitialNextRunAt(
            { kind: 'schedule', scheduleKind: 'cron', cron, timezone },
            now,
          ),
        ).toThrow(InvalidRoutineScheduleError);
      }),
      FC_OPTS,
    );
  });

  it('enforces exact lateness thresholds and future monotonicity in evaluateDueSchedule', async () => {
    const arbLatenessMs = fc.oneof(
      fc.constant(0),
      fc.constant(RECURRING_MISSED_THRESHOLD_MS),
      fc.constant(RECURRING_MISSED_THRESHOLD_MS + 1),
      fc.constant(ONCE_GRACE_WINDOW_MS),
      fc.constant(ONCE_GRACE_WINDOW_MS + 1),
      fc.integer({ min: 0, max: 60 * 60 * 1000 }),
    );

    await fc.assert(
      fc.property(
        arbValidCron,
        arbTimezone,
        arbNow,
        arbLatenessMs,
        (cron, timezone, scheduledAt, latenessMs) => {
          const now = new Date(scheduledAt.getTime() + latenessMs);

          const cronEval = evaluateDueSchedule(
            { kind: 'schedule', scheduleKind: 'cron', cron, timezone },
            scheduledAt,
            now,
          );
          if (latenessMs <= RECURRING_MISSED_THRESHOLD_MS) {
            expect(cronEval.action).toBe('run');
          } else {
            expect(cronEval.action).toBe('skip_recurring');
          }
          expect(cronEval.action).not.toBe('missed_once');
          if (cronEval.action !== 'missed_once') {
            expect(cronEval.nextRunAt).not.toBeNull();
            expect(cronEval.nextRunAt!.getTime()).toBeGreaterThan(now.getTime());
          }

          const onceEval = evaluateDueSchedule(
            {
              kind: 'schedule',
              scheduleKind: 'once',
              runAt: scheduledAt.toISOString(),
              timezone,
            },
            scheduledAt,
            now,
          );
          if (latenessMs <= ONCE_GRACE_WINDOW_MS) {
            expect(onceEval).toEqual({ action: 'run', nextRunAt: null });
          } else {
            expect(onceEval).toEqual({ action: 'missed_once' });
          }
        },
      ),
      FC_OPTS,
    );
  });

  it('preserves explicit offsets, interprets offset-free wall clocks in timezone, and rejects past/invalid one-shots', async () => {
    // Explicit Z or +/-HH:MM offsets resolve to the exact UTC instant regardless of timezone
    await fc.assert(
      fc.property(
        fc.integer({
          min: Date.UTC(2026, 0, 1),
          max: Date.UTC(2030, 0, 1),
        }),
        fc.integer({ min: -12, max: 14 }),
        fc.constantFrom(0, 30),
        arbTimezone,
        (epochMs, offsetHours, offsetMins, timezone) => {
          // Align to whole seconds for clean formatting
          const alignedMs = Math.floor(epochMs / 1000) * 1000;
          const sign = offsetHours >= 0 ? '+' : '-';
          const absH = Math.abs(offsetHours);
          const totalOffsetMs =
            (offsetHours >= 0 ? 1 : -1) * (absH * 60 + offsetMins) * 60 * 1000;
          const localDate = new Date(alignedMs + totalOffsetMs);
          const isoWithOffset = `${localDate.getUTCFullYear()}-${pad2(localDate.getUTCMonth() + 1)}-${pad2(localDate.getUTCDate())}T${pad2(localDate.getUTCHours())}:${pad2(localDate.getUTCMinutes())}:${pad2(localDate.getUTCSeconds())}${sign}${pad2(absH)}:${pad2(offsetMins)}`;

          const parsed = parseOnceRunAt(isoWithOffset, timezone);
          expect(parsed.getTime()).toBe(alignedMs);

          const parsedZ = parseOnceRunAt(
            new Date(alignedMs).toISOString(),
            timezone,
          );
          expect(parsedZ.getTime()).toBe(alignedMs);
        },
      ),
      FC_OPTS,
    );

    // Offset-free local ISO timestamps round-trip to the same wall clock in the given timezone
    // (use hours 06..20 to stay outside 00..04 DST skip/ambiguity windows)
    await fc.assert(
      fc.property(
        fc.integer({ min: 2026, max: 2029 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 28 }),
        fc.integer({ min: 6, max: 20 }),
        fc.integer({ min: 0, max: 59 }),
        fc.integer({ min: 0, max: 59 }),
        arbTimezone,
        (year, month, day, hour, minute, second, timezone) => {
          const localIso = `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
          const resolved = parseOnceRunAt(localIso, timezone);
          expect(formatWallClockInTimezone(resolved, timezone)).toBe(localIso);
        },
      ),
      FC_OPTS,
    );

    // Past or equal once runAt and invalid timezones always throw InvalidRoutineScheduleError
    await fc.assert(
      fc.property(
        arbNow,
        fc.integer({ min: 0, max: 86_400_000 }),
        arbTimezone,
        (now, pastDeltaMs, timezone) => {
          const pastRunAt = new Date(now.getTime() - pastDeltaMs).toISOString();
          expect(() =>
            computeInitialNextRunAt(
              {
                kind: 'schedule',
                scheduleKind: 'once',
                runAt: pastRunAt,
                timezone,
              },
              now,
            ),
          ).toThrow(InvalidRoutineScheduleError);

          const futureRunAt = new Date(now.getTime() + 60_000).toISOString();
          const initial = computeInitialNextRunAt(
            {
              kind: 'schedule',
              scheduleKind: 'once',
              runAt: futureRunAt,
              timezone,
            },
            now,
          );
          expect(initial.getTime()).toBe(now.getTime() + 60_000);
        },
      ),
      FC_OPTS,
    );

    await fc.assert(
      fc.property(
        fc.constantFrom(
          '',
          '   ',
          'Mars/Phobos',
          'Invalid/Zone',
          'UTC+25:00',
          'Not_A_Timezone',
        ),
        (badTz) => {
          expect(isValidIanaTimezone(badTz)).toBe(false);
          expect(() =>
            parseOnceRunAt('2027-06-01T12:00:00Z', badTz),
          ).toThrow(InvalidRoutineScheduleError);
        },
      ),
      { seed: 5203, numRuns: 20 },
    );
  });

  it('keeps truncateWebhookPayloadUtf8 within maxBytes without splitting multibyte UTF-8 characters', async () => {
    const arbUnicodePiece = fc.constantFrom('a', 'é', '中', '界', '🚀', '\n');
    const arbPayload = fc
      .array(arbUnicodePiece, { minLength: 0, maxLength: 160 })
      .map((parts) => parts.join(''));

    await fc.assert(
      fc.property(
        arbPayload,
        fc.integer({ min: 0, max: 256 }),
        (text, maxBytes) => {
          const raw = Buffer.from(text, 'utf8');
          const res = truncateWebhookPayloadUtf8(raw, maxBytes);

          expect(res.originalBytes).toBe(raw.byteLength);
          expect(res.keptBytes).toBeLessThanOrEqual(maxBytes);
          expect(Buffer.byteLength(res.text, 'utf8')).toBe(res.keptBytes);
          expect(res.truncated).toBe(raw.byteLength > maxBytes);
          expect(res.text.includes('\uFFFD')).toBe(false);
          if (!res.truncated) {
            expect(res.text).toBe(text);
          }
        },
      ),
      FC_OPTS,
    );
  });
});
