import { describe, expect, it } from 'vitest';
import { MAX_DELETE_PATHS, type DesktopHostDto } from '@bots/protocol';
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
  it('exposes neutral "computer" namespace with 1 readonly and 13 execution tools', () => {
    expect(COMPUTER_MCP_SERVER_NAME).toBe('computer');
    expect(COMPUTER_READONLY_ALLOWED_MCP_TOOLS).toEqual([
      'mcp__computer__list_machines',
    ]);
    expect(COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS).toEqual([
      'mcp__computer__shell',
      'mcp__computer__read_file',
      'mcp__computer__write_file',
      'mcp__computer__edit_file',
      'mcp__computer__delete_path',
      'mcp__computer__list_directory',
      'mcp__computer__find_files',
      'mcp__computer__search_content',
      'mcp__computer__browser_navigate',
      'mcp__computer__browser_snapshot',
      'mcp__computer__browser_screenshot',
      'mcp__computer__browser_act',
      'mcp__computer__browser_request_handoff',
    ]);
    expect(COMPUTER_ALLOWED_MCP_TOOLS).toHaveLength(14);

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
      deletePath: async () => {
        throw new Error('unused');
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
      deletePath: async () => { throw new Error('unused'); },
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
    expect(snapshotInputs[1]).toEqual({
      threadId: 'thread-99',
      tabId: 'tab-login-1',
      clearChallengeCache: true,
    });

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

  it('calls onExternalContentRead("browser") with exact pre/post timing for browser tools only', async () => {
    const events: string[] = [];
    let browserActBehavior:
      | 'ok'
      | 'exec_err'
      | 'denied'
      | 'timeout'
      | 'sandbox_unavailable'
      | 'pre_abort'
      | 'mid_flight_abort' = 'ok';
    const target: ExecutionTarget = {
      shell: async () => {
        events.push('target:shell');
        return {
          stdout: 'ok',
          stderr: '',
          exitCode: 0,
          stdoutTruncated: false,
          stderrTruncated: false,
          cwd: '/w',
        };
      },
      readFile: async () => {
        events.push('target:read_file');
        return { path: 'a.txt', content: 'hi', startLine: 1, endLine: 1, totalLines: 1, truncated: false };
      },
      writeFile: async () => { throw new Error('unused'); },
      editFile: async () => { throw new Error('unused'); },
      listDirectory: async () => { throw new Error('unused'); },
      findFiles: async () => { throw new Error('unused'); },
      searchContent: async () => { throw new Error('unused'); },
      browserNavigate: async () => {
        events.push('target:browser_navigate');
        return { url: 'https://example.com', title: 'Ex', activeTabId: 't1', tabs: [{ tabId: 't1', url: 'https://example.com', title: 'Ex', active: true }] };
      },
      browserSnapshot: async () => {
        events.push('target:browser_snapshot');
        return { url: 'https://example.com', title: 'Ex', activeTabId: 't1', tabs: [{ tabId: 't1', url: 'https://example.com', title: 'Ex', active: true }], snapshot: '', truncated: false };
      },
      browserScreenshot: async () => {
        events.push('target:browser_screenshot');
        return { url: 'https://example.com', title: 'Ex', activeTabId: 't1', tabs: [{ tabId: 't1', url: 'https://example.com', title: 'Ex', active: true }], mimeType: 'image/jpeg', width: 100, height: 100, base64: 'AA==' };
      },
      browserAct: async (_input, hooks) => {
        events.push('target:browser_act');
        if (browserActBehavior === 'denied') {
          throw new ExecutionTargetError('APPROVAL_DENIED', 'Denied');
        }
        if (browserActBehavior === 'timeout') {
          throw new ExecutionTargetError('APPROVAL_TIMEOUT', 'Timed out');
        }
        if (browserActBehavior === 'sandbox_unavailable') {
          throw new ExecutionTargetError('SANDBOX_UNAVAILABLE', 'Offline');
        }
        if (browserActBehavior === 'pre_abort') {
          throw new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted');
        }
        if (browserActBehavior === 'mid_flight_abort') {
          hooks?.onDispatched?.();
          throw new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted');
        }
        if (browserActBehavior === 'exec_err') {
          hooks?.onDispatched?.();
          throw new ExecutionTargetError('EXECUTION_ERROR', 'Selector missing');
        }
        hooks?.onDispatched?.();
        return { action: 'click', url: 'https://example.com', title: 'Ex', activeTabId: 't1' };
      },
      deletePath: async () => { throw new Error('unused'); },
    };

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      onExternalContentRead: (source) => {
        events.push(`taint:${source}`);
      },
    });

    // Validation errors on browser_navigate and browser_act must NOT taint
    const badNav = await dispatcher.invoke('browser_navigate', { url: 'file:///etc/passwd' });
    expect(badNav.ok).toBe(false);
    const badAct = await dispatcher.invoke('browser_act', { action: 'evaluate', text: '1+1' });
    expect(badAct.code).toBe('VALIDATION_ERROR');
    expect(events).toEqual([]);

    // Non-browser tools must NOT taint
    await dispatcher.invoke('shell', { command: 'ls' });
    await dispatcher.invoke('read_file', { path: 'a.txt' });
    expect(events).toEqual(['target:shell', 'target:read_file']);

    // Read-only browser tools taint BEFORE target invocation
    events.length = 0;
    await dispatcher.invoke('browser_navigate', { url: 'https://example.com' });
    await dispatcher.invoke('browser_snapshot', {});
    await dispatcher.invoke('browser_screenshot', {});
    expect(events).toEqual([
      'taint:browser', 'target:browser_navigate',
      'taint:browser', 'target:browser_snapshot',
      'taint:browser', 'target:browser_screenshot',
    ]);

    // browser_act taints AFTER target execution (success, post-dispatch error, mid-flight abort)
    events.length = 0;
    browserActBehavior = 'ok';
    await dispatcher.invoke('browser_act', { action: 'click', ref: 'e1' });
    expect(events).toEqual(['target:browser_act', 'taint:browser']);

    events.length = 0;
    browserActBehavior = 'exec_err';
    const actErr = await dispatcher.invoke('browser_act', { action: 'click', ref: 'e1' });
    expect(actErr.ok).toBe(false);
    expect(events).toEqual(['target:browser_act', 'taint:browser']);

    events.length = 0;
    browserActBehavior = 'mid_flight_abort';
    const actMidAbort = await dispatcher.invoke('browser_act', { action: 'click', ref: 'e1' });
    expect(actMidAbort.ok).toBe(false);
    expect(events).toEqual(['target:browser_act', 'taint:browser']);

    // Pre-execution failures NEVER taint a clean turn
    for (const [mode, expectedCode] of [
      ['denied', 'APPROVAL_DENIED'],
      ['timeout', 'APPROVAL_TIMEOUT'],
      ['sandbox_unavailable', 'SANDBOX_UNAVAILABLE'],
      ['pre_abort', 'EXECUTION_ERROR'],
    ] as const) {
      events.length = 0;
      browserActBehavior = mode;
      const res = await dispatcher.invoke('browser_act', { action: 'click', ref: 'e1' });
      expect(res.code).toBe(expectedCode);
      expect(events).toEqual(['target:browser_act']);
    }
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
      deletePath: async () => {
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

  it('validates and dispatches delete_path with structured counts and error propagation', async () => {
    const received: Array<{ paths: readonly string[]; permanent?: boolean }> = [];
    let nextBehavior:
      | 'trash_ok'
      | 'permanent_ok'
      | 'partial_fail'
      | 'trash_unavailable'
      | 'approval_denied' = 'trash_ok';

    const target: ExecutionTarget = {
      shell: async () => { throw new Error('unused'); },
      readFile: async () => { throw new Error('unused'); },
      writeFile: async () => { throw new Error('unused'); },
      editFile: async () => { throw new Error('unused'); },
      listDirectory: async () => { throw new Error('unused'); },
      findFiles: async () => { throw new Error('unused'); },
      searchContent: async () => { throw new Error('unused'); },
      browserNavigate: async () => { throw new Error('unused'); },
      browserSnapshot: async () => { throw new Error('unused'); },
      browserScreenshot: async () => { throw new Error('unused'); },
      browserAct: async () => { throw new Error('unused'); },
      deletePath: async (input) => {
        received.push(input);
        if (nextBehavior === 'trash_unavailable') {
          throw new ExecutionTargetError(
            'TRASH_UNAVAILABLE',
            'OS Trash is unavailable on this volume.',
          );
        }
        if (nextBehavior === 'approval_denied') {
          throw new ExecutionTargetError('APPROVAL_DENIED', 'User denied deletion.');
        }
        if (nextBehavior === 'permanent_ok') {
          return {
            mode: 'permanent',
            deleted: [{ path: '/Users/dev/tmp/a.log', kind: 'file' }],
            missing: [],
            failed: [],
          };
        }
        if (nextBehavior === 'partial_fail') {
          return {
            mode: 'trash',
            deleted: [{ path: '/Users/dev/tmp/a.log', kind: 'file' }],
            missing: ['/Users/dev/tmp/gone.log'],
            failed: [
              {
                path: '/Users/dev/tmp/locked.log',
                code: 'TRASH_UNAVAILABLE',
                message: 'Permission denied',
              },
            ],
          };
        }
        return {
          mode: 'trash',
          deleted: [
            { path: '/Users/dev/tmp/a.log', kind: 'file' },
            { path: '/Users/dev/tmp/old', kind: 'dir' },
          ],
          missing: ['/Users/dev/tmp/gone.log'],
          failed: [],
        };
      },
    };

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
    });

    // Validation errors reject before calling target.deletePath
    const emptyPaths = await dispatcher.invoke('delete_path', { paths: [] });
    expect(emptyPaths.ok).toBe(false);
    expect(emptyPaths.code).toBe('VALIDATION_ERROR');

    const tooManyPaths = await dispatcher.invoke('delete_path', {
      paths: Array.from({ length: MAX_DELETE_PATHS + 1 }, (_, i) => `f-${i}.txt`),
    });
    expect(tooManyPaths.ok).toBe(false);
    expect(tooManyPaths.code).toBe('VALIDATION_ERROR');

    const emptyStringPath = await dispatcher.invoke('delete_path', {
      paths: [''],
    });
    expect(emptyStringPath.ok).toBe(false);
    expect(emptyStringPath.code).toBe('VALIDATION_ERROR');
    expect(received).toHaveLength(0);

    // Trash success
    nextBehavior = 'trash_ok';
    const trashRes = await dispatcher.invoke('delete_path', {
      paths: ['tmp/a.log', 'tmp/old', 'tmp/gone.log'],
    });
    expect(trashRes.ok).toBe(true);
    expect(trashRes.code).toBe('PATHS_TRASHED');
    expect(trashRes.message).toContain('2');
    expect(trashRes.message).toContain('Trash');
    expect(trashRes.message).toContain('1 missing');
    expect(trashRes.data).toMatchObject({ mode: 'trash' });
    expect(received[0]).toEqual({
      paths: ['tmp/a.log', 'tmp/old', 'tmp/gone.log'],
    });

    // Permanent success
    nextBehavior = 'permanent_ok';
    const permRes = await dispatcher.invoke('delete_path', {
      paths: ['tmp/a.log'],
      permanent: true,
    });
    expect(permRes.ok).toBe(true);
    expect(permRes.code).toBe('PATHS_DELETED');
    expect(permRes.message).toContain('Permanently deleted');
    expect(permRes.message).toContain('1');
    expect(received[1]).toEqual({ paths: ['tmp/a.log'], permanent: true });

    // Partial failure -> ok: false, isError: true, counts in message
    nextBehavior = 'partial_fail';
    const partialRes = await dispatcher.invoke('delete_path', {
      paths: ['tmp/a.log', 'tmp/gone.log', 'tmp/locked.log'],
    });
    expect(partialRes.ok).toBe(false);
    expect(partialRes.code).toBe('DELETE_PARTIAL_FAILURE');
    expect(partialRes.message).toContain('1');
    expect(partialRes.message).toContain('1 missing');
    expect(partialRes.message).toContain('1 failed');
    expect(toComputerMcpResult(partialRes).isError).toBe(true);

    // Target ExecutionTargetError propagation
    nextBehavior = 'trash_unavailable';
    const unavailRes = await dispatcher.invoke('delete_path', {
      paths: ['tmp/a.log'],
    });
    expect(unavailRes).toEqual({
      ok: false,
      code: 'TRASH_UNAVAILABLE',
      message: 'OS Trash is unavailable on this volume.',
    });

    nextBehavior = 'approval_denied';
    const deniedRes = await dispatcher.invoke('delete_path', {
      paths: ['tmp/a.log'],
    });
    expect(deniedRes).toEqual({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'User denied deletion.',
    });
  });
});
