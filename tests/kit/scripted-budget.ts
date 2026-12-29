import { randomUUID } from 'node:crypto';
import type { ModelTier } from '@bots/protocol';
import {
  buildBudgetStopInfo,
  type InferenceRunRequest,
  type InferenceStreamEvent,
} from '@bots/server/testing';

export interface ScriptedBudgetPersistedTool {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly outputText: string;
  readonly isError: boolean;
}

export type ParsedBudgetDirective =
  | {
      readonly kind: 'budget-config-bot';
      readonly maxSteps?: number | null;
      readonly maxSpendUsd?: number | null;
      readonly modelTier?: ModelTier | null;
    }
  | {
      readonly kind: 'budget-routine';
      readonly name: string;
      readonly maxSteps?: number | null;
      readonly maxSpendUsd?: number | null;
      readonly prompt: string;
    }
  | {
      readonly kind: 'budget-steps';
      readonly count: number;
    }
  | {
      readonly kind: 'budget-loop';
      readonly count: number;
    }
  | {
      readonly kind: 'budget-spend-zero';
      readonly costUsd?: number;
    };

function parseNullableNumber(raw: string | undefined): number | null | undefined {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === '-') {
    return undefined;
  }
  if (trimmed.toLowerCase() === 'null') {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseNullableModelTier(
  raw: string | undefined,
): ModelTier | null | undefined {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed || trimmed === '-') {
    return undefined;
  }
  if (trimmed === 'null') {
    return null;
  }
  if (trimmed === 'fast' || trimmed === 'balanced' || trimmed === 'deep') {
    return trimmed;
  }
  return undefined;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  max: number,
): number {
  const parsed = Number.parseInt((raw ?? '').trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.min(max, parsed);
}

export function parseBudgetDirective(
  message: string,
): ParsedBudgetDirective | null {
  const trimmed = message.trim();

  const configBotMatch = /^\[e2e:budget-config-bot\]\s*(.*)$/is.exec(trimmed);
  if (configBotMatch) {
    const [rawSteps, rawSpend, rawTier] = (configBotMatch[1] ?? '').split('|');
    const maxSteps = parseNullableNumber(rawSteps);
    const maxSpendUsd = parseNullableNumber(rawSpend);
    const modelTier = parseNullableModelTier(rawTier);
    return {
      kind: 'budget-config-bot',
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
      ...(modelTier !== undefined ? { modelTier } : {}),
    };
  }

  const routineMatch = /^\[e2e:budget-routine\]\s*(.*)$/is.exec(trimmed);
  if (routineMatch) {
    const parts = (routineMatch[1] ?? '').split('|');
    const name = (parts[0] ?? '').trim() || 'E2E Budget Routine';
    const maxSteps = parseNullableNumber(parts[1]);
    const maxSpendUsd = parseNullableNumber(parts[2]);
    const prompt = parts.slice(3).join('|').trim() || '[e2e:budget-spend-zero]';
    return {
      kind: 'budget-routine',
      name,
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
      prompt,
    };
  }

  const stepsMatch = /^\[e2e:budget-steps\]\s*(.*)$/is.exec(trimmed);
  if (stepsMatch) {
    return {
      kind: 'budget-steps',
      count: parsePositiveInt(stepsMatch[1], 3, 20),
    };
  }

  const loopMatch = /^\[e2e:budget-loop\]\s*(.*)$/is.exec(trimmed);
  if (loopMatch) {
    return {
      kind: 'budget-loop',
      count: parsePositiveInt(loopMatch[1], 4, 10),
    };
  }

  const spendZeroMatch = /^\[e2e:budget-spend-zero\]\s*(.*)$/is.exec(trimmed);
  if (spendZeroMatch) {
    const parsedCost = Number((spendZeroMatch[1] ?? '').trim());
    return {
      kind: 'budget-spend-zero',
      ...(Number.isFinite(parsedCost) && parsedCost > 0
        ? { costUsd: parsedCost }
        : {}),
    };
  }

  return null;
}

export interface BudgetDirectiveOutcome {
  readonly stopped: boolean;
  readonly replyText: string;
  readonly persistedTools: ScriptedBudgetPersistedTool[];
}

export async function* executeBudgetDirective(
  directive: ParsedBudgetDirective,
  request: InferenceRunRequest,
): AsyncGenerator<InferenceStreamEvent, BudgetDirectiveOutcome> {
  if (directive.kind === 'budget-spend-zero') {
    const guard = request.runBudgetGuard;
    const effectiveSpendCap =
      request.maxBudgetUsd ?? guard?.getRemainingSpendUsd() ?? null;
    if (!guard || effectiveSpendCap === null || effectiveSpendCap <= 0) {
      return {
        stopped: false,
        replyText: 'Spend cap not configured.',
        persistedTools: [],
      };
    }
    const costUsd =
      directive.costUsd ?? Number((effectiveSpendCap + 0.05).toFixed(4));
    const info = buildBudgetStopInfo({
      reason: 'spend_cap',
      stepsUsed: guard.stepsUsed,
      stepCap: guard.effectiveMaxSteps,
      spendCapUsd: guard.maxSpendUsd ?? effectiveSpendCap,
      estimatedCostUsd: costUsd,
    });
    const latched = guard.latchBudgetStop(info);
    yield {
      type: 'budget_stopped',
      budgetStop: latched,
      estimatedCostUsd: costUsd,
    };
    return { stopped: true, replyText: '', persistedTools: [] };
  }

  if (directive.kind === 'budget-config-bot') {
    const input: Record<string, unknown> = {
      ...(directive.maxSteps !== undefined
        ? { maxSteps: directive.maxSteps }
        : {}),
      ...(directive.maxSpendUsd !== undefined
        ? { maxSpendUsd: directive.maxSpendUsd }
        : {}),
      ...(directive.modelTier !== undefined
        ? { modelTier: directive.modelTier }
        : {}),
    };
    const toolCallId = `call-${randomUUID().slice(0, 8)}`;
    const summary = `update_self_bot: ${JSON.stringify(input)}`;
    yield {
      type: 'tool_started',
      toolCallId,
      name: 'mcp__self_config__update_self_bot',
      summary,
      input,
    };
    const result = await request.selfConfigTools.invoke(
      'update_self_bot',
      input,
    );
    const outputText = JSON.stringify({
      ok: result.ok,
      code: result.code,
      message: result.message,
    });
    yield {
      type: 'tool_completed',
      toolCallId,
      name: 'mcp__self_config__update_self_bot',
      summary,
      output: outputText,
      isError: !result.ok,
    };
    const tierSuffix =
      directive.modelTier !== undefined
        ? `, modelTier=${String(directive.modelTier)}`
        : '';
    return {
      stopped: false,
      replyText: result.ok
        ? `Updated bot budget caps: maxSteps=${String(directive.maxSteps ?? 'unchanged')}, maxSpendUsd=${String(directive.maxSpendUsd ?? 'unchanged')}${tierSuffix}.`
        : `Bot budget update failed (${result.code}): ${result.message}`,
      persistedTools: [
        {
          id: toolCallId,
          name: 'mcp__self_config__update_self_bot',
          input,
          outputText,
          isError: !result.ok,
        },
      ],
    };
  }

  if (directive.kind === 'budget-routine') {
    const input: Record<string, unknown> = {
      name: directive.name,
      prompt: directive.prompt,
      triggerKind: 'webhook' as const,
      ...(directive.maxSteps !== undefined
        ? { maxSteps: directive.maxSteps }
        : {}),
      ...(directive.maxSpendUsd !== undefined
        ? { maxSpendUsd: directive.maxSpendUsd }
        : {}),
    };
    const toolCallId = `call-${randomUUID().slice(0, 8)}`;
    const summary = `create_routine: ${directive.name}`;
    yield {
      type: 'tool_started',
      toolCallId,
      name: 'create_routine',
      summary,
      input,
    };
    const result = await request.selfConfigTools.invoke(
      'create_routine',
      input,
    );
    const outputText = JSON.stringify({
      ok: result.ok,
      code: result.code,
      message: result.message,
    });
    yield {
      type: 'tool_completed',
      toolCallId,
      name: 'create_routine',
      summary,
      output: outputText,
      isError: !result.ok,
    };
    return {
      stopped: false,
      replyText: result.ok
        ? `Created budgeted routine "${directive.name}".`
        : `Budgeted routine creation failed (${result.code}): ${result.message}`,
      persistedTools: [
        {
          id: toolCallId,
          name: 'create_routine',
          input,
          outputText,
          isError: !result.ok,
        },
      ],
    };
  }

  const persistedTools: ScriptedBudgetPersistedTool[] = [];
  for (let step = 1; step <= directive.count; step += 1) {
    const command =
      directive.kind === 'budget-loop'
        ? 'echo budget-loop-same'
        : `echo budget-step-${step}`;
    const input = { command };
    const toolCallId = `call-${randomUUID().slice(0, 8)}`;
    const summary = `shell: ${command}`;
    yield {
      type: 'tool_started',
      toolCallId,
      name: 'shell',
      summary,
      input,
    };
    if (request.runBudgetGuard) {
      const decision = await request.runBudgetGuard.beforeToolUse({
        toolName: 'shell',
        toolInput: input,
        toolUseId: toolCallId,
        signal: request.signal,
      });
      if (!decision.allow) {
        if (decision.stopInfo) {
          yield { type: 'budget_stopped', budgetStop: decision.stopInfo };
        }
        return { stopped: true, replyText: '', persistedTools };
      }
    }
    const result = await request.computerTools.invoke('shell', input);
    if (request.runBudgetGuard) {
      if (result.ok) {
        request.runBudgetGuard.recordToolSuccess({});
      } else {
        request.runBudgetGuard.recordToolFailure({});
      }
    }
    const outputText = JSON.stringify(result);
    yield {
      type: 'tool_completed',
      toolCallId,
      name: 'shell',
      summary,
      output: result,
      isError: !result.ok,
    };
    persistedTools.push({
      id: toolCallId,
      name: 'shell',
      input,
      outputText,
      isError: !result.ok,
    });
  }

  const label =
    directive.kind === 'budget-loop' ? 'Budget loop' : 'Budget steps';
  return {
    stopped: false,
    replyText: `${label} complete: ${persistedTools.length}/${directive.count}.`,
    persistedTools,
  };
}
