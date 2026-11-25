import type {
  DesktopHostDto,
  ExecutionTargetStatus,
  TargetPreference,
} from './domain.js';

function parseLastSeenMs(lastSeenAt: string): number {
  const parsed = Date.parse(lastSeenAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickMostRecentHost(
  hosts: readonly DesktopHostDto[],
): DesktopHostDto | null {
  if (hosts.length === 0) {
    return null;
  }
  const sorted = [...hosts].sort((a, b) => {
    const diff = parseLastSeenMs(b.lastSeenAt) - parseLastSeenMs(a.lastSeenAt);
    return diff !== 0 ? diff : a.machineId.localeCompare(b.machineId);
  });
  return sorted[0] ?? null;
}

/**
 * Selects the most recently active online Desktop Host with remote use enabled.
 */
export function selectActiveDesktopHost(
  machines: readonly DesktopHostDto[],
): DesktopHostDto | null {
  return pickMostRecentHost(
    machines.filter((machine) => machine.online && machine.remoteUseEnabled),
  );
}

/**
 * Resolves the effective Execution Target status for a Bot preference given the
 * current Cloud Sandbox status and account Desktop Hosts.
 */
export function resolveExecutionTargetStatus(input: {
  readonly targetPreference: TargetPreference;
  readonly cloudSandboxStatus: ExecutionTargetStatus;
  readonly machines: readonly DesktopHostDto[];
}): ExecutionTargetStatus {
  const { targetPreference, cloudSandboxStatus, machines } = input;
  if (targetPreference === 'cloud_only') {
    return cloudSandboxStatus;
  }

  const activeHost = selectActiveDesktopHost(machines);
  if (activeHost) {
    return {
      kind: 'desktop_host',
      status: 'connected',
      label: `Desktop Host (${activeHost.label})`,
    };
  }

  if (targetPreference === 'auto') {
    return cloudSandboxStatus;
  }

  const onlineDisabledHost = pickMostRecentHost(
    machines.filter((machine) => machine.online && !machine.remoteUseEnabled),
  );
  if (onlineDisabledHost) {
    return {
      kind: 'desktop_host',
      status: 'unavailable',
      label: `Desktop Host (${onlineDisabledHost.label})`,
    };
  }

  return {
    kind: 'desktop_host',
    status: 'offline',
    label: 'Desktop Host',
  };
}
