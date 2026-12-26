import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

test.describe('Cloud Browser Live View & Human Handoff', () => {
  test('syncs human_handoff across two browser sessions for Resume and Deny without aborting the Thread', async ({
    browser,
    page,
    e2eConfig,
    registerSecret,
  }) => {
    const { suffix, email, password } = await registerEmailAccount(page, {
      prefix: 'handoff',
      displayName: 'Handoff Owner',
      registerSecret,
    });

    // Open a second independent Web browser context signed into the same account.
    const secondContext = await browser.newContext({
      baseURL: e2eConfig.webUrl,
    });
    const pageB = await secondContext.newPage();

    try {
      await pageB.goto('/');
      await pageB.getByTestId('mode-login-btn').click();
      await pageB.getByTestId('email-input').fill(email);
      await pageB.getByTestId('password-input').fill(password);
      await pageB.getByTestId('auth-submit-btn').click();
      await expect(pageB.getByTestId('chat-input')).toBeVisible({
        timeout: 15_000,
      });

      // 1. Resume path: trigger [e2e:handoff] from Device A, inspect card & Live View panel, resume from Device B.
      const resumeReason = `Login required ${suffix}`;
      const resumePrompt = `Complete sign-in for ${suffix}`;
      await page
        .getByTestId('chat-input')
        .fill(`[e2e:handoff] ${resumeReason} | ${resumePrompt}`);
      await page.getByTestId('chat-send-btn').click();

      const cardA = page.getByTestId('execution-approval-card');
      const cardB = pageB.getByTestId('execution-approval-card');
      await expect(cardA).toBeVisible({ timeout: 15_000 });
      await expect(cardB).toBeVisible({ timeout: 15_000 });

      await expect(cardA).toContainText('人工接管');
      await expect(cardA.getByTestId('approval-open-live-view')).toBeVisible();
      await expect(cardA.getByTestId('approval-allow-once')).toContainText(
        '已完成，继续执行',
      );
      await expect(cardA.getByTestId('approval-deny')).toContainText(
        '拒绝接管并交还 Bot',
      );
      await expect(cardA.getByTestId('approval-allow-session')).toHaveCount(0);

      // Open the Live View panel from the handoff card; InMemoryCloudSandboxDriver has no streaming bridge,
      // so the server delivers the on-demand browser_screenshot JPEG fallback over /ws/browser-live.
      await cardA.getByTestId('approval-open-live-view').click();
      const livePanel = page.getByTestId('browser-live-view-panel');
      await expect(livePanel).toBeVisible({ timeout: 10_000 });
      await expect(
        livePanel.getByTestId('browser-live-fallback-banner'),
      ).toBeVisible({ timeout: 10_000 });
      await expect(livePanel.getByTestId('browser-live-frame-img')).toBeVisible({
        timeout: 10_000,
      });
      await livePanel.getByTestId('browser-live-close-btn').click();
      await expect(livePanel).toBeHidden();

      // Resume from Device B; both cards must dismiss and Device A receives the resumed reply.
      await cardB.getByTestId('approval-allow-once').click();
      await expect(cardA).toBeHidden({ timeout: 15_000 });
      await expect(cardB).toBeHidden({ timeout: 15_000 });
      await expect(
        page
          .getByTestId('assistant-message-text')
          .filter({ hasText: 'Handoff resumed:' }),
      ).toBeVisible({ timeout: 15_000 });

      // 2. Deny path: trigger a second [e2e:handoff] from Device A, decline from Device B.
      const denyReason = `2FA challenge ${suffix}`;
      await page
        .getByTestId('chat-input')
        .fill(`[e2e:handoff] ${denyReason} | Decline this test handoff.`);
      await page.getByTestId('chat-send-btn').click();

      await expect(cardA).toBeVisible({ timeout: 15_000 });
      await expect(cardB).toBeVisible({ timeout: 15_000 });

      await cardB.getByTestId('approval-deny').click();
      await expect(cardA).toBeHidden({ timeout: 15_000 });
      await expect(cardB).toBeHidden({ timeout: 15_000 });
      await expect(
        page
          .getByTestId('assistant-message-text')
          .filter({ hasText: 'Handoff ended (APPROVAL_DENIED)' }),
      ).toBeVisible({ timeout: 15_000 });

      // Thread/Run must remain usable after handoff deny.
      const followUp = `Post-deny turn ${suffix}`;
      await page.getByTestId('chat-input').fill(followUp);
      await page.getByTestId('chat-send-btn').click();
      await expect(
        page
          .getByTestId('assistant-message-text')
          .filter({ hasText: `Scripted reply to: ${followUp}` }),
      ).toBeVisible({ timeout: 15_000 });
    } finally {
      await secondContext.close();
    }
  });

  test('auto-triggers Human Handoff on bot-wall navigation across two sessions for Resume and Deny', async ({
    browser,
    page,
    e2eConfig,
    registerSecret,
  }) => {
    const { suffix, email, password } = await registerEmailAccount(page, {
      prefix: 'botwall',
      displayName: 'Bot Wall Owner',
      registerSecret,
    });

    const secondContext = await browser.newContext({
      baseURL: e2eConfig.webUrl,
    });
    const pageB = await secondContext.newPage();

    try {
      await pageB.goto('/');
      await pageB.getByTestId('mode-login-btn').click();
      await pageB.getByTestId('email-input').fill(email);
      await pageB.getByTestId('password-input').fill(password);
      await pageB.getByTestId('auth-submit-btn').click();
      await expect(pageB.getByTestId('chat-input')).toBeVisible({
        timeout: 15_000,
      });

      // 1. Automatic bot-wall detection + Live View fallback + Resume in a single turn.
      await page
        .getByTestId('chat-input')
        .fill(
          '[e2e:browser-navigate] https://challenge.e2e.test/cf-wall?step=e2e-check',
        );
      await page.getByTestId('chat-send-btn').click();

      const cardA = page.getByTestId('execution-approval-card');
      const cardB = pageB.getByTestId('execution-approval-card');
      await expect(cardA).toBeVisible({ timeout: 15_000 });
      await expect(cardB).toBeVisible({ timeout: 15_000 });
      await expect(cardA).toHaveCount(1);
      await expect(cardB).toHaveCount(1);

      // Sanitized host/origin-only context: no query string, wall path, or untrusted title.
      await expect(cardA).toContainText('人工接管');
      await expect(cardA).toContainText(
        'Cloudflare verification required on challenge.e2e.test',
      );
      await expect(cardA).toContainText('https://challenge.e2e.test');
      await expect(cardA).not.toContainText('step=e2e-check');
      await expect(cardA).not.toContainText('/cf-wall');
      await expect(cardA).not.toContainText('Just a moment...');
      await expect(cardA.getByTestId('approval-open-live-view')).toBeVisible();
      await expect(cardA.getByTestId('approval-allow-once')).toContainText(
        '已完成，继续执行',
      );
      await expect(cardA.getByTestId('approval-deny')).toContainText(
        '拒绝接管并交还 Bot',
      );
      await expect(cardA.getByTestId('approval-allow-session')).toHaveCount(0);

      // Exact binding to the active navigation call without duplicate tool rows.
      const streamingTrace = page
        .getByTestId('streaming-turn')
        .getByTestId('run-trace-card');
      await expect(streamingTrace).toContainText('1 次工具调用');
      await streamingTrace.getByTestId('run-trace-toggle').click();
      const traceSteps = streamingTrace.getByTestId('run-trace-step');
      await expect(traceSteps).toHaveCount(1);
      await expect(traceSteps.first()).toHaveAttribute(
        'data-status',
        'awaiting_approval',
      );

      // Open Live View fallback panel from Session A, confirm fallback JPEG frame, and close.
      await cardA.getByTestId('approval-open-live-view').click();
      const livePanel = page.getByTestId('browser-live-view-panel');
      await expect(livePanel).toBeVisible({ timeout: 10_000 });
      await expect(
        livePanel.getByTestId('browser-live-fallback-banner'),
      ).toBeVisible({ timeout: 10_000 });
      await expect(livePanel.getByTestId('browser-live-frame-img')).toBeVisible({
        timeout: 10_000,
      });
      await livePanel.getByTestId('browser-live-close-btn').click();
      await expect(livePanel).toBeHidden();

      // Resume from Session B; single turn completes with the unblocked dashboard page.
      await cardB.getByTestId('approval-allow-once').click();
      await expect(cardA).toBeHidden({ timeout: 15_000 });
      await expect(cardB).toBeHidden({ timeout: 15_000 });
      await expect(
        page.getByTestId('assistant-message-text').filter({
          hasText:
            'Browser navigated: https://challenge.e2e.test/dashboard | title=E2E Dashboard',
        }),
      ).toBeVisible({ timeout: 15_000 });

      // 2. Deny path on bot-wall navigation returns APPROVAL_DENIED cleanly.
      await page
        .getByTestId('chat-input')
        .fill('[e2e:browser-navigate] https://challenge.e2e.test/deny-wall');
      await page.getByTestId('chat-send-btn').click();

      await expect(cardA).toBeVisible({ timeout: 15_000 });
      await expect(cardB).toBeVisible({ timeout: 15_000 });
      await expect(cardA).toContainText(
        'Cloudflare verification required on challenge.e2e.test',
      );
      await expect(cardA).not.toContainText('/deny-wall');

      await cardB.getByTestId('approval-deny').click();
      await expect(cardA).toBeHidden({ timeout: 15_000 });
      await expect(cardB).toBeHidden({ timeout: 15_000 });
      await expect(
        page
          .getByTestId('assistant-message-text')
          .filter({ hasText: 'Browser navigate failed (APPROVAL_DENIED):' }),
      ).toBeVisible({ timeout: 15_000 });

      // 3. Subsequent chat turn succeeds normally after bot-wall handoff denial.
      const followUp = `Post-bot-wall-deny turn ${suffix}`;
      await page.getByTestId('chat-input').fill(followUp);
      await page.getByTestId('chat-send-btn').click();
      await expect(
        page
          .getByTestId('assistant-message-text')
          .filter({ hasText: `Scripted reply to: ${followUp}` }),
      ).toBeVisible({ timeout: 15_000 });
    } finally {
      await secondContext.close();
    }
  });

  test('rejects browser_live tickets minted via public HTTP endpoint', async ({
    request,
    e2eConfig,
  }) => {
    const loginRes = await request.post(
      `${e2eConfig.serverUrl}/api/auth/dev-login`,
    );
    expect(loginRes.ok()).toBe(true);
    const { sessionToken } = (await loginRes.json()) as {
      sessionToken: string;
    };

    const ticketRes = await request.post(
      `${e2eConfig.serverUrl}/api/auth/ws-ticket`,
      {
        headers: { authorization: `Bearer ${sessionToken}` },
        data: { purpose: 'browser_live' },
      },
    );
    expect(ticketRes.status()).toBe(400);
  });
});
