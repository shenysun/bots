import { readFile } from 'node:fs/promises';
import type { Download, Page } from '@playwright/test';
import {
  parsePortableBundleText,
  serializePortableBundleYaml,
} from '@bots/server/testing';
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

async function readDownloadText(download: Download): Promise<string> {
  const filePath = await download.path();
  expect(filePath, 'Expected Playwright download to save to disk').toBeTruthy();
  return readFile(filePath!, 'utf8');
}

function extractTopLevelYamlKeys(yamlText: string): string[] {
  return yamlText
    .split(/\r?\n/)
    .map((line) => /^([a-zA-Z0-9_]+):/.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
}

test.describe('Web Workspace Bundle export, edit & re-import (S10)', () => {
  test('exports single Bot and full workspace YAML, validates structure and privacy, edits and merges workspace, and clones single Bot without mutating original', async ({
    page,
    registerSecret,
  }) => {
    const { suffix, password } = await registerEmailAccount(page, {
      prefix: 'portability',
      displayName: 'Portability Tester',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const profileDrawer = page.getByTestId('profile-drawer');
    const settingsDrawer = page.getByTestId('account-settings-drawer');
    const exportDialog = page.getByTestId('export-bundle-dialog');
    const importDialog = page.getByTestId('import-bundle-dialog');

    const primeSidebarItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'Prime' });
    await expect(primeSidebarItem).toBeVisible();

    let primeReplies = 0;
    let architectReplies = 0;

    // 1. Seed workspace: derived Bot (Model Tier + Run Budget + custom prompt),
    //    private user & bot memories (must be excluded from export), mounted Skill,
    //    Group, Webhook Routine, and non-secret MCP Connector declaration.
    const architectV1Prompt =
      'You are Architect v1, responsible for resilient release design.';
    const architectV2Prompt =
      'You are Architect v2, focused on zero-downtime rollouts.';
    const privateUserMemory = `Private user preference never export ${suffix}`;
    const privateBotMemory = `Private bot note internal hint ${suffix}`;
    const connectorSecretValue = `portability-hdr-secret-${suffix}`;
    registerSecret(connectorSecretValue);

    const createBotReply = await sendAndAwaitReply(
      page,
      `[e2e:create-bot] Architect | Designs release architecture | ${architectV1Prompt}`,
      ++primeReplies,
    );
    expect(createBotReply).toContain('Architect');

    const saveUserMemoryReply = await sendAndAwaitReply(
      page,
      `[e2e:memory-save-user] ${privateUserMemory}`,
      ++primeReplies,
    );
    expect(saveUserMemoryReply).toContain(privateUserMemory);

    const architectSidebarItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: /^Architect/ });
    await expect(architectSidebarItem).toBeVisible();

    // Switch to Architect to configure Model Tier, Run Budget, private Bot memory, Skill, and Routine
    await architectSidebarItem.click();
    await expect(page.getByTestId('assistant-message')).toHaveCount(0);

    const configReply = await sendAndAwaitReply(
      page,
      '[e2e:budget-config-bot] 6 | 1.50 | deep',
      ++architectReplies,
    );
    expect(configReply).toBe(
      'Updated bot budget caps: maxSteps=6, maxSpendUsd=1.5, modelTier=deep.',
    );

    const saveBotMemoryReply = await sendAndAwaitReply(
      page,
      `[e2e:memory-save] bot | ${privateBotMemory}`,
      ++architectReplies,
    );
    expect(saveBotMemoryReply).toContain(privateBotMemory);

    const skillName = 'Deploy Runbook';
    const skillSlug = 'deploy-runbook';
    const skillV1Content =
      '# Deploy Runbook v1\nVerify staging health before promoting.';
    const skillV2Content =
      '# Deploy Runbook v2\nCheck canary error budget and rollback plan.';
    const skillCreateReply = await sendAndAwaitReply(
      page,
      `[e2e:skill-create] ${skillName} | Step-by-step release checklist | ${skillV1Content}`,
      ++architectReplies,
    );
    expect(skillCreateReply).toContain(skillName);
    expect(skillCreateReply).toContain(skillSlug);

    const routineName = `Nightly Audit ${suffix}`;
    const routineReply = await sendAndAwaitReply(
      page,
      `[e2e:routine-webhook] ${routineName} | Summarize nightly release readiness`,
      ++architectReplies,
    );
    expect(routineReply).toContain(`Created webhook routine "${routineName}".`);

    // Create a Group containing Prime and Architect
    const groupName = `Release Squad ${suffix}`;
    await desktopSidebar.getByTestId('create-group-btn').click();
    const groupModal = page.getByTestId('group-modal');
    await expect(groupModal).toBeVisible();
    await groupModal.getByTestId('group-name-input').fill(groupName);
    for (const memberName of ['Prime', 'Architect']) {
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

    // Create a public-URL MCP Connector with an encrypted header and mount it on Architect
    const connectorName = 'Docs MCP';
    const connectorRawUrl = 'https://mcp.invalid/v1/tools?debug=1#frag';
    const connectorSanitizedUrl = 'https://mcp.invalid/v1/tools';
    await desktopSidebar.getByTestId('open-connectors-modal-btn').click();
    const connectorModal = page.getByTestId('connector-modal');
    await expect(connectorModal).toBeVisible();
    await connectorModal.getByTestId('connector-custom-add-btn').click();
    await connectorModal
      .getByTestId('connector-name-input')
      .fill(connectorName);
    await connectorModal
      .getByTestId('connector-url-input')
      .fill(connectorRawUrl);
    await connectorModal.getByTestId('connector-add-header-btn').click();
    await connectorModal
      .getByTestId('connector-header-key-0')
      .fill('X-Api-Token');
    await connectorModal
      .getByTestId('connector-header-value-0')
      .fill(connectorSecretValue);
    await connectorModal.getByTestId('connector-advanced-toggle').click();
    await connectorModal
      .getByTestId('connector-transport-select')
      .selectOption('http');
    await connectorModal
      .getByTestId('connector-approval-select')
      .selectOption('write_only');
    await connectorModal.getByTestId('connector-submit-btn').click();

    const connectorCard = connectorModal
      .locator('[data-testid^="connector-card-"]')
      .filter({ hasText: connectorName });
    await expect(connectorCard).toBeVisible();
    const connectorId = (
      (await connectorCard.getAttribute('data-testid')) ?? ''
    ).replace(/^connector-card-/, '');
    expect(connectorId).toBeTruthy();

    const architectConnectorToggle = connectorCard
      .locator(`[data-testid^="connector-bot-toggle-${connectorId}-"]`)
      .filter({ hasText: 'Architect' });
    await architectConnectorToggle.click();
    await expect(architectConnectorToggle).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await connectorModal.getByTestId('close-connector-modal-btn').click();
    await expect(connectorModal).toBeHidden();

    // 2. Single-Bot export from ProfileDrawer (ProfileExportAction -> ExportBundleDialog)
    await architectSidebarItem.click();
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('capability-model-tier'),
    ).toHaveText('模型档位：Deep');
    await expect(
      profileDrawer.getByTestId('capability-max-steps'),
    ).toHaveText('步数上限：6 步');
    await expect(
      profileDrawer.getByTestId('capability-max-spend'),
    ).toHaveText('费用上限：$1.50');
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-count'),
    ).toHaveText('1');
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-count'),
    ).toHaveText('1 / 1');

    await profileDrawer.getByTestId('profile-export-btn').click();
    await expect(exportDialog).toBeVisible();
    await expect(exportDialog.getByTestId('export-bundle-size')).toBeVisible();
    await expect(exportDialog.getByTestId('export-bundle-blockers')).toBeHidden();
    await expect(exportDialog.getByTestId('export-count-bots')).toContainText('1');
    await expect(exportDialog.getByTestId('export-count-skills')).toContainText('1');
    await expect(exportDialog.getByTestId('export-count-groups')).toContainText('0');
    await expect(exportDialog.getByTestId('export-count-routines')).toContainText('1');
    await expect(exportDialog.getByTestId('export-count-connectors')).toContainText('1');
    await expect(exportDialog.getByTestId('export-count-secrets')).toContainText('0');

    const [singleBotDownload] = await Promise.all([
      page.waitForEvent('download'),
      exportDialog.getByTestId('export-bundle-download-btn').click(),
    ]);
    expect(singleBotDownload.suggestedFilename()).toBe('bot-architect.yaml');
    const singleBotYaml = await readDownloadText(singleBotDownload);

    await exportDialog.getByTestId('export-bundle-close-btn').click();
    await expect(exportDialog).toBeHidden();

    // 3. Full workspace export from AccountSettingsDrawer (PortabilitySection -> ExportBundleDialog)
    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await expect(
      settingsDrawer.getByTestId('portability-section'),
    ).toBeVisible();
    await settingsDrawer.getByTestId('workspace-export-btn').click();
    await expect(exportDialog).toBeVisible();
    await expect(exportDialog.getByTestId('export-bundle-blockers')).toBeHidden();
    await expect(exportDialog.getByTestId('export-count-bots')).toContainText('2');
    await expect(exportDialog.getByTestId('export-count-skills')).toContainText('1');
    await expect(exportDialog.getByTestId('export-count-groups')).toContainText('1');
    await expect(exportDialog.getByTestId('export-count-routines')).toContainText('1');
    await expect(exportDialog.getByTestId('export-count-connectors')).toContainText('1');
    await expect(exportDialog.getByTestId('export-count-secrets')).toContainText('0');

    const [workspaceDownload] = await Promise.all([
      page.waitForEvent('download'),
      exportDialog.getByTestId('export-bundle-download-btn').click(),
    ]);
    expect(workspaceDownload.suggestedFilename()).toBe('bots-workspace.yaml');
    const workspaceYaml = await readDownloadText(workspaceDownload);

    await exportDialog.getByTestId('export-bundle-close-btn').click();
    await expect(exportDialog).toBeHidden();

    // 4. Structural YAML assertions & privacy/secret redaction checks
    const expectedTopKeys = [
      'schemaVersion',
      'scope',
      'bots',
      'skills',
      'groups',
      'routines',
      'connectors',
      'secrets',
    ];
    expect(extractTopLevelYamlKeys(singleBotYaml)).toEqual(expectedTopKeys);
    expect(extractTopLevelYamlKeys(workspaceYaml)).toEqual(expectedTopKeys);

    const parsedSingle = parsePortableBundleText(singleBotYaml).bundle;
    expect(parsedSingle.schemaVersion).toBe(1);
    expect(parsedSingle.scope).toBe('bot');
    expect(parsedSingle.bots).toHaveLength(1);
    expect(parsedSingle.skills).toHaveLength(1);
    expect(parsedSingle.groups).toHaveLength(0);
    expect(parsedSingle.routines).toHaveLength(1);
    expect(parsedSingle.connectors).toHaveLength(1);
    expect(parsedSingle.secrets).toHaveLength(0);

    const parsedWorkspace = parsePortableBundleText(workspaceYaml).bundle;
    expect(parsedWorkspace.schemaVersion).toBe(1);
    expect(parsedWorkspace.scope).toBe('workspace');
    expect(parsedWorkspace.bots.map((b) => b.key)).toEqual([
      'default',
      'architect',
    ]);
    expect(parsedWorkspace.skills.map((s) => s.slug)).toEqual([skillSlug]);
    expect(parsedWorkspace.groups).toHaveLength(1);
    expect(parsedWorkspace.groups[0]?.name).toBe(groupName);
    expect(parsedWorkspace.routines).toHaveLength(1);
    expect(parsedWorkspace.routines[0]?.name).toBe(routineName);
    expect(parsedWorkspace.connectors).toHaveLength(1);
    expect(parsedWorkspace.connectors[0]?.url).toBe(connectorSanitizedUrl);

    const exportedArchitect = parsedWorkspace.bots.find(
      (b) => b.key === 'architect',
    );
    expect(exportedArchitect?.modelTier).toBe('deep');
    expect(exportedArchitect?.maxSteps).toBe(6);
    expect(exportedArchitect?.maxSpendUsd).toBe(1.5);
    expect(exportedArchitect?.skillSlugs).toEqual([skillSlug]);
    expect(exportedArchitect?.connectorSlugs).toEqual(['docs_mcp']);

    // Assert zero leakage of private memories, tokens, or secret headers in both exports
    for (const rawYaml of [singleBotYaml, workspaceYaml]) {
      expect(rawYaml).not.toContain(privateUserMemory);
      expect(rawYaml).not.toContain(privateBotMemory);
      expect(rawYaml).not.toContain(connectorSecretValue);
      expect(rawYaml).not.toContain(password);
      expect(rawYaml).not.toContain('X-Api-Token');
      expect(rawYaml).not.toContain('debug=1');
      expect(rawYaml).not.toContain('memoryNotes');
      expect(rawYaml).not.toContain('encryptedHeaders');
      expect(rawYaml).not.toContain('webhookTokenHash');
      expect(rawYaml).not.toContain('sdkSessionId');
      expect(rawYaml).not.toContain('rtk_');
    }

    // 5. Edit downloaded workspace YAML (update Bot prompt + Skill content, add new Skill)
    //    and upload via ImportBundleDialog in merge mode
    const newSkillSlug = 'rollback-guide';
    const newSkillName = 'Rollback Guide';
    const newSkillContent =
      '# Rollback Guide\nRevert traffic shift within 60 seconds.';

    const editedWorkspaceBundle = {
      ...parsedWorkspace,
      bots: parsedWorkspace.bots.map((bot) =>
        bot.key === 'architect'
          ? {
              ...bot,
              systemPrompt: architectV2Prompt,
              skillSlugs: [skillSlug, newSkillSlug],
            }
          : bot,
      ),
      skills: [
        ...parsedWorkspace.skills.map((skill) =>
          skill.slug === skillSlug
            ? { ...skill, content: skillV2Content }
            : skill,
        ),
        {
          slug: newSkillSlug,
          name: newSkillName,
          description: 'Fast rollback checklist',
          content: newSkillContent,
        },
      ].sort((a, b) => a.slug.localeCompare(b.slug)),
    };
    const editedWorkspaceYaml = serializePortableBundleYaml(
      editedWorkspaceBundle,
    );

    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await settingsDrawer.getByTestId('workspace-import-btn').click();
    await expect(importDialog).toBeVisible();

    await importDialog.getByTestId('import-file-input').setInputFiles({
      name: 'bots-workspace-edited.yaml',
      mimeType: 'text/yaml',
      buffer: Buffer.from(editedWorkspaceYaml, 'utf8'),
    });

    await expect(importDialog.getByTestId('import-diff-summary')).toBeVisible();
    await expect(
      importDialog.getByTestId('import-mode-merge-btn'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(
      importDialog.getByTestId('import-mode-clone-btn'),
    ).toHaveAttribute('aria-pressed', 'false');
    await expect(importDialog.getByTestId('import-diff-bots')).toContainText(
      'Architect',
    );
    await expect(importDialog.getByTestId('import-diff-bots')).toContainText(
      newSkillSlug,
    );
    await expect(importDialog.getByTestId('import-diff-skills')).toContainText(
      skillSlug,
    );
    await expect(importDialog.getByTestId('import-diff-skills')).toContainText(
      newSkillSlug,
    );
    await expect(importDialog.getByTestId('import-diff-groups')).toContainText(
      groupName,
    );
    await expect(importDialog.getByTestId('import-diff-routines')).toContainText(
      routineName,
    );

    await importDialog.getByTestId('import-apply-btn').click();
    await expect(importDialog.getByTestId('import-result-panel')).toBeVisible();
    await expect(
      importDialog.getByTestId('import-success-banner'),
    ).toContainText('合并更新');
    const mergeChecklist = importDialog.getByTestId('import-post-checklist');
    await expect(mergeChecklist).toBeVisible();
    await expect(
      mergeChecklist.getByTestId('import-checklist-connectors'),
    ).toContainText(connectorName);
    await expect(
      mergeChecklist.getByTestId('import-checklist-connectors'),
    ).toContainText('账号已存在');

    await importDialog.getByTestId('import-done-btn').click();
    await expect(importDialog).toBeHidden();

    // Reload browser page and confirm merged updates persisted
    await page.reload();
    const architectItemAfterMerge = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: /^Architect$/ });
    await expect(architectItemAfterMerge).toBeVisible();
    await architectItemAfterMerge.click();

    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-system-prompt'),
    ).toContainText(architectV2Prompt);
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-count'),
    ).toHaveText('2');
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-count'),
    ).toHaveText('1 / 1');

    // Inspect both updated and newly added Skills in SkillPreviewModal
    const previewModal = page.getByTestId('skill-preview-modal');
    await profileDrawer
      .locator('[data-testid^="profile-skill-item-"]')
      .filter({ hasText: skillName })
      .click();
    await expect(previewModal).toBeVisible();
    await expect(previewModal.getByTestId('skill-preview-slug')).toHaveText(
      skillSlug,
    );
    await expect(
      previewModal.getByTestId('skill-preview-content'),
    ).toContainText('Deploy Runbook v2');
    await expect(
      previewModal.getByTestId('skill-preview-content'),
    ).toContainText('Check canary error budget and rollback plan.');
    await previewModal.getByTestId('skill-preview-close-btn').click();
    await expect(previewModal).toBeHidden();

    await profileDrawer
      .locator('[data-testid^="profile-skill-item-"]')
      .filter({ hasText: newSkillName })
      .click();
    await expect(previewModal).toBeVisible();
    await expect(previewModal.getByTestId('skill-preview-slug')).toHaveText(
      newSkillSlug,
    );
    await expect(
      previewModal.getByTestId('skill-preview-content'),
    ).toContainText('Revert traffic shift within 60 seconds.');
    await previewModal.getByTestId('skill-preview-close-btn').click();
    await expect(previewModal).toBeHidden();

    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // 6. Upload single-Bot YAML in clone mode: verify default clone selection,
    //    apply, reload, and verify collision-safe Bot & deduplicated Skill without mutating original
    await desktopSidebar.getByTestId('open-settings-drawer-btn').click();
    await expect(settingsDrawer).toBeVisible();
    await settingsDrawer.getByTestId('workspace-import-btn').click();
    await expect(importDialog).toBeVisible();

    await importDialog.getByTestId('import-file-input').setInputFiles({
      name: 'bot-architect.yaml',
      mimeType: 'text/yaml',
      buffer: Buffer.from(singleBotYaml, 'utf8'),
    });

    await expect(importDialog.getByTestId('import-diff-summary')).toBeVisible();
    await expect(
      importDialog.getByTestId('import-mode-clone-btn'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(
      importDialog.getByTestId('import-mode-merge-btn'),
    ).toHaveAttribute('aria-pressed', 'false');
    await expect(importDialog.getByTestId('import-diff-bots')).toContainText(
      'Architect → Architect (Copy)',
    );
    await expect(importDialog.getByTestId('import-diff-skills')).toContainText(
      `${skillSlug} → ${skillSlug}-2`,
    );
    await expect(importDialog.getByTestId('import-diff-routines')).toContainText(
      '新建默认停用',
    );

    await importDialog.getByTestId('import-apply-btn').click();
    await expect(importDialog.getByTestId('import-result-panel')).toBeVisible();
    await expect(
      importDialog.getByTestId('import-success-banner'),
    ).toContainText('克隆新建');
    const cloneChecklist = importDialog.getByTestId('import-post-checklist');
    await expect(
      cloneChecklist.getByTestId('import-checklist-connectors'),
    ).toContainText(connectorName);
    await expect(
      cloneChecklist.getByTestId('import-checklist-webhooks'),
    ).toContainText(routineName);

    await importDialog.getByTestId('import-done-btn').click();
    await expect(importDialog).toBeHidden();

    // Reload and verify cloned Bot + deduplicated Skill + zero connector auto-mount + intact original
    await page.reload();
    const clonedBotItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'Architect (Copy)' });
    const originalBotItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: /^Architect$/ });
    await expect(clonedBotItem).toBeVisible();
    await expect(originalBotItem).toBeVisible();

    await clonedBotItem.click();
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(profileDrawer.getByTestId('profile-drawer-name')).toHaveText(
      'Architect (Copy)',
    );
    await expect(profileDrawer.getByTestId('profile-drawer-role')).toHaveText(
      '专项 Bot',
    );
    await expect(
      profileDrawer.getByTestId('capability-model-tier'),
    ).toHaveText('模型档位：Deep');
    await expect(
      profileDrawer.getByTestId('capability-max-steps'),
    ).toHaveText('步数上限：6 步');
    await expect(
      profileDrawer.getByTestId('capability-max-spend'),
    ).toHaveText('费用上限：$1.50');
    await expect(
      profileDrawer.getByTestId('profile-drawer-system-prompt'),
    ).toContainText(architectV1Prompt);
    // Cloned Bot must never auto-mount existing account connectors
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-count'),
    ).toHaveText('0 / 1');
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-empty'),
    ).toBeVisible();
    // Deduplicated Skill slug (deploy-runbook-2) with original v1 content
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-count'),
    ).toHaveText('1');
    await profileDrawer
      .locator('[data-testid^="profile-skill-item-"]')
      .filter({ hasText: skillName })
      .click();
    await expect(previewModal).toBeVisible();
    await expect(previewModal.getByTestId('skill-preview-slug')).toHaveText(
      `${skillSlug}-2`,
    );
    await expect(
      previewModal.getByTestId('skill-preview-content'),
    ).toContainText('Deploy Runbook v1');
    await previewModal.getByTestId('skill-preview-close-btn').click();
    await expect(previewModal).toBeHidden();
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // Confirm original Architect was NOT mutated by the clone import
    await originalBotItem.click();
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-system-prompt'),
    ).toContainText(architectV2Prompt);
    await expect(
      profileDrawer.getByTestId('profile-drawer-skills-count'),
    ).toHaveText('2');
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-count'),
    ).toHaveText('1 / 1');
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // Confirm cloned Webhook Routine exists on Architect (Copy) and is disabled by default
    await desktopSidebar.getByTestId('open-routines-drawer-btn').click();
    const routinesDrawer = page.getByTestId('routines-drawer');
    await expect(routinesDrawer).toBeVisible();
    const clonedRoutineCard = routinesDrawer
      .locator('article[data-testid^="routine-card-"]')
      .filter({ hasText: routineName })
      .filter({ hasText: 'Architect (Copy)' });
    await expect(clonedRoutineCard).toBeVisible();
    await expect(
      clonedRoutineCard.locator('button[data-testid^="routine-toggle-"]'),
    ).toHaveAttribute('aria-checked', 'false');
  });
});
