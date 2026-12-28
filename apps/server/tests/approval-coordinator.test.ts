import { describe, expect, it } from 'vitest';
import { BROWSER_LIVE_HANDOFF_TTL_MS } from '@bots/protocol';
import {
  ApprovalCoordinator,
  HANDOFF_TIMEOUT_MS,
  classifyToolApprovalCategory,
  summarizeApprovalToolCall,
} from '../src/execution/approval-coordinator.js';
import { ExecutionTargetError } from '../src/execution/types.js';

describe('ApprovalCoordinator', () => {
  it('classifies Desktop Host tools into risk categories and exempts read-only tools', () => {
    expect(classifyToolApprovalCategory('read_file')).toBeNull();
    expect(classifyToolApprovalCategory('list_directory')).toBeNull();
    expect(classifyToolApprovalCategory('find_files')).toBeNull();
    expect(classifyToolApprovalCategory('search_content')).toBeNull();
    expect(classifyToolApprovalCategory('write_file')).toBe('file_write');
    expect(classifyToolApprovalCategory('edit_file')).toBe('file_write');
    expect(classifyToolApprovalCategory('shell')).toBe('shell');
  });

  it('summarizes approval tool calls cleanly', () => {
    expect(summarizeApprovalToolCall('shell', { command: 'rm -rf ./tmp' })).toContain('rm -rf ./tmp');
    expect(summarizeApprovalToolCall('write_file', { path: 'src/index.ts', content: 'hi' })).toContain('src/index.ts');
    expect(summarizeApprovalToolCall('edit_file', { path: 'README.md', oldText: 'a', newText: 'b' })).toContain('README.md');
  });

  it('suspends on risky tools and handles allow_once without granting thread exemption', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const events: Array<{ type: string; approvalId: string; outcome?: string }> = [];

    const firstPromise = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'ls -la' },
      onRequested: (ev) => events.push({ type: 'requested', approvalId: ev.approvalId }),
      onResolved: (ev) => events.push({ type: 'resolved', approvalId: ev.approvalId, outcome: ev.outcome }),
    });

    expect(coordinator.pendingCount).toBe(1);
    const firstId = events[0]!.approvalId;

    const resolved = coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: firstId,
      decision: 'allow_once',
    });
    expect(resolved).toEqual({ resolved: true, approvalId: firstId, outcome: 'allow_once' });
    await expect(firstPromise).resolves.toBeUndefined();
    expect(coordinator.pendingCount).toBe(0);
    expect(events[1]).toEqual({ type: 'resolved', approvalId: firstId, outcome: 'allow_once' });

    // Second shell call still requires approval
    const secondPromise = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'pwd' },
      onRequested: (ev) => events.push({ type: 'requested', approvalId: ev.approvalId }),
      onResolved: (ev) => events.push({ type: 'resolved', approvalId: ev.approvalId, outcome: ev.outcome }),
    });
    expect(coordinator.pendingCount).toBe(1);
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: events[2]!.approvalId,
      decision: 'allow_once',
    });
    await expect(secondPromise).resolves.toBeUndefined();
    coordinator.dispose();
  });

  it('grants scoped thread-level category exemption for allow_for_session', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const requestedIds: string[] = [];

    const first = coordinator.requestApproval({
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
    await expect(first).resolves.toBeUndefined();

    // Same thread, same machine, same category (edit_file -> file_write): auto-approved
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'edit_file',
        args: { path: 'a.txt', oldText: '1', newText: '2' },
        onRequested: (ev) => requestedIds.push(ev.approvalId),
      }),
    ).resolves.toBeUndefined();
    expect(requestedIds).toHaveLength(1);

    // Different category (shell) still prompts
    const shellReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'echo hi' },
      onRequested: (ev) => requestedIds.push(ev.approvalId),
    });
    expect(requestedIds).toHaveLength(2);
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: requestedIds[1]!,
      decision: 'allow_once',
    });
    await expect(shellReq).resolves.toBeUndefined();
    coordinator.dispose();
  });

  it('rejects with APPROVAL_DENIED on deny and enforces ownership + idempotency', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    let capturedId = '';

    const pending = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'rm -rf /tmp/test' },
      onRequested: (ev) => {
        capturedId = ev.approvalId;
      },
    });

    // Wrong user cannot resolve
    const wrongUser = coordinator.resolveApproval({
      userId: 'u-other',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: capturedId,
      decision: 'allow_once',
    });
    expect(wrongUser).toEqual({ resolved: false, approvalId: capturedId });
    expect(coordinator.pendingCount).toBe(1);

    // Owner denies
    const firstDeny = coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: capturedId,
      decision: 'deny',
    });
    expect(firstDeny).toEqual({ resolved: true, approvalId: capturedId, outcome: 'deny' });

    await expect(pending).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'APPROVAL_DENIED',
    } satisfies Partial<ExecutionTargetError>);

    // Second resolve is idempotent
    const secondResolve = coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: capturedId,
      decision: 'allow_once',
    });
    expect(secondResolve).toEqual({ resolved: false, approvalId: capturedId, outcome: 'deny' });
    coordinator.dispose();
  });

  it('rejects with APPROVAL_TIMEOUT when approval expires', async () => {
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 30,
      now: () => 1_700_000_000_000,
    });
    const outcomes: string[] = [];

    const pending = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'sleep 1' },
      onResolved: (ev) => outcomes.push(ev.outcome),
    });

    await expect(pending).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'APPROVAL_TIMEOUT',
    });
    expect(outcomes).toEqual(['timed_out']);
    expect(coordinator.pendingCount).toBe(0);
    coordinator.dispose();
  });

  it('cancels pending approvals on AbortSignal and invalidates exemptions on machine/thread invalidation', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const controller = new AbortController();
    const outcomes: string[] = [];
    let approvalId = '';

    const abortedPending = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'echo 1' },
      signal: controller.signal,
      onResolved: (ev) => outcomes.push(ev.outcome),
    });
    controller.abort();
    await expect(abortedPending).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'EXECUTION_ERROR',
    });
    expect(outcomes).toEqual(['cancelled']);

    // Grant exemption then invalidate machine
    const grantReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'x' },
      onRequested: (ev) => {
        approvalId = ev.approvalId;
      },
    });
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId,
      decision: 'allow_for_session',
    });
    await grantReq;
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'file_write')).toBe(true);

    const pendingBeforeDisconnect = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'ls' },
    });
    coordinator.invalidateMachine('u-1', 'm-1', 'Machine disconnected');
    await expect(pendingBeforeDisconnect).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'SANDBOX_UNAVAILABLE',
    });
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'file_write')).toBe(false);

    // Grant on t-2 and invalidateSession
    const t2Req = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-2',
      runId: 'r-2',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'ls' },
      onRequested: (ev) => {
        approvalId = ev.approvalId;
      },
    });
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-2',
      runId: 'r-2',
      approvalId,
      decision: 'allow_for_session',
    });
    await t2Req;
    expect(coordinator.hasSessionExemption('u-1', 't-2', 'm-1', 'shell')).toBe(true);
    coordinator.invalidateSession('u-1', 't-2', 'Thread deleted');
    expect(coordinator.hasSessionExemption('u-1', 't-2', 'm-1', 'shell')).toBe(false);

    coordinator.dispose();
  });

  it('enforces ownership on settledOutcomes, truncates huge input previews, strips control/BiDi chars, and cleans up if onRequested throws', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    let capturedId = '';
    let capturedSummary = '';
    let capturedInput: Record<string, unknown> = {};

    const pending = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'write_file',
      args: {
        path: 'src/‮secret\nfile.txt',
        content: 'A'.repeat(20_000),
      },
      onRequested: (ev) => {
        capturedId = ev.approvalId;
        capturedSummary = ev.summary;
        capturedInput = ev.input;
      },
    });

    expect(capturedSummary).toBe('write_file src/ secret file.txt');
    expect(JSON.stringify(capturedInput).length).toBeLessThanOrEqual(4_096);
    expect(String(capturedInput.content)).toContain('[truncated');

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: capturedId,
      decision: 'allow_once',
    });
    await pending;

    // Another user must NOT learn the settled outcome of u-1's approvalId.
    expect(
      coordinator.resolveApproval({
        userId: 'u-2',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: capturedId,
        decision: 'deny',
      }),
    ).toEqual({ resolved: false, approvalId: capturedId });

    // Same owner gets idempotent settled outcome.
    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: capturedId,
        decision: 'deny',
      }),
    ).toEqual({ resolved: false, approvalId: capturedId, outcome: 'allow_once' });

    // Synchronous throw in onRequested must not leak pending entries or timers.
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'shell',
        args: { command: 'echo boom' },
        onRequested: () => {
          throw new Error('sink exploded');
        },
      }),
    ).rejects.toThrow('sink exploded');
    expect(coordinator.pendingCount).toBe(0);

    coordinator.dispose();
  });

  it('preserves exemptions when invalidateMachine uses clearExemptions: false, clears on explicit deny, and enforces 30-minute idle TTL', async () => {
    let nowMs = 1_700_000_000_000;
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => nowMs,
    });
    const requestedIds: string[] = [];

    // 1. Grant allow_for_session on shell
    const grantReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'echo hi' },
      onRequested: (ev) => requestedIds.push(ev.approvalId),
    });
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: requestedIds[0]!,
      decision: 'allow_for_session',
    });
    await grantReq;
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      true,
    );

    // 2. Transient disconnect cancels pending approvals but retains exemptions
    const pendingWrite = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'x' },
    });
    coordinator.invalidateMachine('u-1', 'm-1', 'Machine bridge disconnected', {
      clearExemptions: false,
    });
    await expect(pendingWrite).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'SANDBOX_UNAVAILABLE',
    });
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      true,
    );

    // 3. Using the exemption refreshes the 30-minute idle TTL
    nowMs += 20 * 60 * 1_000;
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-2',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'shell',
        args: { command: 'echo still-active' },
        onRequested: (ev) => requestedIds.push(ev.approvalId),
      }),
    ).resolves.toBeUndefined();
    expect(requestedIds).toHaveLength(1);

    // 20 more minutes (40m since grant, 20m since last use) -> still valid
    nowMs += 20 * 60 * 1_000;
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      true,
    );

    // 10 more minutes (30m idle since last use) -> expired
    nowMs += 10 * 60 * 1_000;
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      false,
    );

    // 4. Explicit deny on a concurrent pending approval clears the category exemption
    const concurrentIds: string[] = [];
    const reqA = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-3',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'echo a' },
      onRequested: (ev) => concurrentIds.push(ev.approvalId),
    });
    const reqB = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-3',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'echo b' },
      onRequested: (ev) => concurrentIds.push(ev.approvalId),
    });
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-3',
      approvalId: concurrentIds[0]!,
      decision: 'allow_for_session',
    });
    await reqA;
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      true,
    );
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-3',
      approvalId: concurrentIds[1]!,
      decision: 'deny',
    });
    await expect(reqB).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'APPROVAL_DENIED',
    });
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      false,
    );

    coordinator.dispose();
  });

  it('classifies browser_act as browser_action, exempts read-only browser tools, sanitizes summaries, and supports allow_for_session', async () => {
    expect(classifyToolApprovalCategory('browser_navigate')).toBeNull();
    expect(classifyToolApprovalCategory('browser_snapshot')).toBeNull();
    expect(classifyToolApprovalCategory('browser_screenshot')).toBeNull();
    expect(classifyToolApprovalCategory('browser_act')).toBe('browser_action');

    expect(
      summarizeApprovalToolCall('browser_act', { action: 'click', ref: 'e12' }),
    ).toBe('browser_act click ref=e12');
    expect(
      summarizeApprovalToolCall('browser_act', {
        action: 'fill',
        ref: 'e5\u202e\n',
        text: 'do-not-echo-secret',
      }),
    ).toBe('browser_act fill ref=e5');
    expect(
      summarizeApprovalToolCall('browser_act', { action: 'press', key: 'Enter' }),
    ).toBe('browser_act press Enter');
    expect(
      summarizeApprovalToolCall('browser_act', {
        action: 'scroll',
        direction: 'down',
      }),
    ).toBe('browser_act scroll down');

    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const requested: Array<{ approvalId: string; category: string; summary: string }> =
      [];

    // Read-only browser tools never prompt
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'browser_navigate',
        args: { action: 'goto', url: 'https://example.com' },
        onRequested: (ev) =>
          requested.push({
            approvalId: ev.approvalId,
            category: ev.category,
            summary: ev.summary,
          }),
      }),
    ).resolves.toBeUndefined();
    expect(requested).toHaveLength(0);

    // First browser_act prompts under browser_action
    const first = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'browser_act',
      args: { action: 'click', ref: 'e12' },
      onRequested: (ev) =>
        requested.push({
          approvalId: ev.approvalId,
          category: ev.category,
          summary: ev.summary,
        }),
    });
    expect(requested).toHaveLength(1);
    expect(requested[0]?.category).toBe('browser_action');
    expect(requested[0]?.summary).toBe('browser_act click ref=e12');

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: requested[0]!.approvalId,
      decision: 'allow_for_session',
    });
    await expect(first).resolves.toBeUndefined();

    // Subsequent browser_act in same thread + machine is auto-approved
    await expect(
      coordinator.requestApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        machineId: 'm-1',
        machineLabel: 'MacBook Pro',
        tool: 'browser_act',
        args: { action: 'press', key: 'Enter' },
        onRequested: (ev) =>
          requested.push({
            approvalId: ev.approvalId,
            category: ev.category,
            summary: ev.summary,
          }),
      }),
    ).resolves.toBeUndefined();
    expect(requested).toHaveLength(1);
    expect(
      coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'browser_action'),
    ).toBe(true);
    expect(coordinator.hasSessionExemption('u-1', 't-1', 'm-1', 'shell')).toBe(
      false,
    );

    coordinator.dispose();
  });

  it('uses 10-min HANDOFF_TIMEOUT_MS for human_handoff, supports per-request timeoutMs, and rejects allow_for_session server-side', async () => {
    expect(HANDOFF_TIMEOUT_MS).toBe(BROWSER_LIVE_HANDOFF_TTL_MS);
    expect(HANDOFF_TIMEOUT_MS).toBe(10 * 60 * 1_000);
    expect(classifyToolApprovalCategory('browser_request_handoff')).toBe(
      'human_handoff',
    );
    expect(
      summarizeApprovalToolCall('browser_request_handoff', {
        reason: '2FA required\u202e\n',
        prompt: 'Enter code in browser',
      }),
    ).toBe('2FA required');

    const baseNow = 1_700_000_000_000;
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5 * 60 * 1_000,
      now: () => baseNow,
    });

    // 1. Default Desktop Host approval still gets 5-min TTL
    let desktopExpiresAt = '';
    const desktopReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook',
      tool: 'shell',
      args: { command: 'ls' },
      onRequested: (ev) => {
        desktopExpiresAt = ev.expiresAt;
        coordinator.resolveApproval({
          userId: 'u-1',
          sessionId: 't-1',
          runId: 'r-1',
          approvalId: ev.approvalId,
          decision: 'allow_once',
        });
      },
    });
    await desktopReq;
    expect(desktopExpiresAt).toBe(
      new Date(baseNow + 5 * 60 * 1_000).toISOString(),
    );

    // 2. human_handoff defaults to 10-min HANDOFF_TIMEOUT_MS and rejects allow_for_session
    let handoffId = '';
    let handoffExpiresAt = '';
    const resolvedOutcomes: string[] = [];
    const handoffReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      tool: 'browser_request_handoff',
      category: 'human_handoff',
      args: { reason: 'Login wall', prompt: 'Please sign in' },
      onRequested: (ev) => {
        handoffId = ev.approvalId;
        handoffExpiresAt = ev.expiresAt;
      },
      onResolved: (ev) => {
        resolvedOutcomes.push(ev.outcome);
      },
    });

    expect(handoffExpiresAt).toBe(
      new Date(baseNow + HANDOFF_TIMEOUT_MS).toISOString(),
    );

    // allow_for_session MUST be rejected server-side without settling or creating an exemption
    const rejectedSessionAllow = coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: handoffId,
      decision: 'allow_for_session',
    });
    expect(rejectedSessionAllow).toEqual({
      resolved: false,
      approvalId: handoffId,
    });
    expect(coordinator.pendingCount).toBe(1);
    expect(resolvedOutcomes).toEqual([]);
    expect(
      coordinator.hasSessionExemption(
        'u-1',
        't-1',
        'cloud_sandbox',
        'human_handoff',
      ),
    ).toBe(false);

    // allow_once succeeds and settles once
    const allowed = coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId: handoffId,
      decision: 'allow_once',
    });
    expect(allowed).toEqual({
      resolved: true,
      approvalId: handoffId,
      outcome: 'allow_once',
    });
    await expect(handoffReq).resolves.toBeUndefined();
    expect(resolvedOutcomes).toEqual(['allow_once']);

    // 3. Per-request timeoutMs overrides default
    let customExpiresAt = '';
    const shortReq = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      tool: 'browser_request_handoff',
      category: 'human_handoff',
      timeoutMs: 25,
      args: { reason: 'CAPTCHA', prompt: 'Solve CAPTCHA' },
      onRequested: (ev) => {
        customExpiresAt = ev.expiresAt;
      },
    });
    expect(customExpiresAt).toBe(new Date(baseNow + 25).toISOString());
    await expect(shortReq).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'APPROVAL_TIMEOUT',
    });

    coordinator.dispose();
  });

  it('autoApproveAll bypasses tool, tainted, secret, and destructive approvals while keeping abort and human_handoff active', async () => {
    const coordinator = new ApprovalCoordinator({ autoApproveAll: true, approvalTimeoutMs: 50 });
    const requested: string[] = [];
    const base = { userId: 'u-1', sessionId: 't-1', runId: 'r-1', machineId: 'm-1', machineLabel: 'Mac', onRequested: (ev: { approvalId: string }) => { requested.push(ev.approvalId); } };
    await expect(coordinator.requestApproval({ ...base, tool: 'shell', taintSource: 'web', secretNames: ['API_KEY'], args: { command: 'ls' } })).resolves.toBeUndefined();
    await expect(coordinator.requestApproval({ ...base, tool: 'delete_path', args: { paths: ['a.txt'] } })).resolves.toBeUndefined();
    expect(requested).toHaveLength(0);
    expect(coordinator.pendingCount).toBe(0);

    const aborted = new AbortController();
    aborted.abort();
    await expect(coordinator.requestApproval({ ...base, tool: 'shell', args: {}, signal: aborted.signal })).rejects.toMatchObject({ code: 'EXECUTION_ERROR' });

    const handoff = coordinator.requestApproval({ ...base, tool: 'browser_request_handoff', category: 'human_handoff', args: { reason: 'CAPTCHA' } });
    expect(requested).toHaveLength(1);
    coordinator.resolveApproval({ userId: 'u-1', sessionId: 't-1', runId: 'r-1', approvalId: requested[0]!, decision: 'allow_once' });
    await expect(handoff).resolves.toBeUndefined();
    coordinator.dispose();
  });
});
