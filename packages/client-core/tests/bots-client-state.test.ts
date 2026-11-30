import { describe, expect, it } from 'vitest';
import type { BotDto, DesktopHostDto, ExecutionTargetStatus } from '@bots/protocol';
import {
  INITIAL_CLIENT_STATE,
  applyClientStatePatch,
  reduceConnectionReadyExecution,
  resolveClientExecutionTargetStatus,
  type ClientState,
} from '../src/bots-client-state.js';

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Main Bot',
    description: '',
    avatar: 'spark',
    systemPrompt: 'sys',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    isDefault: true,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

function makeMachine(overrides: Partial<DesktopHostDto> = {}): DesktopHostDto {
  const ts = '2026-01-01T00:00:00.000Z';
  return {
    id: 'h-1',
    machineId: 'm-1',
    label: 'Old Mac',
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

const desktopConnected: ExecutionTargetStatus = {
  kind: 'desktop_host',
  status: 'connected',
  label: 'Desktop Host (Studio Mac)',
};

const desktopOffline: ExecutionTargetStatus = {
  kind: 'desktop_host',
  status: 'offline',
  label: 'Desktop Host',
};

describe('bots-client-state target status resolution', () => {
  it('does not leak desktop offline/unavailable status to auto Bot when machines are not yet loaded', () => {
    const autoBot = makeBot({ targetPreference: 'auto' });
    const state: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [autoBot],
      selectedSessionId: autoBot.id,
      cloudSandboxStatus: cloudReady,
      executionTargetStatus: desktopOffline,
      machines: [],
    };

    expect(resolveClientExecutionTargetStatus(state, false)).toEqual(cloudReady);

    const connectedState: ClientState = {
      ...state,
      executionTargetStatus: desktopConnected,
    };
    expect(resolveClientExecutionTargetStatus(connectedState, false)).toEqual(
      desktopConnected,
    );
  });

  it('does not let stale pre-disconnect machines override connection.ready status before machinesLoaded becomes true', () => {
    const autoBot = makeBot({ targetPreference: 'auto' });
    const staleState: ClientState = {
      ...INITIAL_CLIENT_STATE,
      bots: [autoBot],
      selectedSessionId: autoBot.id,
      machines: [makeMachine({ online: true, remoteUseEnabled: true })],
      cloudSandboxStatus: cloudReady,
      executionTargetStatus: desktopConnected,
    };

    const patch = reduceConnectionReadyExecution(staleState, {
      executionTargetStatus: cloudReady,
      cloudSandboxStatus: cloudReady,
    });
    expect(patch).not.toBeNull();
    const next = applyClientStatePatch(staleState, patch!, false);
    expect(next.executionTargetStatus).toEqual(cloudReady);
  });
});
