import { describe, expect, it } from 'vitest';
import {
  BotDtoSchema,
  ChatMessageDtoSchema,
  ChatRunCancelledPayloadSchema,
  ChatToolCompletedPayloadSchema,
  ChatToolStartedPayloadSchema,
  ExecutionTargetRefSchema,
  RunBudgetStopInfoSchema,
  RunBudgetStopReasonSchema,
  ToolCallProjectionSchema,
  TurnRunTraceSchema,
  type ExecutionTargetRef,
  type RunBudgetStopInfo,
  type TurnRunTrace,
} from '../src/index.js';

describe('Run Trace protocol schemas', () => {
  it('validates ExecutionTargetRef for canonical environments and rejects invalid kinds', () => {
    const cloud: ExecutionTargetRef = ExecutionTargetRefSchema.parse({
      kind: 'cloud_sandbox',
      label: 'Cloud Sandbox',
    });
    expect(cloud).toEqual({
      kind: 'cloud_sandbox',
      label: 'Cloud Sandbox',
    });

    const desktop: ExecutionTargetRef = ExecutionTargetRefSchema.parse({
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'machine-1',
    });
    expect(desktop).toEqual({
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'machine-1',
    });

    expect(
      ExecutionTargetRefSchema.safeParse({
        kind: 'server',
        label: 'Cloud Server',
      }).success,
    ).toBe(false);

    expect(
      ExecutionTargetRefSchema.safeParse({
        kind: 'cloud_sandbox',
        label: '',
      }).success,
    ).toBe(false);

    expect(
      ExecutionTargetRefSchema.safeParse({
        kind: 'desktop_host',
        label: 'MacBook Pro',
        machineId: '',
      }).success,
    ).toBe(false);
  });

  it('validates TurnRunTrace optional fields, strips unknown runId, and rejects negative durationMs', () => {
    const empty: TurnRunTrace = TurnRunTraceSchema.parse({});
    expect(empty).toEqual({});

    const full: TurnRunTrace = TurnRunTraceSchema.parse({
      executionTarget: {
        kind: 'desktop_host',
        label: 'Mac Studio',
        machineId: 'm-1',
      },
      startedAt: '2026-04-01T10:00:00.000Z',
      completedAt: '2026-04-01T10:00:02.500Z',
      durationMs: 2500,
    });
    expect(full).toEqual({
      executionTarget: {
        kind: 'desktop_host',
        label: 'Mac Studio',
        machineId: 'm-1',
      },
      startedAt: '2026-04-01T10:00:00.000Z',
      completedAt: '2026-04-01T10:00:02.500Z',
      durationMs: 2500,
    });

    const withZeroDuration = TurnRunTraceSchema.parse({ durationMs: 0 });
    expect(withZeroDuration.durationMs).toBe(0);

    // Public contract must not expose runId
    const parsedWithRunId = TurnRunTraceSchema.parse({
      runId: 'run-secret-1',
      durationMs: 120,
    });
    expect('runId' in parsedWithRunId).toBe(false);

    expect(
      TurnRunTraceSchema.safeParse({ durationMs: -1 }).success,
    ).toBe(false);
    expect(
      TurnRunTraceSchema.safeParse({ durationMs: 12.5 }).success,
    ).toBe(false);
    expect(
      TurnRunTraceSchema.safeParse({
        executionTarget: { kind: 'server', label: 'Server' },
      }).success,
    ).toBe(false);
  });

  it('round-trips ToolCallProjection and ChatMessageDto with and without Run Trace fields', () => {
    const legacyTool = ToolCallProjectionSchema.parse({
      id: 'tc-legacy',
      name: 'shell',
      status: 'completed',
      summary: 'echo ok',
    });
    expect(legacyTool.startedAt).toBeUndefined();
    expect(legacyTool.completedAt).toBeUndefined();
    expect(legacyTool.durationMs).toBeUndefined();
    expect(legacyTool.executionTarget).toBeUndefined();

    const tracedTool = ToolCallProjectionSchema.parse({
      id: 'tc-1',
      name: 'mcp__computer__shell',
      status: 'completed',
      summary: 'echo ok',
      input: { command: 'echo ok' },
      output: { stdout: 'ok\n' },
      isError: false,
      startedAt: '2026-04-01T10:00:00.000Z',
      completedAt: '2026-04-01T10:00:01.250Z',
      durationMs: 1250,
      executionTarget: {
        kind: 'cloud_sandbox',
        label: 'Cloud Sandbox',
      },
    });
    expect(tracedTool.startedAt).toBe('2026-04-01T10:00:00.000Z');
    expect(tracedTool.completedAt).toBe('2026-04-01T10:00:01.250Z');
    expect(tracedTool.durationMs).toBe(1250);
    expect(tracedTool.executionTarget).toEqual({
      kind: 'cloud_sandbox',
      label: 'Cloud Sandbox',
    });

    expect(
      ToolCallProjectionSchema.safeParse({
        id: 'tc-bad-dur',
        name: 'shell',
        status: 'completed',
        summary: 'echo ok',
        durationMs: -5,
      }).success,
    ).toBe(false);

    expect(
      ToolCallProjectionSchema.safeParse({
        id: 'tc-bad-target',
        name: 'shell',
        status: 'completed',
        summary: 'echo ok',
        executionTarget: { kind: 'server', label: 'Server' },
      }).success,
    ).toBe(false);

    const legacyMessage = ChatMessageDtoSchema.parse({
      id: 'msg-legacy',
      role: 'assistant',
      content: 'Done',
      toolCalls: [legacyTool],
      createdAt: '2026-04-01T10:00:02.000Z',
    });
    expect(legacyMessage.runTrace).toBeUndefined();

    const tracedMessage = ChatMessageDtoSchema.parse({
      id: 'msg-traced',
      role: 'assistant',
      content: 'Done',
      toolCalls: [tracedTool],
      runTrace: {
        executionTarget: {
          kind: 'cloud_sandbox',
          label: 'Cloud Sandbox',
        },
        startedAt: '2026-04-01T10:00:00.000Z',
        completedAt: '2026-04-01T10:00:01.250Z',
        durationMs: 1250,
      },
      createdAt: '2026-04-01T10:00:02.000Z',
    });
    expect(tracedMessage.runTrace).toEqual({
      executionTarget: {
        kind: 'cloud_sandbox',
        label: 'Cloud Sandbox',
      },
      startedAt: '2026-04-01T10:00:00.000Z',
      completedAt: '2026-04-01T10:00:01.250Z',
      durationMs: 1250,
    });
  });

  it('round-trips ChatToolStartedPayload and ChatToolCompletedPayload with and without Run Trace fields', () => {
    const legacyStarted = ChatToolStartedPayloadSchema.parse({
      sessionId: 'bot-1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      name: 'shell',
      summary: 'ls',
    });
    expect(legacyStarted.startedAt).toBeUndefined();
    expect(legacyStarted.executionTarget).toBeUndefined();

    const tracedStarted = ChatToolStartedPayloadSchema.parse({
      sessionId: 'bot-1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      name: 'mcp__computer__shell',
      summary: 'ls -la',
      input: { command: 'ls -la' },
      startedAt: '2026-04-01T10:00:00.000Z',
      executionTarget: {
        kind: 'desktop_host',
        label: 'MacBook Pro',
        machineId: 'machine-1',
      },
    });
    expect(tracedStarted.startedAt).toBe('2026-04-01T10:00:00.000Z');
    expect(tracedStarted.executionTarget).toEqual({
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'machine-1',
    });

    expect(
      ChatToolStartedPayloadSchema.safeParse({
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        name: 'shell',
        summary: 'ls',
        executionTarget: { kind: 'server', label: 'Server' },
      }).success,
    ).toBe(false);

    const legacyCompleted = ChatToolCompletedPayloadSchema.parse({
      sessionId: 'bot-1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      name: 'shell',
      summary: 'ls',
    });
    expect(legacyCompleted.input).toBeUndefined();
    expect(legacyCompleted.completedAt).toBeUndefined();
    expect(legacyCompleted.durationMs).toBeUndefined();
    expect(legacyCompleted.executionTarget).toBeUndefined();

    const tracedCompleted = ChatToolCompletedPayloadSchema.parse({
      sessionId: 'bot-1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      name: 'mcp__computer__shell',
      summary: 'ls -la',
      input: { command: 'ls -la' },
      output: { stdout: 'README.md\n' },
      isError: false,
      completedAt: '2026-04-01T10:00:01.000Z',
      durationMs: 1000,
      executionTarget: {
        kind: 'desktop_host',
        label: 'MacBook Pro',
        machineId: 'machine-1',
      },
    });
    expect(tracedCompleted.input).toEqual({ command: 'ls -la' });
    expect(tracedCompleted.completedAt).toBe('2026-04-01T10:00:01.000Z');
    expect(tracedCompleted.durationMs).toBe(1000);
    expect(tracedCompleted.executionTarget).toEqual({
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'machine-1',
    });

    expect(
      ChatToolCompletedPayloadSchema.safeParse({
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        name: 'shell',
        summary: 'ls',
        durationMs: -1,
      }).success,
    ).toBe(false);

    expect(
      ChatToolCompletedPayloadSchema.safeParse({
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        name: 'shell',
        summary: 'ls',
        executionTarget: { kind: 'server', label: 'Server' },
      }).success,
    ).toBe(false);
  });

  it('validates RunBudgetStopReasonSchema, RunBudgetStopInfoSchema, TurnRunTrace.budgetStop, ChatRunCancelledPayload.budgetStop, and BotDto budget caps', () => {
    const reasons = [
      'step_cap',
      'spend_cap',
      'turn_cap',
      'loop_identical_call',
      'loop_consecutive_errors',
    ] as const;
    for (const reason of reasons) {
      expect(RunBudgetStopReasonSchema.parse(reason)).toBe(reason);
    }
    expect(RunBudgetStopReasonSchema.safeParse('unknown').success).toBe(false);

    const stopInfo: RunBudgetStopInfo = RunBudgetStopInfoSchema.parse({
      reason: 'spend_cap',
      stepsUsed: 0,
      stepCap: 20,
      spendCapUsd: 1.0,
      estimatedCostUsd: 1.02,
      summary: 'Stopped after reaching $1.00 spend cap',
    });
    expect(stopInfo).toEqual({
      reason: 'spend_cap',
      stepsUsed: 0,
      stepCap: 20,
      spendCapUsd: 1.0,
      estimatedCostUsd: 1.02,
      summary: 'Stopped after reaching $1.00 spend cap',
    });

    expect(
      RunBudgetStopInfoSchema.safeParse({
        reason: 'step_cap',
        stepsUsed: -1,
        summary: 'Bad steps',
      }).success,
    ).toBe(false);
    expect(
      RunBudgetStopInfoSchema.safeParse({
        reason: 'step_cap',
        stepsUsed: 5,
        stepCap: 0,
        summary: 'Bad cap',
      }).success,
    ).toBe(false);
    expect(
      RunBudgetStopInfoSchema.safeParse({
        reason: 'spend_cap',
        stepsUsed: 0,
        spendCapUsd: 0,
        summary: 'Bad spend cap',
      }).success,
    ).toBe(false);
    expect(
      RunBudgetStopInfoSchema.safeParse({
        reason: 'step_cap',
        stepsUsed: 1,
        summary: '',
      }).success,
    ).toBe(false);

    const traceWithStop = TurnRunTraceSchema.parse({
      budgetStop: stopInfo,
    });
    expect(traceWithStop.budgetStop).toEqual(stopInfo);

    const cancelledPayload = ChatRunCancelledPayloadSchema.parse({
      sessionId: 'bot-1',
      runId: 'run-1',
      message: {
        id: 'msg-stop-1',
        role: 'assistant',
        content: '',
        runTrace: { budgetStop: stopInfo },
        createdAt: '2026-04-01T10:00:05.000Z',
      },
      budgetStop: stopInfo,
    });
    expect(cancelledPayload.budgetStop).toEqual(stopInfo);
    expect(cancelledPayload.message.runTrace?.budgetStop).toEqual(stopInfo);

    const baseBot = {
      id: 'bot-1',
      userId: 'user-1',
      name: 'Prime',
      description: 'Main bot',
      avatar: 'sparkles',
      systemPrompt: 'Help the user.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: 'auto' as const,
      isDefault: true,
      createdAt: '2026-04-01T10:00:00.000Z',
      updatedAt: '2026-04-01T10:00:00.000Z',
    };
    expect(BotDtoSchema.parse(baseBot).maxSteps).toBeUndefined();
    expect(BotDtoSchema.parse(baseBot).maxSpendUsd).toBeUndefined();
    expect(
      BotDtoSchema.parse({ ...baseBot, maxSteps: null, maxSpendUsd: null }),
    ).toMatchObject({ maxSteps: null, maxSpendUsd: null });
    expect(
      BotDtoSchema.parse({ ...baseBot, maxSteps: 1, maxSpendUsd: 0.01 }),
    ).toMatchObject({ maxSteps: 1, maxSpendUsd: 0.01 });
    expect(
      BotDtoSchema.parse({ ...baseBot, maxSteps: 200, maxSpendUsd: 1000 }),
    ).toMatchObject({ maxSteps: 200, maxSpendUsd: 1000 });

    expect(
      BotDtoSchema.safeParse({ ...baseBot, maxSteps: 0 }).success,
    ).toBe(false);
    expect(
      BotDtoSchema.safeParse({ ...baseBot, maxSteps: 201 }).success,
    ).toBe(false);
    expect(
      BotDtoSchema.safeParse({ ...baseBot, maxSteps: 10.5 }).success,
    ).toBe(false);
    expect(
      BotDtoSchema.safeParse({ ...baseBot, maxSpendUsd: 0 }).success,
    ).toBe(false);
    expect(
      BotDtoSchema.safeParse({ ...baseBot, maxSpendUsd: 0.009 }).success,
    ).toBe(false);
    expect(
      BotDtoSchema.safeParse({ ...baseBot, maxSpendUsd: 1000.01 }).success,
    ).toBe(false);
  });
});
