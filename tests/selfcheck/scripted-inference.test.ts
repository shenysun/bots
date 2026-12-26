import {
  RunBudgetGuard,
  type BotsSessionStore,
  type InferenceRunRequest,
  type InferenceStreamEvent,
} from '@bots/server/testing';
import { describe, expect, it, vi } from 'vitest';
import { ScriptedInferenceRunner } from '../kit/scripted-inference.js';

function createRequest(
  userMessage: string,
  invokeSelfConfig: InferenceRunRequest['selfConfigTools']['invoke'],
  overrides: Partial<InferenceRunRequest> = {},
): InferenceRunRequest {
  const sessionStore: BotsSessionStore = {
    append: vi.fn(async () => {}),
    load: vi.fn(async () => null),
  } as unknown as BotsSessionStore;

  return {
    sessionId: 'bot-1',
    bot: {
      id: 'bot-1',
      userId: 'user-1',
      name: 'Default Bot',
      description: 'Helper',
      avatar: 'bot',
      systemPrompt: 'Initial prompt',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
      preferredMachineId: null,
      modelTier: null,
      connectorIds: [],
      skillIds: [],
      isDefault: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    userMessage,
    systemPrompt: 'Initial prompt',
    model: 'test-model',
    resumeSessionId: 'sdk-sess-1',
    claudeConfigDir: '/tmp/claude',
    sessionStore,
    disallowedTools: [],
    allowedTools: [],
    selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
    selfConfigTools: { invoke: invokeSelfConfig },
    computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
    computerTools: {
      invoke: vi.fn(async () => ({
        ok: true,
        code: 'OK',
        message: 'ok',
      })),
    },
    ...overrides,
  };
}

async function collectEvents(
  runner: ScriptedInferenceRunner,
  request: InferenceRunRequest,
): Promise<InferenceStreamEvent[]> {
  const events: InferenceStreamEvent[] = [];
  for await (const event of runner.runTurn(request)) {
    events.push(event);
  }
  return events;
}

describe('ScriptedInferenceRunner routine write directives', () => {
  it('invokes memory_save(scope: user) for [e2e:memory-save-user] even with a <bots_routine> prefix', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'MEMORY_SAVED',
      message: 'Saved User Memory.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '<bots_routine meta="eyJyb3V0aW5lSWQiOiJyMSJ9" />\n[e2e:memory-save-user] Prefers concise summaries',
        invoke,
      ),
    );

    expect(invoke).toHaveBeenCalledWith('memory_save', {
      scope: 'user',
      content: 'Prefers concise summaries',
    });
    expect(events.find((e) => e.type === 'tool_started')).toMatchObject({
      name: 'mcp__self_config__memory_save',
      input: { scope: 'user', content: 'Prefers concise summaries' },
    });
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__self_config__memory_save',
      isError: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Saved user memory: Prefers concise summaries',
    );
  });

  it('reports denial cleanly for [e2e:memory-save-user] when selfConfigTools rejects', async () => {
    const invoke = vi.fn(async () => ({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'User denied the approval request',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest('[e2e:memory-save-user] Blocked note', invoke),
    );

    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__self_config__memory_save',
      isError: true,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'User memory save failed (APPROVAL_DENIED): User denied the approval request',
    );
  });

  it('invokes update_self_bot(systemPrompt) for [e2e:update-bot-persona]', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'BOT_UPDATED',
      message: 'Updated bot.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '<bots_routine meta="eyJyb3V0aW5lSWQiOiJyMiJ9" />\n[e2e:update-bot-persona] Always answer in bullet points.',
        invoke,
      ),
    );

    expect(invoke).toHaveBeenCalledWith('update_self_bot', {
      systemPrompt: 'Always answer in bullet points.',
    });
    expect(events.find((e) => e.type === 'tool_started')).toMatchObject({
      name: 'mcp__self_config__update_self_bot',
      input: { systemPrompt: 'Always answer in bullet points.' },
    });
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__self_config__update_self_bot',
      isError: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Updated bot persona: Always answer in bullet points.',
    );
  });
});

describe('ScriptedInferenceRunner run budget directives', () => {
  it('invokes update_self_bot with maxSteps and maxSpendUsd for [e2e:budget-config-bot]', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'BOT_UPDATED',
      message: 'Updated Bot.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest('[e2e:budget-config-bot] 2 | 0.25', invoke),
    );

    expect(invoke).toHaveBeenCalledWith('update_self_bot', {
      maxSteps: 2,
      maxSpendUsd: 0.25,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toContain(
      'Updated bot budget caps',
    );
  });

  it('invokes create_routine with budget caps for [e2e:budget-routine]', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'ROUTINE_CREATED',
      message: 'Created Routine.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '[e2e:budget-routine] Budget Watch | 1 | 0.50 | [e2e:budget-spend-zero] 0.60',
        invoke,
      ),
    );

    expect(invoke).toHaveBeenCalledWith('create_routine', {
      name: 'Budget Watch',
      prompt: '[e2e:budget-spend-zero] 0.60',
      triggerKind: 'webhook',
      maxSteps: 1,
      maxSpendUsd: 0.5,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Created budgeted routine "Budget Watch".',
    );
  });

  it('exercises real RunBudgetGuard step_cap continue then stop for [e2e:budget-steps]', async () => {
    const decisions: Array<'continue' | 'stop'> = ['continue', 'stop'];
    const approvalCalls: string[] = [];
    const guard = new RunBudgetGuard({
      maxSteps: 2,
      maxSpendUsd: 0.25,
      requestApproval: async (req) => {
        approvalCalls.push(`${req.reason}:${req.stepsUsed}/${req.stepCap}`);
        return decisions.shift() ?? 'stop';
      },
    });
    const shellInvoke = vi.fn(async () => ({
      ok: true,
      code: 'SHELL_OK',
      message: 'ok',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest('[e2e:budget-steps] 5', vi.fn(), {
        runBudgetGuard: guard,
        maxBudgetUsd: 0.25,
        computerTools: { invoke: shellInvoke },
      }),
    );

    expect(approvalCalls).toEqual(['step_cap:2/2', 'step_cap:4/4']);
    expect(shellInvoke).toHaveBeenCalledTimes(4);
    expect(events.some((e) => e.type === 'completed')).toBe(false);
    const stopped = events.find((e) => e.type === 'budget_stopped');
    expect(stopped).toMatchObject({
      type: 'budget_stopped',
      budgetStop: {
        reason: 'step_cap',
        stepsUsed: 4,
        stepCap: 4,
        spendCapUsd: 0.25,
      },
    });
  });

  it('exercises real RunBudgetGuard loop_identical_call pause for [e2e:budget-loop]', async () => {
    const approvalCalls: string[] = [];
    const guard = new RunBudgetGuard({
      maxSteps: 10,
      maxSpendUsd: null,
      requestApproval: async (req) => {
        approvalCalls.push(`${req.reason}:${req.consecutiveCount}`);
        return 'stop';
      },
    });
    const shellInvoke = vi.fn(async () => ({
      ok: true,
      code: 'SHELL_OK',
      message: 'ok',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest('[e2e:budget-loop] 4', vi.fn(), {
        runBudgetGuard: guard,
        computerTools: { invoke: shellInvoke },
      }),
    );

    expect(approvalCalls).toEqual(['loop_identical_call:3']);
    expect(shellInvoke).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.type === 'completed')).toBe(false);
    const stopped = events.find((e) => e.type === 'budget_stopped');
    expect(stopped).toMatchObject({
      type: 'budget_stopped',
      budgetStop: {
        reason: 'loop_identical_call',
        stepsUsed: 2,
        stepCap: 10,
      },
    });
  });

  it('emits zero-tool zero-text spend_cap budget_stopped for [e2e:budget-spend-zero]', async () => {
    const guard = new RunBudgetGuard({
      maxSteps: 2,
      maxSpendUsd: 0.25,
    });
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest('[e2e:budget-spend-zero] 0.30', vi.fn(), {
        runBudgetGuard: guard,
        maxBudgetUsd: 0.25,
      }),
    );

    expect(events.some((e) => e.type === 'tool_started')).toBe(false);
    expect(events.some((e) => e.type === 'text_delta')).toBe(false);
    expect(events.some((e) => e.type === 'completed')).toBe(false);
    const stopped = events.find((e) => e.type === 'budget_stopped');
    expect(stopped).toMatchObject({
      type: 'budget_stopped',
      estimatedCostUsd: 0.3,
      budgetStop: {
        reason: 'spend_cap',
        stepsUsed: 0,
        stepCap: 2,
        spendCapUsd: 0.25,
        estimatedCostUsd: 0.3,
      },
    });
    expect(guard.getBudgetStop()).toMatchObject({
      reason: 'spend_cap',
      stepsUsed: 0,
      spendCapUsd: 0.25,
      estimatedCostUsd: 0.3,
    });
  });
});
