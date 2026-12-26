import { describe, expect, it, vi } from 'vitest';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { HandoffRegistry } from '../src/execution/handoff-registry.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import { ExecutionTargetError, type ExecutionTarget } from '../src/execution/types.js';
import { createComputerToolDispatcher } from '../src/mcp/computer-mcp.js';
import { buildHumanHandoffGate } from '../src/orchestrator/run-turn-approvals.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';
import { EMPTY_RUN_PROJECTION, type OpenedRun } from '../src/orchestrator/run-state.js';
import type { RunTurnDeps } from '../src/orchestrator/run-turn.js';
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
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    },
    prompt: 'Sign in and check dashboard',
    systemPrompt: '',
    userMessage: { id: 'msg-1', role: 'user', content: 'hi', createdAt: now },
    controller,
    taintTracker: new TurnTaintTracker(),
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
});
