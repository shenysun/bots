import type {
  MachineActivityNotifiedFrame,
  MachineApprovalRequestedFrame,
} from '@bots/protocol';
import type { DesktopTrayMenuItem } from './lifecycle-controller.js';
import type { MachineBridgeSnapshot } from './machine-bridge-client.js';

const MAX_NOTIFICATION_BODY_CHARS = 120;
const NOTIFICATION_CONTROL_AND_BIDI_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F‎‏‪-‮⁦-⁩]/g;

export function sanitizeNotificationBody(raw: string): string {
  const cleaned = raw
    .replace(NOTIFICATION_CONTROL_AND_BIDI_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= MAX_NOTIFICATION_BODY_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_NOTIFICATION_BODY_CHARS - 3)}...`;
}

export function formatApprovalNotificationTitle(
  category: MachineApprovalRequestedFrame['category'],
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
      return 'Human handoff required';
    case 'routine_write':
      return 'Approval required: Routine write';
    case 'run_budget':
      return 'Approval required: Run budget';
  }
}

export function formatActivityNotificationTitle(
  frame: Pick<MachineActivityNotifiedFrame, 'kind' | 'routineName'>,
): string {
  switch (frame.kind) {
    case 'routine_failed':
      return `Routine failed: ${frame.routineName}`;
    case 'routine_auto_paused':
      return `Routine paused: ${frame.routineName}`;
  }
}

export function formatBridgeStatusLabel(
  snapshot: Pick<MachineBridgeSnapshot, 'hostMode' | 'status'>,
): string {
  if (snapshot.hostMode === 'remote_only') {
    return 'Bots Desktop — Remote-Only';
  }
  switch (snapshot.status) {
    case 'connected':
      return 'Bots Desktop — Connected';
    case 'connecting':
      return 'Bots Desktop — Connecting…';
    case 'reconnecting':
      return 'Bots Desktop — Reconnecting…';
    case 'stopped':
      return 'Bots Desktop — Sign in required';
  }
}

export interface BuildTrayMenuOptions {
  readonly snapshot?: MachineBridgeSnapshot;
  readonly onToggleRemoteUse?: () => void;
  readonly onOpenMainWindow: () => void;
  readonly quickCaptureLabel?: string;
  readonly onToggleQuickCapture?: () => void;
  readonly onQuit: () => void;
}

export function buildTrayMenuItems(
  options: BuildTrayMenuOptions,
): DesktopTrayMenuItem[] {
  const { snapshot } = options;
  const statusLabel = snapshot
    ? formatBridgeStatusLabel(snapshot)
    : 'Bots Desktop — Running';

  return [
    { id: 'status', label: statusLabel, enabled: false },
    ...(snapshot &&
    snapshot.hostMode === 'desktop_host' &&
    options.onToggleRemoteUse
      ? [
          {
            id: 'remote-use',
            label: 'Allow Remote Use',
            type: 'checkbox' as const,
            checked: snapshot.remoteUseEnabled,
            enabled: snapshot.status === 'connected',
            onSelect: options.onToggleRemoteUse,
          },
        ]
      : []),
    { id: 'separator-main', type: 'separator' },
    {
      id: 'show-window',
      label: 'Open Bots',
      onSelect: options.onOpenMainWindow,
    },
    ...(options.quickCaptureLabel && options.onToggleQuickCapture
      ? [
          {
            id: 'quick-capture',
            label: options.quickCaptureLabel,
            onSelect: options.onToggleQuickCapture,
          },
        ]
      : []),
    { id: 'quit-app', label: 'Quit Bots', onSelect: options.onQuit },
  ];
}
