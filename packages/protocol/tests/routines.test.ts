import { describe, expect, it } from 'vitest';
import {
  AttentionItemSchema,
  ChatMessageDtoSchema,
  ChatSendParamsSchema,
  ChatToolApprovalRequestedPayloadSchema,
  ConnectionReadyPayloadSchema,
  ErrorCodeSchema,
  ExecutionApprovalCategorySchema,
  isSessionExemptibleApprovalCategory,
  MachineApprovalRequestedFrameSchema,
  RoutineDtoSchema,
  RoutineLastRunStatusSchema,
  RoutineTriggerMetaSchema,
  RoutinesDeleteParamsSchema,
  RoutinesDeleteResultSchema,
  RoutinesListParamsSchema,
  RoutinesListResultSchema,
  RoutinesNoticePostedPayloadSchema,
  RoutinesRotateWebhookTokenParamsSchema,
  RoutinesRotateWebhookTokenResultSchema,
  RoutinesRunNowParamsSchema,
  RoutinesRunNowResultSchema,
  RoutineScheduleTriggerSchema,
  RoutinesToggleParamsSchema,
  RoutinesToggleResultSchema,
  RoutinesUpdatedPayloadSchema,
  RoutinesWriteGuardSetParamsSchema,
  RoutinesWriteGuardSetResultSchema,
  RoutinesWriteGuardUpdatedPayloadSchema,
  ToolApprovalMetadataSchema,
  UserDtoSchema,
  type WsEventMap,
  type WsMethodMap,
} from '../src/index.js';

describe('@bots/protocol routines contracts', () => {
  const sampleCronRoutine = {
    id: 'rt-1',
    userId: 'user-1',
    name: 'Morning Brief',
    prompt: 'Summarize open PRs.',
    target: {
      type: 'bot' as const,
      id: 'bot-1',
    },
    trigger: {
      kind: 'schedule' as const,
      scheduleKind: 'cron' as const,
      cron: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
    },
    enabled: true,
    nextRunAt: '2026-12-23T01:00:00.000Z',
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    consecutiveFailures: 0,
    createdAt: '2026-12-22T08:00:00.000Z',
    updatedAt: '2026-12-22T08:00:00.000Z',
  };

  it('validates schedule (cron/once) and webhook RoutineDto shapes', () => {
    expect(RoutineDtoSchema.parse(sampleCronRoutine)).toEqual(
      sampleCronRoutine,
    );

    const onceRoutine = {
      ...sampleCronRoutine,
      id: 'rt-2',
      target: {
        type: 'group' as const,
        id: 'grp-1',
        mentionBotIds: ['bot-1', 'bot-2'],
      },
      trigger: {
        kind: 'schedule' as const,
        scheduleKind: 'once' as const,
        runAt: '2026-12-23T09:00:00.000Z',
        timezone: 'America/New_York',
      },
      lastRunStatus: 'missed' as const,
    };
    expect(RoutineDtoSchema.parse(onceRoutine)).toEqual(onceRoutine);

    const webhookRoutine = {
      ...sampleCronRoutine,
      id: 'rt-3',
      maxSteps: 15,
      maxSpendUsd: 2.5,
      trigger: {
        kind: 'webhook' as const,
        tokenPrefix: 'rtk_abc123',
        webhookUrl: 'https://bots.example.com/api/webhooks/routines/rt-3',
      },
      nextRunAt: null,
      lastRunStatus: 'budget_stopped' as const,
      lastRunAt: '2026-12-22T08:30:00.000Z',
    };
    expect(RoutineDtoSchema.parse(webhookRoutine)).toEqual(webhookRoutine);
    expect(
      RoutineDtoSchema.parse({
        ...sampleCronRoutine,
        maxSteps: null,
        maxSpendUsd: null,
      }),
    ).toMatchObject({ maxSteps: null, maxSpendUsd: null });
    expect(
      RoutineDtoSchema.safeParse({ ...sampleCronRoutine, maxSteps: 0 }).success,
    ).toBe(false);
    expect(
      RoutineDtoSchema.safeParse({ ...sampleCronRoutine, maxSteps: 201 })
        .success,
    ).toBe(false);
    expect(
      RoutineDtoSchema.safeParse({ ...sampleCronRoutine, maxSpendUsd: 0.005 })
        .success,
    ).toBe(false);
    expect(
      RoutineDtoSchema.safeParse({ ...sampleCronRoutine, maxSpendUsd: 1000.01 })
        .success,
    ).toBe(false);
  });

  it('validates every RoutineLastRunStatus and RATE_LIMITED error code', () => {
    for (const status of [
      'succeeded',
      'failed',
      'skipped_busy',
      'rate_limited',
      'missed',
      'budget_stopped',
    ] as const) {
      expect(RoutineLastRunStatusSchema.parse(status)).toBe(status);
    }
    expect(ErrorCodeSchema.parse('RATE_LIMITED')).toBe('RATE_LIMITED');
  });

  it('validates WS routine RPC methods and routines.updated event payload', () => {
    expect(RoutinesListParamsSchema.parse({})).toEqual({});
    expect(
      RoutinesListResultSchema.parse({ routines: [sampleCronRoutine] }),
    ).toEqual({ routines: [sampleCronRoutine] });

    expect(
      RoutinesToggleParamsSchema.parse({ routineId: 'rt-1', enabled: false }),
    ).toEqual({ routineId: 'rt-1', enabled: false });
    expect(
      RoutinesToggleResultSchema.parse({
        routine: { ...sampleCronRoutine, enabled: false },
      }).routine.enabled,
    ).toBe(false);

    expect(RoutinesRunNowParamsSchema.parse({ routineId: 'rt-1' })).toEqual({
      routineId: 'rt-1',
    });
    expect(
      RoutinesRunNowResultSchema.parse({
        accepted: true,
        routineId: 'rt-1',
        runId: 'run-1',
      }),
    ).toEqual({ accepted: true, routineId: 'rt-1', runId: 'run-1' });

    expect(
      RoutinesRotateWebhookTokenParamsSchema.parse({ routineId: 'rt-3' }),
    ).toEqual({ routineId: 'rt-3' });
    expect(
      RoutinesRotateWebhookTokenResultSchema.parse({
        routine: sampleCronRoutine,
        webhookToken: 'rtk_secret_token',
        webhookUrl: 'https://bots.example.com/api/webhooks/routines/rt-3',
      }).webhookToken,
    ).toBe('rtk_secret_token');

    expect(RoutinesDeleteParamsSchema.parse({ routineId: 'rt-1' })).toEqual({
      routineId: 'rt-1',
    });
    expect(
      RoutinesDeleteResultSchema.parse({ deleted: true, routineId: 'rt-1' }),
    ).toEqual({ deleted: true, routineId: 'rt-1' });

    expect(
      RoutinesUpdatedPayloadSchema.parse({ routines: [sampleCronRoutine] }),
    ).toEqual({ routines: [sampleCronRoutine] });

    // Compile-time assertions on WsMethodMap and WsEventMap
    const methodCheck: Pick<
      WsMethodMap,
      | 'routines.list'
      | 'routines.toggle'
      | 'routines.runNow'
      | 'routines.rotateWebhookToken'
      | 'routines.delete'
    > = {
      'routines.list': { params: {}, result: { routines: [] } },
      'routines.toggle': {
        params: { routineId: 'rt-1', enabled: true },
        result: { routine: sampleCronRoutine },
      },
      'routines.runNow': {
        params: { routineId: 'rt-1' },
        result: { accepted: true, routineId: 'rt-1' },
      },
      'routines.rotateWebhookToken': {
        params: { routineId: 'rt-1' },
        result: {
          routine: sampleCronRoutine,
          webhookToken: 'tok',
          webhookUrl: 'http://localhost/api/webhooks/routines/rt-1',
        },
      },
      'routines.delete': {
        params: { routineId: 'rt-1' },
        result: { deleted: true, routineId: 'rt-1' },
      },
    };
    const eventCheck: Pick<
      WsEventMap,
      'routines.updated' | 'routines.notice.posted'
    > = {
      'routines.updated': { routines: [sampleCronRoutine] },
      'routines.notice.posted': {
        sessionId: 'bot-1',
        routineId: 'rt-1',
        message: {
          id: 'notice-1',
          role: 'assistant',
          content: 'Routine paused',
          createdAt: '2026-12-22T09:00:00.000Z',
        },
      },
    };
    expect(methodCheck['routines.delete'].result.deleted).toBe(true);
    expect(eventCheck['routines.updated'].routines).toHaveLength(1);
    expect(
      RoutinesNoticePostedPayloadSchema.parse(
        eventCheck['routines.notice.posted'],
      ).sessionId,
    ).toBe('bot-1');
  });

  it('discriminates RoutineScheduleTriggerSchema on scheduleKind', () => {
    expect(
      RoutineScheduleTriggerSchema.safeParse({
        kind: 'schedule',
        scheduleKind: 'cron',
        timezone: 'UTC',
      }).success,
    ).toBe(false);
    expect(
      RoutineScheduleTriggerSchema.safeParse({
        kind: 'schedule',
        scheduleKind: 'once',
        timezone: 'UTC',
      }).success,
    ).toBe(false);
  });

  it('supports optional clientTimezone on chat.send and routineMeta on ChatMessageDto', () => {
    const send = ChatSendParamsSchema.parse({
      sessionId: 'bot-1',
      content: 'Remind me every morning at 9',
      clientTimezone: 'Asia/Shanghai',
    });
    expect(send.clientTimezone).toBe('Asia/Shanghai');

    const meta = RoutineTriggerMetaSchema.parse({
      routineId: 'rt-1',
      routineName: 'Morning Brief',
      triggerKind: 'schedule',
      triggeredAt: '2026-12-22T09:00:00.000Z',
    });
    const msg = ChatMessageDtoSchema.parse({
      id: 'msg-1',
      role: 'user',
      content: 'Summarize open PRs.',
      routineMeta: meta,
      createdAt: '2026-12-22T09:00:00.000Z',
    });
    expect(msg.routineMeta).toEqual(meta);
  });

  it('validates routine_write approval category across approval, inbox, and machine schemas', () => {
    expect(ExecutionApprovalCategorySchema.parse('routine_write')).toBe(
      'routine_write',
    );
    expect(ExecutionApprovalCategorySchema.parse('run_budget')).toBe(
      'run_budget',
    );
    expect(isSessionExemptibleApprovalCategory('file_write')).toBe(true);
    expect(isSessionExemptibleApprovalCategory('shell')).toBe(true);
    expect(isSessionExemptibleApprovalCategory('external_mcp')).toBe(true);
    expect(isSessionExemptibleApprovalCategory('browser_action')).toBe(true);
    expect(isSessionExemptibleApprovalCategory('human_handoff')).toBe(false);
    expect(isSessionExemptibleApprovalCategory('routine_write')).toBe(false);
    expect(isSessionExemptibleApprovalCategory('run_budget')).toBe(false);

    const metadata = ToolApprovalMetadataSchema.parse({
      approvalId: 'apr-1',
      category: 'routine_write',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Morning Brief',
      toolName: 'memory_save',
      summary: 'Save user memory',
      expiresAt: '2026-12-25T10:05:00.000Z',
    });
    expect(metadata.category).toBe('routine_write');

    const chatPayload = ChatToolApprovalRequestedPayloadSchema.parse({
      sessionId: 'bot-1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      approvalId: 'apr-1',
      category: 'routine_write',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Morning Brief',
      toolName: 'memory_save',
      summary: 'Save user memory',
      expiresAt: '2026-12-25T10:05:00.000Z',
    });
    expect(chatPayload.category).toBe('routine_write');

    const attentionItem = AttentionItemSchema.parse({
      kind: 'execution_approval',
      approvalId: 'apr-1',
      sessionId: 'bot-1',
      runId: 'run-1',
      machineId: 'routine:rt-1',
      machineLabel: 'Routine: Morning Brief',
      toolName: 'memory_save',
      category: 'routine_write',
      summary: 'Save user memory',
      expiresAt: '2026-12-25T10:05:00.000Z',
      createdAt: '2026-12-25T10:00:00.000Z',
    });
    expect(attentionItem.category).toBe('routine_write');

    const machineFrame = MachineApprovalRequestedFrameSchema.parse({
      type: 'machine.approval.requested',
      approvalId: 'apr-1',
      sessionId: 'bot-1',
      runId: 'run-1',
      toolName: 'memory_save',
      category: 'routine_write',
      summary: 'Save user memory',
      expiresAt: '2026-12-25T10:05:00.000Z',
    });
    expect(machineFrame.category).toBe('routine_write');
  });

  it('validates routine write guard schemas and backward-compatible optional fields', () => {
    const sampleUser = {
      id: 'user-1',
      email: 'owner@example.com',
      displayName: 'Owner',
      createdAt: '2026-12-22T08:00:00.000Z',
    };

    // UserDto remains unchanged (no routineWriteGuardEnabled field)
    expect(
      'routineWriteGuardEnabled' in
        UserDtoSchema.parse({ ...sampleUser, routineWriteGuardEnabled: false }),
    ).toBe(false);

    // connection.ready backward-compatible without and with routineWriteGuardEnabled
    const readyWithoutGuard = ConnectionReadyPayloadSchema.parse({
      user: sampleUser,
      connectionId: 'conn-1',
    });
    expect(readyWithoutGuard.routineWriteGuardEnabled).toBeUndefined();

    const readyWithGuard = ConnectionReadyPayloadSchema.parse({
      user: sampleUser,
      connectionId: 'conn-1',
      routineWriteGuardEnabled: false,
    });
    expect(readyWithGuard.routineWriteGuardEnabled).toBe(false);

    // routines.list backward-compatible without and with routineWriteGuardEnabled
    const listWithoutGuard = RoutinesListResultSchema.parse({
      routines: [sampleCronRoutine],
    });
    expect(listWithoutGuard.routineWriteGuardEnabled).toBeUndefined();

    const listWithGuard = RoutinesListResultSchema.parse({
      routines: [sampleCronRoutine],
      routineWriteGuardEnabled: true,
    });
    expect(listWithGuard.routineWriteGuardEnabled).toBe(true);

    // routines.writeGuard.set and routines.writeGuard.updated
    expect(
      RoutinesWriteGuardSetParamsSchema.parse({ enabled: false }),
    ).toEqual({ enabled: false });
    expect(RoutinesWriteGuardSetParamsSchema.safeParse({}).success).toBe(false);
    expect(
      RoutinesWriteGuardSetParamsSchema.safeParse({ enabled: 'true' }).success,
    ).toBe(false);

    expect(
      RoutinesWriteGuardSetResultSchema.parse({ enabled: true }),
    ).toEqual({ enabled: true });
    expect(
      RoutinesWriteGuardUpdatedPayloadSchema.parse({ enabled: false }),
    ).toEqual({ enabled: false });

    const guardMethodCheck: Pick<WsMethodMap, 'routines.writeGuard.set'> = {
      'routines.writeGuard.set': {
        params: { enabled: false },
        result: { enabled: false },
      },
    };
    const guardEventCheck: Pick<WsEventMap, 'routines.writeGuard.updated'> = {
      'routines.writeGuard.updated': { enabled: false },
    };
    expect(guardMethodCheck['routines.writeGuard.set'].result.enabled).toBe(
      false,
    );
    expect(guardEventCheck['routines.writeGuard.updated'].enabled).toBe(false);
  });
});
