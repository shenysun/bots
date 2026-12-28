import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { createBotsClient } from '@bots/client-core';
import type { BotListingDetailDto } from '@bots/protocol';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import { FakeBotsServer } from './support/fake-bots-server.js';

const OTHER_AUTHOR_LISTING: BotListingDetailDto = {
  id: 'listing-community-1',
  authorUserId: 'user-other',
  authorDisplayName: 'Alice',
  sourceBotId: 'bot-alice',
  name: 'SQL Analyst',
  description: 'Queries Postgres schemas safely',
  avatar: 'database',
  executionEnabled: true,
  webSearchEnabled: false,
  targetPreference: 'cloud_only',
  skillCount: 1,
  connectorCount: 1,
  systemPrompt: 'You are a careful read-only SQL analyst.',
  bundledSkills: [
    {
      name: 'Schema Helper',
      slug: 'schema-helper',
      description: 'Explains normalized schemas',
      content: '# Schema Helper\nRead table comments first.',
    },
  ],
  connectorDeclarations: [
    {
      name: 'Analytics MCP',
      slug: 'analytics-mcp',
      transport: 'http',
      authType: 'headers',
      url: 'https://mcp.example.com/analytics',
    },
  ],
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
};

describe('Bot Listing Marketplace UI Seam', () => {
  const disposers: Array<() => void> = [];

  afterEach(() => {
    for (const dispose of disposers) dispose();
    disposers.length = 0;
    document.body.innerHTML = '';
  });

  async function mountWorkspace(server: FakeBotsServer) {
    const client = createBotsClient({
      baseUrl: 'http://localhost:3000',
      wsUrl: 'ws://localhost:3000/ws',
      bridge: server.createBridge(),
      heartbeatIntervalMs: 0,
    });
    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    disposers.push(() => {
      wrapper.unmount();
      client.dispose();
    });
    await client.initialize();
    await flushPromises();
    await wrapper.get('[data-testid="dev-login-btn"]').trigger('click');
    await flushPromises();
    return { client, wrapper };
  }

  it('runs publish preview → publish → browse/search/mine filter → detail → install with connector hint → unpublish with confirmation', async () => {
    const server = new FakeBotsServer();
    server.listings.seed(OTHER_AUTHOR_LISTING);
    server.setListingPreview('bot-prime', {
      bundledSkills: [
        {
          name: 'PR Review',
          slug: 'pr-review',
          description: 'Checks diffs carefully',
          content: '# PR Review\nFocus on correctness.',
        },
      ],
      connectorDeclarations: [
        {
          name: 'GitHub',
          slug: 'github',
          transport: 'http',
          authType: 'oauth2',
          url: 'https://mcp.github.com/api',
        },
      ],
    });

    const { client, wrapper } = await mountWorkspace(server);

    // 1. Open ProfileDrawer → click "发布为模板"
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="publish-listing-btn"]').trigger('click');
    await flushPromises();

    // 2. Verify PublishListingDialog displays server-sanitized preview + privacy notice
    const publishDialog = document.body.querySelector(
      '[data-testid="publish-listing-dialog"]',
    );
    expect(publishDialog).not.toBeNull();
    expect(publishDialog?.textContent).toContain('Prime');
    expect(publishDialog?.textContent).toContain('PR Review');
    expect(publishDialog?.textContent).toContain('GitHub');
    expect(publishDialog?.textContent).toContain('https://mcp.github.com/api');
    expect(
      publishDialog?.querySelector('[data-testid="publish-privacy-notice"]'),
    ).not.toBeNull();

    // 3. Confirm publish
    const confirmBtn = publishDialog?.querySelector(
      '[data-testid="confirm-publish-listing-btn"]',
    ) as HTMLButtonElement;
    expect(confirmBtn).not.toBeNull();
    confirmBtn.click();
    await flushPromises();

    expect(server.listings.all().length).toBe(2);
    expect(
      document.body.querySelector('[data-testid="publish-listing-dialog"]'),
    ).toBeNull();

    // 4. Open Marketplace from sidebar footer
    await wrapper.get('[data-testid="open-marketplace-modal-btn"]').trigger('click');
    await flushPromises();

    const modal = document.body.querySelector('[data-testid="marketplace-modal"]');
    expect(modal).not.toBeNull();
    expect(
      modal?.querySelectorAll('[data-testid="marketplace-listing-card"]').length,
    ).toBe(2);

    // 5. Filter by "我的发布" (Mine tab)
    (
      modal?.querySelector('[data-testid="marketplace-tab-mine"]') as HTMLButtonElement
    ).click();
    await flushPromises();
    expect(
      modal?.querySelectorAll('[data-testid="marketplace-listing-card"]').length,
    ).toBe(1);
    expect(modal?.textContent).toContain('Prime');

    // 6. Switch back to All tab and client-side search
    (
      modal?.querySelector('[data-testid="marketplace-tab-all"]') as HTMLButtonElement
    ).click();
    await flushPromises();
    const searchInput = modal?.querySelector(
      '[data-testid="marketplace-search-input"]',
    ) as HTMLInputElement;
    searchInput.value = 'sql';
    searchInput.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(
      modal?.querySelectorAll('[data-testid="marketplace-listing-card"]').length,
    ).toBe(1);
    expect(modal?.textContent).toContain('SQL Analyst');

    // 7. Open detail view for SQL Analyst (non-author listing)
    (
      modal?.querySelector('[data-testid="marketplace-listing-card"]') as HTMLButtonElement
    ).click();
    await flushPromises();
    expect(modal?.textContent).toContain(
      'You are a careful read-only SQL analyst.',
    );
    expect(modal?.textContent).toContain('Schema Helper');
    expect(modal?.textContent).toContain('Analytics MCP');
    // Author-only unpublish button must be hidden for other author's listing
    expect(
      modal?.querySelector('[data-testid="marketplace-unpublish-btn"]'),
    ).toBeNull();

    // 8. Install clones & switches active session + shows read-only connector hint
    (
      modal?.querySelector('[data-testid="marketplace-install-btn"]') as HTMLButtonElement
    ).click();
    await flushPromises();

    expect(client.getState().selectedSessionId).toBe('bot-installed-1');
    const hint = modal?.querySelector('[data-testid="marketplace-connector-hint"]');
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain('Analytics MCP');
    expect(hint?.textContent).toContain('1');

    // 9. Navigate from connector hint to existing ConnectorModal
    (
      hint?.querySelector(
        '[data-testid="marketplace-open-connectors-btn"]',
      ) as HTMLButtonElement
    ).click();
    await flushPromises();
    expect(
      document.body.querySelector('[data-testid="marketplace-modal"]'),
    ).toBeNull();
    expect(
      document.body.querySelector('[data-testid="connector-modal"]'),
    ).not.toBeNull();

    // 10. Re-open Marketplace, open authored listing detail, unpublish with confirmation
    await wrapper.get('[data-testid="open-marketplace-modal-btn"]').trigger('click');
    await flushPromises();
    const reopenedModal = document.body.querySelector(
      '[data-testid="marketplace-modal"]',
    );
    (
      reopenedModal?.querySelector(
        '[data-testid="marketplace-tab-mine"]',
      ) as HTMLButtonElement
    ).click();
    await flushPromises();
    (
      reopenedModal?.querySelector(
        '[data-testid="marketplace-listing-card"]',
      ) as HTMLButtonElement
    ).click();
    await flushPromises();

    const unpublishBtn = reopenedModal?.querySelector(
      '[data-testid="marketplace-unpublish-btn"]',
    ) as HTMLButtonElement;
    expect(unpublishBtn).not.toBeNull();
    unpublishBtn.click();
    await flushPromises();

    const confirmBox = reopenedModal?.querySelector(
      '[data-testid="marketplace-unpublish-confirm"]',
    );
    expect(confirmBox).not.toBeNull();
    (
      confirmBox?.querySelector(
        '[data-testid="marketplace-unpublish-confirm-btn"]',
      ) as HTMLButtonElement
    ).click();
    await flushPromises();

    expect(server.listings.all().map((l) => l.id)).toEqual([
      'listing-community-1',
    ]);
    expect(
      reopenedModal?.querySelectorAll('[data-testid="marketplace-listing-card"]')
        .length,
    ).toBe(0);

    wrapper.unmount();
  });

  it('renders blocking safety findings alert listing affected fields/skills and disables confirm publish', async () => {
    const server = new FakeBotsServer();
    server.setListingPreview('bot-prime', {
      bundledSkills: [
        {
          name: 'Deploy Key',
          slug: 'deploy-key',
          description: 'SSH helper',
          content: '# Deploy',
        },
      ],
      safetyFindings: [
        {
          kind: 'api_key',
          severity: 'block',
          location: 'systemPrompt',
          count: 1,
          hint: 'Provider API key or token',
        },
        {
          kind: 'private_key',
          severity: 'block',
          location: 'bundledSkill',
          skillSlug: 'deploy-key',
          field: 'content',
          count: 1,
          hint: 'PEM private key block',
        },
        {
          kind: 'email',
          severity: 'warn',
          location: 'description',
          count: 1,
          hint: 'Email address',
        },
      ],
    });

    const { wrapper } = await mountWorkspace(server);
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="publish-listing-btn"]').trigger('click');
    await flushPromises();

    const dialog = document.body.querySelector(
      '[data-testid="publish-listing-dialog"]',
    );
    expect(dialog).not.toBeNull();

    const blockAlert = dialog?.querySelector(
      '[data-testid="publish-safety-block-alert"]',
    );
    expect(blockAlert).not.toBeNull();
    expect(blockAlert?.getAttribute('role')).toBe('alert');
    expect(blockAlert?.textContent).toContain('角色指令');
    expect(blockAlert?.textContent).toContain('deploy-key');
    expect(blockAlert?.textContent).toContain('PEM private key block');

    const warnNotice = dialog?.querySelector(
      '[data-testid="publish-safety-warn-notice"]',
    );
    expect(warnNotice).not.toBeNull();
    expect(warnNotice?.textContent).toContain('Bot 简介');

    const confirmBtn = dialog?.querySelector(
      '[data-testid="confirm-publish-listing-btn"]',
    ) as HTMLButtonElement;
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn.disabled).toBe(true);

    confirmBtn.click();
    await flushPromises();
    expect(server.listings.all()).toHaveLength(0);
  });

  it('renders soft PII warn findings as non-blocking notice and allows publishing', async () => {
    const server = new FakeBotsServer();
    server.setListingPreview('bot-prime', {
      safetyFindings: [
        {
          kind: 'email',
          severity: 'warn',
          location: 'description',
          count: 1,
          hint: 'Email address',
        },
        {
          kind: 'private_url',
          severity: 'warn',
          location: 'systemPrompt',
          count: 2,
          hint: 'Private network or loopback URL',
        },
      ],
    });

    const { wrapper } = await mountWorkspace(server);
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="publish-listing-btn"]').trigger('click');
    await flushPromises();

    const dialog = document.body.querySelector(
      '[data-testid="publish-listing-dialog"]',
    );
    expect(
      dialog?.querySelector('[data-testid="publish-safety-block-alert"]'),
    ).toBeNull();

    const warnNotice = dialog?.querySelector(
      '[data-testid="publish-safety-warn-notice"]',
    );
    expect(warnNotice).not.toBeNull();
    expect(warnNotice?.textContent).toContain('Bot 简介');
    expect(warnNotice?.textContent).toContain('角色指令');
    expect(warnNotice?.textContent).toContain('Email address');

    const confirmBtn = dialog?.querySelector(
      '[data-testid="confirm-publish-listing-btn"]',
    ) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);

    confirmBtn.click();
    await flushPromises();
    expect(server.listings.all()).toHaveLength(1);
    expect(
      document.body.querySelector('[data-testid="publish-listing-dialog"]'),
    ).toBeNull();
  });

  it('surfaces publish-time TOCTOU secret block findings and disables confirm', async () => {
    const server = new FakeBotsServer();
    server.setListingPreview('bot-prime', {
      safetyFindings: [],
      publishSafetyFindings: [
        {
          kind: 'api_key',
          severity: 'block',
          location: 'systemPrompt',
          count: 1,
          hint: 'Provider API key or token',
        },
      ],
    });

    const { wrapper } = await mountWorkspace(server);
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="publish-listing-btn"]').trigger('click');
    await flushPromises();

    const dialog = document.body.querySelector(
      '[data-testid="publish-listing-dialog"]',
    );
    const confirmBtn = dialog?.querySelector(
      '[data-testid="confirm-publish-listing-btn"]',
    ) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);

    confirmBtn.click();
    await flushPromises();

    expect(server.listings.all()).toHaveLength(0);
    const blockAlert = dialog?.querySelector(
      '[data-testid="publish-safety-block-alert"]',
    );
    expect(blockAlert).not.toBeNull();
    expect(blockAlert?.textContent).toContain('角色指令');
    expect(confirmBtn.disabled).toBe(true);
  });
});
