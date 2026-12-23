import { randomBytes } from 'node:crypto';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

test.describe('Web auth and 1v1 Thread smoke @smoke', () => {
  test('supports dev-login, 1v1 Thread streaming, and persistence across reload @smoke', async ({
    page,
  }) => {
    await page.goto('/');

    const devLoginBtn = page.getByTestId('dev-login-btn');
    await expect(devLoginBtn).toBeVisible();
    await devLoginBtn.click();

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await expect(desktopSidebar.getByTestId('bot-item').first()).toBeVisible();
    const chatInput = page.getByTestId('chat-input');
    await expect(chatInput).toBeVisible();

    const prompt = `Hello from dev-login smoke ${randomBytes(3).toString('hex')}`;
    await chatInput.fill(prompt);
    await page.getByTestId('chat-send-btn').click();

    const expectedReply = `Scripted reply to: ${prompt}`;
    await expect(
      page.getByTestId('assistant-message-text').filter({ hasText: expectedReply }),
    ).toBeVisible();

    await page.reload();

    await expect(page.getByTestId('chat-scroll-area')).toContainText(prompt);
    await expect(
      page.getByTestId('assistant-message-text').filter({ hasText: expectedReply }),
    ).toBeVisible();

    await desktopSidebar.getByTestId('logout-btn').click();
    await expect(page.getByTestId('dev-login-btn')).toBeVisible();
  });

  test('supports email sign-up, sign-in, 1v1 Thread streaming, and reload recovery @smoke', async ({
    page,
    registerSecret,
  }) => {
    const { suffix, email, password } = await registerEmailAccount(page, {
      prefix: 'smoke',
      displayName: 'Smoke Tester',
      registerSecret,
    });

    await page.getByTestId('desktop-sidebar').getByTestId('logout-btn').click();
    await expect(page.getByTestId('mode-login-btn')).toBeVisible();

    await page.getByTestId('mode-login-btn').click();
    await page.getByTestId('email-input').fill(email);
    await page.getByTestId('password-input').fill(password);
    await page.getByTestId('auth-submit-btn').click();

    const chatInput = page.getByTestId('chat-input');
    await expect(chatInput).toBeVisible();

    const prompt = `Email user turn ${suffix}`;
    await chatInput.fill(prompt);
    await page.getByTestId('chat-send-btn').click();

    const expectedReply = `Scripted reply to: ${prompt}`;
    await expect(
      page.getByTestId('assistant-message-text').filter({ hasText: expectedReply }),
    ).toBeVisible();

    await page.reload();

    await expect(page.getByTestId('chat-scroll-area')).toContainText(prompt);
    await expect(
      page.getByTestId('assistant-message-text').filter({ hasText: expectedReply }),
    ).toBeVisible();
  });
});
