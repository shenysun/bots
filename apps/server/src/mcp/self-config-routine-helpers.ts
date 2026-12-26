import {
  ModelTierSchema,
  RoutineScheduleKindSchema,
  RoutineTargetTypeSchema,
  RoutineTriggerKindSchema,
  RunBudgetMaxSpendUsdSchema,
  RunBudgetMaxStepsSchema,
  type RoutineScheduleTrigger,
  type RoutineTarget,
} from '@bots/protocol';
import { z } from 'zod';
import {
  computeInitialNextRunAt,
  InvalidRoutineScheduleError,
  isValidIanaTimezone,
  resolveRoutineWebhookUrl,
} from '../routines/index.js';
import type {
  SelfConfigToolContext,
  SelfConfigToolResult,
} from './self-config-mcp.js';

export const ListRoutinesShape = {
  targetType: RoutineTargetTypeSchema.optional(),
  targetId: z.string().trim().min(1).max(64).optional(),
};

export const CreateRoutineShape = {
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(16_000),
  targetType: RoutineTargetTypeSchema.optional(),
  targetId: z.string().trim().min(1).max(64).optional(),
  mentionBotIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  triggerKind: RoutineTriggerKindSchema,
  scheduleKind: RoutineScheduleKindSchema.optional(),
  cron: z.string().trim().min(1).max(128).optional(),
  runAt: z.string().trim().min(1).max(64).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  modelTier: ModelTierSchema.nullable().optional(),
  maxSteps: RunBudgetMaxStepsSchema.nullable().optional(),
  maxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
  enabled: z.boolean().optional(),
};

export const UpdateRoutineShape = {
  routineId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(16_000).optional(),
  targetType: RoutineTargetTypeSchema.optional(),
  targetId: z.string().trim().min(1).max(64).optional(),
  mentionBotIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  triggerKind: RoutineTriggerKindSchema.optional(),
  scheduleKind: RoutineScheduleKindSchema.optional(),
  cron: z.string().trim().min(1).max(128).optional(),
  runAt: z.string().trim().min(1).max(64).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  modelTier: ModelTierSchema.nullable().optional(),
  maxSteps: RunBudgetMaxStepsSchema.nullable().optional(),
  maxSpendUsd: RunBudgetMaxSpendUsdSchema.nullable().optional(),
  enabled: z.boolean().optional(),
};

export const ToggleRoutineShape = {
  routineId: z.string().trim().min(1).max(64),
  enabled: z.boolean(),
};

export const RotateRoutineWebhookTokenShape = {
  routineId: z.string().trim().min(1).max(64),
};

export const DeleteRoutineShape = {
  routineId: z.string().trim().min(1).max(64),
  userConfirmed: z.literal(true),
};

export const ListRoutinesSchema = z.object(ListRoutinesShape);
export const CreateRoutineSchema = z.object(CreateRoutineShape);
export const UpdateRoutineSchema = z
  .object(UpdateRoutineShape)
  .refine(
    (v) =>
      v.name !== undefined ||
      v.prompt !== undefined ||
      v.targetType !== undefined ||
      v.targetId !== undefined ||
      v.mentionBotIds !== undefined ||
      v.triggerKind !== undefined ||
      v.scheduleKind !== undefined ||
      v.cron !== undefined ||
      v.runAt !== undefined ||
      v.timezone !== undefined ||
      v.modelTier !== undefined ||
      v.maxSteps !== undefined ||
      v.maxSpendUsd !== undefined ||
      v.enabled !== undefined,
    { message: 'At least one field must be provided to update_routine' },
  );
export const ToggleRoutineSchema = z.object(ToggleRoutineShape);
export const RotateRoutineWebhookTokenSchema = z.object(
  RotateRoutineWebhookTokenShape,
);
export const DeleteRoutineSchema = z.object(DeleteRoutineShape);

export function effectiveTimezoneOf(ctx: SelfConfigToolContext): string {
  if (ctx.clientTimezone && isValidIanaTimezone(ctx.clientTimezone)) {
    return ctx.clientTimezone.trim();
  }
  return 'UTC';
}

export function routineNowOf(ctx: SelfConfigToolContext): Date {
  return new Date(
    ctx.routineRuntime?.nowMs ? ctx.routineRuntime.nowMs() : Date.now(),
  );
}

export function routineWebhookUrlOf(
  ctx: SelfConfigToolContext,
  routineId: string,
): string {
  return resolveRoutineWebhookUrl(routineId, ctx.routineRuntime);
}

export type RoutineTargetResolution =
  | { readonly ok: true; readonly target: RoutineTarget }
  | { readonly ok: false; readonly result: SelfConfigToolResult };

export async function resolveAndValidateRoutineTarget(
  ctx: SelfConfigToolContext,
  input: {
    readonly targetType?: 'bot' | 'group';
    readonly targetId?: string;
    readonly mentionBotIds?: string[];
  },
  fallback?: RoutineTarget,
): Promise<RoutineTargetResolution> {
  const defaultType = fallback?.type ?? (ctx.currentGroupId ? 'group' : 'bot');
  const targetType = input.targetType ?? defaultType;

  let targetId = input.targetId;
  if (!targetId) {
    if (fallback && targetType === fallback.type) {
      targetId = fallback.id;
    } else if (targetType === 'group') {
      targetId = ctx.currentGroupId;
    } else {
      targetId = ctx.currentBotId;
    }
  }
  if (!targetId) {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'targetId is required when targeting a Group from a 1v1 Thread.',
      },
    };
  }

  if (targetType === 'bot') {
    if (input.mentionBotIds && input.mentionBotIds.length > 0) {
      return {
        ok: false,
        result: {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'mentionBotIds is only supported when targeting a Group.',
        },
      };
    }
    const bot = await ctx.repository.findBotByIdForUser(targetId, ctx.userId);
    if (!bot) {
      return {
        ok: false,
        result: {
          ok: false,
          code: 'TARGET_NOT_FOUND',
          message: `Target Bot not found: ${targetId}`,
        },
      };
    }
    return { ok: true, target: { type: 'bot', id: bot.id } };
  }

  const group = await ctx.repository.findGroupByIdForUser(targetId, ctx.userId);
  if (!group) {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'TARGET_NOT_FOUND',
        message: `Target Group not found: ${targetId}`,
      },
    };
  }

  const mentionBotIds =
    input.mentionBotIds !== undefined
      ? [...new Set(input.mentionBotIds)]
      : fallback?.type === 'group' && fallback.id === group.id
        ? fallback.mentionBotIds
        : undefined;
  if (mentionBotIds && mentionBotIds.length > 0) {
    const memberSet = new Set(group.memberBotIds);
    const invalid = mentionBotIds.filter((id) => !memberSet.has(id));
    if (invalid.length > 0) {
      return {
        ok: false,
        result: {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: `mentionBotIds must be members of Group "${group.name}": ${invalid.join(', ')}`,
        },
      };
    }
  }

  return {
    ok: true,
    target: {
      type: 'group',
      id: group.id,
      ...(mentionBotIds && mentionBotIds.length > 0 ? { mentionBotIds } : {}),
    },
  };
}

export function buildScheduleTriggerAndNextRun(
  input: {
    readonly scheduleKind?: 'cron' | 'once';
    readonly cron?: string;
    readonly runAt?: string;
    readonly timezone?: string;
  },
  enabled: boolean,
  defaultTimezone: string,
  now: Date,
): { readonly trigger: RoutineScheduleTrigger; readonly nextRunAt: Date | null } {
  const scheduleKind =
    input.scheduleKind ?? (input.runAt && !input.cron ? 'once' : 'cron');
  const timezone = input.timezone?.trim() || defaultTimezone;

  if (scheduleKind === 'cron') {
    const cron = input.cron?.trim();
    if (!cron) {
      throw new InvalidRoutineScheduleError(
        'Cron expression is required for recurring schedule triggers',
      );
    }
    const trigger: RoutineScheduleTrigger = {
      kind: 'schedule',
      scheduleKind: 'cron',
      cron,
      timezone,
    };
    const computedNextRunAt = computeInitialNextRunAt(trigger, now);
    return { trigger, nextRunAt: enabled ? computedNextRunAt : null };
  }

  const runAt = input.runAt?.trim();
  if (!runAt) {
    throw new InvalidRoutineScheduleError(
      'runAt ISO timestamp is required for one-shot schedule triggers',
    );
  }
  const rawTrigger: RoutineScheduleTrigger = {
    kind: 'schedule',
    scheduleKind: 'once',
    runAt,
    timezone,
  };
  const computedNextRunAt = computeInitialNextRunAt(rawTrigger, now);
  return {
    trigger: {
      kind: 'schedule',
      scheduleKind: 'once',
      runAt: computedNextRunAt.toISOString(),
      timezone,
    },
    nextRunAt: enabled ? computedNextRunAt : null,
  };
}
