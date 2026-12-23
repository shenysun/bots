import { randomBytes } from 'node:crypto';
import { expect, test } from '../fixtures/web.js';

test.describe('Web Routine Webhook Trigger', () => {
  test('creates a Webhook Routine and appends visible run output to its bound Thread on external POST', async ({
    page,
    e2eConfig,
    registerSecret,
  }) => {
    const suffix = randomBytes(4).toString('hex');
    const email = `routine-${suffix}@example.com`;
    const password = `RoutinePass-${suffix}-1357!`;
    registerSecret(password);

    await page.goto('/');
    await page.getByTestId('mode-register-btn').click();
    await page.getByTestId('display-name-input').fill('Routine Verifier');
    await page.getByTestId('email-input').fill(email);
    await page.getByTestId('password-input').fill(password);
    await page.getByTestId('auth-submit-btn').click();

    const chatInput = page.getByTestId('chat-input');
    await expect(chatInput).toBeVisible();

    const routineName = `Deploy Alert ${suffix}`;
    const routinePrompt = 'Report incoming deployment event';

    await chatInput.fill(
      `[e2e:routine-webhook] ${routineName} | ${routinePrompt}`,
    );
    await page.getByTestId('chat-send-btn').click();

    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: `Created webhook routine "${routineName}".` }),
    ).toBeVisible();

    // Open Routines drawer and verify the newly created Webhook Routine appears
    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await desktopSidebar.getByTestId('open-routines-drawer-btn').click();

    const drawer = page.getByTestId('routines-drawer');
    await expect(drawer).toBeVisible();

    const routineCard = drawer
      .locator('article[data-testid^="routine-card-"]')
      .filter({ hasText: routineName });
    await expect(routineCard).toBeVisible();
    await expect(routineCard).toContainText('Webhook');

    // Rotate the webhook token via UI to obtain a fresh live secret, then immediately dismiss the modal
    await routineCard.locator('button[data-testid^="routine-rotate-"]').click();

    const rotateDialog = page.getByTestId('routine-rotate-dialog');
    await expect(rotateDialog).toBeVisible();

    const webhookUrl = (
      await rotateDialog.getByTestId('rotated-webhook-url').textContent()
    )?.trim();
    const webhookToken = (
      await rotateDialog.getByTestId('rotated-webhook-token').textContent()
    )?.trim();

    expect(webhookUrl).toBeTruthy();
    expect(webhookToken).toBeTruthy();
    registerSecret(webhookToken!);

    await rotateDialog.getByTestId('dismiss-rotated-webhook-btn').click();
    await expect(rotateDialog).toBeHidden();

    await drawer.getByTestId('close-routines-drawer-btn').click();
    await expect(drawer).toBeHidden();

    const parsedWebhookUrl = new URL(webhookUrl!);
    expect(parsedWebhookUrl.pathname).toMatch(/^\/api\/webhooks\/routines\/.+$/);
    const targetEndpoint = `${e2eConfig.serverUrl}${parsedWebhookUrl.pathname}`;

    // Trust boundary: invalid token must be rejected with 401
    const unauthorizedRes = await fetch(targetEndpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer invalid-webhook-token-value',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ event: 'unauthorized-probe' }),
    });
    expect(unauthorizedRes.status).toBe(401);

    // Trigger the Routine via its external Webhook endpoint
    const releaseTag = `v2.4.0-${suffix}`;
    const webhookRes = await fetch(targetEndpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${webhookToken!}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ event: 'deploy', release: releaseTag }),
    });
    expect(webhookRes.status).toBe(202);
    const acceptedBody = (await webhookRes.json()) as {
      accepted?: boolean;
      routineId?: string;
    };
    expect(acceptedBody.accepted).toBe(true);
    expect(acceptedBody.routineId).toBeTruthy();

    // Bound Thread displays the Routine trigger badge and the generated assistant output
    const routineBadge = page
      .getByTestId('routine-message-badge')
      .filter({ hasText: routineName });
    await expect(routineBadge).toBeVisible();
    await expect(
      routineBadge.getByTestId('routine-trigger-kind'),
    ).toHaveText('Webhook 例程');
    await expect(
      routineBadge.getByTestId('routine-message-name'),
    ).toHaveText(routineName);

    const assistantReply = page
      .getByTestId('assistant-message-text')
      .filter({ hasText: releaseTag });
    await expect(assistantReply).toBeVisible();
    await expect(assistantReply).toContainText(routinePrompt);

    // Reload and verify the webhook-triggered Routine run persists in the Thread
    await page.reload();
    await expect(
      page
        .getByTestId('routine-message-badge')
        .filter({ hasText: routineName }),
    ).toBeVisible();
    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: releaseTag }),
    ).toBeVisible();

    // Re-open Routines drawer and verify the Routine's lastRunStatus updated to succeeded
    await desktopSidebar.getByTestId('open-routines-drawer-btn').click();
    await expect(drawer).toBeVisible();
    await expect(
      routineCard.locator('[data-testid^="routine-status-"]'),
    ).toHaveText('成功');
  });
});
