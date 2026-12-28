import type { RoutineTarget } from '@bots/protocol';
import {
  DEFAULT_RUN_BUDGET_DEFAULTS,
  type RunBudgetDefaults,
} from '../config/env.js';
import { resolveEffectiveGroupRunBudget } from '../orchestrator/run-budget-guard.js';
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

interface CapRange {
  readonly min: number | null;
  readonly max: number | null;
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

function minCap(a: number | null, b: number | null): number | null {
  return isCapLooser(a, b) ? b : a;
}

function maxCap(a: number | null, b: number | null): number | null {
  return isCapLooser(a, b) ? a : b;
}

function toCapRange(values: readonly (number | null)[]): CapRange {
  let min: number | null = values[0] ?? null;
  let max: number | null = values[0] ?? null;
  for (let i = 1; i < values.length; i += 1) {
    const value = values[i] ?? null;
    min = minCap(min, value);
    max = maxCap(max, value);
  }
  return { min, max };
}

function resolveEffectiveRange(
  override: number | null,
  targetRange: CapRange,
): CapRange {
  return override !== null ? { min: override, max: override } : targetRange;
}

function isRangeEscalated(next: CapRange, current: CapRange): boolean {
  return isCapLooser(next.max, current.max) || isCapLooser(next.min, current.min);
}

function routineTargetsEqual(a: RoutineTarget, b: RoutineTarget): boolean {
  if (a.type !== b.type || a.id !== b.id) return false;
  if (a.type === 'bot' || b.type === 'bot') return true;
  const aMentions = [...new Set(a.mentionBotIds ?? [])].sort();
  const bMentions = [...new Set(b.mentionBotIds ?? [])].sort();
  return (
    aMentions.length === bMentions.length &&
    aMentions.every((id, i) => id === bMentions[i])
  );
}

function defaultsOf(defaults?: RunBudgetDefaults): RunBudgetDefaults {
  return defaults ?? DEFAULT_RUN_BUDGET_DEFAULTS;
}

async function resolveRoutineTargetCapRanges(
  ctx: SelfConfigToolContext,
  target: RoutineTarget,
  defaults: RunBudgetDefaults,
): Promise<{ readonly steps: CapRange; readonly spend: CapRange }> {
  const defaultSteps = defaults.routineMaxSteps;
  const defaultSpend = optionalUsdToSpendCents(defaults.routineMaxSpendUsd);
  if (target.type === 'bot') {
    const bot = await ctx.repository.findBotByIdForUser(target.id, ctx.userId);
    const steps = bot?.maxSteps ?? defaultSteps;
    const spend = optionalUsdToSpendCents(bot?.maxSpendUsd) ?? defaultSpend;
    return {
      steps: { min: steps, max: steps },
      spend: { min: spend, max: spend },
    };
  }

  const group = await ctx.repository.findGroupByIdForUser(target.id, ctx.userId);
  if (!group || group.memberBotIds.length === 0) {
    return {
      steps: { min: defaultSteps, max: defaultSteps },
      spend: { min: defaultSpend, max: defaultSpend },
    };
  }
  const userBots = await ctx.repository.listBotsByUserId(ctx.userId);
  const botById = new Map(userBots.map((bot) => [bot.id, bot]));
  const memberBots = group.memberBotIds
    .map((id) => botById.get(id))
    .filter((bot): bot is NonNullable<typeof bot> => bot !== undefined);
  if (memberBots.length === 0) {
    return {
      steps: { min: defaultSteps, max: defaultSteps },
      spend: { min: defaultSpend, max: defaultSpend },
    };
  }

  if (target.mentionBotIds && target.mentionBotIds.length > 0) {
    const mentionedSet = new Set(target.mentionBotIds);
    const mentioned = memberBots.filter((bot) => mentionedSet.has(bot.id));
    if (mentioned.length > 0) {
      const exact = resolveEffectiveGroupRunBudget({
        isRoutine: true,
        responders: mentioned,
        defaults,
      });
      const spend = optionalUsdToSpendCents(exact.maxSpendUsd);
      return {
        steps: { min: exact.maxSteps, max: exact.maxSteps },
        spend: { min: spend, max: spend },
      };
    }
  }

  // Without explicit mentionBotIds, the group router can select any non-empty subset of members;
  // all achievable subset caps lie within [min(memberEffective), max(memberEffective)].
  return {
    steps: toCapRange(memberBots.map((bot) => bot.maxSteps ?? defaultSteps)),
    spend: toCapRange(
      memberBots.map(
        (bot) => optionalUsdToSpendCents(bot.maxSpendUsd) ?? defaultSpend,
      ),
    ),
  };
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

export async function guardRoutineBudgetCreate(
  ctx: SelfConfigToolContext,
  target: RoutineTarget,
  parsedData: Record<string, unknown> & BudgetCaps,
): Promise<SelfConfigToolResult | null> {
  if (!ctx.guardRoutineWrite) {
    return null;
  }
  const d = defaultsOf(ctx.runBudgetDefaults);
  const defaultSpend = optionalUsdToSpendCents(d.routineMaxSpendUsd);
  const targetRanges = await resolveRoutineTargetCapRanges(ctx, target, d);
  const nextSteps = resolveEffectiveRange(
    parsedData.maxSteps ?? null,
    targetRanges.steps,
  );
  const nextSpend = resolveEffectiveRange(
    optionalUsdToSpendCents(parsedData.maxSpendUsd),
    targetRanges.spend,
  );
  if (
    !isCapLooser(nextSteps.max, d.routineMaxSteps) &&
    !isCapLooser(nextSpend.max, defaultSpend)
  ) {
    return null;
  }
  return ctx.guardRoutineWrite('create_routine', parsedData);
}

export async function guardRoutineBudgetUpdate(
  ctx: SelfConfigToolContext,
  existing: RoutineRecord,
  nextTarget: RoutineTarget | undefined,
  parsedData: Record<string, unknown> & BudgetCaps,
): Promise<SelfConfigToolResult | null> {
  if (!ctx.guardRoutineWrite) {
    return null;
  }
  const effectiveNextTarget = nextTarget ?? existing.target;
  const targetChanged = !routineTargetsEqual(
    existing.target,
    effectiveNextTarget,
  );
  if (
    parsedData.maxSteps === undefined &&
    parsedData.maxSpendUsd === undefined &&
    !targetChanged
  ) {
    return null;
  }

  const d = defaultsOf(ctx.runBudgetDefaults);
  const currentTargetRanges = await resolveRoutineTargetCapRanges(
    ctx,
    existing.target,
    d,
  );
  const nextTargetRanges = targetChanged
    ? await resolveRoutineTargetCapRanges(ctx, effectiveNextTarget, d)
    : currentTargetRanges;

  const currentSteps = resolveEffectiveRange(
    existing.maxSteps,
    currentTargetRanges.steps,
  );
  const nextSteps = resolveEffectiveRange(
    parsedData.maxSteps !== undefined ? parsedData.maxSteps : existing.maxSteps,
    nextTargetRanges.steps,
  );

  const currentSpend = resolveEffectiveRange(
    optionalUsdToSpendCents(existing.maxSpendUsd),
    currentTargetRanges.spend,
  );
  const nextSpend = resolveEffectiveRange(
    optionalUsdToSpendCents(
      parsedData.maxSpendUsd !== undefined
        ? parsedData.maxSpendUsd
        : existing.maxSpendUsd,
    ),
    nextTargetRanges.spend,
  );

  const stepsEscalated =
    (parsedData.maxSteps !== undefined || targetChanged) &&
    isRangeEscalated(nextSteps, currentSteps);
  const spendEscalated =
    (parsedData.maxSpendUsd !== undefined || targetChanged) &&
    isRangeEscalated(nextSpend, currentSpend);
  if (!stepsEscalated && !spendEscalated) {
    return null;
  }
  return ctx.guardRoutineWrite('update_routine', parsedData);
}
