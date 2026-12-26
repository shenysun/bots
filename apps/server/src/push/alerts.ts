import type { FastifyBaseLogger } from 'fastify';
import type { ApprovalAlertNotice } from '../orchestrator/run-turn.js';
import type { RoutineTerminalAlert } from '../routines/routine-dispatcher.js';
import type { MachineRegistry } from '../ws/machine-registry.js';
import type { PushService } from './push-service.js';

export interface AlertDispatchDeps {
  readonly pushService: PushService;
  readonly machineRegistry: MachineRegistry;
  readonly logger: FastifyBaseLogger;
}

function approvalNotificationTitle(
  category: ApprovalAlertNotice['category'],
): string {
  switch (category) {
    case 'shell':
      return 'Approval required: Shell command';
    case 'file_write':
      return 'Approval required: File write';
    case 'file_delete':
      return 'Approval required: File delete';
    case 'external_mcp':
      return 'Approval required: External tool';
    case 'browser_action':
      return 'Approval required: Browser action';
    case 'human_handoff':
      return 'Handoff required: Browser takeover';
    case 'routine_write':
      return 'Approval required: Routine write';
    case 'run_budget':
      return 'Approval required: Run budget';
  }
}

export function notifyApprovalRequested(
  deps: AlertDispatchDeps,
  notice: ApprovalAlertNotice,
): void {
  void deps.pushService
    .sendToUser(notice.userId, {
      title: approvalNotificationTitle(notice.category),
      body: notice.summary,
      sessionId: notice.sessionId,
      url: `/?session=${encodeURIComponent(notice.sessionId)}`,
      tag: `approval:${notice.approvalId}`,
      kind: 'execution_approval',
    })
    .catch((err: unknown) => {
      deps.logger.warn(
        { err, userId: notice.userId, approvalId: notice.approvalId },
        'Failed to deliver approval Web Push notification',
      );
    });
}

export function notifyRoutineTerminalAlert(
  deps: AlertDispatchDeps,
  alert: RoutineTerminalAlert,
): void {
  const kind = alert.autoPaused ? 'routine_auto_paused' : 'routine_failed';
  const title = alert.autoPaused
    ? `Routine paused: ${alert.routine.name}`
    : `Routine failed: ${alert.routine.name}`;
  const body =
    alert.activity.errorMessage ??
    alert.activity.summary ??
    (alert.autoPaused
      ? `${alert.routine.name} was automatically paused after repeated failures.`
      : `${alert.routine.name} failed.`);
  const sessionId = alert.routine.target.id;
  const eventId = alert.activity.id;
  const occurredAt = alert.activity.finishedAt ?? alert.activity.triggeredAt;

  deps.machineRegistry.broadcastToUser(alert.userId, {
    type: 'machine.activity.notified',
    eventId,
    kind,
    routineId: alert.routine.id,
    routineName: alert.routine.name,
    sessionId,
    summary: body.slice(0, 256),
    occurredAt,
  });

  void deps.pushService
    .sendToUser(alert.userId, {
      title,
      body,
      sessionId,
      url: `/?session=${encodeURIComponent(sessionId)}`,
      tag: `activity:${eventId}`,
      kind,
    })
    .catch((err: unknown) => {
      deps.logger.warn(
        { err, userId: alert.userId, routineId: alert.routine.id, eventId },
        'Failed to deliver routine Web Push notification',
      );
    });
}
