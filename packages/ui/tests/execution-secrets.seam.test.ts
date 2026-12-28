import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type {
  AttentionItem,
  BotDto,
  ExecutionSecretDto,
  ToolCallProjection,
  UserDto,
} from '@bots/protocol';
import AccountSettingsDrawer from '../src/components/AccountSettingsDrawer.vue';
import AppShell from '../src/components/AppShell.vue';
import AttentionApprovalCard from '../src/components/AttentionApprovalCard.vue';
import ExecutionApprovalCard from '../src/components/ExecutionApprovalCard.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';
import {
  useSecretActions,
  type SecretsClientLike,
} from '../src/composables/useSecretActions.js';
import { createTestClientState } from './support/test-client-state.js';

const NOW = '2026-12-26T00:00:00.000Z';
const EXPIRES = '2026-12-26T00:05:00.000Z';
const READY_TARGET = {
  kind: 'cloud_sandbox',
  status: 'ready',
  label: 'Cloud Sandbox',
} as const;

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-1',
    userId: 'u1',
    name: 'Prime',
    description: 'Default Bot',
    avatar: 'sparkles',
    systemPrompt: 'You are Prime.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    connectorIds: [],
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeSecret(
  overrides: Partial<ExecutionSecretDto> = {},
): ExecutionSecretDto {
  return {
    id: 'sec-1',
    name: 'API_TOKEN',
    description: 'External API token',
    targetScope: 'both',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('Execution Secrets — Approval Cards', () => {
  const wrappers: Array<ReturnType<typeof mount>> = [];

  afterEach(() => {
    for (const w of wrappers) {
      w.unmount();
    }
    wrappers.length = 0;
  });

  it('ExecutionApprovalCard renders secretNames badges and hides allow_for_session when secretNames is non-empty', () => {
    const withSecrets: ToolCallProjection = {
      id: 'tc-sec',
      name: 'mcp__computer__shell',
      status: 'awaiting_approval',
      summary: 'shell: curl -H "Authorization: $API_TOKEN" https://api.example.com',
      approval: {
        approvalId: 'apr-sec',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'Work Mac',
        toolName: 'mcp__computer__shell',
        summary: 'shell: curl -H "Authorization: $API_TOKEN" https://api.example.com',
        expiresAt: EXPIRES,
        secretNames: ['API_TOKEN', 'DEPLOY_KEY'],
      },
    };

    const wrapper = mount(ExecutionApprovalCard, {
      props: { toolCalls: [withSecrets] },
    });
    wrappers.push(wrapper);

    expect(wrapper.find('[data-testid="approval-secret-badges"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="approval-secret-badge-API_TOKEN"]').text()).toContain('API_TOKEN');
    expect(wrapper.get('[data-testid="approval-secret-badge-DEPLOY_KEY"]').text()).toContain('DEPLOY_KEY');
    expect(wrapper.find('[data-testid="approval-allow-once"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="approval-allow-session"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="approval-deny"]').exists()).toBe(true);

    const withoutSecrets: ToolCallProjection = {
      ...withSecrets,
      id: 'tc-plain',
      approval: {
        approvalId: 'apr-plain',
        category: 'shell',
        machineId: 'm-1',
        machineLabel: 'Work Mac',
        toolName: 'mcp__computer__shell',
        summary: 'shell: ls -la',
        expiresAt: EXPIRES,
      },
    };
    const plainWrapper = mount(ExecutionApprovalCard, {
      props: { toolCalls: [withoutSecrets] },
    });
    wrappers.push(plainWrapper);

    expect(plainWrapper.find('[data-testid="approval-secret-badges"]').exists()).toBe(false);
    expect(plainWrapper.find('[data-testid="approval-allow-session"]').exists()).toBe(true);
  });

  it('AttentionApprovalCard renders secretNames badges and hides allow_for_session when secretNames is non-empty', () => {
    const itemWithSecrets: AttentionItem = {
      kind: 'execution_approval',
      approvalId: 'apr-att-1',
      sessionId: 'bot-1',
      runId: 'run-1',
      category: 'shell',
      machineId: 'cloud_sandbox',
      machineLabel: 'Cloud Sandbox',
      toolName: 'mcp__computer__shell',
      summary: 'shell: stripe charges list',
      createdAt: NOW,
      expiresAt: EXPIRES,
      secretNames: ['STRIPE_KEY'],
    };

    const wrapper = mount(AttentionApprovalCard, {
      props: {
        item: itemWithSecrets,
        sessionLabel: 'Prime',
        nowMs: Date.parse(NOW),
        submitting: false,
      },
    });
    wrappers.push(wrapper);

    expect(
      wrapper.find('[data-testid="attention-secret-badges-apr-att-1"]').exists(),
    ).toBe(true);
    expect(
      wrapper
        .get('[data-testid="attention-secret-badge-apr-att-1-STRIPE_KEY"]')
        .text(),
    ).toContain('STRIPE_KEY');
    expect(
      wrapper.find('[data-testid="attention-allow-once-apr-att-1"]').exists(),
    ).toBe(true);
    expect(
      wrapper.find('[data-testid="attention-allow-session-apr-att-1"]').exists(),
    ).toBe(false);
    expect(
      wrapper.find('[data-testid="attention-deny-apr-att-1"]').exists(),
    ).toBe(true);
  });
});

describe('Execution Secrets — ProfileDrawer Read-Only Section', () => {
  const wrappers: Array<ReturnType<typeof mount>> = [];

  afterEach(() => {
    for (const w of wrappers) {
      w.unmount();
    }
    wrappers.length = 0;
  });

  it('shows empty state, mounted/total count, targetScope badges, stays strictly read-only, and emits openSecrets', async () => {
    const secrets: ExecutionSecretDto[] = [
      makeSecret({
        id: 'sec-both',
        name: 'GITHUB_TOKEN',
        description: 'Repo access',
        targetScope: 'both',
      }),
      makeSecret({
        id: 'sec-cloud',
        name: 'CLOUD_API_KEY',
        description: 'Sandbox API',
        targetScope: 'cloud_sandbox',
      }),
      makeSecret({
        id: 'sec-desktop',
        name: 'LOCAL_SIGN_KEY',
        description: 'Desktop signing',
        targetScope: 'desktop_host',
      }),
    ];

    const wrapper = mount(ProfileDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        bot: makeBot({ secretIds: [] }),
        secrets: [],
        executionTargetStatus: READY_TARGET,
      },
    });
    wrappers.push(wrapper);

    expect(wrapper.find('[data-testid="profile-drawer-secrets"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="profile-drawer-secrets-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="profile-drawer-secrets-count"]').exists()).toBe(false);

    // Account has secrets, none mounted yet -> count shows 0 / 3
    await wrapper.setProps({ secrets });
    expect(wrapper.find('[data-testid="profile-drawer-secrets-empty"]').exists()).toBe(true);
    expect(
      wrapper.get('[data-testid="profile-drawer-secrets-count"]').text().trim(),
    ).toBe('0 / 3');

    // Mount 2 of 3 secrets -> shows only mounted secrets with targetScope badges, strictly read-only
    await wrapper.setProps({
      bot: makeBot({ secretIds: ['sec-cloud', 'sec-desktop'] }),
    });
    expect(wrapper.find('[data-testid="profile-drawer-secrets-empty"]').exists()).toBe(false);
    expect(
      wrapper.get('[data-testid="profile-drawer-secrets-count"]').text().trim(),
    ).toBe('2 / 3');
    expect(wrapper.find('[data-testid="bot-secret-badge-sec-both"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="bot-secret-badge-sec-cloud"]').text()).toContain('CLOUD_API_KEY');
    expect(wrapper.get('[data-testid="bot-secret-scope-sec-cloud"]').text()).toContain('仅云端沙箱');
    expect(wrapper.get('[data-testid="bot-secret-badge-sec-desktop"]').text()).toContain('LOCAL_SIGN_KEY');
    expect(wrapper.get('[data-testid="bot-secret-scope-sec-desktop"]').text()).toContain('仅桌面宿主');

    // Strictly read-only: no inputs or switches inside profile-drawer-secrets
    const secretsSection = wrapper.get('[data-testid="profile-drawer-secrets"]');
    expect(secretsSection.findAll('input').length).toBe(0);
    expect(secretsSection.findAll('[role="switch"]').length).toBe(0);

    // Clicking shortcut button emits openSecrets
    await wrapper.get('[data-testid="profile-drawer-manage-secrets-btn"]').trigger('click');
    expect(wrapper.emitted('openSecrets')).toHaveLength(1);
  });
});

describe('Execution Secrets — AccountSettingsDrawer & AppShell Integration', () => {
  const wrappers: Array<ReturnType<typeof mount>> = [];

  const testUser: UserDto = {
    id: 'u1',
    email: 'tester@bots.local',
    displayName: 'Secret Tester',
    createdAt: NOW,
  };

  afterEach(() => {
    for (const w of wrappers) {
      w.unmount();
    }
    wrappers.length = 0;
  });

  it('shows LLM visibility notice, supports create, write-only edit/rotate, confirmed hard-delete, and serialized per-Bot mount toggles', async () => {
    const bot1 = makeBot({ id: 'bot-1', name: 'Prime', secretIds: [] });
    const bot2 = makeBot({
      id: 'bot-2',
      name: 'Ops Bot',
      isDefault: false,
      secretIds: ['sec-1'],
    });
    const existingSecret = makeSecret({
      id: 'sec-1',
      name: 'API_TOKEN',
      description: 'Read-only API key',
      targetScope: 'both',
    });

    const createSecret = vi.fn(async () => true);
    const updateSecret = vi.fn(async () => true);
    const deleteSecret = vi.fn(async () => true);

    let resolveBot1Mount!: (ok: boolean) => void;
    const setBotSecrets = vi.fn((botId: string) => {
      if (botId === 'bot-1') {
        return new Promise<boolean>((resolve) => {
          resolveBot1Mount = resolve;
        });
      }
      return Promise.resolve(true);
    });

    const wrapper = mount(AccountSettingsDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        user: testUser,
        wsStatus: 'connected',
        bots: [bot1, bot2],
        secrets: [existingSecret],
        secretsUi: {
          error: null,
          busyBotIds: {},
          deletingIds: {},
          createSecret,
          updateSecret,
          deleteSecret,
          setBotSecrets,
        },
      },
    });
    wrappers.push(wrapper);

    // Explicit LLM visibility notice copy (names & descriptions visible to mounted Bots)
    const notice = wrapper.get('[data-testid="secrets-visibility-notice"]');
    expect(notice.text()).toContain('名称');
    expect(notice.text()).toContain('说明');
    expect(notice.text()).toContain('可见');

    // Create secret with write-only password input and targetScope
    await wrapper.get('[data-testid="secrets-add-btn"]').trigger('click');
    const valueInput = wrapper.get('[data-testid="secret-form-value"]');
    expect(valueInput.attributes('type')).toBe('password');

    await wrapper.get('[data-testid="secret-form-name"]').setValue('DEPLOY_KEY');
    await valueInput.setValue('sec_test_deploy_value_1234');
    await wrapper.get('[data-testid="secret-form-description"]').setValue('Deploy API');
    await wrapper.get('[data-testid="secret-form-scope"]').setValue('cloud_sandbox');
    await wrapper.get('[data-testid="secret-form-submit"]').trigger('click');
    await flushPromises();

    expect(createSecret).toHaveBeenCalledWith({
      name: 'DEPLOY_KEY',
      value: 'sec_test_deploy_value_1234',
      description: 'Deploy API',
      targetScope: 'cloud_sandbox',
    });

    // Edit/rotate never echoes saved value; entering a new value rotates it
    await wrapper.get('[data-testid="secret-edit-sec-1"]').trigger('click');
    const rotateValueInput = wrapper.get('[data-testid="secret-form-value"]');
    expect(rotateValueInput.attributes('type')).toBe('password');
    expect((rotateValueInput.element as HTMLInputElement).value).toBe('');

    await rotateValueInput.setValue('sec_test_rotated_value_5678');
    await wrapper.get('[data-testid="secret-form-scope"]').setValue('desktop_host');
    await wrapper.get('[data-testid="secret-form-submit"]').trigger('click');
    await flushPromises();

    expect(updateSecret).toHaveBeenCalledWith({
      secretId: 'sec-1',
      name: 'API_TOKEN',
      value: 'sec_test_rotated_value_5678',
      description: 'Read-only API key',
      targetScope: 'desktop_host',
    });

    // Serialized per-Bot mount toggle: while bot-1 is in flight, bot-1 toggle locks, bot-2 stays enabled
    const bot1Toggle = wrapper.get('[data-testid="secret-bot-toggle-sec-1-bot-1"]');
    const bot2Toggle = wrapper.get('[data-testid="secret-bot-toggle-sec-1-bot-2"]');
    await bot1Toggle.trigger('click');
    expect(setBotSecrets).toHaveBeenCalledTimes(1);
    expect(setBotSecrets).toHaveBeenCalledWith('bot-1', ['sec-1']);
    expect(bot1Toggle.attributes('disabled')).toBeDefined();
    expect(bot2Toggle.attributes('disabled')).toBeUndefined();

    // Second click on locked bot-1 is ignored while in flight
    await bot1Toggle.trigger('click');
    expect(setBotSecrets).toHaveBeenCalledTimes(1);

    // Other bot (bot-2) can toggle independently
    await bot2Toggle.trigger('click');
    expect(setBotSecrets).toHaveBeenCalledTimes(2);
    expect(setBotSecrets).toHaveBeenLastCalledWith('bot-2', []);

    // Settle bot-1 -> unlocks toggle
    resolveBot1Mount(true);
    await flushPromises();
    expect(bot1Toggle.attributes('disabled')).toBeUndefined();

    // Confirmed hard-delete requires two-step confirmation
    await wrapper.get('[data-testid="secret-delete-sec-1"]').trigger('click');
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="secret-delete-confirm-bar-sec-1"]').exists()).toBe(true);

    await wrapper.get('[data-testid="secret-delete-confirm-sec-1"]').trigger('click');
    await flushPromises();
    expect(deleteSecret).toHaveBeenCalledWith('sec-1');
  });

  it('threads ClientState.secrets and secretsUi through AppShell and opens AccountSettingsDrawer from ProfileDrawer shortcut', async () => {
    const bot = makeBot({ id: 'bot-1', secretIds: ['sec-1'] });
    const secret = makeSecret({
      id: 'sec-1',
      name: 'STRIPE_KEY',
      targetScope: 'cloud_sandbox',
    });
    const state = createTestClientState({
      user: testUser,
      bots: [bot],
      selectedSessionId: bot.id,
      secrets: [secret],
    });
    const refreshSecrets = vi.fn(async () => undefined);

    const wrapper = mount(AppShell, {
      attachTo: document.body,
      props: {
        state,
        secretsUi: {
          error: null,
          busyBotIds: {},
          deletingIds: {},
          refreshSecrets,
          createSecret: vi.fn(async () => true),
          updateSecret: vi.fn(async () => true),
          deleteSecret: vi.fn(async () => true),
          setBotSecrets: vi.fn(async () => true),
        },
      },
    });
    wrappers.push(wrapper);

    // Open ProfileDrawer via top bar profile button
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="profile-drawer-secrets"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="bot-secret-badge-sec-1"]').text()).toContain('STRIPE_KEY');

    // Click shortcut -> closes ProfileDrawer and opens AccountSettingsDrawer with SecretsSection
    await wrapper.get('[data-testid="profile-drawer-manage-secrets-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="account-settings-drawer"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="account-secrets-section"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="secret-card-sec-1"]').text()).toContain('STRIPE_KEY');
    expect(refreshSecrets).toHaveBeenCalled();
  });

  it('useSecretActions serializes per-Bot setBotSecrets calls and surfaces errors cleanly', async () => {
    let resolveBot1!: (bot: BotDto) => void;
    const setBotSecrets = vi.fn((botId: string, secretIds: string[]) => {
      if (botId === 'bot-1') {
        return new Promise<BotDto>((resolve) => {
          resolveBot1 = resolve;
        });
      }
      return Promise.resolve(makeBot({ id: botId, secretIds }));
    });
    const createSecret = vi.fn(async () => {
      throw new Error('Duplicate secret name');
    });
    const fakeClient: SecretsClientLike = {
      listSecrets: vi.fn(async () => []),
      createSecret,
      updateSecret: vi.fn(async () => makeSecret()),
      deleteSecret: vi.fn(async () => undefined),
      setBotSecrets,
    };

    const { secretsUi } = useSecretActions(() => fakeClient);

    // Concurrent calls for the same botId are dropped while first is in flight
    const p1 = secretsUi.value.setBotSecrets('bot-1', ['sec-1']);
    expect(secretsUi.value.busyBotIds['bot-1']).toBe(true);
    const p2 = await secretsUi.value.setBotSecrets('bot-1', []);
    expect(p2).toBe(false);
    expect(setBotSecrets).toHaveBeenCalledTimes(1);

    // Independent botId succeeds concurrently
    const pOther = await secretsUi.value.setBotSecrets('bot-2', ['sec-1']);
    expect(pOther).toBe(true);
    expect(setBotSecrets).toHaveBeenCalledTimes(2);

    // Settle bot-1 and verify lock released
    resolveBot1(makeBot({ id: 'bot-1', secretIds: ['sec-1'] }));
    expect(await p1).toBe(true);
    expect(secretsUi.value.busyBotIds['bot-1']).toBeUndefined();

    // Create error populates secretsUi.error and returns false
    const createdOk = await secretsUi.value.createSecret({
      name: 'API_TOKEN',
      value: 'sec_test_duplicate_1234',
    });
    expect(createdOk).toBe(false);
    expect(secretsUi.value.error).toBe('Duplicate secret name');
  });
});
