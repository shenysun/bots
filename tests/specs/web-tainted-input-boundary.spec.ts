import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/web.js';
import { registerEmailAccount } from '../kit/auth-helpers.js';

const CONNECTOR_NAME = 'Deploy MCP';
const CONNECTOR_SLUG = 'deploy_mcp';
const TOOL_NAME = 'deploy_release';
const QUALIFIED_TOOL_NAME = `mcp__${CONNECTOR_SLUG}__${TOOL_NAME}`;

async function submitChatPrompt(page: Page, prompt: string): Promise<void> {
  await page.getByTestId('chat-input').fill(prompt);
  await page.getByTestId('chat-send-btn').click();
}

async function expectAssistantReplyAt(
  page: Page,
  expectedCount: number,
  expectedText: string,
): Promise<void> {
  const assistantMessages = page.getByTestId('assistant-message');
  await expect(assistantMessages).toHaveCount(expectedCount);
  await expect(page.getByTestId('streaming-turn')).toBeHidden();
  await expect(
    assistantMessages
      .nth(expectedCount - 1)
      .getByTestId('assistant-message-text'),
  ).toContainText(expectedText);
}

test.describe('Web tainted-input authority boundary', () => {
  test('enforces clean -> allow_for_session reuse -> tainted forced allow_once -> clean reuse across inline card and Attention Inbox', async ({
    page,
    registerSecret,
  }) => {
    await registerEmailAccount(page, {
      prefix: 'tainted-boundary',
      displayName: 'Taint Boundary Tester',
      registerSecret,
    });

    const desktopSidebar = page.getByTestId('desktop-sidebar');
    const connectorModal = page.getByTestId('connector-modal');
    const activityDrawer = page.getByTestId('activity-drawer');
    const inlineApprovalCard = page.getByTestId('execution-approval-card');

    // 1. Create custom HTTP MCP connector (always_ask) and explicitly mount to default Prime Bot
    await desktopSidebar.getByTestId('open-connectors-modal-btn').click();
    await expect(connectorModal).toBeVisible();

    await connectorModal.getByTestId('connector-custom-add-btn').click();
    await connectorModal
      .getByTestId('connector-name-input')
      .fill(CONNECTOR_NAME);
    await connectorModal
      .getByTestId('connector-url-input')
      .fill('http://127.0.0.1:1/mcp');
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
      .filter({ hasText: CONNECTOR_NAME });
    await expect(connectorCard).toBeVisible();
    const cardTestId = (await connectorCard.getAttribute('data-testid')) ?? '';
    const connectorId = cardTestId.replace(/^connector-card-/, '');
    expect(connectorId).toBeTruthy();

    const primeToggle = connectorCard
      .locator(`[data-testid^="connector-bot-toggle-${connectorId}-"]`)
      .filter({ hasText: 'Prime' });
    await expect(primeToggle).toHaveAttribute('aria-pressed', 'false');
    await primeToggle.click();
    await expect(primeToggle).toHaveAttribute('aria-pressed', 'true');

    await connectorModal.getByTestId('close-connector-modal-btn').click();
    await expect(connectorModal).toBeHidden();

    // 2. Clean turn 1: prompts with all 3 decisions and no taint banner; grant allow_for_session
    await submitChatPrompt(
      page,
      `[e2e:mcp-call] ${CONNECTOR_SLUG} | ${TOOL_NAME}`,
    );
    await expect(inlineApprovalCard).toBeVisible();
    await expect(
      inlineApprovalCard.getByTestId('approval-taint-banner'),
    ).toHaveCount(0);
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-once'),
    ).toHaveText('仅本次允许');
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-session'),
    ).toHaveText('本会话均允许');
    await expect(inlineApprovalCard.getByTestId('approval-deny')).toHaveText(
      '拒绝',
    );

    await inlineApprovalCard.getByTestId('approval-allow-session').click();
    await expect(inlineApprovalCard).toBeHidden();
    await expectAssistantReplyAt(
      page,
      1,
      `MCP call allowed: ${QUALIFIED_TOOL_NAME}`,
    );

    // 3. Clean turn 2: allow_for_session completes with zero approval prompt
    await submitChatPrompt(
      page,
      `[e2e:mcp-call] ${CONNECTOR_SLUG} | ${TOOL_NAME}`,
    );
    await expectAssistantReplyAt(
      page,
      2,
      `MCP call allowed: ${QUALIFIED_TOOL_NAME}`,
    );
    await expect(inlineApprovalCard).toHaveCount(0);

    // 4. Tainted turn 3: bypasses allow_for_session, shows Chinese taint banner and omits session button
    //    in both inline ExecutionApprovalCard and synced ActivityDrawer Attention Inbox
    await submitChatPrompt(
      page,
      `[e2e:taint-mcp-call] browser | ${CONNECTOR_SLUG} | ${TOOL_NAME}`,
    );
    await expect(inlineApprovalCard).toBeVisible();
    const inlineTaintBanner = inlineApprovalCard.getByTestId(
      'approval-taint-banner',
    );
    await expect(inlineTaintBanner).toBeVisible();
    await expect(inlineTaintBanner).toContainText('网页浏览内容');
    await expect(
      inlineApprovalCard.getByTestId('approval-allow-once'),
    ).toHaveText('仅本次允许');
    await expect(inlineApprovalCard.getByTestId('approval-deny')).toHaveText(
      '拒绝',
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
    const attentionTaintBanner = attentionCard.locator(
      '[data-testid^="attention-taint-banner-"]',
    );
    await expect(attentionTaintBanner).toBeVisible();
    await expect(attentionTaintBanner).toContainText('网页浏览内容');
    await expect(
      attentionCard.locator('button[data-testid^="attention-allow-once-"]'),
    ).toHaveText('仅本次允许');
    await expect(
      attentionCard.locator('button[data-testid^="attention-deny-"]'),
    ).toHaveText('拒绝');
    await expect(
      attentionCard.locator('button[data-testid^="attention-allow-session-"]'),
    ).toHaveCount(0);

    await inlineApprovalCard.getByTestId('approval-allow-once').click();
    await expect(inlineApprovalCard).toBeHidden();
    await expect(
      activityDrawer.getByTestId('attention-inbox-empty'),
    ).toBeVisible();
    await activityDrawer.getByTestId('close-activity-drawer-btn').click();
    await expect(activityDrawer).toBeHidden();

    await expectAssistantReplyAt(
      page,
      3,
      `MCP call allowed: ${QUALIFIED_TOOL_NAME}`,
    );

    // 5. Clean turn 4: pre-existing allow_for_session survived the tainted turn
    await submitChatPrompt(
      page,
      `[e2e:mcp-call] ${CONNECTOR_SLUG} | ${TOOL_NAME}`,
    );
    await expectAssistantReplyAt(
      page,
      4,
      `MCP call allowed: ${QUALIFIED_TOOL_NAME}`,
    );
    await expect(inlineApprovalCard).toHaveCount(0);
  });
});
