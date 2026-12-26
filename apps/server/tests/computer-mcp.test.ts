import { describe, expect, it } from 'vitest';
import type { DesktopHostDto } from '@bots/protocol';
import {
  COMPUTER_ALLOWED_MCP_TOOLS,
  COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS,
  COMPUTER_MCP_SERVER_NAME,
  COMPUTER_READONLY_ALLOWED_MCP_TOOLS,
  createComputerMcpServer,
  createComputerToolDispatcher,
  toComputerMcpResult,
  type ComputerMachinesSnapshot,
} from '../src/mcp/computer-mcp.js';
import {
  ExecutionTargetError,
  type ExecutionTarget,
} from '../src/execution/types.js';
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
  it('exposes neutral "computer" namespace with 1 readonly and 12 execution tools', () => {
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
      'mcp__computer__browser_navigate',
      'mcp__computer__browser_snapshot',
      'mcp__computer__browser_screenshot',
      'mcp__computer__browser_act',
      'mcp__computer__browser_request_handoff',
    ]);
    expect(COMPUTER_ALLOWED_MCP_TOOLS).toHaveLength(13);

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

  it('dispatches browser tools, blocks disallowed URL schemes, rejects evaluate/upload, and returns multimodal image block for screenshots', async () => {
    const received: Array<{ method: string; input: unknown }> = [];
    const target: ExecutionTarget = {
      shell: async () => {
        throw new Error('unused');
      },
      readFile: async () => {
        throw new Error('unused');
      },
      writeFile: async () => {
        throw new Error('unused');
      },
      editFile: async () => {
        throw new Error('unused');
      },
      listDirectory: async () => {
        throw new Error('unused');
      },
      findFiles: async () => {
        throw new Error('unused');
      },
      searchContent: async () => {
        throw new Error('unused');
      },
      browserNavigate: async (input) => {
        received.push({ method: 'browserNavigate', input });
        return {
          url: input.url ?? 'https://example.com',
          title: 'Example',
          activeTabId: 'tab-1',
          tabs: [
            {
              tabId: 'tab-1',
              url: input.url ?? 'https://example.com',
              title: 'Example',
              active: true,
            },
          ],
        };
      },
      browserSnapshot: async (input) => {
        received.push({ method: 'browserSnapshot', input });
        return {
          url: 'https://example.com',
          title: 'Example',
          activeTabId: 'tab-1',
          tabs: [
            {
              tabId: 'tab-1',
              url: 'https://example.com',
              title: 'Example',
              active: true,
            },
          ],
          snapshot: '- button "Login" [ref=e1]',
          truncated: false,
        };
      },
      browserScreenshot: async (input) => {
        received.push({ method: 'browserScreenshot', input });
        return {
          url: 'https://example.com',
          title: 'Example',
          mimeType: 'image/jpeg',
          base64: 'ZmFrZS1qcGVn',
          width: 1280,
          height: 720,
        };
      },
      browserAct: async (input) => {
        received.push({ method: 'browserAct', input });
        return {
          action: input.action,
          url: 'https://example.com/ok',
          title: 'OK',
          activeTabId: 'tab-1',
        };
      },
    };

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-42',
    });

    // URL scheme guard blocks file:// and javascript: before calling target
    const badFile = await dispatcher.invoke('browser_navigate', {
      action: 'goto',
      url: 'file:///etc/passwd',
    });
    expect(badFile.ok).toBe(false);
    expect(badFile.code).toBe('VALIDATION_ERROR');

    const badJs = await dispatcher.invoke('browser_navigate', {
      action: 'goto',
      url: 'javascript:alert(1)',
    });
    expect(badJs.ok).toBe(false);
    expect(badJs.code).toBe('VALIDATION_ERROR');
    expect(received).toHaveLength(0);

    // Valid navigate defaults threadId from context
    const navRes = await dispatcher.invoke('browser_navigate', {
      action: 'goto',
      url: 'https://example.com',
    });
    expect(navRes.ok).toBe(true);
    expect(received[0]).toEqual({
      method: 'browserNavigate',
      input: {
        action: 'goto',
        url: 'https://example.com',
        threadId: 'thread-42',
      },
    });

    // Snapshot
    const snapRes = await dispatcher.invoke('browser_snapshot', {});
    expect(snapRes.ok).toBe(true);
    expect(snapRes.code).toBe('BROWSER_SNAPSHOT');

    // Screenshot returns JSON metadata without raw base64 + multimodal MCP image block
    const shotRes = await dispatcher.invoke('browser_screenshot', {
      fullPage: false,
    });
    expect(shotRes.ok).toBe(true);
    expect(shotRes.code).toBe('BROWSER_SCREENSHOT');
    const mcpShot = toComputerMcpResult(shotRes);
    expect(mcpShot.isError).toBe(false);
    expect(mcpShot.content).toHaveLength(2);
    expect(mcpShot.content[0]).toMatchObject({ type: 'text' });
    const parsedMeta = JSON.parse(
      (mcpShot.content[0] as { type: 'text'; text: string }).text,
    ) as { data: Record<string, unknown> };
    expect(parsedMeta.data).toEqual({
      url: 'https://example.com',
      title: 'Example',
      mimeType: 'image/jpeg',
      width: 1280,
      height: 720,
    });
    expect(parsedMeta.data).not.toHaveProperty('base64');
    expect(mcpShot.content[1]).toEqual({
      type: 'image',
      data: 'ZmFrZS1qcGVn',
      mimeType: 'image/jpeg',
    });

    // Act allows structured actions and rejects evaluate/upload
    const actRes = await dispatcher.invoke('browser_act', {
      action: 'click',
      ref: 'e1',
    });
    expect(actRes.ok).toBe(true);
    expect(actRes.code).toBe('BROWSER_ACTED');

    const evalRes = await dispatcher.invoke('browser_act', {
      action: 'evaluate',
      text: '1+1',
    });
    expect(evalRes.ok).toBe(false);
    expect(evalRes.code).toBe('VALIDATION_ERROR');

    const uploadRes = await dispatcher.invoke('browser_act', {
      action: 'upload',
      ref: 'e1',
    });
    expect(uploadRes.ok).toBe(false);
    expect(uploadRes.code).toBe('VALIDATION_ERROR');
  });

  it('handles browser_request_handoff: rejects model-supplied threadId/tabId, re-reads same tab on resume, and returns error on deny/timeout', async () => {
    let snapshotCalls = 0;
    const snapshotInputs: unknown[] = [];
    const target: ExecutionTarget = {
      shell: async () => { throw new Error('unused'); },
      readFile: async () => { throw new Error('unused'); },
      writeFile: async () => { throw new Error('unused'); },
      editFile: async () => { throw new Error('unused'); },
      listDirectory: async () => { throw new Error('unused'); },
      findFiles: async () => { throw new Error('unused'); },
      searchContent: async () => { throw new Error('unused'); },
      browserNavigate: async () => { throw new Error('unused'); },
      browserSnapshot: async (input) => {
        snapshotCalls += 1;
        snapshotInputs.push(input);
        return snapshotCalls === 1
          ? {
              url: 'https://example.com/login',
              title: 'Sign in',
              activeTabId: 'tab-login-1',
              tabs: [{ tabId: 'tab-login-1', url: 'https://example.com/login', title: 'Sign in', active: true }],
              snapshot: '- textbox "Password"',
              truncated: false,
            }
          : {
              url: 'https://example.com/dashboard',
              title: 'Dashboard',
              activeTabId: 'tab-login-1',
              tabs: [{ tabId: 'tab-login-1', url: 'https://example.com/dashboard', title: 'Dashboard', active: true }],
              snapshot: '- heading "Welcome"',
              truncated: false,
            };
      },
      browserScreenshot: async () => { throw new Error('unused'); },
      browserAct: async () => { throw new Error('unused'); },
    };

    const handoffRequests: Array<{ reason: string; prompt: string; tabId: string }> = [];
    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-99',
      requestHumanHandoff: async (req) => {
        handoffRequests.push({ reason: req.reason, prompt: req.prompt, tabId: req.tabId });
      },
    });

    // Rejects model-supplied threadId or tabId strictly
    const badExtra = await dispatcher.invoke('browser_request_handoff', {
      reason: 'Login',
      prompt: 'Sign in',
      threadId: 'evil-thread',
      tabId: 'evil-tab',
    });
    expect(badExtra.ok).toBe(false);
    expect(badExtra.code).toBe('VALIDATION_ERROR');
    expect(handoffRequests).toHaveLength(0);

    // Valid handoff resolves with updated { url, title } from the same tab
    const okRes = await dispatcher.invoke('browser_request_handoff', {
      reason: 'Login required',
      prompt: 'Please log in to Example.',
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.code).toBe('HANDOFF_RESUMED');
    expect(okRes.data).toEqual({
      resumed: true,
      url: 'https://example.com/dashboard',
      title: 'Dashboard',
    });
    expect(handoffRequests).toEqual([
      { reason: 'Login required', prompt: 'Please log in to Example.', tabId: 'tab-login-1' },
    ]);
    expect(snapshotInputs[0]).toEqual({ threadId: 'thread-99' });
    expect(snapshotInputs[1]).toEqual({ threadId: 'thread-99', tabId: 'tab-login-1' });

    // Unavailable when callback is missing (Desktop Host)
    const noHandoffDispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-99',
    });
    const unavailable = await noHandoffDispatcher.invoke('browser_request_handoff', {
      reason: 'Login',
      prompt: 'Please log in',
    });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.code).toBe('BROWSER_UNAVAILABLE');
  });

  it('surfaces NETWORK_BLOCKED from browser tools through computer-mcp with clear reason', async () => {
    const blockedReason =
      'Network egress to "169.254.169.254" is blocked by cloud_sandbox policy (matched 169.254.0.0/16).';
    const target: ExecutionTarget = {
      shell: async () => {
        throw new Error('unused');
      },
      readFile: async () => {
        throw new Error('unused');
      },
      writeFile: async () => {
        throw new Error('unused');
      },
      editFile: async () => {
        throw new Error('unused');
      },
      listDirectory: async () => {
        throw new Error('unused');
      },
      findFiles: async () => {
        throw new Error('unused');
      },
      searchContent: async () => {
        throw new Error('unused');
      },
      browserNavigate: async () => {
        throw new ExecutionTargetError('NETWORK_BLOCKED', blockedReason);
      },
      browserSnapshot: async () => {
        throw new Error('unused');
      },
      browserScreenshot: async () => {
        throw new Error('unused');
      },
      browserAct: async () => {
        throw new Error('unused');
      },
    };

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-ssrf',
    });

    const result = await dispatcher.invoke('browser_navigate', {
      action: 'goto',
      url: 'http://169.254.169.254/latest/meta-data/',
    });
    expect(result).toEqual({
      ok: false,
      code: 'NETWORK_BLOCKED',
      message: blockedReason,
    });

    const mcp = toComputerMcpResult(result);
    expect(mcp.isError).toBe(true);
    expect(mcp.content).toHaveLength(1);
    expect(
      JSON.parse((mcp.content[0] as { type: 'text'; text: string }).text),
    ).toEqual({
      ok: false,
      code: 'NETWORK_BLOCKED',
      message: blockedReason,
    });
  });
});
