import { describe, expect, it } from 'vitest';
import {
  computeInitialNextRunAt,
  evaluateDueSchedule,
  InvalidRoutineScheduleError,
  isValidIanaTimezone,
  parseOnceRunAt,
  validateCronExpression,
} from '../src/routines/schedule.js';
import {
  buildWebhookUrl,
  generateWebhookToken,
  hashWebhookToken,
  verifyWebhookToken,
} from '../src/routines/webhook-token.js';

describe('Routine schedule calculator (croner + IANA timezone)', () => {
  it('validates IANA timezones accurately', () => {
    expect(isValidIanaTimezone('UTC')).toBe(true);
    expect(isValidIanaTimezone('Asia/Shanghai')).toBe(true);
    expect(isValidIanaTimezone('America/New_York')).toBe(true);
    expect(isValidIanaTimezone('Mars/Olympus_Mons')).toBe(false);
    expect(isValidIanaTimezone('')).toBe(false);
  });

  it('rejects recurring cron schedules with interval under 5 minutes', () => {
    const now = new Date('2026-12-22T08:00:00.000Z');
    for (const cron of [
      '* * * * *',
      '*/2 * * * *',
      '*/4 * * * *',
      '0,3 * * * *',
      '0,4,15 * * * *',
      '*/30 * * * * *',
    ]) {
      const result = validateCronExpression(cron, 'UTC', now);
      expect(result.ok, `expected "${cron}" to be rejected`).toBe(false);
    }
  });

  it('accepts >= 5-minute cron schedules and computes nextRunAt in IANA timezone', () => {
    const now = new Date('2026-12-22T00:30:00.000Z'); // 08:30 Asia/Shanghai
    const res5m = validateCronExpression('*/5 * * * *', 'UTC', now);
    expect(res5m.ok).toBe(true);
    if (res5m.ok) {
      expect(res5m.nextRunAt.toISOString()).toBe('2026-12-22T00:35:00.000Z');
    }

    // 09:00 Asia/Shanghai is 01:00 UTC
    const shanghai = validateCronExpression('0 9 * * *', 'Asia/Shanghai', now);
    expect(shanghai.ok).toBe(true);
    if (shanghai.ok) {
      expect(shanghai.nextRunAt.toISOString()).toBe('2026-12-22T01:00:00.000Z');
    }

    // 09:00 America/New_York in winter (EST = UTC-5) is 14:00 UTC
    const nyWinter = validateCronExpression('0 9 * * *', 'America/New_York', now);
    expect(nyWinter.ok).toBe(true);
    if (nyWinter.ok) {
      expect(nyWinter.nextRunAt.toISOString()).toBe('2026-12-22T14:00:00.000Z');
    }

    // 09:00 America/New_York in summer (EDT = UTC-4) is 13:00 UTC
    const summerNow = new Date('2026-07-15T12:00:00.000Z');
    const nySummer = validateCronExpression(
      '0 9 * * *',
      'America/New_York',
      summerNow,
    );
    expect(nySummer.ok).toBe(true);
    if (nySummer.ok) {
      expect(nySummer.nextRunAt.toISOString()).toBe('2026-07-15T13:00:00.000Z');
    }
  });

  it('rejects invalid cron expressions and invalid timezones', () => {
    expect(validateCronExpression('not-a-cron', 'UTC').ok).toBe(false);
    expect(validateCronExpression('0 9 * * *', 'Invalid/Zone').ok).toBe(false);
  });

  it('computes initial nextRunAt for cron and once triggers', () => {
    const now = new Date('2026-12-22T08:00:00.000Z');
    const cronNext = computeInitialNextRunAt(
      {
        kind: 'schedule',
        scheduleKind: 'cron',
        cron: '*/15 * * * *',
        timezone: 'UTC',
      },
      now,
    );
    expect(cronNext.toISOString()).toBe('2026-12-22T08:15:00.000Z');

    const onceNext = computeInitialNextRunAt(
      {
        kind: 'schedule',
        scheduleKind: 'once',
        runAt: '2026-12-22T09:30:00.000Z',
        timezone: 'UTC',
      },
      now,
    );
    expect(onceNext.toISOString()).toBe('2026-12-22T09:30:00.000Z');

    // Offset-free ISO timestamps are interpreted in trigger.timezone, not OS local TZ
    expect(
      parseOnceRunAt('2026-12-22T09:00:00', 'Asia/Shanghai').toISOString(),
    ).toBe('2026-12-22T01:00:00.000Z');
    expect(
      parseOnceRunAt('2026-12-22T09:00:00', 'America/New_York').toISOString(),
    ).toBe('2026-12-22T14:00:00.000Z');
    expect(
      parseOnceRunAt('2026-07-15T09:00:00', 'America/New_York').toISOString(),
    ).toBe('2026-07-15T13:00:00.000Z');
    expect(
      parseOnceRunAt('2026-12-22T09:00:00+02:00', 'Asia/Shanghai').toISOString(),
    ).toBe('2026-12-22T07:00:00.000Z');
    expect(
      parseOnceRunAt('2026-12-22T09:00:00.250Z', 'Asia/Shanghai').toISOString(),
    ).toBe('2026-12-22T09:00:00.250Z');

    // Past or equal once runAt must be rejected
    expect(() =>
      computeInitialNextRunAt(
        {
          kind: 'schedule',
          scheduleKind: 'once',
          runAt: '2026-12-22T08:00:00.000Z',
          timezone: 'UTC',
        },
        now,
      ),
    ).toThrow(InvalidRoutineScheduleError);
    expect(() =>
      computeInitialNextRunAt(
        {
          kind: 'schedule',
          scheduleKind: 'once',
          runAt: '2026-12-22T15:30:00',
          timezone: 'Asia/Shanghai', // 07:30Z < 08:00Z
        },
        now,
      ),
    ).toThrow(InvalidRoutineScheduleError);
  });

  it('evaluates recurring schedules: runs on time, skips missed offline runs', () => {
    const trigger = {
      kind: 'schedule' as const,
      scheduleKind: 'cron' as const,
      cron: '*/15 * * * *',
      timezone: 'UTC',
    };

    // On time (10s after 08:00) -> run and advance to 08:15
    const onTime = evaluateDueSchedule(
      trigger,
      new Date('2026-12-22T08:00:00.000Z'),
      new Date('2026-12-22T08:00:10.000Z'),
    );
    expect(onTime).toEqual({
      action: 'run',
      nextRunAt: new Date('2026-12-22T08:15:00.000Z'),
    });

    // Server was offline from 07:55 to 09:05 -> skip missed slots, advance to 09:15
    const missedOffline = evaluateDueSchedule(
      trigger,
      new Date('2026-12-22T08:00:00.000Z'),
      new Date('2026-12-22T09:05:00.000Z'),
    );
    expect(missedOffline).toEqual({
      action: 'skip_recurring',
      nextRunAt: new Date('2026-12-22T09:15:00.000Z'),
    });
  });

  it('evaluates once schedules: runs within 10m grace window, marks missed after 10m', () => {
    const trigger = {
      kind: 'schedule' as const,
      scheduleKind: 'once' as const,
      runAt: '2026-12-22T08:00:00.000Z',
      timezone: 'UTC',
    };

    const withinGrace = evaluateDueSchedule(
      trigger,
      new Date('2026-12-22T08:00:00.000Z'),
      new Date('2026-12-22T08:09:59.000Z'),
    );
    expect(withinGrace).toEqual({ action: 'run', nextRunAt: null });

    const exactBoundary = evaluateDueSchedule(
      trigger,
      new Date('2026-12-22T08:00:00.000Z'),
      new Date('2026-12-22T08:10:00.000Z'),
    );
    expect(exactBoundary).toEqual({ action: 'run', nextRunAt: null });

    const pastGrace = evaluateDueSchedule(
      trigger,
      new Date('2026-12-22T08:00:00.000Z'),
      new Date('2026-12-22T08:10:01.000Z'),
    );
    expect(pastGrace).toEqual({ action: 'missed_once' });
  });
});

describe('Webhook token helpers', () => {
  it('generates SHA-256 hashed tokens and verifies in constant time', () => {
    const generated = generateWebhookToken();
    expect(generated.token.startsWith('rtk_')).toBe(true);
    expect(generated.tokenHash).toBe(hashWebhookToken(generated.token));
    expect(generated.tokenHash).toHaveLength(64);
    expect(generated.tokenPrefix.length).toBeGreaterThanOrEqual(8);
    expect(generated.tokenPrefix.length).toBeLessThanOrEqual(16);
    expect(generated.token.startsWith(generated.tokenPrefix)).toBe(true);

    expect(verifyWebhookToken(generated.token, generated.tokenHash)).toBe(true);
    expect(verifyWebhookToken(`${generated.token}x`, generated.tokenHash)).toBe(
      false,
    );
    expect(verifyWebhookToken('', generated.tokenHash)).toBe(false);
  });

  it('builds public webhook URLs from PUBLIC_BASE_URL or fallback port', () => {
    expect(
      buildWebhookUrl('rt-123', {
        publicBaseUrl: 'https://bots.example.com/',
        fallbackPort: 3001,
      }),
    ).toBe('https://bots.example.com/api/webhooks/routines/rt-123');
    expect(buildWebhookUrl('rt-123', { fallbackPort: 4100 })).toBe(
      'http://127.0.0.1:4100/api/webhooks/routines/rt-123',
    );
  });
});
