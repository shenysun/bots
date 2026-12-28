import {
  MachineBrowserActResultSchema,
  MachineBrowserNavigateResultSchema,
  MachineBrowserScreenshotResultSchema,
  MachineBrowserSnapshotResultSchema,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import { createE2eSandboxDriver } from '../kit/server-launcher.js';

async function runBrowserClient(
  instance: Awaited<
    ReturnType<ReturnType<typeof createE2eSandboxDriver>['createSandbox']>
  >,
  method: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const payload = Buffer.from(JSON.stringify({ method, args }), 'utf8').toString(
    'base64',
  );
  const res = await instance.runCommand(
    `node /opt/bots-browser/browser-client.mjs '${payload}'`,
    { cwd: '/home/user/workspace', timeoutMs: 5_000 },
  );
  expect(res.exitCode).toBe(0);
  const parsed = JSON.parse(res.stdout) as { ok: boolean; result: unknown };
  expect(parsed.ok).toBe(true);
  return parsed.result;
}

describe('createE2eSandboxDriver', () => {
  it('returns valid schema payloads and transitions synthetic bot-wall tabs on clearChallengeCache snapshot', async () => {
    const driver = createE2eSandboxDriver();
    const sandboxA = await driver.createSandbox();
    const sandboxB = await driver.createSandbox();

    // Default tab behavior remains https://example.com/login for existing handoff tests.
    const defaultSnap = MachineBrowserSnapshotResultSchema.parse(
      await runBrowserClient(sandboxA, 'browser_snapshot'),
    );
    expect(defaultSnap.url).toBe('https://example.com/login');
    expect(defaultSnap.challengeSignals).toBeUndefined();

    // Navigating to synthetic Cloudflare bot-wall returns valid navigate schema + Tier-1 challengeSignals.
    const cfWall = MachineBrowserNavigateResultSchema.parse(
      await runBrowserClient(sandboxA, 'browser_navigate', {
        action: 'goto',
        url: 'https://challenge.e2e.test/cf-wall?step=e2e-check',
      }),
    );
    expect(cfWall.url).toBe('https://challenge.e2e.test/cf-wall?step=e2e-check');
    expect(cfWall.activeTabId).toBe('e2e-tab-1');
    expect(cfWall.tabs).toHaveLength(1);
    expect(cfWall.challengeSignals).toEqual({
      httpStatus: 403,
      wafHeaders: ['cf-mitigated:challenge'],
    });

    // Separate sandbox remains isolated.
    const otherSandboxSnap = MachineBrowserSnapshotResultSchema.parse(
      await runBrowserClient(sandboxB, 'browser_snapshot'),
    );
    expect(otherSandboxSnap.url).toBe('https://example.com/login');
    expect(otherSandboxSnap.challengeSignals).toBeUndefined();

    // Snapshot without clearChallengeCache keeps the blocked state.
    const blockedSnap = MachineBrowserSnapshotResultSchema.parse(
      await runBrowserClient(sandboxA, 'browser_snapshot', {
        tabId: cfWall.activeTabId,
      }),
    );
    expect(blockedSnap.url).toBe(
      'https://challenge.e2e.test/cf-wall?step=e2e-check',
    );
    expect(blockedSnap.challengeSignals).toEqual({
      httpStatus: 403,
      wafHeaders: ['cf-mitigated:challenge'],
    });

    // Fallback screenshot uses current tab metadata and valid JPEG schema.
    const screenshot = MachineBrowserScreenshotResultSchema.parse(
      await runBrowserClient(sandboxA, 'browser_screenshot', {
        tabId: cfWall.activeTabId,
      }),
    );
    expect(screenshot.url).toBe(
      'https://challenge.e2e.test/cf-wall?step=e2e-check',
    );
    expect(screenshot.mimeType).toBe('image/jpeg');

    // Non-page-loading browser_navigate actions omit challengeSignals even while blocked.
    for (const navArgs of [
      { action: 'list_tabs' },
      { action: 'switch_tab', tabId: cfWall.activeTabId },
      { action: 'close_tab', tabId: cfWall.activeTabId },
      { action: 'new_tab' },
    ]) {
      const nonLoadingNav = MachineBrowserNavigateResultSchema.parse(
        await runBrowserClient(sandboxA, 'browser_navigate', navArgs),
      );
      expect(nonLoadingNav.challengeSignals).toBeUndefined();
    }

    // Passive browser_act actions (hover, scroll) omit challengeSignals while interactive actions keep them.
    for (const actArgs of [
      { action: 'hover', ref: 'e1', tabId: cfWall.activeTabId },
      { action: 'scroll', direction: 'down', tabId: cfWall.activeTabId },
    ]) {
      const passiveAct = MachineBrowserActResultSchema.parse(
        await runBrowserClient(sandboxA, 'browser_act', actArgs),
      );
      expect(passiveAct.challengeSignals).toBeUndefined();
    }
    const blockedClick = MachineBrowserActResultSchema.parse(
      await runBrowserClient(sandboxA, 'browser_act', {
        action: 'click',
        ref: 'e1',
        tabId: cfWall.activeTabId,
      }),
    );
    expect(blockedClick.challengeSignals).toEqual({
      httpStatus: 403,
      wafHeaders: ['cf-mitigated:challenge'],
    });

    // Post-handoff browser_snapshot with clearChallengeCache: true transitions to unblocked dashboard.
    const unblockedSnap = MachineBrowserSnapshotResultSchema.parse(
      await runBrowserClient(sandboxA, 'browser_snapshot', {
        tabId: cfWall.activeTabId,
        clearChallengeCache: true,
      }),
    );
    expect(unblockedSnap.url).toBe('https://challenge.e2e.test/dashboard');
    expect(unblockedSnap.title).toBe('E2E Dashboard');
    expect(unblockedSnap.challengeSignals).toBeUndefined();

    // browser_act returns a valid MachineBrowserActResultSchema payload.
    const acted = MachineBrowserActResultSchema.parse(
      await runBrowserClient(sandboxA, 'browser_act', {
        action: 'click',
        ref: 'e1',
        tabId: cfWall.activeTabId,
      }),
    );
    expect(acted.action).toBe('click');
    expect(acted.url).toBe('https://challenge.e2e.test/dashboard');
    expect(acted.challengeSignals).toBeUndefined();

    // Navigating to deny-wall returns Tier-1 challengeSignals again.
    const denyWall = MachineBrowserNavigateResultSchema.parse(
      await runBrowserClient(sandboxA, 'browser_navigate', {
        action: 'goto',
        url: 'https://challenge.e2e.test/deny-wall',
      }),
    );
    expect(denyWall.url).toBe('https://challenge.e2e.test/deny-wall');
    expect(denyWall.challengeSignals).toEqual({
      httpStatus: 403,
      wafHeaders: ['cf-mitigated:challenge'],
    });
  });

  it('expands $VAR, ${VAR}, and ${#VAR} from options.envs for non-browser shell commands while keeping unmatched commands unchanged', async () => {
    const driver = createE2eSandboxDriver();
    const sandbox = await driver.createSandbox();

    const plain = await sandbox.runCommand('echo slash-cloud-ok', {
      cwd: '/home/user/workspace',
      timeoutMs: 5_000,
    });
    expect(plain).toEqual({
      exitCode: 0,
      stdout: 'executed:echo slash-cloud-ok\n',
      stderr: '',
    });

    const expanded = await sandbox.runCommand(
      'echo "a=$DEMO_API_TOKEN b=${DEMO_API_TOKEN} len=${#DEMO_API_TOKEN} miss=$OTHER_VAR"',
      {
        cwd: '/home/user/workspace',
        timeoutMs: 5_000,
        envs: { DEMO_API_TOKEN: 'sec_test_alpha_v1_1234' },
      },
    );
    expect(expanded).toEqual({
      exitCode: 0,
      stdout:
        'executed:echo "a=sec_test_alpha_v1_1234 b=sec_test_alpha_v1_1234 len=22 miss=$OTHER_VAR"\n',
      stderr: '',
    });
  });
});
