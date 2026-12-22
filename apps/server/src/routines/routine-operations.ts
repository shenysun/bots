import type { RoutineDto } from '@bots/protocol';
import {
  ActiveRoutineLimitExceededError,
  toRoutineDto,
} from '../repositories/routine-types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  broadcastUserRoutines,
  type RoutineRuntimeConfig,
} from './routine-broadcast.js';
import {
  computeInitialNextRunAt,
  InvalidRoutineScheduleError,
} from './schedule.js';
import { buildWebhookUrl, generateWebhookToken } from './webhook-token.js';

export interface RoutineOperationDeps {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly runtime?: RoutineRuntimeConfig;
}

export type ToggleRoutineResult =
  | { readonly ok: true; readonly routine: RoutineDto }
  | { readonly ok: false; readonly reason: 'not_found' }
  | {
      readonly ok: false;
      readonly reason: 'validation_error' | 'limit_exceeded';
      readonly message: string;
    };

export type RotateWebhookTokenResult =
  | {
      readonly ok: true;
      readonly routine: RoutineDto;
      readonly webhookToken: string;
      readonly webhookUrl: string;
    }
  | { readonly ok: false; readonly reason: 'not_found' }
  | {
      readonly ok: false;
      readonly reason: 'validation_error';
      readonly message: string;
    };

function nowFrom(runtime?: RoutineRuntimeConfig): Date {
  return new Date(runtime?.nowMs ? runtime.nowMs() : Date.now());
}

export function resolveRoutineWebhookUrl(
  routineId: string,
  runtime?: RoutineRuntimeConfig,
): string {
  return runtime?.buildWebhookUrlForId
    ? runtime.buildWebhookUrlForId(routineId)
    : buildWebhookUrl(routineId);
}

/**
 * Shared Routine toggle flow used by both WS `routines.toggle` and
 * Self-Configuration MCP `toggle_routine`. Persists state before broadcasting.
 */
export async function toggleRoutineOperation(
  deps: RoutineOperationDeps,
  input: { readonly userId: string; readonly routineId: string; readonly enabled: boolean },
): Promise<ToggleRoutineResult> {
  const existing = await deps.repository.findRoutineByIdForUser(
    input.routineId,
    input.userId,
  );
  if (!existing) {
    return { ok: false, reason: 'not_found' };
  }

  const now = nowFrom(deps.runtime);
  let nextRunAt: Date | null = null;
  if (input.enabled && existing.trigger.kind === 'schedule') {
    try {
      nextRunAt = computeInitialNextRunAt(existing.trigger, now);
    } catch (err) {
      if (err instanceof InvalidRoutineScheduleError) {
        return { ok: false, reason: 'validation_error', message: err.message };
      }
      throw err;
    }
  }

  try {
    const updated = await deps.repository.updateRoutine(
      existing.id,
      input.userId,
      {
        enabled: input.enabled,
        nextRunAt,
        ...(input.enabled ? { consecutiveFailures: 0, lastError: null } : {}),
        now,
      },
    );
    if (!updated) {
      return { ok: false, reason: 'not_found' };
    }
    await broadcastUserRoutines(
      deps.repository,
      deps.registry,
      input.userId,
      deps.runtime?.buildWebhookUrlForId,
    );
    return {
      ok: true,
      routine: toRoutineDto(updated, deps.runtime?.buildWebhookUrlForId),
    };
  } catch (err) {
    if (err instanceof ActiveRoutineLimitExceededError) {
      return { ok: false, reason: 'limit_exceeded', message: err.message };
    }
    throw err;
  }
}

/**
 * Shared webhook token rotation flow used by both WS
 * `routines.rotateWebhookToken` and Self-Configuration MCP
 * `rotate_routine_webhook_token`. Persists state before broadcasting.
 */
export async function rotateRoutineWebhookTokenOperation(
  deps: RoutineOperationDeps,
  input: { readonly userId: string; readonly routineId: string },
): Promise<RotateWebhookTokenResult> {
  const existing = await deps.repository.findRoutineByIdForUser(
    input.routineId,
    input.userId,
  );
  if (!existing) {
    return { ok: false, reason: 'not_found' };
  }
  if (existing.trigger.kind !== 'webhook') {
    return {
      ok: false,
      reason: 'validation_error',
      message: 'Only webhook routines have a webhook token to rotate',
    };
  }

  const generated = generateWebhookToken();
  const rotated = await deps.repository.rotateRoutineWebhookToken(
    existing.id,
    input.userId,
    {
      tokenHash: generated.tokenHash,
      tokenPrefix: generated.tokenPrefix,
      now: nowFrom(deps.runtime),
    },
  );
  if (!rotated) {
    return { ok: false, reason: 'not_found' };
  }
  await broadcastUserRoutines(
    deps.repository,
    deps.registry,
    input.userId,
    deps.runtime?.buildWebhookUrlForId,
  );
  return {
    ok: true,
    routine: toRoutineDto(rotated, deps.runtime?.buildWebhookUrlForId),
    webhookToken: generated.token,
    webhookUrl: resolveRoutineWebhookUrl(rotated.id, deps.runtime),
  };
}
