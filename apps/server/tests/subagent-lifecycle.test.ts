import type {
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import {
  BackgroundTaskTracker,
  createSingleTurnPromptStream,
  decideTurnSettlement,
} from '../src/orchestrator/background-task-tracker.js';
import {
  ClaudeSdkInferenceRunner,
  computeAllowedTools,
  computeDisallowedTools,
  SUBAGENT_TOOLS,
  type SdkQueryFn,
} from '../src/orchestrator/claude-sdk-runner.js';
import {
  applyRunEvent,
  EMPTY_RUN_PROJECTION,
  toRunEnvelope,
} from '../src/orchestrator/run-state.js';
import type {
  InferenceRunRequest,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { projectTranscriptToMessages } from '../src/transcript/projection.js';

function createFakeRequest(
  overrides: Partial<InferenceRunRequest> = {},
): InferenceRunRequest {
  const now = new Date().toISOString();
  return {
    sessionId: 'bot-1',
    bot: {
      id: 'bot-1',
      userId: 'user-1',
      name: 'Prime',
      description: 'Default bot',
      avatar: 'sparkles',
      systemPrompt: 'You are helpful.',
      memoryNotes: '',
      executionEnabled: false,
      webSearchEnabled: true,
      targetPreference: 'auto',
      skillIds: [],
      secretIds: [],
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    userMessage: 'Research this topic in parallel',
    systemPrompt: 'You are helpful.',
    model: 'claude-sonnet-4-5',
    resumeSessionId: null,
    claudeConfigDir: '/tmp/bots-subagent-test',
    sessionStore: {} as InferenceRunRequest['sessionStore'],
    disallowedTools: computeDisallowedTools(true, false),
    allowedTools: computeAllowedTools(true, false),
    selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
    selfConfigTools: {} as InferenceRunRequest['selfConfigTools'],
    computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
    computerTools: {} as InferenceRunRequest['computerTools'],
    ...overrides,
  };
}

describe('Native Claude Agent Subagent Support', () => {
  it('enables native subagent tools and does not disallow Task', () => {
    const allowed = computeAllowedTools(false, false);
    const disallowed = computeDisallowedTools(false, false);

    for (const tool of SUBAGENT_TOOLS) {
      expect(allowed).toContain(tool);
      expect(disallowed).not.toContain(tool);
    }
    expect(disallowed).not.toContain('Task');
  });

  it('tracks background tasks, ignores ambient tasks, and settles only when all tasks complete', () => {
    const tracker = new BackgroundTaskTracker();

    // Ambient tasks must be ignored
    expect(
      tracker.onTaskStarted({
        taskId: 'ambient-1',
        description: 'Background memory indexing',
        ambient: true,
      }),
    ).toBe(false);
    expect(tracker.hasActiveTasks()).toBe(false);
    expect(
      tracker.onTaskProgress({
        taskId: 'ambient-1',
        summary: 'Should be ignored',
      }),
    ).toBeUndefined();

    // Regular subagent task starts
    expect(
      tracker.onTaskStarted({
        taskId: 'sub-1',
        description: 'Searching docs',
      }),
    ).toBe(true);
    expect(tracker.hasActiveTasks()).toBe(true);
    expect(
      decideTurnSettlement({
        eventKind: 'result',
        hasActiveBackgroundTasks: tracker.hasActiveTasks(),
        hasSeenResult: true,
      }),
    ).toBe('wait_for_background');

    // Foreground task upgraded to background via task_updated
    expect(
      tracker.onTaskUpdated({
        taskId: 'sub-2',
        isBackgrounded: true,
        description: 'Analyzing code',
      }),
    ).toBe(true);
    expect(tracker.activeCount()).toBe(2);

    // Progress updates return summary over description
    expect(
      tracker.onTaskProgress({
        taskId: 'sub-1',
        summary: 'Reading API reference',
        description: 'Searching docs',
      }),
    ).toBe('Reading API reference');

    // First task finishes, second still active
    expect(tracker.onTaskNotification({ taskId: 'sub-1', status: 'completed' })).toBe(
      true,
    );
    expect(tracker.hasActiveTasks()).toBe(true);

    // Second task finishes via task_notification
    expect(tracker.onTaskNotification({ taskId: 'sub-2', status: 'completed' })).toBe(
      true,
    );
    expect(tracker.hasActiveTasks()).toBe(false);
    expect(
      decideTurnSettlement({
        eventKind: 'result',
        hasActiveBackgroundTasks: tracker.hasActiveTasks(),
        hasSeenResult: true,
      }),
    ).toBe('settle');
    expect(
      decideTurnSettlement({
        eventKind: 'session_idle',
        hasActiveBackgroundTasks: tracker.hasActiveTasks(),
        hasSeenResult: true,
      }),
    ).toBe('settle');
  });

  it('keeps prompt stream open during background subagents, isolates subagent messages, and emits progress', async () => {
    let capturedOptions: Options | undefined;
    let promptClosedBeforeNotification = false;
    let promptClosedAfterFinalResult = false;
    let queryClosed = false;

    const fakeQueryFn: SdkQueryFn = (params) => {
      capturedOptions = params.options;
      const promptIterable = params.prompt as AsyncIterable<SDKUserMessage>;

      async function* streamMessages(): AsyncGenerator<SDKMessage, void, unknown> {
        const iterator = promptIterable[Symbol.asyncIterator]();
        const firstInput = await iterator.next();
        expect(firstInput.done).toBe(false);
        expect(firstInput.value?.message.content).toBe(
          'Research this topic in parallel',
        );

        let promptClosed = false;
        const waitForClose = iterator.next().then((res) => {
          promptClosed = res.done === true;
        });

        // 1. Subagent starts in background
        yield {
          type: 'system',
          subtype: 'task_started',
          task_id: 'task-bg-1',
          description: '调研子代理启动中',
          uuid: 'u-1',
          session_id: 'sdk-sess-1',
        } as unknown as SDKMessage;

        // 2. Subagent internal stream & assistant messages MUST be isolated
        yield {
          type: 'stream_event',
          parent_tool_use_id: 'toolu_agent_1',
          session_id: 'sdk-sess-1',
          uuid: 'u-2',
          event: {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'SUBAGENT_INTERNAL_LEAK' },
          },
        } as unknown as SDKMessage;

        yield {
          type: 'assistant',
          parent_tool_use_id: 'toolu_agent_1',
          session_id: 'sdk-sess-1',
          uuid: 'u-3',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'SUBAGENT_ASSISTANT_LEAK' }],
          },
        } as unknown as SDKMessage;

        // 3. First result arrives while background task is still running
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'sdk-sess-1',
          uuid: 'u-4',
        } as unknown as SDKMessage;

        await Promise.resolve();
        promptClosedBeforeNotification = promptClosed;

        // 4. Progress summary from agentProgressSummaries
        yield {
          type: 'system',
          subtype: 'task_progress',
          task_id: 'task-bg-1',
          summary: '正在对比三个参考方案…',
          description: '调研子代理启动中',
          uuid: 'u-5',
          session_id: 'sdk-sess-1',
        } as unknown as SDKMessage;

        // 5. Background task completes
        yield {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'task-bg-1',
          status: 'completed',
          uuid: 'u-6',
          session_id: 'sdk-sess-1',
        } as unknown as SDKMessage;

        // 6. Main agent synthesizes final answer (non-streamed assistant message)
        yield {
          type: 'assistant',
          parent_tool_use_id: null,
          session_id: 'sdk-sess-1',
          uuid: 'u-7',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: '综合结论：已完成并行调研。' }],
          },
        } as unknown as SDKMessage;

        // 7. Final result settles the turn and closes prompt stream
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'sdk-sess-1',
          uuid: 'u-8',
        } as unknown as SDKMessage;

        await waitForClose;
        promptClosedAfterFinalResult = promptClosed;
      }

      const gen = streamMessages() as unknown as Query;
      gen.close = () => {
        queryClosed = true;
      };
      return gen;
    };

    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);
    const events: InferenceStreamEvent[] = [];
    for await (const ev of runner.runTurn(createFakeRequest())) {
      events.push(ev);
    }

    expect(capturedOptions?.agentProgressSummaries).toBe(true);
    expect(capturedOptions?.tools).toEqual(
      expect.arrayContaining([...SUBAGENT_TOOLS, 'WebFetch', 'WebSearch']),
    );
    expect(promptClosedBeforeNotification).toBe(false);
    expect(promptClosedAfterFinalResult).toBe(true);
    expect(queryClosed).toBe(true);

    const progressTexts = events
      .filter((e): e is Extract<InferenceStreamEvent, { type: 'progress' }> => e.type === 'progress')
      .map((e) => e.statusText);
    expect(progressTexts).toEqual(['调研子代理启动中', '正在对比三个参考方案…']);

    const subagentUpdates = events
      .filter(
        (e): e is Extract<InferenceStreamEvent, { type: 'subagent_updated' }> =>
          e.type === 'subagent_updated',
      )
      .map((e) => ({
        taskId: e.task.taskId,
        title: e.task.title,
        summary: e.task.summary,
        status: e.task.status,
      }));
    expect(subagentUpdates).toEqual([
      {
        taskId: 'task-bg-1',
        title: '调研子代理启动中',
        summary: undefined,
        status: 'running',
      },
      {
        taskId: 'task-bg-1',
        title: '调研子代理启动中',
        summary: '正在对比三个参考方案…',
        status: 'running',
      },
      {
        taskId: 'task-bg-1',
        title: '调研子代理启动中',
        summary: '正在对比三个参考方案…',
        status: 'completed',
      },
    ]);

    const textDeltas = events
      .filter((e): e is Extract<InferenceStreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.delta)
      .join('');
    expect(textDeltas).toBe('综合结论：已完成并行调研。');
    expect(textDeltas).not.toContain('SUBAGENT_INTERNAL_LEAK');
    expect(textDeltas).not.toContain('SUBAGENT_ASSISTANT_LEAK');

    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type).toBe('completed');
    if (completed?.type === 'completed') {
      expect(completed.message.content).toBe('综合结论：已完成并行调研。');
    }
  });

  it('folds progress into RunProjection, clears it on text_delta, and maps to chat.progress', () => {
    const afterProgress = applyRunEvent(EMPTY_RUN_PROJECTION, {
      type: 'progress',
      statusText: '子代理正在分析日志…',
    });
    expect(afterProgress.statusText).toBe('子代理正在分析日志…');

    const envelope = toRunEnvelope(
      { type: 'progress', statusText: '子代理正在分析日志…' },
      { sessionId: 'bot-1', runId: 'run-1' },
    );
    expect(envelope).toEqual({
      event: 'chat.progress',
      payload: {
        sessionId: 'bot-1',
        runId: 'run-1',
        statusText: '子代理正在分析日志…',
      },
    });

    const afterText = applyRunEvent(afterProgress, {
      type: 'text_delta',
      delta: '结果如下',
    });
    expect(afterText.statusText).toBeUndefined();
    expect(afterText.content).toBe('结果如下');
  });

  it('filters subagent and sidechain entries when projecting transcript to messages', () => {
    const entries: SessionStoreEntry[] = [
      {
        type: 'user',
        uuid: 'e-1',
        timestamp: '2026-12-01T00:00:00.000Z',
        message: { role: 'user', content: '请帮我并行调研' },
      },
      {
        type: 'user',
        uuid: 'e-sub-u',
        timestamp: '2026-12-01T00:00:01.000Z',
        parent_tool_use_id: 'toolu_agent_1',
        message: { role: 'user', content: 'Subagent internal prompt' },
      } as unknown as SessionStoreEntry,
      {
        type: 'assistant',
        uuid: 'e-sub-a',
        timestamp: '2026-12-01T00:00:02.000Z',
        isSidechain: true,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Subagent internal reply' }],
        },
      } as unknown as SessionStoreEntry,
      {
        type: 'assistant',
        uuid: 'e-2',
        timestamp: '2026-12-01T00:00:03.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '最终主会话回答' }],
        },
      },
    ];

    const projected = projectTranscriptToMessages(entries);
    expect(projected).toHaveLength(2);
    expect(projected[0]?.content).toBe('请帮我并行调研');
    expect(projected[1]?.content).toBe('最终主会话回答');
  });

  it('closes createSingleTurnPromptStream idempotently', async () => {
    const stream = createSingleTurnPromptStream('hello', 'sess-1');
    const iter = stream.iterable[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(first.value?.session_id).toBe('sess-1');

    stream.close();
    stream.close();
    const second = await iter.next();
    expect(second.done).toBe(true);
  });
});
