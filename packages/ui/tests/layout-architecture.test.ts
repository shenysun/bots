import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientState } from '@bots/client-core';
import type { BotDto, GroupDto, UserDto } from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';

function createFixtureState(options?: {
  selectedSessionId?: string;
  longPrompt?: boolean;
}): ClientState {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-1',
    email: 'designer@bots.local',
    displayName: 'Jade Designer',
    createdAt: now,
  };
  const longText = Array.from(
    { length: 8 },
    (_, i) => `Instruction line ${i + 1}: keep responses crisp, structured, and warm.`,
  ).join('\n');

  const prime: BotDto = {
    id: 'bot-prime',
    userId: user.id,
    name: 'Prime',
    description: 'Main orchestrator bot',
    avatar: 'sparkles',
    systemPrompt: options?.longPrompt ? longText : 'You are Prime.',
    memoryNotes: options?.longPrompt ? longText : 'Prefers Chinese replies.',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    skillIds: [],
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  };

  const coder: BotDto = {
    id: 'bot-coder',
    userId: user.id,
    name: 'Coder',
    description: 'TypeScript & Vue engineer',
    avatar: 'code',
    systemPrompt: 'Write clean TypeScript.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'prefer_desktop',
    skillIds: [],
    isDefault: false,
    createdAt: now,
    updatedAt: now,
  };

  const group: GroupDto = {
    id: 'group-design',
    userId: user.id,
    name: 'Design Squad',
    description: 'Warm Jade UI & architecture review room',
    memberBotIds: [prime.id, coder.id],
    createdAt: now,
    updatedAt: now,
  };

  return {
    authStatus: 'authenticated',
    wsStatus: 'connected',
    user,
    bots: [prime, coder],
    groups: [group],
    selectedSessionId: options?.selectedSessionId ?? prime.id,
    messagesBySessionId: {},
    activeRunBySessionId: {},
    pendingMessageBySessionId: {},
    chatErrorBySessionId: {},
    isLoadingAuth: false,
    isLoadingWorkspace: false,
    authError: null,
    devLoginEnabled: true,
    channels: [],
    voiceSttEnabled: false,
    connectors: [],
    skills: [],
    routines: [],
    rotatedRoutineWebhook: null,
    attentionItems: [],
    activityItems: [],
    pushCapability: { configured: false, vapidPublicKey: null, subscribed: false, subscriptionCount: 0 },
    userMemories: [],
    botMemoriesByBotId: {},
    artifacts: [],
    artifactRevisionsByKey: {},
    artifactStatesById: {},
    lastArtifactUpdatedEvent: null,
    pendingConnectorSetup: null,
    lastConnectorOAuthResult: null,
    cloudSandboxStatus: {
      kind: 'cloud_sandbox',
      status: 'ready',
      label: 'Personal Cloud Sandbox',
    },
    executionTargetStatus: {
      kind: 'cloud_sandbox',
      status: 'ready',
      label: 'Personal Cloud Sandbox',
    },
    machines: [
      {
        id: 'host-1',
        machineId: 'mac-pro',
        label: 'MacBook Pro',
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
        remoteUseEnabled: true,
        online: true,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
}

describe('Layout Architecture & Information Hierarchy (#16)', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
  });

  it('splits Bot Profile Drawer from Global Account & Devices Settings Drawer', async () => {
    const state = createFixtureState({ longPrompt: true });
    const wrapper = mount(AppShell, { props: { state } });
    wrappers.push(wrapper);

    // 1. Top Presence Island opens pure Bot Profile Drawer (no Machines / Appearance)
    const presenceBtn = wrapper.get('[data-testid="open-profile-drawer-btn"]');
    expect(presenceBtn.attributes('aria-expanded')).toBe('false');
    await presenceBtn.trigger('click');
    await flushPromises();

    expect(presenceBtn.attributes('aria-expanded')).toBe('true');
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="profile-drawer-machines"]').exists()).toBe(
      false,
    );
    expect(
      wrapper.find('[data-testid="settings-drawer-appearance"]').exists(),
    ).toBe(false);

    // 2. Long persona instructions & memory notes collapse by default and expand on toggle
    const promptEl = wrapper.get('[data-testid="profile-drawer-system-prompt"]');
    expect(promptEl.classes()).toContain('line-clamp-4');
    const togglePromptBtn = wrapper.get('[data-testid="toggle-system-prompt-btn"]');
    expect(togglePromptBtn.attributes('aria-expanded')).toBe('false');
    await togglePromptBtn.trigger('click');
    expect(promptEl.classes()).not.toContain('line-clamp-4');
    expect(togglePromptBtn.attributes('aria-expanded')).toBe('true');

    // 3. Opening Account Settings Drawer closes Bot Profile Drawer (overlay exclusivity)
    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="account-settings-drawer"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="profile-drawer-machines"]').exists()).toBe(
      true,
    );
    expect(
      wrapper.find('[data-testid="settings-drawer-appearance"]').exists(),
    ).toBe(true);
    expect(
      wrapper.find('[data-testid="settings-drawer-logout-btn"]').exists(),
    ).toBe(true);
  });

  it('opens Group Context Drawer from Presence Island in group sessions and allows editing or jumping to member', async () => {
    const state = createFixtureState({ selectedSessionId: 'group-design' });
    const wrapper = mount(AppShell, { props: { state } });
    wrappers.push(wrapper);

    // Presence Island in group session opens Group Context Drawer (not GroupModal directly)
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="group-context-body"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="group-drawer-name"]').text()).toBe(
      'Design Squad',
    );
    expect(wrapper.find('[data-testid="group-drawer-routing-note"]').exists()).toBe(
      true,
    );
    expect(document.body.querySelector('[data-testid="group-modal"]')).toBeNull();

    // Clicking a member emits selectSession
    await wrapper.get('[data-testid="group-drawer-member-bot-coder"]').trigger('click');
    expect(wrapper.emitted('selectSession')?.[0]).toEqual(['bot-coder']);

    // Clicking Edit Group button opens GroupModal and closes ProfileDrawer
    await wrapper.get('[data-testid="group-drawer-edit-btn"]').trigger('click');
    await flushPromises();
    expect(document.body.querySelector('[data-testid="group-modal"]')).not.toBeNull();
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(false);

    // Account & Devices Settings Drawer remains accessible in group sessions
    await wrapper.get('[data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="account-settings-drawer"]').exists()).toBe(
      true,
    );
    expect(document.body.querySelector('[data-testid="group-modal"]')).toBeNull();
  });

  it('auto-grows chat textarea up to max height and resets height after submit', async () => {
    const state = createFixtureState();
    const wrapper = mount(AppShell, { props: { state } });
    wrappers.push(wrapper);

    const textarea = wrapper.get('[data-testid="chat-input"]');
    const el = textarea.element as HTMLTextAreaElement;

    // Simulate tall multi-line content exceeding 160px cap
    Object.defineProperty(el, 'scrollHeight', {
      configurable: true,
      get: () => 220,
    });
    await textarea.setValue('line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7');
    await textarea.trigger('input');
    await flushPromises();

    expect(el.style.height).toBe('160px');
    expect(el.style.overflowY).toBe('auto');

    // Submit message and simulate single-line scrollHeight reset
    Object.defineProperty(el, 'scrollHeight', {
      configurable: true,
      get: () => 38,
    });
    await wrapper.get('[data-testid="chat-send-btn"]').trigger('submit');
    await flushPromises();

    expect(wrapper.emitted('sendMessage')).toHaveLength(1);
    expect(el.style.height).toBe('38px');
    expect(el.style.overflowY).toBe('hidden');
  });

  it('renders top and bottom stage fade masks around the chat scroll area', () => {
    const state = createFixtureState();
    const wrapper = mount(AppShell, { props: { state } });
    wrappers.push(wrapper);

    expect(wrapper.find('[data-testid="stage-fade-top"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="stage-fade-bottom"]').exists()).toBe(true);
  });
});
