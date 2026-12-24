import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

test.describe('Web Artifact capability share links', () => {
  test('creates a frozen read-only share link, hides subsequent edits, rotates (old URL 404), and revokes (404)', async ({
    page,
    browser,
    request,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'artifact-share',
      displayName: 'Artifact Share Verifier',
      registerSecret,
    });

    const chatInput = page.getByTestId('chat-input');
    const title = `Shared Stateful App ${suffix}`;
    const html = [
      '<!doctype html><html><body>',
      '<div id="status">booting</div>',
      '<div id="write-result">pending</div>',
      '<button id="save-btn" type="button">Save v1</button>',
      '<script>',
      'function render(snap) {',
      '  var s = (snap && snap.state) || {};',
      "  document.getElementById('status').textContent = (s.note || 'empty') + ':' + String((snap && snap.version) || 0) + ':' + window.botsState.mode;",
      '}',
      'window.botsState.ready().then(function(snap) {',
      '  render(snap);',
      "  if (window.botsState.mode === 'readonly') {",
      "    return window.botsState.patch({ note: 'tampered' }).then(",
      "      function() { document.getElementById('write-result').textContent = 'ALLOWED'; },",
      "      function() { document.getElementById('write-result').textContent = 'REJECTED'; }",
      '    );',
      '  }',
      '});',
      'window.botsState.subscribe(render);',
      "document.getElementById('save-btn').addEventListener('click', function() {",
      "  window.botsState.patch({ note: 'shared-v1' }).then(render);",
      '});',
      '</script>',
      '</body></html>',
    ].join('');

    await chatInput.fill(`[e2e:artifact] ${title} | ${html}`);
    await page.getByTestId('chat-send-btn').click();

    const previewPanel = page.getByTestId('artifact-preview-panel');
    await expect(previewPanel).toBeVisible();

    const ownerFrame = page.frameLocator('[data-testid="artifact-html-iframe"]');
    await expect(ownerFrame.locator('#status')).toHaveText('empty:0:interactive');

    // Pin so we can read artifactId from the sidebar item
    await page.getByTestId('artifact-pin-btn').click();
    const spaceItem = page
      .getByTestId('desktop-sidebar')
      .getByTestId('sidebar-space-item')
      .filter({ hasText: title });
    await expect(spaceItem).toBeVisible();
    const artifactId = await spaceItem.getAttribute('data-artifact-id');
    expect(artifactId).toBeTruthy();

    // Persist initial state before creating the frozen snapshot share link
    await ownerFrame.locator('#save-btn').click();
    await expect(ownerFrame.locator('#status')).toHaveText('shared-v1:1:interactive');

    // Open share dialog, confirm disclosure, and create link
    await page.getByTestId('artifact-share-btn').click();
    const shareDialog = page.getByTestId('artifact-share-dialog');
    await expect(shareDialog).toBeVisible();

    const createBtn = shareDialog.getByTestId('artifact-share-create-btn');
    await expect(createBtn).toBeDisabled();
    await shareDialog.getByTestId('artifact-share-confirm-checkbox').check();
    await expect(createBtn).toBeEnabled();
    await createBtn.click();

    const urlBox = shareDialog.getByTestId('artifact-share-url');
    await expect(urlBox).toBeVisible();
    const initialUrl = (await urlBox.textContent())?.trim() ?? '';
    expect(initialUrl).toContain('/api/shared/artifacts/shr_');
    await shareDialog.getByTestId('artifact-share-close-btn').click();
    await expect(shareDialog).toBeHidden();

    // Open share link in a fresh anonymous context (no cookies/session)
    const anonContext = await browser.newContext();
    try {
      const anonPage = await anonContext.newPage();
      await anonPage.goto(initialUrl);
      const anonFrame = anonPage.frameLocator('iframe');
      await expect(anonFrame.locator('#status')).toHaveText('shared-v1:1:readonly');
      await expect(anonFrame.locator('#write-result')).toHaveText('REJECTED');

      // Owner mutates state after share creation -> frozen snapshot stays unchanged
      await chatInput.fill(
        `[e2e:artifact-state-patch] ${artifactId} | {"note":"private-edit"}`,
      );
      await page.getByTestId('chat-send-btn').click();
      await expect(ownerFrame.locator('#status')).toHaveText('private-edit:2:interactive');

      await anonPage.reload();
      await expect(anonFrame.locator('#status')).toHaveText('shared-v1:1:readonly');
      await expect(anonFrame.locator('#write-result')).toHaveText('REJECTED');

      // Reopen share dialog -> raw URL is hidden, metadata is visible
      await page.getByTestId('artifact-share-btn').click();
      await expect(shareDialog).toBeVisible();
      await expect(shareDialog.getByTestId('artifact-share-url')).toBeHidden();
      await expect(shareDialog.getByTestId('artifact-share-token-prefix')).toBeVisible();
      await expect(shareDialog.getByTestId('artifact-share-snapshot-version')).toContainText('v1');
      await expect(shareDialog.getByTestId('artifact-share-created-at')).toBeVisible();

      // Rotate link -> old URL immediately returns 404, new URL serves updated state
      await shareDialog.getByTestId('artifact-share-rotate-btn').click();
      await expect(urlBox).toBeVisible();
      const rotatedUrl = (await urlBox.textContent())?.trim() ?? '';
      expect(rotatedUrl).toContain('/api/shared/artifacts/shr_');
      expect(rotatedUrl).not.toBe(initialUrl);

      const oldRes = await request.get(initialUrl);
      expect(oldRes.status()).toBe(404);

      await anonPage.goto(rotatedUrl);
      // Share snapshots record the frozen HTML revision version (v1) alongside snapshotStateJson.
      await expect(anonFrame.locator('#status')).toHaveText('private-edit:1:readonly');
      await expect(anonFrame.locator('#write-result')).toHaveText('REJECTED');

      // Revoke link -> rotated URL immediately returns 404
      await shareDialog.getByTestId('artifact-share-revoke-btn').click();
      await expect(shareDialog.getByTestId('artifact-share-create-btn')).toBeVisible();

      const revokedRes = await request.get(rotatedUrl);
      expect(revokedRes.status()).toBe(404);
    } finally {
      await anonContext.close();
    }
  });
});
