import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

async function createScriptedRoutine(
  page: Page,
  name: string,
  prompt: string,
): Promise<void> {
  await page
    .getByTestId('chat-input')
    .fill(`[e2e:routine-webhook] ${name} | ${prompt}`);
  await page.getByTestId('chat-send-btn').click();
  await expect(
    page
      .getByTestId('assistant-message-text')
      .filter({ hasText: `Created webhook routine "${name}".` }),
  ).toBeVisible();
}

async function triggerRoutineRunNow(
  page: Page,
  routineName: string,
): Promise<void> {
  const desktopSidebar = page.getByTestId('desktop-sidebar');
  const drawer = page.getByTestId('routines-drawer');
  await desktopSidebar.getByTestId('open-routines-drawer-btn').click();
  await expect(drawer).toBeVisible();
  const routineCard = drawer
    .locator('article[data-testid^="routine-card-"]')
    .filter({ hasText: routineName });
  await expect(routineCard).toBeVisible();
  await routineCard.locator('button[data-testid^="routine-run-now-"]').click();
  await drawer.getByTestId('close-routines-drawer-btn').click();
  await expect(drawer).toBeHidden();
}

test.describe('Web Routine Write Guard', () => {
  test('enforces default-on approval for Routine User Memory & Bot persona writes, never grants session exemption, and persists guard toggle off across reload', async ({
    page,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'rwg',
      displayName: 'Guard Verifier',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const routinesDrawer = page.getByTestId('routines-drawer');
    const activityDrawer = page.getByTestId('activity-drawer');
    const settingsDrawer = page.getByTestId('account-settings-drawer');
    const profileDrawer = page.getByTestId('profile-drawer');
    const inlineApprovalCard = page.getByTestId('execution-approval-card');

    const memoryRoutineName = `Memory Guard ${suffix}`;
    const memoryContent = `Prefers concise morning digest ${suffix}`;
    const personaRoutineName = `Persona Guard ${suffix}`;
    const personaPrompt = `Always reply as guarded E2E specialist ${suffix}.`;

    await createScriptedRoutine(
      page,
      memoryRoutineName,
      `[e2e:memory-save-user] ${memoryContent}`,
    );
    await createScriptedRoutine(
      page,
      personaRoutineName,
      `[e2e:update-bot-persona] ${personaPrompt}`,
    );

    // 1. Default-on guard intercepts Routine User Memory write; both inline card and Attention Inbox
    //    render 仅本次允许 and 拒绝, without 本会话均允许.
    await desktopSidebar.getByTestId('open-routines-drawer-btn').click();
    await expect(routinesDrawer).toBeVisible();

    const writeGuardToggle = routinesDrawer.getByTestId(
      'routine-write-guard-toggle',
    );
    await expect(writeGuardToggle).toHaveAttribute('aria-checked', 'true');
    await routinesDrawer.getByTestId('close-routines-drawer-btn').click();
    await expect(routinesDrawer).toBeHidden();

    await triggerRoutineRunNow(page, memoryRoutineName);

    await expect(inlineApprovalCard).toBeVisible();
    await expect(inlineApprovalCard).toContainText('例程写入');
    await expect(inlineApprovalCard).toContainText(memoryRoutineName);
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-once'),
    ).toHaveText('仅本次允许');
    await expect(inlineApprovalCard.getByTestId('approval-deny')).toHaveText(
      '拒绝',
    );
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-session'),
    ).toHaveCount(0);

    // Verify synced Attention Inbox entry in ActivityDrawer
    await desktopSidebar.getByTestId('open-activity-drawer-btn').click();
    await expect(activityDrawer).toBeVisible();
    const attentionCard = activityDrawer
      .locator('article[data-testid^="attention-card-"]')
      .first();
    await expect(attentionCard).toBeVisible();
    await expect(attentionCard).toContainText('例程写入');
    await expect(
      attentionCard.locator('button[data-testid^="attention-allow-once-"]'),
    ).toHaveText('仅本次允许');
    await expect(
      attentionCard.locator('button[data-testid^="attention-deny-"]'),
    ).toHaveText('拒绝');
    await expect(
      attentionCard.locator('button[data-testid^="attention-allow-session-"]'),
    ).toHaveCount(0);

    // 2. Clicking 拒绝 resolves the approval, keeps User Memory unchanged, and finishes cleanly.
    await inlineApprovalCard.getByTestId('approval-deny').click();
    await expect(inlineApprovalCard).toBeHidden();
    await expect(
      activityDrawer.getByTestId('attention-inbox-empty'),
    ).toBeVisible();
    await activityDrawer.getByTestId('close-activity-drawer-btn').click();
    await expect(activityDrawer).toBeHidden();

    const memoryDeniedMessages = page
      .getByTestId('assistant-message-text')
      .filter({ hasText: 'User memory save failed (APPROVAL_DENIED)' });
    await expect(memoryDeniedMessages).toHaveCount(1);

    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await expect(settingsDrawer.getByTestId('user-memory-empty')).toBeVisible();
    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    // 3. Triggering again and clicking 仅本次允许 persists User Memory and updates UI;
    //    a subsequent run of the SAME Routine still prompts (no session exemption).
    await triggerRoutineRunNow(page, memoryRoutineName);
    await expect(inlineApprovalCard).toBeVisible();
    await inlineApprovalCard.getByTestId('approval-allow-once').click();
    await expect(inlineApprovalCard).toBeHidden();

    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: `Saved user memory: ${memoryContent}` }),
    ).toBeVisible();

    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await expect(settingsDrawer.getByTestId('user-memory-list')).toContainText(
      memoryContent,
    );
    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    // Re-trigger same Routine in same Thread — must prompt again (no session exemption)
    await triggerRoutineRunNow(page, memoryRoutineName);
    await expect(inlineApprovalCard).toBeVisible();
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-session'),
    ).toHaveCount(0);
    await desktopSidebar.getByTestId('open-activity-drawer-btn').click();
    await expect(activityDrawer).toBeVisible();
    const repeatAttentionCard = activityDrawer
      .locator('article[data-testid^="attention-card-"]')
      .first();
    await expect(repeatAttentionCard).toBeVisible();
    await repeatAttentionCard
      .locator('button[data-testid^="attention-deny-"]')
      .click();
    await expect(inlineApprovalCard).toBeHidden();
    await expect(
      activityDrawer.getByTestId('attention-inbox-empty'),
    ).toBeVisible();
    await activityDrawer.getByTestId('close-activity-drawer-btn').click();
    await expect(memoryDeniedMessages).toHaveCount(2);

    // Also confirm Bot persona write is intercepted when guard is on, and denial leaves persona unchanged
    await triggerRoutineRunNow(page, personaRoutineName);
    await expect(inlineApprovalCard).toBeVisible();
    await expect(inlineApprovalCard).toContainText('例程写入');
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-session'),
    ).toHaveCount(0);
    await inlineApprovalCard.getByTestId('approval-deny').click();
    await expect(inlineApprovalCard).toBeHidden();

    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: 'Bot persona update failed (APPROVAL_DENIED)' }),
    ).toBeVisible();

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-system-prompt'),
    ).not.toContainText(personaPrompt);
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // 4. Toggling 后台例程写入保护 off persists across full page reload and lets a subsequent
    //    Routine write succeed without any approval card.
    await desktopSidebar.getByTestId('open-routines-drawer-btn').click();
    await expect(routinesDrawer).toBeVisible();
    await expect(writeGuardToggle).toHaveAttribute('aria-checked', 'true');
    await writeGuardToggle.click();
    await expect(writeGuardToggle).toHaveAttribute('aria-checked', 'false');

    await page.reload();
    await expect(page.getByTestId('chat-input')).toBeVisible();

    await desktopSidebar.getByTestId('open-routines-drawer-btn').click();
    await expect(routinesDrawer).toBeVisible();
    await expect(
      routinesDrawer.getByTestId('routine-write-guard-toggle'),
    ).toHaveAttribute('aria-checked', 'false');
    await routinesDrawer.getByTestId('close-routines-drawer-btn').click();
    await expect(routinesDrawer).toBeHidden();

    await triggerRoutineRunNow(page, personaRoutineName);

    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: `Updated bot persona: ${personaPrompt}` }),
    ).toBeVisible();
    await expect(inlineApprovalCard).toHaveCount(0);

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-system-prompt'),
    ).toContainText(personaPrompt);
  });
});
