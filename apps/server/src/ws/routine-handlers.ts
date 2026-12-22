import {
  RoutinesDeleteParamsSchema,
  RoutinesListParamsSchema,
  RoutinesRotateWebhookTokenParamsSchema,
  RoutinesRunNowParamsSchema,
  RoutinesToggleParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import {
  ActiveRoutineLimitExceededError,
  toRoutineDto,
} from '../repositories/routine-types.js';
import type { BotsRepository } from '../repositories/types.js';
import {
  broadcastUserRoutines,
  buildWebhookUrl,
  computeInitialNextRunAt,
  generateWebhookToken,
  InvalidRoutineScheduleError,
  type RoutineScheduler,
  type WebhookUrlBuilder,
} from '../routines/index.js';
import type { WsConnectionRegistry } from './connection.js';

export interface RoutineHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly routineScheduler?: RoutineScheduler;
  readonly buildRoutineWebhookUrl?: WebhookUrlBuilder;
  readonly routineNowMs?: () => number;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

function nowOf(ctx: RoutineHandlerContext): Date {
  return new Date(ctx.routineNowMs ? ctx.routineNowMs() : Date.now());
}

export async function handleRoutinesList(
  ctx: RoutineHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    RoutinesListParamsSchema,
    'Invalid routines.list params',
  );
  if (params === null) {
    return;
  }
  const records = await ctx.repository.listRoutinesByUserId(ctx.conn.userId);
  const routines = records.map((record) =>
    toRoutineDto(record, ctx.buildRoutineWebhookUrl),
  );
  ctx.reply.ok({ routines });
}

export async function handleRoutinesToggle(
  ctx: RoutineHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    RoutinesToggleParamsSchema,
    'Invalid routines.toggle params',
  );
  if (!params) {
    return;
  }
  const existing = await ctx.repository.findRoutineByIdForUser(
    params.routineId,
    ctx.conn.userId,
  );
  if (!existing) {
    ctx.reply.error('NOT_FOUND', 'Routine not found');
    return;
  }

  const now = nowOf(ctx);
  let nextRunAt: Date | null = null;
  if (params.enabled && existing.trigger.kind === 'schedule') {
    try {
      nextRunAt = computeInitialNextRunAt(existing.trigger, now);
    } catch (err) {
      if (err instanceof InvalidRoutineScheduleError) {
        ctx.reply.error('VALIDATION_ERROR', err.message);
        return;
      }
      throw err;
    }
  }

  try {
    const updated = await ctx.repository.updateRoutine(
      existing.id,
      ctx.conn.userId,
      {
        enabled: params.enabled,
        nextRunAt,
        ...(params.enabled ? { consecutiveFailures: 0, lastError: null } : {}),
        now,
      },
    );
    if (!updated) {
      ctx.reply.error('NOT_FOUND', 'Routine not found');
      return;
    }
    await broadcastUserRoutines(
      ctx.repository,
      ctx.registry,
      ctx.conn.userId,
      ctx.buildRoutineWebhookUrl,
    );
    ctx.reply.ok({
      routine: toRoutineDto(updated, ctx.buildRoutineWebhookUrl),
    });
  } catch (err) {
    if (err instanceof ActiveRoutineLimitExceededError) {
      ctx.reply.error('CONFLICT', err.message);
      return;
    }
    throw err;
  }
}

export async function handleRoutinesRunNow(
  ctx: RoutineHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    RoutinesRunNowParamsSchema,
    'Invalid routines.runNow params',
  );
  if (!params) {
    return;
  }
  if (!ctx.routineScheduler) {
    ctx.reply.error('INTERNAL_ERROR', 'Routine scheduler is not available');
    return;
  }
  const existing = await ctx.repository.findRoutineByIdForUser(
    params.routineId,
    ctx.conn.userId,
  );
  if (!existing) {
    ctx.reply.error('NOT_FOUND', 'Routine not found');
    return;
  }

  void ctx.routineScheduler.enqueueDispatch(existing, {
    triggerKind: existing.trigger.kind,
    manual: true,
  });
  ctx.reply.ok({ accepted: true as const, routineId: existing.id });
}

export async function handleRoutinesRotateWebhookToken(
  ctx: RoutineHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    RoutinesRotateWebhookTokenParamsSchema,
    'Invalid routines.rotateWebhookToken params',
  );
  if (!params) {
    return;
  }
  const existing = await ctx.repository.findRoutineByIdForUser(
    params.routineId,
    ctx.conn.userId,
  );
  if (!existing) {
    ctx.reply.error('NOT_FOUND', 'Routine not found');
    return;
  }
  if (existing.trigger.kind !== 'webhook') {
    ctx.reply.error(
      'VALIDATION_ERROR',
      'Only webhook routines have a webhook token to rotate',
    );
    return;
  }

  const generated = generateWebhookToken();
  const rotated = await ctx.repository.rotateRoutineWebhookToken(
    existing.id,
    ctx.conn.userId,
    {
      tokenHash: generated.tokenHash,
      tokenPrefix: generated.tokenPrefix,
      now: nowOf(ctx),
    },
  );
  if (!rotated) {
    ctx.reply.error('NOT_FOUND', 'Routine not found');
    return;
  }
  await broadcastUserRoutines(
    ctx.repository,
    ctx.registry,
    ctx.conn.userId,
    ctx.buildRoutineWebhookUrl,
  );
  const webhookUrl = ctx.buildRoutineWebhookUrl
    ? ctx.buildRoutineWebhookUrl(rotated.id)
    : buildWebhookUrl(rotated.id);
  ctx.reply.ok({
    routine: toRoutineDto(rotated, ctx.buildRoutineWebhookUrl),
    webhookToken: generated.token,
    webhookUrl,
  });
}

export async function handleRoutinesDelete(
  ctx: RoutineHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    RoutinesDeleteParamsSchema,
    'Invalid routines.delete params',
  );
  if (!params) {
    return;
  }
  const deleted = await ctx.repository.deleteRoutine(
    params.routineId,
    ctx.conn.userId,
    nowOf(ctx),
  );
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Routine not found');
    return;
  }
  await broadcastUserRoutines(
    ctx.repository,
    ctx.registry,
    ctx.conn.userId,
    ctx.buildRoutineWebhookUrl,
  );
  ctx.reply.ok({ deleted: true as const, routineId: params.routineId });
}
