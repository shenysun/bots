import { describe, expect, it } from 'vitest';
import {
  ApprovalCoordinator,
  sanitizeApprovalInputPreview,
  summarizeApprovalToolCall,
  type ApprovalRequestedNotice,
} from '../src/execution/approval-coordinator.js';
import { TurnTaintTracker } from '../src/execution/turn-taint.js';
import {
  applyRunEvent,
  EMPTY_RUN_PROJECTION,
  toRunEnvelope,
  type ActiveRun,
} from '../src/orchestrator/run-state.js';
import type {
  ApprovalAlertNotice as ReexportedApprovalAlertNotice,
  RunTurnDeps,
} from '../src/orchestrator/run-turn.js';
import {
  buildApprovalGate,
  buildCloudSecretApprovalGate,
  type LiveApprovalSink,
} from '../src/orchestrator/run-turn-approvals.js';
import type {
  ApprovalAlertNotice,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';

describe('ApprovalCoordinator secretNames single-use enforcement', () => {
  it('bypasses existing allow_for_session exemption for secretNames without revoking it for non-secret calls, rejects allow_for_session, and surfaces secretNames on notice and AttentionItem', async () => {
    let nowMs = 1_700_000_000_000;
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => nowMs,
    });
    const notices: ApprovalRequestedNotice[] = [];
    const resolvedOutcomes: string[] = [];

    // 1. Grant normal session exemption for shell
    const cleanGrant = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'ls' },
      onRequested: (ev) => notices.push(ev),
    });
    expect(notices).toHaveLength(1);
    expect('secretNames' in notices[0]!).toBe(false);

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: notices[0]!.approvalId,
      decision: 'allow_for_session',
    });
    await expect(cleanGrant).resolves.toBeUndefined();
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      true,
    );

    // 2. Empty secretNames array still uses the existing session exemption
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'shell',
        secretNames: [],
        args: { command: 'pwd' },
        onRequested: (ev) => notices.push(ev),
      }),
    ).resolves.toBeUndefined();
    expect(notices).toHaveLength(1);

    // 3. Non-empty secretNames MUST bypass the session exemption without deleting it
    nowMs += 50;
    const secretReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      secretNames: ['API_TOKEN', 'API_TOKEN', 'DB_PASS'],
      args: { command: 'curl -H "Authorization: Bearer $API_TOKEN" https://api.example.com', secrets: ['API_TOKEN', 'DB_PASS'] },
      onRequested: (ev) => notices.push(ev),
      onResolved: (ev) => resolvedOutcomes.push(ev.outcome),
    });
    expect(notices).toHaveLength(2);
    expect(notices[1]?.secretNames).toEqual(['API_TOKEN', 'DB_PASS']);
    expect(coordinator.pendingCount).toBe(1);
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      true,
    );

    // AttentionItem exposes secretNames cleanly
    const pendingItems = coordinator.listPendingByUser('u-1');
    expect(pendingItems).toHaveLength(1);
    expect(pendingItems[0]?.secretNames).toEqual(['API_TOKEN', 'DB_PASS']);
    expect(Object.isFrozen(pendingItems[0])).toBe(true);

    const secretApprovalId = notices[1]!.approvalId;

    // 4. allow_for_session MUST be rejected without settling
    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: secretApprovalId,
        decision: 'allow_for_session',
      }),
    ).toEqual({ resolved: false, approvalId: secretApprovalId });
    expect(coordinator.pendingCount).toBe(1);
    expect(resolvedOutcomes).toEqual([]);

    // 5. allow_once settles the secret approval cleanly
    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: secretApprovalId,
        decision: 'allow_once',
      }),
    ).toEqual({
      resolved: true,
      approvalId: secretApprovalId,
      outcome: 'allow_once',
    });
    await expect(secretReq).resolves.toBeUndefined();
    expect(resolvedOutcomes).toEqual(['allow_once']);

    // 6. Subsequent non-secret call still reuses the preserved session exemption
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-2',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'shell',
        args: { command: 'whoami' },
        onRequested: (ev) => notices.push(ev),
      }),
    ).resolves.toBeUndefined();
    expect(notices).toHaveLength(2);

    coordinator.dispose();
  });

  it('preserves both taintSource and secretNames when both are present on a pending approval', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const notices: ApprovalRequestedNotice[] = [];

    const req = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      tool: 'shell',
      taintSource: 'web',
      secretNames: ['STRIPE_KEY'],
      args: { command: 'curl https://api.stripe.com', secrets: ['STRIPE_KEY'] },
      onRequested: (ev) => notices.push(ev),
    });

    expect(notices).toHaveLength(1);
    expect(notices[0]?.taintSource).toBe('web');
    expect(notices[0]?.secretNames).toEqual(['STRIPE_KEY']);

    const items = coordinator.listPendingByUser('u-1');
    expect(items).toHaveLength(1);
    expect(items[0]?.taintSource).toBe('web');
    expect(items[0]?.secretNames).toEqual(['STRIPE_KEY']);

    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: notices[0]!.approvalId,
        decision: 'allow_for_session',
      }),
    ).toEqual({ resolved: false, approvalId: notices[0]!.approvalId });

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: notices[0]!.approvalId,
      decision: 'allow_once',
    });
    await expect(req).resolves.toBeUndefined();
    coordinator.dispose();
  });
});

describe('approval-summary secret metadata hygiene', () => {
  it('includes requested secret names cleanly in shell approval summaries and strips any secretEnv values from previews', () => {
    expect(
      summarizeApprovalToolCall('shell', {
        command: 'curl -H "Authorization: Bearer $API_TOKEN" https://api.example.com',
        secrets: ['API_TOKEN', 'API_TOKEN', 'DB_PASS'],
      }),
    ).toBe(
      '[secrets: API_TOKEN, DB_PASS] curl -H "Authorization: Bearer $API_TOKEN" https://api.example.com',
    );

    expect(
      summarizeApprovalToolCall('shell', {
        command: 'echo plain',
        secrets: [],
      }),
    ).toBe('echo plain');

    const preview = sanitizeApprovalInputPreview({
      command: 'echo $API_TOKEN',
      secrets: ['API_TOKEN'],
      secretEnv: { API_TOKEN: 'sec_test_never_leak_me_1234' },
    });
    expect(preview).toEqual({
      command: 'echo $API_TOKEN',
      secrets: ['API_TOKEN'],
    });
    expect(JSON.stringify(preview)).not.toContain('sec_test_never_leak_me_1234');

    const oversizedPreview = sanitizeApprovalInputPreview({
      command: 'x'.repeat(200),
      secrets: ['STRIPE_KEY'],
      secretEnv: { STRIPE_KEY: 'sec_test_oversized_secret_5678' },
      blob: Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [`k${i}`, 'v'.repeat(400)]),
      ),
    });
    expect(oversizedPreview).toMatchObject({
      secrets: ['STRIPE_KEY'],
      truncated: true,
    });
    expect(JSON.stringify(oversizedPreview)).not.toContain(
      'sec_test_oversized_secret_5678',
    );
  });
});

describe('orchestrator secretNames propagation and buildCloudSecretApprovalGate', () => {
  function createRun(taintTracker = new TurnTaintTracker()): ActiveRun {
    return {
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      controller: new AbortController(),
      taintTracker,
      bot: { id: 'b-1' },
    } as unknown as ActiveRun;
  }

  it('propagates secretNames through run-state envelope and RunProjection approval metadata', () => {
    const event: InferenceStreamEvent = {
      type: 'tool_approval_requested',
      toolCallId: 'tc-1',
      approvalId: 'ap-1',
      category: 'shell',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      toolName: 'shell',
      summary: '[secrets: API_TOKEN] curl https://api.example.com',
      expiresAt: '2026-12-26T10:00:00.000Z',
      taintSource: 'web',
      secretNames: ['API_TOKEN'],
    };

    const envelope = toRunEnvelope(event, { sessionId: 's-1', runId: 'r-1' });
    expect(envelope).toEqual({
      event: 'chat.tool.approval.requested',
      payload: {
        sessionId: 's-1',
        runId: 'r-1',
        toolCallId: 'tc-1',
        approvalId: 'ap-1',
        category: 'shell',
        machineId: 'cloud_sandbox',
        machineLabel: 'Cloud Sandbox',
        toolName: 'shell',
        summary: '[secrets: API_TOKEN] curl https://api.example.com',
        expiresAt: '2026-12-26T10:00:00.000Z',
        taintSource: 'web',
        secretNames: ['API_TOKEN'],
      },
    });

    const projected = applyRunEvent(EMPTY_RUN_PROJECTION, event);
    expect(projected.toolCalls).toHaveLength(1);
    expect(projected.toolCalls[0]?.approval?.secretNames).toEqual(['API_TOKEN']);
    expect(projected.toolCalls[0]?.approval?.taintSource).toBe('web');

    // Clean approval without secretNames omits the field
    const cleanEvent: InferenceStreamEvent = {
      type: 'tool_approval_requested',
      toolCallId: 'tc-2',
      approvalId: 'ap-2',
      category: 'shell',
      machineId: 'm-1',
      machineLabel: 'MacBook',
      toolName: 'shell',
      summary: 'ls',
      expiresAt: '2026-12-26T10:00:00.000Z',
    };
    const cleanEnv = toRunEnvelope(cleanEvent, { sessionId: 's-1', runId: 'r-1' });
    expect('secretNames' in (cleanEnv!.payload as Record<string, unknown>)).toBe(false);
    const cleanProj = applyRunEvent(EMPTY_RUN_PROJECTION, cleanEvent);
    expect('secretNames' in cleanProj.toolCalls[0]!.approval!).toBe(false);
  });

  it('extracts args.secrets in buildApprovalGate and threads secretNames to stream events, attention, and ApprovalAlertNotice', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const alerts: Array<ApprovalAlertNotice & ReexportedApprovalAlertNotice> = [];
    const events: InferenceStreamEvent[] = [];

    const deps = {
      approvalCoordinator: coordinator,
      registry: {
        broadcastToUser: (_userId: string, event: string, payload: unknown) => {
          broadcasts.push({ event, payload });
          return 1;
        },
      },
      onApprovalRequested: (notice: ApprovalAlertNotice) => {
        alerts.push(notice);
      },
    } as unknown as RunTurnDeps;

    const sink: LiveApprovalSink = {
      getToolCalls: () => [
        {
          id: 'tc-shell-1',
          name: 'mcp__computer__shell',
          status: 'running',
          summary: 'shell',
        },
      ],
      emit: (ev) => events.push(ev),
    };

    const gate = buildApprovalGate(
      createRun(),
      deps,
      sink,
      () => ({ machineId: 'm-1', machineLabel: 'Work MacBook' }),
    )!;

    // 1. Grant session exemption on a non-secret shell call
    const plain = gate({ tool: 'shell', args: { command: 'echo plain' } });
    const plainReq = events[0] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    expect('secretNames' in plainReq).toBe(false);
    expect('secretNames' in alerts[0]!).toBe(false);
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: plainReq.approvalId,
      decision: 'allow_for_session',
    });
    await plain;

    // 2. Secret-bearing shell call bypasses exemption and surfaces secretNames everywhere
    const secretCall = gate({
      tool: 'shell',
      args: {
        command: 'curl -H "Authorization: Bearer $API_TOKEN" https://api.example.com',
        secrets: ['API_TOKEN', 'DB_PASS'],
      },
    });
    const secretReq = events
      .filter((e) => e.type === 'tool_approval_requested')
      .at(-1)!;
    expect(secretReq.toolCallId).toBe('tc-shell-1');
    expect(secretReq.secretNames).toEqual(['API_TOKEN', 'DB_PASS']);
    expect(alerts.at(-1)?.secretNames).toEqual(['API_TOKEN', 'DB_PASS']);
    const attentionItems = (
      broadcasts.at(-1)?.payload as { items: Array<{ secretNames?: string[] }> }
    ).items;
    expect(attentionItems[0]?.secretNames).toEqual(['API_TOKEN', 'DB_PASS']);

    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 's-1',
        runId: 'r-1',
        approvalId: secretReq.approvalId,
        decision: 'allow_for_session',
      }),
    ).toEqual({ resolved: false, approvalId: secretReq.approvalId });

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: secretReq.approvalId,
      decision: 'allow_once',
    });
    await expect(secretCall).resolves.toBeUndefined();
    coordinator.dispose();
  });

  it('triggers single-use Cloud Sandbox approval via buildCloudSecretApprovalGate and fails closed without a coordinator', async () => {
    const sink: LiveApprovalSink = {
      getToolCalls: () => [],
      emit: () => undefined,
    };

    // Fail closed when approvalCoordinator is absent
    const closedGate = buildCloudSecretApprovalGate(
      createRun(new TurnTaintTracker('web')),
      {} as unknown as RunTurnDeps,
      sink,
    );
    await expect(
      closedGate({ command: 'curl https://api.example.com', secrets: ['API_TOKEN'] }),
    ).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'APPROVAL_DENIED',
    });

    // With coordinator: requests single-use approval with Cloud Sandbox target, taintSource, and secretNames
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const events: InferenceStreamEvent[] = [];
    const alerts: ApprovalAlertNotice[] = [];
    const broadcasts: Array<{ event: string; payload: unknown }> = [];

    const deps = {
      approvalCoordinator: coordinator,
      registry: {
        broadcastToUser: (_userId: string, event: string, payload: unknown) => {
          broadcasts.push({ event, payload });
          return 1;
        },
      },
      onApprovalRequested: (notice: ApprovalAlertNotice) => {
        alerts.push(notice);
      },
    } as unknown as RunTurnDeps;

    const liveSink: LiveApprovalSink = {
      getToolCalls: () => [
        {
          id: 'tc-cloud-1',
          name: 'mcp__computer__shell',
          status: 'running',
          summary: 'shell',
        },
      ],
      emit: (ev) => events.push(ev),
    };

    const cloudGate = buildCloudSecretApprovalGate(
      createRun(new TurnTaintTracker('browser')),
      deps,
      liveSink,
    );

    const pending = cloudGate({
      command: 'curl -H "Authorization: Bearer $STRIPE_KEY" https://api.stripe.com',
      cwd: '/workspace',
      secrets: ['STRIPE_KEY'],
    });

    expect(events).toHaveLength(1);
    const req = events[0] as Extract<
      InferenceStreamEvent,
      { type: 'tool_approval_requested' }
    >;
    expect(req).toMatchObject({
      type: 'tool_approval_requested',
      toolCallId: 'tc-cloud-1',
      category: 'shell',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      toolName: 'shell',
      taintSource: 'browser',
      secretNames: ['STRIPE_KEY'],
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      secretNames: ['STRIPE_KEY'],
    });
    expect(broadcasts[0]?.event).toBe('attention.updated');

    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 's-1',
        runId: 'r-1',
        approvalId: req.approvalId,
        decision: 'allow_for_session',
      }),
    ).toEqual({ resolved: false, approvalId: req.approvalId });

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: req.approvalId,
      decision: 'allow_once',
    });
    await expect(pending).resolves.toBeUndefined();
    expect(events[1]).toEqual({
      type: 'tool_approval_resolved',
      toolCallId: 'tc-cloud-1',
      approvalId: req.approvalId,
      outcome: 'allow_once',
    });
    coordinator.dispose();
  });
});
