import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

test.describe('Web Routine Digest & Delivery Settings', () => {
  test('renders default Activity feed without regressions, switches Digest window presets, validates empty DM state, and persists non-scheduled settings across reload', async ({
    page,
    registerSecret,
  }) => {
    await registerEmailAccount(page, {
      prefix: 'digest',
      displayName: 'Digest Verifier',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await desktopSidebar.getByTestId('open-activity-drawer-btn').click();

    const drawer = page.getByTestId('activity-drawer');
    await expect(drawer).toBeVisible();

    // Default 动态 tab renders Attention Inbox and Activity Feed without regressions
    await expect(drawer.getByTestId('activity-tab-feed')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(drawer.getByTestId('activity-tab-digest')).toHaveAttribute(
      'aria-selected',
      'false',
    );
    await expect(drawer.getByTestId('attention-inbox-section')).toBeVisible();
    await expect(drawer.getByTestId('attention-inbox-empty')).toBeVisible();
    await expect(drawer.getByTestId('activity-feed-section')).toBeVisible();
    await expect(drawer.getByTestId('activity-feed-empty')).toContainText(
      '暂无例程运行记录',
    );

    // Switch to 摘要 tab and verify default 24h empty state and summary count pills
    await drawer.getByTestId('activity-tab-digest').click();
    await expect(drawer.getByTestId('activity-tab-digest')).toHaveAttribute(
      'aria-selected',
      'true',
    );

    const digestSection = drawer.getByTestId('activity-digest-section');
    await expect(digestSection).toBeVisible();
    await expect(digestSection.getByTestId('digest-summary-pills')).toBeVisible();
    await expect(digestSection.getByTestId('digest-pill-succeeded')).toContainText(
      '0',
    );
    await expect(digestSection.getByTestId('digest-pill-failed')).toContainText(
      '0',
    );
    await expect(
      digestSection.getByTestId('digest-window-preset-24'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(digestSection.getByTestId('digest-empty-state')).toContainText(
      '近 24 小时内暂无例程运行记录',
    );

    // Switch period presets (12h -> 72h -> 24h)
    await digestSection.getByTestId('digest-window-preset-12').click();
    await expect(
      digestSection.getByTestId('digest-window-preset-12'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(digestSection.getByTestId('digest-empty-state')).toContainText(
      '近 12 小时内暂无例程运行记录',
    );

    await digestSection.getByTestId('digest-window-preset-72').click();
    await expect(
      digestSection.getByTestId('digest-window-preset-72'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(digestSection.getByTestId('digest-empty-state')).toContainText(
      '近 72 小时内暂无例程运行记录',
    );

    await digestSection.getByTestId('digest-window-preset-24').click();
    await expect(
      digestSection.getByTestId('digest-window-preset-24'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(digestSection.getByTestId('digest-empty-state')).toContainText(
      '近 24 小时内暂无例程运行记录',
    );

    // Expand delivery settings block and verify honest empty-DM validation state
    const settingsPanel = digestSection.getByTestId('digest-settings-panel');
    await expect(settingsPanel).toBeVisible();
    await settingsPanel.getByTestId('digest-settings-toggle').click();
    await expect(settingsPanel.getByTestId('digest-settings-body')).toBeVisible();

    await expect(settingsPanel.getByTestId('digest-no-dm-hint')).toBeVisible();
    await expect(settingsPanel.getByTestId('digest-send-now-btn')).toBeDisabled();

    // Attempting to enable scheduled delivery without a paired DM binding surfaces validation error
    const enabledSwitch = settingsPanel.getByTestId('digest-enabled-switch');
    await expect(enabledSwitch).toHaveAttribute('aria-checked', 'false');
    await enabledSwitch.click();
    await expect(enabledSwitch).toHaveAttribute('aria-checked', 'true');
    await settingsPanel.getByTestId('digest-save-btn').click();
    await expect(
      settingsPanel.getByTestId('digest-settings-error'),
    ).toContainText('开启定时推送前请选择一个已启用的私聊渠道绑定');

    // Turn scheduled delivery back off and save non-scheduled preferences
    await enabledSwitch.click();
    await expect(enabledSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(
      settingsPanel.getByTestId('digest-settings-error'),
    ).toBeHidden();

    await settingsPanel.getByTestId('digest-time-input').fill('09:15');
    await settingsPanel.getByTestId('digest-lookback-select').selectOption('12');
    await settingsPanel
      .getByTestId('digest-timezone-input')
      .fill('Asia/Shanghai');

    const skipEmptySwitch = settingsPanel.getByTestId('digest-skip-empty-switch');
    await expect(skipEmptySwitch).toHaveAttribute('aria-checked', 'true');
    await skipEmptySwitch.click();
    await expect(skipEmptySwitch).toHaveAttribute('aria-checked', 'false');

    await settingsPanel.getByTestId('digest-save-btn').click();
    await expect(
      settingsPanel.getByTestId('digest-settings-feedback'),
    ).toContainText('推送设置已保存');

    // Reload page, reopen ActivityDrawer -> 摘要 -> settings panel, and verify persistence
    await page.reload();
    await expect(page.getByTestId('chat-input')).toBeVisible();

    await page
      .getByTestId('desktop-sidebar')
      .getByTestId('open-activity-drawer-btn')
      .click();
    await expect(drawer).toBeVisible();

    await drawer.getByTestId('activity-tab-digest').click();
    await expect(digestSection).toBeVisible();

    await settingsPanel.getByTestId('digest-settings-toggle').click();
    await expect(settingsPanel.getByTestId('digest-settings-body')).toBeVisible();

    await expect(settingsPanel.getByTestId('digest-enabled-switch')).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await expect(settingsPanel.getByTestId('digest-time-input')).toHaveValue(
      '09:15',
    );
    await expect(
      settingsPanel.getByTestId('digest-lookback-select'),
    ).toHaveValue('12');
    await expect(settingsPanel.getByTestId('digest-timezone-input')).toHaveValue(
      'Asia/Shanghai',
    );
    await expect(
      settingsPanel.getByTestId('digest-skip-empty-switch'),
    ).toHaveAttribute('aria-checked', 'false');
    await expect(settingsPanel.getByTestId('digest-no-dm-hint')).toBeVisible();
    await expect(settingsPanel.getByTestId('digest-send-now-btn')).toBeDisabled();
  });

  test('displays succeeded Routine run highlights in the Digest tab after a real Webhook Routine trigger', async ({
    page,
    e2eConfig,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'digest-run',
      displayName: 'Digest Run Verifier',
      registerSecret,
    });

    const routineName = `Morning Check ${suffix}`;
    const routinePrompt = 'Report overnight check status';

    await page
      .getByTestId('chat-input')
      .fill(`[e2e:routine-webhook] ${routineName} | ${routinePrompt}`);
    await page.getByTestId('chat-send-btn').click();

    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: `Created webhook routine "${routineName}".` }),
    ).toBeVisible();

    // Rotate webhook token to trigger a real Routine run
    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await desktopSidebar.getByTestId('open-routines-drawer-btn').click();

    const routinesDrawer = page.getByTestId('routines-drawer');
    await expect(routinesDrawer).toBeVisible();

    const routineCard = routinesDrawer
      .locator('article[data-testid^="routine-card-"]')
      .filter({ hasText: routineName });
    await expect(routineCard).toBeVisible();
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
    await routinesDrawer.getByTestId('close-routines-drawer-btn').click();
    await expect(routinesDrawer).toBeHidden();

    const parsedWebhookUrl = new URL(webhookUrl!);
    const releaseTag = `digest-check-${suffix}`;
    const webhookRes = await fetch(
      `${e2eConfig.serverUrl}${parsedWebhookUrl.pathname}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${webhookToken!}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ event: 'overnight', tag: releaseTag }),
      },
    );
    expect(webhookRes.status).toBe(202);

    // Wait for the Routine run to complete in the Thread
    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: releaseTag }),
    ).toBeVisible();

    // Open ActivityDrawer, verify 动态 feed shows the run, then switch to 摘要 and verify summary highlight
    await desktopSidebar.getByTestId('open-activity-drawer-btn').click();
    const activityDrawer = page.getByTestId('activity-drawer');
    await expect(activityDrawer).toBeVisible();
    await expect(
      activityDrawer
        .locator('article[data-testid^="activity-card-"]')
        .filter({ hasText: routineName }),
    ).toBeVisible();

    await activityDrawer.getByTestId('activity-tab-digest').click();
    const digestSection = activityDrawer.getByTestId('activity-digest-section');
    await expect(
      digestSection.getByTestId('digest-pill-succeeded'),
    ).toContainText('1');
    await expect(
      digestSection.getByTestId('digest-highlights-section'),
    ).toBeVisible();

    const highlightCard = digestSection
      .locator('article[data-testid^="digest-highlight-"]')
      .filter({ hasText: routineName });
    await expect(highlightCard).toBeVisible();
    await expect(
      highlightCard.locator('[data-testid^="digest-highlight-summary-"]'),
    ).toContainText(releaseTag);
  });
});
