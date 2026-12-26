import { describe, expect, it } from 'vitest';
import type { TaintSource } from '@bots/protocol';
import {
  ApprovalCoordinator,
  type ApprovalRequestedNotice,
} from '../src/execution/approval-coordinator.js';
import { ExecutionTargetError } from '../src/execution/types.js';

describe('ApprovalCoordinator tainted-turn enforcement', () => {
  it('bypasses active allow_for_session exemption when taintSource is set, preserves exemption for subsequent clean calls, and rejects allow_for_session on tainted pending approvals', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const notices: ApprovalRequestedNotice[] = [];
    const resolvedOutcomes: string[] = [];

    // 1. Clean call grants allow_for_session for shell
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
    expect(notices[0]?.taintSource).toBeUndefined();
    expect('taintSource' in notices[0]!).toBe(false);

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

    // 2. Tainted call in the same scope MUST bypass the session exemption and prompt interactively
    const taintedReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'whoami' },
      taintSource: 'web',
      onRequested: (ev) => notices.push(ev),
      onResolved: (ev) => resolvedOutcomes.push(ev.outcome),
    });
    expect(notices).toHaveLength(2);
    expect(notices[1]?.taintSource).toBe('web');
    expect(coordinator.pendingCount).toBe(1);
    // Pre-existing exemption must NOT be deleted merely by entering a tainted approval
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      true,
    );

    const taintedApprovalId = notices[1]!.approvalId;

    // 3. allow_for_session MUST be rejected on tainted pending approvals without settling
    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: taintedApprovalId,
        decision: 'allow_for_session',
      }),
    ).toEqual({ resolved: false, approvalId: taintedApprovalId });
    expect(coordinator.pendingCount).toBe(1);
    expect(resolvedOutcomes).toEqual([]);

    // 4. allow_once settles the tainted approval cleanly
    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: taintedApprovalId,
        decision: 'allow_once',
      }),
    ).toEqual({
      resolved: true,
      approvalId: taintedApprovalId,
      outcome: 'allow_once',
    });
    await expect(taintedReq).resolves.toBeUndefined();
    expect(resolvedOutcomes).toEqual(['allow_once']);

    // 5. Subsequent clean call in a new turn still reuses the preserved exemption
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-2',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'shell',
        args: { command: 'pwd' },
        onRequested: (ev) => notices.push(ev),
      }),
    ).resolves.toBeUndefined();
    expect(notices).toHaveLength(2);

    coordinator.dispose();
  });

  it('does not grant a new session exemption when a tainted approval without prior exemption receives allow_for_session', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    let capturedId = '';

    const taintedReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'mcp:conn-1',
      machineLabel: 'GitHub',
      tool: 'create_issue',
      category: 'external_mcp',
      taintSource: 'external_mcp',
      args: { title: 'Test' },
      onRequested: (ev) => {
        capturedId = ev.approvalId;
      },
    });

    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: capturedId,
        decision: 'allow_for_session',
      }),
    ).toEqual({ resolved: false, approvalId: capturedId });
    expect(
      coordinator.hasSessionExemption(
        'u-1',
        't-1',
        'mcp:conn-1',
        'external_mcp',
      ),
    ).toBe(false);

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: capturedId,
      decision: 'allow_once',
    });
    await expect(taintedReq).resolves.toBeUndefined();
    expect(
      coordinator.hasSessionExemption(
        'u-1',
        't-1',
        'mcp:conn-1',
        'external_mcp',
      ),
    ).toBe(false);

    coordinator.dispose();
  });

  it('clears pre-existing session exemption when a tainted pending approval is explicitly denied', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const requestedIds: string[] = [];

    // 1. Grant clean session exemption
    const grantReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'write_file',
      args: { path: 'a.txt', content: '1' },
      onRequested: (ev) => requestedIds.push(ev.approvalId),
    });
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: requestedIds[0]!,
      decision: 'allow_for_session',
    });
    await expect(grantReq).resolves.toBeUndefined();
    expect(
      coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'file_write'),
    ).toBe(true);

    // 2. Tainted call prompts and is explicitly denied
    const taintedReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'edit_file',
      args: { path: 'a.txt', oldText: '1', newText: '2' },
      taintSource: 'browser',
      onRequested: (ev) => requestedIds.push(ev.approvalId),
    });
    expect(requestedIds).toHaveLength(2);

    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: requestedIds[1]!,
        decision: 'deny',
      }),
    ).toEqual({
      resolved: true,
      approvalId: requestedIds[1]!,
      outcome: 'deny',
    });
    await expect(taintedReq).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'APPROVAL_DENIED',
    } satisfies Partial<ExecutionTargetError>);

    // 3. Pre-existing exemption is cleared, so next clean call prompts again
    expect(
      coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'file_write'),
    ).toBe(false);
    const nextCleanReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-2',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'write_file',
      args: { path: 'b.txt', content: '2' },
      onRequested: (ev) => requestedIds.push(ev.approvalId),
    });
    expect(requestedIds).toHaveLength(3);
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-2',
      approvalId: requestedIds[2]!,
      decision: 'allow_once',
    });
    await expect(nextCleanReq).resolves.toBeUndefined();

    coordinator.dispose();
  });

  it('projects taintSource onto listPendingByUser AttentionItems and omits it on clean approvals', async () => {
    let nowMs = 1_700_000_000_000;
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => nowMs,
    });
    const ids: string[] = [];

    const cleanReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'ls' },
      onRequested: (ev) => ids.push(ev.approvalId),
    });

    nowMs += 50;
    const taintedReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-2',
      runId: 'r-2',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'browser_act',
      taintSource: 'webhook',
      args: { action: 'click', ref: 'e1' },
      onRequested: (ev) => ids.push(ev.approvalId),
    });

    const items = coordinator.listPendingByUser('u-1');
    expect(items).toHaveLength(2);
    expect(Object.isFrozen(items[0])).toBe(true);
    expect(Object.isFrozen(items[1])).toBe(true);
    expect('taintSource' in items[0]!).toBe(false);
    expect(items[0]?.taintSource).toBeUndefined();
    expect(items[1]?.taintSource).toBe('webhook');
    expect(items[1]).toEqual({
      kind: 'execution_approval',
      approvalId: ids[1],
      sessionId: 's-2',
      runId: 'r-2',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      toolName: 'browser_act',
      category: 'browser_action',
      summary: 'browser_act click ref=e1',
      createdAt: new Date(1_700_000_000_050).toISOString(),
      expiresAt: new Date(1_700_000_005_050).toISOString(),
      taintSource: 'webhook',
    });

    coordinator.dispose();
    await expect(cleanReq).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
    await expect(taintedReq).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
  });

  it('keeps non-exemptible categories and read-only tools consistent when taintSource is passed', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const notices: ApprovalRequestedNotice[] = [];

    // Read-only local tool still does not prompt even with taintSource
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'read_file',
        taintSource: 'web',
        args: { path: 'README.md' },
        onRequested: (ev) => notices.push(ev),
      }),
    ).resolves.toBeUndefined();
    expect(notices).toHaveLength(0);

    // Non-exemptible routine_write with taintSource rejects allow_for_session and surfaces taintSource
    const source: TaintSource = 'webhook';
    const routineReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Webhook',
      tool: 'memory_save',
      category: 'routine_write',
      taintSource: source,
      args: { scope: 'user', content: 'note' },
      onRequested: (ev) => notices.push(ev),
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]?.taintSource).toBe('webhook');
    expect(coordinator.listPendingByUser('u-1')[0]?.taintSource).toBe('webhook');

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
    await expect(routineReq).resolves.toBeUndefined();

    coordinator.dispose();
  });
});
