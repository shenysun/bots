import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

const SECRET_NAME = 'DEMO_API_TOKEN';
const SECRET_DESCRIPTION = 'Staging API credential';
const SECRET_V1 = 'sec_test_alpha_v1_1234';
const SECRET_V2 = 'sec_test_beta_v2_rotated_987654321';
const REDACTED_TOKEN = `[REDACTED:${SECRET_NAME}]`;

function unpaddedBase64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64').replace(/=+$/g, '');
}

const FORBIDDEN_SECRET_PATTERNS: readonly string[] = [
  SECRET_V1,
  SECRET_V2,
  encodeURIComponent(SECRET_V1),
  encodeURIComponent(SECRET_V2),
  unpaddedBase64(SECRET_V1),
  unpaddedBase64(SECRET_V2),
];

function assertZeroSecretLeak(text: string, label: string): void {
  for (const forbidden of FORBIDDEN_SECRET_PATTERNS) {
    expect(
      text,
      `Secret material leaked in ${label}`,
    ).not.toContain(forbidden);
  }
}

async function submitAndAwaitAssistantTurn(
  page: Page,
  prompt: string,
  expectedCount: number,
): Promise<Locator> {
  await page.getByTestId('chat-input').fill(prompt);
  await page.getByTestId('chat-send-btn').click();
  const assistantMessages = page.getByTestId('assistant-message');
  await expect(assistantMessages).toHaveCount(expectedCount);
  await expect(page.getByTestId('streaming-turn')).toBeHidden();
  return assistantMessages.nth(expectedCount - 1);
}

async function assertCompletedSecretTurn(
  turn: Locator,
  expectedLen: number,
): Promise<void> {
  const card = turn.getByTestId('run-trace-card');
  const reply = turn.getByTestId('assistant-message-text');

  await expect(card).toBeVisible();
  await expect(card.getByTestId('run-trace-target')).toHaveText(
    'Cloud Sandbox',
  );

  const toggle = card.getByTestId('run-trace-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  const steps = card.getByTestId('run-trace-list').getByTestId('run-trace-step');
  await expect(steps).toHaveCount(1);
  await expect(steps.first()).toHaveAttribute('data-status', 'completed');
  await expect(steps.first()).toContainText('shell');
  await expect(steps.first()).toContainText('已完成');
  await expect(steps.first().getByTestId('run-trace-error')).toHaveCount(0);

  await expect(reply).toContainText('Shell executed:');
  await expect(reply).toContainText(REDACTED_TOKEN);
  await expect(reply).toContainText(`len=${expectedLen}`);
  assertZeroSecretLeak((await turn.textContent()) ?? '', 'completed turn DOM');
}

async function assertFailClosedSecretTurn(turn: Locator): Promise<void> {
  const card = turn.getByTestId('run-trace-card');
  const reply = turn.getByTestId('assistant-message-text');

  await expect(card).toBeVisible();
  const toggle = card.getByTestId('run-trace-toggle');
  await expect(toggle).toContainText('1 失败');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }

  const step = card
    .getByTestId('run-trace-list')
    .getByTestId('run-trace-step')
    .first();
  await expect(step).toHaveAttribute('data-status', 'error');
  await expect(step.getByTestId('run-trace-error')).toContainText(
    'not mounted on this Bot or no longer exists',
  );
  await expect(reply).toContainText('Shell failed (VALIDATION_ERROR)');
  assertZeroSecretLeak((await turn.textContent()) ?? '', 'fail-closed turn DOM');
}

test.describe('Web masked Execution Secret lifecycle and transcript persistence', () => {
  test('creates write-only secret, mounts to Bot, scrubs live Run Trace and reloaded transcript, rotates, and fails closed after unmount/delete', async ({
    page,
    registerSecret,
  }) => {
    registerSecret(SECRET_V1);
    registerSecret(SECRET_V2);

    const receivedWsFrames: string[] = [];
    page.on('websocket', (ws) => {
      ws.on('framereceived', (frame) => {
        if (typeof frame.payload === 'string') {
          receivedWsFrames.push(frame.payload);
        }
      });
    });

    await registerEmailAccount(page, {
      prefix: 'execution-secrets',
      displayName: 'Secrets Tester',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const settingsDrawer = page.getByTestId('account-settings-drawer');
    const profileDrawer = page.getByTestId('profile-drawer');

    // 1. Create write-only Execution Secret in AccountSettingsDrawer
    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await expect(
      settingsDrawer.getByTestId('account-secrets-section'),
    ).toBeVisible();
    await expect(
      settingsDrawer.getByTestId('secrets-visibility-notice'),
    ).toBeVisible();
    await expect(
      settingsDrawer.getByTestId('account-secrets-empty'),
    ).toBeVisible();

    await settingsDrawer.getByTestId('secrets-add-btn').click();
    await expect(settingsDrawer.getByTestId('secret-form-value')).toHaveAttribute(
      'type',
      'password',
    );
    await settingsDrawer.getByTestId('secret-form-name').fill(SECRET_NAME);
    await settingsDrawer.getByTestId('secret-form-value').fill(SECRET_V1);
    await settingsDrawer
      .getByTestId('secret-form-scope')
      .selectOption('cloud_sandbox');
    await settingsDrawer
      .getByTestId('secret-form-description')
      .fill(SECRET_DESCRIPTION);
    await settingsDrawer.getByTestId('secret-form-submit').click();

    const secretCard = settingsDrawer
      .locator('[data-testid^="secret-card-"]')
      .filter({ hasText: SECRET_NAME });
    await expect(secretCard).toBeVisible();
    const cardTestId = (await secretCard.getAttribute('data-testid')) ?? '';
    const secretId = cardTestId.replace(/^secret-card-/, '');
    expect(secretId).toBeTruthy();

    await expect(
      settingsDrawer.getByTestId(`secret-scope-badge-${secretId}`),
    ).toHaveText('仅云端沙箱');
    await expect(secretCard).toContainText(SECRET_DESCRIPTION);
    assertZeroSecretLeak(
      (await settingsDrawer.textContent()) ?? '',
      'AccountSettingsDrawer after create',
    );

    // Reopen edit form and verify write-only UI never echoes the saved value
    await settingsDrawer.getByTestId(`secret-edit-${secretId}`).click();
    await expect(settingsDrawer.getByTestId('secret-form-value')).toHaveValue(
      '',
    );
    await settingsDrawer.getByTestId('secret-form-cancel').click();

    // 2. Mount secret onto default Prime Bot and verify read-only ProfileDrawer
    const primeToggle = secretCard
      .locator(`[data-testid^="secret-bot-toggle-${secretId}-"]`)
      .filter({ hasText: 'Prime' });
    await expect(primeToggle).toHaveAttribute('aria-pressed', 'false');
    await primeToggle.click();
    await expect(primeToggle).toHaveAttribute('aria-pressed', 'true');

    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-secrets'),
    ).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-secrets-count'),
    ).toHaveText('1 / 1');
    await expect(
      profileDrawer.getByTestId(`bot-secret-badge-${secretId}`),
    ).toContainText(SECRET_NAME);
    await expect(
      profileDrawer.getByTestId(`bot-secret-scope-${secretId}`),
    ).toHaveText('仅云端沙箱');
    assertZeroSecretLeak(
      (await profileDrawer.textContent()) ?? '',
      'ProfileDrawer mounted view',
    );

    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // 3. Execute shell tool injecting secret and echoing stdout; assert live Run Trace scrubbing
    const framesBeforeTurn1 = receivedWsFrames.length;
    const shellPrompt = `[e2e:shell-secrets] ${SECRET_NAME} | echo "val=$${SECRET_NAME} len=\${#${SECRET_NAME}}"`;
    const turn1 = await submitAndAwaitAssistantTurn(page, shellPrompt, 1);
    await assertCompletedSecretTurn(turn1, SECRET_V1.length);

    const turn1WsFrames = receivedWsFrames.slice(framesBeforeTurn1);
    const liveToolCompletedFrame = turn1WsFrames.find((frame) =>
      frame.includes('"chat.tool.completed"'),
    );
    expect(liveToolCompletedFrame).toBeDefined();
    expect(liveToolCompletedFrame).toContain(REDACTED_TOKEN);
    expect(liveToolCompletedFrame).toContain(`len=${SECRET_V1.length}`);
    assertZeroSecretLeak(
      await page.locator('body').innerText(),
      'page body after live turn 1',
    );

    // 4. Reload page and verify persisted Thread transcript keeps [REDACTED:<NAME>] and zero raw secret
    const framesBeforeReload = receivedWsFrames.length;
    await page.reload();
    const reloadedTurn1 = page.getByTestId('assistant-message').nth(0);
    await expect(reloadedTurn1).toBeVisible();
    await assertCompletedSecretTurn(reloadedTurn1, SECRET_V1.length);

    const reloadWsFrames = receivedWsFrames.slice(framesBeforeReload);
    expect(
      reloadWsFrames.some(
        (frame) =>
          frame.includes(REDACTED_TOKEN) &&
          frame.includes(`len=${SECRET_V1.length}`),
      ),
    ).toBe(true);
    assertZeroSecretLeak(
      await page.locator('body').innerText(),
      'page body after reload',
    );

    // 5. Rotate secret value via ProfileDrawer shortcut -> AccountSettingsDrawer and verify new value is injected & scrubbed
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await profileDrawer.getByTestId('profile-drawer-manage-secrets-btn').click();
    await expect(settingsDrawer).toBeVisible();

    await settingsDrawer.getByTestId(`secret-edit-${secretId}`).click();
    await expect(settingsDrawer.getByTestId('secret-form-value')).toHaveValue(
      '',
    );
    await settingsDrawer.getByTestId('secret-form-value').fill(SECRET_V2);
    await settingsDrawer.getByTestId('secret-form-scope').selectOption('both');
    await settingsDrawer.getByTestId('secret-form-submit').click();

    await expect(
      settingsDrawer.getByTestId(`secret-scope-badge-${secretId}`),
    ).toHaveText('云端与桌面');
    assertZeroSecretLeak(
      (await settingsDrawer.textContent()) ?? '',
      'AccountSettingsDrawer after rotation',
    );
    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    const framesBeforeTurn2 = receivedWsFrames.length;
    const turn2 = await submitAndAwaitAssistantTurn(page, shellPrompt, 2);
    await assertCompletedSecretTurn(turn2, SECRET_V2.length);
    const turn2ToolCompletedFrame = receivedWsFrames
      .slice(framesBeforeTurn2)
      .find((frame) => frame.includes('"chat.tool.completed"'));
    expect(turn2ToolCompletedFrame).toBeDefined();
    expect(turn2ToolCompletedFrame).toContain(REDACTED_TOKEN);
    expect(turn2ToolCompletedFrame).toContain(`len=${SECRET_V2.length}`);

    // 6. Unmount secret from Prime Bot and verify fail-closed execution
    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    const primeToggleAfterReload = settingsDrawer
      .locator(`[data-testid^="secret-bot-toggle-${secretId}-"]`)
      .filter({ hasText: 'Prime' });
    await expect(primeToggleAfterReload).toHaveAttribute('aria-pressed', 'true');
    await primeToggleAfterReload.click();
    await expect(primeToggleAfterReload).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-secrets-empty'),
    ).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-secrets-count'),
    ).toHaveText('0 / 1');
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    const turn3 = await submitAndAwaitAssistantTurn(page, shellPrompt, 3);
    await assertFailClosedSecretTurn(turn3);

    // 7. Re-mount then hard-delete secret and verify auto-unmount + fail-closed execution
    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await primeToggleAfterReload.click();
    await expect(primeToggleAfterReload).toHaveAttribute('aria-pressed', 'true');

    await settingsDrawer.getByTestId(`secret-delete-${secretId}`).click();
    await expect(
      settingsDrawer.getByTestId(`secret-delete-confirm-bar-${secretId}`),
    ).toBeVisible();
    await settingsDrawer
      .getByTestId(`secret-delete-confirm-${secretId}`)
      .click();
    await expect(
      settingsDrawer.getByTestId('account-secrets-empty'),
    ).toBeVisible();
    await expect(
      settingsDrawer.getByTestId(`secret-card-${secretId}`),
    ).toBeHidden();
    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-secrets-empty'),
    ).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-secrets-count'),
    ).toHaveCount(0);
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    const turn4 = await submitAndAwaitAssistantTurn(page, shellPrompt, 4);
    await assertFailClosedSecretTurn(turn4);

    // 8. Wire-level zero-plaintext check across every received /ws frame in the session
    expect(receivedWsFrames.length).toBeGreaterThan(0);
    for (const frame of receivedWsFrames) {
      assertZeroSecretLeak(frame, 'inbound /ws frame');
    }
  });
});
