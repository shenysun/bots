import { describe, expect, it } from 'vitest';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';

describe('ApprovalCoordinator.listPendingByUser', () => {
  it('lists immutable sorted AttentionItem snapshots per user and removes them on every settlement path', async () => {
    let nowMs = 1_700_000_000_000;
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => nowMs,
    });

    expect(coordinator.listPendingByUser('u-1')).toEqual([]);

    const ids: Record<string, string> = {};
    const resolvedOutcomes: string[] = [];

    const req1 = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'ls -la' },
      onRequested: (ev) => {
        ids.req1 = ev.approvalId;
      },
      onResolved: (ev) => {
        resolvedOutcomes.push(`req1:${ev.outcome}`);
      },
    });

    nowMs += 100;
    const req2 = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-2',
      runId: 'r-2',
      machineId: 'm-2',
      machineLabel: 'Linux Box',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'hello' },
      onRequested: (ev) => {
        ids.req2 = ev.approvalId;
      },
      onResolved: (ev) => {
        resolvedOutcomes.push(`req2:${ev.outcome}`);
      },
    });

    // Different user should be isolated
    const reqOther = coordinator.requestApproval({
      userId: 'u-2',
      sessionId: 's-9',
      runId: 'r-9',
      machineId: 'm-9',
      machineLabel: 'Other Mac',
      tool: 'shell',
      args: { command: 'pwd' },
      onRequested: (ev) => {
        ids.other = ev.approvalId;
      },
    });

    const list1 = coordinator.listPendingByUser('u-1');
    expect(list1).toHaveLength(2);
    expect(Object.isFrozen(list1)).toBe(true);
    expect(Object.isFrozen(list1[0])).toBe(true);
    expect(list1[0]).toEqual({
      kind: 'execution_approval',
      approvalId: ids.req1,
      sessionId: 's-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      toolName: 'shell',
      category: 'shell',
      summary: 'ls -la',
      createdAt: new Date(1_700_000_000_000).toISOString(),
      expiresAt: new Date(1_700_000_005_000).toISOString(),
    });
    expect(list1[1]).toEqual({
      kind: 'execution_approval',
      approvalId: ids.req2,
      sessionId: 's-2',
      runId: 'r-2',
      machineId: 'm-2',
      machineLabel: 'Linux Box',
      toolName: 'write_file',
      category: 'file_write',
      summary: 'write_file a.txt',
      createdAt: new Date(1_700_000_000_100).toISOString(),
      expiresAt: new Date(1_700_000_005_100).toISOString(),
    });

    // u-2 only sees their own item
    expect(coordinator.listPendingByUser('u-2').map((i) => i.approvalId)).toEqual([
      ids.other,
    ]);

    // Approve req1; second resolve must not double-settle
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: ids.req1!,
      decision: 'allow_once',
    });
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: ids.req1!,
      decision: 'deny',
    });
    await req1;
    expect(coordinator.listPendingByUser('u-1').map((i) => i.approvalId)).toEqual([
      ids.req2,
    ]);

    // Deny req2
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 's-2',
      runId: 'r-2',
      approvalId: ids.req2!,
      decision: 'deny',
    });
    await expect(req2).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    expect(coordinator.listPendingByUser('u-1')).toEqual([]);
    expect(resolvedOutcomes).toEqual(['req1:allow_once', 'req2:deny']);

    // Cancel via AbortSignal removes item
    const ac = new AbortController();
    const reqCancel = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-3',
      runId: 'r-3',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'sleep 1' },
      signal: ac.signal,
    });
    expect(coordinator.listPendingByUser('u-1')).toHaveLength(1);
    ac.abort();
    await expect(reqCancel).rejects.toMatchObject({ code: 'EXECUTION_ERROR' });
    expect(coordinator.listPendingByUser('u-1')).toEqual([]);

    // Invalidate machine removes item
    const reqInv = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-4',
      runId: 'r-4',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'echo 1' },
    });
    expect(coordinator.listPendingByUser('u-1')).toHaveLength(1);
    coordinator.invalidateMachine('u-1', 'm-1', 'disconnected');
    await expect(reqInv).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
    expect(coordinator.listPendingByUser('u-1')).toEqual([]);

    // Invalidate session removes item
    const reqInvSession = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-5',
      runId: 'r-5',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'echo 2' },
    });
    expect(coordinator.listPendingByUser('u-1')).toHaveLength(1);
    coordinator.invalidateSession('u-1', 's-5', 'deleted');
    await expect(reqInvSession).rejects.toMatchObject({ code: 'EXECUTION_ERROR' });
    expect(coordinator.listPendingByUser('u-1')).toEqual([]);

    // Dispose removes u-2's remaining item
    coordinator.dispose();
    await expect(reqOther).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
    expect(coordinator.listPendingByUser('u-2')).toEqual([]);
  });

  it('removes item from listPendingByUser on timeout', async () => {
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 25,
      now: () => 1_700_000_000_000,
    });
    const pending = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'sleep 10' },
    });
    expect(coordinator.listPendingByUser('u-1')).toHaveLength(1);
    await expect(pending).rejects.toMatchObject({ code: 'APPROVAL_TIMEOUT' });
    expect(coordinator.listPendingByUser('u-1')).toEqual([]);
    coordinator.dispose();
  });
});
