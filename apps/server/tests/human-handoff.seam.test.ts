import {
  toolApprovalRequested,
  type ActiveSessionRun,
  type RunSyncState,
} from '@bots/client-core';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { HandoffRegistry } from '../src/execution/handoff-registry.js';
import { createHandoffTeardownWiring } from '../src/execution/handoff-teardown.js';
import { TurnMemorySuppressionGuard } from '../src/execution/turn-memory-guard.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import { ExecutionTargetError, type ExecutionTarget } from '../src/execution/types.js';
import { createComputerToolDispatcher } from '../src/mcp/computer-mcp.js';
import {
  buildAutoHandoffSuppressionHooks,
  buildHumanHandoffGate,
} from '../src/orchestrator/run-turn-approvals.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';
import { EMPTY_RUN_PROJECTION, type OpenedRun } from '../src/orchestrator/run-state.js';
import { streamRunTurn, type RunTurnDeps } from '../src/orchestrator/run-turn.js';
import type { InferenceStreamEvent } from '../src/orchestrator/types.js';

function makeOpenedRun(kind: 'cloud_sandbox' | 'desktop_host'): OpenedRun {
  const now = new Date().toISOString();
  const controller = new AbortController();
  return {
    userId: 'user-1',
    sessionId: 'thread-1',
    runId: 'run-1',
    botId: 'bot-1',
    bot: {
      id: 'bot-1',
      userId: 'user-1',
      name: 'Prime',
      description: 'Test bot',
      avatar: 'sparkles',
      systemPrompt: 'You are Prime.',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: true,
      targetPreference: kind === 'cloud_sandbox' ? 'auto' : 'prefer_desktop',
      skillIds: [],
      secretIds: [],
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    prompt: 'Sign in and check dashboard',
    systemPrompt: '',
    userMessage: { id: 'msg-1', role: 'user', content: 'hi', createdAt: now },
    controller,
    taintTracker: new TurnTaintTracker(),
    memorySuppressionGuard: new TurnMemorySuppressionGuard(),
    buffer: {} as OpenedRun['buffer'],
    projection: EMPTY_RUN_PROJECTION,
    sdkSessionId: 'sdk-1',
    claudeConfigDir: '/tmp/claude',
    baselineEntryCount: 0,
    resolvedExecutionTarget: {
      kind,
      targetKey: kind,
      available: true,
      target: {} as ExecutionTarget,
      promptContext:
        kind === 'cloud_sandbox'
          ? { kind: 'cloud_sandbox', botId: 'bot-1' }
          : {
              kind: 'desktop_host',
              available: true,
              label: 'MacBook',
              platform: 'darwin',
              arch: 'arm64',
              defaultCwd: '/Users/alice',
            },
    },
  };
}

function makeBrowserTarget(urls: Array<{ url: string; title: string }>): ExecutionTarget {
  let idx = 0;
  return {
    shell: async () => { throw new Error('unused'); },
    readFile: async () => { throw new Error('unused'); },
    writeFile: async () => { throw new Error('unused'); },
    editFile: async () => { throw new Error('unused'); },
    listDirectory: async () => { throw new Error('unused'); },
    findFiles: async () => { throw new Error('unused'); },
    searchContent: async () => { throw new Error('unused'); },
    browserNavigate: async () => { throw new Error('unused'); },
    browserSnapshot: async () => {
      const current = urls[Math.min(idx, urls.length - 1)]!;
      idx += 1;
      return {
        url: current.url,
        title: current.title,
        activeTabId: 'tab-auth',
        tabs: [{ tabId: 'tab-auth', url: current.url, title: current.title, active: true }],
        snapshot: '- button "Continue"',
        truncated: false,
      };
    },
    browserScreenshot: async () => { throw new Error('unused'); },
    browserAct: async () => { throw new Error('unused'); },
    deletePath: async () => { throw new Error('unused'); },
  };
}

describe('Human Handoff server seam', () => {
  it('binds HandoffRegistry only for Cloud Sandbox, sends zero Desktop machine notices, resumes with updated tab state, and keeps Run alive on deny/timeout', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const handoffRegistry = new HandoffRegistry();
    const settledEvents: Array<{ approvalId: string; outcome: string }> = [];
    handoffRegistry.onSettled((ev) =>
      settledEvents.push({ approvalId: ev.entry.approvalId, outcome: ev.outcome }),
    );

    const machineRegistry = {
      sendToMachine: vi.fn(),
      broadcastToUser: vi.fn(),
    };
    const emitted: InferenceStreamEvent[] = [];
    const sink = {
      getToolCalls: () => [],
      emit: (ev: InferenceStreamEvent) => emitted.push(ev),
    };
    const deps = {
      approvalCoordinator: coordinator,
      handoffRegistry,
      machineRegistry,
    } as unknown as RunTurnDeps;

    // Desktop Host must NOT get a Cloud Sandbox human handoff gate
    expect(buildHumanHandoffGate(makeOpenedRun('desktop_host'), deps, sink)).toBeUndefined();

    // Cloud Sandbox gets the gate
    const run = makeOpenedRun('cloud_sandbox');
    const requestHumanHandoff = buildHumanHandoffGate(run, deps, sink);
    expect(requestHumanHandoff).toBeDefined();

    const target = makeBrowserTarget([
      { url: 'https://app.example.com/login', title: 'Login' },
      { url: 'https://app.example.com/home', title: 'Home' },
      { url: 'https://app.example.com/2fa', title: '2FA' },
    ]);
    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: run.sessionId,
      requestHumanHandoff,
    });

    // 1. Resume flow (allow_once)
    const resumePromise = dispatcher.invoke('browser_request_handoff', {
      reason: 'Login wall',
      prompt: 'Please sign in.',
    });
    await vi.waitFor(() => expect(emitted).toHaveLength(1));

    expect(machineRegistry.sendToMachine).not.toHaveBeenCalled();
    expect(machineRegistry.broadcastToUser).not.toHaveBeenCalled();

    const reqEvent = emitted[0] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    expect(reqEvent.category).toBe('human_handoff');
    expect(reqEvent.machineId).toBe('cloud_sandbox');

    const regEntry = handoffRegistry.getByApprovalId(reqEvent.approvalId);
    expect(regEntry).toMatchObject({
      userId: 'user-1',
      threadId: 'thread-1',
      runId: 'run-1',
      botId: 'bot-1',
      approvalId: reqEvent.approvalId,
      tabId: 'tab-auth',
    });

    // Server-side rejection of allow_for_session leaves registry active
    expect(
      coordinator.resolveApproval({
        userId: 'user-1',
        sessionId: 'thread-1',
        runId: 'run-1',
        approvalId: reqEvent.approvalId,
        decision: 'allow_for_session',
      }),
    ).toEqual({ resolved: false, approvalId: reqEvent.approvalId });
    expect(handoffRegistry.size).toBe(1);

    // allow_once resumes and settles registry once
    coordinator.resolveApproval({
      userId: 'user-1',
      sessionId: 'thread-1',
      runId: 'run-1',
      approvalId: reqEvent.approvalId,
      decision: 'allow_once',
    });
    const resumeResult = await resumePromise;
    expect(resumeResult).toMatchObject({
      ok: true,
      code: 'HANDOFF_RESUMED',
      data: {
        resumed: true,
        url: 'https://app.example.com/home',
        title: 'Home',
      },
    });
    expect(handoffRegistry.size).toBe(0);
    expect(run.controller.signal.aborted).toBe(false);

    // 2. Deny flow returns error tool result without aborting the Run
    const denyPromise = dispatcher.invoke('browser_request_handoff', {
      reason: '2FA wall',
      prompt: 'Enter 2FA code.',
    });
    await vi.waitFor(() => expect(emitted).toHaveLength(3));
    const denyReq = emitted[2] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    coordinator.resolveApproval({
      userId: 'user-1',
      sessionId: 'thread-1',
      runId: 'run-1',
      approvalId: denyReq.approvalId,
      decision: 'deny',
    });
    const denyResult = await denyPromise;
    expect(denyResult.ok).toBe(false);
    expect(denyResult.code).toBe('APPROVAL_DENIED');
    expect(handoffRegistry.size).toBe(0);
    expect(run.controller.signal.aborted).toBe(false);
    expect(settledEvents).toEqual([
      { approvalId: reqEvent.approvalId, outcome: 'allow_once' },
      { approvalId: denyReq.approvalId, outcome: 'deny' },
    ]);

    // 3. Run Stop aborts signal and settles pending handoff as cancelled
    const abortPromise = dispatcher.invoke('browser_request_handoff', {
      reason: 'CAPTCHA',
      prompt: 'Solve CAPTCHA.',
    });
    await vi.waitFor(() => expect(emitted).toHaveLength(5));
    const abortReq = emitted[4] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    run.controller.abort();
    const abortResult = await abortPromise;
    expect(abortResult.ok).toBe(false);
    expect(abortResult.code).toBe('EXECUTION_ERROR');
    expect(handoffRegistry.size).toBe(0);
    expect(settledEvents[2]).toEqual({
      approvalId: abortReq.approvalId,
      outcome: 'cancelled',
    });

    // 4. Timeout returns APPROVAL_TIMEOUT without throwing ExecutionTargetError out of dispatcher
    const timeoutDispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-1',
      requestHumanHandoff: async () => {
        throw new ExecutionTargetError('APPROVAL_TIMEOUT', 'timed out');
      },
    });
    const timeoutResult = await timeoutDispatcher.invoke('browser_request_handoff', {
      reason: 'Login',
      prompt: 'Sign in',
    });
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.code).toBe('APPROVAL_TIMEOUT');

    coordinator.dispose();
    handoffRegistry.dispose();
  });

  it('documents browser_request_handoff and no-plaintext-credential policy in system prompt', () => {
    const run = makeOpenedRun('cloud_sandbox');
    const prompt = buildBotSystemPrompt(run.bot, {
      workspaceContext: { kind: 'cloud_sandbox', botId: run.bot.id },
    });
    expect(prompt).toContain('browser_request_handoff');
    expect(prompt).toContain('NEVER ask the user for plaintext passwords');
    expect(prompt).toContain('Cloud Sandbox');
    expect(prompt).toContain('Desktop Host');
  });

  it('binds explicit toolCallId or claims earliest unclaimed concurrent same-tool call without duplicate client-core rows', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const handoffRegistry = new HandoffRegistry();
    const emitted: InferenceStreamEvent[] = [];
    const runningCalls = [
      {
        id: 'tc-nav-1',
        name: 'mcp__computer__browser_navigate',
        status: 'running' as const,
        summary: 'browser_navigate',
      },
      {
        id: 'tc-nav-2',
        name: 'mcp__computer__browser_navigate',
        status: 'running' as const,
        summary: 'browser_navigate',
      },
      {
        id: 'tc-explicit-3',
        name: 'mcp__computer__browser_act',
        status: 'running' as const,
        summary: 'browser_act',
      },
    ];
    const sink = {
      getToolCalls: () => runningCalls,
      emit: (ev: InferenceStreamEvent) => emitted.push(ev),
    };
    const deps = {
      approvalCoordinator: coordinator,
      handoffRegistry,
      registry: { broadcastToUser: vi.fn(() => 1) },
    } as unknown as RunTurnDeps;

    const run = makeOpenedRun('cloud_sandbox');
    const gate = buildHumanHandoffGate(run, deps, sink)!;

    // Two concurrent auto-handoffs without explicit toolCallId on same-named running calls
    const p1 = gate({
      autoTriggered: true,
      sourceTool: 'browser_navigate',
      origin: 'https://first.example.com',
      reason: 'Cloudflare verification required on first.example.com',
      prompt: 'Complete verification on first.example.com',
      tabId: 'tab-1',
      url: 'https://first.example.com/a',
      title: 'Just a moment...',
    });
    const p2 = gate({
      autoTriggered: true,
      sourceTool: 'browser_navigate',
      origin: 'https://second.example.com',
      reason: 'Cloudflare verification required on second.example.com',
      prompt: 'Complete verification on second.example.com',
      tabId: 'tab-2',
      url: 'https://second.example.com/b',
      title: 'Just a moment...',
    });
    // Explicit toolCallId binds directly
    const p3 = gate({
      autoTriggered: true,
      sourceTool: 'browser_act',
      toolCallId: 'tc-explicit-3',
      origin: 'https://third.example.com',
      reason: 'AWS WAF verification required on third.example.com',
      prompt: 'Complete verification on third.example.com',
      tabId: 'tab-3',
      url: 'https://third.example.com/c',
      title: 'Human Verification',
    });

    const reqEvents = emitted.filter(
      (e): e is Extract<InferenceStreamEvent, { type: 'tool_approval_requested' }> =>
        e.type === 'tool_approval_requested',
    );
    expect(reqEvents).toHaveLength(3);
    expect(reqEvents[0]).toMatchObject({
      toolCallId: 'tc-nav-1',
      toolName: 'browser_navigate',
    });
    expect(reqEvents[1]).toMatchObject({
      toolCallId: 'tc-nav-2',
      toolName: 'browser_navigate',
    });
    expect(reqEvents[2]).toMatchObject({
      toolCallId: 'tc-explicit-3',
      toolName: 'browser_act',
    });

    // Fold into client-core reducer: must attach onto existing 3 tool calls with zero duplicates
    let state: RunSyncState = {
      messagesBySessionId: {},
      activeRunBySessionId: {
        'thread-1': {
          runId: 'run-1',
          botId: 'bot-1',
          prompt: run.userMessage,
          lastSeq: 0,
          status: 'streaming',
          thinking: '',
          content: '',
          toolCalls: runningCalls.map((c) => ({ ...c })),
          subagents: [],
        } satisfies ActiveSessionRun,
      },
      pendingMessageBySessionId: {},
      chatErrorBySessionId: {},
    };
    for (const [idx, ev] of reqEvents.entries()) {
      const outcome = toolApprovalRequested(
        state,
        {
          sessionId: 'thread-1',
          runId: 'run-1',
          toolCallId: ev.toolCallId,
          approvalId: ev.approvalId,
          category: ev.category,
          machineId: ev.machineId,
          machineLabel: ev.machineLabel,
          toolName: ev.toolName,
          summary: ev.summary,
          input: ev.input,
          expiresAt: ev.expiresAt,
        },
        idx + 1,
      );
      if (outcome.state) {
        state = { ...state, ...outcome.state };
      }
    }
    const reducedCalls = state.activeRunBySessionId['thread-1']!.toolCalls;
    expect(reducedCalls).toHaveLength(3);
    expect(reducedCalls.map((c) => c.id)).toEqual([
      'tc-nav-1',
      'tc-nav-2',
      'tc-explicit-3',
    ]);
    expect(reducedCalls.every((c) => c.status === 'awaiting_approval')).toBe(
      true,
    );

    for (const ev of reqEvents) {
      coordinator.resolveApproval({
        userId: 'user-1',
        sessionId: 'thread-1',
        runId: 'run-1',
        approvalId: ev.approvalId,
        decision: 'allow_once',
      });
    }
    await Promise.all([p1, p2, p3]);
    coordinator.dispose();
    handoffRegistry.dispose();
  });

  it('sanitizes auto-handoff previews/summaries to host/origin-only, broadcasts attention.updated on request and resolve, and dispatches request-time Web Push with zero Desktop notices', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const handoffRegistry = new HandoffRegistry();
    const emitted: InferenceStreamEvent[] = [];
    const broadcasts: Array<{ userId: string; event: string; payload: unknown }> = [];
    const alerts: Array<Record<string, unknown>> = [];
    const machineRegistry = {
      broadcastToUser: vi.fn(),
      sendToMachine: vi.fn(),
    };
    const sink = {
      getToolCalls: () => [
        {
          id: 'tc-nav-secret',
          name: 'mcp__computer__browser_navigate',
          status: 'running' as const,
          summary: 'browser_navigate',
        },
      ],
      emit: (ev: InferenceStreamEvent) => emitted.push(ev),
    };
    const deps = {
      approvalCoordinator: coordinator,
      handoffRegistry,
      machineRegistry,
      registry: {
        broadcastToUser: (userId: string, event: string, payload: unknown) => {
          broadcasts.push({ userId, event, payload });
          return 1;
        },
      },
      onApprovalRequested: (notice: Record<string, unknown>) => {
        alerts.push(notice);
      },
    } as unknown as RunTurnDeps;

    const run = makeOpenedRun('cloud_sandbox');
    const gate = buildHumanHandoffGate(run, deps, sink)!;

    const pending = gate({
      autoTriggered: true,
      sourceTool: 'browser_navigate',
      origin: 'https://Shop.Example.com:443/checkout?token=secret123#frag-99',
      reason:
        'Cloudflare verification required on https://Shop.Example.com/checkout?token=secret123#frag-99',
      prompt:
        'Complete verification on https://Shop.Example.com/checkout?token=secret123#frag-99',
      tabId: 'tab-1',
      url: 'https://Shop.Example.com/checkout?token=secret123#frag-99',
      title: 'UNTRUSTED_PAGE_TITLE_DO_NOT_LEAK',
    });

    const reqEvent = emitted[0] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    const serialized = JSON.stringify({
      event: reqEvent,
      broadcast: broadcasts[0],
      alert: alerts[0],
    });
    expect(serialized).not.toContain('token=secret123');
    expect(serialized).not.toContain('frag-99');
    expect(serialized).not.toContain('UNTRUSTED_PAGE_TITLE_DO_NOT_LEAK');
    expect(reqEvent.input).toEqual({
      reason: 'Cloudflare verification required on https://shop.example.com',
      prompt: 'Complete verification on https://shop.example.com',
      url: 'https://shop.example.com',
    });
    expect(reqEvent.summary).toBe(
      'Cloudflare verification required on https://shop.example.com',
    );

    // Zero Desktop machine.approval.requested notices
    expect(machineRegistry.broadcastToUser).not.toHaveBeenCalled();
    expect(machineRegistry.sendToMachine).not.toHaveBeenCalled();

    // attention.updated broadcast + request-time Web Push alert on request
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.event).toBe('attention.updated');
    expect(
      (broadcasts[0]?.payload as { items: Array<{ approvalId: string }> }).items,
    ).toHaveLength(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      approvalId: reqEvent.approvalId,
      userId: 'user-1',
      sessionId: 'thread-1',
      runId: 'run-1',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      toolName: 'browser_navigate',
      category: 'human_handoff',
      summary: 'Cloudflare verification required on https://shop.example.com',
    });

    // Resolve -> second attention.updated with empty items, NO second Web Push alert
    coordinator.resolveApproval({
      userId: 'user-1',
      sessionId: 'thread-1',
      runId: 'run-1',
      approvalId: reqEvent.approvalId,
      decision: 'allow_once',
    });
    await pending;

    expect(broadcasts).toHaveLength(2);
    expect(broadcasts[1]).toEqual({
      userId: 'user-1',
      event: 'attention.updated',
      payload: { items: [] },
    });
    expect(alerts).toHaveLength(1);

    coordinator.dispose();
    handoffRegistry.dispose();
  });

  it('awaits bounded live-session teardown before requestHumanHandoff resolves on allow_once and isolates teardown timeouts/errors', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const handoffRegistry = new HandoffRegistry();
    const order: string[] = [];
    let releaseClose!: () => void;
    const closeByApprovalId = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push('close_started');
          releaseClose = () => {
            order.push('close_finished');
            resolve();
          };
        }),
    );
    const wiring = createHandoffTeardownWiring(
      handoffRegistry,
      { closeByApprovalId },
      { timeoutMs: 500 },
    );

    const emitted: InferenceStreamEvent[] = [];
    const sink = {
      getToolCalls: () => [],
      emit: (ev: InferenceStreamEvent) => emitted.push(ev),
    };
    const deps = {
      approvalCoordinator: coordinator,
      handoffRegistry,
      awaitHandoffTeardown: wiring.awaitTeardown,
      registry: { broadcastToUser: vi.fn(() => 1) },
    } as unknown as RunTurnDeps;

    const run = makeOpenedRun('cloud_sandbox');
    const gate = buildHumanHandoffGate(run, deps, sink)!;

    let resumed = false;
    const resumePromise = gate({
      autoTriggered: true,
      sourceTool: 'browser_navigate',
      origin: 'https://example.com',
      reason: 'Cloudflare verification required on example.com',
      prompt: 'Complete verification on example.com',
      tabId: 'tab-1',
      url: 'https://example.com',
    }).then(() => {
      resumed = true;
      order.push('gate_resolved');
    });

    const reqEv = emitted[0] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    coordinator.resolveApproval({
      userId: 'user-1',
      sessionId: 'thread-1',
      runId: 'run-1',
      approvalId: reqEv.approvalId,
      decision: 'allow_once',
    });

    // Give microtasks a chance to settle; gate MUST still be awaiting teardown
    await Promise.resolve();
    await Promise.resolve();
    expect(closeByApprovalId).toHaveBeenCalledTimes(1);
    expect(resumed).toBe(false);

    releaseClose();
    await resumePromise;
    expect(resumed).toBe(true);
    expect(order).toEqual(['close_started', 'close_finished', 'gate_resolved']);
    wiring.unsubscribe();

    // Bounded timeout + error isolation: hanging and rejecting teardowns must not hang or reject resume
    const hangingWiring = createHandoffTeardownWiring(
      handoffRegistry,
      { closeByApprovalId: () => new Promise<void>(() => {}) },
      { timeoutMs: 25 },
    );
    const failingWiring = createHandoffTeardownWiring(
      handoffRegistry,
      { closeByApprovalId: async () => { throw new Error('bridge close boom'); } },
      { timeoutMs: 500 },
    );
    await expect(
      hangingWiring.awaitTeardown('appr-hang', 'Handoff completed'),
    ).resolves.toBeUndefined();
    await expect(
      failingWiring.awaitTeardown('appr-err', 'Handoff completed'),
    ).resolves.toBeUndefined();

    hangingWiring.unsubscribe();
    failingWiring.unsubscribe();
    coordinator.dispose();
    handoffRegistry.dispose();
  });

  it('preserves Thread suppressions across continuation turns (continuationDepth > 0), resets on fresh user turns (continuationDepth === 0), and scopes suppression hooks to Cloud Sandbox', async () => {
    const handoffRegistry = new HandoffRegistry();
    handoffRegistry.suppressAutoHandoff({
      userId: 'user-1',
      threadId: 'thread-1',
      tabId: 'tab-1',
      origin: 'https://blocked.example.com/page?q=1',
      reason: 'denied',
      provider: 'cloudflare',
    });
    handoffRegistry.suppressAutoHandoff({
      userId: 'user-1',
      threadId: 'thread-2',
      tabId: 'tab-1',
      origin: 'https://other.example.com',
      reason: 'timed_out',
    });

    const deps = {
      handoffRegistry,
      model: 'claude-sonnet-4-6',
      repository: {
        listSkillsByIds: async () => [],
        listConnectorsByUserId: async () => [],
        listDesktopHostsByUserId: async () => [],
      },
      leases: {
        acquire: async () => ({
          sdkSessionId: null,
          claudeConfigDir: '/tmp/claude',
        }),
        bindSession: () => {},
        dropByBotId: async () => {},
        drop: async () => {},
      },
      sessionStore: {
        loadMainTranscript: async () => null,
      },
      registry: { broadcastToUser: vi.fn(() => 1) },
      runner: {
        async *runTurn() {
          yield {
            type: 'completed' as const,
            message: {
              id: 'asst-1',
              role: 'assistant' as const,
              content: 'done',
              createdAt: new Date().toISOString(),
            },
          };
        },
      },
    } as unknown as RunTurnDeps;

    const sinks = { onOpen: () => {}, onEvent: (r: OpenedRun) => r };

    // Auto-continuation turn (continuationDepth: 1) MUST preserve suppressions
    const contRun = { ...makeOpenedRun('cloud_sandbox'), continuationDepth: 1 };
    const contResult = await streamRunTurn(contRun, deps, sinks);
    expect(contResult.kind).toBe('completed');
    expect(
      handoffRegistry.getAutoHandoffSuppression(
        'user-1',
        'thread-1',
        'tab-1',
        'https://blocked.example.com',
      ),
    ).toMatchObject({ reason: 'denied', provider: 'cloudflare' });

    // Suppression hooks work for Cloud Sandbox and are omitted for Desktop Host
    expect(
      buildAutoHandoffSuppressionHooks(makeOpenedRun('desktop_host'), deps),
    ).toBeUndefined();
    const hooks = buildAutoHandoffSuppressionHooks(contRun, deps)!;
    expect(hooks.get('tab-1', 'https://blocked.example.com')).toMatchObject({
      reason: 'denied',
    });
    hooks.record({
      tabId: 'tab-1',
      origin: 'https://still.example.com/path?x=1',
      reason: 'still_blocked',
      provider: 'aws_waf',
    });
    expect(hooks.get('tab-1', 'https://still.example.com')).toMatchObject({
      reason: 'still_blocked',
      provider: 'aws_waf',
    });

    // Fresh user turn (continuationDepth omitted / 0) clears ONLY thread-1 suppressions
    const freshRun = { ...makeOpenedRun('cloud_sandbox'), continuationDepth: 0 };
    const freshResult = await streamRunTurn(freshRun, deps, sinks);
    expect(freshResult.kind).toBe('completed');
    expect(
      handoffRegistry.getAutoHandoffSuppression(
        'user-1',
        'thread-1',
        'tab-1',
        'https://blocked.example.com',
      ),
    ).toBeUndefined();
    expect(
      handoffRegistry.getAutoHandoffSuppression(
        'user-1',
        'thread-1',
        'tab-1',
        'https://still.example.com',
      ),
    ).toBeUndefined();
    expect(
      handoffRegistry.getAutoHandoffSuppression(
        'user-1',
        'thread-2',
        'tab-1',
        'https://other.example.com',
      ),
    ).toMatchObject({ reason: 'timed_out' });

    handoffRegistry.dispose();
  });
});
