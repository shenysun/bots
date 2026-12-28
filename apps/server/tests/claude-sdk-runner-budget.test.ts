import type {
  HookCallback,
  HookInput,
  Options,
  Query,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { RunBudgetStopInfoSchema } from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import {
  ClaudeSdkInferenceRunner,
  type SdkQueryFn,
} from '../src/orchestrator/claude-sdk-runner.js';
import {
  RunBudgetGuard,
  type RunBudgetApprovalRequest,
} from '../src/orchestrator/run-budget-guard.js';
import type {
  InferenceRunRequest,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';

function createFakeRequest(
  overrides: Partial<InferenceRunRequest> = {},
): InferenceRunRequest {
  return {
    sessionId: 'bot-1',
    bot: {
      id: 'bot-1',
      userId: 'user-1',
      name: 'Budget Bot',
      description: 'Tests run budgets',
      avatar: 'bot',
      systemPrompt: 'You are helpful.',
      memoryNotes: '',
      executionEnabled: false,
      webSearchEnabled: true,
      targetPreference: 'auto',
      isDefault: true,
      secretIds: [],
      skillIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    userMessage: 'Run budget test',
    systemPrompt: 'You are helpful.',
    model: 'claude-sonnet-4-6',
    resumeSessionId: null,
    claudeConfigDir: '/tmp/bots-test-budget',
    sessionStore: {} as InferenceRunRequest['sessionStore'],
    disallowedTools: [],
    allowedTools: [],
    selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
    selfConfigTools: {} as InferenceRunRequest['selfConfigTools'],
    computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
    computerTools: {} as InferenceRunRequest['computerTools'],
    ...overrides,
  };
}

function makePreToolInput(overrides: {
  tool_name: string;
  tool_input: unknown;
  tool_use_id?: string;
  agent_id?: string;
}): HookInput {
  return {
    session_id: 'sdk-sess-1',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/tmp/bots-test-budget',
    hook_event_name: 'PreToolUse',
    tool_name: overrides.tool_name,
    tool_input: overrides.tool_input,
    tool_use_id: overrides.tool_use_id ?? 'tu-1',
    ...(overrides.agent_id ? { agent_id: overrides.agent_id } : {}),
  };
}

function makePostToolInput(overrides: {
  tool_name: string;
  tool_input?: unknown;
  tool_use_id?: string;
  agent_id?: string;
}): HookInput {
  return {
    session_id: 'sdk-sess-1',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/tmp/bots-test-budget',
    hook_event_name: 'PostToolUse',
    tool_name: overrides.tool_name,
    tool_input: overrides.tool_input ?? {},
    tool_response: { ok: true },
    tool_use_id: overrides.tool_use_id ?? 'tu-1',
    ...(overrides.agent_id ? { agent_id: overrides.agent_id } : {}),
  };
}

function makePostToolFailureInput(overrides: {
  tool_name: string;
  tool_input?: unknown;
  tool_use_id?: string;
  agent_id?: string;
  error?: string;
}): HookInput {
  return {
    session_id: 'sdk-sess-1',
    transcript_path: '/tmp/transcript.jsonl',
    cwd: '/tmp/bots-test-budget',
    hook_event_name: 'PostToolUseFailure',
    tool_name: overrides.tool_name,
    tool_input: overrides.tool_input ?? {},
    tool_use_id: overrides.tool_use_id ?? 'tu-1',
    error: overrides.error ?? 'tool failed',
    ...(overrides.agent_id ? { agent_id: overrides.agent_id } : {}),
  };
}

describe('ClaudeSdkInferenceRunner run budget integration', () => {
  it('passes options.maxBudgetUsd, omits options.maxTurns, and sizes PreToolUse timeout from approvalTimeoutMs', async () => {
    let capturedOptions: Options | undefined;
    const fakeQueryFn: SdkQueryFn = ({ options }) => {
      capturedOptions = options;
      async function* stream(): AsyncGenerator<SDKMessage> {
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          total_cost_usd: 0.04,
          session_id: 'sdk-sess-1',
          uuid: 'u-1',
        } as unknown as SDKMessage;
      }
      const gen = stream() as unknown as Query;
      gen.close = () => {};
      return gen;
    };

    const guard = new RunBudgetGuard({ maxSteps: 20, maxSpendUsd: 1.25 });
    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
    const events: InferenceStreamEvent[] = [];
    for await (const ev of runner.runTurn(
      createFakeRequest({
        runBudgetGuard: guard,
        budgetApprovalTimeoutMs: 12_500,
      }),
    )) {
      events.push(ev);
    }

    expect(capturedOptions?.maxBudgetUsd).toBe(1.25);
    expect(capturedOptions?.maxTurns).toBeUndefined();
    expect(capturedOptions?.hooks?.PreToolUse?.[0]?.timeout).toBe(
      Math.ceil(12_500 / 1000) + 30,
    );
    expect(capturedOptions?.hooks?.PostToolUse).toHaveLength(1);
    expect(capturedOptions?.hooks?.PostToolUseFailure).toHaveLength(1);

    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type).toBe('completed');
    if (completed?.type === 'completed') {
      expect(completed.estimatedCostUsd).toBe(0.04);
    }
  });

  it('omits options.maxBudgetUsd when uncapped and omits estimatedCostUsd on resumed sessions', async () => {
    let capturedOptions: Options | undefined;
    const fakeQueryFn: SdkQueryFn = ({ options }) => {
      capturedOptions = options;
      async function* stream(): AsyncGenerator<SDKMessage> {
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          total_cost_usd: 12.34,
          session_id: 'sdk-prev-1',
          uuid: 'u-1',
        } as unknown as SDKMessage;
      }
      const gen = stream() as unknown as Query;
      gen.close = () => {};
      return gen;
    };

    const guard = new RunBudgetGuard({ maxSteps: 50, maxSpendUsd: null });
    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
    const events: InferenceStreamEvent[] = [];
    for await (const ev of runner.runTurn(
      createFakeRequest({
        resumeSessionId: 'sdk-prev-1',
        runBudgetGuard: guard,
      }),
    )) {
      events.push(ev);
    }

    expect(capturedOptions?.maxBudgetUsd).toBeUndefined();
    expect(capturedOptions?.maxTurns).toBeUndefined();
    // Default approval timeout is 300_000ms => 330s
    expect(capturedOptions?.hooks?.PreToolUse?.[0]?.timeout).toBe(330);

    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type).toBe('completed');
    if (completed?.type === 'completed') {
      expect(completed.estimatedCostUsd).toBeUndefined();
    }
  });

  it('Continue returns { continue: true } without permissionDecision so downstream canUseTool still runs', async () => {
    let hookOutputAfterContinue: unknown;
    let canUseToolCalled = false;
    const approvals: RunBudgetApprovalRequest[] = [];

    const fakeQueryFn: SdkQueryFn = ({ options }) => {
      const preHook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0] as HookCallback;
      const hookSignal = new AbortController().signal;

      async function* stream(): AsyncGenerator<SDKMessage> {
        // Step 1 uses the initial cap of 1
        const r1 = await preHook(
          makePreToolInput({ tool_name: 'mcp__computer__bash', tool_input: { cmd: 'echo 1' }, tool_use_id: 'tu-1' }),
          'tu-1',
          { signal: hookSignal },
        );
        expect(r1).toEqual({ continue: true });

        // Step 2 hits step_cap -> Continue -> must return plain { continue: true } without permissionDecision
        hookOutputAfterContinue = await preHook(
          makePreToolInput({ tool_name: 'mcp__computer__bash', tool_input: { cmd: 'echo 2' }, tool_use_id: 'tu-2' }),
          'tu-2',
          { signal: hookSignal },
        );

        // Downstream canUseTool runs after PreToolUse returns { continue: true }
        if (options?.canUseTool) {
          await options.canUseTool(
            'mcp__computer__bash',
            { cmd: 'echo 2' },
            { signal: hookSignal, toolUseID: 'tu-2', requestId: 'req-2' },
          );
        }

        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 2,
          total_cost_usd: 0.05,
          session_id: 'sdk-sess-1',
          uuid: 'u-2',
        } as unknown as SDKMessage;
      }
      const gen = stream() as unknown as Query;
      gen.close = () => {};
      return gen;
    };

    const guard = new RunBudgetGuard({
      maxSteps: 1,
      maxSpendUsd: null,
      requestApproval: async (req) => {
        approvals.push(req);
        return 'continue';
      },
    });

    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
    const events: InferenceStreamEvent[] = [];
    for await (const ev of runner.runTurn(
      createFakeRequest({
        runBudgetGuard: guard,
        canUseTool: async () => {
          canUseToolCalled = true;
          return { behavior: 'allow', updatedInput: { cmd: 'echo 2' } };
        },
      }),
    )) {
      events.push(ev);
    }

    expect(approvals).toHaveLength(1);
    expect(hookOutputAfterContinue).toEqual({ continue: true });
    expect(hookOutputAfterContinue).not.toHaveProperty('hookSpecificOutput');
    expect(canUseToolCalled).toBe(true);
    expect(events.some((e) => e.type === 'completed')).toBe(true);
    expect(events.some((e) => e.type === 'budget_stopped')).toBe(false);
  });

  it('Deny from main PreToolUse latches budgetStop, returns { continue: false, stopReason }, aborts parent query, and yields budget_stopped', async () => {
    let denyHookResult: unknown;
    let parentAbortedImmediately = false;
    let modelTurnAfterDenyRan = false;

    const fakeQueryFn: SdkQueryFn = ({ options }) => {
      const preHook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0] as HookCallback;
      const hookSignal = new AbortController().signal;

      async function* stream(): AsyncGenerator<SDKMessage> {
        yield {
          type: 'stream_event',
          session_id: 'sdk-sess-1',
          uuid: 'u-1',
          event: {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'Partial output before cap.' },
          },
        } as unknown as SDKMessage;

        await preHook(
          makePreToolInput({ tool_name: 'search', tool_input: { q: '1' }, tool_use_id: 'tu-1' }),
          'tu-1',
          { signal: hookSignal },
        );

        denyHookResult = await preHook(
          makePreToolInput({ tool_name: 'search', tool_input: { q: '2' }, tool_use_id: 'tu-2' }),
          'tu-2',
          { signal: hookSignal },
        );

        parentAbortedImmediately = options?.abortController?.signal.aborted === true;
        if (parentAbortedImmediately) {
          throw new DOMException('Aborted', 'AbortError');
        }
        modelTurnAfterDenyRan = true;
      }

      const gen = stream() as unknown as Query;
      gen.close = () => {};
      return gen;
    };

    const guard = new RunBudgetGuard({
      maxSteps: 1,
      maxSpendUsd: 2,
      requestApproval: async () => 'stop',
    });

    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
    const events: InferenceStreamEvent[] = [];
    for await (const ev of runner.runTurn(
      createFakeRequest({ runBudgetGuard: guard }),
    )) {
      events.push(ev);
    }

    expect(denyHookResult).toEqual({
      continue: false,
      stopReason: expect.stringContaining('step cap'),
    });
    expect(parentAbortedImmediately).toBe(true);
    expect(modelTurnAfterDenyRan).toBe(false);
    expect(guard.getBudgetStop()?.reason).toBe('step_cap');

    const stopped = events.find((e) => e.type === 'budget_stopped');
    expect(stopped?.type).toBe('budget_stopped');
    if (stopped?.type === 'budget_stopped') {
      expect(RunBudgetStopInfoSchema.safeParse(stopped.budgetStop).success).toBe(
        true,
      );
      expect(stopped.budgetStop).toMatchObject({
        reason: 'step_cap',
        stepsUsed: 1,
        stepCap: 1,
        spendCapUsd: 2,
      });
    }
    expect(events.some((e) => e.type === 'completed')).toBe(false);
  });

  it('Timeout or Abort from subagent (agent_id) hook latches loop stop and aborts parent query with zero further turns', async () => {
    let subagentHookResult: unknown;
    let parentAbortedImmediately = false;
    let sawCombinedSignalAbort = false;

    const fakeQueryFn: SdkQueryFn = ({ options }) => {
      const preHook = options?.hooks?.PreToolUse?.[0]?.hooks?.[0] as HookCallback;
      const postFailHook = options?.hooks?.PostToolUseFailure?.[0]?.hooks?.[0] as HookCallback;
      const postOkHook = options?.hooks?.PostToolUse?.[0]?.hooks?.[0] as HookCallback;
      const hookAbort = new AbortController();

      async function* stream(): AsyncGenerator<SDKMessage> {
        // Main lane succeeds after 1 failure (resets main error streak)
        await postFailHook(
          makePostToolFailureInput({ tool_name: 'exec', tool_use_id: 'm1' }),
          'm1',
          { signal: hookAbort.signal },
        );
        await postOkHook(
          makePostToolInput({ tool_name: 'exec', tool_use_id: 'm2' }),
          'm2',
          { signal: hookAbort.signal },
        );

        // Subagent lane hits 2 consecutive errors (custom threshold = 2)
        await postFailHook(
          makePostToolFailureInput({ tool_name: 'exec', tool_use_id: 's1', agent_id: 'sub-worker-1' }),
          's1',
          { signal: hookAbort.signal },
        );
        await postFailHook(
          makePostToolFailureInput({ tool_name: 'exec', tool_use_id: 's2', agent_id: 'sub-worker-1' }),
          's2',
          { signal: hookAbort.signal },
        );

        // Subagent attempts next tool call -> pauses -> hookSignal aborts mid-approval!
        const hookPromise = preHook(
          makePreToolInput({
            tool_name: 'exec',
            tool_input: { cmd: 'retry' },
            tool_use_id: 's3',
            agent_id: 'sub-worker-1',
          }),
          's3',
          { signal: hookAbort.signal },
        );
        await Promise.resolve();
        hookAbort.abort();

        subagentHookResult = await hookPromise;
        parentAbortedImmediately = options?.abortController?.signal.aborted === true;

        // Even if fake stream attempts to yield another assistant chunk, runner must not emit it
        yield {
          type: 'stream_event',
          session_id: 'sdk-sess-1',
          uuid: 'u-after-stop',
          event: {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'SHOULD_NOT_EMIT' },
          },
        } as unknown as SDKMessage;
      }

      const gen = stream() as unknown as Query;
      gen.close = () => {};
      return gen;
    };

    const guard = new RunBudgetGuard({
      maxSteps: 20,
      maxSpendUsd: null,
      loopThresholds: { consecutiveErrorThreshold: 2 },
      requestApproval: (req) =>
        new Promise<'continue' | 'stop'>((resolve) => {
          req.signal.addEventListener(
            'abort',
            () => {
              sawCombinedSignalAbort = true;
              resolve('stop');
            },
            { once: true },
          );
        }),
    });

    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
    const events: InferenceStreamEvent[] = [];
    for await (const ev of runner.runTurn(
      createFakeRequest({ runBudgetGuard: guard }),
    )) {
      events.push(ev);
    }

    expect(sawCombinedSignalAbort).toBe(true);
    expect(subagentHookResult).toEqual({
      continue: false,
      stopReason: expect.stringContaining('consecutive tool failures'),
    });
    expect(parentAbortedImmediately).toBe(true);
    expect(events.some((e) => e.type === 'text_delta')).toBe(false);
    expect(events.some((e) => e.type === 'completed')).toBe(false);

    const stopped = events.find((e) => e.type === 'budget_stopped');
    expect(stopped?.type).toBe('budget_stopped');
    if (stopped?.type === 'budget_stopped') {
      expect(stopped.budgetStop.reason).toBe('loop_consecutive_errors');
    }
  });

  it('maps error_max_budget_usd to spend_cap and reports estimatedCostUsd only on fresh sessions', async () => {
    const runWithResume = async (resumeSessionId: string | null) => {
      const fakeQueryFn: SdkQueryFn = () => {
        async function* stream(): AsyncGenerator<SDKMessage> {
          yield {
            type: 'result',
            subtype: 'error_max_budget_usd',
            is_error: true,
            num_turns: 3,
            total_cost_usd: resumeSessionId === null ? 0.52 : 18.75,
            errors: ['Max budget reached'],
            session_id: resumeSessionId ?? 'sdk-fresh-1',
            uuid: 'u-err',
          } as unknown as SDKMessage;
        }
        const gen = stream() as unknown as Query;
        gen.close = () => {};
        return gen;
      };

      const guard = new RunBudgetGuard({ maxSteps: 20, maxSpendUsd: 0.5 });
      const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
      const events: InferenceStreamEvent[] = [];
      for await (const ev of runner.runTurn(
        createFakeRequest({ resumeSessionId, runBudgetGuard: guard }),
      )) {
        events.push(ev);
      }
      return { events, guard };
    };

    const fresh = await runWithResume(null);
    const freshStop = fresh.events.find((e) => e.type === 'budget_stopped');
    expect(freshStop?.type).toBe('budget_stopped');
    if (freshStop?.type === 'budget_stopped') {
      expect(RunBudgetStopInfoSchema.safeParse(freshStop.budgetStop).success).toBe(
        true,
      );
      expect(freshStop.budgetStop).toMatchObject({
        reason: 'spend_cap',
        spendCapUsd: 0.5,
        estimatedCostUsd: 0.52,
      });
      expect(freshStop.estimatedCostUsd).toBe(0.52);
    }
    expect(fresh.guard.getBudgetStop()?.estimatedCostUsd).toBe(0.52);
    expect(fresh.events.some((e) => e.type === 'completed')).toBe(false);

    const resumed = await runWithResume('sdk-existing-9');
    const resumedStop = resumed.events.find((e) => e.type === 'budget_stopped');
    expect(resumedStop?.type).toBe('budget_stopped');
    if (resumedStop?.type === 'budget_stopped') {
      expect(RunBudgetStopInfoSchema.safeParse(resumedStop.budgetStop).success).toBe(
        true,
      );
      expect(resumedStop.budgetStop.reason).toBe('spend_cap');
      expect(resumedStop.budgetStop.spendCapUsd).toBe(0.5);
      expect(resumedStop.budgetStop.estimatedCostUsd).toBeUndefined();
      expect(resumedStop.estimatedCostUsd).toBeUndefined();
    }
    expect(resumed.guard.getBudgetStop()?.estimatedCostUsd).toBeUndefined();
  });

  it('maps error_max_turns to explicit turn_cap rather than step_cap', async () => {
    const fakeQueryFn: SdkQueryFn = () => {
      async function* stream(): AsyncGenerator<SDKMessage> {
        yield {
          type: 'result',
          subtype: 'error_max_turns',
          is_error: true,
          num_turns: 40,
          total_cost_usd: 0.19,
          errors: ['Max turns reached'],
          session_id: 'sdk-sess-1',
          uuid: 'u-turns',
        } as unknown as SDKMessage;
      }
      const gen = stream() as unknown as Query;
      gen.close = () => {};
      return gen;
    };

    const guard = new RunBudgetGuard({ maxSteps: 50, maxSpendUsd: null });
    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
    const events: InferenceStreamEvent[] = [];
    for await (const ev of runner.runTurn(
      createFakeRequest({ resumeSessionId: null, runBudgetGuard: guard }),
    )) {
      events.push(ev);
    }

    const stop = events.find((e) => e.type === 'budget_stopped');
    expect(stop?.type).toBe('budget_stopped');
    if (stop?.type === 'budget_stopped') {
      expect(stop.budgetStop.reason).toBe('turn_cap');
      expect(stop.budgetStop.estimatedCostUsd).toBe(0.19);
      expect(RunBudgetStopInfoSchema.safeParse(stop.budgetStop).success).toBe(
        true,
      );
    }
    expect(guard.getBudgetStop()?.reason).toBe('turn_cap');
    expect(events.some((e) => e.type === 'completed')).toBe(false);
  });
});
