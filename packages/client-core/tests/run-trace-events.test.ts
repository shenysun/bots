import type {
  ChatMessageDto,
  ChatRunSnapshot,
  ExecutionTargetRef,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import {
  activeRunFromSnapshot,
  relayStep,
  runCancelled,
  runStarted,
  toolApprovalRequested,
  toolCompleted,
  toolStarted,
  type RunSyncState,
} from '../src/run-events.js';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function makeStartedState(): RunSyncState {
  const userMessage: ChatMessageDto = {
    id: 'u-1',
    role: 'user',
    content: 'run check',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const initial: RunSyncState = {
    messagesBySessionId: {},
    activeRunBySessionId: {},
    pendingMessageBySessionId: {},
    chatErrorBySessionId: {},
  };
  const out = runStarted(
    initial,
    { sessionId: 'bot-1', runId: 'run-1', botId: 'bot-1', userMessage },
    1,
  );
  return deepFreeze({ ...initial, ...out.state });
}

describe('run-events Run Trace reducers', () => {
  it('stores startedAt and clones executionTarget on initial toolStarted', () => {
    const state = makeStartedState();
    const target: ExecutionTargetRef = {
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'm-1',
    };

    const out = toolStarted(
      state,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        name: 'mcp__computer__shell',
        summary: 'shell',
        input: {},
        startedAt: '2026-01-01T00:00:01.000Z',
        executionTarget: target,
      },
      2,
    );

    expect(out.followUp).toBeNull();
    const tool = out.state?.activeRunBySessionId?.['bot-1']?.toolCalls[0];
    expect(tool).toEqual({
      id: 'tc-1',
      name: 'mcp__computer__shell',
      status: 'running',
      summary: 'shell',
      input: {},
      startedAt: '2026-01-01T00:00:01.000Z',
      executionTarget: {
        kind: 'desktop_host',
        label: 'MacBook Pro',
        machineId: 'm-1',
      },
    });
    expect(tool?.executionTarget).not.toBe(target);
    target.label = 'Mutated Host';
    expect(tool?.executionTarget?.label).toBe('MacBook Pro');

    // Legacy toolStarted omitting optional trace fields adds no undefined properties
    const legacyOut = toolStarted(
      deepFreeze({ ...state, ...out.state }),
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-legacy',
        name: 'WebSearch',
        summary: 'WebSearch: query',
      },
      3,
    );
    const legacyTool =
      legacyOut.state?.activeRunBySessionId?.['bot-1']?.toolCalls[1];
    expect(legacyTool).toEqual({
      id: 'tc-legacy',
      name: 'WebSearch',
      status: 'running',
      summary: 'WebSearch: query',
    });
    expect('startedAt' in (legacyTool ?? {})).toBe(false);
    expect('executionTarget' in (legacyTool ?? {})).toBe(false);
  });

  it('upserts toolStarted idempotently by toolCallId while preserving startedAt, status, executionTarget, and approval', () => {
    const started = makeStartedState();
    const firstOut = toolStarted(
      started,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        name: 'mcp__computer__shell',
        summary: 'shell',
        input: {},
        startedAt: '2026-01-01T00:00:01.000Z',
        executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
      },
      2,
    );
    const afterFirst = deepFreeze({ ...started, ...firstOut.state });

    const refreshOut = toolStarted(
      afterFirst,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        name: 'mcp__computer__shell',
        summary: 'shell: ls -la',
        input: { command: 'ls -la' },
        startedAt: '2026-01-01T00:00:02.500Z',
        executionTarget: {
          kind: 'desktop_host',
          label: 'Other Host',
          machineId: 'm-9',
        },
      },
      3,
    );

    const toolsAfterRefresh =
      refreshOut.state?.activeRunBySessionId?.['bot-1']?.toolCalls ?? [];
    expect(toolsAfterRefresh).toHaveLength(1);
    expect(toolsAfterRefresh[0]).toEqual({
      id: 'tc-1',
      name: 'mcp__computer__shell',
      status: 'running',
      summary: 'shell: ls -la',
      input: { command: 'ls -la' },
      startedAt: '2026-01-01T00:00:01.000Z',
      executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
    });

    // Also verify preserving awaiting_approval status + approval while filling missing startedAt/executionTarget
    const afterApprovalOut = toolApprovalRequested(
      deepFreeze({ ...afterFirst, ...refreshOut.state }),
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-2',
        approvalId: 'apr-2',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        toolName: 'mcp__computer__shell',
        summary: 'shell: rm -rf tmp',
        input: { command: 'rm -rf tmp' },
        expiresAt: '2026-01-01T00:05:00.000Z',
      },
      4,
    );
    const afterApproval = deepFreeze({
      ...afterFirst,
      ...refreshOut.state,
      ...afterApprovalOut.state,
    });

    const lateStartOut = toolStarted(
      afterApproval,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-2',
        name: 'mcp__computer__shell',
        summary: 'shell: rm -rf tmp (updated)',
        startedAt: '2026-01-01T00:00:04.000Z',
        executionTarget: {
          kind: 'desktop_host',
          label: 'MacBook Pro',
          machineId: 'm-1',
        },
      },
      5,
    );
    const toolsAfterLateStart =
      lateStartOut.state?.activeRunBySessionId?.['bot-1']?.toolCalls ?? [];
    expect(toolsAfterLateStart).toHaveLength(2);
    expect(toolsAfterLateStart[1]).toEqual({
      id: 'tc-2',
      name: 'mcp__computer__shell',
      status: 'awaiting_approval',
      summary: 'shell: rm -rf tmp (updated)',
      input: { command: 'rm -rf tmp' },
      startedAt: '2026-01-01T00:00:04.000Z',
      executionTarget: {
        kind: 'desktop_host',
        label: 'MacBook Pro',
        machineId: 'm-1',
      },
      approval: {
        approvalId: 'apr-2',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        toolName: 'mcp__computer__shell',
        summary: 'shell: rm -rf tmp',
        expiresAt: '2026-01-01T00:05:00.000Z',
      },
    });
  });

  it('applies and preserves input, completedAt, durationMs, and executionTarget immutably on toolCompleted', () => {
    const started = makeStartedState();
    const s1 = toolStarted(
      started,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        name: 'mcp__computer__shell',
        summary: 'shell',
        input: { command: 'echo ok' },
        startedAt: '2026-01-01T00:00:01.000Z',
        executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
      },
      2,
    );
    const s2 = toolStarted(
      deepFreeze({ ...started, ...s1.state }),
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-2',
        name: 'mcp__computer__read_file',
        summary: 'read_file: missing.txt',
        startedAt: '2026-01-01T00:00:02.000Z',
      },
      3,
    );
    const beforeComplete = deepFreeze({ ...started, ...s1.state, ...s2.state });

    // Tool 1: completes with finalized input, completedAt, durationMs=0, omits executionTarget -> preserves existing target
    const done1 = toolCompleted(
      beforeComplete,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-1',
        name: 'mcp__computer__shell',
        summary: 'shell: echo ok',
        input: { command: 'echo ok', cwd: '/workspace' },
        output: 'ok\n',
        completedAt: '2026-01-01T00:00:01.000Z',
        durationMs: 0,
      },
      4,
    );
    const afterDone1 = deepFreeze({ ...beforeComplete, ...done1.state });
    expect(
      afterDone1.activeRunBySessionId['bot-1']?.toolCalls[0],
    ).toEqual({
      id: 'tc-1',
      name: 'mcp__computer__shell',
      status: 'completed',
      summary: 'shell: echo ok',
      input: { command: 'echo ok', cwd: '/workspace' },
      output: 'ok\n',
      startedAt: '2026-01-01T00:00:01.000Z',
      completedAt: '2026-01-01T00:00:01.000Z',
      durationMs: 0,
      executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
    });

    // Tool 2: fails and supplies executionTarget on completion -> clones executionTarget cleanly
    const completedTarget: ExecutionTargetRef = {
      kind: 'desktop_host',
      label: 'Studio Mac',
      machineId: 'm-studio',
    };
    const done2 = toolCompleted(
      afterDone1,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-2',
        name: 'mcp__computer__read_file',
        summary: 'read_file: missing.txt',
        output: { ok: false, code: 'NOT_FOUND', message: 'File not found' },
        isError: true,
        completedAt: '2026-01-01T00:00:02.350Z',
        durationMs: 350,
        executionTarget: completedTarget,
      },
      5,
    );
    const tool2 = done2.state?.activeRunBySessionId?.['bot-1']?.toolCalls[1];
    expect(tool2).toEqual({
      id: 'tc-2',
      name: 'mcp__computer__read_file',
      status: 'error',
      summary: 'read_file: missing.txt',
      output: { ok: false, code: 'NOT_FOUND', message: 'File not found' },
      isError: true,
      startedAt: '2026-01-01T00:00:02.000Z',
      completedAt: '2026-01-01T00:00:02.350Z',
      durationMs: 350,
      executionTarget: {
        kind: 'desktop_host',
        label: 'Studio Mac',
        machineId: 'm-studio',
      },
    });
    expect(tool2?.executionTarget).not.toBe(completedTarget);
    completedTarget.label = 'Mutated';
    expect(tool2?.executionTarget?.label).toBe('Studio Mac');
  });

  it('preserves timing fields and clones executionTarget and approval in activeRunFromSnapshot', () => {
    const snapshotTarget: ExecutionTargetRef = {
      kind: 'desktop_host',
      label: 'Work Mac',
      machineId: 'm-work',
    };
    const snapshotApproval = {
      approvalId: 'apr-1',
      category: 'shell' as const,
      machineId: 'm-work',
      machineLabel: 'Work Mac',
      toolName: 'mcp__computer__shell',
      summary: 'shell: pwd',
      expiresAt: '2026-01-01T00:05:00.000Z',
    };
    const snapshot: ChatRunSnapshot = {
      runId: 'run-1',
      botId: 'bot-1',
      userMessage: {
        id: 'u-1',
        role: 'user',
        content: 'check pwd',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      seq: 5,
      status: 'streaming',
      thinking: 'thinking...',
      content: 'partial',
      toolCalls: [
        {
          id: 'tc-1',
          name: 'mcp__computer__shell',
          status: 'completed',
          summary: 'shell: pwd',
          input: { command: 'pwd' },
          output: '/Users/dev\n',
          startedAt: '2026-01-01T00:00:01.000Z',
          completedAt: '2026-01-01T00:00:01.420Z',
          durationMs: 420,
          executionTarget: snapshotTarget,
          approval: snapshotApproval,
        },
      ],
      subagents: [],
    };

    const run = activeRunFromSnapshot(snapshot);
    const clonedTool = run.toolCalls[0];
    expect(clonedTool).toEqual(snapshot.toolCalls[0]);
    expect(clonedTool).not.toBe(snapshot.toolCalls[0]);
    expect(clonedTool?.executionTarget).not.toBe(snapshotTarget);
    expect(clonedTool?.approval).not.toBe(snapshotApproval);

    snapshotTarget.label = 'Mutated Mac';
    snapshotApproval.summary = 'Mutated summary';
    expect(clonedTool?.executionTarget?.label).toBe('Work Mac');
    expect(clonedTool?.approval?.summary).toBe('shell: pwd');
  });

  it('appends zero-text, zero-tool budget-stopped messages on runCancelled and relayStep while omitting empty cancellations without budgetStop', () => {
    const state = makeStartedState();
    const budgetStop = {
      reason: 'spend_cap' as const,
      stepsUsed: 0,
      spendCapUsd: 1.0,
      estimatedCostUsd: 1.01,
      summary: 'Spend cap reached before tool execution',
    };
    const zeroToolBudgetStopMessage: ChatMessageDto = {
      id: 'assistant-stop-1',
      role: 'assistant',
      content: '',
      runTrace: { budgetStop },
      createdAt: '2026-01-01T00:00:05.000Z',
    };

    const cancelledOut = runCancelled(
      state,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        message: zeroToolBudgetStopMessage,
        budgetStop,
      },
      2,
    );
    expect(cancelledOut.followUp).toBeNull();
    expect(cancelledOut.state?.activeRunBySessionId?.['bot-1']).toBeUndefined();
    expect(cancelledOut.state?.messagesBySessionId?.['bot-1']).toEqual([
      state.messagesBySessionId['bot-1']![0],
      zeroToolBudgetStopMessage,
    ]);

    // Truly empty cancellation without budgetStop still does not append a blank bubble
    const emptyCancelOut = runCancelled(
      state,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        message: {
          id: 'assistant-empty-1',
          role: 'assistant',
          content: '',
          createdAt: '2026-01-01T00:00:05.000Z',
        },
      },
      2,
    );
    expect(emptyCancelOut.state?.messagesBySessionId?.['bot-1']).toEqual([
      state.messagesBySessionId['bot-1']![0],
    ]);

    // Group relay step with zero-text, zero-tool budgetStop also lands immediately
    const relayOut = relayStep(
      state,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        completedMessage: zeroToolBudgetStopMessage,
        nextBotId: 'bot-2',
      },
      2,
    );
    expect(relayOut.followUp).toBeNull();
    expect(relayOut.state?.messagesBySessionId?.['bot-1']).toEqual([
      state.messagesBySessionId['bot-1']![0],
      zeroToolBudgetStopMessage,
    ]);
  });

  it('preserves optional taintSource on toolApprovalRequested and activeRunFromSnapshot without adding undefined keys', () => {
    const started = makeStartedState();
    const withStartedTool = toolStarted(
      started,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-existing',
        name: 'mcp__computer__shell',
        summary: 'shell: ls',
      },
      2,
    );
    const afterStart = deepFreeze({ ...started, ...withStartedTool.state });

    // Tainted approval on an existing tool call preserves taintSource
    const taintedExisting = toolApprovalRequested(
      afterStart,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-existing',
        approvalId: 'apr-tainted-1',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'Work Mac',
        toolName: 'shell',
        summary: 'shell: ls',
        expiresAt: '2026-01-01T00:05:00.000Z',
        taintSource: 'browser',
      },
      3,
    );
    const stateAfterExisting = deepFreeze({
      ...afterStart,
      ...taintedExisting.state,
    });
    expect(
      stateAfterExisting.activeRunBySessionId['bot-1']?.toolCalls[0]?.approval
        ?.taintSource,
    ).toBe('browser');

    // Tainted approval on a newly inserted tool call preserves taintSource
    const taintedNew = toolApprovalRequested(
      stateAfterExisting,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-new',
        approvalId: 'apr-tainted-2',
        category: 'external_mcp',
        machineId: 'mcp-1',
        machineLabel: 'Deploy MCP',
        toolName: 'mcp__deploy__release',
        summary: 'deploy release',
        expiresAt: '2026-01-01T00:05:00.000Z',
        taintSource: 'external_mcp',
      },
      4,
    );
    const stateAfterNew = deepFreeze({
      ...stateAfterExisting,
      ...taintedNew.state,
    });
    expect(
      stateAfterNew.activeRunBySessionId['bot-1']?.toolCalls[1]?.approval
        ?.taintSource,
    ).toBe('external_mcp');

    // Untainted approval omits taintSource key entirely
    const untainted = toolApprovalRequested(
      stateAfterNew,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-clean',
        approvalId: 'apr-clean',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'Work Mac',
        toolName: 'shell',
        summary: 'shell: pwd',
        expiresAt: '2026-01-01T00:05:00.000Z',
      },
      5,
    );
    const cleanApproval =
      untainted.state?.activeRunBySessionId?.['bot-1']?.toolCalls[2]?.approval;
    expect(cleanApproval?.taintSource).toBeUndefined();
    expect('taintSource' in (cleanApproval ?? {})).toBe(false);

    // Reconnect snapshot clones taintSource immutably
    const snapshot: ChatRunSnapshot = {
      runId: 'run-1',
      botId: 'bot-1',
      userMessage: {
        id: 'u-1',
        role: 'user',
        content: 'deploy',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      seq: 6,
      status: 'streaming',
      thinking: '',
      content: '',
      toolCalls: [
        {
          id: 'tc-snap',
          name: 'mcp__deploy__release',
          status: 'awaiting_approval',
          summary: 'deploy release',
          approval: {
            approvalId: 'apr-snap',
            category: 'external_mcp',
            machineId: 'mcp-1',
            machineLabel: 'Deploy MCP',
            toolName: 'mcp__deploy__release',
            summary: 'deploy release',
            expiresAt: '2026-01-01T00:05:00.000Z',
            taintSource: 'webhook',
          },
        },
      ],
      subagents: [],
    };
    const resumed = activeRunFromSnapshot(snapshot);
    expect(resumed.toolCalls[0]?.approval?.taintSource).toBe('webhook');
    expect(resumed.toolCalls[0]?.approval).not.toBe(
      snapshot.toolCalls[0]?.approval,
    );
  });

  it('folds and clones optional secretNames on toolApprovalRequested and activeRunFromSnapshot without adding undefined keys', () => {
    const started = makeStartedState();
    const inputSecrets = ['API_TOKEN', 'DEPLOY_KEY'];

    const withSecrets = toolApprovalRequested(
      started,
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-sec',
        approvalId: 'apr-sec',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'Work Mac',
        toolName: 'mcp__computer__shell',
        summary: 'shell: curl $API_TOKEN',
        expiresAt: '2026-01-01T00:05:00.000Z',
        secretNames: inputSecrets,
      },
      2,
    );
    const approval =
      withSecrets.state?.activeRunBySessionId?.['bot-1']?.toolCalls[0]?.approval;
    expect(approval?.secretNames).toEqual(['API_TOKEN', 'DEPLOY_KEY']);
    expect(approval?.secretNames).not.toBe(inputSecrets);
    inputSecrets.push('MUTATED');
    expect(approval?.secretNames).toEqual(['API_TOKEN', 'DEPLOY_KEY']);

    const withoutSecrets = toolApprovalRequested(
      deepFreeze({ ...started, ...withSecrets.state }),
      {
        sessionId: 'bot-1',
        runId: 'run-1',
        toolCallId: 'tc-plain',
        approvalId: 'apr-plain',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'Work Mac',
        toolName: 'mcp__computer__shell',
        summary: 'shell: ls',
        expiresAt: '2026-01-01T00:05:00.000Z',
      },
      3,
    );
    const plainApproval =
      withoutSecrets.state?.activeRunBySessionId?.['bot-1']?.toolCalls[1]
        ?.approval;
    expect(plainApproval?.secretNames).toBeUndefined();
    expect('secretNames' in (plainApproval ?? {})).toBe(false);

    const snapSecrets = ['STRIPE_KEY'];
    const snapshot: ChatRunSnapshot = {
      runId: 'run-1',
      botId: 'bot-1',
      userMessage: {
        id: 'u-1',
        role: 'user',
        content: 'charge',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      seq: 4,
      status: 'streaming',
      thinking: '',
      content: '',
      toolCalls: [
        {
          id: 'tc-snap-sec',
          name: 'mcp__computer__shell',
          status: 'awaiting_approval',
          summary: 'shell: stripe',
          approval: {
            approvalId: 'apr-snap-sec',
            category: 'shell',
            machineId: 'cloud_sandbox',
            machineLabel: 'Cloud Sandbox',
            toolName: 'mcp__computer__shell',
            summary: 'shell: stripe',
            expiresAt: '2026-01-01T00:05:00.000Z',
            secretNames: snapSecrets,
          },
        },
      ],
      subagents: [],
    };
    const resumed = activeRunFromSnapshot(snapshot);
    expect(resumed.toolCalls[0]?.approval?.secretNames).toEqual(['STRIPE_KEY']);
    expect(resumed.toolCalls[0]?.approval?.secretNames).not.toBe(snapSecrets);
    snapSecrets.push('MUTATED');
    expect(resumed.toolCalls[0]?.approval?.secretNames).toEqual(['STRIPE_KEY']);
  });
});
