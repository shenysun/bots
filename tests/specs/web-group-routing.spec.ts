import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

interface ExpectedGroupReply {
  readonly speaker: string;
  readonly textSubstring: string;
}

async function sendAndWaitForReplyCount(
  page: Page,
  prompt: string,
  expectedAssistantCount: number,
): Promise<void> {
  await page.getByTestId('chat-input').fill(prompt);
  await page.getByTestId('chat-send-btn').click();
  await expect(page.getByTestId('assistant-message')).toHaveCount(
    expectedAssistantCount,
  );
  await expect(page.getByTestId('streaming-turn')).toBeHidden();
}

async function assertAssistantMessagesOrder(
  assistantMessages: Locator,
  expected: readonly ExpectedGroupReply[],
): Promise<void> {
  await expect(assistantMessages).toHaveCount(expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    const item = expected[i]!;
    const msg = assistantMessages.nth(i);
    await expect(msg.getByTestId('group-speaker-bar')).toContainText(
      item.speaker,
    );
    await expect(msg.getByTestId('assistant-message-text')).toContainText(
      item.textSubstring,
    );
  }
}

test.describe('Web Group multi-bot routing (G1 / S6)', () => {
  test('supports derived Bot creation, 3-member Group routing modes, and reload persistence', async ({
    page,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'group-routing',
      displayName: 'Group Tester',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Prime' }),
    ).toBeVisible();

    // 1. Create two derived Bots via Self-Configuration in the default Bot Thread
    await sendAndWaitForReplyCount(
      page,
      '[e2e:create-bot] Coder | Implements TypeScript changes',
      1,
    );
    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: 'Created derived Bot "Coder".' }),
    ).toBeVisible();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Coder' }),
    ).toBeVisible();

    await sendAndWaitForReplyCount(
      page,
      '[e2e:create-bot] Reviewer | Audits release readiness',
      2,
    );
    await expect(
      page
        .getByTestId('assistant-message-text')
        .filter({ hasText: 'Created derived Bot "Reviewer".' }),
    ).toBeVisible();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Reviewer' }),
    ).toBeVisible();

    // 2. Create a 3-member Group via sidebar modal (respecting pre-selected first 2 Bots)
    const groupName = `Release Crew ${suffix}`;
    await desktopSidebar.getByTestId('create-group-btn').click();
    const groupModal = page.getByTestId('group-modal');
    await expect(groupModal).toBeVisible();

    await groupModal.getByTestId('group-name-input').fill(groupName);
    for (const memberName of ['Prime', 'Coder', 'Reviewer']) {
      const option = groupModal
        .getByTestId('group-member-option')
        .filter({ hasText: memberName });
      await expect(option).toBeVisible();
      if ((await option.getAttribute('aria-pressed')) !== 'true') {
        await option.click();
      }
      await expect(option).toHaveAttribute('aria-pressed', 'true');
    }

    await groupModal.getByTestId('group-submit-btn').click();
    await expect(groupModal).toBeHidden();
    await expect(
      desktopSidebar.getByTestId('group-item').filter({ hasText: groupName }),
    ).toBeVisible();
    await expect(page.getByTestId('mention-bar')).toBeVisible();

    const assistantMessages = page.getByTestId('assistant-message');
    const expectedReplies: ExpectedGroupReply[] = [];

    // 3. Reverse-order explicit inline mention: @Reviewer @Coder
    const reverseMentionPrompt = '@Reviewer @Coder Review release plan';
    await sendAndWaitForReplyCount(page, reverseMentionPrompt, 2);
    expectedReplies.push(
      {
        speaker: 'Reviewer',
        textSubstring: `[Reviewer] Scripted reply to: ${reverseMentionPrompt}`,
      },
      {
        speaker: 'Coder',
        textSubstring: `[Coder] Scripted reply to: ${reverseMentionPrompt} (saw: Reviewer)`,
      },
    );
    await assertAssistantMessagesOrder(assistantMessages, expectedReplies);

    // 4. @全员 structured mention pill: all 3 members reply in Group member order
    const mentionAllPill = page.getByTestId('mention-all-pill');
    await mentionAllPill.click();
    await expect(mentionAllPill).toHaveAttribute('aria-pressed', 'true');

    const mentionAllPrompt = 'Share release readiness update';
    await sendAndWaitForReplyCount(page, mentionAllPrompt, 5);
    expectedReplies.push(
      {
        speaker: 'Prime',
        textSubstring: `[Prime] Scripted reply to: ${mentionAllPrompt} (saw: Reviewer, Coder)`,
      },
      {
        speaker: 'Coder',
        textSubstring: `[Coder] Scripted reply to: ${mentionAllPrompt} (saw: Reviewer, Prime)`,
      },
      {
        speaker: 'Reviewer',
        textSubstring: `[Reviewer] Scripted reply to: ${mentionAllPrompt} (saw: Coder, Prime)`,
      },
    );
    await assertAssistantMessagesOrder(assistantMessages, expectedReplies);

    // 5. Unmentioned auto-routing (plain member names without @)
    const autoRoutePrompt =
      'Please have Coder and Reviewer inspect the changelog';
    await sendAndWaitForReplyCount(page, autoRoutePrompt, 7);
    expectedReplies.push(
      {
        speaker: 'Coder',
        textSubstring: `[Coder] Scripted reply to: ${autoRoutePrompt}`,
      },
      {
        speaker: 'Reviewer',
        textSubstring: `[Reviewer] Scripted reply to: ${autoRoutePrompt}`,
      },
    );
    await assertAssistantMessagesOrder(assistantMessages, expectedReplies);

    // 6. Unmentioned fallback routing (no Bot named -> last assistant speaker: Reviewer)
    const fallbackPrompt = 'Any final blocker before we tag the release?';
    await sendAndWaitForReplyCount(page, fallbackPrompt, 8);
    expectedReplies.push({
      speaker: 'Reviewer',
      textSubstring: `[Reviewer] Scripted reply to: ${fallbackPrompt}`,
    });
    await assertAssistantMessagesOrder(assistantMessages, expectedReplies);

    // 7. Reload persistence: reopen Group from desktop sidebar and verify full transcript & speaker bars
    await page.reload();
    const groupSidebarItem = desktopSidebar
      .getByTestId('group-item')
      .filter({ hasText: groupName });
    await expect(groupSidebarItem).toBeVisible();
    await groupSidebarItem.click();

    await assertAssistantMessagesOrder(assistantMessages, expectedReplies);
  });
});
