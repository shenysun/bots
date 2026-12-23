import { expect, test } from '../../fixtures/desktop.js';
import { registerEmailAccount } from '../../kit/auth-helpers.js';

test.describe('Desktop Electron smoke @smoke', () => {
  test('boots isolated Electron renderer, authenticates, and registers online Desktop Host via Machine Bridge @smoke', async ({
    desktop,
    registerSecret,
  }) => {
    const win = desktop.window;

    // Electron renderer loads dist/renderer/index.html and talks to the E2E server.
    await registerEmailAccount(win, {
      prefix: 'desktop-smoke',
      displayName: 'Desktop Smoke User',
      registerSecret,
      navigate: false,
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
