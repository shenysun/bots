import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from '../../fixtures/desktop.js';
import { registerEmailAccount } from '../../kit/auth-helpers.js';
import {
  FIXTURE_PASSCODE,
  FIXTURE_STORAGE_VALUE,
  FIXTURE_USERNAME,
  startBrowserFixtureServer,
  type BrowserFixtureServer,
} from '../../kit/browser-fixture-server.js';
import {
  launchDesktopApp,
  type LaunchedDesktopApp,
} from '../../kit/desktop-launcher.js';

interface DirSnapshotEntry {
  readonly path: string;
  readonly kind: 'file' | 'dir' | 'symlink';
  readonly size: number;
  readonly mtimeMs: number;
}

function snapshotDirectoryTree(rootDir: string): DirSnapshotEntry[] | null {
  if (!existsSync(rootDir)) {
    return null;
  }

  const entries: DirSnapshotEntry[] = [];
  const walk = (currentDir: string, relPrefix: string): void => {
    const names = readdirSync(currentDir).sort();
    for (const name of names) {
      const fullPath = join(currentDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const stat = lstatSync(fullPath);
      const kind = stat.isSymbolicLink()
        ? 'symlink'
        : stat.isDirectory()
          ? 'dir'
          : 'file';
      entries.push({
        path: relPath,
        kind,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
      if (kind === 'dir') {
        walk(fullPath, relPath);
      }
    }
  };

  walk(rootDir, '');
  return entries;
}

async function ensureDesktopHostOnlineAndAuthorized(
  webPage: Page,
): Promise<void> {
  await webPage
    .getByTestId('desktop-sidebar')
    .getByTestId('open-settings-drawer-btn')
    .click();
  const settingsDrawer = webPage.getByTestId('account-settings-drawer');
  await expect(settingsDrawer).toBeVisible();

  const machineCard = settingsDrawer
    .locator('[data-testid^="machine-card-"]')
    .first();
  await expect(machineCard).toBeVisible({ timeout: 20_000 });
  await expect(machineCard).toContainText('在线', { timeout: 20_000 });

  const remoteUseToggle = machineCard.locator(
    '[data-testid^="machine-remote-use-toggle-"]',
  );
  await expect(remoteUseToggle).toBeVisible();
  if ((await remoteUseToggle.getAttribute('aria-checked')) !== 'true') {
    await remoteUseToggle.click();
  }
  await expect(remoteUseToggle).toHaveAttribute('aria-checked', 'true');

  await webPage.getByTestId('close-settings-drawer-btn').click();
  await expect(settingsDrawer).toBeHidden();
}

async function sendAndAwaitReply(
  page: Page,
  prompt: string,
  expectedAssistantCount: number,
  timeout = 30_000,
): Promise<string> {
  const assistantMessages = page.getByTestId('assistant-message');
  await page.getByTestId('chat-input').fill(prompt);
  await page.getByTestId('chat-send-btn').click();
  await expect(assistantMessages).toHaveCount(expectedAssistantCount, {
    timeout,
  });
  await expect(page.getByTestId('streaming-turn')).toBeHidden({ timeout });
  return (
    (await assistantMessages
      .nth(expectedAssistantCount - 1)
      .getByTestId('assistant-message-text')
      .textContent()) ?? ''
  ).trim();
}

function extractAriaRef(
  snapshotReply: string,
  label: string,
): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`"${escaped}"[^\\n]*\\[ref=(e\\d+)\\]`);
  const match = pattern.exec(snapshotReply);
  expect(
    match?.[1],
    `Expected ARIA ref for "${label}" in browser snapshot reply:\n${snapshotReply}`,
  ).toBeTruthy();
  return match![1]!;
}

test.describe('Desktop Browser Profile Automation (G3 / S8)', () => {
  test('verifies lazy profile creation, read-only tools, browser_action approval & session exemption, isolation, and restart persistence', async ({
    e2eConfig,
    webPage,
    registerSecret,
  }) => {
    test.setTimeout(120_000);

    const userDataDir = mkdtempSync(join(tmpdir(), 'bots-e2e-browser-profile-'));
    const isolatedBrowserProfileDir = join(userDataDir, 'browser-profile');
    const personalBrowserProfileDir = join(homedir(), '.bots', 'browser-profile');

    let fixtureServer: BrowserFixtureServer | null = null;
    let activeDesktop: LaunchedDesktopApp | null = null;

    try {
      fixtureServer = await startBrowserFixtureServer();

      // 1. Launch Electron with disposable userDataDir, register on Desktop, sign in on Web, authorize Desktop Host.
      activeDesktop = await launchDesktopApp(e2eConfig, { userDataDir });
      const firstWin = activeDesktop.window;

      const { email, password } = await registerEmailAccount(firstWin, {
        prefix: 'browser-profile',
        displayName: 'Browser Profile Tester',
        registerSecret,
        navigate: false,
        timeout: 15_000,
      });

      await webPage.goto('/');
      await webPage.getByTestId('mode-login-btn').click();
      await webPage.getByTestId('email-input').fill(email);
      await webPage.getByTestId('password-input').fill(password);
      await webPage.getByTestId('auth-submit-btn').click();
      await expect(webPage.getByTestId('chat-input')).toBeVisible({
        timeout: 15_000,
      });

      await ensureDesktopHostOnlineAndAuthorized(webPage);

      // Browser Profile must be created lazily on first browser tool call, not at startup.
      expect(existsSync(isolatedBrowserProfileDir)).toBe(false);
      const personalProfileBefore = snapshotDirectoryTree(
        personalBrowserProfileDir,
      );

      let assistantCount = 0;
      const webApprovalCard = webPage.getByTestId('execution-approval-card');
      const firstDesktopApprovalCard = firstWin.getByTestId(
        'execution-approval-card',
      );

      // 2. Read-only browser tools (navigate -> redirect to /login, snapshot, screenshot) require zero approvals.
      const navReply = await sendAndAwaitReply(
        webPage,
        `[e2e:browser-navigate] ${fixtureServer.url}/dashboard`,
        ++assistantCount,
        40_000,
      );
      await expect(webApprovalCard).toHaveCount(0);
      await expect(firstDesktopApprovalCard).toHaveCount(0);
      expect(navReply).toContain(`Browser navigated: ${fixtureServer.url}/login`);
      expect(navReply).toContain('title=Fixture Sign In');
      expect(existsSync(isolatedBrowserProfileDir)).toBe(true);

      const loginSnapshotReply = await sendAndAwaitReply(
        webPage,
        '[e2e:browser-snapshot]',
        ++assistantCount,
      );
      await expect(webApprovalCard).toHaveCount(0);
      await expect(firstDesktopApprovalCard).toHaveCount(0);
      expect(loginSnapshotReply).toContain(`${fixtureServer.url}/login`);
      expect(loginSnapshotReply).toContain('title=Fixture Sign In');
      expect(loginSnapshotReply).toContain('truncated=false');

      const usernameRef = extractAriaRef(loginSnapshotReply, 'Username');
      const passcodeRef = extractAriaRef(loginSnapshotReply, 'Passcode');
      const signInRef = extractAriaRef(loginSnapshotReply, 'Sign In');

      const screenshotReply = await sendAndAwaitReply(
        webPage,
        '[e2e:browser-screenshot]',
        ++assistantCount,
      );
      await expect(webApprovalCard).toHaveCount(0);
      await expect(firstDesktopApprovalCard).toHaveCount(0);
      const screenshotMatch =
        /Browser screenshot: (\d+)x(\d+) image\/jpeg images=1/.exec(
          screenshotReply,
        );
      expect(
        screenshotMatch,
        `Unexpected screenshot reply: ${screenshotReply}`,
      ).toBeTruthy();
      expect(Number(screenshotMatch![1])).toBeGreaterThan(0);
      expect(Number(screenshotMatch![2])).toBeGreaterThan(0);

      // 3. With no intervening snapshot, trigger browser_act fill and deny on Web.
      await webPage
        .getByTestId('chat-input')
        .fill(`[e2e:browser-act] fill | ${usernameRef} | ${FIXTURE_USERNAME}`);
      await webPage.getByTestId('chat-send-btn').click();

      await expect(webApprovalCard).toBeVisible({ timeout: 15_000 });
      await expect(webApprovalCard).toContainText('浏览器操作');
      await expect(firstDesktopApprovalCard).toBeVisible({ timeout: 15_000 });
      await expect(firstDesktopApprovalCard).toContainText('浏览器操作');

      await webApprovalCard.getByTestId('approval-deny').click();

      await expect(webApprovalCard).toBeHidden({ timeout: 15_000 });
      await expect(firstDesktopApprovalCard).toBeHidden({ timeout: 15_000 });

      const deniedMessages = webPage.getByTestId('assistant-message');
      await expect(deniedMessages).toHaveCount(++assistantCount, {
        timeout: 15_000,
      });
      await expect(webPage.getByTestId('streaming-turn')).toBeHidden({
        timeout: 15_000,
      });
      const deniedReply = (
        (await deniedMessages
          .nth(assistantCount - 1)
          .getByTestId('assistant-message-text')
          .textContent()) ?? ''
      ).trim();
      expect(deniedReply).toContain('Browser act failed (APPROVAL_DENIED)');

      // 4. Retry fill in the same Thread, approve allow_for_session on Desktop, then finish login with zero extra approvals.
      await webPage
        .getByTestId('chat-input')
        .fill(`[e2e:browser-act] fill | ${usernameRef} | ${FIXTURE_USERNAME}`);
      await webPage.getByTestId('chat-send-btn').click();

      await expect(webApprovalCard).toBeVisible({ timeout: 15_000 });
      await expect(webApprovalCard).toContainText('浏览器操作');
      await expect(firstDesktopApprovalCard).toBeVisible({ timeout: 15_000 });
      await expect(firstDesktopApprovalCard).toContainText('浏览器操作');

      await firstDesktopApprovalCard
        .getByTestId('approval-allow-session')
        .click();

      await expect(webApprovalCard).toBeHidden({ timeout: 15_000 });
      await expect(firstDesktopApprovalCard).toBeHidden({ timeout: 15_000 });

      const approvedMessages = webPage.getByTestId('assistant-message');
      await expect(approvedMessages).toHaveCount(++assistantCount, {
        timeout: 15_000,
      });
      await expect(webPage.getByTestId('streaming-turn')).toBeHidden({
        timeout: 15_000,
      });
      const usernameFillReply = (
        (await approvedMessages
          .nth(assistantCount - 1)
          .getByTestId('assistant-message-text')
          .textContent()) ?? ''
      ).trim();
      expect(usernameFillReply).toContain(
        `Browser acted: fill on ${fixtureServer.url}/login`,
      );

      const passcodeFillReply = await sendAndAwaitReply(
        webPage,
        `[e2e:browser-act] fill | ${passcodeRef} | ${FIXTURE_PASSCODE}`,
        ++assistantCount,
      );
      await expect(webApprovalCard).toHaveCount(0);
      await expect(firstDesktopApprovalCard).toHaveCount(0);
      expect(passcodeFillReply).toContain('Browser acted: fill');

      const signInClickReply = await sendAndAwaitReply(
        webPage,
        `[e2e:browser-act] click | ${signInRef}`,
        ++assistantCount,
      );
      await expect(webApprovalCard).toHaveCount(0);
      await expect(firstDesktopApprovalCard).toHaveCount(0);
      expect(signInClickReply).toContain('Browser acted: click');

      // 5. Snapshot authenticated /dashboard and verify ~/.bots/browser-profile remained untouched.
      const dashboardSnapshotReply = await sendAndAwaitReply(
        webPage,
        '[e2e:browser-snapshot]',
        ++assistantCount,
      );
      await expect(webApprovalCard).toHaveCount(0);
      await expect(firstDesktopApprovalCard).toHaveCount(0);
      expect(dashboardSnapshotReply).toContain(`${fixtureServer.url}/dashboard`);
      expect(dashboardSnapshotReply).toContain('title=Fixture Dashboard');
      expect(dashboardSnapshotReply).toContain(FIXTURE_USERNAME);
      expect(dashboardSnapshotReply).toContain(FIXTURE_STORAGE_VALUE);

      const personalProfileAfter = snapshotDirectoryTree(
        personalBrowserProfileDir,
      );
      expect(personalProfileAfter).toEqual(personalProfileBefore);

      // 6. Full Electron restart preserving userDataDir: cookie + localStorage persist on the same fixture origin.
      await activeDesktop.close({ preserveUserDataDir: true });
      activeDesktop = null;

      activeDesktop = await launchDesktopApp(e2eConfig, { userDataDir });
      const restartedWin = activeDesktop.window;
      await expect(restartedWin.getByTestId('chat-input')).toBeVisible({
        timeout: 15_000,
      });

      await ensureDesktopHostOnlineAndAuthorized(webPage);

      const restartedDesktopApprovalCard = restartedWin.getByTestId(
        'execution-approval-card',
      );
      const postRestartNavReply = await sendAndAwaitReply(
        webPage,
        `[e2e:browser-navigate] ${fixtureServer.url}/dashboard`,
        ++assistantCount,
        40_000,
      );
      await expect(webApprovalCard).toHaveCount(0);
      await expect(restartedDesktopApprovalCard).toHaveCount(0);
      expect(postRestartNavReply).toContain(
        `Browser navigated: ${fixtureServer.url}/dashboard`,
      );
      expect(postRestartNavReply).toContain('title=Fixture Dashboard');

      const postRestartSnapshotReply = await sendAndAwaitReply(
        webPage,
        '[e2e:browser-snapshot]',
        ++assistantCount,
      );
      await expect(webApprovalCard).toHaveCount(0);
      await expect(restartedDesktopApprovalCard).toHaveCount(0);
      expect(postRestartSnapshotReply).toContain(
        `${fixtureServer.url}/dashboard`,
      );
      expect(postRestartSnapshotReply).toContain('title=Fixture Dashboard');
      expect(postRestartSnapshotReply).toContain(FIXTURE_USERNAME);
      expect(postRestartSnapshotReply).toContain(FIXTURE_STORAGE_VALUE);
    } finally {
      if (activeDesktop) {
        await activeDesktop.close({ preserveUserDataDir: true });
        activeDesktop = null;
      }
      if (fixtureServer) {
        await fixtureServer.close();
        fixtureServer = null;
      }
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
