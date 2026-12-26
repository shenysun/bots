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

test.describe('Web per-Bot MCP connector scoping & truthful status', () => {
  test('scopes a connector to Bot A, verifies Profile Drawer status/approvalMode and Bot B empty state, toggles scope in ConnectorModal, and persists across reload', async ({
    page,
    registerSecret,
  }) => {
    await registerEmailAccount(page, {
      prefix: 'mcp-scoping',
      displayName: 'MCP Scoping Tester',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const primeSidebarItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'Prime' });
    await expect(primeSidebarItem).toBeVisible();

    // 1. Create Bot B (Ops Bot) alongside default Prime (Bot A)
    const createOpsReply = await sendAndAwaitReply(
      page,
      '[e2e:create-bot] Ops Bot | Handles production operations',
      1,
    );
    expect(createOpsReply).toContain('Ops Bot');
    const opsBotSidebarItem = desktopSidebar
      .getByTestId('bot-item')
      .filter({ hasText: 'Ops Bot' });
    await expect(opsBotSidebarItem).toBeVisible();

    // 2. Create an account-level connector via ConnectorModal (defaults to unmounted)
    await desktopSidebar.getByTestId('open-connectors-modal-btn').click();
    const connectorModal = page.getByTestId('connector-modal');
    await expect(connectorModal).toBeVisible();

    await connectorModal.getByTestId('connector-custom-add-btn').click();
    await connectorModal.getByTestId('connector-name-input').fill('Deploy MCP');
    await connectorModal
      .getByTestId('connector-url-input')
      .fill('http://127.0.0.1:1/mcp');
    await connectorModal.getByTestId('connector-add-header-btn').click();
    await connectorModal
      .getByTestId('connector-header-key-0')
      .fill('X-Workspace');
    await connectorModal
      .getByTestId('connector-header-value-0')
      .fill('ops-e2e');
    await connectorModal.getByTestId('connector-advanced-toggle').click();
    await connectorModal
      .getByTestId('connector-transport-select')
      .selectOption('http');
    await connectorModal
      .getByTestId('connector-approval-select')
      .selectOption('always_ask');
    await connectorModal.getByTestId('connector-submit-btn').click();

    const connectorCard = connectorModal
      .locator('[data-testid^="connector-card-"]')
      .filter({ hasText: 'Deploy MCP' });
    await expect(connectorCard).toBeVisible();
    const cardTestId = (await connectorCard.getAttribute('data-testid')) ?? '';
    const connectorId = cardTestId.replace(/^connector-card-/, '');
    expect(connectorId).toBeTruthy();

    // Unmounted by default with truthful active status
    await expect(
      connectorCard.getByTestId(`connector-mounted-empty-${connectorId}`),
    ).toHaveText('未挂载');
    await expect(
      connectorCard.getByTestId(`connector-status-badge-${connectorId}`),
    ).toHaveText('已生效');
    await expect(
      connectorCard.getByTestId(`connector-status-dot-${connectorId}`),
    ).toHaveClass(/\bbg-ok\b/);

    // 3. Scope the connector to Prime (Bot A) while leaving Ops Bot (Bot B) unmounted
    const primeToggle = connectorCard
      .locator(`[data-testid^="connector-bot-toggle-${connectorId}-"]`)
      .filter({ hasText: 'Prime' });
    const opsToggle = connectorCard
      .locator(`[data-testid^="connector-bot-toggle-${connectorId}-"]`)
      .filter({ hasText: 'Ops Bot' });

    const primeToggleTestId =
      (await primeToggle.getAttribute('data-testid')) ?? '';
    const opsToggleTestId =
      (await opsToggle.getAttribute('data-testid')) ?? '';
    const primeBotId = primeToggleTestId.replace(
      `connector-bot-toggle-${connectorId}-`,
      '',
    );
    const opsBotId = opsToggleTestId.replace(
      `connector-bot-toggle-${connectorId}-`,
      '',
    );
    expect(primeBotId).toBeTruthy();
    expect(opsBotId).toBeTruthy();

    await expect(primeToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(opsToggle).toHaveAttribute('aria-pressed', 'false');

    await primeToggle.click();
    await expect(primeToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(opsToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(
      connectorCard.getByTestId(
        `connector-mounted-bot-badge-${connectorId}-${primeBotId}`,
      ),
    ).toHaveText('Prime');
    await expect(
      connectorCard.getByTestId(
        `connector-mounted-bot-badge-${connectorId}-${opsBotId}`,
      ),
    ).toBeHidden();

    await connectorModal.getByTestId('close-connector-modal-btn').click();
    await expect(connectorModal).toBeHidden();

    // 4. Inspect Prime (Bot A) in Profile Drawer: truthful status, approvalMode, read-only
    await page.getByTestId('open-profile-drawer-btn').click();
    const profileDrawer = page.getByTestId('profile-drawer');
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-count'),
    ).toHaveText('1 / 1');
    const primeConnectorCard = profileDrawer.getByTestId(
      `bot-connector-badge-${connectorId}`,
    );
    await expect(primeConnectorCard).toBeVisible();
    await expect(
      primeConnectorCard.getByTestId(`bot-connector-status-dot-${connectorId}`),
    ).toHaveClass(/\bbg-ok\b/);
    await expect(
      primeConnectorCard.getByTestId(`bot-connector-status-${connectorId}`),
    ).toHaveText('已生效');
    await expect(
      primeConnectorCard.getByTestId(`bot-connector-approval-${connectorId}`),
    ).toHaveText('每次审批');
    await expect(
      profileDrawer.getByTestId(`bot-connector-toggle-${connectorId}`),
    ).toHaveCount(0);
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // 5. Switch to Ops Bot (Bot B) and confirm empty state in Profile Drawer
    await opsBotSidebarItem.click();
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-count'),
    ).toHaveText('0 / 1');
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-empty'),
    ).toBeVisible();
    await expect(
      profileDrawer.getByTestId(`bot-connector-badge-${connectorId}`),
    ).toBeHidden();

    // 6. Open ConnectorModal via Profile Drawer shortcut and move scope from Prime -> Ops Bot
    await profileDrawer
      .getByTestId('profile-drawer-manage-connectors-btn')
      .click();
    await expect(profileDrawer).toBeHidden();
    await expect(connectorModal).toBeVisible();

    await opsToggle.click();
    await expect(opsToggle).toHaveAttribute('aria-pressed', 'true');
    await primeToggle.click();
    await expect(primeToggle).toHaveAttribute('aria-pressed', 'false');

    await expect(
      connectorCard.getByTestId(
        `connector-mounted-bot-badge-${connectorId}-${opsBotId}`,
      ),
    ).toHaveText('Ops Bot');
    await expect(
      connectorCard.getByTestId(
        `connector-mounted-bot-badge-${connectorId}-${primeBotId}`,
      ),
    ).toBeHidden();

    // Verify truthful status reflects disabled -> enabled transition in ConnectorModal
    await connectorCard
      .getByTestId(`connector-enable-toggle-${connectorId}`)
      .click();
    await expect(
      connectorCard.getByTestId(`connector-status-badge-${connectorId}`),
    ).toHaveText('已停用');
    await expect(
      connectorCard.getByTestId(`connector-status-dot-${connectorId}`),
    ).toHaveClass(/\bbg-ink-muted\b/);
    await connectorCard
      .getByTestId(`connector-enable-toggle-${connectorId}`)
      .click();
    await expect(
      connectorCard.getByTestId(`connector-status-badge-${connectorId}`),
    ).toHaveText('已生效');
    await expect(
      connectorCard.getByTestId(`connector-status-dot-${connectorId}`),
    ).toHaveClass(/\bbg-ok\b/);

    await connectorModal.getByTestId('close-connector-modal-btn').click();
    await expect(connectorModal).toBeHidden();

    // 7. Reload page and verify per-Bot scoping persists for both Prime and Ops Bot
    await page.reload();
    await expect(primeSidebarItem).toBeVisible();
    await expect(opsBotSidebarItem).toBeVisible();

    // Default Prime thread remains unmounted
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-count'),
    ).toHaveText('0 / 1');
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-empty'),
    ).toBeVisible();
    await profileDrawer.getByTestId('close-profile-drawer-btn').click();
    await expect(profileDrawer).toBeHidden();

    // Ops Bot remains mounted with truthful status and approvalMode
    await opsBotSidebarItem.click();
    await page.getByTestId('open-profile-drawer-btn').click();
    await expect(profileDrawer).toBeVisible();
    await expect(
      profileDrawer.getByTestId('profile-drawer-connectors-count'),
    ).toHaveText('1 / 1');
    const opsConnectorCard = profileDrawer.getByTestId(
      `bot-connector-badge-${connectorId}`,
    );
    await expect(opsConnectorCard).toBeVisible();
    await expect(
      opsConnectorCard.getByTestId(`bot-connector-status-${connectorId}`),
    ).toHaveText('已生效');
    await expect(
      opsConnectorCard.getByTestId(`bot-connector-approval-${connectorId}`),
    ).toHaveText('每次审批');
  });
});
