import { randomBytes } from 'node:crypto';
import { expect, type Page } from '@playwright/test';

export interface RegisterEmailAccountOptions {
  readonly prefix: string;
  readonly displayName: string;
  readonly registerSecret: (value: string) => void;
  readonly navigate?: boolean;
  readonly timeout?: number;
}

export interface RegisteredAccount {
  readonly suffix: string;
  readonly email: string;
  readonly password: string;
}

export async function registerEmailAccount(
  page: Page,
  options: RegisterEmailAccountOptions,
): Promise<RegisteredAccount> {
  const suffix = randomBytes(4).toString('hex');
  const email = `${options.prefix}-${suffix}@example.com`;
  const password = `E2ePass-${options.prefix}-${suffix}-9876!`;
  options.registerSecret(password);

  if (options.navigate !== false) {
    await page.goto('/');
  }

  const modeRegisterBtn = page.getByTestId('mode-register-btn');
  if (options.timeout !== undefined) {
    await expect(modeRegisterBtn).toBeVisible({ timeout: options.timeout });
  }
  await modeRegisterBtn.click();
  await page.getByTestId('display-name-input').fill(options.displayName);
  await page.getByTestId('email-input').fill(email);
  await page.getByTestId('password-input').fill(password);
  await page.getByTestId('auth-submit-btn').click();
  await expect(page.getByTestId('chat-input')).toBeVisible(
    options.timeout !== undefined ? { timeout: options.timeout } : undefined,
  );

  return { suffix, email, password };
}
