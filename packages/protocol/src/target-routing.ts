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
 * Selects the preferred online Desktop Host with remote use enabled if
 * specified and eligible, otherwise the most recently active online host.
 */
export function selectActiveDesktopHost(
  machines: readonly DesktopHostDto[],
  preferredMachineId?: string | null,
): DesktopHostDto | null {
  const activeHosts = machines.filter(
    (machine) => machine.online && machine.remoteUseEnabled,
  );
  if (preferredMachineId) {
    const preferred = activeHosts.find(
      (machine) => machine.machineId === preferredMachineId,
    );
    if (preferred) {
      return preferred;
    }
  }
  return pickMostRecentHost(activeHosts);
}

/**
 * Resolves the effective Execution Target status for a Bot preference given the
 * current Cloud Sandbox status and account Desktop Hosts.
 */
export function resolveExecutionTargetStatus(input: {
  readonly targetPreference: TargetPreference;
  readonly preferredMachineId?: string | null;
  readonly cloudSandboxStatus: ExecutionTargetStatus;
  readonly machines: readonly DesktopHostDto[];
}): ExecutionTargetStatus {
  const { targetPreference, preferredMachineId, cloudSandboxStatus, machines } =
    input;
  if (targetPreference === 'cloud_only') {
    return cloudSandboxStatus;
  }

  const activeHost = selectActiveDesktopHost(machines, preferredMachineId);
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

  const onlineDisabledHosts = machines.filter(
    (machine) => machine.online && !machine.remoteUseEnabled,
  );
  const onlineDisabledHost =
    (preferredMachineId
      ? onlineDisabledHosts.find(
          (machine) => machine.machineId === preferredMachineId,
        )
      : undefined) ?? pickMostRecentHost(onlineDisabledHosts);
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
