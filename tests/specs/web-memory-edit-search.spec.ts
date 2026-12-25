import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

async function seedMemoryViaChat(
  page: Page,
  scope: 'user' | 'bot',
  content: string,
  category?: string,
): Promise<string> {
  const directive = category
    ? `[e2e:memory-save] ${scope}|${content}|${category}`
    : `[e2e:memory-save] ${scope}|${content}`;
  const chatInput = page.getByTestId('chat-input');
  await expect(chatInput).toBeVisible();
  await chatInput.fill(directive);
  await page.getByTestId('chat-send-btn').click();

  const replyLocator = page
    .getByTestId('assistant-message-text')
    .filter({ hasText: `Saved ${scope} memory (` })
    .filter({ hasText: content })
    .last();
  await expect(replyLocator).toBeVisible();

  const replyText = (await replyLocator.textContent()) ?? '';
  const match = new RegExp(`Saved ${scope} memory \\(([^)]+)\\):`).exec(replyText);
  const memoryId = match?.[1]?.trim() ?? '';
  expect(memoryId.length).toBeGreaterThan(0);
  return memoryId;
}

test.describe('Web Memory search and inline editing', () => {
  test('seeds User and Bot Memory, filters via search, edits inline in both drawers, and persists across reload', async ({
    page,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'memory',
      displayName: 'Memory Verifier',
      registerSecret,
    });

    const userContent1 = `Prefers dark roasted espresso ${suffix}`;
    const userContent2 = `Works on distributed TypeScript services ${suffix}`;
    const botContent1 = `Run pnpm check before every merge ${suffix}`;
    const botContent2 = `Keep WebSocket envelopes strictly typed ${suffix}`;

    const userMem1Id = await seedMemoryViaChat(page, 'user', userContent1, 'preference');
    const userMem2Id = await seedMemoryViaChat(page, 'user', userContent2, 'engineering');
    const botMem1Id = await seedMemoryViaChat(page, 'bot', botContent1, 'workflow');
    const botMem2Id = await seedMemoryViaChat(page, 'bot', botContent2, 'architecture');

    const updatedUserContent1 = `Prefers pour-over single origin coffee ${suffix}`;
    const updatedBotContent1 = `Run pnpm check and e2e regressions before merge ${suffix}`;

    // 1. Account Settings Drawer: search + Escape isolation + inline edit User Memory
    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    const settingsDrawer = page.getByTestId('account-settings-drawer');
    await expect(settingsDrawer).toBeVisible();
    await expect(page.getByTestId('user-memory-count')).toHaveText('2');
    await expect(page.getByTestId(`user-memory-item-${userMem1Id}`)).toContainText(userContent1);
    await expect(page.getByTestId(`user-memory-item-${userMem2Id}`)).toContainText(userContent2);

    // Filter by category and unmatched query
    const userSearch = page.getByTestId('user-memory-search');
    await userSearch.fill('ENGINEERING');
    await expect(page.getByTestId('user-memory-count')).toHaveText('1 / 2');
    await expect(page.getByTestId(`user-memory-item-${userMem2Id}`)).toBeVisible();
    await expect(page.getByTestId(`user-memory-item-${userMem1Id}`)).toBeHidden();

    await userSearch.fill('no-such-memory-token');
    await expect(page.getByTestId('user-memory-search-empty')).toHaveText('未找到匹配的记忆');
    await expect(page.getByTestId('user-memory-count')).toHaveText('0 / 2');

    await userSearch.fill('');
    await expect(page.getByTestId('user-memory-count')).toHaveText('2');

    // Escape cancels inline edit without closing Account Settings drawer
    await page.getByTestId(`user-memory-edit-${userMem1Id}`).click();
    const userEditInput = page.getByTestId(`user-memory-edit-input-${userMem1Id}`);
    await expect(userEditInput).toBeVisible();
    await userEditInput.press('Escape');
    await expect(userEditInput).toBeHidden();
    await expect(settingsDrawer).toBeVisible();

    // Edit User Memory and save via button
    await page.getByTestId(`user-memory-edit-${userMem1Id}`).click();
    await userEditInput.fill(updatedUserContent1);
    await page.getByTestId(`user-memory-edit-save-${userMem1Id}`).click();
    await expect(userEditInput).toBeHidden();
    await expect(page.getByTestId(`user-memory-item-${userMem1Id}`)).toContainText(
      updatedUserContent1,
    );

    // 2. Profile Drawer: search + inline edit Bot Memory via Cmd/Ctrl+Enter
    await page.getByTestId('open-profile-drawer-btn').click();
    const profileDrawer = page.getByTestId('profile-drawer');
    await expect(profileDrawer).toBeVisible();
    await expect(page.getByTestId('bot-memory-count')).toHaveText('2');
    await expect(page.getByTestId(`bot-memory-item-${botMem1Id}`)).toContainText(botContent1);
    await expect(page.getByTestId(`bot-memory-item-${botMem2Id}`)).toContainText(botContent2);

    const botSearch = page.getByTestId('bot-memory-search');
    await botSearch.fill('pnpm check');
    await expect(page.getByTestId('bot-memory-count')).toHaveText('1 / 2');
    await expect(page.getByTestId(`bot-memory-item-${botMem1Id}`)).toBeVisible();
    await expect(page.getByTestId(`bot-memory-item-${botMem2Id}`)).toBeHidden();

    await page.getByTestId(`bot-memory-edit-${botMem1Id}`).click();
    const botEditInput = page.getByTestId(`bot-memory-edit-input-${botMem1Id}`);
    await expect(botEditInput).toBeVisible();
    await botEditInput.fill(updatedBotContent1);
    await botEditInput.press('ControlOrMeta+Enter');
    await expect(botEditInput).toBeHidden();

    await botSearch.fill('');
    await expect(page.getByTestId(`bot-memory-item-${botMem1Id}`)).toContainText(
      updatedBotContent1,
    );
    await expect(page.getByTestId(`bot-memory-item-${botMem2Id}`)).toContainText(botContent2);

    // 3. Reload browser and assert both edited memories persist from server
    await page.reload();

    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(page.getByTestId('account-settings-drawer')).toBeVisible();
    await expect(page.getByTestId(`user-memory-item-${userMem1Id}`)).toContainText(
      updatedUserContent1,
    );
    await expect(page.getByTestId(`user-memory-item-${userMem2Id}`)).toContainText(userContent2);

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(page.getByTestId('profile-drawer')).toBeVisible();
    await expect(page.getByTestId(`bot-memory-item-${botMem1Id}`)).toContainText(
      updatedBotContent1,
    );
    await expect(page.getByTestId(`bot-memory-item-${botMem2Id}`)).toContainText(botContent2);
  });
});
