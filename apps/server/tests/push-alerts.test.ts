import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { notifyApprovalRequested } from '../src/push/alerts.js';
import type { PushService } from '../src/push/push-service.js';
import type { MachineRegistry } from '../src/ws/machine-registry.js';

describe('Web Push approval alert titles', () => {
  it('formats the routine_write approval category title and payload', async () => {
    const sendToUser = vi.fn().mockResolvedValue(undefined);
    const deps = {
      pushService: { sendToUser } as unknown as PushService,
      machineRegistry: {} as unknown as MachineRegistry,
      logger: { warn: vi.fn() } as unknown as FastifyBaseLogger,
    };

    notifyApprovalRequested(deps, {
      userId: 'user-1',
      sessionId: 'bot-1',
      runId: 'run-1',
      approvalId: 'apr-rw-1',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Morning Brief',
      category: 'routine_write',
      toolName: 'memory_save',
      summary: 'Save user memory from Morning Brief',
      expiresAt: '2026-12-25T10:05:00.000Z',
    });

    await Promise.resolve();
    expect(sendToUser).toHaveBeenCalledWith('user-1', {
      title: 'Approval required: Routine write',
      body: 'Save user memory from Morning Brief',
      sessionId: 'bot-1',
      url: '/?session=bot-1',
      tag: 'approval:apr-rw-1',
      kind: 'execution_approval',
    });

    notifyApprovalRequested(deps, {
      userId: 'user-1',
      sessionId: 'bot-1',
      runId: 'run-2',
      approvalId: 'apr-rb-1',
      machineId: 'run-budget',
      machineLabel: 'Run Budget',
      category: 'run_budget',
      toolName: 'run_budget',
      summary: 'Run budget: step cap reached (20/20)',
      expiresAt: '2026-12-25T10:05:00.000Z',
    });

    await Promise.resolve();
    expect(sendToUser).toHaveBeenCalledWith('user-1', {
      title: 'Approval required: Run budget',
      body: 'Run budget: step cap reached (20/20)',
      sessionId: 'bot-1',
      url: '/?session=bot-1',
      tag: 'approval:apr-rb-1',
      kind: 'execution_approval',
    });
  });
});
