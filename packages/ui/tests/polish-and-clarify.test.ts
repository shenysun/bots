import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { BotDto, GroupDto, UserDto } from '@bots/protocol';
import AuthView from '../src/components/AuthView.vue';
import GroupAvatar from '../src/components/GroupAvatar.vue';
import SidebarContent from '../src/components/SidebarContent.vue';
import { formatWsStatusLabel } from '../src/utils/botVisualState.js';

const NOW = new Date().toISOString();

const TEST_USER: UserDto = {
  id: 'user-1',
  email: 'demo@bots.local',
  displayName: '测试用户',
  createdAt: NOW,
};

const TEST_BOTS: BotDto[] = [
  {
    id: 'bot-prime',
    userId: 'user-1',
    name: 'Prime',
    description: '你的默认主 Bot',
    avatar: 'sparkles',
    systemPrompt: '你是主助手。',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'bot-coder',
    userId: 'user-1',
    name: 'Coder',
    description: '代码评审与架构助手',
    avatar: 'terminal',
    systemPrompt: '专注工程质量。',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'prefer_desktop',
    skillIds: [],
    secretIds: [],
    isDefault: false,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const TEST_GROUPS: GroupDto[] = [
  {
    id: 'group-1',
    userId: 'user-1',
    name: '核心评审组',
    description: '多 Bot 协作组',
    memberBotIds: ['bot-prime', 'bot-coder'],
    createdAt: NOW,
    updatedAt: NOW,
  },
];

describe('Issue #19 copy unification & polish details', () => {
  it('uses novalidate and unified Chinese validation banner on AuthView', async () => {
    const wrapper = mount(AuthView, {
      props: {
        isLoading: false,
        error: null,
        devLoginEnabled: true,
      },
    });

    const form = wrapper.get('form');
    expect(form.attributes('novalidate')).toBeDefined();

    // Empty submit shows unified custom error banner
    await form.trigger('submit');
    await flushPromises();
    expect(wrapper.emitted('login')).toBeUndefined();

    const errorBanner = wrapper.get('[data-testid="auth-error"]');
    expect(errorBanner.attributes('role')).toBe('alert');
    expect(errorBanner.text()).toContain('请输入有效的邮箱地址');

    // Fill invalid email -> shows unified validation error
    await wrapper.get('[data-testid="email-input"]').setValue('not-an-email');
    await wrapper.get('[data-testid="password-input"]').setValue('12345678');
    await form.trigger('submit');
    await flushPromises();
    expect(wrapper.emitted('login')).toBeUndefined();
    expect(wrapper.get('[data-testid="auth-error"]').text()).toContain(
      '请输入有效的邮箱地址',
    );
  });

  it('supports inline search clear and one-click empty-state filter reset in SidebarContent', async () => {
    const wrapper = mount(SidebarContent, {
      props: {
        user: TEST_USER,
        bots: TEST_BOTS,
        groups: TEST_GROUPS,
        selectedSessionId: 'bot-prime',
        wsStatus: 'connected',
      },
    });

    // Connection status uses natural Chinese copy without raw "WS:" jargon
    expect(wrapper.text()).toContain('已连接');
    expect(wrapper.text()).not.toContain('WS:');

    const searchInput = wrapper.get('[data-testid="sidebar-search-input"]');
    await searchInput.setValue('不存在的关键词');
    await flushPromises();

    // Inline clear button & empty state reset button both appear
    expect(wrapper.find('[data-testid="sidebar-search-clear-btn"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="sidebar-empty-state"]').text()).toContain(
      '未找到匹配的会话',
    );

    // One-click reset restores full list
    await wrapper.get('[data-testid="sidebar-reset-filter-btn"]').trigger('click');
    await flushPromises();

    expect((searchInput.element as HTMLInputElement).value).toBe('');
    expect(wrapper.find('[data-testid="sidebar-empty-state"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="bot-item"]').length).toBe(2);
    expect(wrapper.findAll('[data-testid="group-item"]').length).toBe(1);
  });

  it('keeps GroupAvatar container overflow-visible so active halos are never clipped', () => {
    const wrapper = mount(GroupAvatar, {
      props: {
        name: '核心评审组',
        members: TEST_BOTS,
        state: 'working',
        size: 'md',
      },
    });

    expect(wrapper.classes()).toContain('overflow-visible');
    expect(wrapper.classes()).not.toContain('overflow-hidden');
  });

  it('formats all WebSocket statuses into consistent Chinese labels', () => {
    expect(formatWsStatusLabel('connected')).toBe('已连接');
    expect(formatWsStatusLabel('connecting')).toBe('连接中');
    expect(formatWsStatusLabel('reconnecting')).toBe('重连中');
    expect(formatWsStatusLabel('disconnected')).toBe('未连接');
  });
});
