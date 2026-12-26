import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { expect, test } from '../../fixtures/desktop.js';
import { registerEmailAccount } from '../../kit/auth-helpers.js';

test.describe('Cross-client Desktop Host Trash-Safe Deletion & Destructive Preview', () => {
  test('verifies Deny preview/zero-side-effect, Trash Approve isolation in BOTS_TEST_TRASH_DIR, and Permanent Approve direct removal', async ({
    desktop,
    webPage,
    tempDir,
    trashDir,
    registerSecret,
  }) => {
    const desktopWin = desktop.window;

    // 1. Register a fresh account on Electron Desktop so Machine Bridge connects.
    const { suffix, email, password } = await registerEmailAccount(desktopWin, {
      prefix: 'trashdel',
      displayName: 'Trash Deletion Tester',
      registerSecret,
      navigate: false,
      timeout: 15_000,
    });

    // 2. Sign into the same account on Web and enable Allow Remote Use on the Desktop Host.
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

    // 3. Create nested fixture directory/files in tempDir.
    const folderName = `cleanup-folder-${suffix}`;
    const folderPath = join(tempDir, folderName);
    const subDirPath = join(folderPath, 'nested');
    const fileAPath = join(folderPath, 'a.txt');
    const fileBPath = join(subDirPath, 'b.txt');
    mkdirSync(subDirPath, { recursive: true });
    writeFileSync(fileAPath, 'hello', 'utf8'); // 5 bytes
    writeFileSync(fileBPath, '0123456789', 'utf8'); // 10 bytes

    const permanentFileName = `permanent-wipe-${suffix}.txt`;
    const permanentFilePath = join(tempDir, permanentFileName);
    writeFileSync(permanentFilePath, 'irreversible-payload', 'utf8');

    const webApprovalCard = webPage.getByTestId('execution-approval-card');
    const desktopApprovalCard = desktopWin.getByTestId('execution-approval-card');

    // 4. Deny path: inspect inline ExecutionApprovalCard + synced AttentionApprovalCard, then Deny.
    await webPage
      .getByTestId('chat-input')
      .fill(`[e2e:delete_path] ${JSON.stringify({ paths: [folderPath] })}`);
    await webPage.getByTestId('chat-send-btn').click();

    await expect(webApprovalCard).toBeVisible({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeVisible({ timeout: 15_000 });

    // Inline ExecutionApprovalCard preview assertions
    await expect(webApprovalCard).toContainText('删除文件');
    const webPreviewPanel = webApprovalCard.getByTestId('destructive-preview-panel');
    await expect(webPreviewPanel).toBeVisible();
    await expect(webPreviewPanel).toHaveAttribute('data-mode', 'trash');
    await expect(
      webApprovalCard.getByTestId('destructive-preview-mode-badge'),
    ).toContainText('移至废纸篓 · 可恢复');
    const webMetrics = webApprovalCard.getByTestId('destructive-preview-metrics');
    await expect(webMetrics).toContainText('文件 2');
    await expect(webMetrics).toContainText('目录 2');
    await expect(webMetrics).toContainText('大小 15 B');
    await expect(
      webApprovalCard.getByTestId('destructive-preview-targets'),
    ).toContainText(folderPath);
    await expect(webApprovalCard.getByTestId('approval-allow-once')).toHaveText(
      '移至废纸篓',
    );
    await expect(webApprovalCard.getByTestId('approval-allow-session')).toHaveCount(0);
    await expect(webApprovalCard.locator('pre')).toHaveCount(0);

    // Synced AttentionApprovalCard assertions inside Activity Drawer
    await webPage
      .getByTestId('desktop-sidebar')
      .getByTestId('open-activity-drawer-btn')
      .click();
    const activityDrawer = webPage.getByTestId('activity-drawer');
    await expect(activityDrawer).toBeVisible();
    const attentionCard = activityDrawer
      .locator('article[data-testid^="attention-card-"]')
      .first();
    await expect(attentionCard).toBeVisible({ timeout: 10_000 });
    await expect(
      attentionCard.locator('[data-testid^="attention-destructive-mode-"]'),
    ).toContainText('移至废纸篓 · 可恢复');
    await expect(
      attentionCard.locator('[data-testid^="attention-destructive-summary-"]'),
    ).toContainText('2 个文件 · 2 个目录 · 15 B');
    await expect(
      attentionCard.locator('[data-testid^="attention-destructive-targets-"]'),
    ).toContainText(folderPath);
    await expect(
      attentionCard.locator('[data-testid^="attention-allow-session-"]'),
    ).toHaveCount(0);
    await activityDrawer.getByTestId('close-activity-drawer-btn').click();
    await expect(activityDrawer).toBeHidden();

    // Files must remain intact before approval decision.
    expect(existsSync(fileAPath)).toBe(true);
    expect(existsSync(fileBPath)).toBe(true);
    expect(readdirSync(trashDir)).toHaveLength(0);

    await webApprovalCard.getByTestId('approval-deny').click();

    await expect(webApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(
      webPage
        .getByTestId('assistant-message-text')
        .filter({ hasText: 'Delete result:' })
        .filter({ hasText: '"ok":false' })
        .filter({ hasText: '"code":"APPROVAL_DENIED"' }),
    ).toBeVisible({ timeout: 15_000 });

    // Files remain intact after Deny with zero Trash side effects.
    expect(existsSync(fileAPath)).toBe(true);
    expect(existsSync(fileBPath)).toBe(true);
    expect(readFileSync(fileBPath, 'utf8')).toBe('0123456789');
    expect(readdirSync(trashDir)).toHaveLength(0);

    // 5. Trash Approve path: approve via Desktop Host and confirm relocation into isolated BOTS_TEST_TRASH_DIR.
    await webPage
      .getByTestId('chat-input')
      .fill(`[e2e:delete_path] ${JSON.stringify({ paths: [folderPath] })}`);
    await webPage.getByTestId('chat-send-btn').click();

    await expect(webApprovalCard).toBeVisible({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeVisible({ timeout: 15_000 });
    const desktopApproveBtn = desktopApprovalCard.getByTestId('approval-allow-once');
    await expect(desktopApproveBtn).toHaveText('移至废纸篓');
    await desktopApproveBtn.click();

    await expect(webApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(
      webPage
        .getByTestId('assistant-message-text')
        .filter({ hasText: 'Delete result:' })
        .filter({ hasText: '"ok":true' })
        .filter({ hasText: '"code":"PATHS_TRASHED"' }),
    ).toBeVisible({ timeout: 15_000 });

    // Source removed from tempDir AND intact inside isolated trashDir.
    expect(existsSync(folderPath)).toBe(false);
    const trashEntriesAfterTrash = readdirSync(trashDir);
    const trashedFolderEntry = trashEntriesAfterTrash.find((name) =>
      name.endsWith(`-${basename(folderPath)}`),
    );
    expect(trashedFolderEntry).toBeDefined();
    const trashedFolderPath = join(trashDir, trashedFolderEntry!);
    expect(readFileSync(join(trashedFolderPath, 'a.txt'), 'utf8')).toBe('hello');
    expect(
      readFileSync(join(trashedFolderPath, 'nested', 'b.txt'), 'utf8'),
    ).toBe('0123456789');

    // 6. Permanent Approve path: danger banner + 确认永久删除 -> removed directly, NOT in trashDir.
    await webPage
      .getByTestId('chat-input')
      .fill(
        `[e2e:delete_path] ${JSON.stringify({
          paths: [permanentFilePath],
          permanent: true,
        })}`,
      );
    await webPage.getByTestId('chat-send-btn').click();

    await expect(webApprovalCard).toBeVisible({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeVisible({ timeout: 15_000 });

    await expect(
      webApprovalCard.getByTestId('destructive-preview-panel'),
    ).toHaveAttribute('data-mode', 'permanent');
    await expect(
      webApprovalCard.getByTestId('destructive-preview-mode-badge'),
    ).toContainText('永久删除 · 不可恢复');
    await expect(
      webApprovalCard.getByTestId('destructive-preview-permanent-banner'),
    ).toBeVisible();
    await expect(webApprovalCard.getByTestId('approval-allow-once')).toHaveText(
      '确认永久删除',
    );
    await expect(webApprovalCard.getByTestId('approval-allow-session')).toHaveCount(0);
    await expect(webApprovalCard.locator('pre')).toHaveCount(0);

    // Must still exist prior to approval.
    expect(existsSync(permanentFilePath)).toBe(true);

    await webApprovalCard.getByTestId('approval-allow-once').click();

    await expect(webApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(desktopApprovalCard).toBeHidden({ timeout: 15_000 });
    await expect(
      webPage
        .getByTestId('assistant-message-text')
        .filter({ hasText: 'Delete result:' })
        .filter({ hasText: '"ok":true' })
        .filter({ hasText: '"code":"PATHS_DELETED"' }),
    ).toBeVisible({ timeout: 15_000 });

    expect(existsSync(permanentFilePath)).toBe(false);
    expect(readdirSync(trashDir)).toEqual(trashEntriesAfterTrash);
  });
});
