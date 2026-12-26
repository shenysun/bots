import type { RoutineTarget } from '@bots/protocol';
import {
  DEFAULT_RUN_BUDGET_DEFAULTS,
  type RunBudgetDefaults,
} from '../config/env.js';
import { optionalUsdToSpendCents } from '../repositories/mappers.js';
import type { RoutineRecord } from '../repositories/routine-types.js';
import type {
  SelfConfigToolContext,
  SelfConfigToolResult,
} from './self-config-mcp.js';

interface BudgetCaps {
  readonly maxSteps?: number | null;
  readonly maxSpendUsd?: number | null;
}

/** `null` represents no cap (Infinity), so clearing a finite cap to `null` is looser. */
function isCapLooser(
  nextEffective: number | null,
  currentEffective: number | null,
): boolean {
  if (nextEffective === null) {
    return currentEffective !== null;
  }
  if (currentEffective === null) {
    return false;
  }
  return nextEffective > currentEffective;
}

function defaultsOf(defaults?: RunBudgetDefaults): RunBudgetDefaults {
  return defaults ?? DEFAULT_RUN_BUDGET_DEFAULTS;
}

function isBotCapEscalated(
  current: number | null,
  next: number | null | undefined,
  interactiveDefault: number | null,
  routineDefault: number | null,
): boolean {
  if (next === undefined) return false;
  return (
    isCapLooser(next ?? interactiveDefault, current ?? interactiveDefault) ||
    isCapLooser(next ?? routineDefault, current ?? routineDefault)
  );
}

/**
 * A Bot can execute both interactively and as a Routine target, so raising or
 * clearing a cap relative to either effective default requires approval.
 */
export function isBotBudgetUpdateEscalated(
  existing: BudgetCaps,
  patch: BudgetCaps,
  defaults?: RunBudgetDefaults,
): boolean {
  const d = defaultsOf(defaults);
  const stepsEscalated = isBotCapEscalated(
    existing.maxSteps ?? null,
    patch.maxSteps,
    d.interactiveMaxSteps,
    d.routineMaxSteps,
  );
  const spendEscalated = isBotCapEscalated(
    optionalUsdToSpendCents(existing.maxSpendUsd),
    patch.maxSpendUsd === undefined
      ? undefined
      : optionalUsdToSpendCents(patch.maxSpendUsd),
    optionalUsdToSpendCents(d.interactiveMaxSpendUsd),
    optionalUsdToSpendCents(d.routineMaxSpendUsd),
  );
  return stepsEscalated || spendEscalated;
}

export function isBotBudgetCreateEscalated(
  input: BudgetCaps,
  defaults?: RunBudgetDefaults,
): boolean {
  return isBotBudgetUpdateEscalated(
    { maxSteps: null, maxSpendUsd: null },
    input,
    defaults,
  );
}

export function isRoutineBudgetCreateEscalated(
  input: BudgetCaps,
  defaults?: RunBudgetDefaults,
): boolean {
  const d = defaultsOf(defaults);
  const stepsEscalated =
    input.maxSteps !== undefined &&
    input.maxSteps !== null &&
    isCapLooser(input.maxSteps, d.routineMaxSteps);
  const spendEscalated =
    input.maxSpendUsd !== undefined &&
    input.maxSpendUsd !== null &&
    isCapLooser(
      optionalUsdToSpendCents(input.maxSpendUsd),
      optionalUsdToSpendCents(d.routineMaxSpendUsd),
    );
  return stepsEscalated || spendEscalated;
}

export async function guardRoutineBudgetUpdate(
  ctx: SelfConfigToolContext,
  existing: RoutineRecord,
  nextTarget: RoutineTarget | undefined,
  parsedData: Record<string, unknown> & BudgetCaps,
): Promise<SelfConfigToolResult | null> {
  if (
    !ctx.guardRoutineWrite ||
    (parsedData.maxSteps === undefined && parsedData.maxSpendUsd === undefined)
  ) {
    return null;
  }
  const d = defaultsOf(ctx.runBudgetDefaults);
  const effectiveNextTarget = nextTarget ?? existing.target;
  const currentTargetBot =
    existing.target.type === 'bot'
      ? await ctx.repository.findBotByIdForUser(existing.target.id, ctx.userId)
      : null;
  const nextTargetBot =
    effectiveNextTarget.type === 'bot'
      ? effectiveNextTarget.id === existing.target.id &&
        existing.target.type === 'bot'
        ? currentTargetBot
        : await ctx.repository.findBotByIdForUser(
            effectiveNextTarget.id,
            ctx.userId,
          )
      : null;

  const currentSteps =
    existing.maxSteps ?? currentTargetBot?.maxSteps ?? d.routineMaxSteps;
  const nextSteps =
    (parsedData.maxSteps !== undefined
      ? parsedData.maxSteps
      : existing.maxSteps) ??
    nextTargetBot?.maxSteps ??
    d.routineMaxSteps;

  const currentSpend =
    optionalUsdToSpendCents(existing.maxSpendUsd) ??
    optionalUsdToSpendCents(currentTargetBot?.maxSpendUsd) ??
    optionalUsdToSpendCents(d.routineMaxSpendUsd);
  const nextSpend =
    optionalUsdToSpendCents(
      parsedData.maxSpendUsd !== undefined
        ? parsedData.maxSpendUsd
        : existing.maxSpendUsd,
    ) ??
    optionalUsdToSpendCents(nextTargetBot?.maxSpendUsd) ??
    optionalUsdToSpendCents(d.routineMaxSpendUsd);

  const escalated =
    (parsedData.maxSteps !== undefined && isCapLooser(nextSteps, currentSteps)) ||
    (parsedData.maxSpendUsd !== undefined &&
      isCapLooser(nextSpend, currentSpend));
  if (!escalated) {
    return null;
  }
  return ctx.guardRoutineWrite('update_routine', parsedData);
}
