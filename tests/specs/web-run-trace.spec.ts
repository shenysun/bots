import type { Locator } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';

const EXPECTED_REPLY = 'Run trace complete: shell=SHELL_OK, read_file=NOT_FOUND';
const DURATION_RE = /^\d+(?:\.\d+)?(?:ms|s|m(?:\s+\d+s)?)$/;

async function assertRunTraceTurn(turn: Locator): Promise<void> {
  const card = turn.getByTestId('run-trace-card');
  const reply = turn.getByTestId('assistant-message-text');

  await expect(card).toBeVisible();
  await expect(reply).toBeVisible();
  await expect(reply).toContainText(EXPECTED_REPLY);

  // RunTraceCard appears visually above the assistant reply text.
  const cardBox = await card.boundingBox();
  const replyBox = await reply.boundingBox();
  expect(cardBox).not.toBeNull();
  expect(replyBox).not.toBeNull();
  expect(cardBox!.y).toBeLessThan(replyBox!.y);

  // Collapsed by default with Cloud Sandbox target, 2 steps, failure indicator, and non-empty duration.
  const toggle = card.getByTestId('run-trace-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(card.getByTestId('run-trace-list')).toHaveCount(0);
  await expect(toggle).toContainText('2 次工具调用');
  await expect(toggle).toContainText('1 失败');
  await expect(card.getByTestId('run-trace-target')).toHaveText(
    'Cloud Sandbox',
  );
  await expect(card.getByTestId('run-trace-duration')).toHaveText(DURATION_RE);

  // Expand and assert ordered steps: shell completed, read_file failed with visible error.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  const list = card.getByTestId('run-trace-list');
  await expect(list).toBeVisible();

  const steps = list.getByTestId('run-trace-step');
  await expect(steps).toHaveCount(2);

  const firstStep = steps.nth(0);
  await expect(firstStep).toHaveAttribute('data-status', 'completed');
  await expect(firstStep).toContainText('shell');
  await expect(firstStep).toContainText('echo run-trace-ok');
  await expect(firstStep).toContainText('已完成');
  await expect(firstStep.getByTestId('run-trace-error')).toHaveCount(0);

  const secondStep = steps.nth(1);
  await expect(secondStep).toHaveAttribute('data-status', 'error');
  await expect(secondStep).toContainText('read_file');
  await expect(secondStep).toContainText('missing-run-trace-file.txt');
  await expect(secondStep).toContainText('失败');

  const stepError = secondStep.getByTestId('run-trace-error');
  await expect(stepError).toBeVisible();
  await expect(stepError).toContainText('File not found');
}

test.describe('Web single-turn Run Trace inspector', () => {
  test('renders collapsed multi-step Run Trace above reply and persists target, duration, and error across reload', async ({
    page,
  }) => {
    await page.goto('/');

    const devLoginBtn = page.getByTestId('dev-login-btn');
    await expect(devLoginBtn).toBeVisible();
    await devLoginBtn.click();

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const defaultBot = desktopSidebar.getByTestId('bot-item').first();
    await expect(defaultBot).toBeVisible();
    await defaultBot.click();

    const chatInput = page.getByTestId('chat-input');
    await expect(chatInput).toBeVisible();

    await chatInput.fill('[e2e:run-trace]');
    await page.getByTestId('chat-send-btn').click();

    const liveTurn = page
      .getByTestId('assistant-message')
      .filter({ hasText: EXPECTED_REPLY })
      .last();
    await expect(liveTurn).toBeVisible({ timeout: 15_000 });
    await assertRunTraceTurn(liveTurn);

    await page.reload();

    const persistedTurn = page
      .getByTestId('assistant-message')
      .filter({ hasText: EXPECTED_REPLY })
      .last();
    await expect(persistedTurn).toBeVisible({ timeout: 15_000 });
    await assertRunTraceTurn(persistedTurn);
  });
});
