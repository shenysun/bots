import type { ActivityItem, ActivityItemStatus, AttentionItem } from '@bots/protocol';
import { RoutineDigestDtoSchema } from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import {
  computeNextDigestDeliveryAt,
  DIGEST_GRACE_WINDOW_MS,
  evaluateDueDigest,
  InvalidDigestScheduleError,
  isValidDigestDeliveryTime,
  validateDigestSchedule,
} from '../src/routines/digest-schedule.js';
import {
  buildRoutineDigest,
  formatRoutineDigestText,
  MAX_DIGEST_FAILURES,
  MAX_DIGEST_HIGHLIGHTS,
} from '../src/routines/routine-digest.js';
import { MAX_ROUTINE_RUN_HISTORY_PER_USER } from '../src/repositories/routine-types.js';

function makeRun(
  index: number,
  overrides: Partial<ActivityItem> & { status: ActivityItemStatus },
): ActivityItem {
  const triggeredAt = new Date(
    Date.UTC(2026, 2, 8, 0, 0, 0) + index * 60_000,
  ).toISOString();
  const finishedAt =
    overrides.status === 'running'
      ? null
      : new Date(
          Date.UTC(2026, 2, 8, 0, 0, 15) + index * 60_000,
        ).toISOString();
  return {
    id: `run-${String(index).padStart(3, '0')}`,
    routineId: `rt-${index}`,
    routineName: `Routine ${index}`,
    triggerKind: 'schedule',
    chatRunId: `chat-${index}`,
    targetType: 'bot',
    targetId: `bot-${index}`,
    summary: overrides.status === 'succeeded' ? `Output summary ${index}` : null,
    errorMessage:
      overrides.status !== 'succeeded' && overrides.status !== 'running'
        ? `Error detail ${index}`
        : null,
    triggeredAt,
    finishedAt,
    durationMs: overrides.status === 'running' ? null : 15_000,
    ...overrides,
  };
}

function makeAttention(index: number, overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    kind: 'execution_approval',
    approvalId: `appr-${index}`,
    sessionId: `sess-${index}`,
    runId: `chat-run-${index}`,
    machineId: `mac-${index}`,
    machineLabel: `MacBook ${index}`,
    toolName: 'shell',
    category: 'shell',
    summary: `rm -rf /tmp/cache-${index}`,
    createdAt: new Date(Date.UTC(2026, 2, 8, 7, index, 0)).toISOString(),
    expiresAt: new Date(Date.UTC(2026, 2, 8, 7, index + 5, 0)).toISOString(),
    ...overrides,
  };
}

describe('buildRoutineDigest', () => {
  const window = {
    windowStart: new Date('2026-03-07T08:00:00.000Z'),
    windowEnd: new Date('2026-03-08T08:00:00.000Z'),
    windowHours: 24,
  };

  it('computes exact counts across all statuses and maps highlights/failures without mutating input', () => {
    const runs: ActivityItem[] = [
      makeRun(1, { status: 'succeeded', summary: 'Checked inbox: 3 urgent emails' }),
      makeRun(2, { status: 'failed', errorMessage: 'Upstream 502' }),
      makeRun(3, { status: 'skipped_busy', errorMessage: 'Thread busy' }),
      makeRun(4, { status: 'rate_limited', errorMessage: 'Hourly quota reached' }),
      makeRun(5, { status: 'missed', errorMessage: 'Missed grace window' }),
      makeRun(6, { status: 'aborted', errorMessage: 'Server stopping' }),
      makeRun(7, { status: 'target_missing', errorMessage: 'Bot deleted' }),
      makeRun(8, { status: 'running' }),
      makeRun(9, { status: 'succeeded', summary: 'Daily backup complete' }),
      makeRun(10, {
        status: 'budget_stopped',
        errorMessage: 'Spend cap reached ($1.00)',
      }),
    ];
    const originalOrder = runs.map((r) => r.id);

    const digest = buildRoutineDigest(runs, 3, window);

    // Input array was not mutated
    expect(runs.map((r) => r.id)).toEqual(originalOrder);

    expect(digest.windowStart).toBe('2026-03-07T08:00:00.000Z');
    expect(digest.windowEnd).toBe('2026-03-08T08:00:00.000Z');
    expect(digest.windowHours).toBe(24);
    expect(digest.generatedAt).toBe('2026-03-08T08:00:00.000Z');
    expect(digest.truncated).toBe(false);

    expect(digest.counts).toEqual({
      total: 10,
      succeeded: 2,
      failed: 1,
      skippedBusy: 1,
      rateLimited: 1,
      missed: 1,
      aborted: 1,
      targetMissing: 1,
      budgetStopped: 1,
      running: 1,
      openAttention: 3,
    });

    // Highlights are most recent succeeded runs first
    expect(digest.highlights.map((h) => h.runId)).toEqual(['run-009', 'run-001']);
    expect(digest.highlights[0]).toEqual({
      runId: 'run-009',
      routineId: 'rt-9',
      routineName: 'Routine 9',
      targetType: 'bot',
      targetId: 'bot-9',
      chatRunId: 'chat-9',
      summary: 'Daily backup complete',
      finishedAt: runs[8]!.finishedAt,
      durationMs: 15_000,
    });

    // Failures include every non-succeeded, non-running status, most recent first
    expect(digest.failures.map((f) => f.runId)).toEqual([
      'run-010',
      'run-007',
      'run-006',
      'run-005',
      'run-004',
      'run-003',
      'run-002',
    ]);
    expect(digest.failures[0]!.status).toBe('budget_stopped');
    expect(digest.failures[1]!.status).toBe('target_missing');
    expect(digest.failures[6]!.status).toBe('failed');

    const digestText = formatRoutineDigestText(digest, [], { timezone: 'UTC' });
    expect(digestText).toContain('1 budget-stopped');
    expect(digestText).toContain('Routine 10 [budget_stopped]: Spend cap reached ($1.00)');
  });

  it('caps highlights and failures at 20 most recent items while preserving exact counts', () => {
    const runs: ActivityItem[] = [];
    for (let i = 1; i <= 25; i += 1) {
      runs.push(makeRun(i, { status: 'succeeded' }));
    }
    for (let i = 26; i <= 52; i += 1) {
      runs.push(makeRun(i, { status: 'failed' }));
    }

    const digest = buildRoutineDigest(runs, 0, window);

    expect(digest.counts.total).toBe(52);
    expect(digest.counts.succeeded).toBe(25);
    expect(digest.counts.failed).toBe(27);
    expect(digest.highlights).toHaveLength(MAX_DIGEST_HIGHLIGHTS);
    expect(MAX_DIGEST_HIGHLIGHTS).toBe(20);
    expect(digest.highlights[0]!.runId).toBe('run-025');
    expect(digest.highlights[19]!.runId).toBe('run-006');

    expect(digest.failures).toHaveLength(MAX_DIGEST_FAILURES);
    expect(MAX_DIGEST_FAILURES).toBe(20);
    expect(digest.failures[0]!.runId).toBe('run-052');
    expect(digest.failures[19]!.runId).toBe('run-033');
    expect(digest.truncated).toBe(false);
  });

  it('sets truncated=true when window rows reach MAX_ROUTINE_RUN_HISTORY_PER_USER (200)', () => {
    const belowCap = Array.from(
      { length: MAX_ROUTINE_RUN_HISTORY_PER_USER - 1 },
      (_, i) => makeRun(i + 1, { status: 'succeeded' }),
    );
    expect(buildRoutineDigest(belowCap, 0, window).truncated).toBe(false);

    const atCap = Array.from(
      { length: MAX_ROUTINE_RUN_HISTORY_PER_USER },
      (_, i) => makeRun(i + 1, { status: 'succeeded' }),
    );
    expect(buildRoutineDigest(atCap, 0, window).truncated).toBe(true);
  });
});

describe('formatRoutineDigestText', () => {
  const window = {
    windowStart: new Date('2026-03-07T00:00:00.000Z'),
    windowEnd: new Date('2026-03-08T00:00:00.000Z'),
    windowHours: 24,
  };

  it('formats a quiet/empty digest with window header, timezone, and optional publicBaseUrl', () => {
    const digest = buildRoutineDigest([], 0, window);
    const text = formatRoutineDigestText(digest, [], {
      timezone: 'Asia/Shanghai',
      publicBaseUrl: 'https://bots.example.com/',
    });

    expect(text).toContain('24h');
    expect(text).toContain('Asia/Shanghai');
    expect(text).toContain('2026-03-07 08:00');
    expect(text).toContain('2026-03-08 08:00');
    expect(text).toContain('No routine runs');
    expect(text).toContain('https://bots.example.com');
  });

  it('formats status summary, attention inbox, failures, highlights, and enforces item caps', () => {
    const runs: ActivityItem[] = [];
    for (let i = 1; i <= 8; i += 1) {
      runs.push(
        makeRun(i, {
          status: 'succeeded',
          routineName: `Sync ${i}`,
          summary: `Synced ${i} records\nwith   extra   spaces`,
        }),
      );
    }
    for (let i = 9; i <= 15; i += 1) {
      runs.push(
        makeRun(i, {
          status: 'failed',
          routineName: `Alert ${i}`,
          errorMessage: `HTTP 500 on endpoint ${i}`,
        }),
      );
    }
    const attention = Array.from({ length: 7 }, (_, i) => makeAttention(i + 1));
    const digest = buildRoutineDigest(runs, attention.length, window);

    const text = formatRoutineDigestText(digest, attention, {
      timezone: 'UTC',
      publicBaseUrl: 'https://bots.example.com',
      maxFailures: 3,
      maxHighlights: 3,
      maxAttention: 2,
    });

    expect(text).toContain('UTC');
    expect(text).toContain('15 runs');
    expect(text).toContain('8 succeeded');
    expect(text).toContain('7 failed');
    expect(text).toContain('7 pending attention');

    // Attention capped at 2 with overflow notice
    expect(text).toContain('MacBook 1');
    expect(text).toContain('MacBook 2');
    expect(text).not.toContain('MacBook 3');
    expect(text).toContain('5 more');

    // Failures capped at 3 (most recent first: 15, 14, 13) with overflow notice
    expect(text).toContain('Alert 15');
    expect(text).toContain('Alert 13');
    expect(text).not.toContain('Alert 12');
    expect(text).toContain('4 more');

    // Highlights capped at 3 (most recent first: 8, 7, 6) with collapsed whitespace
    expect(text).toContain('Sync 8: Synced 8 records with extra spaces');
    expect(text).toContain('Sync 6');
    expect(text).not.toContain('Sync 5');
    expect(text).toContain('5 more');

    expect(text).toContain('https://bots.example.com');
  });

  it('produces a valid RoutineDigestDto schema payload and falls back to UTC on invalid timezone', () => {
    const digest = buildRoutineDigest(
      [makeRun(1, { status: 'succeeded', summary: 'All good' })],
      1,
      window,
    );
    expect(RoutineDigestDtoSchema.parse(digest)).toEqual(digest);

    const text = formatRoutineDigestText(digest, [], {
      timezone: 'Mars/Olympus_Mons',
    });
    expect(text).toContain('UTC');
    expect(text).toContain('2026-03-07 00:00');
  });
});

describe('digest-schedule (IANA timezone, DST, and 30-minute grace window)', () => {
  it('validates HH:MM delivery times and IANA timezones', () => {
    expect(isValidDigestDeliveryTime('00:00')).toBe(true);
    expect(isValidDigestDeliveryTime('08:30')).toBe(true);
    expect(isValidDigestDeliveryTime('23:59')).toBe(true);
    expect(isValidDigestDeliveryTime('8:00')).toBe(false);
    expect(isValidDigestDeliveryTime('24:00')).toBe(false);
    expect(isValidDigestDeliveryTime('12:60')).toBe(false);
    expect(isValidDigestDeliveryTime('08:00:00')).toBe(false);
    expect(isValidDigestDeliveryTime('')).toBe(false);

    const now = new Date('2026-03-07T00:00:00.000Z');
    expect(validateDigestSchedule('08:00', 'Asia/Shanghai', now).ok).toBe(true);
    expect(validateDigestSchedule('25:00', 'UTC', now).ok).toBe(false);
    expect(validateDigestSchedule('08:00', 'Mars/Olympus_Mons', now).ok).toBe(
      false,
    );

    expect(() =>
      computeNextDigestDeliveryAt('99:00', 'UTC', now),
    ).toThrow(InvalidDigestScheduleError);
    expect(() =>
      computeNextDigestDeliveryAt('08:00', 'Invalid/Zone', now),
    ).toThrow(InvalidDigestScheduleError);
  });

  it('computes next delivery time across IANA timezones and advances strictly past exact boundary', () => {
    // 00:30 UTC == 08:30 Asia/Shanghai -> next 09:00 Asia/Shanghai is 01:00 UTC same day
    const now = new Date('2026-12-22T00:30:00.000Z');
    expect(
      computeNextDigestDeliveryAt('09:00', 'Asia/Shanghai', now).toISOString(),
    ).toBe('2026-12-22T01:00:00.000Z');

    // Exact boundary 08:00:00.000Z advances to next day 08:00:00.000Z
    expect(
      computeNextDigestDeliveryAt(
        '08:00',
        'UTC',
        new Date('2026-03-08T08:00:00.000Z'),
      ).toISOString(),
    ).toBe('2026-03-09T08:00:00.000Z');
  });

  it('handles DST spring-forward and fall-back transitions accurately', () => {
    // America/New_York spring-forward: 2026-03-08 clocks jump 01:59 EST -> 03:00 EDT
    // Saturday 09:00 EST (14:00Z) -> Sunday 08:00 EDT (12:00Z, 22h later; 23h after Sat 08:00 EST)
    const beforeSpring = new Date('2026-03-07T14:00:00.000Z');
    expect(
      computeNextDigestDeliveryAt(
        '08:00',
        'America/New_York',
        beforeSpring,
      ).toISOString(),
    ).toBe('2026-03-08T12:00:00.000Z');

    // Nonexistent local time 02:30 on spring-forward day resolves forward to 03:00 EDT (07:00Z),
    // and the following day returns to 02:30 EDT (06:30Z).
    const springGapNext = computeNextDigestDeliveryAt(
      '02:30',
      'America/New_York',
      new Date('2026-03-07T10:00:00.000Z'),
    );
    expect(springGapNext.toISOString()).toBe('2026-03-08T07:00:00.000Z');
    expect(
      computeNextDigestDeliveryAt(
        '02:30',
        'America/New_York',
        springGapNext,
      ).toISOString(),
    ).toBe('2026-03-09T06:30:00.000Z');

    // America/New_York fall-back: 2026-11-01 clocks fall back 01:59 EDT -> 01:00 EST
    // Saturday 09:00 EDT (13:00Z) -> Sunday 08:00 EST (13:00Z; 25h after Sat 08:00 EDT)
    const beforeFall = new Date('2026-10-31T13:00:00.000Z');
    expect(
      computeNextDigestDeliveryAt(
        '08:00',
        'America/New_York',
        beforeFall,
      ).toISOString(),
    ).toBe('2026-11-01T13:00:00.000Z');

    // Ambiguous repeated local time 01:30 on fall-back day fires once at 01:30 EDT (05:30Z),
    // and then advances to next day 01:30 EST (06:30Z) without double-delivering.
    const fallFirst = computeNextDigestDeliveryAt(
      '01:30',
      'America/New_York',
      new Date('2026-11-01T04:00:00.000Z'),
    );
    expect(fallFirst.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(
      computeNextDigestDeliveryAt(
        '01:30',
        'America/New_York',
        new Date('2026-11-01T05:31:00.000Z'),
      ).toISOString(),
    ).toBe('2026-11-02T06:30:00.000Z');
  });

  it('enforces the 30-minute offline grace window and advances to the next future daily slot', () => {
    expect(DIGEST_GRACE_WINDOW_MS).toBe(30 * 60 * 1000);
    const scheduledAt = new Date('2026-03-08T08:00:00.000Z');

    // On time (0ms late) -> deliver, advance to next day
    expect(
      evaluateDueDigest('08:00', 'UTC', scheduledAt, scheduledAt),
    ).toEqual({
      action: 'deliver',
      nextDeliveryAt: new Date('2026-03-09T08:00:00.000Z'),
    });

    // 29m59s late -> deliver
    expect(
      evaluateDueDigest(
        '08:00',
        'UTC',
        scheduledAt,
        new Date('2026-03-08T08:29:59.000Z'),
      ),
    ).toEqual({
      action: 'deliver',
      nextDeliveryAt: new Date('2026-03-09T08:00:00.000Z'),
    });

    // Exact 30m00s boundary -> deliver
    expect(
      evaluateDueDigest(
        '08:00',
        'UTC',
        scheduledAt,
        new Date('2026-03-08T08:30:00.000Z'),
      ),
    ).toEqual({
      action: 'deliver',
      nextDeliveryAt: new Date('2026-03-09T08:00:00.000Z'),
    });

    // 30m01s late -> skip_missed, advance to next day
    expect(
      evaluateDueDigest(
        '08:00',
        'UTC',
        scheduledAt,
        new Date('2026-03-08T08:30:01.000Z'),
      ),
    ).toEqual({
      action: 'skip_missed',
      nextDeliveryAt: new Date('2026-03-09T08:00:00.000Z'),
    });

    // Multi-day offline outage -> skip_missed, advance directly to next future slot
    expect(
      evaluateDueDigest(
        '08:00',
        'UTC',
        scheduledAt,
        new Date('2026-03-11T10:15:00.000Z'),
      ),
    ).toEqual({
      action: 'skip_missed',
      nextDeliveryAt: new Date('2026-03-12T08:00:00.000Z'),
    });
  });
});
