import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

async function sendPrompt(page: Page, prompt: string): Promise<void> {
  await page.getByTestId('chat-input').fill(prompt);
  await page.getByTestId('chat-send-btn').click();
}

test.describe('Web Run Budget Caps & Loop Circuit Breaker (S9)', () => {
  test('configures Bot budget caps via Self-Configuration, enforces step-cap Continue & Stop across Attention Inbox and inline card, and persists step-cap & zero-tool spend-cap banners across reload', async ({
    page,
    registerSecret,
  }) => {
    await registerEmailAccount(page, {
      prefix: 'budget',
      displayName: 'Budget Verifier',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const profileDrawer = page.getByTestId('profile-drawer');
    const activityDrawer = page.getByTestId('activity-drawer');
    const inlineApprovalCard = page.getByTestId('execution-approval-card');

    // 1. Configure Bot Run Budget caps via Self-Configuration and inspect read-only badges in Profile Drawer
    await sendPrompt(page, '[e2e:budget-config-bot] 2 | 0.25');
    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({
          hasText: 'Updated bot budget caps: maxSteps=2, maxSpendUsd=0.25.',
        }),
    ).toBeVisible();
    await expect(page.getByTestId('streaming-turn')).toBeHidden();

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    const capabilitiesSection = profileDrawer.getByTestId(
      'profile-drawer-capabilities',
    );
    await expect(
      capabilitiesSection.getByTestId('capability-max-steps'),
    ).toHaveText('步数上限：2 步');
    await expect(
      capabilitiesSection.getByTestId('capability-max-spend'),
    ).toHaveText('费用上限：$0.25');
    await expect(capabilitiesSection.locator('input, select')).toHaveCount(0);
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // 2. Trigger a real step-cap pause (2/2), inspect BOTH inline ExecutionApprovalCard and
    //    ActivityDrawer Attention Inbox, click Continue to grant +2 steps, then Stop at 4/4.
    await sendPrompt(page, '[e2e:budget-steps] 5');

    await expect(inlineApprovalCard).toBeVisible();
    await expect(inlineApprovalCard).toContainText('运行预算');
    await expect(inlineApprovalCard).toContainText('2/2');
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-once'),
    ).toHaveText('继续执行');
    await expect(inlineApprovalCard.getByTestId('approval-deny')).toHaveText(
      '停止运行',
    );
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-session'),
    ).toHaveCount(0);

    await desktopSidebar.getByTestId('open-activity-drawer-btn').click();
    await expect(activityDrawer).toBeVisible();
    const attentionCard = activityDrawer
      .locator('article[data-testid^="attention-card-"]')
      .first();
    await expect(attentionCard).toBeVisible();
    await expect(attentionCard).toContainText('运行预算');
    await expect(attentionCard).toContainText('2/2');
    await expect(
      attentionCard.locator('button[data-testid^="attention-allow-once-"]'),
    ).toHaveText('继续执行');
    await expect(
      attentionCard.locator('button[data-testid^="attention-deny-"]'),
    ).toHaveText('停止运行');
    await expect(
      attentionCard.locator('button[data-testid^="attention-allow-session-"]'),
    ).toHaveCount(0);

    // Click Continue in Attention Inbox; run resumes and pauses again at 4/4
    await attentionCard
      .locator('button[data-testid^="attention-allow-once-"]')
      .click();

    await expect(inlineApprovalCard).toContainText('4/4');
    await expect(attentionCard).toContainText('4/4');
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-session'),
    ).toHaveCount(0);

    // Click Stop on inline ExecutionApprovalCard; run halts cleanly
    await inlineApprovalCard.getByTestId('approval-deny').click();
    await expect(inlineApprovalCard).toBeHidden();
    await expect(
      activityDrawer.getByTestId('attention-inbox-empty'),
    ).toBeVisible();
    await expect(page.getByTestId('streaming-turn')).toBeHidden();
    await activityDrawer.getByTestId('close-activity-drawer-btn').click();
    await expect(activityDrawer).toBeHidden();

    const stepStopBanner = page
      .getByTestId('run-trace-budget-stop')
      .filter({ hasText: '达到步数上限' });
    await expect(stepStopBanner).toHaveCount(1);
    await expect(stepStopBanner).toContainText('预算熔断');
    await expect(stepStopBanner).toContainText('4 / 4 步');
    await expect(stepStopBanner).toContainText('4/4 tool calls');

    // 3. Trigger a zero-tool-call spend-cap stop and verify live RunTraceCard without tool toggle
    await sendPrompt(page, '[e2e:budget-spend-zero] 0.30');
    await expect(page.getByTestId('streaming-turn')).toBeHidden();

    const spendStopCard = page
      .getByTestId('run-trace-card')
      .filter({ hasText: '达到费用上限' });
    await expect(spendStopCard).toHaveCount(1);
    await expect(spendStopCard.getByTestId('run-trace-toggle')).toHaveCount(0);
    const spendStopBanner = spendStopCard.getByTestId('run-trace-budget-stop');
    await expect(spendStopBanner).toBeVisible();
    await expect(spendStopBanner).toContainText('预算熔断');
    await expect(spendStopBanner).toContainText('达到费用上限');
    await expect(spendStopBanner).toContainText('0 / 2 步');
    await expect(spendStopBanner).toContainText('估算费用 $0.30 / $0.25');

    // 4. Reload the page and confirm BOTH budget-stop banners and Bot badges persist
    await page.reload();
    await expect(page.getByTestId('chat-input')).toBeVisible();

    const persistedStepBanner = page
      .getByTestId('run-trace-budget-stop')
      .filter({ hasText: '达到步数上限' });
    await expect(persistedStepBanner).toHaveCount(1);
    await expect(persistedStepBanner).toContainText('4 / 4 步');

    const persistedSpendCard = page
      .getByTestId('run-trace-card')
      .filter({ hasText: '达到费用上限' });
    await expect(persistedSpendCard).toHaveCount(1);
    await expect(
      persistedSpendCard.getByTestId('run-trace-toggle'),
    ).toHaveCount(0);
    await expect(
      persistedSpendCard.getByTestId('run-trace-budget-stop'),
    ).toContainText('0 / 2 步');
    await expect(
      persistedSpendCard.getByTestId('run-trace-budget-stop'),
    ).toContainText('估算费用 $0.30 / $0.25');

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('capability-max-steps'),
    ).toHaveText('步数上限：2 步');
    await expect(
      profileDrawer.getByTestId('capability-max-spend'),
    ).toHaveText('费用上限：$0.25');
  });

  test('configures Routine budget caps, renders read-only badges in RoutinesDrawer, settles budget_stopped in Activity Feed, and supports Jump-to-Session and Retry', async ({
    page,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'budget-rt',
      displayName: 'Routine Budget Verifier',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const routinesDrawer = page.getByTestId('routines-drawer');
    const activityDrawer = page.getByTestId('activity-drawer');

    const opsBotName = `Ops Bot ${suffix}`;
    const routineName = `Budget Watch ${suffix}`;

    // Create a derived Bot so Jump-to-Session visibly switches threads back to Prime
    await sendPrompt(
      page,
      `[e2e:create-bot] ${opsBotName} | Secondary thread for jump verification`,
    );
    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: `Created derived Bot "${opsBotName}".` }),
    ).toBeVisible();
    const opsBotItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: opsBotName });
    await expect(opsBotItem).toBeVisible();

    // Create a budgeted Routine via Self-Configuration
    await sendPrompt(
      page,
      `[e2e:budget-routine] ${routineName} | 1 | 0.50 | [e2e:budget-spend-zero] 0.60`,
    );
    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: `Created budgeted routine "${routineName}".` }),
    ).toBeVisible();

    // Open RoutinesDrawer, verify read-only budget pills, and trigger the Routine
    await desktopSidebar.getByTestId('open-routines-drawer-btn').click();
    await expect(routinesDrawer).toBeVisible();

    const routineCard = routinesDrawer
      .locator('article[data-testid^="routine-card-"]')
      .filter({ hasText: routineName });
    await expect(routineCard).toBeVisible();
    await expect(
      routineCard.locator('[data-testid^="routine-max-steps-"]'),
    ).toHaveText('步数上限：1 步');
    await expect(
      routineCard.locator('[data-testid^="routine-max-spend-"]'),
    ).toHaveText('费用上限：$0.50');
    await expect(routineCard.locator('input, select')).toHaveCount(0);

    await routineCard.locator('button[data-testid^="routine-run-now-"]').click();
    await expect(
      routineCard.locator('[data-testid^="routine-status-"]'),
    ).toHaveText('预算熔断');
    await routinesDrawer.getByTestId('close-routines-drawer-btn').click();
    await expect(routinesDrawer).toBeHidden();

    // Bound Prime Thread shows the Routine badge and zero-tool spend-cap banner
    const routineBadges = page
      .getByTestId('routine-message-badge')
      .filter({ hasText: routineName });
    await expect(routineBadges).toHaveCount(1);
    const spendStopBanners = page
      .getByTestId('run-trace-budget-stop')
      .filter({ hasText: '达到费用上限' });
    await expect(spendStopBanners).toHaveCount(1);
    await expect(spendStopBanners.first()).toContainText('估算费用 $0.60 / $0.50');

    // Switch away to Ops Bot, then inspect Activity Feed -> Jump-to-Session -> Retry
    await opsBotItem.click();
    await expect(routineBadges).toHaveCount(0);

    await desktopSidebar.getByTestId('open-activity-drawer-btn').click();
    await expect(activityDrawer).toBeVisible();

    const activityCards = activityDrawer
      .locator('article[data-testid^="activity-card-"]')
      .filter({ hasText: routineName });
    await expect(activityCards).toHaveCount(1);
    const firstActivityCard = activityCards.first();
    await expect(
      firstActivityCard.locator('[data-testid^="activity-status-"]'),
    ).toHaveText('预算熔断');
    await expect(
      firstActivityCard.locator('[data-testid^="activity-message-"]'),
    ).toContainText('$0.50');

    // Jump-to-Session closes ActivityDrawer and switches back to Prime's Thread
    await firstActivityCard
      .locator('button[data-testid^="activity-jump-"]')
      .click();
    await expect(activityDrawer).toBeHidden();
    await expect(routineBadges).toHaveCount(1);
    await expect(spendStopBanners).toHaveCount(1);

    // Re-open ActivityDrawer and click Retry to dispatch a second Routine run
    await desktopSidebar.getByTestId('open-activity-drawer-btn').click();
    await expect(activityDrawer).toBeVisible();
    await activityCards
      .first()
      .locator('button[data-testid^="activity-retry-"]')
      .click();

    await expect(activityCards).toHaveCount(2);
    await expect(
      activityCards.first().locator('[data-testid^="activity-status-"]'),
    ).toHaveText('预算熔断');
    await expect(routineBadges).toHaveCount(2);
    await expect(spendStopBanners).toHaveCount(2);
    await activityDrawer.getByTestId('close-activity-drawer-btn').click();
    await expect(activityDrawer).toBeHidden();

    // Reload and confirm both Routine budget-stopped runs persist in Thread and Activity Feed
    await page.reload();
    await expect(page.getByTestId('chat-input')).toBeVisible();
    await expect(routineBadges).toHaveCount(2);
    await expect(spendStopBanners).toHaveCount(2);

    await desktopSidebar.getByTestId('open-activity-drawer-btn').click();
    await expect(activityDrawer).toBeVisible();
    await expect(activityCards).toHaveCount(2);
    await expect(
      activityCards.first().locator('[data-testid^="activity-status-"]'),
    ).toHaveText('预算熔断');
  });
});
