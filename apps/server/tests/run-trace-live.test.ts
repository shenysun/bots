import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  BotDto,
  ChatMessageDto,
  ExecutionTargetRef,
  ToolCallProjection,
  WsEventFrame,
} from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type {
  ExecutionTargetRouter,
  ResolvedExecutionTarget,
} from '../src/execution/execution-target-router.js';
import {
  ClaudeSdkInferenceRunner,
  computeAllowedTools,
  computeDisallowedTools,
  type SdkQueryFn,
} from '../src/orchestrator/claude-sdk-runner.js';
import { RunBuffer } from '../src/orchestrator/run-buffer.js';
import {
  applyRunEvent,
  createActiveRun,
  EMPTY_RUN_PROJECTION,
  enrichRunEvent,
  mergeProjectionToolCalls,
  stopRunningToolCalls,
  toRunEnvelope,
  type OpenedRun,
} from '../src/orchestrator/run-state.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { BotsSessionStore } from '../src/transcript/session-store.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';

const CLOUD_TARGET: ExecutionTargetRef = {
  kind: 'cloud_sandbox',
  label: 'Cloud Sandbox',
};

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  const now = '2026-12-25T10:00:00.000Z';
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Prime',
    description: 'Default bot',
    avatar: 'sparkles',
    systemPrompt: 'You are helpful.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeCloudResolved(): ResolvedExecutionTarget {
  return {
    kind: 'cloud_sandbox',
    targetKey: 'cloud_sandbox:bot-1',
    available: true,
    target: {} as ResolvedExecutionTarget['target'],
    promptContext: { kind: 'cloud_sandbox', botId: 'bot-1' },
  };
}

function makeDesktopResolved(): ResolvedExecutionTarget {
  return {
    kind: 'desktop_host',
    targetKey: 'desktop_host:m-mac',
    available: true,
    target: {} as ResolvedExecutionTarget['target'],
    promptContext: {
      kind: 'desktop_host',
      available: true,
      label: 'MacBook Pro',
      platform: 'darwin',
      arch: 'arm64',
      defaultCwd: '/Users/dev',
    },
    machineId: 'm-mac',
    machineLabel: 'MacBook Pro',
  };
}

function makeOpenedRun(
  resolvedExecutionTarget: ResolvedExecutionTarget | null = makeCloudResolved(),
): OpenedRun {
  const bot = makeBot();
  const active = createActiveRun(
    {
      runId: 'run-1',
      sessionId: 'bot-1',
      userId: 'user-1',
      botId: bot.id,
      bot,
      systemPrompt: bot.systemPrompt,
      prompt: 'Check status',
      sdkSessionId: null,
    },
    new RunBuffer(100),
  );
  return {
    ...active,
    claudeConfigDir: '/tmp/bots-test',
    baselineEntryCount: 0,
    resolvedExecutionTarget,
  };
}

describe('enrichRunEvent, idempotent tool_started upsert, and toRunEnvelope', () => {
  it('enriches tool_started and tool_completed with timestamps, durationMs, and canonical Execution Target', () => {
    let run = makeOpenedRun(makeCloudResolved());

    const enrichedStart = enrichRunEvent(
      run,
      {
        type: 'tool_started',
        toolCallId: 'tool-1',
        name: 'mcp__computer__shell',
        summary: 'mcp__computer__shell',
        input: {},
      },
      '2026-12-25T10:00:01.000Z',
    );
    expect(enrichedStart).toEqual({
      type: 'tool_started',
      toolCallId: 'tool-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell',
      input: {},
      startedAt: '2026-12-25T10:00:01.000Z',
      executionTarget: CLOUD_TARGET,
    });
    expect(toRunEnvelope(enrichedStart, run)).toEqual({
      event: 'chat.tool.started',
      payload: {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tool-1',
        name: 'mcp__computer__shell',
        summary: 'mcp__computer__shell',
        input: {},
        startedAt: '2026-12-25T10:00:01.000Z',
        executionTarget: CLOUD_TARGET,
      },
    });

    run = { ...run, projection: applyRunEvent(run.projection, enrichedStart) };
    expect(run.projection.toolCalls).toEqual([
      {
        id: 'tool-1',
        name: 'mcp__computer__shell',
        status: 'running',
        summary: 'mcp__computer__shell',
        input: {},
        startedAt: '2026-12-25T10:00:01.000Z',
        executionTarget: CLOUD_TARGET,
      },
    ]);

    // Refresh preserves original startedAt and upserts in place
    const enrichedRefresh = enrichRunEvent(
      run,
      {
        type: 'tool_started',
        toolCallId: 'tool-1',
        name: 'mcp__computer__shell',
        summary: 'mcp__computer__shell: ls -la',
        input: { command: 'ls -la' },
      },
      '2026-12-25T10:00:02.500Z',
    );
    expect(enrichedRefresh).toEqual({
      type: 'tool_started',
      toolCallId: 'tool-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: ls -la',
      input: { command: 'ls -la' },
      startedAt: '2026-12-25T10:00:01.000Z',
      executionTarget: CLOUD_TARGET,
    });
    run = { ...run, projection: applyRunEvent(run.projection, enrichedRefresh) };
    expect(run.projection.toolCalls).toHaveLength(1);
    expect(run.projection.toolCalls[0]).toMatchObject({
      id: 'tool-1',
      summary: 'mcp__computer__shell: ls -la',
      input: { command: 'ls -la' },
      startedAt: '2026-12-25T10:00:01.000Z',
      executionTarget: CLOUD_TARGET,
    });

    // Completion stamps completedAt, computes durationMs from original startedAt, preserves executionTarget
    const enrichedComplete = enrichRunEvent(
      run,
      {
        type: 'tool_completed',
        toolCallId: 'tool-1',
        name: 'mcp__computer__shell',
        summary: 'mcp__computer__shell: ls -la',
        input: { command: 'ls -la' },
        output: 'README.md',
        isError: false,
      },
      '2026-12-25T10:00:03.250Z',
    );
    expect(enrichedComplete).toEqual({
      type: 'tool_completed',
      toolCallId: 'tool-1',
      name: 'mcp__computer__shell',
      summary: 'mcp__computer__shell: ls -la',
      input: { command: 'ls -la' },
      output: 'README.md',
      isError: false,
      completedAt: '2026-12-25T10:00:03.250Z',
      durationMs: 2250,
      executionTarget: CLOUD_TARGET,
    });
    expect(toRunEnvelope(enrichedComplete, run)).toEqual({
      event: 'chat.tool.completed',
      payload: {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tool-1',
        name: 'mcp__computer__shell',
        summary: 'mcp__computer__shell: ls -la',
        input: { command: 'ls -la' },
        output: 'README.md',
        isError: false,
        completedAt: '2026-12-25T10:00:03.250Z',
        durationMs: 2250,
        executionTarget: CLOUD_TARGET,
      },
    });

    run = { ...run, projection: applyRunEvent(run.projection, enrichedComplete) };
    expect(run.projection.toolCalls[0]).toEqual({
      id: 'tool-1',
      name: 'mcp__computer__shell',
      status: 'completed',
      summary: 'mcp__computer__shell: ls -la',
      input: { command: 'ls -la' },
      output: 'README.md',
      isError: false,
      startedAt: '2026-12-25T10:00:01.000Z',
      completedAt: '2026-12-25T10:00:03.250Z',
      durationMs: 2250,
      executionTarget: CLOUD_TARGET,
    });
  });

  it('attaches Desktop Host target for computer tools and omits executionTarget for non-execution tools', () => {
    const run = makeOpenedRun(makeDesktopResolved());

    const desktopTool = enrichRunEvent(
      run,
      { type: 'tool_started', toolCallId: 'tool-d', name: 'read_file', summary: 'read_file: package.json' },
      '2026-12-25T10:00:05.000Z',
    );
    expect(desktopTool).toEqual({
      type: 'tool_started',
      toolCallId: 'tool-d',
      name: 'read_file',
      summary: 'read_file: package.json',
      startedAt: '2026-12-25T10:00:05.000Z',
      executionTarget: { kind: 'desktop_host', label: 'MacBook Pro', machineId: 'm-mac' },
    });

    const nonExecTool = enrichRunEvent(
      run,
      { type: 'tool_started', toolCallId: 'tool-web', name: 'WebSearch', summary: 'WebSearch: vitest' },
      '2026-12-25T10:00:06.000Z',
    );
    expect(nonExecTool).toEqual({
      type: 'tool_started',
      toolCallId: 'tool-web',
      name: 'WebSearch',
      summary: 'WebSearch: vitest',
      startedAt: '2026-12-25T10:00:06.000Z',
    });
    expect('executionTarget' in nonExecTool).toBe(false);

    const textEvent: InferenceStreamEvent = { type: 'text_delta', delta: 'hi' };
    expect(enrichRunEvent(run, textEvent, '2026-12-25T10:00:07.000Z')).toBe(textEvent);
  });

  it('preserves invocation order when upserting an earlier tool call', () => {
    let projection = applyRunEvent(EMPTY_RUN_PROJECTION, {
      type: 'tool_started',
      toolCallId: 'tool-a',
      name: 'shell',
      summary: 'shell',
      startedAt: '2026-12-25T10:00:01.000Z',
    });
    projection = applyRunEvent(projection, {
      type: 'tool_started',
      toolCallId: 'tool-b',
      name: 'read_file',
      summary: 'read_file',
      startedAt: '2026-12-25T10:00:02.000Z',
    });
    projection = applyRunEvent(projection, {
      type: 'tool_started',
      toolCallId: 'tool-a',
      name: 'shell',
      summary: 'shell: pwd',
      input: { command: 'pwd' },
      startedAt: '2026-12-25T10:00:09.000Z',
    });

    expect(projection.toolCalls.map((t) => t.id)).toEqual(['tool-a', 'tool-b']);
    expect(projection.toolCalls[0]).toEqual({
      id: 'tool-a',
      name: 'shell',
      status: 'running',
      summary: 'shell: pwd',
      input: { command: 'pwd' },
      startedAt: '2026-12-25T10:00:01.000Z',
    });
  });
});

describe('stopRunningToolCalls stop timing', () => {
  it('stamps completedAt and durationMs on running and awaiting_approval tools without altering settled tools', () => {
    const tools: ToolCallProjection[] = [
      {
        id: 't-done',
        name: 'shell',
        status: 'completed',
        summary: 'shell: echo ok',
        startedAt: '2026-12-25T10:00:00.000Z',
        completedAt: '2026-12-25T10:00:01.000Z',
        durationMs: 1000,
      },
      {
        id: 't-running',
        name: 'shell',
        status: 'running',
        summary: 'shell: sleep 30',
        startedAt: '2026-12-25T10:00:02.000Z',
        executionTarget: CLOUD_TARGET,
      },
      {
        id: 't-approval',
        name: 'mcp__computer__shell',
        status: 'awaiting_approval',
        summary: 'mcp__computer__shell: rm -rf tmp',
        startedAt: '2026-12-25T10:00:03.500Z',
        approval: {
          approvalId: 'apr-1',
          category: 'shell',
          machineId: 'm-mac',
          machineLabel: 'MacBook Pro',
          toolName: 'mcp__computer__shell',
          summary: 'rm -rf tmp',
          expiresAt: '2026-12-25T10:05:00.000Z',
        },
      },
      { id: 't-no-start', name: 'read_file', status: 'running', summary: 'read_file: foo.ts' },
    ];

    const stoppedAt = '2026-12-25T10:00:06.000Z';
    const stopped = stopRunningToolCalls(tools, stoppedAt);

    expect(stopped[0]).toBe(tools[0]);
    expect(stopped[1]).toEqual({
      id: 't-running',
      name: 'shell',
      status: 'cancelled',
      summary: 'shell: sleep 30',
      startedAt: '2026-12-25T10:00:02.000Z',
      completedAt: stoppedAt,
      durationMs: 4000,
      executionTarget: CLOUD_TARGET,
    });
    expect(stopped[2]).toEqual({
      id: 't-approval',
      name: 'mcp__computer__shell',
      status: 'cancelled',
      summary: 'mcp__computer__shell: rm -rf tmp',
      startedAt: '2026-12-25T10:00:03.500Z',
      completedAt: stoppedAt,
      durationMs: 2500,
      approval: {
        approvalId: 'apr-1',
        category: 'shell',
        machineId: 'm-mac',
        machineLabel: 'MacBook Pro',
        toolName: 'mcp__computer__shell',
        summary: 'rm -rf tmp',
        expiresAt: '2026-12-25T10:05:00.000Z',
        outcome: 'cancelled',
      },
    });
    expect(stopped[3]).toEqual({
      id: 't-no-start',
      name: 'read_file',
      status: 'cancelled',
      summary: 'read_file: foo.ts',
      completedAt: stoppedAt,
    });
    expect('durationMs' in stopped[3]!).toBe(false);
  });
});

describe('mergeProjectionToolCalls and orchestrator publishRunEvent + pumpTurn integration', () => {
  it('merges enriched trace fields by id onto completed message toolCalls immutably', () => {
    const projectionTools: ToolCallProjection[] = [
      {
        id: 'tc-1',
        name: 'mcp__computer__shell',
        status: 'completed',
        summary: 'mcp__computer__shell: echo hi',
        input: { command: 'echo hi' },
        output: 'hi',
        isError: false,
        startedAt: '2026-12-25T10:00:01.000Z',
        completedAt: '2026-12-25T10:00:02.500Z',
        durationMs: 1500,
        executionTarget: CLOUD_TARGET,
      },
      {
        id: 'tc-2',
        name: 'WebSearch',
        status: 'completed',
        summary: 'WebSearch: vitest',
        startedAt: '2026-12-25T10:00:03.000Z',
        completedAt: '2026-12-25T10:00:03.200Z',
        durationMs: 200,
      },
    ];
    const bareCompleted: ChatMessageDto = {
      id: 'msg-1',
      role: 'assistant',
      content: 'Done.',
      toolCalls: [
        {
          id: 'tc-1',
          name: 'mcp__computer__shell',
          status: 'completed',
          summary: 'mcp__computer__shell: echo hi',
          input: { command: 'echo hi' },
          output: 'hi',
          isError: false,
        },
        { id: 'tc-2', name: 'WebSearch', status: 'completed', summary: 'WebSearch: vitest', output: 'results' },
      ],
      createdAt: '2026-12-25T10:00:04.000Z',
    };

    const merged = mergeProjectionToolCalls(bareCompleted, projectionTools);
    expect(merged.toolCalls).toEqual([
      {
        id: 'tc-1',
        name: 'mcp__computer__shell',
        status: 'completed',
        summary: 'mcp__computer__shell: echo hi',
        input: { command: 'echo hi' },
        output: 'hi',
        isError: false,
        startedAt: '2026-12-25T10:00:01.000Z',
        completedAt: '2026-12-25T10:00:02.500Z',
        durationMs: 1500,
        executionTarget: CLOUD_TARGET,
      },
      {
        id: 'tc-2',
        name: 'WebSearch',
        status: 'completed',
        summary: 'WebSearch: vitest',
        output: 'results',
        startedAt: '2026-12-25T10:00:03.000Z',
        completedAt: '2026-12-25T10:00:03.200Z',
        durationMs: 200,
      },
    ]);
    expect(bareCompleted.toolCalls![0]!.startedAt).toBeUndefined();
    expect(merged.toolCalls![0]!.executionTarget).not.toBe(CLOUD_TARGET);

    const withoutTools: ChatMessageDto = {
      id: 'msg-2',
      role: 'assistant',
      content: 'Fallback.',
      createdAt: '2026-12-25T10:00:04.000Z',
    };
    const filled = mergeProjectionToolCalls(withoutTools, projectionTools);
    expect(filled.toolCalls).toEqual(projectionTools);
    expect(filled.toolCalls![0]!.executionTarget).not.toBe(CLOUD_TARGET);
    expect(mergeProjectionToolCalls(bareCompleted, [])).toBe(bareCompleted);
  });

  it('enriches live events in publishRunEvent and preserves trace fields through pumpTurn completion', async () => {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'trace-live@bots.local',
      passwordHash: 'hash',
      displayName: 'Trace Tester',
    });
    await repository.updateBot(defaultBot.id, user.id, {
      executionEnabled: true,
      targetPreference: 'cloud_only',
    });

    const frames: WsEventFrame[] = [];
    const registry = {
      broadcastFrame: (_userId: string, frame: WsEventFrame) => { frames.push(frame); },
      broadcastToUser: vi.fn(),
    } as unknown as WsConnectionRegistry;
    const executionTargetRouter = {
      resolveForTurn: vi.fn(async () => makeCloudResolved()),
      broadcastStatus: vi.fn(async () => {}),
    } as unknown as ExecutionTargetRouter;

    const runner: InferenceRunner = {
      async *runTurn() {
        yield { type: 'tool_started', toolCallId: 'tool-live-1', name: 'mcp__computer__shell', summary: 'mcp__computer__shell', input: {} };
        yield { type: 'tool_started', toolCallId: 'tool-live-1', name: 'mcp__computer__shell', summary: 'mcp__computer__shell: uname -a', input: { command: 'uname -a' } };
        yield { type: 'tool_completed', toolCallId: 'tool-live-1', name: 'mcp__computer__shell', summary: 'mcp__computer__shell: uname -a', input: { command: 'uname -a' }, output: 'Linux sandbox', isError: false };
        yield {
          type: 'completed',
          message: {
            id: 'assistant-msg-1',
            role: 'assistant',
            content: 'Running Linux sandbox.',
            toolCalls: [{ id: 'tool-live-1', name: 'mcp__computer__shell', status: 'completed', summary: 'mcp__computer__shell: uname -a', input: { command: 'uname -a' }, output: 'Linux sandbox', isError: false }],
            createdAt: new Date().toISOString(),
          },
        };
      },
    };

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
    const orchestrator = new SessionOrchestrator({
      repository,
      sessionStore: new BotsSessionStore(repository),
      runner,
      registry,
      model: 'claude-sonnet-4-5',
      logger,
      executionTargetRouter,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      staleThresholdMs: 300_000,
      sweepIntervalMs: 60_000,
      bufferRetentionMs: 60_000,
    });

    try {
      await orchestrator.startChatTurn({ sessionId: defaultBot.id, userId: user.id, content: 'Check kernel' });
      await vi.waitFor(() => {
        expect(frames.some((frame) => frame.event === 'chat.run.completed')).toBe(true);
      });

      const startedFrames = frames.filter((frame) => frame.event === 'chat.tool.started');
      expect(startedFrames).toHaveLength(2);
      const firstStarted = startedFrames[0]!.payload as Record<string, unknown>;
      const refreshStarted = startedFrames[1]!.payload as Record<string, unknown>;
      expect(typeof firstStarted.startedAt).toBe('string');
      expect(refreshStarted.startedAt).toBe(firstStarted.startedAt);
      expect(refreshStarted.summary).toBe('mcp__computer__shell: uname -a');
      expect(firstStarted.executionTarget).toEqual(CLOUD_TARGET);

      const completedTool = frames.find((frame) => frame.event === 'chat.tool.completed')!
        .payload as Record<string, unknown>;
      expect(typeof completedTool.completedAt).toBe('string');
      expect(typeof completedTool.durationMs).toBe('number');
      expect(completedTool.input).toEqual({ command: 'uname -a' });
      expect(completedTool.executionTarget).toEqual(CLOUD_TARGET);

      const runCompleted = frames.find((frame) => frame.event === 'chat.run.completed')!
        .payload as { message: ChatMessageDto };
      expect(runCompleted.message.toolCalls).toHaveLength(1);
      expect(runCompleted.message.toolCalls![0]).toMatchObject({
        id: 'tool-live-1',
        name: 'mcp__computer__shell',
        status: 'completed',
        summary: 'mcp__computer__shell: uname -a',
        input: { command: 'uname -a' },
        output: 'Linux sandbox',
        isError: false,
        startedAt: firstStarted.startedAt,
        completedAt: completedTool.completedAt,
        durationMs: completedTool.durationMs,
        executionTarget: CLOUD_TARGET,
      });
    } finally {
      await orchestrator.dispose();
    }
  });
});

describe('ClaudeSdkInferenceRunner assistant-block tool input and summary refresh', () => {
  it('refreshes input & summary on assistant block, re-yields tool_started only when summary changes, and forwards finalized input on tool_completed', async () => {
    const fakeQueryFn: SdkQueryFn = () => {
      async function* streamMessages(): AsyncGenerator<SDKMessage, void, unknown> {
        yield { type: 'stream_event', session_id: 'sdk-sess-trace', uuid: 'u-1', event: { type: 'message_start' } } as unknown as SDKMessage;
        yield { type: 'stream_event', session_id: 'sdk-sess-trace', uuid: 'u-2', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me check.' } } } as unknown as SDKMessage;
        yield { type: 'stream_event', session_id: 'sdk-sess-trace', uuid: 'u-3', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'toolu_shell', name: 'mcp__computer__shell', input: {} } } } as unknown as SDKMessage;
        yield { type: 'stream_event', session_id: 'sdk-sess-trace', uuid: 'u-4', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'toolu_list', name: 'mcp__computer__list_directory', input: {} } } } as unknown as SDKMessage;
        yield {
          type: 'assistant',
          session_id: 'sdk-sess-trace',
          uuid: 'u-5',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Let me check.' },
              { type: 'tool_use', id: 'toolu_shell', name: 'mcp__computer__shell', input: { command: 'npm test' } },
              { type: 'tool_use', id: 'toolu_list', name: 'mcp__computer__list_directory', input: { recursive: true } },
            ],
          },
        } as unknown as SDKMessage;
        yield {
          type: 'user',
          session_id: 'sdk-sess-trace',
          uuid: 'u-6',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_shell', content: 'PASS', is_error: false },
              { type: 'tool_result', tool_use_id: 'toolu_list', content: 'src/\ntests/', is_error: false },
            ],
          },
        } as unknown as SDKMessage;
        yield { type: 'result', subtype: 'success', session_id: 'sdk-sess-trace', uuid: 'u-7' } as unknown as SDKMessage;
      }

      const gen = streamMessages() as unknown as Query;
      gen.close = () => {};
      return gen;
    };

    const bot = makeBot();
    const request: InferenceRunRequest = {
      sessionId: bot.id,
      bot,
      userMessage: 'Run tests',
      systemPrompt: bot.systemPrompt,
      model: 'claude-sonnet-4-5',
      resumeSessionId: null,
      claudeConfigDir: '/tmp/bots-sdk-refresh-test',
      sessionStore: {} as InferenceRunRequest['sessionStore'],
      disallowedTools: computeDisallowedTools(true, true),
      allowedTools: computeAllowedTools(true, true),
      selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
      selfConfigTools: {} as InferenceRunRequest['selfConfigTools'],
      computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
      computerTools: {} as InferenceRunRequest['computerTools'],
    };

    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
    const events: InferenceStreamEvent[] = [];
    for await (const ev of runner.runTurn(request)) {
      events.push(ev);
    }

    const toolStartedEvents = events.filter(
      (e): e is Extract<InferenceStreamEvent, { type: 'tool_started' }> => e.type === 'tool_started',
    );
    expect(toolStartedEvents).toEqual([
      { type: 'tool_started', toolCallId: 'toolu_shell', name: 'mcp__computer__shell', summary: 'mcp__computer__shell', input: {} },
      { type: 'tool_started', toolCallId: 'toolu_list', name: 'mcp__computer__list_directory', summary: 'mcp__computer__list_directory', input: {} },
      { type: 'tool_started', toolCallId: 'toolu_shell', name: 'mcp__computer__shell', summary: 'mcp__computer__shell: npm test', input: { command: 'npm test' } },
    ]);

    const toolCompletedEvents = events.filter(
      (e): e is Extract<InferenceStreamEvent, { type: 'tool_completed' }> => e.type === 'tool_completed',
    );
    expect(toolCompletedEvents).toEqual([
      { type: 'tool_completed', toolCallId: 'toolu_shell', name: 'mcp__computer__shell', summary: 'mcp__computer__shell: npm test', input: { command: 'npm test' }, output: 'PASS', isError: false },
      { type: 'tool_completed', toolCallId: 'toolu_list', name: 'mcp__computer__list_directory', summary: 'mcp__computer__list_directory', input: { recursive: true }, output: 'src/\ntests/', isError: false },
    ]);

    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type).toBe('completed');
    if (completed?.type === 'completed') {
      expect(completed.message.content).toBe('Let me check.');
      expect(completed.message.toolCalls).toEqual([
        { id: 'toolu_shell', name: 'mcp__computer__shell', status: 'completed', summary: 'mcp__computer__shell: npm test', input: { command: 'npm test' }, output: 'PASS', isError: false },
        { id: 'toolu_list', name: 'mcp__computer__list_directory', status: 'completed', summary: 'mcp__computer__list_directory', input: { recursive: true }, output: 'src/\ntests/', isError: false },
      ]);
    }
  });
});
