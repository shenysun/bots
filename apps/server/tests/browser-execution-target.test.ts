import { describe, expect, it, vi } from 'vitest';
import { createDesktopHostExecutionTarget } from '../src/execution/desktop-target-adapter.js';
import { createBotExecutionTarget } from '../src/execution/sandbox-target-adapter.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import { ExecutionTargetError } from '../src/execution/types.js';
import type { MachineCallCoordinator } from '../src/ws/machine-call-coordinator.js';

describe('Browser ExecutionTarget seam', () => {
  it('forwards browser_navigate, browser_snapshot, browser_screenshot, and browser_act on DesktopHostExecutionTarget', async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const coordinator = {
      call: vi.fn(async (req: { tool: string; args: Record<string, unknown> }) => {
        calls.push({ tool: req.tool, args: req.args });
        switch (req.tool) {
          case 'browser_navigate':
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
            };
          case 'browser_snapshot':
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
              snapshot: '- button "Sign in" [ref=e1]',
              truncated: false,
            };
          case 'browser_screenshot':
            return {
              url: 'https://example.com',
              title: 'Example',
              mimeType: 'image/jpeg',
              base64: 'ZmFrZQ==',
              width: 1280,
              height: 720,
            };
          case 'browser_act':
            return {
              action: 'click',
              url: 'https://example.com/dashboard',
              title: 'Dashboard',
              activeTabId: 'tab-1',
            };
          default:
            throw new Error(`Unexpected tool ${req.tool}`);
        }
      }),
    } as unknown as MachineCallCoordinator;

    const target = createDesktopHostExecutionTarget({
      userId: 'u-1',
      machineId: 'm-1',
      coordinator,
    });

    const nav = await target.browserNavigate({
      action: 'goto',
      url: 'https://example.com',
      threadId: 'thread-1',
    });
    expect(nav.activeTabId).toBe('tab-1');

    const localNav = await target.browserNavigate({
      action: 'goto',
      url: 'http://localhost:3000/admin',
      threadId: 'thread-1',
    });
    expect(localNav.url).toBe('https://example.com');

    const snap = await target.browserSnapshot({ threadId: 'thread-1' });
    expect(snap.snapshot).toContain('[ref=e1]');

    const shot = await target.browserScreenshot({
      fullPage: true,
      threadId: 'thread-1',
    });
    expect(shot.mimeType).toBe('image/jpeg');
    expect(shot.base64).toBe('ZmFrZQ==');

    const act = await target.browserAct({
      action: 'click',
      ref: 'e1',
      threadId: 'thread-1',
    });
    expect(act.action).toBe('click');
    expect(calls.map((c) => c.tool)).toEqual([
      'browser_navigate',
      'browser_navigate',
      'browser_snapshot',
      'browser_screenshot',
      'browser_act',
    ]);
  });

  it('rejects non-http/https URL schemes before dispatching over MachineCallCoordinator', async () => {
    const callSpy = vi.fn();
    const approvalGate = vi.fn();
    const target = createDesktopHostExecutionTarget({
      userId: 'u-1',
      machineId: 'm-1',
      coordinator: { call: callSpy } as unknown as MachineCallCoordinator,
      approvalGate,
    });

    for (const badUrl of [
      'file:///etc/passwd',
      'chrome://settings',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ftp://example.com/file',
      'not a valid url',
    ]) {
      await expect(
        target.browserNavigate({ action: 'goto', url: badUrl }),
      ).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    }

    expect(callSpy).not.toHaveBeenCalled();
    expect(approvalGate).not.toHaveBeenCalled();
  });

  it('rejects cloud-metadata URLs with NETWORK_BLOCKED on DesktopHostExecutionTarget while allowing localhost and LAN', async () => {
    const dispatchedUrls: string[] = [];
    const callSpy = vi.fn(
      async (req: { tool: string; args: Record<string, unknown> }) => {
        if (typeof req.args.url === 'string') {
          dispatchedUrls.push(req.args.url);
        }
        return {
          url: String(req.args.url ?? 'https://example.com'),
          title: 'OK',
          activeTabId: 'tab-1',
          tabs: [
            {
              tabId: 'tab-1',
              url: String(req.args.url ?? 'https://example.com'),
              title: 'OK',
              active: true,
            },
          ],
        };
      },
    );
    const approvalGate = vi.fn(async () => undefined);
    const target = createDesktopHostExecutionTarget({
      userId: 'u-1',
      machineId: 'm-1',
      coordinator: { call: callSpy } as unknown as MachineCallCoordinator,
      approvalGate,
    });

    for (const blockedUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
    ]) {
      await expect(
        target.browserNavigate({ action: 'goto', url: blockedUrl }),
        `expected ${blockedUrl} blocked on desktop`,
      ).rejects.toMatchObject({ code: 'NETWORK_BLOCKED' });
    }

    expect(callSpy).not.toHaveBeenCalled();
    expect(approvalGate).not.toHaveBeenCalled();

    await target.browserNavigate({
      action: 'goto',
      url: 'http://localhost:3000',
    });
    await target.browserNavigate({
      action: 'goto',
      url: 'http://192.168.1.10:8080',
    });
    expect(dispatchedUrls).toEqual([
      'http://localhost:3000',
      'http://192.168.1.10:8080',
    ]);
  });

  it('returns BROWSER_UNAVAILABLE stubs on SandboxTargetAdapter until Cloud Sandbox browser lands', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    const sandbox = await driver.createSandbox();
    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(sandbox, { recreated: false }),
      recreated: false,
    }));

    for (const call of [
      () => target.browserNavigate({ action: 'goto', url: 'https://example.com' }),
      () => target.browserSnapshot({}),
      () => target.browserScreenshot({}),
      () => target.browserAct({ action: 'click', ref: 'e1' }),
    ]) {
      await expect(call()).rejects.toThrow(ExecutionTargetError);
      await expect(call()).rejects.toMatchObject({
        code: 'BROWSER_UNAVAILABLE',
      });
    }
  });
});
