import type { RunBudgetStopInfo, RunBudgetStopReason } from '@bots/protocol';

const RUN_BUDGET_STOP_REASON_LABELS: Readonly<
  Record<RunBudgetStopReason, string>
> = {
  step_cap: '达到步数上限',
  spend_cap: '达到费用上限',
  turn_cap: '达到轮次上限',
  loop_identical_call: '重复调用循环',
  loop_consecutive_errors: '连续报错循环',
};

export function formatRunBudgetUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

export function formatRunBudgetStopReason(reason: RunBudgetStopReason): string {
  return RUN_BUDGET_STOP_REASON_LABELS[reason];
}

export interface RunBudgetStopDisplay {
  readonly reasonLabel: string;
  readonly stepsText: string;
  readonly costText: string | null;
}

export interface RunBudgetCapPill {
  readonly key: 'max-steps' | 'max-spend';
  readonly label: string;
}

export function formatRunBudgetPills(target: {
  readonly maxSteps?: number | null;
  readonly maxSpendUsd?: number | null;
}): readonly RunBudgetCapPill[] {
  const pills: RunBudgetCapPill[] = [];
  if (typeof target.maxSteps === 'number') {
    pills.push({
      key: 'max-steps',
      label: `步数上限：${target.maxSteps} 步`,
    });
  }
  if (typeof target.maxSpendUsd === 'number') {
    pills.push({
      key: 'max-spend',
      label: `费用上限：${formatRunBudgetUsd(target.maxSpendUsd)}`,
    });
  }
  return pills;
}

export function formatRunBudgetStopDisplay(
  stop: RunBudgetStopInfo,
): RunBudgetStopDisplay {
  const stepsText =
    stop.stepCap !== undefined
      ? `${stop.stepsUsed} / ${stop.stepCap} 步`
      : `${stop.stepsUsed} 步`;

  let costText: string | null = null;
  if (stop.estimatedCostUsd !== undefined && stop.spendCapUsd !== undefined) {
    costText = `估算费用 ${formatRunBudgetUsd(stop.estimatedCostUsd)} / ${formatRunBudgetUsd(stop.spendCapUsd)}`;
  } else if (stop.estimatedCostUsd !== undefined) {
    costText = `估算费用 ${formatRunBudgetUsd(stop.estimatedCostUsd)}`;
  } else if (stop.spendCapUsd !== undefined) {
    costText = `费用上限 ${formatRunBudgetUsd(stop.spendCapUsd)}`;
  }

  return {
    reasonLabel: formatRunBudgetStopReason(stop.reason),
    stepsText,
    costText,
  };
}
