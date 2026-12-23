import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../../fixtures/desktop.js';

function singleQuoteShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

test.describe('Cross-client Desktop Host Execution Approval', () => {
  test('triggers side-effect shell call from Web Thread, verifies Approve executes on Desktop Host and Deny blocks with zero side effect', async ({
    desktop,
    webPage,
    tempDir,
    registerSecret,
  }) => {
    const desktopWin = desktop.window;
    const suffix = randomBytes(4).toString('hex');
    const email = `approval-${suffix}@example.com`;
    const password = `ApprovalPass-${suffix}-8520!`;
    registerSecret(password);

    // 1. Register a fresh account on Electron Desktop so Machine Bridge connects.
    await expect(desktopWin.getByTestId('mode-register-btn')).toBeVisible({
      timeout: 15_000,
    });
    await desktopWin.getByTestId('mode-register-btn').click();
    await desktopWin.getByTestId('display-name-input').fill('Approval Tester');
    await desktopWin.getByTestId('email-input').fill(email);
    await desktopWin.getByTestId('password-input').fill(password);
    await desktopWin.getByTestId('auth-submit-btn').click();
    await expect(desktopWin.getByTestId('chat-input')).toBeVisible({
      timeout: 15_000,
    });

    // 2. Log into the same account on Web and confirm the Desktop Host is online & authorized.
    await webPage.goto('/');
    await webPage.getByTestId('mode-login-btn').click();
    await webPage.getByTestId('email-input').fill(email);
    await webPage.getByTestId('password-input').fill(password);
    await webPage.getByTestId('auth-submit-btn').click();
    await expect(webPage.getByTestId('chat-input')).toBeVisible({
      timeout: 15_000,
    });

    await webPage
      .getByTestId('desktop-sidebar')
      .getByTestId('open-settings-drawer-btn')
      .click();
    const settingsDrawer = webPage.getByTestId('account-settings-drawer');
    await expect(settingsDrawer).toBeVisible();

    const machineCard = settingsDrawer
      .locator('[data-testid^="machine-card-"]')
      .first();
    await expect(machineCard).toBeVisible({ timeout: 15_000 });
    await expect(machineCard).toContainText('在线');

    const remoteUseToggle = machineCard.locator(
      '[data-testid^="machine-remote-use-toggle-"]',
    );
    await expect(remoteUseToggle).toBeVisible();
    if ((await remoteUseToggle.getAttribute('aria-checked')) !== 'true') {
      await remoteUseToggle.click();
    }
    await expect(remoteUseToggle).toHaveAttribute('aria-checked', 'true');
    await webPage.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    // 3. Approve path: trigger a side-effect shell tool call from the Web Thread.
    const approveProofFile = join(tempDir, `approved-${suffix}.txt`);
    const approveMarker = `APPROVED_SIDE_EFFECT_${suffix}`;
    const approveStdout = `EXEC_OK_${suffix}`;
    expect(existsSync(approveProofFile)).toBe(false);

    const approveCommand = `printf '%s' ${singleQuoteShell(approveMarker)} > ${singleQuoteShell(approveProofFile)} && printf '%s' ${singleQuoteShell(approveStdout)}`;
    await webPage.getByTestId('chat-input').fill(`[e2e:shell] ${approveCommand}`);
    await webPage.getByTestId('chat-send-btn').click();

    const webApprovalCard = webPage.getByTestId('execution-approval-card');
    const desktopApprovalCard = desktopWin.getByTestId('execution-approval-card');
    await expect(webApprovalCard).toBeVisible({ timeout: 15_000 });
    await expect(webApprovalCard).toContainText('Shell');
    await expect(desktopApprovalCard).toBeVisible({ timeout: 15_000 });

    // Side effect must not execute before explicit approval.
    expect(existsSync(approveProofFile)).toBe(false);

    // Approve once from the Desktop Host client and verify cross-client completion.
    await desktopApprovalCard.getByTestId('approval-allow-once').click();

    await expect(webApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(
      webPage
        .getByTestId('assistant-message-text')
        .filter({ hasText: 'Shell executed:' })
        .filter({ hasText: approveStdout }),
    ).toBeVisible({ timeout: 15_000 });

    expect(existsSync(approveProofFile)).toBe(true);
    expect(readFileSync(approveProofFile, 'utf8')).toBe(approveMarker);

    // 4. Deny path: trigger another side-effect shell call and refuse it.
    const denyProofFile = join(tempDir, `denied-${suffix}.txt`);
    expect(existsSync(denyProofFile)).toBe(false);

    const denyCommand = `printf '%s' 'DENIED_SIDE_EFFECT' > ${singleQuoteShell(denyProofFile)} && printf '%s' 'SHOULD_NOT_RUN'`;
    await webPage.getByTestId('chat-input').fill(`[e2e:shell] ${denyCommand}`);
    await webPage.getByTestId('chat-send-btn').click();

    await expect(webApprovalCard).toBeVisible({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeVisible({ timeout: 15_000 });

    await webApprovalCard.getByTestId('approval-deny').click();

    await expect(webApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(
      webPage
        .getByTestId('assistant-message-text')
        .filter({ hasText: 'Shell failed (APPROVAL_DENIED)' }),
    ).toBeVisible({ timeout: 15_000 });

    expect(existsSync(denyProofFile)).toBe(false);
  });
});
