import { randomBytes } from 'node:crypto';
import { expect, test } from '../fixtures/web.js';

test.describe('Web @live unscripted Claude Agent SDK regression', () => {
  test('routes through the real unscripted inference runner when E2E_LIVE=1 @live', async ({
    page,
    e2eConfig,
  }) => {
    test.skip(
      !e2eConfig.flags.live,
      'Skipped: set E2E_LIVE=1 with valid Claude Agent SDK credentials to run @live tests.',
    );

    test.setTimeout(120_000);

    await page.goto('/');
    await page.getByTestId('dev-login-btn').click();

    const chatInput = page.getByTestId('chat-input');
    await expect(chatInput).toBeVisible();

    const token = `LIVE_OK_${randomBytes(4).toString('hex').toUpperCase()}`;
    await chatInput.fill(
      `Reply with the exact token ${token} and nothing else.`,
    );
    await page.getByTestId('chat-send-btn').click();

    const reply = page
      .getByTestId('assistant-message-text')
      .filter({ hasText: token })
      .last();
    await expect(reply).toBeVisible({ timeout: 90_000 });

    const replyText = (await reply.textContent())?.trim() ?? '';
    expect(replyText).toContain(token);
    expect(replyText).not.toMatch(/^Scripted reply to:/);

    await page.reload();
    await expect(
      page.getByTestId('assistant-message-text').filter({ hasText: token }),
    ).toBeVisible();
  });
});
