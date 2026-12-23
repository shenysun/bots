import { randomBytes } from 'node:crypto';
import { expect, test } from '../fixtures/web.js';

test.describe('Web Artifact preview and Space pinning', () => {
  test('creates an HTML Artifact, renders opaque-origin sandboxed split preview, and pins/unpins as a sidebar Space', async ({
    page,
    registerSecret,
  }) => {
    const suffix = randomBytes(4).toString('hex');
    const email = `artifact-${suffix}@example.com`;
    const password = `ArtifactPass-${suffix}-2468!`;
    registerSecret(password);

    await page.goto('/');
    await page.getByTestId('mode-register-btn').click();
    await page.getByTestId('display-name-input').fill('Artifact Verifier');
    await page.getByTestId('email-input').fill(email);
    await page.getByTestId('password-input').fill(password);
    await page.getByTestId('auth-submit-btn').click();

    const chatInput = page.getByTestId('chat-input');
    await expect(chatInput).toBeVisible();

    const title = `Interactive Counter ${suffix}`;
    const html = [
      '<!doctype html><html><body>',
      `<h1 data-e2e-artifact="true">${title}</h1>`,
      '<p id="origin-status"></p>',
      '<button id="inc-btn" type="button">Count: 0</button>',
      '<script>',
      "document.getElementById('origin-status').textContent = 'origin:' + String(window.origin);",
      'let n = 0;',
      "const btn = document.getElementById('inc-btn');",
      "btn.addEventListener('click', () => { n += 1; btn.textContent = 'Count: ' + n; });",
      '</script>',
      '</body></html>',
    ].join('');

    await chatInput.fill(`[e2e:artifact] ${title} | ${html}`);
    await page.getByTestId('chat-send-btn').click();

    // 1. Inline Artifact card appears in the Thread message
    const inlineCard = page.locator('[data-artifact-card="true"]').first();
    await expect(inlineCard).toBeVisible();
    await expect(inlineCard).toContainText(title);
    await expect(inlineCard).toContainText('HTML');
    await expect(inlineCard).toContainText('v1');

    // 2. Split-screen preview panel auto-opens on desktop viewport
    const previewPanel = page.getByTestId('artifact-preview-panel');
    await expect(previewPanel).toBeVisible();
    await expect(previewPanel).toHaveAttribute('data-mode', 'split');
    await expect(page.getByTestId('artifact-preview-title')).toHaveText(title);
    await expect(page.getByTestId('artifact-preview-kind')).toHaveText('HTML');

    // 3. Opaque-origin sandboxed iframe renders interactive HTML safely
    const iframe = page.getByTestId('artifact-html-iframe');
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');

    const frame = page.frameLocator('[data-testid="artifact-html-iframe"]');
    await expect(frame.locator('h1[data-e2e-artifact="true"]')).toHaveText(title);
    await expect(frame.locator('#origin-status')).toHaveText('origin:null');
    await expect(frame.locator('#inc-btn')).toHaveText('Count: 0');
    await frame.locator('#inc-btn').click();
    await expect(frame.locator('#inc-btn')).toHaveText('Count: 1');

    // 4. Preview <-> Source toggle works cleanly
    await page.getByTestId('artifact-mode-source-btn').click();
    await expect(page.getByTestId('artifact-source-view')).toContainText(title);
    await page.getByTestId('artifact-mode-preview-btn').click();
    await expect(iframe).toBeVisible();

    // 5. Pin Artifact as a sidebar Space
    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const pinBtn = page.getByTestId('artifact-pin-btn');
    await expect(pinBtn).toHaveAttribute('aria-pressed', 'false');
    await pinBtn.click();
    await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');

    const spacesSection = desktopSidebar.getByTestId('sidebar-spaces-section');
    await expect(spacesSection).toBeVisible();
    const spaceItem = spacesSection
      .getByTestId('sidebar-space-item')
      .filter({ hasText: title });
    await expect(spaceItem).toBeVisible();

    // 6. Open pinned Space in full-screen mode and verify persistence across reload
    await spaceItem.click();
    await expect(previewPanel).toHaveAttribute('data-mode', 'full');
    await expect(frame.locator('h1[data-e2e-artifact="true"]')).toHaveText(title);

    await page.reload();
    await expect(spacesSection).toBeVisible();
    await expect(spaceItem).toBeVisible();

    // 7. Re-open pinned Space after reload and unpin it from sidebar Spaces
    await spaceItem.click();
    await expect(previewPanel).toHaveAttribute('data-mode', 'full');
    await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');
    await pinBtn.click();
    await expect(spacesSection).toBeHidden();
    await expect(previewPanel).toBeHidden();

    // Re-opening from the inline Thread card confirms the Artifact is unpinned in split mode
    await inlineCard.click();
    await expect(previewPanel).toBeVisible();
    await expect(previewPanel).toHaveAttribute('data-mode', 'split');
    await expect(pinBtn).toHaveAttribute('aria-pressed', 'false');
  });
});
