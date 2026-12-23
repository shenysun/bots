import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

test.describe('Web stateful Artifact Space live sync', () => {
  test('persists state across reload, updates open Space in place without resetting DOM/scroll, and does not auto-open closed Space', async ({
    page,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'artifact-state',
      displayName: 'Artifact State Verifier',
      registerSecret,
    });

    const chatInput = page.getByTestId('chat-input');
    const title = `Stateful Notes ${suffix}`;
    const html = [
      '<!doctype html><html><body style="margin:0;padding:8px;">',
      '<div id="note-text">empty</div>',
      '<div id="version-num">0</div>',
      '<div id="dom-marker">init</div>',
      '<button id="save-btn" type="button">Save Note</button>',
      '<button id="mark-btn" type="button">Mark DOM</button>',
      '<div id="scroller" style="height:60px;overflow-y:auto;border:1px solid #ccc;">',
      '<div style="height:400px;">tall</div>',
      '</div>',
      '<script>',
      'function render(snap) {',
      '  var s = (snap && snap.state) || {};',
      "  document.getElementById('note-text').textContent = s.note || 'empty';",
      "  document.getElementById('version-num').textContent = String((snap && snap.version) || 0);",
      '}',
      'window.botsState.ready().then(function(snap) { render(snap); });',
      'window.botsState.subscribe(function(snap) { render(snap); });',
      "document.getElementById('save-btn').addEventListener('click', function() {",
      "  window.botsState.patch({ note: 'user-saved' }).then(render);",
      '});',
      "document.getElementById('mark-btn').addEventListener('click', function() {",
      "  document.getElementById('dom-marker').textContent = 'kept-alive';",
      "  document.getElementById('scroller').scrollTop = 120;",
      '});',
      '</script>',
      '</body></html>',
    ].join('');

    await chatInput.fill(`[e2e:artifact] ${title} | ${html}`);
    await page.getByTestId('chat-send-btn').click();

    const previewPanel = page.getByTestId('artifact-preview-panel');
    await expect(previewPanel).toBeVisible();

    const frame = page.frameLocator('[data-testid="artifact-html-iframe"]');
    await expect(frame.locator('#note-text')).toHaveText('empty');

    // Pin so we can read artifactId from sidebar space item and reopen after reload
    await page.getByTestId('artifact-pin-btn').click();
    const spaceItem = page
      .getByTestId('desktop-sidebar')
      .getByTestId('sidebar-space-item')
      .filter({ hasText: title });
    await expect(spaceItem).toBeVisible();
    const artifactId = await spaceItem.getAttribute('data-artifact-id');
    expect(artifactId).toBeTruthy();

    // 1. User writes state via window.botsState.patch and reloads -> state persists
    await frame.locator('#save-btn').click();
    await expect(frame.locator('#note-text')).toHaveText('user-saved');
    await expect(frame.locator('#version-num')).toHaveText('1');

    await page.reload();
    await expect(spaceItem).toBeVisible();
    await spaceItem.click();
    await expect(previewPanel).toBeVisible();
    await expect(frame.locator('#note-text')).toHaveText('user-saved');
    await expect(frame.locator('#version-num')).toHaveText('1');

    // Return to split mode so chat input is accessible while Space stays open
    const inlineCard = page.locator('[data-artifact-card="true"]').first();
    await page.getByTestId('artifact-preview-close-btn').click();
    await expect(previewPanel).toBeHidden();
    await inlineCard.click();
    await expect(previewPanel).toBeVisible();
    await expect(previewPanel).toHaveAttribute('data-mode', 'split');

    // Set ephemeral DOM marker and scrollTop inside the iframe
    await frame.locator('#mark-btn').click();
    await expect(frame.locator('#dom-marker')).toHaveText('kept-alive');
    await expect
      .poll(async () =>
        frame.locator('#scroller').evaluate((el) => el.scrollTop),
      )
      .toBeGreaterThanOrEqual(100);

    // 2. Bot patches state while Space is open -> updates in place without resetting DOM/scroll
    await chatInput.fill(
      `[e2e:artifact-state-patch] ${artifactId} | {"note":"bot-patched"}`,
    );
    await page.getByTestId('chat-send-btn').click();

    await expect(frame.locator('#note-text')).toHaveText('bot-patched');
    await expect(frame.locator('#version-num')).toHaveText('2');
    await expect(frame.locator('#dom-marker')).toHaveText('kept-alive');
    const scrollAfter = await frame
      .locator('#scroller')
      .evaluate((el) => el.scrollTop);
    expect(scrollAfter).toBeGreaterThanOrEqual(100);

    // 3. Close Space and have Bot patch state again -> must NOT auto-open
    await page.getByTestId('artifact-preview-close-btn').click();
    await expect(previewPanel).toBeHidden();

    await chatInput.fill(
      `[e2e:artifact-state-patch] ${artifactId} | {"note":"bot-background"}`,
    );
    await page.getByTestId('chat-send-btn').click();
    await expect(
      page.getByText('Patched artifact state:', { exact: false }),
    ).toBeVisible();
    await expect(previewPanel).toBeHidden();

    // Opening the Space later displays the background-patched state
    await spaceItem.click();
    await expect(previewPanel).toBeVisible();
    await expect(frame.locator('#note-text')).toHaveText('bot-background');
    await expect(frame.locator('#version-num')).toHaveText('3');
  });
});
