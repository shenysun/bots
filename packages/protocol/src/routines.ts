import { z } from 'zod';
import {
  ChatMessageDtoSchema,
  ModelTierSchema,
  RoutineTriggerKindSchema,
  RoutineTriggerMetaSchema,
  RunBudgetMaxSpendUsdSchema,
  RunBudgetMaxStepsSchema,
  type RoutineTriggerKind,
  type RoutineTriggerMeta,
} from './domain.js';

export {
  RoutineTriggerKindSchema,
  RoutineTriggerMetaSchema,
  type RoutineTriggerKind,
  type RoutineTriggerMeta,
};

export const RoutineTargetTypeSchema = z.enum(['bot', 'group']);
export type RoutineTargetType = z.infer<typeof RoutineTargetTypeSchema>;

export const RoutineTargetSchema = z.object({
  type: RoutineTargetTypeSchema,
  id: z.string().trim().min(1),
  mentionBotIds: z.array(z.string().trim().min(1)).max(20).optional(),
});
export type RoutineTarget = z.infer<typeof RoutineTargetSchema>;

export const RoutineScheduleKindSchema = z.enum(['cron', 'once']);
export type RoutineScheduleKind = z.infer<typeof RoutineScheduleKindSchema>;

export const RoutineCronScheduleTriggerSchema = z.object({
  kind: z.literal('schedule'),
  scheduleKind: z.literal('cron'),
  cron: z.string().trim().min(1).max(128),
  timezone: z.string().trim().min(1).max(100),
});
export type RoutineCronScheduleTrigger = z.infer<
  typeof RoutineCronScheduleTriggerSchema
>;

export const RoutineOnceScheduleTriggerSchema = z.object({
  kind: z.literal('schedule'),
  scheduleKind: z.literal('once'),
  runAt: z.string().trim().min(1).max(64),
  timezone: z.string().trim().min(1).max(100),
});
export type RoutineOnceScheduleTrigger = z.infer<
  typeof RoutineOnceScheduleTriggerSchema
>;

export const RoutineScheduleTriggerSchema = z.discriminatedUnion(
  'scheduleKind',
  [RoutineCronScheduleTriggerSchema, RoutineOnceScheduleTriggerSchema],
);
export type RoutineScheduleTrigger = z.infer<
  typeof RoutineScheduleTriggerSchema
>;

export const RoutineWebhookTriggerSchema = z.object({
  kind: z.literal('webhook'),
  tokenPrefix: z.string().min(1).max(32),
  webhookUrl: z.string().min(1).max(2048).optional(),
});
export type RoutineWebhookTrigger = z.infer<typeof RoutineWebhookTriggerSchema>;

export const RoutineTriggerSchema = z.union([
  RoutineScheduleTriggerSchema,
  RoutineWebhookTriggerSchema,
]);
export type RoutineTrigger = z.infer<typeof RoutineTriggerSchema>;

export const RoutineLastRunStatusSchema = z.enum([
  'succeeded',
  'failed',
  'skipped_busy',
  'rate_limited',
  'missed',
  'budget_stopped',
]);
export type RoutineLastRunStatus = z.infer<typeof RoutineLastRunStatusSchema>;

export const RoutineDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1).max(120),
  prompt: z.string().min(1).max(16_000),
  target: RoutineTargetSchema,
  modelTier: ModelTierSchema.nullable().optional(),
  maxSteps: RunBudgetMaxStepsSchema.nullable().optional(),
  maxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
  trigger: RoutineTriggerSchema,
  enabled: z.boolean(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastRunStatus: RoutineLastRunStatusSchema.nullable(),
  lastError: z.string().nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RoutineDto = z.infer<typeof RoutineDtoSchema>;

// WS RPC Params & Results
export const RoutinesListParamsSchema = z.object({}).optional();
export const RoutinesListResultSchema = z.object({
  routines: z.array(RoutineDtoSchema),
  routineWriteGuardEnabled: z.boolean().optional(),
});

export const RoutinesWriteGuardSetParamsSchema = z.object({
  enabled: z.boolean(),
});
export const RoutinesWriteGuardSetResultSchema = z.object({
  enabled: z.boolean(),
});

export const RoutinesToggleParamsSchema = z.object({
  routineId: z.string().trim().min(1),
  enabled: z.boolean(),
});
export const RoutinesToggleResultSchema = z.object({
  routine: RoutineDtoSchema,
});

export const RoutinesRunNowParamsSchema = z.object({
  routineId: z.string().trim().min(1),
});
export const RoutinesRunNowResultSchema = z.object({
  accepted: z.literal(true),
  routineId: z.string().min(1),
  runId: z.string().min(1).optional(),
});

export const RoutinesRotateWebhookTokenParamsSchema = z.object({
  routineId: z.string().trim().min(1),
});
export const RoutinesRotateWebhookTokenResultSchema = z.object({
  routine: RoutineDtoSchema,
  webhookToken: z.string().min(1),
  webhookUrl: z.string().min(1),
});

export const RoutinesDeleteParamsSchema = z.object({
  routineId: z.string().trim().min(1),
});
export const RoutinesDeleteResultSchema = z.object({
  deleted: z.literal(true),
  routineId: z.string().min(1),
});

// WS Event Payloads
export const RoutinesUpdatedPayloadSchema = z.object({
  routines: z.array(RoutineDtoSchema),
});

export const RoutinesWriteGuardUpdatedPayloadSchema = z.object({
  enabled: z.boolean(),
});

export const RoutinesNoticePostedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  routineId: z.string().min(1),
  message: ChatMessageDtoSchema,
});
export type RoutinesNoticePostedPayload = z.infer<
  typeof RoutinesNoticePostedPayloadSchema
>;

export interface RoutinesWsMethodMap {
  'routines.list': {
    params: Record<string, never>;
    result: z.infer<typeof RoutinesListResultSchema>;
  };
  'routines.toggle': {
    params: z.infer<typeof RoutinesToggleParamsSchema>;
    result: z.infer<typeof RoutinesToggleResultSchema>;
  };
  'routines.runNow': {
    params: z.infer<typeof RoutinesRunNowParamsSchema>;
    result: z.infer<typeof RoutinesRunNowResultSchema>;
  };
  'routines.rotateWebhookToken': {
    params: z.infer<typeof RoutinesRotateWebhookTokenParamsSchema>;
    result: z.infer<typeof RoutinesRotateWebhookTokenResultSchema>;
  };
  'routines.delete': {
    params: z.infer<typeof RoutinesDeleteParamsSchema>;
    result: z.infer<typeof RoutinesDeleteResultSchema>;
  };
  'routines.writeGuard.set': {
    params: z.infer<typeof RoutinesWriteGuardSetParamsSchema>;
    result: z.infer<typeof RoutinesWriteGuardSetResultSchema>;
  };
}

export interface RoutinesWsEventMap {
  'routines.updated': z.infer<typeof RoutinesUpdatedPayloadSchema>;
  'routines.notice.posted': RoutinesNoticePostedPayload;
  'routines.writeGuard.updated': z.infer<
    typeof RoutinesWriteGuardUpdatedPayloadSchema
  >;
}
