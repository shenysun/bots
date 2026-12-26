import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

async function sendTurnAndWait(
  page: Page,
  prompt: string,
  expectedReplySubstring: string,
): Promise<void> {
  await page.getByTestId('chat-input').fill(prompt);
  await page.getByTestId('chat-send-btn').click();
  await expect(
    page
      .getByTestId('assistant-message-text')
      .filter({ hasText: expectedReplySubstring })
      .last(),
  ).toBeVisible();
  await expect(page.getByTestId('streaming-turn')).toBeHidden();
}

async function createDerivedBot(
  page: Page,
  desktopSidebar: Locator,
  name: string,
  description: string,
): Promise<void> {
  await sendTurnAndWait(
    page,
    `[e2e:create-bot] ${name} | ${description}`,
    `Created derived Bot "${name}".`,
  );
  await expect(
    desktopSidebar.getByTestId('bot-item').filter({ hasText: name }),
  ).toBeVisible();
}

async function createGroupViaModal(
  page: Page,
  desktopSidebar: Locator,
  groupName: string,
  memberNames: readonly string[],
): Promise<void> {
  await desktopSidebar.getByTestId('create-group-btn').click();
  const groupModal = page.getByTestId('group-modal');
  await expect(groupModal).toBeVisible();

  await groupModal.getByTestId('group-name-input').fill(groupName);
  for (const memberName of memberNames) {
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
}

function sidebarRowFor(
  desktopSidebar: Locator,
  testId: 'bot-item' | 'group-item',
  name: string,
): Locator {
  return desktopSidebar.getByTestId(testId).filter({ hasText: name }).locator('..');
}

async function ensureProfileDrawerOpen(page: Page): Promise<Locator> {
  const drawer = page.getByTestId('profile-drawer');
  if (!(await drawer.isVisible())) {
    await page.getByTestId('open-profile-drawer-btn').click();
  }
  await expect(drawer).toBeVisible();
  return drawer;
}

async function ensureProfileDrawerClosed(page: Page): Promise<void> {
  const drawer = page.getByTestId('profile-drawer');
  if (await drawer.isVisible()) {
    await page.getByTestId('close-profile-drawer-btn').click();
    await expect(drawer).toBeHidden();
  }
}

async function clickSearchHitAndAssertHighlight(
  page: Page,
  desktopSidebar: Locator,
  query: string,
  expectedTitle: string,
  options?: { readonly expectArchivedBadge?: boolean },
): Promise<string> {
  const searchInput = desktopSidebar.getByTestId('sidebar-search-input');
  await searchInput.fill(query);

  const hitsSection = desktopSidebar.getByTestId('sidebar-search-hits');
  await expect(hitsSection).toBeVisible();

  const matchingHit = hitsSection
    .getByTestId('search-hit-item')
    .filter({ hasText: expectedTitle })
    .first();
  await expect(matchingHit).toBeVisible();

  if (options?.expectArchivedBadge) {
    await expect(
      matchingHit.getByTestId('search-hit-archived-badge'),
    ).toBeVisible();
  }

  const messageId = await matchingHit.getAttribute('data-hit-message-id');
  expect(messageId).toBeTruthy();

  await matchingHit.click();

  const targetMessage = page.locator(`[data-message-id="${messageId}"]`);
  await expect(targetMessage).toBeVisible();
  await expect(targetMessage).toHaveAttribute('data-highlighted', 'true');
  return messageId!;
}

test.describe('Web Thread search and archive', () => {
  test('searches English, CJK, and quoted messages across derived Bot and Group and jumps to highlight unopened hits', async ({
    page,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'search',
      displayName: 'Search Verifier',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Prime' }),
    ).toBeVisible();

    // 1. Create a derived Bot and seed an early searchable message + overflowing filler turns
    await createDerivedBot(
      page,
      desktopSidebar,
      'Archivist',
      'Tracks engineering decisions',
    );
    await desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'Archivist' })
      .click();

    const earlyBotPrompt = `Alpha briefing ${suffix} with "quoted-flag" and C:\\work`;
    await sendTurnAndWait(
      page,
      earlyBotPrompt,
      `Scripted reply to: ${earlyBotPrompt}`,
    );

    // Seed enough multi-line messages so chat-scroll-area overflows vertically
    for (let i = 1; i <= 6; i += 1) {
      const fillerPrompt = [
        `Filler log batch ${i} (${suffix})`,
        `Detail line A for batch ${i}`,
        `Detail line B for batch ${i}`,
        `Detail line C for batch ${i}`,
        `Detail line D for batch ${i}`,
      ].join('\n');
      await sendTurnAndWait(
        page,
        fillerPrompt,
        `Scripted reply to: Filler log batch ${i}`,
      );
    }

    // 2. Create a Group and seed a CJK + quoted message
    const groupName = `Search Crew ${suffix}`;
    await createGroupViaModal(page, desktopSidebar, groupName, [
      'Prime',
      'Archivist',
    ]);

    const groupPrompt = `@Archivist 请整理「项目复盘清单-${suffix}」并执行 "npm test"`;
    await sendTurnAndWait(
      page,
      groupPrompt,
      `[Archivist] Scripted reply to: ${groupPrompt}`,
    );

    // 3. Reload so the app lands on Prime and both Archivist and the Group are unopened
    await page.reload();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Prime' }),
    ).toBeVisible();

    // 4. English search -> jump to unopened derived Bot -> verify highlight + scroll-into-view without snapping to bottom
    const botMessageId = await clickSearchHitAndAssertHighlight(
      page,
      desktopSidebar,
      `Alpha briefing ${suffix}`,
      'Archivist',
    );

    await expect
      .poll(async () =>
        page.evaluate((msgId) => {
          const container = document.querySelector<HTMLElement>(
            '[data-testid="chat-scroll-area"]',
          );
          const target = document.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(msgId)}"]`,
          );
          if (!container || !target) {
            return { ready: false };
          }
          const cRect = container.getBoundingClientRect();
          const tRect = target.getBoundingClientRect();
          const maxScrollTop = container.scrollHeight - container.clientHeight;
          const visibleInContainer =
            tRect.top >= cRect.top - 4 && tRect.bottom <= cRect.bottom + 4;
          return {
            ready:
              maxScrollTop > 100 &&
              visibleInContainer &&
              container.scrollTop < maxScrollTop - 20,
            maxScrollTop,
            scrollTop: container.scrollTop,
            visibleInContainer,
          };
        }, botMessageId),
      )
      .toMatchObject({ ready: true });

    // 5. Clear search, then CJK search -> jump to unopened Group -> verify highlight
    await desktopSidebar.getByTestId('sidebar-search-clear-btn').click();
    await expect(
      desktopSidebar.getByTestId('sidebar-search-hits'),
    ).toBeHidden();

    await clickSearchHitAndAssertHighlight(
      page,
      desktopSidebar,
      `项目复盘清单-${suffix}`,
      groupName,
    );

    // 6. Quoted message text search across both derived Bot and Group
    const searchInput = desktopSidebar.getByTestId('sidebar-search-input');
    const hitsSection = desktopSidebar.getByTestId('sidebar-search-hits');

    await searchInput.fill('"quoted-flag"');
    await expect(
      hitsSection.getByTestId('search-hit-item').filter({ hasText: 'Archivist' }).first(),
    ).toBeVisible();

    await searchInput.fill('"npm test"');
    await expect(
      hitsSection.getByTestId('search-hit-item').filter({ hasText: groupName }).first(),
    ).toBeVisible();
  });

  test('archives and unarchives via sidebar and Profile Drawer, protects default Bot, persists across reload, searches archived sessions, and auto-unarchives on send', async ({
    page,
    registerSecret,
  }) => {
    const { suffix } = await registerEmailAccount(page, {
      prefix: 'archive',
      displayName: 'Archive Verifier',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const primeItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'Prime' });
    await expect(primeItem).toBeVisible();

    // 1. Verify default main Bot has no archive control in sidebar or Profile Drawer
    const primeRow = sidebarRowFor(desktopSidebar, 'bot-item', 'Prime');
    await primeRow.hover();
    await expect(primeRow.getByTestId('archive-session-btn')).toHaveCount(0);
    await expect(primeRow.getByTestId('unarchive-session-btn')).toHaveCount(0);

    const primeDrawer = await ensureProfileDrawerOpen(page);
    await expect(primeDrawer.getByTestId('profile-archive-btn')).toHaveCount(0);
    await ensureProfileDrawerClosed(page);

    // 2. Create derived Bot and Group, each with searchable messages
    await createDerivedBot(
      page,
      desktopSidebar,
      'VaultBot',
      'Holds archived notes',
    );
    await desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'VaultBot' })
      .click();
    const vaultPrompt = `Archived vault token 归档检索-${suffix}`;
    await sendTurnAndWait(
      page,
      vaultPrompt,
      `Scripted reply to: ${vaultPrompt}`,
    );

    const groupName = `Archive Crew ${suffix}`;
    await createGroupViaModal(page, desktopSidebar, groupName, [
      'Prime',
      'VaultBot',
    ]);
    const groupPrompt = `@VaultBot Group archive token 群归档-${suffix}`;
    await sendTurnAndWait(
      page,
      groupPrompt,
      `[VaultBot] Scripted reply to: ${groupPrompt}`,
    );

    // 3. Archive & unarchive derived Bot and Group via sidebar
    const vaultRow = sidebarRowFor(desktopSidebar, 'bot-item', 'VaultBot');
    await vaultRow.hover();
    await vaultRow.getByTestId('archive-session-btn').click();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'VaultBot' }),
    ).toBeHidden();
    await expect(desktopSidebar.getByTestId('filter-archived-btn')).toContainText('1');

    const groupRow = sidebarRowFor(desktopSidebar, 'group-item', groupName);
    await groupRow.hover();
    await groupRow.getByTestId('archive-session-btn').click();
    await expect(
      desktopSidebar.getByTestId('group-item').filter({ hasText: groupName }),
    ).toBeHidden();
    await expect(desktopSidebar.getByTestId('filter-archived-btn')).toContainText('2');
    // Archiving the active Group redirects back to active session (no archived banner)
    await expect(page.getByTestId('archived-session-banner')).toBeHidden();

    // Unarchive both from the archived sidebar tab
    await desktopSidebar.getByTestId('filter-archived-btn').click();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'VaultBot' }),
    ).toBeVisible();
    await expect(
      desktopSidebar.getByTestId('group-item').filter({ hasText: groupName }),
    ).toBeVisible();

    await sidebarRowFor(desktopSidebar, 'bot-item', 'VaultBot')
      .getByTestId('unarchive-session-btn')
      .click();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'VaultBot' }),
    ).toBeHidden();
    await expect(desktopSidebar.getByTestId('filter-archived-btn')).toContainText('1');

    await sidebarRowFor(desktopSidebar, 'group-item', groupName)
      .getByTestId('unarchive-session-btn')
      .click();
    await expect(
      desktopSidebar.getByTestId('group-item').filter({ hasText: groupName }),
    ).toBeHidden();

    await desktopSidebar.getByTestId('filter-all-btn').click();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'VaultBot' }),
    ).toBeVisible();
    await expect(
      desktopSidebar.getByTestId('group-item').filter({ hasText: groupName }),
    ).toBeVisible();
    await expect(desktopSidebar.getByTestId('filter-archived-btn')).toBeHidden();

    // 4. Archive & unarchive derived Bot and Group via Profile Drawer
    await desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'VaultBot' })
      .click();
    const drawer = await ensureProfileDrawerOpen(page);
    await expect(drawer.getByTestId('profile-archive-btn')).toHaveText('归档会话');
    await drawer.getByTestId('profile-archive-btn').click();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'VaultBot' }),
    ).toBeHidden();

    await desktopSidebar.getByTestId('filter-archived-btn').click();
    await desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'VaultBot' })
      .click();
    await expect(page.getByTestId('archived-session-banner')).toBeVisible();
    await ensureProfileDrawerOpen(page);
    await expect(drawer.getByTestId('profile-archive-btn')).toHaveText('取消归档');
    await drawer.getByTestId('profile-archive-btn').click();
    await expect(page.getByTestId('archived-session-banner')).toBeHidden();

    await desktopSidebar.getByTestId('filter-all-btn').click();
    await desktopSidebar
      .getByTestId('group-item')
      .filter({ hasText: groupName })
      .click();
    await ensureProfileDrawerOpen(page);
    await expect(drawer.getByTestId('profile-archive-btn')).toHaveText('归档会话');
    await drawer.getByTestId('profile-archive-btn').click();
    await expect(
      desktopSidebar.getByTestId('group-item').filter({ hasText: groupName }),
    ).toBeHidden();

    await desktopSidebar.getByTestId('filter-archived-btn').click();
    await desktopSidebar
      .getByTestId('group-item')
      .filter({ hasText: groupName })
      .click();
    await expect(page.getByTestId('archived-session-banner')).toBeVisible();
    await ensureProfileDrawerOpen(page);
    await expect(drawer.getByTestId('profile-archive-btn')).toHaveText('取消归档');
    await drawer.getByTestId('profile-archive-btn').click();
    await expect(page.getByTestId('archived-session-banner')).toBeHidden();
    await ensureProfileDrawerClosed(page);

    // 5. Archive both again, reload to verify persistence, search inside archived sessions, and auto-unarchive on send
    await desktopSidebar.getByTestId('filter-all-btn').click();
    await sidebarRowFor(desktopSidebar, 'bot-item', 'VaultBot').hover();
    await sidebarRowFor(desktopSidebar, 'bot-item', 'VaultBot')
      .getByTestId('archive-session-btn')
      .click();
    await sidebarRowFor(desktopSidebar, 'group-item', groupName).hover();
    await sidebarRowFor(desktopSidebar, 'group-item', groupName)
      .getByTestId('archive-session-btn')
      .click();
    await expect(desktopSidebar.getByTestId('filter-archived-btn')).toContainText('2');

    await page.reload();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Prime' }),
    ).toBeVisible();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'VaultBot' }),
    ).toBeHidden();
    await expect(
      desktopSidebar.getByTestId('group-item').filter({ hasText: groupName }),
    ).toBeHidden();
    await expect(desktopSidebar.getByTestId('filter-archived-btn')).toContainText('2');

    // Search inside archived derived Bot -> jump -> verify archived banner -> interactive send auto-unarchives
    await clickSearchHitAndAssertHighlight(
      page,
      desktopSidebar,
      `归档检索-${suffix}`,
      'VaultBot',
      { expectArchivedBadge: true },
    );
    await expect(page.getByTestId('archived-session-banner')).toBeVisible();

    await desktopSidebar.getByTestId('sidebar-search-clear-btn').click();
    const wakeBotPrompt = `Interactive wake up VaultBot ${suffix}`;
    await sendTurnAndWait(
      page,
      wakeBotPrompt,
      `Scripted reply to: ${wakeBotPrompt}`,
    );
    await expect(page.getByTestId('archived-session-banner')).toBeHidden();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'VaultBot' }),
    ).toBeVisible();
    await expect(desktopSidebar.getByTestId('filter-archived-btn')).toContainText('1');

    // Search inside archived Group -> jump -> verify archived banner -> interactive send auto-unarchives
    await clickSearchHitAndAssertHighlight(
      page,
      desktopSidebar,
      `群归档-${suffix}`,
      groupName,
      { expectArchivedBadge: true },
    );
    await expect(page.getByTestId('archived-session-banner')).toBeVisible();

    await desktopSidebar.getByTestId('sidebar-search-clear-btn').click();
    const wakeGroupPrompt = `@VaultBot Interactive wake up Group ${suffix}`;
    await sendTurnAndWait(
      page,
      wakeGroupPrompt,
      `[VaultBot] Scripted reply to: ${wakeGroupPrompt}`,
    );
    await expect(page.getByTestId('archived-session-banner')).toBeHidden();
    await expect(
      desktopSidebar.getByTestId('group-item').filter({ hasText: groupName }),
    ).toBeVisible();
    await expect(desktopSidebar.getByTestId('filter-archived-btn')).toBeHidden();
  });
});
