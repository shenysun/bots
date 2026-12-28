import { z } from 'zod';
import {
  DestructiveActionPreviewSchema,
  ExecutionApprovalCategorySchema,
  TaintSourceSchema,
} from './domain.js';
import { RoutineTargetTypeSchema } from './routines.js';

export const AttentionItemSchema = z.object({
  kind: z.literal('execution_approval'),
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  machineId: z.string().min(1),
  machineLabel: z.string().min(1),
  toolName: z.string().min(1),
  category: ExecutionApprovalCategorySchema,
  summary: z.string(),
  expiresAt: z.string(),
  createdAt: z.string(),
  taintSource: TaintSourceSchema.optional(),
  secretNames: z.array(z.string().min(1)).optional(),
  destructivePreview: DestructiveActionPreviewSchema.optional(),
});
export type AttentionItem = z.infer<typeof AttentionItemSchema>;

export const ActivityTriggerKindSchema = z.enum([
  'schedule',
  'webhook',
  'manual',
]);
export type ActivityTriggerKind = z.infer<typeof ActivityTriggerKindSchema>;

export const ActivityItemStatusSchema = z.enum([
  'running',
  'succeeded',
  'failed',
  'skipped_busy',
  'rate_limited',
  'missed',
  'aborted',
  'target_missing',
  'budget_stopped',
]);
export type ActivityItemStatus = z.infer<typeof ActivityItemStatusSchema>;

export const ActivityItemSchema = z.object({
  id: z.string().min(1),
  routineId: z.string().min(1),
  routineName: z.string().min(1).max(120),
  triggerKind: ActivityTriggerKindSchema,
  status: ActivityItemStatusSchema,
  chatRunId: z.string().min(1).nullable(),
  targetType: RoutineTargetTypeSchema.nullable(),
  targetId: z.string().min(1).nullable(),
  summary: z.string().nullable(),
  errorMessage: z.string().nullable(),
  triggeredAt: z.string(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type ActivityItem = z.infer<typeof ActivityItemSchema>;

const HttpsEndpointSchema = z
  .string()
  .url()
  .max(2048)
  .refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Push endpoint must use HTTPS');

export const PushCapabilitySchema = z.object({
  configured: z.boolean(),
  vapidPublicKey: z.string().min(1).nullable(),
  subscribed: z.boolean().optional(),
  subscriptionCount: z.number().int().nonnegative().optional(),
});
export type PushCapability = z.infer<typeof PushCapabilitySchema>;

export const PushSubscriptionKeysSchema = z.object({
  p256dh: z.string().min(1).max(512),
  auth: z.string().min(1).max(512),
});
export type PushSubscriptionKeys = z.infer<typeof PushSubscriptionKeysSchema>;

export const PushSubscriptionInputSchema = z.object({
  endpoint: HttpsEndpointSchema,
  keys: PushSubscriptionKeysSchema,
  deviceLabel: z.string().trim().min(1).max(120).optional(),
});
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInputSchema>;

// WS RPC Params & Results
export const AttentionListParamsSchema = z.object({}).optional();
export const AttentionListResultSchema = z.object({
  items: z.array(AttentionItemSchema),
});

export const ActivityListParamsSchema = z
  .object({
    limit: z.number().int().min(1).max(200).optional(),
    status: ActivityItemStatusSchema.optional(),
  })
  .optional();
export const ActivityListResultSchema = z.object({
  items: z.array(ActivityItemSchema),
});

export const PushStatusParamsSchema = z.object({}).optional();
export const PushStatusResultSchema = PushCapabilitySchema;

export const PushSubscribeParamsSchema = PushSubscriptionInputSchema;
export const PushSubscribeResultSchema = z.object({
  subscribed: z.literal(true),
  subscriptionId: z.string().min(1),
  capability: PushCapabilitySchema,
});

export const PushUnsubscribeParamsSchema = z.object({
  endpoint: HttpsEndpointSchema,
});
export const PushUnsubscribeResultSchema = z.object({
  removed: z.boolean(),
  capability: PushCapabilitySchema,
});

// WS Event Payloads
export const AttentionUpdatedPayloadSchema = z.object({
  items: z.array(AttentionItemSchema),
});
export type AttentionUpdatedPayload = z.infer<
  typeof AttentionUpdatedPayloadSchema
>;

export const ActivityUpdatedPayloadSchema = z.object({
  item: ActivityItemSchema,
});
export type ActivityUpdatedPayload = z.infer<
  typeof ActivityUpdatedPayloadSchema
>;

export interface ActivityWsMethodMap {
  'attention.list': {
    params: Record<string, never>;
    result: z.infer<typeof AttentionListResultSchema>;
  };
  'activity.list': {
    params: z.infer<typeof ActivityListParamsSchema>;
    result: z.infer<typeof ActivityListResultSchema>;
  };
  'push.status': {
    params: Record<string, never>;
    result: z.infer<typeof PushStatusResultSchema>;
  };
  'push.subscribe': {
    params: z.infer<typeof PushSubscribeParamsSchema>;
    result: z.infer<typeof PushSubscribeResultSchema>;
  };
  'push.unsubscribe': {
    params: z.infer<typeof PushUnsubscribeParamsSchema>;
    result: z.infer<typeof PushUnsubscribeResultSchema>;
  };
}

export interface ActivityWsEventMap {
  'attention.updated': AttentionUpdatedPayload;
  'activity.updated': ActivityUpdatedPayload;
}
