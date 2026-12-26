import { describe, expect, it } from 'vitest';
import {
  ActivityDigestParamsSchema,
  ActivityDigestResultSchema,
  DIGEST_SETTINGS_DEFAULTS,
  DigestSendNowParamsSchema,
  DigestSendNowResultSchema,
  DigestSettingsDtoSchema,
  DigestSettingsGetParamsSchema,
  DigestSettingsGetResultSchema,
  DigestSettingsUpdatedPayloadSchema,
  DigestSettingsUpdateParamsSchema,
  DigestSettingsUpdateResultSchema,
  RoutineDigestCountsSchema,
  RoutineDigestDtoSchema,
  RoutineDigestFailureSchema,
  RoutineDigestHighlightSchema,
  type WsEventMap,
  type WsMethodMap,
} from '../src/index.js';

const NOW = '2026-12-25T08:00:00.000Z';
const WINDOW_START = '2026-12-24T08:00:00.000Z';

describe('Routine Digest protocol schemas', () => {
  it('round-trips RoutineDigestDtoSchema and rejects malformed digest payloads', () => {
    const counts = {
      total: 9,
      succeeded: 4,
      failed: 1,
      skippedBusy: 1,
      rateLimited: 0,
      missed: 1,
      aborted: 0,
      targetMissing: 0,
      budgetStopped: 1,
      running: 1,
      openAttention: 2,
    };
    const highlight = {
      runId: 'rr-1',
      routineId: 'routine-1',
      routineName: 'Overnight Summary',
      targetType: 'bot' as const,
      targetId: 'bot-1',
      chatRunId: 'chat-run-1',
      summary: 'Synced 12 PRs and flagged 1 blocker.',
      finishedAt: NOW,
      durationMs: 4200,
    };
    const failure = {
      runId: 'rr-2',
      routineId: 'routine-2',
      routineName: 'Nightly Backup',
      status: 'failed' as const,
      targetType: 'group' as const,
      targetId: 'group-1',
      chatRunId: null,
      errorMessage: 'Connection refused',
      triggeredAt: WINDOW_START,
    };
    const digest = {
      windowStart: WINDOW_START,
      windowEnd: NOW,
      windowHours: 24,
      generatedAt: NOW,
      counts,
      highlights: [highlight],
      failures: [failure],
      truncated: false,
    };

    expect(RoutineDigestCountsSchema.parse(counts)).toEqual(counts);
    expect(RoutineDigestHighlightSchema.parse(highlight)).toEqual(highlight);
    expect(
      RoutineDigestHighlightSchema.parse({
        ...highlight,
        targetType: null,
        targetId: null,
        chatRunId: null,
        summary: null,
        finishedAt: null,
        durationMs: null,
      }).summary,
    ).toBeNull();
    expect(RoutineDigestFailureSchema.parse(failure)).toEqual(failure);
    expect(RoutineDigestDtoSchema.parse(digest)).toEqual(digest);

    // Reject negative counts
    expect(
      RoutineDigestCountsSchema.safeParse({ ...counts, openAttention: -1 })
        .success,
    ).toBe(false);
    expect(
      RoutineDigestCountsSchema.safeParse({ ...counts, succeeded: 1.5 })
        .success,
    ).toBe(false);

    // Reject non-failure statuses in failures list
    expect(
      RoutineDigestFailureSchema.safeParse({ ...failure, status: 'succeeded' })
        .success,
    ).toBe(false);
    expect(
      RoutineDigestFailureSchema.safeParse({ ...failure, status: 'running' })
        .success,
    ).toBe(false);

    // Accept all 7 non-succeeded, non-running failure statuses
    for (const status of [
      'failed',
      'skipped_busy',
      'rate_limited',
      'missed',
      'aborted',
      'target_missing',
      'budget_stopped',
    ] as const) {
      expect(
        RoutineDigestFailureSchema.parse({ ...failure, status }).status,
      ).toBe(status);
    }

    // Reject out-of-range windowHours
    expect(
      RoutineDigestDtoSchema.safeParse({ ...digest, windowHours: 0 }).success,
    ).toBe(false);
    expect(
      RoutineDigestDtoSchema.safeParse({ ...digest, windowHours: 73 }).success,
    ).toBe(false);
    expect(
      RoutineDigestDtoSchema.safeParse({ ...digest, windowHours: 12.5 })
        .success,
    ).toBe(false);
  });

  it('round-trips DigestSettingsDtoSchema, exports frozen defaults, and validates HH:MM and lookbackHours', () => {
    expect(DIGEST_SETTINGS_DEFAULTS).toEqual({
      enabled: false,
      deliveryTimeLocal: '08:00',
      timezone: 'UTC',
      lookbackHours: 24,
      skipIfEmpty: true,
      channelBindingId: null,
      nextDeliveryAt: null,
      lastDeliveredAt: null,
      lastError: null,
    });

    const settings = {
      ...DIGEST_SETTINGS_DEFAULTS,
      schedulerEnabled: true,
    };
    expect(DigestSettingsDtoSchema.parse(settings)).toEqual(settings);

    const activeSettings = {
      enabled: true,
      schedulerEnabled: true,
      deliveryTimeLocal: '23:59',
      timezone: 'Asia/Shanghai',
      lookbackHours: 72,
      skipIfEmpty: false,
      channelBindingId: 'binding-dm-1',
      nextDeliveryAt: NOW,
      lastDeliveredAt: WINDOW_START,
      lastError: 'Telegram rate limit',
    };
    expect(DigestSettingsDtoSchema.parse(activeSettings)).toEqual(
      activeSettings,
    );

    // Valid HH:MM boundaries
    for (const validTime of ['00:00', '08:00', '09:30', '19:05', '23:59']) {
      expect(
        DigestSettingsDtoSchema.parse({
          ...settings,
          deliveryTimeLocal: validTime,
        }).deliveryTimeLocal,
      ).toBe(validTime);
    }

    // Invalid HH:MM formats
    for (const badTime of [
      '24:00',
      '25:10',
      '8:00',
      '08:60',
      '08:5',
      '08:00:00',
      ' 08:00',
      '08:00 ',
      'ab:cd',
      '',
    ]) {
      expect(
        DigestSettingsDtoSchema.safeParse({
          ...settings,
          deliveryTimeLocal: badTime,
        }).success,
      ).toBe(false);
    }

    // lookbackHours bounds 1..72
    expect(
      DigestSettingsDtoSchema.parse({ ...settings, lookbackHours: 1 })
        .lookbackHours,
    ).toBe(1);
    expect(
      DigestSettingsDtoSchema.parse({ ...settings, lookbackHours: 72 })
        .lookbackHours,
    ).toBe(72);
    expect(
      DigestSettingsDtoSchema.safeParse({ ...settings, lookbackHours: 0 })
        .success,
    ).toBe(false);
    expect(
      DigestSettingsDtoSchema.safeParse({ ...settings, lookbackHours: 73 })
        .success,
    ).toBe(false);
    expect(
      DigestSettingsDtoSchema.safeParse({ ...settings, lookbackHours: 24.5 })
        .success,
    ).toBe(false);

    // Reject empty timezone or empty channelBindingId string
    expect(
      DigestSettingsDtoSchema.safeParse({ ...settings, timezone: '   ' })
        .success,
    ).toBe(false);
    expect(
      DigestSettingsDtoSchema.safeParse({ ...settings, channelBindingId: '' })
        .success,
    ).toBe(false);
  });

  it('validates digest WS RPC params/results, discriminated sendNow result, and event payloads', () => {
    const digest = {
      windowStart: WINDOW_START,
      windowEnd: NOW,
      windowHours: 24,
      generatedAt: NOW,
      counts: {
        total: 0,
        succeeded: 0,
        failed: 0,
        skippedBusy: 0,
        rateLimited: 0,
        missed: 0,
        aborted: 0,
        targetMissing: 0,
        budgetStopped: 0,
        running: 0,
        openAttention: 0,
      },
      highlights: [],
      failures: [],
      truncated: false,
    };
    const settings = {
      ...DIGEST_SETTINGS_DEFAULTS,
      schedulerEnabled: true,
    };

    // activity.digest
    expect(ActivityDigestParamsSchema.parse(undefined)).toBeUndefined();
    expect(ActivityDigestParamsSchema.parse({})).toEqual({});
    expect(ActivityDigestParamsSchema.parse({ windowHours: 12 })).toEqual({
      windowHours: 12,
    });
    expect(ActivityDigestParamsSchema.safeParse({ windowHours: 0 }).success).toBe(
      false,
    );
    expect(
      ActivityDigestParamsSchema.safeParse({ windowHours: 73 }).success,
    ).toBe(false);
    expect(ActivityDigestResultSchema.parse(digest)).toEqual(digest);

    // digest.settings.get
    expect(DigestSettingsGetParamsSchema.parse({})).toEqual({});
    expect(DigestSettingsGetParamsSchema.parse(undefined)).toBeUndefined();
    expect(DigestSettingsGetResultSchema.parse(settings)).toEqual(settings);

    // digest.settings.update
    expect(
      DigestSettingsUpdateParamsSchema.parse({
        enabled: true,
        deliveryTimeLocal: '07:30',
        timezone: 'America/New_York',
        lookbackHours: 12,
        skipIfEmpty: false,
        channelBindingId: 'binding-1',
      }),
    ).toEqual({
      enabled: true,
      deliveryTimeLocal: '07:30',
      timezone: 'America/New_York',
      lookbackHours: 12,
      skipIfEmpty: false,
      channelBindingId: 'binding-1',
    });
    expect(
      DigestSettingsUpdateParamsSchema.parse({ channelBindingId: null }),
    ).toEqual({ channelBindingId: null });
    expect(
      DigestSettingsUpdateParamsSchema.safeParse({
        deliveryTimeLocal: '24:00',
      }).success,
    ).toBe(false);
    expect(
      DigestSettingsUpdateParamsSchema.safeParse({ lookbackHours: 0 }).success,
    ).toBe(false);
    expect(
      DigestSettingsUpdateParamsSchema.safeParse({ lookbackHours: 73 }).success,
    ).toBe(false);
    expect(
      DigestSettingsUpdateParamsSchema.safeParse({ channelBindingId: '   ' })
        .success,
    ).toBe(false);
    expect(DigestSettingsUpdateResultSchema.parse(settings)).toEqual(settings);

    // digest.sendNow
    expect(DigestSendNowParamsSchema.parse(undefined)).toBeUndefined();
    expect(DigestSendNowParamsSchema.parse({ windowHours: 72 })).toEqual({
      windowHours: 72,
    });
    expect(DigestSendNowParamsSchema.safeParse({ windowHours: 0 }).success).toBe(
      false,
    );
    expect(
      DigestSendNowParamsSchema.safeParse({ windowHours: 73 }).success,
    ).toBe(false);

    const deliveredOk = {
      delivered: true as const,
      deliveredAt: NOW,
      digest,
      settings,
    };
    const deliveredErr = {
      delivered: false as const,
      error: 'Channel disabled',
      digest,
      settings,
    };
    expect(DigestSendNowResultSchema.parse(deliveredOk)).toEqual(deliveredOk);
    expect(DigestSendNowResultSchema.parse(deliveredErr)).toEqual(deliveredErr);

    // Reject malformed sendNow union branches
    expect(
      DigestSendNowResultSchema.safeParse({
        delivered: true,
        digest,
        settings,
      }).success,
    ).toBe(false);
    expect(
      DigestSendNowResultSchema.safeParse({
        delivered: false,
        error: '',
        digest,
        settings,
      }).success,
    ).toBe(false);

    // digest.settings.updated event
    expect(DigestSettingsUpdatedPayloadSchema.parse({ settings })).toEqual({
      settings,
    });
    expect(DigestSettingsUpdatedPayloadSchema.safeParse({}).success).toBe(false);
  });

  it('exposes digest RPC methods and WS event on WsMethodMap and WsEventMap', () => {
    type DigestMethods = Pick<
      WsMethodMap,
      | 'activity.digest'
      | 'digest.settings.get'
      | 'digest.settings.update'
      | 'digest.sendNow'
    >;
    const methodKeys: Array<keyof DigestMethods> = [
      'activity.digest',
      'digest.settings.get',
      'digest.settings.update',
      'digest.sendNow',
    ];
    expect(methodKeys).toHaveLength(4);

    type DigestEvents = Pick<WsEventMap, 'digest.settings.updated'>;
    const eventKeys: Array<keyof DigestEvents> = ['digest.settings.updated'];
    expect(eventKeys).toHaveLength(1);
  });
});
