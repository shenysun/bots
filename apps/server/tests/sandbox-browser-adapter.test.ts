import { describe, expect, it, vi } from 'vitest';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import { createBotExecutionTarget } from '../src/execution/sandbox-target-adapter.js';
import { ExecutionTargetError } from '../src/execution/types.js';

const CLIENT_PATH = '/opt/bots-browser/browser-client.mjs';
const EGRESS_GUARD_PATH = '/opt/bots-browser/egress-guard.mjs';

function decodeClientCommand(command: string): {
  method: string;
  args: Record<string, unknown>;
} {
  const match = /browser-client\.mjs\s+'([A-Za-z0-9+/=]+)'/.exec(command);
  if (!match?.[1]) {
    throw new Error(`Unexpected browser client command: ${command}`);
  }
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as {
    method: string;
    args: Record<string, unknown>;
  };
}

describe('SandboxTargetAdapter browser integration', () => {
  it('enforces http:/https: URL scheme guard before invoking runWithRecovery', async () => {
    const runWithRecovery = vi.fn();
    const target = createBotExecutionTarget('bot-1', runWithRecovery);

    for (const badUrl of [
      'file:///etc/passwd',
      'chrome://settings',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'ftp://example.com',
      'not-a-url',
    ]) {
      await expect(
        target.browserNavigate({ action: 'goto', url: badUrl }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }

    expect(runWithRecovery).not.toHaveBeenCalled();
  });

  it('rejects private, loopback, metadata, and embedded IPv6 SSRF URLs with NETWORK_BLOCKED before runWithRecovery', async () => {
    const runWithRecovery = vi.fn();
    const target = createBotExecutionTarget('bot-1', runWithRecovery);

    for (const blockedUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://127.0.0.1:8080/',
      'http://localhost./',
      'http://[::1]:3000/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
      'http://[2002:a9fe:a9fe::1]/',
      'http://[2001::1]/',
      'http://metadata.google.internal/computeMetadata/v1/',
    ]) {
      await expect(
        target.browserNavigate({ action: 'goto', url: blockedUrl }),
        `expected ${blockedUrl} to be blocked`,
      ).rejects.toMatchObject({ code: 'NETWORK_BLOCKED' });
    }

    expect(runWithRecovery).not.toHaveBeenCalled();
  });

  it('returns BROWSER_UNAVAILABLE when the active sandbox template lacks the browser daemon', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    const sandbox = await driver.createSandbox();
    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(sandbox, { recreated: false }),
      recreated: false,
    }));

    await expect(
      target.browserNavigate({ action: 'goto', url: 'https://example.com' }),
    ).rejects.toMatchObject({ code: 'BROWSER_UNAVAILABLE' });
    await expect(target.browserSnapshot({})).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE',
    });
    expect(
      driver.getInstance(sandbox.sandboxId)?.executedCommands,
    ).toHaveLength(0);
  });

  it('fails closed with BROWSER_UNAVAILABLE when legacy template has browser-client.mjs but lacks egress-guard.mjs', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    const sandbox = await driver.createSandbox();
    await sandbox.writeFileText(CLIENT_PATH, '#!/usr/bin/env node\n');
    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(sandbox, { recreated: false }),
      recreated: false,
    }));

    await expect(
      target.browserNavigate({ action: 'goto', url: 'https://example.com' }),
    ).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE',
      message: expect.stringMatching(/egress-guard\.mjs.*e2b\.Dockerfile/i),
    });
    await expect(target.browserSnapshot({})).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE',
    });
    await expect(target.browserScreenshot({})).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE',
    });
    await expect(
      target.browserAct({ action: 'click', ref: 'e1' }),
    ).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE',
    });
    expect(
      driver.getInstance(sandbox.sandboxId)?.executedCommands,
    ).toHaveLength(0);
  });

  it('dispatches all four browser tools to the in-sandbox browser client and validates responses', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    const received: Array<{ method: string; args: Record<string, unknown> }> = [];

    driver.setCommandHandler((command) => {
      const payload = decodeClientCommand(command);
      received.push(payload);

      switch (payload.method) {
        case 'browser_navigate':
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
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
              },
            }),
            stderr: '',
          };
        case 'browser_snapshot':
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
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
                snapshot: '- button "Go" [ref=e1]',
                truncated: false,
              },
            }),
            stderr: '',
          };
        case 'browser_screenshot':
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                url: 'https://example.com',
                title: 'Example',
                mimeType: 'image/jpeg',
                base64: 'ZmFrZQ==',
                width: 1280,
                height: 720,
              },
            }),
            stderr: '',
          };
        case 'browser_act':
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                action: 'click',
                url: 'https://example.com/next',
                title: 'Next',
                activeTabId: 'tab-1',
              },
            }),
            stderr: '',
          };
        default:
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'VALIDATION_ERROR', message: 'unexpected' },
            }),
            stderr: '',
          };
      }
    });

    const sandbox = await driver.createSandbox();
    await sandbox.writeFileText(CLIENT_PATH, '#!/usr/bin/env node\n');
    await sandbox.writeFileText(EGRESS_GUARD_PATH, '// egress guard\n');

    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(sandbox, { recreated: false }),
      recreated: false,
    }));

    const nav = await target.browserNavigate({
      action: 'goto',
      url: 'https://example.com',
      threadId: 'thread-1',
    });
    expect(nav.activeTabId).toBe('tab-1');

    const snap = await target.browserSnapshot({ threadId: 'thread-1' });
    expect(snap.snapshot).toContain('[ref=e1]');

    const shot = await target.browserScreenshot({
      fullPage: true,
      threadId: 'thread-1',
    });
    expect(shot.mimeType).toBe('image/jpeg');
    expect(shot.width).toBe(1280);

    const act = await target.browserAct({
      action: 'click',
      ref: 'e1',
      threadId: 'thread-1',
    });
    expect(act.action).toBe('click');
    expect(received.map((r) => r.method)).toEqual([
      'browser_navigate',
      'browser_snapshot',
      'browser_screenshot',
      'browser_act',
    ]);
  });

  it('recovers transparently from SANDBOX_EXPIRED via runWithRecovery', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    driver.setCommandHandler((command) => {
      decodeClientCommand(command);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            url: 'https://recovered.example.com',
            title: 'Recovered',
            activeTabId: 'tab-1',
            tabs: [
              {
                tabId: 'tab-1',
                url: 'https://recovered.example.com',
                title: 'Recovered',
                active: true,
              },
            ],
          },
        }),
        stderr: '',
      };
    });

    const expiredSandbox = await driver.createSandbox();
    await expiredSandbox.writeFileText(CLIENT_PATH, '#!/usr/bin/env node\n');
    await expiredSandbox.writeFileText(EGRESS_GUARD_PATH, '// egress guard\n');
    driver.expireSandbox(expiredSandbox.sandboxId);

    const freshSandbox = await driver.createSandbox();
    await freshSandbox.writeFileText(CLIENT_PATH, '#!/usr/bin/env node\n');
    await freshSandbox.writeFileText(EGRESS_GUARD_PATH, '// egress guard\n');

    let attempts = 0;
    const target = createBotExecutionTarget('bot-1', async (op) => {
      attempts += 1;
      try {
        return {
          result: await op(expiredSandbox, { recreated: false }),
          recreated: false,
        };
      } catch (err) {
        if (
          err instanceof ExecutionTargetError &&
          err.code === 'SANDBOX_EXPIRED'
        ) {
          return {
            result: await op(freshSandbox, { recreated: true }),
            recreated: true,
          };
        }
        throw err;
      }
    });

    const res = await target.browserNavigate({
      action: 'goto',
      url: 'https://recovered.example.com',
    });
    expect(attempts).toBe(1);
    expect(res.url).toBe('https://recovered.example.com');
    expect(
      driver.getInstance(freshSandbox.sandboxId)?.executedCommands,
    ).toHaveLength(1);
  });

  it('maps daemon BROWSER_UNAVAILABLE and missing-runtime exit codes cleanly', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    driver.setCommandHandler(() => ({
      exitCode: 127,
      stdout: '',
      stderr: 'sh: 1: node: not found\n',
    }));
    const sandbox = await driver.createSandbox();
    await sandbox.writeFileText(CLIENT_PATH, '#!/usr/bin/env node\n');
    await sandbox.writeFileText(EGRESS_GUARD_PATH, '// egress guard\n');

    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(sandbox, { recreated: false }),
      recreated: false,
    }));

    await expect(target.browserSnapshot({})).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE',
    });
  });

  it('validates both legacy daemon payloads (omitting challengeSignals) and updated payloads (with challengeSignals), forwards clearChallengeCache, and rejects non-allowlisted signals', async () => {
    const driver = new InMemoryCloudSandboxDriver();
    const received: Array<{ method: string; args: Record<string, unknown> }> = [];
    let mode: 'legacy' | 'updated' | 'invalid' = 'legacy';

    driver.setCommandHandler((command) => {
      const payload = decodeClientCommand(command);
      received.push(payload);

      const signals =
        mode === 'updated'
          ? {
              challengeSignals: {
                httpStatus: 403,
                wafHeaders: ['cf-mitigated:challenge', 'server:cloudflare'],
                challengeFrames: ['cloudflare_turnstile'],
                domMarkers: ['cf_challenge_running'],
              },
            }
          : mode === 'invalid'
            ? {
                challengeSignals: {
                  httpStatus: 403,
                  wafHeaders: ['set-cookie:secret=1'],
                },
              }
            : {};

      switch (payload.method) {
        case 'browser_navigate':
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                url: 'https://wall.example.com',
                title: 'Just a moment...',
                activeTabId: 'tab-1',
                tabs: [
                  {
                    tabId: 'tab-1',
                    url: 'https://wall.example.com',
                    title: 'Just a moment...',
                    active: true,
                  },
                ],
                ...signals,
              },
            }),
            stderr: '',
          };
        case 'browser_snapshot':
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                url: 'https://wall.example.com',
                title: 'Just a moment...',
                activeTabId: 'tab-1',
                tabs: [
                  {
                    tabId: 'tab-1',
                    url: 'https://wall.example.com',
                    title: 'Just a moment...',
                    active: true,
                  },
                ],
                snapshot: '- document',
                truncated: false,
                ...signals,
              },
            }),
            stderr: '',
          };
        case 'browser_act':
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                action: 'click',
                url: 'https://wall.example.com',
                title: 'Just a moment...',
                activeTabId: 'tab-1',
                ...signals,
              },
            }),
            stderr: '',
          };
        default:
          return { exitCode: 1, stdout: '', stderr: 'unexpected method' };
      }
    });

    const sandbox = await driver.createSandbox();
    await sandbox.writeFileText(CLIENT_PATH, '#!/usr/bin/env node\n');
    await sandbox.writeFileText(EGRESS_GUARD_PATH, '// egress guard\n');
    const target = createBotExecutionTarget('bot-1', async (op) => ({
      result: await op(sandbox, { recreated: false }),
      recreated: false,
    }));

    // 1) Legacy daemon payload (no challengeSignals) validates cleanly
    mode = 'legacy';
    const legacyNav = await target.browserNavigate({
      action: 'goto',
      url: 'https://wall.example.com',
    });
    const legacySnap = await target.browserSnapshot({ threadId: 't-1' });
    const legacyAct = await target.browserAct({ action: 'click', ref: 'e1' });
    expect(legacyNav.challengeSignals).toBeUndefined();
    expect(legacySnap.challengeSignals).toBeUndefined();
    expect(legacyAct.challengeSignals).toBeUndefined();

    // 2) Updated daemon payload (with allowlisted challengeSignals) validates and preserves signals,
    //    and clearChallengeCache: true is forwarded to the daemon client
    mode = 'updated';
    const updatedNav = await target.browserNavigate({
      action: 'goto',
      url: 'https://wall.example.com',
    });
    const updatedSnap = await target.browserSnapshot({
      threadId: 't-1',
      tabId: 'tab-1',
      clearChallengeCache: true,
    });
    const updatedAct = await target.browserAct({ action: 'click', ref: 'e1' });
    const expectedSignals = {
      httpStatus: 403,
      wafHeaders: ['cf-mitigated:challenge', 'server:cloudflare'],
      challengeFrames: ['cloudflare_turnstile'],
      domMarkers: ['cf_challenge_running'],
    };
    expect(updatedNav.challengeSignals).toEqual(expectedSignals);
    expect(updatedSnap.challengeSignals).toEqual(expectedSignals);
    expect(updatedAct.challengeSignals).toEqual(expectedSignals);
    expect(received.find((r) => r.method === 'browser_snapshot' && r.args.clearChallengeCache === true)).toBeDefined();

    // 3) Non-allowlisted signal tokens from a rogue daemon are rejected by schema validation
    mode = 'invalid';
    await expect(
      target.browserNavigate({ action: 'goto', url: 'https://wall.example.com' }),
    ).rejects.toMatchObject({ code: 'EXECUTION_ERROR' });
  });
});
