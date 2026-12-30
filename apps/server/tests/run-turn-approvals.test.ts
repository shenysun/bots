import type { Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  SELF_CONFIG_MCP_SERVER_NAME,
  type DestructiveActionPreview,
  type TaintSource,
} from '@bots/protocol';
import { describe, expect, it, vi } from 'vitest';
import { deriveConnectorEncryptionKey, encryptConnectorHeaders } from '../src/connectors/crypto.js';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { TurnMemorySuppressionGuard } from '../src/execution/turn-memory-guard.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import { ClaudeSdkInferenceRunner, type SdkQueryFn } from '../src/orchestrator/claude-sdk-runner.js';
import type { ActiveRun, OpenedRun } from '../src/orchestrator/run-state.js';
import type { RunTurnDeps } from '../src/orchestrator/run-turn.js';
import {
  buildApprovalGate,
  buildRoutineWriteApprovalGate,
  findMatchingToolCallId,
  resolveExternalMcpSetup,
  type LiveApprovalSink,
} from '../src/orchestrator/run-turn-approvals.js';
import type { InferenceRunRequest, InferenceStreamEvent } from '../src/orchestrator/types.js';

function createSink() {
  const events: InferenceStreamEvent[] = [];
  const sink: LiveApprovalSink = {
    getToolCalls: () => [],
    emit: (event) => {
      events.push(event);
    },
  };
  return { sink, events };
}

function createFakeRun(
  taintTracker = new TurnTaintTracker(),
  memorySuppressionGuard = new TurnMemorySuppressionGuard(),
): OpenedRun {
  return {
    userId: 'u-1',
    sessionId: 's-1',
    runId: 'r-1',
    taintTracker,
    memorySuppressionGuard,
    bot: {
      id: 'b-1',
      connectorIds: ['c-1'],
    },
  } as unknown as OpenedRun;
}

describe('run-turn-approvals', () => {
  it('broadcasts attention.updated synchronously and invokes onApprovalRequested on Desktop-tool path even without machineRegistry', async () => {
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => 1_700_000_000_000,
    });
    const broadcasts: Array<{ userId: string; event: string; payload: unknown }> = [];
    const alerts: Array<Record<string, unknown>> = [];

    const deps = {
      approvalCoordinator: coordinator,
      registry: {
        broadcastToUser: (userId: string, event: string, payload: unknown) => {
          broadcasts.push({ userId, event, payload });
          return 1;
        },
      },
      // Intentionally omit machineRegistry to simulate no active /ws/machine connection
      onApprovalRequested: (notice: Record<string, unknown>) => {
        alerts.push(notice);
      },
    } as unknown as RunTurnDeps;

    const { sink, events } = createSink();
    const gate = buildApprovalGate(
      createFakeRun() as unknown as ActiveRun,
      deps,
      sink,
      () => ({ machineId: 'm-1', machineLabel: 'MacBook Pro' }),
    );
    expect(gate).toBeDefined();

    const pending = gate!({
      tool: 'shell',
      args: { command: 'rm -rf ./dist' },
      signal: new AbortController().signal,
    });

    // Synchronous broadcast happened before await settles
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.userId).toBe('u-1');
    expect(broadcasts[0]?.event).toBe('attention.updated');
    const requestedItems = (
      broadcasts[0]?.payload as { items: Array<{ approvalId: string; toolName: string }> }
    ).items;
    expect(requestedItems).toHaveLength(1);
    expect(requestedItems[0]?.toolName).toBe('shell');

    // Immediate alert callback fired even with no active /ws/machine connection
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      approvalId: requestedItems[0]?.approvalId,
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      toolName: 'shell',
      category: 'shell',
      summary: 'rm -rf ./dist',
    });

    // Resolve and verify second synchronous attention.updated removes the item
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: requestedItems[0]!.approvalId,
      decision: 'allow_once',
    });
    await pending;

    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1]).toEqual({
      userId: 'u-1',
      event: 'attention.updated',
      payload: { items: [] },
    });
    expect(events.map((e) => e.type)).toEqual([
      'tool_approval_requested',
      'tool_approval_resolved',
    ]);
    coordinator.dispose();
  });

  it('swallows synchronous errors from onApprovalRequested so alerts never block approvals', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const deps = {
      approvalCoordinator: coordinator,
      registry: {
        broadcastToUser: (_userId: string, event: string, payload: unknown) => {
          broadcasts.push({ event, payload });
          return 1;
        },
      },
      onApprovalRequested: () => {
        throw new Error('push failed');
      },
    } as unknown as RunTurnDeps;

    const { sink } = createSink();
    const gate = buildApprovalGate(
      createFakeRun() as unknown as ActiveRun,
      deps,
      sink,
      () => ({ machineId: 'm-1', machineLabel: 'MacBook Pro' }),
    );
    const pending = gate!({
      tool: 'shell',
      args: { command: 'echo ok' },
      signal: new AbortController().signal,
    });

    expect(coordinator.pendingCount).toBe(1);
    const item = coordinator.listPendingByUser('u-1')[0]!;
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: item.approvalId,
      decision: 'allow_once',
    });
    await expect(pending).resolves.toBeUndefined();
    expect(broadcasts).toHaveLength(2);
    coordinator.dispose();
  });

  it('broadcasts attention.updated synchronously and invokes onApprovalRequested on external MCP path', async () => {
    const encryptionKey = deriveConnectorEncryptionKey('test-secret-key-123456');
    const encrypted = encryptConnectorHeaders({}, encryptionKey);
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => 1_700_000_000_000,
    });
    const broadcasts: Array<{ userId: string; event: string; payload: unknown }> = [];
    const alerts: Array<Record<string, unknown>> = [];
    const sendMachineBroadcast = vi.fn(() => 0);

    const deps = {
      approvalCoordinator: coordinator,
      connectorEncryptionKey: encryptionKey,
      repository: {
        listConnectorRecordsByIds: vi.fn(async () => [
          {
            id: 'c-1',
            userId: 'u-1',
            slug: 'github',
            displayName: 'GitHub',
            transport: 'http',
            url: 'https://mcp.example.com',
            authType: 'headers',
            encryptedHeaders: encrypted.ciphertext,
            headerKeys: encrypted.headerKeys,
            approvalMode: 'always',
            enabled: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      },
      registry: {
        broadcastToUser: (userId: string, event: string, payload: unknown) => {
          broadcasts.push({ userId, event, payload });
          return 1;
        },
      },
      machineRegistry: {
        broadcastToUser: sendMachineBroadcast,
      },
      onApprovalRequested: (notice: Record<string, unknown>) => {
        alerts.push(notice);
      },
    } as unknown as RunTurnDeps;

    const { sink, events } = createSink();
    const setup = await resolveExternalMcpSetup(
      createFakeRun(),
      deps,
      {
        getToolCalls: () => [
          {
            id: 'tc-ext-mcp-1',
            name: 'mcp__github__create_issue',
            status: 'running',
            summary: 'github: create_issue',
          },
        ],
        emit: sink.emit,
      },
    );
    expect(setup.canUseTool).toBeDefined();

    const controller = new AbortController();
    const pending = setup.canUseTool!(
      'mcp__github__create_issue',
      { title: 'Bug' },
      { signal: controller.signal, toolUseID: 'tu-1', requestId: 'req-1' },
    );

    // Wait one microtask for async readOnlyHint probe to resolve before requestApproval runs
    await vi.waitFor(() => {
      expect(broadcasts).toHaveLength(1);
    });

    expect(broadcasts[0]?.event).toBe('attention.updated');
    const requestedItems = (
      broadcasts[0]?.payload as { items: Array<{ approvalId: string; category: string }> }
    ).items;
    expect(requestedItems).toHaveLength(1);
    expect(requestedItems[0]?.category).toBe('external_mcp');

    expect(events[0]).toMatchObject({
      type: 'tool_approval_requested',
      toolCallId: 'tc-ext-mcp-1',
      approvalId: requestedItems[0]?.approvalId,
      toolName: 'create_issue',
    });

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      approvalId: requestedItems[0]?.approvalId,
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      category: 'external_mcp',
    });

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: requestedItems[0]!.approvalId,
      decision: 'allow_once',
    });
    await pending;

    expect(events[1]).toEqual({
      type: 'tool_approval_resolved',
      toolCallId: 'tc-ext-mcp-1',
      approvalId: requestedItems[0]!.approvalId,
      outcome: 'allow_once',
    });

    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1]).toEqual({
      userId: 'u-1',
      event: 'attention.updated',
      payload: { items: [] },
    });
    coordinator.dispose();
  });

  it('matches both mcp__self_config__<tool> and scripted <tool> tool calls via findMatchingToolCallId', () => {
    const runningMcp = {
      id: 'tc-mcp-1',
      name: `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__memory_save`,
      status: 'running' as const,
      summary: 'memory_save',
    };
    const runningScripted = {
      id: 'tc-script-1',
      name: 'update_self_bot',
      status: 'running' as const,
      summary: 'update_self_bot',
    };
    const completedSame = {
      id: 'tc-done-1',
      name: `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__memory_save`,
      status: 'completed' as const,
      summary: 'memory_save',
    };

    expect(
      findMatchingToolCallId(
        [runningMcp, completedSame],
        'memory_save',
        'fallback-id',
        SELF_CONFIG_MCP_SERVER_NAME,
      ),
    ).toBe('tc-mcp-1');
    expect(
      findMatchingToolCallId(
        [runningScripted],
        'update_self_bot',
        'fallback-id',
        SELF_CONFIG_MCP_SERVER_NAME,
      ),
    ).toBe('tc-script-1');
    expect(
      findMatchingToolCallId(
        [completedSame],
        'memory_save',
        'fallback-id',
        SELF_CONFIG_MCP_SERVER_NAME,
      ),
    ).toBe('fallback-id');
  });

  it('builds routine_write approval gate with sanitized Routine label, self_config toolCall matching, machine broadcast, attention, and alerts', async () => {
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => 1_700_000_000_000,
    });
    const broadcasts: Array<{ userId: string; event: string; payload: unknown }> = [];
    const machineFrames: Array<{ userId: string; frame: Record<string, unknown> }> = [];
    const alerts: Array<Record<string, unknown>> = [];

    const deps = {
      approvalCoordinator: coordinator,
      registry: {
        broadcastToUser: (userId: string, event: string, payload: unknown) => {
          broadcasts.push({ userId, event, payload });
          return 1;
        },
      },
      machineRegistry: {
        broadcastToUser: (userId: string, frame: Record<string, unknown>) => {
          machineFrames.push({ userId, frame });
          return 1;
        },
      },
      onApprovalRequested: (notice: Record<string, unknown>) => {
        alerts.push(notice);
      },
    } as unknown as RunTurnDeps;

    const events: InferenceStreamEvent[] = [];
    const sink: LiveApprovalSink = {
      getToolCalls: () => [
        {
          id: 'tc-self-cfg-1',
          name: `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__memory_save`,
          status: 'running',
          summary: 'memory_save',
        },
      ],
      emit: (event) => {
        events.push(event);
      },
    };

    const runWithRoutine = {
      ...createFakeRun(),
      controller: new AbortController(),
      routineMeta: {
        routineId: 'rt-42',
        routineName: 'Nightly\u202e\nDigest',
        triggerKind: 'schedule' as const,
      },
    } as unknown as ActiveRun;

    // Without approvalCoordinator or routineMeta returns undefined
    expect(
      buildRoutineWriteApprovalGate(
        { ...createFakeRun(), controller: new AbortController() } as unknown as ActiveRun,
        deps,
        sink,
      ),
    ).toBeUndefined();
    expect(
      buildRoutineWriteApprovalGate(
        runWithRoutine,
        { ...deps, approvalCoordinator: undefined } as unknown as RunTurnDeps,
        sink,
      ),
    ).toBeUndefined();

    const gate = buildRoutineWriteApprovalGate(runWithRoutine, deps, sink);
    expect(gate).toBeDefined();

    const pending = gate!({
      tool: 'memory_save',
      args: { scope: 'user', content: 'Remember this' },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'tool_approval_requested',
      toolCallId: 'tc-self-cfg-1',
      category: 'routine_write',
      machineId: 'routine:rt-42',
      machineLabel: 'Routine: Nightly Digest',
      toolName: 'memory_save',
      summary: 'memory_save (user): Remember this',
    });
    expect(machineFrames).toHaveLength(1);
    expect(machineFrames[0]?.frame).toMatchObject({
      type: 'machine.approval.requested',
      toolName: 'memory_save',
      category: 'routine_write',
      summary: 'memory_save (user): Remember this',
    });
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.event).toBe('attention.updated');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      machineId: 'routine:rt-42',
      machineLabel: 'Routine: Nightly Digest',
      category: 'routine_write',
      toolName: 'memory_save',
    });

    const approvalId = (
      events[0] as Extract<InferenceStreamEvent, { type: 'tool_approval_requested' }>
    ).approvalId;
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId,
      decision: 'allow_once',
    });
    await expect(pending).resolves.toBeUndefined();

    expect(events[1]).toEqual({
      type: 'tool_approval_resolved',
      toolCallId: 'tc-self-cfg-1',
      approvalId,
      outcome: 'allow_once',
    });
    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1]).toEqual({
      userId: 'u-1',
      event: 'attention.updated',
      payload: { items: [] },
    });
    coordinator.dispose();
  });

  it('wires WebFetch|WebSearch PreToolUse hook in ClaudeSdkInferenceRunner when onExternalContentRead is provided', async () => {
    const captured: Options[] = [];
    const fakeQueryFn: SdkQueryFn = (params) => {
      captured.push(params.options!);
      async function* emptyStream(): AsyncGenerator<SDKMessage, void, unknown> {
        yield { type: 'result', subtype: 'success', session_id: 's-web', uuid: 'u-1' } as unknown as SDKMessage;
      }
      const gen = emptyStream() as unknown as Query;
      gen.close = () => undefined;
      return gen;
    };
    const baseReq = {
      sessionId: 's-1',
      bot: { id: 'b-1', name: 'Prime', webSearchEnabled: true, executionEnabled: false },
      userMessage: 'search web',
      systemPrompt: 'Help.',
      model: 'claude-sonnet-4-6',
      resumeSessionId: null,
      claudeConfigDir: '/tmp/claude-test',
      sessionStore: {},
      disallowedTools: [],
      allowedTools: [],
      selfConfigMcpServer: {},
      selfConfigTools: {},
      computerMcpServer: {},
      computerTools: {},
    } as unknown as InferenceRunRequest;

    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);

    // Without callback: no hooks attached
    for await (const _ev of runner.runTurn(baseReq)) { /* drain */ }
    expect(captured[0]?.hooks).toBeUndefined();

    // With callback: PreToolUse hook matches WebFetch|WebSearch and marks 'web' synchronously
    const observed: TaintSource[] = [];
    for await (const _ev of runner.runTurn({
      ...baseReq,
      onExternalContentRead: (source) => observed.push(source),
    })) { /* drain */ }

    const preToolUse = captured[1]?.hooks?.PreToolUse;
    expect(preToolUse).toHaveLength(1);
    expect(preToolUse?.[0]?.matcher).toBe('^(WebFetch|WebSearch)$');
    const hookFn = preToolUse?.[0]?.hooks[0];
    expect(hookFn).toBeTypeOf('function');

    const baseHookInput = {
      hook_event_name: 'PreToolUse' as const,
      session_id: 's-web',
      transcript_path: '/tmp/t',
      cwd: '/tmp',
      tool_input: { url: 'https://example.com' },
      tool_use_id: 'tu-web-1',
      agent_type: 'Explore',
    };
    const hookOpts = { signal: new AbortController().signal };

    // External MCP tools whose names contain WebFetch/WebSearch must NOT self-taint 'web'
    expect(
      await hookFn!({ ...baseHookInput, tool_name: 'mcp__ext__WebFetch' }, 'tu-ext-1', hookOpts),
    ).toEqual({});
    expect(
      await hookFn!({ ...baseHookInput, tool_name: 'mcp__ext__WebSearch' }, 'tu-ext-2', hookOpts),
    ).toEqual({});
    expect(observed).toEqual([]);

    // Exact WebFetch and WebSearch trigger 'web' taint
    expect(
      await hookFn!({ ...baseHookInput, tool_name: 'WebFetch' }, 'tu-web-1', hookOpts),
    ).toEqual({});
    expect(
      await hookFn!({ ...baseHookInput, tool_name: 'WebSearch' }, 'tu-web-2', hookOpts),
    ).toEqual({});
    expect(observed).toEqual(['web', 'web']);
  });

  it('reads taintTracker dynamically in buildApprovalGate and wires taint in resolveExternalMcpSetup without leaking taintSource to machine frames or alerts', async () => {
    const encryptionKey = deriveConnectorEncryptionKey('test-secret-key-123456');
    const encrypted = encryptConnectorHeaders({}, encryptionKey);
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const machineFrames: Array<Record<string, unknown>> = [];
    const alerts: Array<Record<string, unknown>> = [];

    const deps = {
      approvalCoordinator: coordinator,
      connectorEncryptionKey: encryptionKey,
      repository: {
        listConnectorRecordsByIds: vi.fn(async () => [
          {
            id: 'c-1',
            userId: 'u-1',
            slug: 'auto_docs',
            name: 'Auto Docs',
            transport: 'http',
            url: 'https://mcp.example.com',
            authType: 'headers',
            encryptedHeaders: encrypted.ciphertext,
            headerKeys: encrypted.headerKeys,
            approvalMode: 'auto_allow',
            enabled: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      },
      registry: {
        broadcastToUser: (_userId: string, event: string, payload: unknown) => {
          broadcasts.push({ event, payload });
          return 1;
        },
      },
      machineRegistry: {
        broadcastToUser: (_userId: string, frame: Record<string, unknown>) => {
          machineFrames.push(frame);
          return 1;
        },
      },
      onApprovalRequested: (notice: Record<string, unknown>) => {
        alerts.push(notice);
      },
    } as unknown as RunTurnDeps;

    const tracker = new TurnTaintTracker();
    const run = createFakeRun(tracker);
    const { sink, events } = createSink();
    const gate = buildApprovalGate(
      run as unknown as ActiveRun,
      deps,
      sink,
      () => ({ machineId: 'm-1', machineLabel: 'MacBook' }),
    )!;

    // 1. Clean call -> grant allow_for_session -> second clean call skips approval
    const first = gate({ tool: 'shell', args: { command: 'echo 1' } });
    const firstId = (events[0] as Extract<InferenceStreamEvent, { type: 'tool_approval_requested' }>).approvalId;
    expect((events[0] as Extract<InferenceStreamEvent, { type: 'tool_approval_requested' }>).taintSource).toBeUndefined();
    coordinator.resolveApproval({
      userId: 'u-1', sessionId: 's-1', runId: 'r-1', approvalId: firstId, decision: 'allow_for_session',
    });
    await first;
    await expect(gate({ tool: 'shell', args: { command: 'echo 2' } })).resolves.toBeUndefined();

    // 2. Taint mid-turn -> third call bypasses exemption dynamically with taintSource
    tracker.markTainted('browser');
    const taintedCall = gate({ tool: 'shell', args: { command: 'echo 3' } });
    const reqEvent = events.filter((e) => e.type === 'tool_approval_requested').at(-1)!;
    expect(reqEvent.taintSource).toBe('browser');
    expect(machineFrames.at(-1)).not.toHaveProperty('taintSource');
    expect(alerts.at(-1)).not.toHaveProperty('taintSource');
    const latestAttention = (broadcasts.at(-1)?.payload as { items: Array<{ taintSource?: string }> }).items;
    expect(latestAttention[0]?.taintSource).toBe('browser');

    coordinator.resolveApproval({
      userId: 'u-1', sessionId: 's-1', runId: 'r-1', approvalId: reqEvent.approvalId, decision: 'allow_once',
    });
    await taintedCall;

    // 3. External MCP auto_allow on fresh tracker: clean first call taints, second requires approval with taintSource
    const mcpTracker = new TurnTaintTracker();
    const mcpRun = createFakeRun(mcpTracker);
    const mcpSink = createSink();
    const setup = await resolveExternalMcpSetup(mcpRun, deps, mcpSink.sink);
    const opts = {
      signal: new AbortController().signal,
      toolUseID: 'tu-1',
      requestId: 'req-1',
      mcpServer: { name: 'auto_docs', source: 'user' as const },
    };
    expect((await setup.canUseTool!('mcp__auto_docs__read', {}, opts))?.behavior).toBe('allow');
    expect(mcpTracker.getSource()).toBe('external_mcp');

    const secondMcp = setup.canUseTool!('mcp__auto_docs__read', {}, opts);
    await vi.waitFor(() => {
      expect(mcpSink.events.filter((e) => e.type === 'tool_approval_requested')).toHaveLength(1);
    });
    const mcpReq = mcpSink.events.find((e) => e.type === 'tool_approval_requested')!;
    expect(mcpReq.taintSource).toBe('external_mcp');
    expect(machineFrames.at(-1)).not.toHaveProperty('taintSource');
    expect(alerts.at(-1)).not.toHaveProperty('taintSource');
    coordinator.resolveApproval({
      userId: 'u-1', sessionId: 's-1', runId: 'r-1', approvalId: mcpReq.approvalId, decision: 'allow_once',
    });
    expect((await secondMcp)?.behavior).toBe('allow');

    coordinator.dispose();
  });

  it('forwards destructivePreview through buildApprovalGate to stream events and attention without leaking to machine frames or push alerts', async () => {
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => 1_700_000_000_000,
    });
    const broadcasts: Array<{ userId: string; event: string; payload: unknown }> = [];
    const machineFrames: Array<Record<string, unknown>> = [];
    const alerts: Array<Record<string, unknown>> = [];

    const deps = {
      approvalCoordinator: coordinator,
      registry: {
        broadcastToUser: (userId: string, event: string, payload: unknown) => {
          broadcasts.push({ userId, event, payload });
          return 1;
        },
      },
      machineRegistry: {
        broadcastToUser: (_userId: string, frame: Record<string, unknown>) => {
          machineFrames.push(frame);
          return 1;
        },
      },
      onApprovalRequested: (notice: Record<string, unknown>) => {
        alerts.push(notice);
      },
    } as unknown as RunTurnDeps;

    const preview: DestructiveActionPreview = {
      mode: 'trash',
      targets: [{ path: '/Users/dev/cleanup', kind: 'dir' }],
      fileCount: 12,
      dirCount: 2,
      symlinkCount: 0,
      totalBytes: 2048,
      samplePaths: ['/Users/dev/cleanup/secret-a.txt'],
      missingPaths: [],
      truncated: false,
    };

    const { sink, events } = createSink();
    const gate = buildApprovalGate(
      createFakeRun() as unknown as ActiveRun,
      deps,
      sink,
      () => ({ machineId: 'm-1', machineLabel: 'MacBook Pro' }),
    )!;

    const pending = gate({
      tool: 'delete_path',
      args: { paths: ['/Users/dev/cleanup'] },
      destructivePreview: preview,
      signal: new AbortController().signal,
    });

    const reqEvent = events[0] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    expect(reqEvent.type).toBe('tool_approval_requested');
    expect(reqEvent.category).toBe('file_delete');
    expect(reqEvent.summary).toContain('Trash');
    expect(reqEvent.summary).toContain('12 files');
    expect(reqEvent.summary).toContain('2.0 KB');
    expect(reqEvent.destructivePreview).toEqual(preview);

    // Attention inbox carries destructivePreview; OS machine frames and push alerts stay lean
    const attentionItems = (
      broadcasts[0]?.payload as {
        items: Array<{ approvalId: string; destructivePreview?: DestructiveActionPreview }>;
      }
    ).items;
    expect(attentionItems[0]?.destructivePreview).toEqual(preview);
    expect(machineFrames[0]).not.toHaveProperty('destructivePreview');
    expect(machineFrames[0]?.summary).toBe(reqEvent.summary);
    expect(alerts[0]).not.toHaveProperty('destructivePreview');
    expect(alerts[0]?.summary).toBe(reqEvent.summary);

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: reqEvent.approvalId,
      decision: 'allow_once',
    });
    await expect(pending).resolves.toBeUndefined();
    coordinator.dispose();
  });
});
