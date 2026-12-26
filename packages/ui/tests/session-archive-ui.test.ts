import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { BotDto, GroupDto, UserDto } from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import ChatStage from '../src/components/ChatStage.vue';
import GroupModal from '../src/components/GroupModal.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';
import SidebarContent from '../src/components/SidebarContent.vue';
import { createTestClientState } from './support/test-client-state.js';

const NOW = '2026-12-26T00:00:00.000Z';

const TEST_USER: UserDto = {
  id: 'user-1',
  email: 'archive@bots.local',
  displayName: '归档测试',
  createdAt: NOW,
};

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-prime',
    userId: 'user-1',
    name: 'Prime',
    description: '默认主 Bot',
    avatar: 'sparkles',
    systemPrompt: '你是主助手。',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: true,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<GroupDto> = {}): GroupDto {
  return {
    id: 'group-1',
    userId: 'user-1',
    name: '架构评审组',
    description: '多 Bot 协作组',
    memberBotIds: ['bot-prime', 'bot-coder'],
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('SidebarContent archive filtering and row actions', () => {
  it('shows the filter strip and 已归档 pill in a Bot-only workspace (zero Groups) when a derived Bot is archived', async () => {
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const archivedCoder = makeBot({
      id: 'bot-coder',
      name: 'Coder',
      isDefault: false,
      archivedAt: NOW,
    });

    const wrapper = mount(SidebarContent, {
      props: {
        user: TEST_USER,
        bots: [prime, archivedCoder],
        groups: [],
        selectedSessionId: 'bot-prime',
        wsStatus: 'connected',
      },
    });

    // Filter pill bar visible with 全部 and 已归档 (1), and NO 群组 pill
    expect(wrapper.find('[data-testid="filter-all-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="filter-groups-btn"]').exists()).toBe(false);
    const archivedPill = wrapper.get('[data-testid="filter-archived-btn"]');
    expect(archivedPill.text()).toContain('已归档');
    expect(archivedPill.text()).toContain('1');

    // 全部 tab shows only active Prime
    const activeItems = wrapper.findAll('[data-testid="bot-item"]');
    expect(activeItems).toHaveLength(1);
    expect(activeItems[0]!.text()).toContain('Prime');

    // Switch to 已归档 tab: shows archived Coder with inline unarchive button
    await archivedPill.trigger('click');
    await flushPromises();

    const archivedItems = wrapper.findAll('[data-testid="bot-item"]');
    expect(archivedItems).toHaveLength(1);
    expect(archivedItems[0]!.text()).toContain('Coder');

    const unarchiveBtn = wrapper.get('[data-testid="unarchive-session-btn"]');
    await unarchiveBtn.trigger('click');
    expect(wrapper.emitted('archiveSession')).toEqual([['bot-coder', false]]);
    expect(wrapper.emitted('selectSession')).toBeUndefined();
  });

  it('shows active-only 群组 count, hides archive button for default Bot, and uses non-nested action buttons', async () => {
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const coder = makeBot({ id: 'bot-coder', name: 'Coder', isDefault: false, archivedAt: null });
    const activeGroup = makeGroup({ id: 'group-active', name: '活跃群组', archivedAt: null });
    const archivedGroup = makeGroup({ id: 'group-archived', name: '已归档群组', archivedAt: NOW });

    const wrapper = mount(SidebarContent, {
      props: {
        user: TEST_USER,
        bots: [prime, coder],
        groups: [activeGroup, archivedGroup],
        selectedSessionId: 'bot-prime',
        wsStatus: 'connected',
      },
    });

    // 群组 pill count only counts active groups (1, not 2)
    const groupsPill = wrapper.get('[data-testid="filter-groups-btn"]');
    expect(groupsPill.text()).toContain('群组');
    expect(groupsPill.text()).toContain('1');

    // 已归档 pill count is 1
    expect(wrapper.get('[data-testid="filter-archived-btn"]').text()).toContain('1');

    // No nested <button> inside <button>
    for (const btn of wrapper.findAll('button')) {
      expect(btn.element.closest('button')).toBe(btn.element);
      expect(btn.element.querySelector('button')).toBeNull();
    }

    // Default main Bot has NO archive button; derived Bot and active Group have archive buttons
    const archiveBtns = wrapper.findAll('[data-testid="archive-session-btn"]');
    expect(archiveBtns).toHaveLength(2);

    // Click derived Bot archive button
    await archiveBtns[0]!.trigger('click');
    expect(wrapper.emitted('archiveSession')?.[0]).toEqual(['bot-coder', true]);

    // Click Group archive button
    await archiveBtns[1]!.trigger('click');
    expect(wrapper.emitted('archiveSession')?.[1]).toEqual(['group-active', true]);

    // 群组 tab shows only active group
    await groupsPill.trigger('click');
    await flushPromises();
    const groupRows = wrapper.findAll('[data-testid="group-item"]');
    expect(groupRows).toHaveLength(1);
    expect(groupRows[0]!.text()).toContain('活跃群组');

    // 已归档 tab shows archived group and stays visible even if archived count drops to 0
    await wrapper.get('[data-testid="filter-archived-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-testid="group-item"]')).toHaveLength(1);
    expect(wrapper.get('[data-testid="group-item"]').text()).toContain('已归档群组');

    await wrapper.setProps({ groups: [activeGroup] });
    await flushPromises();
    expect(wrapper.find('[data-testid="filter-archived-btn"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="filter-archived-btn"]').text()).toContain('0');
  });
});

describe('ProfileDrawer archive action and ChatStage archived banner', () => {
  const readyTarget = {
    kind: 'cloud_sandbox' as const,
    status: 'ready' as const,
    label: 'Personal Cloud Sandbox',
  };

  it('hides archive action for default Bot and emits archiveSession for derived Bot and Group in ProfileDrawer', async () => {
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const derived = makeBot({ id: 'bot-coder', name: 'Coder', isDefault: false, archivedAt: null });
    const archivedDerived = makeBot({
      id: 'bot-coder',
      name: 'Coder',
      isDefault: false,
      archivedAt: NOW,
    });
    const archivedGroup = makeGroup({ id: 'group-1', name: '设计组', archivedAt: NOW });

    // Default main Bot: no archive button, zero form controls
    const defaultWrapper = mount(ProfileDrawer, {
      props: { bot: prime, open: true, executionTargetStatus: readyTarget },
    });
    expect(defaultWrapper.find('[data-testid="profile-archive-btn"]').exists()).toBe(false);
    expect(defaultWrapper.findAll('input, select, textarea')).toHaveLength(0);
    defaultWrapper.unmount();

    // Active derived Bot: Archive button emits (id, true)
    const derivedWrapper = mount(ProfileDrawer, {
      props: { bot: derived, open: true, executionTargetStatus: readyTarget },
    });
    const archiveBtn = derivedWrapper.get('[data-testid="profile-archive-btn"]');
    expect(archiveBtn.text()).toContain('归档');
    await archiveBtn.trigger('click');
    expect(derivedWrapper.emitted('archiveSession')).toEqual([['bot-coder', true]]);
    expect(derivedWrapper.findAll('input, select, textarea')).toHaveLength(0);

    // Archived derived Bot: Unarchive button emits (id, false)
    await derivedWrapper.setProps({ bot: archivedDerived });
    await flushPromises();
    const unarchiveBtn = derivedWrapper.get('[data-testid="profile-archive-btn"]');
    expect(unarchiveBtn.text()).toContain('取消归档');
    await unarchiveBtn.trigger('click');
    expect(derivedWrapper.emitted('archiveSession')?.[1]).toEqual(['bot-coder', false]);
    derivedWrapper.unmount();

    // Archived Group: Unarchive button emits (group.id, false)
    const groupWrapper = mount(ProfileDrawer, {
      props: {
        bot: null,
        group: archivedGroup,
        groupMembers: [prime],
        open: true,
        executionTargetStatus: readyTarget,
      },
    });
    const groupUnarchiveBtn = groupWrapper.get('[data-testid="profile-archive-btn"]');
    expect(groupUnarchiveBtn.text()).toContain('取消归档');
    await groupUnarchiveBtn.trigger('click');
    expect(groupWrapper.emitted('archiveSession')).toEqual([['group-1', false]]);
    groupWrapper.unmount();
  });

  it('renders ArchivedSessionBanner only for archived sessions in ChatStage and emits archiveSession(id, false)', async () => {
    const activeDerived = makeBot({ id: 'bot-coder', isDefault: false, archivedAt: null });
    const archivedDerived = makeBot({ id: 'bot-coder', isDefault: false, archivedAt: NOW });

    const wrapper = mount(ChatStage, {
      props: {
        bot: activeDerived,
        messages: [],
        wsStatus: 'connected',
      },
    });
    expect(wrapper.find('[data-testid="archived-session-banner"]').exists()).toBe(false);

    await wrapper.setProps({ bot: archivedDerived });
    await flushPromises();
    expect(wrapper.find('[data-testid="archived-session-banner"]').exists()).toBe(true);
    await wrapper.get('[data-testid="archived-banner-unarchive-btn"]').trigger('click');
    expect(wrapper.emitted('archiveSession')).toEqual([['bot-coder', false]]);
    wrapper.unmount();
  });

  it('wires archiveSession across AppShell sidebar, banner, and ProfileDrawer using createTestClientState', async () => {
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const archivedCoder = makeBot({
      id: 'bot-coder',
      name: 'Coder',
      isDefault: false,
      archivedAt: NOW,
    });

    const state = createTestClientState({
      user: TEST_USER,
      bots: [prime, archivedCoder],
      groups: [],
      selectedSessionId: 'bot-coder',
    });

    const wrapper = mount(AppShell, { props: { state } });

    // Unarchive from ChatStage archived banner
    await wrapper.get('[data-testid="archived-banner-unarchive-btn"]').trigger('click');
    expect(wrapper.emitted('archiveSession')?.[0]).toEqual(['bot-coder', false]);

    // Open ProfileDrawer and click unarchive button
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="profile-archive-btn"]').trigger('click');
    expect(wrapper.emitted('archiveSession')?.[1]).toEqual(['bot-coder', false]);

    // Switch sidebar to 已归档 tab and click row unarchive button
    await wrapper.get('[data-testid="desktop-sidebar"] [data-testid="filter-archived-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="desktop-sidebar"] [data-testid="unarchive-session-btn"]').trigger('click');
    expect(wrapper.emitted('archiveSession')?.[2]).toEqual(['bot-coder', false]);

    wrapper.unmount();
  });

  it('resets activeFilter from 群组 to 全部 when the last active Group is archived', async () => {
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const onlyGroup = makeGroup({ id: 'group-only', name: '唯一群组', archivedAt: null });

    const wrapper = mount(AppShell, {
      props: {
        state: createTestClientState({
          user: TEST_USER,
          bots: [prime],
          groups: [onlyGroup],
          selectedSessionId: 'bot-prime',
        }),
      },
    });

    const sidebar = wrapper.get('[data-testid="desktop-sidebar"]');
    await sidebar.get('[data-testid="filter-groups-btn"]').trigger('click');
    await flushPromises();

    expect(sidebar.findAll('[data-testid="group-item"]')).toHaveLength(1);
    expect(sidebar.findAll('[data-testid="bot-item"]')).toHaveLength(0);

    // Archive the last active Group: 群组 pill disappears and filter resets to 全部
    await wrapper.setProps({
      state: createTestClientState({
        user: TEST_USER,
        bots: [prime],
        groups: [{ ...onlyGroup, archivedAt: NOW }],
        selectedSessionId: 'bot-prime',
      }),
    });
    await flushPromises();

    expect(sidebar.find('[data-testid="filter-groups-btn"]').exists()).toBe(false);
    expect(sidebar.find('[data-testid="sidebar-empty-state"]').exists()).toBe(false);
    expect(sidebar.findAll('[data-testid="bot-item"]')).toHaveLength(1);
    expect(sidebar.get('[data-testid="bot-item"]').text()).toContain('Prime');
    expect(sidebar.get('[data-testid="filter-archived-btn"]').text()).toContain('1');

    wrapper.unmount();
  });
});

describe('GroupModal archived Bot filtering and member badge', () => {
  it('initializes create-mode defaults from active Bots only and hides archived Bots', async () => {
    const archivedFirst = makeBot({
      id: 'bot-archived-1',
      name: 'Archived One',
      isDefault: false,
      archivedAt: NOW,
    });
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const coder = makeBot({ id: 'bot-coder', name: 'Coder', isDefault: false, archivedAt: null });

    const wrapper = mount(GroupModal, {
      props: {
        open: true,
        bots: [archivedFirst, prime, coder],
        editingGroup: null,
      },
    });
    try {
      await flushPromises();

      const options = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[data-testid="group-member-option"]'),
      );
      expect(options).toHaveLength(2);
      expect(options.map((el) => el.textContent ?? '').join(' ')).not.toContain('Archived One');
      expect(options.every((el) => el.getAttribute('aria-pressed') === 'true')).toBe(true);

      document.body.querySelector<HTMLButtonElement>('[data-testid="group-submit-btn"]')!.click();
      await flushPromises();

      expect(wrapper.emitted('submit')?.[0]?.[0]).toMatchObject({
        memberBotIds: ['bot-prime', 'bot-coder'],
      });
    } finally {
      wrapper.unmount();
    }
  });

  it('shows attached archived members with 已归档 badge while hiding unattached archived Bots when editing', async () => {
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const attachedArchived = makeBot({
      id: 'bot-archived-attached',
      name: 'Legacy Reviewer',
      isDefault: false,
      archivedAt: NOW,
    });
    const unattachedArchived = makeBot({
      id: 'bot-archived-other',
      name: 'Hidden Archived',
      isDefault: false,
      archivedAt: NOW,
    });
    const editingGroup = makeGroup({
      id: 'group-edit',
      name: '历史评审组',
      memberBotIds: ['bot-prime', 'bot-archived-attached'],
    });

    const wrapper = mount(GroupModal, {
      props: {
        open: true,
        bots: [prime, attachedArchived, unattachedArchived],
        editingGroup,
      },
    });
    try {
      await flushPromises();

      const options = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[data-testid="group-member-option"]'),
      );
      expect(options).toHaveLength(2);
      const texts = options.map((el) => el.textContent ?? '');
      expect(texts.some((t) => t.includes('Prime'))).toBe(true);
      expect(texts.some((t) => t.includes('Legacy Reviewer') && t.includes('已归档'))).toBe(true);
      expect(texts.some((t) => t.includes('Hidden Archived'))).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});
