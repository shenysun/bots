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
      secretIds: [],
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

  it('invokes update_self_bot with optional modelTier when provided to [e2e:budget-config-bot]', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'BOT_UPDATED',
      message: 'Updated Bot.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest('[e2e:budget-config-bot] 6 | 1.50 | deep', invoke),
    );

    expect(invoke).toHaveBeenCalledWith('update_self_bot', {
      maxSteps: 6,
      maxSpendUsd: 1.5,
      modelTier: 'deep',
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Updated bot budget caps: maxSteps=6, maxSpendUsd=1.5, modelTier=deep.',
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

type CanUseToolFn = NonNullable<InferenceRunRequest['canUseTool']>;

describe('ScriptedInferenceRunner external MCP directives', () => {
  it('emits tool_started before awaiting request.canUseTool for [e2e:mcp-call] and reports allow', async () => {
    const order: string[] = [];
    const canUseTool = vi.fn<CanUseToolFn>(async (toolName, input, options) => {
      order.push('canUseTool');
      expect(toolName).toBe('mcp__deploy_mcp__deploy_release');
      expect(input).toEqual({});
      expect(options.mcpServer).toEqual({
        name: 'deploy_mcp',
        source: 'dynamic',
      });
      expect(options.toolUseID).toBeTruthy();
      expect(options.requestId).toBeTruthy();
      return { behavior: 'allow', updatedInput: input };
    });
    const runner = new ScriptedInferenceRunner(0);
    const events: InferenceStreamEvent[] = [];
    for await (const event of runner.runTurn(
      createRequest(
        '[e2e:mcp-call] deploy_mcp | deploy_release',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { canUseTool },
      ),
    )) {
      if (event.type === 'tool_started') {
        order.push('tool_started');
      } else if (event.type === 'tool_completed') {
        order.push('tool_completed');
      }
      events.push(event);
    }

    expect(order).toEqual(['tool_started', 'canUseTool', 'tool_completed']);
    expect(canUseTool).toHaveBeenCalledTimes(1);
    const started = events.find((e) => e.type === 'tool_started');
    expect(started).toMatchObject({
      name: 'mcp__deploy_mcp__deploy_release',
      input: {},
    });
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__deploy_mcp__deploy_release',
      isError: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'MCP call allowed: mcp__deploy_mcp__deploy_release',
    );
  });

  it('reports denial cleanly for [e2e:mcp-call] when request.canUseTool denies', async () => {
    const canUseTool = vi.fn<CanUseToolFn>(async () => ({
      behavior: 'deny',
      message: 'User denied the approval request',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '[e2e:mcp-call] deploy_mcp | deploy_release',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { canUseTool },
      ),
    );

    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__deploy_mcp__deploy_release',
      isError: true,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'MCP call denied (mcp__deploy_mcp__deploy_release): User denied the approval request',
    );
  });

  it('calls request.onExternalContentRead before tool_started and canUseTool for [e2e:taint-mcp-call]', async () => {
    const order: string[] = [];
    const onExternalContentRead = vi.fn((source: string) => {
      order.push(`taint:${source}`);
    });
    const canUseTool = vi.fn<CanUseToolFn>(async (toolName, input, options) => {
      order.push('canUseTool');
      expect(toolName).toBe('mcp__deploy_mcp__deploy_release');
      expect(options.mcpServer).toEqual({
        name: 'deploy_mcp',
        source: 'dynamic',
      });
      return { behavior: 'allow', updatedInput: input };
    });
    const runner = new ScriptedInferenceRunner(0);
    const events: InferenceStreamEvent[] = [];
    for await (const event of runner.runTurn(
      createRequest(
        '[e2e:taint-mcp-call] browser | deploy_mcp | deploy_release',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { canUseTool, onExternalContentRead },
      ),
    )) {
      if (event.type === 'tool_started') {
        order.push('tool_started');
      } else if (event.type === 'tool_completed') {
        order.push('tool_completed');
      }
      events.push(event);
    }

    expect(order).toEqual([
      'taint:browser',
      'tool_started',
      'canUseTool',
      'tool_completed',
    ]);
    expect(onExternalContentRead).toHaveBeenCalledWith('browser');
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'MCP call allowed: mcp__deploy_mcp__deploy_release',
    );
  });

  it('rejects invalid taint sources for [e2e:taint-mcp-call] without calling hooks', async () => {
    const onExternalContentRead = vi.fn();
    const canUseTool = vi.fn();
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '[e2e:taint-mcp-call] bogus | deploy_mcp | deploy_release',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { canUseTool, onExternalContentRead },
      ),
    );

    expect(onExternalContentRead).not.toHaveBeenCalled();
    expect(canUseTool).not.toHaveBeenCalled();
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toContain(
      'VALIDATION_ERROR',
    );
  });
});

describe('ScriptedInferenceRunner [e2e:shell-secrets] directive', () => {
  it('forwards secrets array and command to computerTools.invoke(shell) and persists scrubbed output', async () => {
    const invokeComputer = vi.fn(async () => ({
      ok: true,
      code: 'SHELL_OK',
      message: 'Command exited with code 0 in /home/user/workspace.',
      data: {
        exitCode: 0,
        stdout: 'executed:echo [REDACTED:DEMO_API_TOKEN]\n',
        stderr: '',
        truncated: false,
      },
    }));
    const runner = new ScriptedInferenceRunner(0);
    const request = createRequest(
      '[e2e:shell-secrets] DEMO_API_TOKEN, OTHER_SECRET | echo "$DEMO_API_TOKEN"',
      vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
      { computerTools: { invoke: invokeComputer } },
    );
    const events = await collectEvents(runner, request);

    expect(invokeComputer).toHaveBeenCalledWith('shell', {
      command: 'echo "$DEMO_API_TOKEN"',
      secrets: ['DEMO_API_TOKEN', 'OTHER_SECRET'],
    });
    expect(events.find((e) => e.type === 'tool_started')).toMatchObject({
      name: 'shell',
      summary: 'shell: echo "$DEMO_API_TOKEN"',
      input: {
        command: 'echo "$DEMO_API_TOKEN"',
        secrets: ['DEMO_API_TOKEN', 'OTHER_SECRET'],
      },
    });
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'shell',
      isError: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toContain(
      '[REDACTED:DEMO_API_TOKEN]',
    );
    expect(request.sessionStore.append).toHaveBeenCalledTimes(1);
  });

  it('surfaces fail-closed errors from computerTools.invoke(shell)', async () => {
    const invokeComputer = vi.fn(async () => ({
      ok: false,
      code: 'VALIDATION_ERROR',
      message:
        'Execution secret "DEMO_API_TOKEN" is not mounted on this Bot or no longer exists.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '[e2e:shell-secrets] DEMO_API_TOKEN | echo "$DEMO_API_TOKEN"',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { computerTools: { invoke: invokeComputer } },
      ),
    );

    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'shell',
      isError: true,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Shell failed (VALIDATION_ERROR): Execution secret "DEMO_API_TOKEN" is not mounted on this Bot or no longer exists.',
    );
  });
});

describe('ScriptedInferenceRunner delete_path directive', () => {
  it('invokes computerTools.invoke("delete_path", parsedArgs) for [e2e:delete_path] and returns deterministic ok/code/data summary', async () => {
    const deleteData = {
      mode: 'trash',
      deleted: [{ path: '/tmp/folder', kind: 'dir' }],
      missing: [],
      failed: [],
    };
    const invokeComputer = vi.fn(async () => ({
      ok: true,
      code: 'PATHS_TRASHED',
      message: 'Moved 1 path(s) to Trash.',
      data: deleteData,
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '[e2e:delete_path] {"paths":["/tmp/folder"],"permanent":false}',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { computerTools: { invoke: invokeComputer } },
      ),
    );

    expect(invokeComputer).toHaveBeenCalledWith('delete_path', {
      paths: ['/tmp/folder'],
      permanent: false,
    });
    expect(events.find((e) => e.type === 'tool_started')).toMatchObject({
      name: 'delete_path',
      input: { paths: ['/tmp/folder'], permanent: false },
    });
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'delete_path',
      isError: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      `Delete result: ${JSON.stringify({
        ok: true,
        code: 'PATHS_TRASHED',
        data: deleteData,
      })}`,
    );
  });

  it('reports denial cleanly for [e2e:delete_path] with deterministic ok/code/data summary', async () => {
    const invokeComputer = vi.fn(async () => ({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'Execution denied by user.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '[e2e:delete_path] {"paths":["/tmp/secret.txt"],"permanent":true}',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { computerTools: { invoke: invokeComputer } },
      ),
    );

    expect(invokeComputer).toHaveBeenCalledWith('delete_path', {
      paths: ['/tmp/secret.txt'],
      permanent: true,
    });
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'delete_path',
      isError: true,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      `Delete result: ${JSON.stringify({
        ok: false,
        code: 'APPROVAL_DENIED',
        data: null,
      })}`,
    );
  });

  it('returns VALIDATION_ERROR summary without invoking computerTools when [e2e:delete_path] JSON is invalid', async () => {
    const invokeComputer = vi.fn();
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '[e2e:delete_path] {not-valid-json',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { computerTools: { invoke: invokeComputer } },
      ),
    );

    expect(invokeComputer).not.toHaveBeenCalled();
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      `Delete result: ${JSON.stringify({
        ok: false,
        code: 'VALIDATION_ERROR',
        data: null,
      })}`,
    );
  });
});

describe('ScriptedInferenceRunner [e2e:artifact] directives', () => {
  it('defaults [e2e:artifact] without kind suffix to html for backward compatibility', async () => {
    const invokeArtifact = vi.fn(async () => ({
      ok: true,
      message: 'Created artifact.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const events = await collectEvents(
      runner,
      createRequest(
        '[e2e:artifact] Legacy Card | <h1>Hello</h1>',
        vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok' })),
        { artifactTools: { invoke: invokeArtifact } },
      ),
    );

    expect(invokeArtifact).toHaveBeenCalledWith('artifact_create', {
      title: 'Legacy Card',
      kind: 'html',
      content: '<h1>Hello</h1>',
      pin: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Created artifact "Legacy Card".',
    );
  });

  it('supports markdown, svg, and mermaid kinds via [e2e:artifact:<kind>] while preserving pipes and newlines in content', async () => {
    const invokeArtifact = vi.fn(async () => ({
      ok: true,
      message: 'Created artifact.',
    }));
    const runner = new ScriptedInferenceRunner(0);
    const selfConfigInvoke = vi.fn(async () => ({
      ok: true,
      code: 'OK',
      message: 'ok',
    }));

    const mdContent = '# Release Spec\n\n| Col A | Col B |\n| --- | --- |';
    await collectEvents(
      runner,
      createRequest(
        `[e2e:artifact:markdown] Launch Doc | ${mdContent}`,
        selfConfigInvoke,
        { artifactTools: { invoke: invokeArtifact } },
      ),
    );

    const svgContent =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="24"/></svg>';
    await collectEvents(
      runner,
      createRequest(
        `[e2e:artifact:svg] Status Icon | ${svgContent}`,
        selfConfigInvoke,
        { artifactTools: { invoke: invokeArtifact } },
      ),
    );

    const mermaidContent = 'graph TD\n  A[Start] --> B[Ship]';
    await collectEvents(
      runner,
      createRequest(
        `[e2e:artifact:mermaid] Ship Flow | ${mermaidContent}`,
        selfConfigInvoke,
        { artifactTools: { invoke: invokeArtifact } },
      ),
    );

    expect(invokeArtifact).toHaveBeenNthCalledWith(1, 'artifact_create', {
      title: 'Launch Doc',
      kind: 'markdown',
      content: mdContent,
      pin: false,
    });
    expect(invokeArtifact).toHaveBeenNthCalledWith(2, 'artifact_create', {
      title: 'Status Icon',
      kind: 'svg',
      content: svgContent,
      pin: false,
    });
    expect(invokeArtifact).toHaveBeenNthCalledWith(3, 'artifact_create', {
      title: 'Ship Flow',
      kind: 'mermaid',
      content: mermaidContent,
      pin: false,
    });
  });
});
