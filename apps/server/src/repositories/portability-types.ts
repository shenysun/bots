import type {
  ImportApplyResult,
  ImportBotPlanItem,
  ImportGroupPlanItem,
  ImportMode,
  ImportRoutinePlanItem,
  ImportSkillPlanItem,
  ImportValidationError,
  ImportWebhookChecklistItem,
  PortabilityLimitError,
  PortabilityScope,
  PortableBundleV1,
  RoutineTarget,
  RoutineTrigger,
} from '@bots/protocol';
import {
  PortabilityArchivedBotError,
  PortabilitySourceBotNotFoundError,
} from '../portability/bundle-builder.js';
import { PortabilitySecretBlockedError } from '../portability/bundle-safety.js';
import type {
  ImportPlan,
  PlannedRoutineOp,
  PlannedRoutineTrigger,
  PortabilityWorkspaceSnapshot,
} from '../portability/types.js';
import { parseOnceRunAt } from '../routines/schedule.js';
import { generateWebhookToken } from '../routines/webhook-token.js';
import { normalizeMaxStepsInput, optionalUsdToSpendCents } from './mappers.js';
import {
  validateCreateSkillFields,
  validateUpdateSkillPatch,
} from './skill-types.js';

export {
  PortabilityArchivedBotError,
  PortabilitySecretBlockedError,
  PortabilitySourceBotNotFoundError,
};

export class PortabilityImportBlockedError extends Error {
  readonly limitErrors: readonly PortabilityLimitError[];
  readonly validationErrors: readonly ImportValidationError[];

  constructor(input: {
    readonly message?: string;
    readonly limitErrors?: readonly PortabilityLimitError[];
    readonly validationErrors?: readonly ImportValidationError[];
  }) {
    const limitErrors = (input.limitErrors ?? []).map((e) => ({ ...e }));
    const validationErrors = (input.validationErrors ?? []).map((e) => ({
      ...e,
    }));
    const defaultMessage =
      limitErrors[0]?.message ??
      validationErrors[0]?.message ??
      'Workspace Bundle import is blocked by validation or quota limits';
    super(input.message ?? defaultMessage);
    this.name = 'PortabilityImportBlockedError';
    this.limitErrors = limitErrors;
    this.validationErrors = validationErrors;
  }
}

export interface ApplyWorkspaceBundleInput {
  readonly bundle: PortableBundleV1;
  readonly mode: ImportMode;
  readonly now?: Date;
}

export interface ApplyWorkspaceBundleResult {
  readonly result: ImportApplyResult;
  readonly affectedBotIdsForLeaseRelease: readonly string[];
  readonly createdBotIds: readonly string[];
  readonly updatedBotIds: readonly string[];
  readonly createdSkillIds: readonly string[];
  readonly updatedSkillIds: readonly string[];
  readonly createdGroupIds: readonly string[];
  readonly updatedGroupIds: readonly string[];
  readonly createdRoutineIds: readonly string[];
  readonly updatedRoutineIds: readonly string[];
}

export interface PortabilityStore {
  getPortabilitySnapshot(
    userId: string,
    scope: PortabilityScope,
    botId?: string,
  ): Promise<PortabilityWorkspaceSnapshot>;
  applyWorkspaceBundle(
    userId: string,
    input: ApplyWorkspaceBundleInput,
  ): Promise<ApplyWorkspaceBundleResult>;
}

/**
 * Validates every field/quota/schedule precondition before any write occurs so
 * both InMemory and MySQL backends fail cleanly with zero partial mutations.
 */
export function assertImportPlanApplicable(plan: ImportPlan): void {
  if (
    plan.preview.limitErrors.length > 0 ||
    plan.preview.validationErrors.length > 0
  ) {
    throw new PortabilityImportBlockedError({
      limitErrors: plan.preview.limitErrors,
      validationErrors: plan.preview.validationErrors,
    });
  }

  for (const op of plan.skillOps) {
    if (op.planItem.action === 'create') {
      validateCreateSkillFields({
        name: op.source.name,
        slug: op.planItem.targetSlug,
        description: op.source.description,
        content: op.source.content,
      });
    } else if (op.modifiedInPlace) {
      validateUpdateSkillPatch({
        name: op.source.name,
        description: op.source.description,
        content: op.source.content,
      });
    }
  }

  for (const op of plan.botOps) {
    normalizeMaxStepsInput(op.maxSteps);
    optionalUsdToSpendCents(op.maxSpendUsd);
  }

  for (const op of plan.routineOps) {
    normalizeMaxStepsInput(op.maxSteps);
    optionalUsdToSpendCents(op.maxSpendUsd);
    if (
      op.triggerPlan.kind === 'schedule' &&
      op.triggerPlan.trigger.scheduleKind === 'once'
    ) {
      parseOnceRunAt(
        op.triggerPlan.trigger.runAt,
        op.triggerPlan.trigger.timezone,
      );
    }
  }
}

export function buildResolvedWebhookChecklist(
  resolvedRoutines: readonly ImportApplyResult['routines'][number][],
): ImportWebhookChecklistItem[] {
  return resolvedRoutines
    .filter((item) => item.requiresWebhookRotation)
    .map((item) => ({
      routineName: item.name,
      ...(item.resolvedRoutineId ? { routineId: item.resolvedRoutineId } : {}),
      targetName: item.targetName,
      reason:
        item.disabledReason === 'schedule_to_webhook'
          ? 'schedule_to_webhook'
          : 'new_webhook_routine',
    }));
}

export interface ResolvedRoutineTriggerWrite {
  readonly trigger: RoutineTrigger;
  readonly webhookTokenHash: string | null;
  readonly nextRunAt: Date | null;
}

export function resolveRoutineTriggerForWrite(
  triggerPlan: PlannedRoutineTrigger,
): ResolvedRoutineTriggerWrite {
  if (triggerPlan.kind === 'schedule') {
    const trigger: RoutineTrigger =
      triggerPlan.trigger.scheduleKind === 'once'
        ? {
            kind: 'schedule',
            scheduleKind: 'once',
            runAt: parseOnceRunAt(
              triggerPlan.trigger.runAt,
              triggerPlan.trigger.timezone,
            ).toISOString(),
            timezone: triggerPlan.trigger.timezone,
          }
        : { ...triggerPlan.trigger };
    return {
      trigger,
      webhookTokenHash: null,
      nextRunAt: triggerPlan.nextRunAt,
    };
  }

  if (triggerPlan.webhookTokenStrategy === 'preserve_existing') {
    return {
      trigger: {
        kind: 'webhook',
        tokenPrefix: triggerPlan.preservedTokenPrefix ?? 'rtk_',
      },
      webhookTokenHash: triggerPlan.preservedTokenHash ?? null,
      nextRunAt: null,
    };
  }

  const generated = generateWebhookToken();
  return {
    trigger: {
      kind: 'webhook',
      tokenPrefix: generated.tokenPrefix,
    },
    webhookTokenHash: generated.tokenHash,
    nextRunAt: null,
  };
}

export function resolveRoutineTargetForWrite(
  op: PlannedRoutineOp,
  resolvedBotIdByKey: ReadonlyMap<string, string>,
  resolvedGroupIdByKey: ReadonlyMap<string, string>,
): RoutineTarget {
  if (op.source.target.type === 'bot') {
    const botId = resolvedBotIdByKey.get(op.targetBundleKey);
    if (!botId) {
      throw new Error(
        `Resolved target Bot missing for key "${op.targetBundleKey}"`,
      );
    }
    return { type: 'bot', id: botId };
  }
  const groupId = resolvedGroupIdByKey.get(op.targetBundleKey);
  if (!groupId) {
    throw new Error(
      `Resolved target Group missing for key "${op.targetBundleKey}"`,
    );
  }
  const mentionBotIds = Array.from(
    new Set(
      op.mentionBotKeys
        .map((key) => resolvedBotIdByKey.get(key))
        .filter((id): id is string => id !== undefined),
    ),
  );
  return {
    type: 'group',
    id: groupId,
    ...(mentionBotIds.length > 0 ? { mentionBotIds } : {}),
  };
}

export function assembleApplyWorkspaceBundleResult(input: {
  readonly plan: ImportPlan;
  readonly resolvedSkills: readonly ImportSkillPlanItem[];
  readonly resolvedBots: readonly ImportBotPlanItem[];
  readonly resolvedGroups: readonly ImportGroupPlanItem[];
  readonly resolvedRoutines: readonly ImportRoutinePlanItem[];
  readonly createdBotIds: readonly string[];
  readonly updatedBotIds: readonly string[];
  readonly createdSkillIds: readonly string[];
  readonly updatedSkillIds: readonly string[];
  readonly createdGroupIds: readonly string[];
  readonly updatedGroupIds: readonly string[];
  readonly createdRoutineIds: readonly string[];
  readonly updatedRoutineIds: readonly string[];
}): ApplyWorkspaceBundleResult {
  const { plan } = input;
  const result: ImportApplyResult = {
    schemaVersion: plan.preview.schemaVersion,
    scope: plan.preview.scope,
    mode: plan.mode,
    counts: { ...plan.preview.counts },
    skills: [...input.resolvedSkills],
    bots: [...input.resolvedBots],
    groups: [...input.resolvedGroups],
    routines: [...input.resolvedRoutines],
    connectors: plan.preview.connectors.map((c) => ({
      ...c,
      referencedByBots: [...c.referencedByBots],
    })),
    secrets: plan.preview.secrets.map((s) => ({
      ...s,
      referencedByBots: [...s.referencedByBots],
    })),
    webhookChecklist: buildResolvedWebhookChecklist(input.resolvedRoutines),
    warnings: plan.preview.warnings.map((w) => ({ ...w })),
  };
  return {
    result,
    affectedBotIdsForLeaseRelease: [...plan.affectedBotIdsForLeaseRelease],
    createdBotIds: [...input.createdBotIds],
    updatedBotIds: [...input.updatedBotIds],
    createdSkillIds: [...input.createdSkillIds],
    updatedSkillIds: [...input.updatedSkillIds],
    createdGroupIds: [...input.createdGroupIds],
    updatedGroupIds: [...input.updatedGroupIds],
    createdRoutineIds: [...input.createdRoutineIds],
    updatedRoutineIds: [...input.updatedRoutineIds],
  };
}
