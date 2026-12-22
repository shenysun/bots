import { describe, expect, it } from 'vitest';
import type { DesktopHostDto, ExecutionTargetStatus } from '../src/domain.js';
import {
  resolveExecutionTargetStatus,
  selectActiveDesktopHost,
} from '../src/target-routing.js';

function makeHost(overrides: Partial<DesktopHostDto> = {}): DesktopHostDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id: 'host-1',
    machineId: 'machine-1',
    label: 'MacBook Pro',
    platform: 'darwin',
    arch: 'arm64',
    appVersion: '0.1.0',
    online: true,
    remoteUseEnabled: true,
    lastSeenAt: ts,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

const cloudReady: ExecutionTargetStatus = {
  kind: 'cloud_sandbox',
  status: 'ready',
  label: 'Personal Cloud Sandbox',
};

const cloudSleeping: ExecutionTargetStatus = {
  kind: 'cloud_sandbox',
  status: 'sleeping',
  label: 'Personal Cloud Sandbox',
};

describe('target-routing pure functions', () => {
  it('selectActiveDesktopHost filters online + remoteUseEnabled and picks most recent lastSeenAt deterministically', () => {
    const offline = makeHost({
      machineId: 'm-offline',
      label: 'Offline Mac',
      online: false,
      remoteUseEnabled: true,
      lastSeenAt: '2026-01-01T00:05:00.000Z',
    });
    const disabled = makeHost({
      machineId: 'm-disabled',
      label: 'Disabled Mac',
      online: true,
      remoteUseEnabled: false,
      lastSeenAt: '2026-01-01T00:06:00.000Z',
    });
    const older = makeHost({
      machineId: 'm-older',
      label: 'Older Mac',
      online: true,
      remoteUseEnabled: true,
      lastSeenAt: '2026-01-01T00:01:00.000Z',
    });
    const newer = makeHost({
      machineId: 'm-newer',
      label: 'Newer Mac',
      online: true,
      remoteUseEnabled: true,
      lastSeenAt: '2026-01-01T00:02:00.000Z',
    });

    expect(selectActiveDesktopHost([offline, disabled])).toBeNull();
    expect(
      selectActiveDesktopHost([offline, disabled, older, newer])?.machineId,
    ).toBe('m-newer');

    // Deterministic tie-breaker when lastSeenAt is identical
    const tieA = makeHost({
      machineId: 'm-a',
      lastSeenAt: '2026-01-01T00:02:00.000Z',
    });
    const tieB = makeHost({
      machineId: 'm-b',
      lastSeenAt: '2026-01-01T00:02:00.000Z',
    });
    expect(selectActiveDesktopHost([tieA, tieB])?.machineId).toBe('m-a');
    expect(selectActiveDesktopHost([tieB, tieA])?.machineId).toBe('m-a');
  });

  it('resolveExecutionTargetStatus handles cloud_only by always returning cloudSandboxStatus', () => {
    const active = makeHost({ label: 'Studio Mac' });
    expect(
      resolveExecutionTargetStatus({
        targetPreference: 'cloud_only',
        cloudSandboxStatus: cloudSleeping,
        machines: [active],
      }),
    ).toEqual(cloudSleeping);
  });

  it('resolveExecutionTargetStatus handles auto by preferring active desktop host and falling back to cloudSandboxStatus', () => {
    const active = makeHost({ label: 'Studio Mac' });
    const disabled = makeHost({ remoteUseEnabled: false });

    expect(
      resolveExecutionTargetStatus({
        targetPreference: 'auto',
        cloudSandboxStatus: cloudReady,
        machines: [active],
      }),
    ).toEqual({
      kind: 'desktop_host',
      status: 'connected',
      label: 'Desktop Host (Studio Mac)',
    });

    expect(
      resolveExecutionTargetStatus({
        targetPreference: 'auto',
        cloudSandboxStatus: cloudSleeping,
        machines: [disabled],
      }),
    ).toEqual(cloudSleeping);
  });

  it('resolveExecutionTargetStatus handles prefer_desktop across connected, unavailable, and offline states', () => {
    const active = makeHost({ label: 'Studio Mac' });
    const disabled = makeHost({
      machineId: 'm-2',
      label: 'Office iMac',
      online: true,
      remoteUseEnabled: false,
    });
    const offline = makeHost({
      machineId: 'm-3',
      label: 'Home Mini',
      online: false,
      remoteUseEnabled: true,
    });

    expect(
      resolveExecutionTargetStatus({
        targetPreference: 'prefer_desktop',
        cloudSandboxStatus: cloudReady,
        machines: [active],
      }),
    ).toEqual({
      kind: 'desktop_host',
      status: 'connected',
      label: 'Desktop Host (Studio Mac)',
    });

    expect(
      resolveExecutionTargetStatus({
        targetPreference: 'prefer_desktop',
        cloudSandboxStatus: cloudReady,
        machines: [disabled, offline],
      }),
    ).toEqual({
      kind: 'desktop_host',
      status: 'unavailable',
      label: 'Desktop Host (Office iMac)',
    });

    expect(
      resolveExecutionTargetStatus({
        targetPreference: 'prefer_desktop',
        cloudSandboxStatus: cloudReady,
        machines: [offline],
      }),
    ).toEqual({
      kind: 'desktop_host',
      status: 'offline',
      label: 'Desktop Host',
    });
  });

  it('honors preferredMachineId when online and authorized, falling back to most recent online authorized host or cloud', () => {
    const olderPreferred = makeHost({
      machineId: 'm-studio',
      label: 'Studio Mac',
      online: true,
      remoteUseEnabled: true,
      lastSeenAt: '2026-01-01T00:01:00.000Z',
    });
    const newerOther = makeHost({
      machineId: 'm-laptop',
      label: 'Travel Laptop',
      online: true,
      remoteUseEnabled: true,
      lastSeenAt: '2026-01-01T00:05:00.000Z',
    });
    const disabledPreferred = makeHost({
      machineId: 'm-locked',
      label: 'Locked Mac',
      online: true,
      remoteUseEnabled: false,
      lastSeenAt: '2026-01-01T00:06:00.000Z',
    });

    // Preferred online + authorized wins over newer other host
    expect(
      selectActiveDesktopHost(
        [olderPreferred, newerOther],
        'm-studio',
      )?.machineId,
    ).toBe('m-studio');

    expect(
      resolveExecutionTargetStatus({
        targetPreference: 'auto',
        preferredMachineId: 'm-studio',
        cloudSandboxStatus: cloudReady,
        machines: [olderPreferred, newerOther],
      }),
    ).toEqual({
      kind: 'desktop_host',
      status: 'connected',
      label: 'Desktop Host (Studio Mac)',
    });

    // Preferred disabled falls back to most recent online authorized host
    expect(
      selectActiveDesktopHost(
        [disabledPreferred, olderPreferred],
        'm-locked',
      )?.machineId,
    ).toBe('m-studio');

    // cloud_only ignores preferredMachineId
    expect(
      resolveExecutionTargetStatus({
        targetPreference: 'cloud_only',
        preferredMachineId: 'm-studio',
        cloudSandboxStatus: cloudSleeping,
        machines: [olderPreferred, newerOther],
      }),
    ).toEqual(cloudSleeping);
  });
});
