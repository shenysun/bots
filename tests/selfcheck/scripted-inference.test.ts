import type {
  BotsSessionStore,
  InferenceRunRequest,
  InferenceStreamEvent,
} from '@bots/server/testing';
import { describe, expect, it, vi } from 'vitest';
import { ScriptedInferenceRunner } from '../kit/scripted-inference.js';

function createRequest(
  userMessage: string,
  invokeSelfConfig: InferenceRunRequest['selfConfigTools']['invoke'],
  overrides: Partial<
    Pick<
      InferenceRunRequest,
      'canUseTool' | 'onExternalContentRead' | 'signal' | 'computerTools'
    >
  > = {},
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
