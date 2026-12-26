import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { RoutineTarget, RoutineTrigger } from '@bots/protocol';
import {
  ActiveRoutineLimitExceededError,
  toRoutineDto,
  type RoutineRecord,
} from '../repositories/routine-types.js';
import {
  broadcastUserRoutines,
  computeInitialNextRunAt,
  generateWebhookToken,
  InvalidRoutineScheduleError,
  rotateRoutineWebhookTokenOperation,
  toggleRoutineOperation,
  type GeneratedWebhookToken,
} from '../routines/index.js';
import { formatModelTierSelectionWarning } from '../orchestrator/model-tiers.js';
import {
  guardRoutineBudgetUpdate,
  isRoutineBudgetCreateEscalated,
} from './self-config-budget-guard.js';
import type {
  SelfConfigToolContext,
  SelfConfigToolDispatcher,
  SelfConfigToolResult,
} from './self-config-mcp.js';
import {
  buildScheduleTriggerAndNextRun,
  CreateRoutineSchema,
  CreateRoutineShape,
  DeleteRoutineSchema,
  DeleteRoutineShape,
  effectiveTimezoneOf,
  ListRoutinesSchema,
  ListRoutinesShape,
  resolveAndValidateRoutineTarget,
  RotateRoutineWebhookTokenSchema,
  RotateRoutineWebhookTokenShape,
  routineNowOf,
  routineWebhookUrlOf,
  ToggleRoutineSchema,
  ToggleRoutineShape,
  UpdateRoutineSchema,
  UpdateRoutineShape,
} from './self-config-routine-helpers.js';

export {
  CreateRoutineShape,
  DeleteRoutineShape,
  ListRoutinesShape,
  RotateRoutineWebhookTokenShape,
  ToggleRoutineShape,
  UpdateRoutineShape,
};

export async function handleListRoutines(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = ListRoutinesSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const records = await ctx.repository.listRoutinesByUserId(ctx.userId);
  const filtered = records.filter((r) => {
    if (parsed.data.targetType && r.target.type !== parsed.data.targetType) {
      return false;
    }
    if (parsed.data.targetId && r.target.id !== parsed.data.targetId) {
      return false;
    }
    return true;
  });
  return {
    ok: true,
    code: 'ROUTINES_LISTED',
    message: `Found ${filtered.length} routine(s).`,
    data: {
      currentTarget: ctx.currentGroupId
        ? { type: 'group' as const, id: ctx.currentGroupId }
        : { type: 'bot' as const, id: ctx.currentBotId },
      defaultTimezone: effectiveTimezoneOf(ctx),
      routines: filtered.map((r) =>
        toRoutineDto(r, ctx.routineRuntime?.buildWebhookUrlForId),
      ),
    },
  };
}

export async function handleCreateRoutine(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = CreateRoutineSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }

  const targetRes = await resolveAndValidateRoutineTarget(ctx, parsed.data);
  if (!targetRes.ok) {
    return targetRes.result;
  }

  const enabled = parsed.data.enabled ?? true;
  const now = routineNowOf(ctx);
  let trigger: RoutineTrigger;
  let nextRunAt: Date | null = null;
  let generatedWebhook: GeneratedWebhookToken | null = null;

  try {
    if (parsed.data.triggerKind === 'schedule') {
      const built = buildScheduleTriggerAndNextRun(
        parsed.data,
        enabled,
        effectiveTimezoneOf(ctx),
        now,
      );
      trigger = built.trigger;
      nextRunAt = built.nextRunAt;
    } else {
      generatedWebhook = generateWebhookToken();
      trigger = {
        kind: 'webhook',
        tokenPrefix: generatedWebhook.tokenPrefix,
      };
    }
  } catch (err) {
    if (err instanceof InvalidRoutineScheduleError) {
      return { ok: false, code: 'VALIDATION_ERROR', message: err.message };
    }
    throw err;
  }

  if (
    ctx.guardRoutineWrite &&
    isRoutineBudgetCreateEscalated(parsed.data, ctx.runBudgetDefaults)
  ) {
    const blocked = await ctx.guardRoutineWrite('create_routine', parsed.data);
    if (blocked) return blocked;
  }

  let created: RoutineRecord;
  try {
    created = await ctx.repository.createRoutine({
      userId: ctx.userId,
      name: parsed.data.name,
      prompt: parsed.data.prompt,
      target: targetRes.target,
      ...(parsed.data.modelTier !== undefined
        ? { modelTier: parsed.data.modelTier }
        : {}),
      ...(parsed.data.maxSteps !== undefined ? { maxSteps: parsed.data.maxSteps } : {}),
      ...(parsed.data.maxSpendUsd !== undefined ? { maxSpendUsd: parsed.data.maxSpendUsd } : {}),
      trigger,
      webhookTokenHash: generatedWebhook?.tokenHash ?? null,
      enabled,
      nextRunAt,
      now,
    });
  } catch (err) {
    if (err instanceof ActiveRoutineLimitExceededError) {
      return {
        ok: false,
        code: 'ACTIVE_ROUTINE_LIMIT_EXCEEDED',
        message: err.message,
      };
    }
    throw err;
  }

  await broadcastUserRoutines(
    ctx.repository,
    ctx.registry,
    ctx.userId,
    ctx.routineRuntime?.buildWebhookUrlForId,
  );
  const dto = toRoutineDto(created, ctx.routineRuntime?.buildWebhookUrlForId);
  const warning = formatModelTierSelectionWarning(
    parsed.data.modelTier,
    ctx.modelTiers,
    ctx.modelTierPreflight,
  );
  if (generatedWebhook) {
    return {
      ok: true,
      code: 'ROUTINE_CREATED',
      message: `Created webhook Routine "${dto.name}". Share the webhook URL and one-time secret token with the user now; the token cannot be displayed again.${warning}`,
      data: {
        routine: dto,
        webhookToken: generatedWebhook.token,
        webhookUrl: routineWebhookUrlOf(ctx, created.id),
      },
    };
  }
  return {
    ok: true,
    code: 'ROUTINE_CREATED',
    message: `Created scheduled Routine "${dto.name}".${warning}`,
    data: { routine: dto },
  };
}

export async function handleUpdateRoutine(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = UpdateRoutineSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const existing = await ctx.repository.findRoutineByIdForUser(
    parsed.data.routineId,
    ctx.userId,
  );
  if (!existing) {
    return {
      ok: false,
      code: 'ROUTINE_NOT_FOUND',
      message: `Routine not found: ${parsed.data.routineId}`,
    };
  }

  const hasTargetChange =
    parsed.data.targetType !== undefined ||
    parsed.data.targetId !== undefined ||
    parsed.data.mentionBotIds !== undefined;
  let nextTarget: RoutineTarget | undefined;
  if (hasTargetChange) {
    const targetRes = await resolveAndValidateRoutineTarget(
      ctx,
      parsed.data,
      existing.target,
    );
    if (!targetRes.ok) {
      return targetRes.result;
    }
    nextTarget = targetRes.target;
  }

  const nextEnabled = parsed.data.enabled ?? existing.enabled;
  const hasTriggerChange =
    parsed.data.triggerKind !== undefined ||
    parsed.data.scheduleKind !== undefined ||
    parsed.data.cron !== undefined ||
    parsed.data.runAt !== undefined ||
    parsed.data.timezone !== undefined;
  const nextTriggerKind = parsed.data.triggerKind ?? existing.trigger.kind;
  const now = routineNowOf(ctx);

  let nextTrigger: RoutineTrigger | undefined;
  let nextRunAt: Date | null | undefined;
  let nextWebhookHash: string | null | undefined;
  let generatedWebhook: GeneratedWebhookToken | null = null;

  try {
    if (hasTriggerChange) {
      if (nextTriggerKind === 'schedule') {
        const prevSched =
          existing.trigger.kind === 'schedule' ? existing.trigger : undefined;
        const scheduleKind =
          parsed.data.scheduleKind ??
          prevSched?.scheduleKind ??
          (parsed.data.runAt && !parsed.data.cron ? 'once' : 'cron');
        const built = buildScheduleTriggerAndNextRun(
          {
            scheduleKind,
            cron:
              parsed.data.cron ??
              (scheduleKind === 'cron' && prevSched?.scheduleKind === 'cron'
                ? prevSched.cron
                : undefined),
            runAt:
              parsed.data.runAt ??
              (scheduleKind === 'once' && prevSched?.scheduleKind === 'once'
                ? prevSched.runAt
                : undefined),
            timezone:
              parsed.data.timezone ??
              prevSched?.timezone ??
              effectiveTimezoneOf(ctx),
          },
          nextEnabled,
          effectiveTimezoneOf(ctx),
          now,
        );
        nextTrigger = built.trigger;
        nextRunAt = built.nextRunAt;
        nextWebhookHash = null;
      } else if (existing.trigger.kind !== 'webhook') {
        generatedWebhook = generateWebhookToken();
        nextTrigger = {
          kind: 'webhook',
          tokenPrefix: generatedWebhook.tokenPrefix,
        };
        nextWebhookHash = generatedWebhook.tokenHash;
        nextRunAt = null;
      }
    } else if (
      parsed.data.enabled !== undefined &&
      parsed.data.enabled !== existing.enabled
    ) {
      nextRunAt =
        nextEnabled && existing.trigger.kind === 'schedule'
          ? computeInitialNextRunAt(existing.trigger, now)
          : null;
    }
  } catch (err) {
    if (err instanceof InvalidRoutineScheduleError) {
      return { ok: false, code: 'VALIDATION_ERROR', message: err.message };
    }
    throw err;
  }

  const budgetBlocked = await guardRoutineBudgetUpdate(
    ctx,
    existing,
    nextTarget,
    parsed.data,
  );
  if (budgetBlocked) return budgetBlocked;

  let updated: RoutineRecord | null;
  try {
    updated = await ctx.repository.updateRoutine(existing.id, ctx.userId, {
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.prompt !== undefined ? { prompt: parsed.data.prompt } : {}),
      ...(nextTarget !== undefined ? { target: nextTarget } : {}),
      ...(parsed.data.modelTier !== undefined
        ? { modelTier: parsed.data.modelTier }
        : {}),
      ...(parsed.data.maxSteps !== undefined ? { maxSteps: parsed.data.maxSteps } : {}),
      ...(parsed.data.maxSpendUsd !== undefined ? { maxSpendUsd: parsed.data.maxSpendUsd } : {}),
      ...(nextTrigger !== undefined ? { trigger: nextTrigger } : {}),
      ...(nextWebhookHash !== undefined
        ? { webhookTokenHash: nextWebhookHash }
        : {}),
      ...(parsed.data.enabled !== undefined
        ? { enabled: parsed.data.enabled }
        : {}),
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
      ...(parsed.data.enabled === true && !existing.enabled
        ? { consecutiveFailures: 0, lastError: null }
        : {}),
      now,
    });
  } catch (err) {
    if (err instanceof ActiveRoutineLimitExceededError) {
      return {
        ok: false,
        code: 'ACTIVE_ROUTINE_LIMIT_EXCEEDED',
        message: err.message,
      };
    }
    throw err;
  }

  if (!updated) {
    return {
      ok: false,
      code: 'ROUTINE_NOT_FOUND',
      message: `Routine not found: ${existing.id}`,
    };
  }
  await broadcastUserRoutines(
    ctx.repository,
    ctx.registry,
    ctx.userId,
    ctx.routineRuntime?.buildWebhookUrlForId,
  );
  const dto = toRoutineDto(updated, ctx.routineRuntime?.buildWebhookUrlForId);
  const warning = formatModelTierSelectionWarning(
    parsed.data.modelTier,
    ctx.modelTiers,
    ctx.modelTierPreflight,
  );
  return {
    ok: true,
    code: 'ROUTINE_UPDATED',
    message: `Updated Routine "${dto.name}".${warning}`,
    data: generatedWebhook
      ? {
          routine: dto,
          webhookToken: generatedWebhook.token,
          webhookUrl: routineWebhookUrlOf(ctx, updated.id),
        }
      : { routine: dto },
  };
}

export async function handleToggleRoutine(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = ToggleRoutineSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const result = await toggleRoutineOperation(
    {
      repository: ctx.repository,
      registry: ctx.registry,
      runtime: ctx.routineRuntime,
    },
    {
      userId: ctx.userId,
      routineId: parsed.data.routineId,
      enabled: parsed.data.enabled,
    },
  );
  if (!result.ok) {
    if (result.reason === 'not_found') {
      return {
        ok: false,
        code: 'ROUTINE_NOT_FOUND',
        message: `Routine not found: ${parsed.data.routineId}`,
      };
    }
    return {
      ok: false,
      code:
        result.reason === 'limit_exceeded'
          ? 'ACTIVE_ROUTINE_LIMIT_EXCEEDED'
          : 'VALIDATION_ERROR',
      message: result.message,
    };
  }
  return {
    ok: true,
    code: 'ROUTINE_UPDATED',
    message: `Updated Routine "${result.routine.name}".`,
    data: { routine: result.routine },
  };
}

export async function handleRotateRoutineWebhookToken(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = RotateRoutineWebhookTokenSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const result = await rotateRoutineWebhookTokenOperation(
    {
      repository: ctx.repository,
      registry: ctx.registry,
      runtime: ctx.routineRuntime,
    },
    { userId: ctx.userId, routineId: parsed.data.routineId },
  );
  if (!result.ok) {
    return {
      ok: false,
      code:
        result.reason === 'not_found'
          ? 'ROUTINE_NOT_FOUND'
          : 'VALIDATION_ERROR',
      message:
        result.reason === 'not_found'
          ? `Routine not found: ${parsed.data.routineId}`
          : result.message,
    };
  }
  return {
    ok: true,
    code: 'ROUTINE_WEBHOOK_ROTATED',
    message: `Rotated webhook token for Routine "${result.routine.name}". Share the new secret token with the user once; previous tokens are immediately invalidated.`,
    data: {
      routine: result.routine,
      webhookToken: result.webhookToken,
      webhookUrl: result.webhookUrl,
    },
  };
}

export async function handleDeleteRoutine(
  rawArgs: unknown,
  ctx: SelfConfigToolContext,
): Promise<SelfConfigToolResult> {
  const parsed = DeleteRoutineSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'USER_CONFIRMATION_REQUIRED',
      message:
        'delete_routine requires a valid routineId and userConfirmed: true after explicit verbal confirmation from the user.',
    };
  }
  const existing = await ctx.repository.findRoutineByIdForUser(
    parsed.data.routineId,
    ctx.userId,
  );
  if (!existing) {
    return {
      ok: false,
      code: 'ROUTINE_NOT_FOUND',
      message: `Routine not found: ${parsed.data.routineId}`,
    };
  }
  const deleted = await ctx.repository.deleteRoutine(
    existing.id,
    ctx.userId,
    routineNowOf(ctx),
  );
  if (!deleted) {
    return {
      ok: false,
      code: 'ROUTINE_NOT_FOUND',
      message: `Routine not found: ${existing.id}`,
    };
  }
  await broadcastUserRoutines(
    ctx.repository,
    ctx.registry,
    ctx.userId,
    ctx.routineRuntime?.buildWebhookUrlForId,
  );
  return {
    ok: true,
    code: 'ROUTINE_DELETED',
    message: `Deleted Routine "${existing.name}".`,
    data: { routineId: existing.id },
  };
}

export function createSelfConfigRoutineMcpTools(
  dispatcher: SelfConfigToolDispatcher,
  toMcpResult: (result: SelfConfigToolResult) => {
    content: Array<{ type: 'text'; text: string }>;
    isError: boolean;
  },
) {
  return [
    tool(
      'list_routines',
      'List all active and paused Routines belonging to the current user across all Bots and Groups (optional targetType/targetId filter), including each Routine’s modelTier, maxSteps, and maxSpendUsd overrides if set.',
      ListRoutinesShape,
      async (args) => toMcpResult(await dispatcher.invoke('list_routines', args)),
    ),
    tool(
      'create_routine',
      'Create a new scheduled (cron >= 5m interval or one-shot once) or webhook Routine. Defaults to the current Bot or Group when targetType/targetId are omitted; supports cross-target creation for any owned Bot or Group. Optional modelTier ("fast" | "balanced" | "deep" | null), maxSteps (1..200 or null), and maxSpendUsd (0.01..1000 or null) override the target Bot/server defaults (null inherits defaults). Returns plaintext webhook URL/token once for webhook routines.',
      CreateRoutineShape,
      async (args) => toMcpResult(await dispatcher.invoke('create_routine', args)),
    ),
    tool(
      'update_routine',
      'Update an existing Routine’s name, prompt, target Bot/Group, mentionBotIds, schedule/webhook trigger, modelTier ("fast" | "balanced" | "deep" | null), maxSteps (1..200 or null to inherit), maxSpendUsd (0.01..1000 or null to inherit), or enabled state.',
      UpdateRoutineShape,
      async (args) => toMcpResult(await dispatcher.invoke('update_routine', args)),
    ),
    tool(
      'toggle_routine',
      'Enable or pause an existing Routine by routineId.',
      ToggleRoutineShape,
      async (args) => toMcpResult(await dispatcher.invoke('toggle_routine', args)),
    ),
    tool(
      'rotate_routine_webhook_token',
      'Rotate the secret Bearer/query token for a webhook Routine, immediately invalidating the previous token and returning the new plaintext token and URL once.',
      RotateRoutineWebhookTokenShape,
      async (args) =>
        toMcpResult(
          await dispatcher.invoke('rotate_routine_webhook_token', args),
        ),
    ),
    tool(
      'delete_routine',
      'Delete a Routine. IMPORTANT: You MUST ask the user for explicit verbal confirmation in conversation first before calling this tool with userConfirmed: true.',
      DeleteRoutineShape,
      async (args) => toMcpResult(await dispatcher.invoke('delete_routine', args)),
    ),
  ];
}
