import { INITIAL_CLIENT_STATE, type ClientState } from '@bots/client-core';

const DEFAULT_READY_SANDBOX = {
  kind: 'cloud_sandbox',
  status: 'ready',
  label: 'Personal Cloud Sandbox',
} as const;

export function createTestClientState(
  overrides: Partial<ClientState> = {},
): ClientState {
  return {
    ...INITIAL_CLIENT_STATE,
    authStatus: 'authenticated',
    wsStatus: 'connected',
    devLoginEnabled: true,
    cloudSandboxStatus: DEFAULT_READY_SANDBOX,
    executionTargetStatus: DEFAULT_READY_SANDBOX,
    ...overrides,
  };
}
