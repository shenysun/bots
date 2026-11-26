import { describe, expect, it } from 'vitest';
import type { DesktopHostDto } from '@bots/protocol';
import {
  COMPUTER_ALLOWED_MCP_TOOLS,
  COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS,
  COMPUTER_MCP_SERVER_NAME,
  COMPUTER_READONLY_ALLOWED_MCP_TOOLS,
  createComputerMcpServer,
  createComputerToolDispatcher,
  type ComputerMachinesSnapshot,
} from '../src/mcp/computer-mcp.js';
import {
  computeAllowedTools,
  computeDisallowedTools,
} from '../src/orchestrator/claude-sdk-runner.js';

function makeMachine(overrides: Partial<DesktopHostDto> = {}): DesktopHostDto {
  return {
    id: 'host-row-1',
    machineId: 'mac-studio-1',
    label: 'My Mac Studio',
    platform: 'darwin',
    arch: 'arm64',
    appVersion: '0.1.0',
    remoteUseEnabled: true,
    online: true,
    lastSeenAt: '2026-11-26T00:00:00.000Z',
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...overrides,
  };
}

describe('computer MCP', () => {
  it('exposes neutral "computer" namespace with 1 readonly and 7 execution tools', () => {
    expect(COMPUTER_MCP_SERVER_NAME).toBe('computer');
    expect(COMPUTER_READONLY_ALLOWED_MCP_TOOLS).toEqual([
      'mcp__computer__list_machines',
    ]);
    expect(COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS).toEqual([
      'mcp__computer__shell',
      'mcp__computer__read_file',
      'mcp__computer__write_file',
      'mcp__computer__edit_file',
      'mcp__computer__list_directory',
      'mcp__computer__find_files',
      'mcp__computer__search_content',
    ]);
    expect(COMPUTER_ALLOWED_MCP_TOOLS).toHaveLength(8);

    const server = createComputerMcpServer({ executionEnabled: false });
    expect(server.name).toBe('computer');
  });

  it('always allows list_machines while gating execution tools on executionEnabled', () => {
    const allowedWhenDisabled = computeAllowedTools(false, false);
    const disallowedWhenDisabled = computeDisallowedTools(false, false);

    expect(allowedWhenDisabled).toContain('mcp__computer__list_machines');
    expect(disallowedWhenDisabled).not.toContain('mcp__computer__list_machines');
    for (const toolName of COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS) {
      expect(allowedWhenDisabled).not.toContain(toolName);
      expect(disallowedWhenDisabled).toContain(toolName);
    }

    const allowedWhenEnabled = computeAllowedTools(false, true);
    const disallowedWhenEnabled = computeDisallowedTools(false, true);
    for (const toolName of COMPUTER_ALLOWED_MCP_TOOLS) {
      expect(allowedWhenEnabled).toContain(toolName);
      expect(disallowedWhenEnabled).not.toContain(toolName);
    }
  });

  it('returns machine list and activeTarget even when executionEnabled is false', async () => {
    const snapshot: ComputerMachinesSnapshot = {
      executionEnabled: false,
      targetPreference: 'auto',
      activeTarget: {
        kind: 'none',
        available: false,
        reason: 'execution_disabled',
      },
      machines: [
        makeMachine(),
        makeMachine({
          machineId: 'linux-box-2',
          label: 'Home Server',
          platform: 'linux',
          arch: 'x64',
          online: false,
          remoteUseEnabled: false,
        }),
      ],
    };

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: false,
      listMachines: async () => snapshot,
    });

    const listResult = await dispatcher.invoke('list_machines', {});
    expect(listResult.ok).toBe(true);
    expect(listResult.code).toBe('MACHINES_LISTED');
    expect(listResult.message).toContain('2 registered desktop machine(s) (1 online)');
    expect(listResult.data).toEqual(snapshot);

    const shellResult = await dispatcher.invoke('shell', { command: 'whoami' });
    expect(shellResult.ok).toBe(false);
    expect(shellResult.code).toBe('EXECUTION_DISABLED');
  });

  it('validates list_machines args strictly and handles missing directory provider', async () => {
    const dispatcher = createComputerToolDispatcher({
      executionEnabled: false,
    });

    const invalidArgs = await dispatcher.invoke('list_machines', {
      unexpected: true,
    });
    expect(invalidArgs.ok).toBe(false);
    expect(invalidArgs.code).toBe('VALIDATION_ERROR');

    const unavailable = await dispatcher.invoke('list_machines', {});
    expect(unavailable.ok).toBe(false);
    expect(unavailable.code).toBe('MACHINES_UNAVAILABLE');
  });
});
