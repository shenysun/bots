import { describe, expect, it } from 'vitest';
import {
  ApprovalCoordinator,
  sanitizeApprovalInputPreview,
  sanitizeApprovalSummaryText,
  summarizeApprovalToolCall,
} from '../src/execution/approval-coordinator.js';
import {
  sanitizeApprovalInputPreview as directInputPreview,
  sanitizeApprovalSummaryText as directSummaryText,
  summarizeApprovalToolCall as directSummarizeToolCall,
} from '../src/execution/approval-summary.js';

describe('Approval summary extraction & routine_write coordinator rules', () => {
  it('re-exports summary and preview helpers from approval-coordinator and summarizes routine_write tools concisely', () => {
    expect(sanitizeApprovalSummaryText).toBe(directSummaryText);
    expect(summarizeApprovalToolCall).toBe(directSummarizeToolCall);
    expect(sanitizeApprovalInputPreview).toBe(directInputPreview);

    expect(sanitizeApprovalSummaryText('Routine: Daily\u202e\nDigest')).toBe(
      'Routine: Daily Digest',
    );
    expect(
      sanitizeApprovalInputPreview({
        scope: 'user',
        content: 'Prefer concise replies',
      }),
    ).toEqual({ scope: 'user', content: 'Prefer concise replies' });

    expect(
      summarizeApprovalToolCall('memory_save', {
        scope: 'user',
        content: 'Prefer\u202e concise\nanswers',
      }),
    ).toBe('memory_save (user): Prefer concise answers');
    expect(
      summarizeApprovalToolCall('memory_delete', {
        scope: 'user',
        memoryId: 'mem-42',
      }),
    ).toBe('memory_delete (user) mem-42');
    expect(
      summarizeApprovalToolCall('update_self_bot', {
        botId: 'bot-2',
        systemPrompt: 'New persona',
        memoryNotes: 'New notes',
      }),
    ).toBe('update_self_bot bot=bot-2 (systemPrompt, memoryNotes)');
    expect(
      summarizeApprovalToolCall('update_self_bot', {
        systemPrompt: 'Only prompt',
      }),
    ).toBe('update_self_bot (systemPrompt)');
    expect(
      summarizeApprovalToolCall('reset_self_bot', {
        botId: 'bot-3',
        confirmReset: true,
      }),
    ).toBe('reset_self_bot bot=bot-3');
    expect(
      summarizeApprovalToolCall('reset_self_bot', { confirmReset: true }),
    ).toBe('reset_self_bot');
    expect(
      summarizeApprovalToolCall('delete_bot', {
        botId: 'bot-9',
        userConfirmed: true,
      }),
    ).toBe('delete_bot bot=bot-9');
  });

  it('disallows session exemptions for routine_write on both request and resolve paths and supports single-settlement outcomes', async () => {
    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const requested: Array<{
      approvalId: string;
      category: string;
      summary: string;
    }> = [];
    const resolvedOutcomes: string[] = [];

    // 1. allow_for_session rejected without settling or recording exemption; allow_once settles cleanly
    const req1 = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Daily Sync',
      tool: 'memory_save',
      category: 'routine_write',
      args: { scope: 'user', content: 'Remember this preference' },
      onRequested: (ev) =>
        requested.push({
          approvalId: ev.approvalId,
          category: ev.category,
          summary: ev.summary,
        }),
      onResolved: (ev) => resolvedOutcomes.push(ev.outcome),
    });

    expect(requested).toHaveLength(1);
    expect(requested[0]?.category).toBe('routine_write');
    expect(requested[0]?.summary).toBe(
      'memory_save (user): Remember this preference',
    );

    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: requested[0]!.approvalId,
        decision: 'allow_for_session',
      }),
    ).toEqual({ resolved: false, approvalId: requested[0]!.approvalId });
    expect(coordinator.pendingCount).toBe(1);
    expect(
      coordinator.hasSessionExemption(
        'u-1',
        't-1',
        'routine:rt-1',
        'routine_write',
      ),
    ).toBe(false);

    expect(
      coordinator.resolveApproval({
        userId: 'u-1',
        sessionId: 't-1',
        runId: 'r-1',
        approvalId: requested[0]!.approvalId,
        decision: 'allow_once',
      }),
    ).toEqual({
      resolved: true,
      approvalId: requested[0]!.approvalId,
      outcome: 'allow_once',
    });
    await expect(req1).resolves.toBeUndefined();
    expect(resolvedOutcomes).toEqual(['allow_once']);

    // 2. Deny settles with APPROVAL_DENIED
    const req2 = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-2',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Daily Sync',
      tool: 'update_self_bot',
      category: 'routine_write',
      args: { systemPrompt: 'Override' },
      onRequested: (ev) =>
        requested.push({
          approvalId: ev.approvalId,
          category: ev.category,
          summary: ev.summary,
        }),
      onResolved: (ev) => resolvedOutcomes.push(ev.outcome),
    });
    expect(requested).toHaveLength(2);
    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-2',
      approvalId: requested[1]!.approvalId,
      decision: 'deny',
    });
    await expect(req2).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'APPROVAL_DENIED',
    });

    // 3. Timeout settles with APPROVAL_TIMEOUT
    const req3 = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-3',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Daily Sync',
      tool: 'delete_bot',
      category: 'routine_write',
      timeoutMs: 20,
      args: { botId: 'bot-2', userConfirmed: true },
      onResolved: (ev) => resolvedOutcomes.push(ev.outcome),
    });
    await expect(req3).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'APPROVAL_TIMEOUT',
    });

    // 4. Abort settles with cancelled / EXECUTION_ERROR
    const controller = new AbortController();
    const req4 = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-4',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Daily Sync',
      tool: 'reset_self_bot',
      category: 'routine_write',
      args: { confirmReset: true },
      signal: controller.signal,
      onResolved: (ev) => resolvedOutcomes.push(ev.outcome),
    });
    controller.abort();
    await expect(req4).rejects.toMatchObject({
      name: 'ExecutionTargetError',
      code: 'EXECUTION_ERROR',
    });

    expect(resolvedOutcomes).toEqual([
      'allow_once',
      'deny',
      'timed_out',
      'cancelled',
    ]);
    coordinator.dispose();
  });

  it('summarizes args.reason for category human_handoff regardless of source browser tool name', async () => {
    expect(
      summarizeApprovalToolCall(
        'browser_navigate',
        { reason: 'Cloudflare verification required on shop.example.com' },
        'human_handoff',
      ),
    ).toBe('Cloudflare verification required on shop.example.com');
    expect(
      summarizeApprovalToolCall(
        'browser_act',
        {
          action: 'click',
          ref: 'e1',
          reason: 'AWS WAF verification required on shop.example.com',
        },
        'human_handoff',
      ),
    ).toBe('AWS WAF verification required on shop.example.com');
    expect(
      summarizeApprovalToolCall(
        'browser_act',
        { action: 'click', ref: 'e1' },
        'browser_action',
      ),
    ).toBe('browser_act click ref=e1');

    const coordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    let requestedSummary = '';
    let approvalId = '';
    const pending = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      tool: 'browser_act',
      category: 'human_handoff',
      args: {
        action: 'click',
        reason: 'Cloudflare verification required on shop.example.com',
      },
      onRequested: (ev) => {
        requestedSummary = ev.summary;
        approvalId = ev.approvalId;
      },
    });

    expect(requestedSummary).toBe(
      'Cloudflare verification required on shop.example.com',
    );
    expect(coordinator.listPendingByUser('u-1')[0]?.summary).toBe(
      'Cloudflare verification required on shop.example.com',
    );

    coordinator.resolveApproval({
      userId: 'u-1',
      sessionId: 't-1',
      runId: 'r-1',
      approvalId,
      decision: 'allow_once',
    });
    await expect(pending).resolves.toBeUndefined();
    coordinator.dispose();
  });
});
