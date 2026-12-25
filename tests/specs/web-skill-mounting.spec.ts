import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

async function sendAndAwaitReply(
  page: Page,
  prompt: string,
  expectedAssistantCount: number,
): Promise<string> {
  const assistantMessages = page.getByTestId('assistant-message');
  await page.getByTestId('chat-input').fill(prompt);
  await page.getByTestId('chat-send-btn').click();
  await expect(assistantMessages).toHaveCount(expectedAssistantCount);
  await expect(page.getByTestId('streaming-turn')).toBeHidden();
  return (
    (await assistantMessages
      .nth(expectedAssistantCount - 1)
      .getByTestId('assistant-message-text')
      .textContent()) ?? ''
  ).trim();
}

function extractCfgBasename(probeReply: string): string {
  const match = /cfg=([^\s,)]+)/.exec(probeReply);
  expect(
    match?.[1],
    `Expected cfg=<dirBasename> in skill probe reply: ${probeReply}`,
  ).toBeTruthy();
  return match![1]!;
}

test.describe('Web Skill mounting, authoring & materialization (G2 / S7)', () => {
  test('authors, previews, materializes, updates, multi-mounts, reloads, unmounts, and deletes a Skill', async ({
    page,
    registerSecret,
  }) => {
    await registerEmailAccount(page, {
      prefix: 'skill-mounting',
      displayName: 'Skill Tester',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Prime' }),
    ).toBeVisible();

    let primeReplies = 0;
    let opsReplies = 0;

    const skillName = 'Release Checklist';
    const skillSlug = 'release-checklist';
    const skillDescription = 'Verify preflight checks before tagging a release';
    const v1Body =
      '# Release Checklist v1\nRun pnpm check before tagging the release.';
    const v2Body =
      '# Release Checklist v2\nRun pnpm check and verify canary health metrics.';

    // 1. Authoring via Self-Configuration & Profile Drawer + SkillPreviewModal inspection
    const createReply = await sendAndAwaitReply(
      page,
      `[e2e:skill-create] ${skillName} | ${skillDescription} | ${v1Body}`,
      ++primeReplies,
    );
    expect(createReply).toContain(skillName);
    expect(createReply).toContain(skillSlug);

    await page.getByTestId('open-profile-drawer-btn').click();
    const profileDrawer = page.getByTestId('profile-drawer');
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills'),
    ).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-count'),
    ).toHaveText('1');

    const profileSkillItem = profileDrawer
      .locator('[data-testid^="profile-skill-item-"]')
      .filter({ hasText: skillName });
    await expect(profileSkillItem).toBeVisible();
    const profileSkillTestId =
      (await profileSkillItem.getAttribute('data-testid')) ?? '';
    const skillId = profileSkillTestId.replace(/^profile-skill-item-/, '');
    expect(skillId).toBeTruthy();

    await profileSkillItem.click();
    const previewModal = page.getByTestId('skill-preview-modal');
    await expect(previewModal).toBeVisible();
    await expect(previewModal.getByTestId('skill-preview-name')).toHaveText(
      skillName,
    );
    await expect(previewModal.getByTestId('skill-preview-slug')).toHaveText(
      skillSlug,
    );
    await expect(
      previewModal.getByTestId('skill-preview-content'),
    ).toContainText('Release Checklist v1');
    await expect(
      previewModal.getByTestId('skill-preview-content'),
    ).toContainText('Run pnpm check before tagging the release.');

    await previewModal.getByTestId('skill-preview-close-btn').click();
    await expect(previewModal).toBeHidden();
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // 2. Materialization & update across turns (ADR-0016 scripted seam)
    const probeV1Reply = await sendAndAwaitReply(
      page,
      '[e2e:skill-probe]',
      ++primeReplies,
    );
    const cfg1 = extractCfgBasename(probeV1Reply);
    expect(probeV1Reply).toContain(`${skillSlug}=`);
    expect(probeV1Reply).toContain('Release Checklist v1');
    expect(probeV1Reply).toContain('Run pnpm check before tagging the release.');

    const updateReply = await sendAndAwaitReply(
      page,
      `[e2e:skill-update] ${skillSlug} | ${v2Body}`,
      ++primeReplies,
    );
    expect(updateReply).toContain(skillSlug);

    const probeV2Reply = await sendAndAwaitReply(
      page,
      '[e2e:skill-probe]',
      ++primeReplies,
    );
    const cfg2 = extractCfgBasename(probeV2Reply);
    expect(cfg2).not.toBe(cfg1);
    expect(probeV2Reply).toContain(`${skillSlug}=`);
    expect(probeV2Reply).toContain('Release Checklist v2');
    expect(probeV2Reply).toContain('verify canary health metrics.');
    expect(probeV2Reply).not.toContain('Release Checklist v1');

    // 3. Multi-Bot mount & AccountSettingsDrawer badges
    const createOpsReply = await sendAndAwaitReply(
      page,
      '[e2e:create-bot] Ops Bot | Handles production operations',
      ++primeReplies,
    );
    expect(createOpsReply).toContain('Ops Bot');
    const opsBotSidebarItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'Ops Bot' });
    await expect(opsBotSidebarItem).toBeVisible();

    const mountOpsReply = await sendAndAwaitReply(
      page,
      `[e2e:skill-mount] Ops Bot | ${skillSlug}`,
      ++primeReplies,
    );
    expect(mountOpsReply).toContain('Ops Bot');
    expect(mountOpsReply).toContain(skillSlug);

    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    const settingsDrawer = page.getByTestId('account-settings-drawer');
    await expect(settingsDrawer).toBeVisible();
    await expect(
      settingsDrawer.getByTestId('account-skills-section'),
    ).toBeVisible();
    const accountSkillItem = settingsDrawer.getByTestId(
      `account-skill-item-${skillId}`,
    );
    await expect(accountSkillItem).toBeVisible();

    const botBadges = accountSkillItem.locator(
      `[data-testid^="account-skill-bot-badge-${skillId}-"]`,
    );
    await expect(botBadges).toHaveCount(2);
    await expect(accountSkillItem).toContainText('Prime');
    await expect(accountSkillItem).toContainText('Ops Bot');

    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    // Switch to Ops Bot and confirm Profile Drawer + skill probe
    await opsBotSidebarItem.click();
    await expect(page.getByTestId('assistant-message')).toHaveCount(opsReplies);

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-count'),
    ).toHaveText('1');
    await expect(
      profileDrawer.getByTestId(`profile-skill-item-${skillId}`),
    ).toBeVisible();
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    const opsProbeReply = await sendAndAwaitReply(
      page,
      '[e2e:skill-probe]',
      ++opsReplies,
    );
    extractCfgBasename(opsProbeReply);
    expect(opsProbeReply).toContain(`${skillSlug}=`);
    expect(opsProbeReply).toContain('Release Checklist v2');

    // 4. Reload persistence (returns to default Prime Bot Thread)
    await page.reload();
    await expect(
      desktopSidebar.getByTestId('bot-item').filter({ hasText: 'Ops Bot' }),
    ).toBeVisible();
    await expect(page.getByTestId('assistant-message')).toHaveCount(
      primeReplies,
    );

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-count'),
    ).toHaveText('1');
    await expect(
      profileDrawer.getByTestId(`profile-skill-item-${skillId}`),
    ).toBeVisible();
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await expect(accountSkillItem).toBeVisible();
    await expect(botBadges).toHaveCount(2);
    await expect(accountSkillItem).toContainText('Prime');
    await expect(accountSkillItem).toContainText('Ops Bot');
    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    const probeAfterReloadReply = await sendAndAwaitReply(
      page,
      '[e2e:skill-probe]',
      ++primeReplies,
    );
    const cfgBeforeUnmount = extractCfgBasename(probeAfterReloadReply);
    expect(probeAfterReloadReply).toContain(`${skillSlug}=`);
    expect(probeAfterReloadReply).toContain('Release Checklist v2');

    // 5. Unmount isolation: unmount from Prime while Ops Bot stays mounted
    const unmountReply = await sendAndAwaitReply(
      page,
      '[e2e:skill-mount] self | none',
      ++primeReplies,
    );
    expect(unmountReply).toContain('none');

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-empty'),
    ).toBeVisible();
    await expect(
      profileDrawer.getByTestId(`profile-skill-item-${skillId}`),
    ).toBeHidden();
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    const probeAfterUnmountReply = await sendAndAwaitReply(
      page,
      '[e2e:skill-probe]',
      ++primeReplies,
    );
    const cfgAfterUnmount = extractCfgBasename(probeAfterUnmountReply);
    expect(cfgAfterUnmount).not.toBe(cfgBeforeUnmount);
    expect(probeAfterUnmountReply).toBe(
      `Mounted skills: none (cfg=${cfgAfterUnmount}, files=none)`,
    );

    // Confirm Ops Bot still has the Skill mounted
    await opsBotSidebarItem.click();
    await expect(page.getByTestId('assistant-message')).toHaveCount(opsReplies);
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId(`profile-skill-item-${skillId}`),
    ).toBeVisible();
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // 6. Account drawer two-step delete (skills.delete WS RPC)
    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await settingsDrawer
      .getByTestId(`account-skill-delete-${skillId}`)
      .click();
    await expect(
      settingsDrawer.getByTestId(`account-skill-delete-confirm-bar-${skillId}`),
    ).toBeVisible();
    await settingsDrawer
      .getByTestId(`account-skill-delete-confirm-${skillId}`)
      .click();
    await expect(
      settingsDrawer.getByTestId('account-skills-empty'),
    ).toBeVisible();
    await settingsDrawer.getByTestId('close-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeHidden();

    // Verify Ops Bot Profile Drawer and disk probe both reflect deletion
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-empty'),
    ).toBeVisible();
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    const opsProbeAfterDeleteReply = await sendAndAwaitReply(
      page,
      '[e2e:skill-probe]',
      ++opsReplies,
    );
    const cfgOpsAfterDelete = extractCfgBasename(opsProbeAfterDeleteReply);
    expect(opsProbeAfterDeleteReply).toBe(
      `Mounted skills: none (cfg=${cfgOpsAfterDelete}, files=none)`,
    );
  });
});
