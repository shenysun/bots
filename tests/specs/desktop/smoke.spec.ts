import { randomBytes } from 'node:crypto';
import { expect, test } from '../../fixtures/desktop.js';

test.describe('Desktop Electron smoke @smoke', () => {
  test('boots isolated Electron renderer, authenticates, and registers online Desktop Host via Machine Bridge @smoke', async ({
    desktop,
    registerSecret,
  }) => {
    const win = desktop.window;
    const suffix = randomBytes(4).toString('hex');
    const email = `desktop-smoke-${suffix}@example.com`;
    const password = `DesktopSmoke-${suffix}-7410!`;
    registerSecret(password);

    // Electron renderer loads dist/renderer/index.html and talks to the E2E server.
    await expect(win.getByTestId('mode-register-btn')).toBeVisible({
      timeout: 15_000,
    });
    await win.getByTestId('mode-register-btn').click();

    await win.getByTestId('display-name-input').fill('Desktop Smoke User');
    await win.getByTestId('email-input').fill(email);
    await win.getByTestId('password-input').fill(password);
    await win.getByTestId('auth-submit-btn').click();

    await expect(win.getByTestId('chat-input')).toBeVisible({
      timeout: 15_000,
    });

    // Open Account & Device Settings and verify live Machine Bridge registration.
    await win
      .getByTestId('desktop-sidebar')
      .getByTestId('open-settings-drawer-btn')
      .click();
    const drawer = win.getByTestId('account-settings-drawer');
    await expect(drawer).toBeVisible();

    const machineCard = drawer
      .locator('[data-testid^="machine-card-"]')
      .first();
    await expect(machineCard).toBeVisible({ timeout: 15_000 });
    await expect(machineCard).toContainText('在线');

    const remoteUseToggle = machineCard.locator(
      '[data-testid^="machine-remote-use-toggle-"]',
    );
    await expect(remoteUseToggle).toBeVisible();
  });
});
