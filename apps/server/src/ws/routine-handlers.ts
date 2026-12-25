import {
  RoutinesDeleteParamsSchema,
  RoutinesListParamsSchema,
  RoutinesRotateWebhookTokenParamsSchema,
  RoutinesRunNowParamsSchema,
  RoutinesToggleParamsSchema,
  RoutinesWriteGuardSetParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import { toRoutineDto } from '../repositories/routine-types.js';
import type { BotsRepository } from '../repositories/types.js';
import {
  broadcastUserRoutines,
  rotateRoutineWebhookTokenOperation,
  toggleRoutineOperation,
  type RoutineRuntimeConfig,
  type RoutineScheduler,
} from '../routines/index.js';
import type { WsConnectionRegistry } from './connection.js';

export interface RoutineHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly routineScheduler?: RoutineScheduler;
  readonly routineRuntime?: RoutineRuntimeConfig;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

function nowOf(ctx: RoutineHandlerContext): Date {
  return new Date(
    ctx.routineRuntime?.nowMs ? ctx.routineRuntime.nowMs() : Date.now(),
  );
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
  const [records, guardEnabled] = await Promise.all([
    ctx.repository.listRoutinesByUserId(ctx.conn.userId),
    ctx.repository.getRoutineWriteGuardEnabled(ctx.conn.userId),
  ]);
  const routines = records.map((record) =>
    toRoutineDto(record, ctx.routineRuntime?.buildWebhookUrlForId),
  );
  ctx.reply.ok({
    routines,
    routineWriteGuardEnabled: guardEnabled ?? true,
  });
}

export async function handleRoutinesWriteGuardSet(
  ctx: RoutineHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    RoutinesWriteGuardSetParamsSchema,
    'Invalid routines.writeGuard.set params',
  );
  if (!params) {
    return;
  }
  const updated = await ctx.repository.setRoutineWriteGuardEnabled(
    ctx.conn.userId,
    params.enabled,
  );
  if (updated === null) {
    ctx.reply.error('NOT_FOUND', 'User not found');
    return;
  }
  ctx.registry.broadcastToUser(
    ctx.conn.userId,
    'routines.writeGuard.updated',
    { enabled: updated },
  );
  ctx.reply.ok({ enabled: updated });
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
  const result = await toggleRoutineOperation(
    {
      repository: ctx.repository,
      registry: ctx.registry,
      runtime: ctx.routineRuntime,
    },
    {
      userId: ctx.conn.userId,
      routineId: params.routineId,
      enabled: params.enabled,
    },
  );
  if (!result.ok) {
    if (result.reason === 'not_found') {
      ctx.reply.error('NOT_FOUND', 'Routine not found');
    } else if (result.reason === 'limit_exceeded') {
      ctx.reply.error('CONFLICT', result.message);
    } else {
      ctx.reply.error('VALIDATION_ERROR', result.message);
    }
    return;
  }
  ctx.reply.ok({ routine: result.routine });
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
  const result = await rotateRoutineWebhookTokenOperation(
    {
      repository: ctx.repository,
      registry: ctx.registry,
      runtime: ctx.routineRuntime,
    },
    { userId: ctx.conn.userId, routineId: params.routineId },
  );
  if (!result.ok) {
    if (result.reason === 'not_found') {
      ctx.reply.error('NOT_FOUND', 'Routine not found');
    } else {
      ctx.reply.error('VALIDATION_ERROR', result.message);
    }
    return;
  }
  ctx.reply.ok({
    routine: result.routine,
    webhookToken: result.webhookToken,
    webhookUrl: result.webhookUrl,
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
    ctx.routineRuntime?.buildWebhookUrlForId,
  );
  ctx.reply.ok({ deleted: true as const, routineId: params.routineId });
}
