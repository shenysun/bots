import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

async function sendPromptAndWaitForReplyCount(
  page: Page,
  prompt: string,
  expectedAssistantCount: number,
): Promise<void> {
  await page.getByTestId('chat-input').fill(prompt);
  await page.getByTestId('chat-send-btn').click();
  await expect(page.getByTestId('assistant-message')).toHaveCount(
    expectedAssistantCount,
  );
  await expect(page.getByTestId('streaming-turn')).toBeHidden();
}

test.describe('Web Artifact Gallery and live annotation follow-ups', () => {
  test('browses, filters, searches, runs quick actions, and sends HTML + Markdown annotation follow-ups', async ({
    page,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'artifact-gallery',
      displayName: 'Gallery Verifier',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const topBarProfileBtn = page.getByTestId('open-profile-drawer-btn');
    await expect(topBarProfileBtn).toContainText('Prime');

    // 1. Create a second Bot conversation and create html, markdown, and svg Artifacts across two Threads
    await sendPromptAndWaitForReplyCount(
      page,
      '[e2e:create-bot] DesignBot | Visual systems specialist',
      1,
    );
    const designBotItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'DesignBot' });
    await expect(designBotItem).toBeVisible();

    const htmlTitle = `Revenue Deck ${suffix}`;
    const htmlSelectionText =
      'Alpha launch metrics exceeded Q4 target by 42 percent.';
    const htmlContent = [
      '<!doctype html><html><body>',
      `<h1 data-e2e-artifact="true">${htmlTitle}</h1>`,
      `<p id="selectable-copy">${htmlSelectionText}</p>`,
      '<button id="forge-selection-btn" type="button">Forge Selection</button>',
      '<p id="forge-status">idle</p>',
      '<script>',
      "document.getElementById('forge-selection-btn').addEventListener('click', function () {",
      '  window.botsState.ready().then(function (snap) {',
      "    window.parent.postMessage({ channel: 'bots-state', type: 'selection.changed', artifactId: snap.artifactId, nonce: 'forged-nonce-0000', text: 'FORGED_NONCE_ATTACK' }, '*');",
      "    document.getElementById('forge-status').textContent = 'forged:' + snap.artifactId;",
      '  });',
      '});',
      '</script>',
      '</body></html>',
    ].join('');

    await sendPromptAndWaitForReplyCount(
      page,
      `[e2e:artifact] ${htmlTitle} | ${htmlContent}`,
      2,
    );
    await expect(page.getByTestId('artifact-preview-title')).toHaveText(
      htmlTitle,
    );

    const mdTitle = `Rollout Checklist ${suffix}`;
    const mdSelectionText =
      'Verify canary error rate stays below 0.1 percent before full rollout.';
    const mdContent = [
      `# ${mdTitle}`,
      '',
      mdSelectionText,
      '',
      '- Confirm rollback switch',
    ].join('\n');

    await sendPromptAndWaitForReplyCount(
      page,
      `[e2e:artifact:markdown] ${mdTitle} | ${mdContent}`,
      3,
    );
    await expect(page.getByTestId('artifact-preview-title')).toHaveText(
      mdTitle,
    );

    // Switch to DesignBot Thread and create an SVG Artifact there
    await designBotItem.click();
    await expect(topBarProfileBtn).toContainText('DesignBot');

    const svgTitle = `Status Crest ${suffix}`;
    const svgContent =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><rect width="120" height="80" rx="12" fill="#4f46e5"/><circle cx="60" cy="40" r="22" fill="#ffffff"/></svg>';

    await sendPromptAndWaitForReplyCount(
      page,
      `[e2e:artifact:svg] ${svgTitle} | ${svgContent}`,
      1,
    );
    await expect(page.getByTestId('artifact-preview-title')).toHaveText(
      svgTitle,
    );
    await expect(page.getByTestId('artifact-svg-iframe')).toHaveAttribute(
      'sandbox',
      '',
    );

    // 2. Open Artifact Gallery from sidebar footer and verify cards, covers, filters, and search
    await expect(
      desktopSidebar.getByTestId('sidebar-artifact-count'),
    ).toHaveText('3');
    await desktopSidebar.getByTestId('open-artifact-gallery-btn').click();

    const galleryView = page.getByTestId('artifact-gallery-view');
    await expect(galleryView).toBeVisible();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('3');

    const galleryCards = galleryView.locator(
      '[data-artifact-gallery-card="true"]',
    );
    await expect(galleryCards).toHaveCount(3);

    const htmlCard = galleryCards.filter({ hasText: htmlTitle });
    const mdCard = galleryCards.filter({ hasText: mdTitle });
    const svgCard = galleryCards.filter({ hasText: svgTitle });

    await expect(htmlCard).toBeVisible();
    await expect(mdCard).toBeVisible();
    await expect(svgCard).toBeVisible();

    await expect(htmlCard.getByTestId('gallery-card-html-iframe')).toHaveAttribute(
      'sandbox',
      'allow-scripts',
    );
    await expect(
      mdCard.getByTestId('gallery-card-markdown-excerpt'),
    ).toContainText(mdSelectionText);
    await expect(svgCard.getByTestId('gallery-card-svg-iframe')).toHaveAttribute(
      'sandbox',
      '',
    );

    // Kind filter pills
    await page.getByTestId('gallery-filter-kind-html').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('1 / 3');
    await expect(htmlCard).toBeVisible();
    await expect(mdCard).toBeHidden();
    await expect(svgCard).toBeHidden();

    await page.getByTestId('gallery-filter-kind-markdown').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('1 / 3');
    await expect(mdCard).toBeVisible();
    await expect(htmlCard).toBeHidden();

    await page.getByTestId('gallery-filter-kind-svg').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('1 / 3');
    await expect(svgCard).toBeVisible();
    await expect(mdCard).toBeHidden();

    await page.getByTestId('gallery-filter-kind-all').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('3');

    // Space-only filter before pinning any Artifact
    await page.getByTestId('gallery-filter-pinned-btn').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('0 / 3');
    await expect(page.getByTestId('gallery-no-match-state')).toBeVisible();
    await page.getByTestId('gallery-reset-filters-btn').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('3');

    // Instant search by title and by source conversation name
    const searchInput = page.getByTestId('gallery-search-input');
    await searchInput.fill(htmlTitle);
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('1 / 3');
    await expect(htmlCard).toBeVisible();
    await expect(svgCard).toBeHidden();

    await searchInput.fill('DesignBot');
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('1 / 3');
    await expect(svgCard).toBeVisible();
    await expect(htmlCard).toBeHidden();

    await searchInput.fill('Prime');
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('2 / 3');
    await expect(htmlCard).toBeVisible();
    await expect(mdCard).toBeVisible();
    await expect(svgCard).toBeHidden();

    await searchInput.fill('');
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('3');

    // 3. Quick actions: centered modal preserving Gallery filter
    await page.getByTestId('gallery-filter-kind-html').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('1 / 3');

    await htmlCard.getByTestId('gallery-card-body-btn').click();
    const previewPanel = page.getByTestId('artifact-preview-panel');
    await expect(page.getByTestId('artifact-modal-backdrop')).toBeVisible();
    await expect(previewPanel).toBeVisible();
    await expect(previewPanel).toHaveAttribute('data-mode', 'modal');
    await expect(previewPanel).toHaveAttribute('role', 'dialog');
    await expect(page.getByTestId('artifact-preview-title')).toHaveText(
      htmlTitle,
    );

    await page.getByTestId('artifact-preview-close-btn').click();
    await expect(previewPanel).toBeHidden();
    await expect(galleryView).toBeVisible();
    await expect(page.getByTestId('gallery-filter-kind-html')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('1 / 3');

    await page.getByTestId('gallery-filter-kind-all').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('3');

    // Direct Share Link dialog: non-HTML guard on SVG card, real creation on HTML card
    await svgCard.getByTestId('gallery-card-share-btn').click();
    const shareDialog = page.getByTestId('artifact-share-dialog');
    await expect(shareDialog).toBeVisible();
    await expect(page.getByTestId('artifact-share-unsupported')).toBeVisible();
    await page.getByTestId('artifact-share-close-btn').click();
    await expect(shareDialog).toBeHidden();

    await htmlCard.getByTestId('gallery-card-share-btn').click();
    await expect(shareDialog).toBeVisible();
    const createShareBtn = page.getByTestId('artifact-share-create-btn');
    await expect(createShareBtn).toBeDisabled();
    await page.getByTestId('artifact-share-confirm-checkbox').check();
    await expect(createShareBtn).toBeEnabled();
    await createShareBtn.click();
    await expect(page.getByTestId('artifact-share-url')).toContainText(
      '/api/shared/artifacts/shr_',
    );
    await page.getByTestId('artifact-share-close-btn').click();
    await expect(shareDialog).toBeHidden();

    // Pin-and-open as a Space from Gallery card
    await htmlCard.getByTestId('gallery-card-space-btn').click();
    await expect(previewPanel).toBeVisible();
    await expect(previewPanel).toHaveAttribute('data-mode', 'full');
    await expect(page.getByTestId('artifact-preview-title')).toHaveText(
      htmlTitle,
    );
    await expect(
      desktopSidebar
        .getByTestId('sidebar-spaces-section')
        .getByTestId('sidebar-space-item')
        .filter({ hasText: htmlTitle }),
    ).toBeVisible();

    // Return to Gallery and confirm Space badge + Space-only filter
    await desktopSidebar.getByTestId('open-artifact-gallery-btn').click();
    await expect(galleryView).toBeVisible();
    await expect(
      htmlCard.getByTestId('gallery-card-space-badge'),
    ).toBeVisible();
    await page.getByTestId('gallery-filter-pinned-btn').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('1 / 3');
    await expect(htmlCard).toBeVisible();
    await expect(svgCard).toBeHidden();
    await page.getByTestId('gallery-filter-pinned-btn').click();
    await expect(page.getByTestId('gallery-count-badge')).toHaveText('3');

    // Jump to source Thread from SVG card (DesignBot)
    await svgCard.getByTestId('gallery-card-source-btn').click();
    await expect(galleryView).toBeHidden();
    await expect(topBarProfileBtn).toContainText('DesignBot');
    await expect(previewPanel).toBeVisible();
    await expect(previewPanel).toHaveAttribute('data-mode', 'split');
    await expect(page.getByTestId('artifact-preview-title')).toHaveText(
      svgTitle,
    );

    // 4. Live HTML annotation follow-up: forged-nonce rejection + real sandboxed iframe selection
    await desktopSidebar.getByTestId('open-artifact-gallery-btn').click();
    await expect(galleryView).toBeVisible();
    await htmlCard.getByTestId('gallery-card-body-btn').click();
    await expect(previewPanel).toHaveAttribute('data-mode', 'modal');
    await expect(page.getByTestId('artifact-html-iframe')).toHaveAttribute(
      'sandbox',
      'allow-scripts',
    );

    const htmlFrame = page.frameLocator('[data-testid="artifact-html-iframe"]');
    await expect(htmlFrame.locator('#selectable-copy')).toHaveText(
      htmlSelectionText,
    );

    // Send a forged-nonce postMessage from the real iframe window (matching event.source + artifactId, wrong nonce)
    await htmlFrame.locator('#forge-selection-btn').click();
    const forgeStatus = htmlFrame.locator('#forge-status');
    await expect(forgeStatus).toHaveText(/^forged:.+/);
    const forgedStatusText = (await forgeStatus.textContent()) ?? '';
    const htmlArtifactId = forgedStatusText.replace(/^forged:/, '').trim();
    expect(htmlArtifactId.length).toBeGreaterThan(0);

    // Also send a forged postMessage from the host window itself (wrong event.source)
    await page.evaluate((artifactId) => {
      window.postMessage(
        {
          channel: 'bots-state',
          type: 'selection.changed',
          artifactId,
          nonce: 'forged-host-nonce',
          text: 'FORGED_HOST_ATTACK',
        },
        '*',
      );
    }, htmlArtifactId);

    // Ensure forged messages did not expand or populate the annotation bar
    await expect(page.getByTestId('artifact-annotation-editor')).toBeHidden();
    await expect(
      page.getByTestId('artifact-annotation-trigger-btn'),
    ).toBeVisible();
    await expect(
      page.getByTestId('artifact-annotation-bar'),
    ).not.toContainText('FORGED_NONCE_ATTACK');
    await expect(
      page.getByTestId('artifact-annotation-bar'),
    ).not.toContainText('FORGED_HOST_ATTACK');

    // Select real text inside the opaque-origin HTML srcdoc iframe
    await htmlFrame.locator('#selectable-copy').evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });

    await expect(page.getByTestId('artifact-annotation-editor')).toBeVisible();
    await expect(
      page.getByTestId('artifact-annotation-quote').locator('p'),
    ).toHaveText(htmlSelectionText);

    const htmlNote = 'Highlight Q4 growth callout in emerald.';
    const htmlDraft = 'Please update this metric section.';
    await page.getByTestId('artifact-annotation-note-input').fill(htmlNote);
    await page.getByTestId('artifact-annotation-submit-btn').click();

    // Attaching from modal viewer routes to source Thread (Prime) in split mode with composer chip attached
    await expect(galleryView).toBeHidden();
    await expect(topBarProfileBtn).toContainText('Prime');
    await expect(previewPanel).toHaveAttribute('data-mode', 'split');

    const composerChip = page.getByTestId('composer-annotation-chip');
    await expect(composerChip).toHaveCount(1);
    await expect(
      composerChip.getByTestId('composer-annotation-title'),
    ).toHaveText(htmlTitle);
    await expect(
      composerChip.getByTestId('composer-annotation-kind'),
    ).toHaveText('HTML');
    await expect(
      composerChip.getByTestId('composer-annotation-quote'),
    ).toContainText(htmlSelectionText);
    await expect(
      composerChip.getByTestId('composer-annotation-note'),
    ).toContainText(htmlNote);

    await page.getByTestId('chat-input').fill(htmlDraft);
    await page.getByTestId('chat-send-btn').click();

    await expect(page.getByTestId('composer-annotation-strip')).toBeHidden();
    await expect(page.getByTestId('assistant-message')).toHaveCount(4);
    await expect(page.getByTestId('streaming-turn')).toBeHidden();

    const htmlFollowUpMessage = page.getByTestId('user-message').last();
    await expect(htmlFollowUpMessage).toContainText(
      `[Artifact: ${htmlTitle} | id=${htmlArtifactId} | v1 | html]`,
    );
    await expect(htmlFollowUpMessage).toContainText(`> ${htmlSelectionText}`);
    await expect(htmlFollowUpMessage).toContainText(`批注：${htmlNote}`);
    await expect(htmlFollowUpMessage).toContainText(htmlDraft);

    // 5. Live Markdown annotation follow-up: select text in Markdown preview, attach, and send
    const mdInlineCard = page
      .locator('[data-artifact-card="true"]')
      .filter({ hasText: mdTitle })
      .first();
    await expect(mdInlineCard).toBeVisible();
    await mdInlineCard.click();

    await expect(page.getByTestId('artifact-preview-title')).toHaveText(
      mdTitle,
    );
    const mdPreview = page.getByTestId('artifact-markdown-view');
    await expect(mdPreview).toBeVisible();

    await mdPreview
      .locator('p')
      .filter({ hasText: mdSelectionText })
      .first()
      .evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      });

    await expect(page.getByTestId('artifact-annotation-editor')).toBeVisible();
    await expect(
      page.getByTestId('artifact-annotation-quote').locator('p'),
    ).toHaveText(mdSelectionText);

    const mdNote = 'Add automated rollback threshold alert.';
    await page.getByTestId('artifact-annotation-note-input').fill(mdNote);
    await page.getByTestId('artifact-annotation-submit-btn').click();

    await expect(composerChip).toHaveCount(1);
    await expect(
      composerChip.getByTestId('composer-annotation-title'),
    ).toHaveText(mdTitle);
    await expect(
      composerChip.getByTestId('composer-annotation-kind'),
    ).toHaveText('Markdown');

    // Submit with note-only (empty composer draft)
    await page.getByTestId('chat-send-btn').click();
    await expect(page.getByTestId('composer-annotation-strip')).toBeHidden();
    await expect(page.getByTestId('assistant-message')).toHaveCount(5);
    await expect(page.getByTestId('streaming-turn')).toBeHidden();

    const mdFollowUpMessage = page.getByTestId('user-message').last();
    await expect(mdFollowUpMessage).toContainText(`[Artifact: ${mdTitle} | id=`);
    await expect(mdFollowUpMessage).toContainText('| v1 | markdown]');
    await expect(mdFollowUpMessage).toContainText(`> ${mdSelectionText}`);
    await expect(mdFollowUpMessage).toContainText(`批注：${mdNote}`);
  });
});
