import { z } from 'zod';
import { RoutineTargetTypeSchema } from './routines.js';

export const DIGEST_DELIVERY_TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DigestDeliveryTimeSchema = z
  .string()
  .regex(
    DIGEST_DELIVERY_TIME_REGEX,
    'Expected HH:MM in 24-hour format (00:00..23:59)',
  );

export const DigestTimezoneSchema = z.string().trim().min(1).max(100);

export const DigestLookbackHoursSchema = z.number().int().min(1).max(72);

export const DIGEST_SETTINGS_DEFAULTS = {
  enabled: false,
  deliveryTimeLocal: '08:00',
  timezone: 'UTC',
  lookbackHours: 24,
  skipIfEmpty: true,
  channelBindingId: null,
  nextDeliveryAt: null,
  lastDeliveredAt: null,
  lastError: null,
} as const;

export const RoutineDigestCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skippedBusy: z.number().int().nonnegative(),
  rateLimited: z.number().int().nonnegative(),
  missed: z.number().int().nonnegative(),
  aborted: z.number().int().nonnegative(),
  targetMissing: z.number().int().nonnegative(),
  budgetStopped: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  openAttention: z.number().int().nonnegative(),
});
export type RoutineDigestCounts = z.infer<typeof RoutineDigestCountsSchema>;

export const RoutineDigestHighlightSchema = z.object({
  runId: z.string().min(1),
  routineId: z.string().min(1),
  routineName: z.string().min(1).max(120),
  targetType: RoutineTargetTypeSchema.nullable(),
  targetId: z.string().min(1).nullable(),
  chatRunId: z.string().min(1).nullable(),
  summary: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type RoutineDigestHighlight = z.infer<
  typeof RoutineDigestHighlightSchema
>;

export const RoutineDigestFailureStatusSchema = z.enum([
  'failed',
  'skipped_busy',
  'rate_limited',
  'missed',
  'aborted',
  'target_missing',
  'budget_stopped',
]);
export type RoutineDigestFailureStatus = z.infer<
  typeof RoutineDigestFailureStatusSchema
>;

export const RoutineDigestFailureSchema = z.object({
  runId: z.string().min(1),
  routineId: z.string().min(1),
  routineName: z.string().min(1).max(120),
  status: RoutineDigestFailureStatusSchema,
  targetType: RoutineTargetTypeSchema.nullable(),
  targetId: z.string().min(1).nullable(),
  chatRunId: z.string().min(1).nullable(),
  errorMessage: z.string().nullable(),
  triggeredAt: z.string(),
});
export type RoutineDigestFailure = z.infer<typeof RoutineDigestFailureSchema>;

export const RoutineDigestDtoSchema = z.object({
  windowStart: z.string(),
  windowEnd: z.string(),
  windowHours: DigestLookbackHoursSchema,
  generatedAt: z.string(),
  counts: RoutineDigestCountsSchema,
  highlights: z.array(RoutineDigestHighlightSchema),
  failures: z.array(RoutineDigestFailureSchema),
  truncated: z.boolean(),
});
export type RoutineDigestDto = z.infer<typeof RoutineDigestDtoSchema>;

export const DigestSettingsDtoSchema = z.object({
  enabled: z.boolean(),
  schedulerEnabled: z.boolean(),
  deliveryTimeLocal: DigestDeliveryTimeSchema,
  timezone: DigestTimezoneSchema,
  lookbackHours: DigestLookbackHoursSchema,
  skipIfEmpty: z.boolean(),
  channelBindingId: z.string().min(1).nullable(),
  nextDeliveryAt: z.string().nullable(),
  lastDeliveredAt: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type DigestSettingsDto = z.infer<typeof DigestSettingsDtoSchema>;

// WS RPC Params & Results
export const ActivityDigestParamsSchema = z
  .object({
    windowHours: DigestLookbackHoursSchema.optional(),
  })
  .optional();
export type ActivityDigestParams = z.infer<typeof ActivityDigestParamsSchema>;
export const ActivityDigestResultSchema = RoutineDigestDtoSchema;

export const DigestSettingsGetParamsSchema = z.object({}).optional();
export const DigestSettingsGetResultSchema = DigestSettingsDtoSchema;

export const DigestSettingsUpdateParamsSchema = z.object({
  enabled: z.boolean().optional(),
  deliveryTimeLocal: DigestDeliveryTimeSchema.optional(),
  timezone: DigestTimezoneSchema.optional(),
  lookbackHours: DigestLookbackHoursSchema.optional(),
  skipIfEmpty: z.boolean().optional(),
  channelBindingId: z.string().trim().min(1).nullable().optional(),
});
export type DigestSettingsUpdateParams = z.infer<
  typeof DigestSettingsUpdateParamsSchema
>;
export const DigestSettingsUpdateResultSchema = DigestSettingsDtoSchema;

export const DigestSendNowParamsSchema = z
  .object({
    windowHours: DigestLookbackHoursSchema.optional(),
  })
  .optional();
export type DigestSendNowParams = z.infer<typeof DigestSendNowParamsSchema>;

export const DigestSendNowResultSchema = z.discriminatedUnion('delivered', [
  z.object({
    delivered: z.literal(true),
    deliveredAt: z.string(),
    digest: RoutineDigestDtoSchema,
    settings: DigestSettingsDtoSchema,
  }),
  z.object({
    delivered: z.literal(false),
    error: z.string().min(1),
    digest: RoutineDigestDtoSchema,
    settings: DigestSettingsDtoSchema,
  }),
]);
export type DigestSendNowResult = z.infer<typeof DigestSendNowResultSchema>;

// WS Event Payloads
export const DigestSettingsUpdatedPayloadSchema = z.object({
  settings: DigestSettingsDtoSchema,
});
export type DigestSettingsUpdatedPayload = z.infer<
  typeof DigestSettingsUpdatedPayloadSchema
>;

export interface DigestWsMethodMap {
  'activity.digest': {
    params: ActivityDigestParams;
    result: RoutineDigestDto;
  };
  'digest.settings.get': {
    params: Record<string, never>;
    result: DigestSettingsDto;
  };
  'digest.settings.update': {
    params: DigestSettingsUpdateParams;
    result: DigestSettingsDto;
  };
  'digest.sendNow': {
    params: DigestSendNowParams;
    result: DigestSendNowResult;
  };
}

export interface DigestWsEventMap {
  'digest.settings.updated': DigestSettingsUpdatedPayload;
}
