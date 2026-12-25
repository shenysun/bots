import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../../fixtures/desktop.js';
import { registerEmailAccount } from '../../kit/auth-helpers.js';
import {
  launchDesktopApp,
  type LaunchedDesktopApp,
} from '../../kit/desktop-launcher.js';

interface TrayMenuItemLike {
  readonly label: string;
}

interface TrayMenuLike {
  getMenuItemById(id: string): TrayMenuItemLike | null;
}

interface TrayMenuSnapshot {
  readonly statusLabel: string | null;
  readonly hasRemoteUseItem: boolean;
}

async function readTrayMenuSnapshot(
  desktop: LaunchedDesktopApp,
): Promise<TrayMenuSnapshot> {
  return desktop.app.evaluate(() => {
    const menu = (globalThis as { __botsTrayMenu?: TrayMenuLike })
      .__botsTrayMenu;
    const statusItem = menu?.getMenuItemById('status') ?? null;
    const remoteUseItem = menu?.getMenuItemById('remote-use') ?? null;
    return {
      statusLabel: statusItem ? statusItem.label : null,
      hasRemoteUseItem: remoteUseItem !== null,
    };
  });
}

async function openSettingsDrawer(page: Page): Promise<Locator> {
  await page
    .getByTestId('desktop-sidebar')
    .getByTestId('open-settings-drawer-btn')
    .click();
  const drawer = page.getByTestId('account-settings-drawer');
  await expect(drawer).toBeVisible();
  return drawer;
}

test.describe('Desktop Remote-Only Mode', () => {
  test('supports Remote-Only sign-in, cloud chat, live mode switching with tray updates, and restart persistence', async ({
    e2eConfig,
    registerSecret,
  }) => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'bots-e2e-remote-only-'));
    let activeDesktop: LaunchedDesktopApp | null = null;

    try {
      // 1. Remote-Only sign-in: opt in before registering and confirm cloud chat works without Machine Bridge.
      activeDesktop = await launchDesktopApp(e2eConfig, { userDataDir });
      const firstWin = activeDesktop.window;

      const authRemoteOnlyCard = firstWin.getByTestId('auth-remote-only-card');
      const authRemoteOnlyToggle = firstWin.getByTestId(
        'auth-remote-only-toggle',
      );
      await expect(authRemoteOnlyCard).toBeVisible({ timeout: 15_000 });
      await expect(authRemoteOnlyToggle).toHaveAttribute(
        'aria-checked',
        'false',
      );

      await authRemoteOnlyToggle.click();
      await expect(authRemoteOnlyToggle).toHaveAttribute(
        'aria-checked',
        'true',
      );
      await expect
        .poll(() => readTrayMenuSnapshot(activeDesktop!), { timeout: 15_000 })
        .toEqual({
          statusLabel: 'Bots Desktop — Remote-Only',
          hasRemoteUseItem: false,
        });

      const { suffix, email } = await registerEmailAccount(firstWin, {
        prefix: 'remote-only',
        displayName: 'Remote Only User',
        registerSecret,
        navigate: false,
        timeout: 15_000,
      });

      const drawer = await openSettingsDrawer(firstWin);
      await expect(drawer.getByTestId('settings-host-mode-card')).toBeVisible();
      await expect(
        drawer.getByTestId('settings-host-mode-badge'),
      ).toContainText('仅远程模式');
      await expect(
        drawer.getByTestId('settings-host-mode-toggle'),
      ).toHaveAttribute('aria-checked', 'true');
      await expect(
        drawer.getByTestId('settings-host-mode-offline-note'),
      ).toBeVisible();
      await expect(
        drawer.getByTestId('profile-drawer-machines-empty'),
      ).toBeVisible();
      await expect(
        drawer.locator('[data-testid^="machine-card-"]'),
      ).toHaveCount(0);

      await firstWin.getByTestId('close-settings-drawer-btn').click();
      await expect(drawer).toBeHidden();

      const cloudPrompt = `Remote-only cloud turn ${suffix}`;
      await firstWin.getByTestId('chat-input').fill(cloudPrompt);
      await firstWin.getByTestId('chat-send-btn').click();
      await expect(
        firstWin
          .getByTestId('assistant-message-text')
          .filter({ hasText: `Scripted reply to: ${cloudPrompt}` }),
      ).toBeVisible({ timeout: 15_000 });

      // 2. Live switch to desktop_host: machine registers and appears online.
      const liveDrawer = await openSettingsDrawer(firstWin);
      await expect(
        liveDrawer.getByTestId('profile-drawer-machines-empty'),
      ).toBeVisible();

      const settingsToggle = liveDrawer.getByTestId('settings-host-mode-toggle');
      const settingsBadge = liveDrawer.getByTestId('settings-host-mode-badge');
      await settingsToggle.click();

      await expect(settingsToggle).toHaveAttribute('aria-checked', 'false');
      await expect(settingsBadge).toContainText('桌面宿主');

      const machineCard = liveDrawer
        .locator('[data-testid^="machine-card-"]')
        .first();
      await expect(machineCard).toBeVisible({ timeout: 15_000 });
      await expect(machineCard).toContainText('在线', { timeout: 15_000 });
      await expect
        .poll(() => readTrayMenuSnapshot(activeDesktop!), { timeout: 15_000 })
        .toEqual({
          statusLabel: 'Bots Desktop — Connected',
          hasRemoteUseItem: true,
        });

      // 3. Live switch back to remote_only: session stays active, machine transitions to offline, tray updates.
      await settingsToggle.click();

      await expect(settingsToggle).toHaveAttribute('aria-checked', 'true');
      await expect(settingsBadge).toContainText('仅远程模式');
      await expect(
        liveDrawer.getByTestId('settings-drawer-account'),
      ).toContainText(email);
      await expect(firstWin.getByTestId('chat-input')).toBeVisible();
      await expect(machineCard).toContainText('离线', { timeout: 15_000 });
      await expect
        .poll(() => readTrayMenuSnapshot(activeDesktop!), { timeout: 15_000 })
        .toEqual({
          statusLabel: 'Bots Desktop — Remote-Only',
          hasRemoteUseItem: false,
        });

      // 4. Restart persistence: preserve userDataDir across relaunch and confirm remote_only stays active.
      await activeDesktop.close({ preserveUserDataDir: true });
      activeDesktop = null;

      activeDesktop = await launchDesktopApp(e2eConfig, { userDataDir });
      const restartedWin = activeDesktop.window;

      await expect(restartedWin.getByTestId('chat-input')).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        restartedWin.getByTestId('auth-remote-only-card'),
      ).toHaveCount(0);

      const restartedDrawer = await openSettingsDrawer(restartedWin);
      await expect(
        restartedDrawer.getByTestId('settings-drawer-account'),
      ).toContainText(email);
      await expect(
        restartedDrawer.getByTestId('settings-drawer-account'),
      ).toContainText('已连接', { timeout: 15_000 });
      await expect(
        restartedDrawer.getByTestId('settings-host-mode-badge'),
      ).toContainText('仅远程模式');
      await expect(
        restartedDrawer.getByTestId('settings-host-mode-toggle'),
      ).toHaveAttribute('aria-checked', 'true');

      const restartedMachineCard = restartedDrawer
        .locator('[data-testid^="machine-card-"]')
        .first();
      await expect(restartedMachineCard).toBeVisible({ timeout: 15_000 });
      await expect(restartedMachineCard).toContainText('离线');
      await expect
        .poll(() => readTrayMenuSnapshot(activeDesktop!), { timeout: 15_000 })
        .toEqual({
          statusLabel: 'Bots Desktop — Remote-Only',
          hasRemoteUseItem: false,
        });
    } finally {
      if (activeDesktop) {
        await activeDesktop.close({ preserveUserDataDir: true });
        activeDesktop = null;
      }
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
