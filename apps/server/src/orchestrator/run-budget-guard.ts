import { createHash } from 'node:crypto';
import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  EXECUTION_APPROVAL_TIMEOUT_MS,
  type RunBudgetStopInfo,
  type RunBudgetStopReason,
} from '@bots/protocol';

export const DEFAULT_LOOP_IDENTICAL_CALL_THRESHOLD = 3;
export const DEFAULT_LOOP_CONSECUTIVE_ERROR_THRESHOLD = 5;

const SPEND_PRECISION = 1_000_000_000;

export interface RunBudgetServerDefaults {
  readonly interactiveMaxSteps: number;
  readonly interactiveMaxSpendUsd: number | null;
  readonly routineMaxSteps: number;
  readonly routineMaxSpendUsd: number | null;
}

export const DEFAULT_RUN_BUDGET_DEFAULTS: RunBudgetServerDefaults = {
  interactiveMaxSteps: 50,
  interactiveMaxSpendUsd: null,
  routineMaxSteps: 20,
  routineMaxSpendUsd: 1,
};

export interface RunBudgetCapOverrides {
  readonly maxSteps?: number | null;
  readonly maxSpendUsd?: number | null;
}

export interface EffectiveRunBudget {
  readonly maxSteps: number;
  readonly maxSpendUsd: number | null;
}

export interface LoopBreakerThresholds {
  readonly identicalCallThreshold?: number;
  readonly consecutiveErrorThreshold?: number;
}

export type RunBudgetPauseReason =
  | 'step_cap'
  | 'loop_identical_call'
  | 'loop_consecutive_errors';

export type RunBudgetApprovalDecision = 'continue' | 'stop';

export interface RunBudgetApprovalRequest {
  readonly reason: RunBudgetPauseReason;
  readonly toolName: string;
  readonly toolUseId?: string;
  readonly agentId?: string;
  readonly laneId: string;
  readonly stepsUsed: number;
  readonly stepCap: number;
  readonly stepGrant: number;
  readonly consecutiveCount?: number;
  readonly summary: string;
  readonly signal: AbortSignal;
}

export interface RunBudgetGuardOptions {
  readonly maxSteps: number;
  readonly maxSpendUsd: number | null;
  readonly loopThresholds?: LoopBreakerThresholds;
  readonly requestApproval?: (
    request: RunBudgetApprovalRequest,
  ) => Promise<RunBudgetApprovalDecision>;
}

export interface BeforeToolUseInput {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolUseId?: string;
  readonly agentId?: string;
  readonly signal?: AbortSignal;
}

export interface BeforeToolUseDecision {
  readonly allow: boolean;
  readonly stopInfo?: RunBudgetStopInfo;
}

interface LaneState {
  lastCallKey: string | null;
  identicalCallStreak: number;
  consecutiveErrors: number;
}

function roundUsd(value: number): number {
  return Math.round(value * SPEND_PRECISION) / SPEND_PRECISION;
}

function mergeDefaults(
  defaults?: Partial<RunBudgetServerDefaults>,
): RunBudgetServerDefaults {
  return {
    interactiveMaxSteps:
      defaults?.interactiveMaxSteps ?? DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSteps,
    interactiveMaxSpendUsd:
      defaults?.interactiveMaxSpendUsd !== undefined
        ? defaults.interactiveMaxSpendUsd
        : DEFAULT_RUN_BUDGET_DEFAULTS.interactiveMaxSpendUsd,
    routineMaxSteps:
      defaults?.routineMaxSteps ?? DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSteps,
    routineMaxSpendUsd:
      defaults?.routineMaxSpendUsd !== undefined
        ? defaults.routineMaxSpendUsd
        : DEFAULT_RUN_BUDGET_DEFAULTS.routineMaxSpendUsd,
  };
}

function minNonNull(values: readonly (number | null | undefined)[]): number | null {
  let min: number | null = null;
  for (const value of values) {
    if (value != null && (min === null || value < min)) {
      min = value;
    }
  }
  return min;
}

export function resolveEffectiveRunBudget(input: {
  readonly isRoutine: boolean;
  readonly bot?: RunBudgetCapOverrides | null;
  readonly routine?: RunBudgetCapOverrides | null;
  readonly defaults?: Partial<RunBudgetServerDefaults>;
}): EffectiveRunBudget {
  const defaults = mergeDefaults(input.defaults);
  const defaultSteps = input.isRoutine ? defaults.routineMaxSteps : defaults.interactiveMaxSteps;
  const defaultSpend = input.isRoutine ? defaults.routineMaxSpendUsd : defaults.interactiveMaxSpendUsd;
  return {
    maxSteps: input.routine?.maxSteps ?? input.bot?.maxSteps ?? defaultSteps,
    maxSpendUsd: input.routine?.maxSpendUsd ?? input.bot?.maxSpendUsd ?? defaultSpend,
  };
}

export function resolveEffectiveGroupRunBudget(input: {
  readonly isRoutine: boolean;
  readonly responders: readonly RunBudgetCapOverrides[];
  readonly routine?: RunBudgetCapOverrides | null;
  readonly defaults?: Partial<RunBudgetServerDefaults>;
}): EffectiveRunBudget {
  const defaults = mergeDefaults(input.defaults);
  const defaultSteps = input.isRoutine ? defaults.routineMaxSteps : defaults.interactiveMaxSteps;
  const defaultSpend = input.isRoutine ? defaults.routineMaxSpendUsd : defaults.interactiveMaxSpendUsd;
  return {
    maxSteps: input.routine?.maxSteps ?? minNonNull(input.responders.map((r) => r.maxSteps)) ?? defaultSteps,
    maxSpendUsd: input.routine?.maxSpendUsd ?? minNonNull(input.responders.map((r) => r.maxSpendUsd)) ?? defaultSpend,
  };
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => (item === undefined ? null : canonicalizeValue(item, seen)));
    }
    const sorted: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = canonicalizeValue(record[key], seen);
      }
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

export function canonicalizeToolInput(input: unknown): string {
  return JSON.stringify(canonicalizeValue(input, new WeakSet<object>())) ?? 'undefined';
}

export function hashToolInput(input: unknown): string {
  return createHash('sha256').update(canonicalizeToolInput(input)).digest('hex');
}

export function computePreToolUseHookTimeoutSeconds(
  approvalTimeoutMs: number = EXECUTION_APPROVAL_TIMEOUT_MS,
): number {
  return Math.ceil(Math.max(0, approvalTimeoutMs) / 1000) + 30;
}

export function formatBudgetStopSummary(input: {
  readonly reason: RunBudgetStopReason;
  readonly stepsUsed: number;
  readonly stepCap?: number;
  readonly spendCapUsd?: number;
  readonly estimatedCostUsd?: number;
  readonly toolName?: string;
  readonly consecutiveCount?: number;
}): string {
  switch (input.reason) {
    case 'step_cap':
      return `Stopped after reaching step cap (${input.stepsUsed}/${input.stepCap ?? input.stepsUsed} tool calls).`;
    case 'spend_cap': {
      const capText = input.spendCapUsd !== undefined ? `$${input.spendCapUsd.toFixed(2)}` : 'configured spend cap';
      const costText = input.estimatedCostUsd !== undefined ? ` (estimated $${input.estimatedCostUsd.toFixed(4)})` : '';
      return `Stopped after reaching spend cap (${capText})${costText}.`;
    }
    case 'turn_cap':
      return `Stopped after reaching model turn cap (${input.stepsUsed} tool calls).`;
    case 'loop_identical_call': {
      const toolLabel = input.toolName ? ` "${input.toolName}"` : '';
      const countText = input.consecutiveCount !== undefined ? ` (${input.consecutiveCount} consecutive identical calls)` : '';
      return `Stopped after detecting repeated identical tool call${toolLabel}${countText}.`;
    }
    case 'loop_consecutive_errors': {
      const countText = input.consecutiveCount !== undefined ? ` (${input.consecutiveCount} consecutive tool errors)` : '';
      return `Stopped after detecting consecutive tool failures${countText}.`;
    }
  }
}

export function buildBudgetStopInfo(input: {
  readonly reason: RunBudgetStopReason;
  readonly stepsUsed: number;
  readonly stepCap?: number;
  readonly spendCapUsd?: number | null;
  readonly estimatedCostUsd?: number;
  readonly toolName?: string;
  readonly consecutiveCount?: number;
  readonly summary?: string;
}): RunBudgetStopInfo {
  const stepsUsed = Math.max(0, Math.trunc(input.stepsUsed));
  const stepCap = input.stepCap !== undefined && Number.isInteger(input.stepCap) && input.stepCap > 0 ? input.stepCap : undefined;
  const spendCapUsd = input.spendCapUsd != null && Number.isFinite(input.spendCapUsd) && input.spendCapUsd > 0 ? input.spendCapUsd : undefined;
  const estimatedCostUsd = input.estimatedCostUsd !== undefined && Number.isFinite(input.estimatedCostUsd) && input.estimatedCostUsd >= 0 ? input.estimatedCostUsd : undefined;
  return {
    reason: input.reason,
    stepsUsed,
    ...(stepCap !== undefined ? { stepCap } : {}),
    ...(spendCapUsd !== undefined ? { spendCapUsd } : {}),
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    summary: input.summary ?? formatBudgetStopSummary({
      reason: input.reason,
      stepsUsed,
      stepCap,
      spendCapUsd,
      estimatedCostUsd,
      toolName: input.toolName,
      consecutiveCount: input.consecutiveCount,
    }),
  };
}

export class RunBudgetGuard {
  readonly initialMaxSteps: number;
  readonly maxSpendUsd: number | null;

  private _effectiveMaxSteps: number;
  private _stepsUsed = 0;
  private _spentUsd = 0;
  private readonly identicalCallThreshold: number;
  private readonly consecutiveErrorThreshold: number;
  private readonly requestApproval?: (request: RunBudgetApprovalRequest) => Promise<RunBudgetApprovalDecision>;
  private readonly lanes = new Map<string, LaneState>();
  private pendingApproval: Promise<RunBudgetApprovalDecision> | null = null;
  private budgetStop: RunBudgetStopInfo | null = null;

  constructor(options: RunBudgetGuardOptions) {
    this.initialMaxSteps = Math.max(1, Math.trunc(options.maxSteps));
    this._effectiveMaxSteps = this.initialMaxSteps;
    this.maxSpendUsd = options.maxSpendUsd != null && Number.isFinite(options.maxSpendUsd) && options.maxSpendUsd > 0 ? options.maxSpendUsd : null;
    this.identicalCallThreshold = Math.max(2, Math.trunc(options.loopThresholds?.identicalCallThreshold ?? DEFAULT_LOOP_IDENTICAL_CALL_THRESHOLD));
    this.consecutiveErrorThreshold = Math.max(1, Math.trunc(options.loopThresholds?.consecutiveErrorThreshold ?? DEFAULT_LOOP_CONSECUTIVE_ERROR_THRESHOLD));
    this.requestApproval = options.requestApproval;
  }

  get effectiveMaxSteps(): number {
    return this._effectiveMaxSteps;
  }

  get stepsUsed(): number {
    return this._stepsUsed;
  }

  getBudgetStop(): RunBudgetStopInfo | null {
    return this.budgetStop ? { ...this.budgetStop } : null;
  }

  latchBudgetStop(info: RunBudgetStopInfo): RunBudgetStopInfo {
    if (this.budgetStop === null) {
      this.budgetStop = { ...info };
    }
    return { ...this.budgetStop };
  }

  recordStepSpendUsd(costUsd: number): number {
    if (!Number.isFinite(costUsd) || costUsd <= 0) return this._spentUsd;
    this._spentUsd = roundUsd(this._spentUsd + costUsd);
    return this._spentUsd;
  }

  getSpentUsd(): number {
    return this._spentUsd;
  }

  getRemainingSpendUsd(): number | null {
    if (this.maxSpendUsd === null) return null;
    const remaining = roundUsd(this.maxSpendUsd - this._spentUsd);
    return remaining > 0 ? remaining : 0;
  }

  isSpendExhausted(): boolean {
    const remaining = this.getRemainingSpendUsd();
    return remaining !== null && remaining <= 0;
  }

  recordToolSuccess(input: { readonly agentId?: string }): void {
    this.getOrCreateLane(this.resolveLaneId(input.agentId)).consecutiveErrors = 0;
  }

  recordToolFailure(input: { readonly agentId?: string; readonly isInterrupt?: boolean }): void {
    if (input.isInterrupt || this.budgetStop !== null) return;
    this.getOrCreateLane(this.resolveLaneId(input.agentId)).consecutiveErrors += 1;
  }

  async beforeToolUse(input: BeforeToolUseInput): Promise<BeforeToolUseDecision> {
    const laneId = this.resolveLaneId(input.agentId);
    const callKey = `${input.toolName}:${hashToolInput(input.toolInput)}`;

    while (true) {
      if (this.budgetStop !== null) {
        return { allow: false, stopInfo: this.getBudgetStop()! };
      }
      if (this.pendingApproval !== null) {
        await this.pendingApproval;
        continue;
      }

      const lane = this.getOrCreateLane(laneId);
      const nextIdenticalStreak = lane.lastCallKey === callKey ? lane.identicalCallStreak + 1 : 1;
      const trigger = this.evaluateTrigger(lane, nextIdenticalStreak);
      if (trigger === null) {
        if (input.signal?.aborted) return { allow: false };
        this._stepsUsed += 1;
        lane.lastCallKey = callKey;
        lane.identicalCallStreak = nextIdenticalStreak;
        return { allow: true };
      }

      await this.runSingleFlightApproval(trigger.reason, laneId, input, trigger.consecutiveCount);
    }
  }

  private resolveLaneId(agentId?: string): string {
    return agentId && agentId.length > 0 ? agentId : 'main';
  }

  private getOrCreateLane(laneId: string): LaneState {
    let lane = this.lanes.get(laneId);
    if (!lane) {
      lane = { lastCallKey: null, identicalCallStreak: 0, consecutiveErrors: 0 };
      this.lanes.set(laneId, lane);
    }
    return lane;
  }

  private evaluateTrigger(
    lane: LaneState,
    nextIdenticalStreak: number,
  ): { readonly reason: RunBudgetPauseReason; readonly consecutiveCount?: number } | null {
    if (this._stepsUsed >= this._effectiveMaxSteps) return { reason: 'step_cap' };
    if (lane.consecutiveErrors >= this.consecutiveErrorThreshold) {
      return { reason: 'loop_consecutive_errors', consecutiveCount: lane.consecutiveErrors };
    }
    if (nextIdenticalStreak >= this.identicalCallThreshold) {
      return { reason: 'loop_identical_call', consecutiveCount: nextIdenticalStreak };
    }
    return null;
  }

  private runSingleFlightApproval(
    reason: RunBudgetPauseReason,
    laneId: string,
    input: BeforeToolUseInput,
    consecutiveCount?: number,
  ): Promise<RunBudgetApprovalDecision> {
    let release!: (decision: RunBudgetApprovalDecision) => void;
    const gate = new Promise<RunBudgetApprovalDecision>((resolve) => {
      release = resolve;
    });
    this.pendingApproval = gate;

    const signal = input.signal ?? new AbortController().signal;
    const request: RunBudgetApprovalRequest = {
      reason,
      toolName: input.toolName,
      ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      laneId,
      stepsUsed: this._stepsUsed,
      stepCap: this._effectiveMaxSteps,
      stepGrant: this.initialMaxSteps,
      ...(consecutiveCount !== undefined ? { consecutiveCount } : {}),
      summary: formatBudgetStopSummary({
        reason,
        stepsUsed: this._stepsUsed,
        stepCap: this._effectiveMaxSteps,
        spendCapUsd: this.maxSpendUsd ?? undefined,
        toolName: input.toolName,
        consecutiveCount,
      }),
      signal,
    };

    void (async () => {
      let decision: RunBudgetApprovalDecision = 'stop';
      if (this.requestApproval && !signal.aborted) {
        try {
          const outcome = await this.requestApproval(request);
          decision = !signal.aborted && outcome === 'continue' ? 'continue' : 'stop';
        } catch {
          decision = 'stop';
        }
      }

      if (decision === 'continue') {
        if (reason === 'step_cap') {
          this._effectiveMaxSteps += this.initialMaxSteps;
        }
        const lane = this.getOrCreateLane(laneId);
        lane.lastCallKey = null;
        lane.identicalCallStreak = 0;
        lane.consecutiveErrors = 0;
      } else {
        this.latchBudgetStop(
          buildBudgetStopInfo({
            reason,
            stepsUsed: this._stepsUsed,
            stepCap: this._effectiveMaxSteps,
            spendCapUsd: this.maxSpendUsd,
            toolName: input.toolName,
            consecutiveCount,
          }),
        );
      }

      if (this.pendingApproval === gate) this.pendingApproval = null;
      release(decision);
    })();

    return gate;
  }
}

export function resolveSdkMaxBudgetUsd(
  explicitMaxBudgetUsd: number | null | undefined,
  guard?: RunBudgetGuard,
): number | undefined {
  const raw =
    explicitMaxBudgetUsd !== undefined
      ? explicitMaxBudgetUsd
      : (guard?.getRemainingSpendUsd() ?? null);
  return raw != null && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

export function extractQueryLocalCostUsd(
  msg: SDKResultMessage,
  resumeSessionId: string | null,
): number | undefined {
  // SDK total_cost_usd is cumulative across resumed transcripts; only report query-local cost for fresh sessions.
  if (resumeSessionId !== null) return undefined;
  return typeof msg.total_cost_usd === 'number' &&
    Number.isFinite(msg.total_cost_usd) &&
    msg.total_cost_usd >= 0
    ? msg.total_cost_usd
    : undefined;
}

export function resolveSdkResultBudgetStop(input: {
  readonly msg: SDKResultMessage;
  readonly guard?: RunBudgetGuard;
  readonly observedToolCalls: number;
  readonly maxBudgetUsd?: number;
  readonly queryLocalCostUsd?: number;
}): RunBudgetStopInfo | null {
  if (
    input.msg.subtype !== 'error_max_budget_usd' &&
    input.msg.subtype !== 'error_max_turns'
  ) {
    return null;
  }
  const priorSpentUsd = input.guard?.getSpentUsd() ?? 0;
  const estimatedCostUsd =
    input.queryLocalCostUsd !== undefined
      ? roundUsd(priorSpentUsd + input.queryLocalCostUsd)
      : priorSpentUsd > 0
        ? priorSpentUsd
        : undefined;
  const info = buildBudgetStopInfo({
    reason: input.msg.subtype === 'error_max_budget_usd' ? 'spend_cap' : 'turn_cap',
    stepsUsed: input.guard?.stepsUsed ?? input.observedToolCalls,
    stepCap: input.guard?.effectiveMaxSteps,
    spendCapUsd: input.guard?.maxSpendUsd ?? input.maxBudgetUsd,
    estimatedCostUsd,
  });
  return input.guard ? input.guard.latchBudgetStop(info) : info;
}

export function createRunBudgetSdkHooks(options: {
  readonly guard: RunBudgetGuard;
  readonly runSignal?: AbortSignal;
  readonly parentAbortController: AbortController;
  readonly onBudgetStopAbort?: () => void;
  readonly approvalTimeoutMs?: number;
}): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const { guard, runSignal, parentAbortController, onBudgetStopAbort } = options;

  const preToolUse: HookCallback = async (input, toolUseID, hookOptions) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    const signals: AbortSignal[] = [parentAbortController.signal, hookOptions.signal];
    if (runSignal) signals.push(runSignal);

    const decision = await guard.beforeToolUse({
      toolName: input.tool_name,
      toolInput: input.tool_input,
      toolUseId: input.tool_use_id || toolUseID,
      agentId: input.agent_id,
      signal: AbortSignal.any(signals),
    });

    if (decision.allow) {
      // ADR-0023: never set permissionDecision: 'allow' so downstream canUseTool still runs.
      return { continue: true };
    }
    if (decision.stopInfo) {
      onBudgetStopAbort?.();
      if (!parentAbortController.signal.aborted) {
        parentAbortController.abort(new Error(decision.stopInfo.summary));
      }
      return { continue: false, stopReason: decision.stopInfo.summary };
    }
    return { continue: false };
  };

  const postToolUse: HookCallback = async (input) => {
    if (input.hook_event_name === 'PostToolUse') {
      guard.recordToolSuccess({ agentId: input.agent_id });
    }
    return { continue: true };
  };

  const postToolUseFailure: HookCallback = async (input) => {
    if (input.hook_event_name === 'PostToolUseFailure') {
      guard.recordToolFailure({ agentId: input.agent_id, isInterrupt: input.is_interrupt });
    }
    return { continue: true };
  };

  return {
    PreToolUse: [
      {
        timeout: computePreToolUseHookTimeoutSeconds(options.approvalTimeoutMs),
        hooks: [preToolUse],
      },
    ],
    PostToolUse: [{ hooks: [postToolUse] }],
    PostToolUseFailure: [{ hooks: [postToolUseFailure] }],
  };
}
