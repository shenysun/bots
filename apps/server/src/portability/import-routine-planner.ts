import type {
  ImportMode,
  ImportRoutinePlanItem,
  ImportValidationError,
  ImportWebhookChecklistItem,
  PortabilityWarning,
  PortableRoutine,
} from '@bots/protocol';
import type { RoutineRecord } from '../repositories/routine-types.js';
import {
  isValidIanaTimezone,
  parseOnceRunAt,
  validateCronExpression,
} from '../routines/schedule.js';
import type {
  PlannedBotOp,
  PlannedGroupOp,
  PlannedRoutineOp,
  PlannedRoutineTrigger,
} from './types.js';

export function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

interface PlanRoutineTriggerInput {
  readonly routine: PortableRoutine;
  readonly existingRoutine: RoutineRecord | null;
  readonly action: 'create' | 'update';
  readonly now: Date;
  readonly targetName: string;
  readonly validationErrors: ImportValidationError[];
  readonly warnings: PortabilityWarning[];
  readonly webhookChecklist: ImportWebhookChecklistItem[];
}

function planRoutineTrigger(input: PlanRoutineTriggerInput): {
  readonly triggerPlan: PlannedRoutineTrigger;
  readonly enabled: boolean;
  readonly disabledReason?: 'new_routine' | 'past_once' | 'schedule_to_webhook';
  readonly requiresWebhookRotation: boolean;
} {
  const {
    routine,
    existingRoutine,
    action,
    now,
    targetName,
    validationErrors,
    warnings,
    webhookChecklist,
  } = input;
  if (routine.trigger.kind === 'webhook') {
    if (action === 'update' && existingRoutine?.trigger.kind === 'webhook') {
      return {
        triggerPlan: {
          kind: 'webhook',
          webhookTokenStrategy: 'preserve_existing',
          preservedTokenPrefix: existingRoutine.trigger.tokenPrefix,
          preservedTokenHash: existingRoutine.webhookTokenHash,
        },
        enabled: existingRoutine.enabled,
        requiresWebhookRotation: false,
      };
    }

    const isTransition = action === 'update' && existingRoutine !== null;
    if (isTransition) {
      warnings.push({
        code: 'schedule_to_webhook_disabled',
        message: `Routine "${routine.name}" changed from schedule to webhook and was disabled; rotate its webhook token before enabling.`,
        entityType: 'routine',
        entityKey: routine.name,
        entityName: routine.name,
      });
    }
    webhookChecklist.push({
      routineName: routine.name,
      targetName,
      reason: isTransition ? 'schedule_to_webhook' : 'new_webhook_routine',
    });
    return {
      triggerPlan: {
        kind: 'webhook',
        webhookTokenStrategy: 'generate_fresh',
      },
      enabled: false,
      disabledReason: isTransition ? 'schedule_to_webhook' : 'new_routine',
      requiresWebhookRotation: true,
    };
  }

  if (routine.trigger.scheduleKind === 'cron') {
    const validation = validateCronExpression(
      routine.trigger.cron,
      routine.trigger.timezone,
      now,
    );
    if (!validation.ok) {
      validationErrors.push({
        code: !isValidIanaTimezone(routine.trigger.timezone)
          ? 'invalid_timezone'
          : 'invalid_cron',
        message: `Routine "${routine.name}": ${validation.reason}`,
        entityType: 'routine',
        entityKey: routine.name,
        entityName: routine.name,
      });
      return {
        triggerPlan: {
          kind: 'schedule',
          trigger: routine.trigger,
          nextRunAt: null,
        },
        enabled: false,
        disabledReason: action === 'create' ? 'new_routine' : undefined,
        requiresWebhookRotation: false,
      };
    }

    if (action === 'create') {
      return {
        triggerPlan: {
          kind: 'schedule',
          trigger: routine.trigger,
          nextRunAt: null,
        },
        enabled: false,
        disabledReason: 'new_routine',
        requiresWebhookRotation: false,
      };
    }

    const preserveEnabled = existingRoutine?.enabled ?? false;
    return {
      triggerPlan: {
        kind: 'schedule',
        trigger: routine.trigger,
        nextRunAt: preserveEnabled ? validation.nextRunAt : null,
      },
      enabled: preserveEnabled,
      requiresWebhookRotation: false,
    };
  }

  // One-shot schedule
  let parsedRunAt: Date;
  try {
    parsedRunAt = parseOnceRunAt(
      routine.trigger.runAt,
      routine.trigger.timezone,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Invalid timestamp';
    validationErrors.push({
      code: !isValidIanaTimezone(routine.trigger.timezone)
        ? 'invalid_timezone'
        : 'invalid_once_timestamp',
      message: `Routine "${routine.name}": ${reason}`,
      entityType: 'routine',
      entityKey: routine.name,
      entityName: routine.name,
    });
    return {
      triggerPlan: {
        kind: 'schedule',
        trigger: routine.trigger,
        nextRunAt: null,
      },
      enabled: false,
      disabledReason: action === 'create' ? 'new_routine' : undefined,
      requiresWebhookRotation: false,
    };
  }

  if (parsedRunAt.getTime() <= now.getTime()) {
    warnings.push({
      code: 'past_once_disabled',
      message: `One-shot Routine "${routine.name}" is scheduled in the past and will be imported as disabled.`,
      entityType: 'routine',
      entityKey: routine.name,
      entityName: routine.name,
    });
    return {
      triggerPlan: {
        kind: 'schedule',
        trigger: routine.trigger,
        nextRunAt: null,
      },
      enabled: false,
      disabledReason: 'past_once',
      requiresWebhookRotation: false,
    };
  }

  if (action === 'create') {
    return {
      triggerPlan: {
        kind: 'schedule',
        trigger: routine.trigger,
        nextRunAt: null,
      },
      enabled: false,
      disabledReason: 'new_routine',
      requiresWebhookRotation: false,
    };
  }

  const preserveEnabled = existingRoutine?.enabled ?? false;
  return {
    triggerPlan: {
      kind: 'schedule',
      trigger: routine.trigger,
      nextRunAt: preserveEnabled ? parsedRunAt : null,
    },
    enabled: preserveEnabled,
    requiresWebhookRotation: false,
  };
}

export interface PlanRoutinesInput {
  readonly bundleRoutines: readonly PortableRoutine[];
  readonly activeRoutines: readonly RoutineRecord[];
  readonly plannedBotByKey: ReadonlyMap<string, PlannedBotOp>;
  readonly plannedGroupByKey: ReadonlyMap<string, PlannedGroupOp>;
  readonly mode: ImportMode;
  readonly now: Date;
  readonly validationErrors: ImportValidationError[];
  readonly warnings: PortabilityWarning[];
  readonly webhookChecklist: ImportWebhookChecklistItem[];
}

export interface PlanRoutinesResult {
  readonly routineOps: readonly PlannedRoutineOp[];
  readonly routinesCreated: number;
  readonly routinesUpdated: number;
}

export function planImportedRoutines(
  input: PlanRoutinesInput,
): PlanRoutinesResult {
  const matchedExistingRoutineIds = new Set<string>();
  const routineOps: PlannedRoutineOp[] = [];
  let routinesCreated = 0;
  let routinesUpdated = 0;

  for (const routine of input.bundleRoutines) {
    const trimmedName = routine.name.trim();
    const targetName =
      routine.target.type === 'bot'
        ? (input.plannedBotByKey.get(routine.target.key)?.planItem.targetName ??
          routine.target.key)
        : (input.plannedGroupByKey.get(routine.target.key)?.planItem
            .targetName ?? routine.target.key);
    const resolvedExistingTargetId =
      routine.target.type === 'bot'
        ? input.plannedBotByKey.get(routine.target.key)?.planItem.existingBotId
        : input.plannedGroupByKey.get(routine.target.key)?.planItem
            .existingGroupId;

    let matchedRoutine: RoutineRecord | null = null;
    let ambiguousFallback = false;

    if (input.mode === 'merge' && resolvedExistingTargetId) {
      const candidates = input.activeRoutines.filter(
        (r) =>
          !matchedExistingRoutineIds.has(r.id) &&
          r.target.type === routine.target.type &&
          r.target.id === resolvedExistingTargetId &&
          normalizeName(r.name) === normalizeName(trimmedName),
      );
      if (candidates.length === 1) {
        matchedRoutine = candidates[0]!;
      } else if (candidates.length >= 2) {
        ambiguousFallback = true;
        input.warnings.push({
          code: 'ambiguous_match',
          message: `Multiple active Routines named "${trimmedName}" exist on "${targetName}"; creating a new Routine instead of merging.`,
          entityType: 'routine',
          entityKey: trimmedName,
          entityName: trimmedName,
        });
      }
    }

    const action: 'create' | 'update' = matchedRoutine ? 'update' : 'create';
    if (matchedRoutine) {
      matchedExistingRoutineIds.add(matchedRoutine.id);
      routinesUpdated += 1;
    } else {
      routinesCreated += 1;
    }

    const triggerOutcome = planRoutineTrigger({
      routine,
      existingRoutine: matchedRoutine,
      action,
      now: input.now,
      targetName,
      validationErrors: input.validationErrors,
      warnings: input.warnings,
      webhookChecklist: input.webhookChecklist,
    });

    const planItem: ImportRoutinePlanItem = {
      action,
      name: trimmedName,
      ...(matchedRoutine ? { existingRoutineId: matchedRoutine.id } : {}),
      targetType: routine.target.type,
      targetName,
      triggerKind: routine.trigger.kind,
      resultingEnabled: triggerOutcome.enabled,
      ambiguousFallback,
      ...(triggerOutcome.disabledReason
        ? { disabledReason: triggerOutcome.disabledReason }
        : {}),
      requiresWebhookRotation: triggerOutcome.requiresWebhookRotation,
    };

    routineOps.push({
      planItem,
      source: routine,
      targetBundleKey: routine.target.key,
      mentionBotKeys:
        routine.target.type === 'group'
          ? [...(routine.target.mentionBotKeys ?? [])]
          : [],
      triggerPlan: triggerOutcome.triggerPlan,
      enabled: triggerOutcome.enabled,
      modelTier: routine.modelTier ?? null,
      maxSteps: routine.maxSteps ?? null,
      maxSpendUsd: routine.maxSpendUsd ?? null,
    });
  }

  return {
    routineOps,
    routinesCreated,
    routinesUpdated,
  };
}
