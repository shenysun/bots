import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

async function awaitAssistantTurn(
  page: Page,
  expectedAssistantCount: number,
): Promise<{ readonly turn: Locator; readonly text: string }> {
  const assistantMessages = page.getByTestId('assistant-message');
  await expect(assistantMessages).toHaveCount(expectedAssistantCount);
  await expect(page.getByTestId('streaming-turn')).toBeHidden();
  const turn = assistantMessages.nth(expectedAssistantCount - 1);
  const text = (
    (await turn.getByTestId('assistant-message-text').textContent()) ?? ''
  ).trim();
  return { turn, text };
}

async function assertStoredProfileDefaults(page: Page): Promise<void> {
  await page.getByTestId('open-profile-drawer-btn').click();
  const profileDrawer = page.getByTestId('profile-drawer');
  await expect(profileDrawer).toBeVisible();
  await expect(
    profileDrawer.getByTestId('capability-target-preference'),
  ).toHaveText('运行环境：自动选择');
  await expect(
    profileDrawer.getByTestId('capability-model-tier'),
  ).toHaveText('模型档位：Default');
  await expect(
    profileDrawer.getByTestId('profile-drawer-skills-count'),
  ).toHaveText('1');
  await profileDrawer.getByTestId('close-profile-drawer-btn').click();
  await expect(profileDrawer).toBeHidden();
}

test.describe('Web composer slash command palette', () => {
  test('supports / palette navigation, /help strip, removable /tier + /target cloud chips without mutating stored Bot defaults, /skill invocation, and /etc/hosts pass-through', async ({
    page,
    registerSecret,
  }) => {
    await registerEmailAccount(page, {
      prefix: 'slash-commands',
      displayName: 'Slash Tester',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Prime' }),
    ).toBeVisible();

    const chatInput = page.getByTestId('chat-input');
    const autocomplete = page.getByTestId('mention-autocomplete');
    const autocompleteItems = autocomplete.getByTestId(
      'mention-autocomplete-item',
    );
    const helpStrip = page.getByTestId('composer-slash-help');
    const chipsBar = page.getByTestId('composer-slash-chips');
    let expectedReplies = 0;

    // 1. Seed a mounted Skill via the existing scripted Self-Configuration flow.
    const skillName = 'Release Checklist';
    const skillSlug = 'release-checklist';
    await chatInput.fill(
      `[e2e:skill-create] ${skillName} | Verify preflight checks | # Release Checklist\nRun pnpm check before tagging.`,
    );
    await page.getByTestId('chat-send-btn').click();
    const seededTurn = await awaitAssistantTurn(page, ++expectedReplies);
    expect(seededTurn.text).toContain(skillName);
    expect(seededTurn.text).toContain(skillSlug);

    // Confirm baseline persisted Profile Drawer badges before any per-turn override.
    await assertStoredProfileDefaults(page);

    // 2. Typing `/` opens the reused MentionAutocomplete popover with /skill, /target, /tier, /help.
    await chatInput.click();
    await chatInput.pressSequentially('/');
    await expect(autocomplete).toBeVisible();
    await expect(autocomplete).toHaveAttribute('aria-label', '斜杠指令建议');
    await expect(autocompleteItems).toHaveCount(4);
    await expect(autocompleteItems.nth(0)).toContainText('/skill');
    await expect(autocompleteItems.nth(0)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(autocompleteItems.nth(1)).toContainText('/target');
    await expect(autocompleteItems.nth(2)).toContainText('/tier');
    await expect(autocompleteItems.nth(3)).toContainText('/help');

    // 3. Selecting `/help` via keyboard opens the dismissible inline reference strip without sending a message.
    await chatInput.press('ArrowDown');
    await chatInput.press('ArrowDown');
    await chatInput.press('ArrowDown');
    await expect(autocompleteItems.nth(3)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await chatInput.press('Enter');

    await expect(helpStrip).toBeVisible();
    await expect(helpStrip).toContainText('/skill');
    await expect(helpStrip).toContainText('/target');
    await expect(helpStrip).toContainText('/tier');
    await expect(helpStrip).toContainText('/help');
    await expect(autocomplete).toBeHidden();
    await expect(chatInput).toHaveValue('');
    await expect(page.getByTestId('assistant-message')).toHaveCount(
      expectedReplies,
    );

    await helpStrip.getByTestId('composer-slash-help-dismiss').click();
    await expect(helpStrip).toBeHidden();

    // 4. Selecting `/tier` and `/target cloud` via keyboard attaches removable per-turn chips,
    //    submits over real WS + server orchestrator + in-memory Cloud Sandbox, resets chips,
    //    and leaves stored Profile Drawer badges unchanged.
    await chatInput.click();
    await chatInput.pressSequentially('/');
    await expect(autocomplete).toBeVisible();
    await chatInput.press('ArrowDown'); // -> /target
    await chatInput.press('ArrowDown'); // -> /tier
    await expect(autocompleteItems.nth(2)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await chatInput.press('Enter'); // enters Stage 2: `/tier `
    await expect(chatInput).toHaveValue('/tier ');
    await expect(autocompleteItems.nth(0)).toContainText('fast');
    await chatInput.press('Enter'); // attaches `/tier Fast` chip

    const tierChip = page.getByTestId('composer-slash-chip-tier');
    await expect(tierChip).toBeVisible();
    await expect(tierChip).toContainText('/tier Fast');
    await expect(chatInput).toHaveValue('');

    // Verify chip is removable via its remove button, then re-attach via keyboard.
    await page.getByTestId('composer-slash-chip-remove-tier').click();
    await expect(tierChip).toBeHidden();
    await expect(chipsBar).toBeHidden();

    await chatInput.click();
    await chatInput.pressSequentially('/ti');
    await expect(autocompleteItems).toHaveCount(1);
    await expect(autocompleteItems.nth(0)).toContainText('/tier');
    await chatInput.press('Enter');
    await expect(autocompleteItems.nth(0)).toContainText('fast');
    await chatInput.press('Enter');
    await expect(tierChip).toBeVisible();
    await expect(tierChip).toContainText('/tier Fast');

    // Attach `/target cloud` via keyboard.
    await chatInput.pressSequentially('/');
    await expect(autocomplete).toBeVisible();
    await chatInput.press('ArrowDown'); // -> /target
    await expect(autocompleteItems.nth(1)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await chatInput.press('Enter'); // enters Stage 2: `/target `
    await expect(chatInput).toHaveValue('/target ');
    await expect(autocompleteItems.nth(1)).toContainText('cloud');
    await chatInput.press('ArrowDown'); // -> cloud
    await expect(autocompleteItems.nth(1)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await chatInput.press('Enter'); // attaches `/target 仅云端` chip

    const targetChip = page.getByTestId('composer-slash-chip-target');
    await expect(targetChip).toBeVisible();
    await expect(targetChip).toContainText('/target 仅云端');
    await expect(tierChip).toBeVisible();
    await expect(chatInput).toHaveValue('');

    // Submit a turn exercising the in-memory Cloud Sandbox driver with both overrides attached.
    const cloudShellPrompt = '[e2e:shell] echo slash-cloud-ok';
    await chatInput.fill(cloudShellPrompt);
    await chatInput.press('Enter');

    // Chips reset immediately after send.
    await expect(chipsBar).toBeHidden();
    await expect(tierChip).toBeHidden();
    await expect(targetChip).toBeHidden();

    const cloudTurn = await awaitAssistantTurn(page, ++expectedReplies);
    const cloudUserMsg = page.getByTestId('user-message').last();
    await expect(cloudUserMsg).toContainText(cloudShellPrompt);
    await expect(cloudUserMsg).not.toContainText('/tier');
    await expect(cloudUserMsg).not.toContainText('/target');
    expect(cloudTurn.text).toContain('Shell executed:');
    expect(cloudTurn.text).toContain('executed:echo slash-cloud-ok');
    await expect(cloudTurn.turn.getByTestId('run-trace-target')).toHaveText(
      'Cloud Sandbox',
    );
    // Stored Profile Drawer badges remain untouched after per-turn overrides.
    await assertStoredProfileDefaults(page);

    // 5. Invoking the seeded mounted `/skill` from the palette submits and completes cleanly.
    //    (Scripted E2E inference verifies composer -> WS -> server completion;
    //    `# Runtime Context` directive delivery is verified in server seam tests.)
    await chatInput.click();
    await chatInput.pressSequentially('/');
    await expect(autocomplete).toBeVisible();
    await expect(autocompleteItems.nth(0)).toContainText('/skill');
    await expect(autocompleteItems.nth(0)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await chatInput.press('Enter'); // enters Stage 2: `/skill `
    await expect(chatInput).toHaveValue('/skill ');
    await expect(autocompleteItems).toHaveCount(1);
    await expect(autocompleteItems.nth(0)).toContainText(skillSlug);
    await chatInput.press('Enter'); // attaches `/skill release-checklist` chip

    const skillChip = page.getByTestId('composer-slash-chip-skill');
    await expect(skillChip).toBeVisible();
    await expect(skillChip).toContainText(`/skill ${skillSlug}`);
    await expect(chatInput).toHaveValue('');
    await expect(page.getByTestId('chat-send-btn')).toBeEnabled();

    await chatInput.press('Enter');
    await expect(chipsBar).toBeHidden();

    const skillTurn = await awaitAssistantTurn(page, ++expectedReplies);
    expect(skillTurn.text).toBe(`Scripted reply to: /skill ${skillSlug}`);

    // 6. Typing `/etc/hosts` and pressing Enter sends `/etc/hosts` unmodified as a normal message.
    await chatInput.click();
    await chatInput.pressSequentially('/etc/hosts');
    await expect(autocomplete).toBeHidden();
    await chatInput.press('Enter');

    const passthroughTurn = await awaitAssistantTurn(page, ++expectedReplies);
    await expect(page.getByTestId('user-message').last()).toContainText(
      '/etc/hosts',
    );
    expect(passthroughTurn.text).toBe('Scripted reply to: /etc/hosts');
  });
});
