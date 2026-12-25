/**
 * Real Electron E2E test for the production Quick Capture flow (Spec #74 / Ticket #89).
 *
 * Covered here (automated, real built Electron app):
 * - Startup invariant: `firstWindow()` is the main window (never the `#quick-capture` overlay).
 * - Lazy creation: Quick Capture window is not created on startup and is summoned through the
 *   production tray context menu item (`quick-capture`).
 * - End-to-end send: authenticates via the main window, summons Quick Capture, sends a text
 *   message to the default Bot, waits for ACK-driven hide, verifies the main window stays on
 *   its original target, and confirms the sent message appears in the main window.
 *
 * UNVERIFIED in headless CI (requires manual verification on target OSes):
 * - OS-level global shortcut registration & conflict handling (`CommandOrControl+Shift+Space`)
 *   across macOS, Windows, and Linux (Wayland/X11) desktop environments.
 * - Interactive macOS Screen Recording permission prompt and recovery flow when triggering
 *   screen capture from the Quick Capture overlay.
 *
 * Manual verification checklist:
 * 1. macOS / Windows / Linux: launch Desktop, press `Cmd+Shift+Space` / `Ctrl+Shift+Space`
 *    from another app, verify Quick Capture appears centered on the cursor display and toggles
 *    off when pressed again.
 * 2. macOS (fresh Screen Recording permission): click the "截图" button in Quick Capture,
 *    verify the system prompt appears, deny once and verify inline error messaging, then grant
 *    permission in System Settings and confirm screen capture attaches an image preview.
 */
import { expect, test } from '../../fixtures/desktop.js';
import { registerEmailAccount } from '../../kit/auth-helpers.js';

interface TrayMenuLike {
  getMenuItemById(id: string): { click(): void } | null;
}

test.describe('Desktop Quick Capture', () => {
  test('never opens on startup, summons via tray menu, sends to default Bot, hides after ACK, and updates main window', async ({
    desktop,
    registerSecret,
  }) => {
    const mainWin = desktop.window;

    // 1. Startup invariant: firstWindow() is the main window, never Quick Capture.
    expect(mainWin.url()).not.toContain('#quick-capture');
    const startupWindowUrls = await desktop.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((win) => win.webContents.getURL()),
    );
    expect(startupWindowUrls).toHaveLength(1);
    expect(startupWindowUrls[0]).not.toContain('#quick-capture');

    // 2. Authenticate in the main window.
    const { suffix } = await registerEmailAccount(mainWin, {
      prefix: 'quick-capture',
      displayName: 'Quick Capture User',
      registerSecret,
      navigate: false,
      timeout: 15_000,
    });

    const initialMainUrl = mainWin.url();
    const initialHeaderText = await mainWin
      .locator('header')
      .first()
      .textContent();

    // 3. Summon Quick Capture through the production tray menu path.
    const qcWindowPromise = desktop.app.waitForEvent('window');
    const menuItemClicked = await desktop.app.evaluate(() => {
      const menu = (globalThis as { __botsTrayMenu?: TrayMenuLike })
        .__botsTrayMenu;
      const item = menu?.getMenuItemById('quick-capture');
      if (!item) {
        return false;
      }
      item.click();
      return true;
    });
    expect(menuItemClicked).toBe(true);

    const qcWin = await qcWindowPromise;
    await qcWin.waitForLoadState('domcontentloaded');
    expect(qcWin.url()).toContain('#quick-capture');

    // 4. Verify Quick Capture inherits the authenticated session and is connected.
    await expect(qcWin.getByTestId('quick-capture-overlay')).toBeVisible({
      timeout: 15_000,
    });
    const qcInput = qcWin.getByTestId('qc-input');
    await expect(qcInput).toBeVisible({ timeout: 15_000 });
    const sendBtn = qcWin.getByTestId('qc-send-btn');

    const messageText = `Quick Capture E2E message ${suffix}`;
    await qcInput.fill(messageText);
    await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
    await sendBtn.click();

    // 5. After server ACK, Quick Capture hides itself.
    await expect
      .poll(
        () =>
          desktop.app.evaluate(({ BrowserWindow }) => {
            const qc = BrowserWindow.getAllWindows().find((win) =>
              win.webContents.getURL().includes('#quick-capture'),
            );
            return qc ? qc.isVisible() : false;
          }),
        { timeout: 15_000 },
      )
      .toBe(false);

    // 6. Main window stays on its original target and displays the new message.
    expect(mainWin.url()).toBe(initialMainUrl);
    await expect(mainWin.locator('header').first()).toHaveText(
      initialHeaderText ?? '',
    );
    await expect(
      mainWin
        .getByTestId('user-message')
        .getByText(messageText, { exact: true }),
    ).toBeVisible({
      timeout: 15_000,
    });
  });
});
