import { describe, expect, it, vi } from 'vitest';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { handleAttentionList } from '../src/ws/handlers/attention.js';

function createReply(parsedParams: unknown) {
  const ok = vi.fn();
  const error = vi.fn();
  const params = vi.fn(() => parsedParams);
  return {
    reply: { ok, error, params },
    ok,
    error,
    params,
  };
}

describe('handleAttentionList', () => {
  it('returns pending AttentionItems scoped to conn.userId', () => {
    const coordinator = new ApprovalCoordinator({
      approvalTimeoutMs: 5_000,
      now: () => 1_700_000_000_000,
    });
    const p1 = coordinator.requestApproval({
      userId: 'u-1',
      sessionId: 's-1',
      runId: 'r-1',
      machineId: 'm-1',
      machineLabel: 'MacBook Pro',
      tool: 'shell',
      args: { command: 'ls' },
    }).catch(() => undefined);
    const p2 = coordinator.requestApproval({
      userId: 'u-2',
      sessionId: 's-2',
      runId: 'r-2',
      machineId: 'm-2',
      machineLabel: 'Other Mac',
      tool: 'shell',
      args: { command: 'pwd' },
    }).catch(() => undefined);

    const { reply, ok, error } = createReply({});
    handleAttentionList({
      conn: { userId: 'u-1' },
      approvalCoordinator: coordinator,
      reply,
    });

    expect(error).not.toHaveBeenCalled();
    expect(ok).toHaveBeenCalledTimes(1);
    const payload = ok.mock.calls[0]?.[0] as { items: Array<{ sessionId: string }> };
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]?.sessionId).toBe('s-1');
    coordinator.dispose();
    void Promise.all([p1, p2]);
  });

  it('returns empty items when approvalCoordinator is unavailable or params are omitted', () => {
    const { reply, ok } = createReply(undefined);
    handleAttentionList({
      conn: { userId: 'u-1' },
      reply,
    });
    expect(ok).toHaveBeenCalledWith({ items: [] });
  });

  it('returns early when params validation fails', () => {
    const { reply, ok } = createReply(null);
    handleAttentionList({
      conn: { userId: 'u-1' },
      reply,
    });
    expect(ok).not.toHaveBeenCalled();
  });
});
