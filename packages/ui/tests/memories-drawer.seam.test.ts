import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import type { BotDto, MemoryDto, UserDto } from '@bots/protocol';
import AccountSettingsDrawer from '../src/components/AccountSettingsDrawer.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';

const USER: UserDto = {
  id: 'u1',
  email: 'user@example.com',
  displayName: 'Alice',
  createdAt: '2026-12-18T00:00:00.000Z',
};

const BOT: BotDto = {
  id: 'b1',
  userId: 'u1',
  name: 'Coder',
  description: 'Coding specialist',
  avatar: '🤖',
  systemPrompt: 'You are a coding assistant.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto',
  skillIds: [],
  isDefault: false,
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
};

const USER_MEMORY: MemoryDto = {
  id: 'um-1',
  scope: 'user',
  botId: null,
  content: 'Prefers concise Simplified Chinese replies',
  categories: ['preference'],
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
};

const USER_MEMORY_WORK: MemoryDto = {
  id: 'um-2',
  scope: 'user',
  botId: null,
  content: 'Works on TypeScript monorepo services',
  categories: ['Engineering', 'Stack'],
  createdAt: '2026-12-18T01:00:00.000Z',
  updatedAt: '2026-12-18T01:00:00.000Z',
};

const BOT_MEMORY: MemoryDto = {
  id: 'bm-1',
  scope: 'bot',
  botId: 'b1',
  content: 'Always run pnpm check before commit',
  categories: ['workflow'],
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
};

const BOT_MEMORY_STYLE: MemoryDto = {
  id: 'bm-2',
  scope: 'bot',
  botId: 'b1',
  content: 'Keep Vue templates concise',
  categories: ['Frontend'],
  createdAt: '2026-12-18T01:00:00.000Z',
  updatedAt: '2026-12-18T01:00:00.000Z',
};

describe('Layered Memory Drawer UI', () => {
  it('renders User Memory list in AccountSettingsDrawer and emits deleteUserMemory', async () => {
    const wrapper = mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [USER_MEMORY],
      },
    });

    expect(wrapper.get('[data-testid="user-memory-item-um-1"]').text()).toContain(
      'Prefers concise Simplified Chinese replies',
    );
    await wrapper.get('[data-testid="user-memory-delete-um-1"]').trigger('click');
    expect(wrapper.emitted('deleteUserMemory')).toEqual([['um-1']]);
  });

  it('renders Bot Memory list in ProfileDrawer, emits deleteBotMemory, and hides empty legacy notes when structured memories exist', async () => {
    const wrapper = mount(ProfileDrawer, {
      props: {
        open: true,
        bot: BOT,
        botMemories: [BOT_MEMORY],
        executionTargetStatus: {
          kind: 'cloud_sandbox',
          status: 'ready',
          label: 'Personal Cloud Sandbox',
        },
      },
    });

    expect(wrapper.get('[data-testid="bot-memory-item-bm-1"]').text()).toContain(
      'Always run pnpm check before commit',
    );
    expect(wrapper.find('[data-testid="profile-drawer-memory-notes"]').exists()).toBe(
      false,
    );
    await wrapper.get('[data-testid="bot-memory-delete-bm-1"]').trigger('click');
    expect(wrapper.emitted('deleteBotMemory')).toEqual([['bm-1']]);
  });

  it('omits search inputs when User Memory or Bot Memory lists are empty', () => {
    const accountWrapper = mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [],
      },
    });
    expect(accountWrapper.find('[data-testid="user-memory-search"]').exists()).toBe(false);
    expect(accountWrapper.findAll('input')).toHaveLength(0);

    const profileWrapper = mount(ProfileDrawer, {
      props: {
        open: true,
        bot: BOT,
        botMemories: [],
        executionTargetStatus: {
          kind: 'cloud_sandbox',
          status: 'ready',
          label: 'Personal Cloud Sandbox',
        },
      },
    });
    expect(profileWrapper.find('[data-testid="bot-memory-search"]').exists()).toBe(false);
    expect(profileWrapper.findAll('input')).toHaveLength(0);
  });

  it('filters User Memory and Bot Memory case-insensitively by content and categories and updates count pill', async () => {
    const accountWrapper = mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [USER_MEMORY, USER_MEMORY_WORK],
      },
    });

    const userSearch = accountWrapper.get('[data-testid="user-memory-search"]');
    expect(userSearch.attributes('type')).toBe('search');
    expect(accountWrapper.get('[data-testid="user-memory-count"]').text().trim()).toBe('2');

    // Match by content case-insensitively
    await userSearch.setValue('CHINESE');
    expect(accountWrapper.get('[data-testid="user-memory-count"]').text().trim()).toBe('1 / 2');
    expect(accountWrapper.find('[data-testid="user-memory-item-um-1"]').exists()).toBe(true);
    expect(accountWrapper.find('[data-testid="user-memory-item-um-2"]').exists()).toBe(false);

    // Match by category case-insensitively
    await userSearch.setValue('engineering');
    expect(accountWrapper.get('[data-testid="user-memory-count"]').text().trim()).toBe('1 / 2');
    expect(accountWrapper.find('[data-testid="user-memory-item-um-1"]').exists()).toBe(false);
    expect(accountWrapper.find('[data-testid="user-memory-item-um-2"]').exists()).toBe(true);

    // Whitespace-only query resets to full count without filtered / total format
    await userSearch.setValue('   ');
    expect(accountWrapper.get('[data-testid="user-memory-count"]').text().trim()).toBe('2');
    expect(accountWrapper.find('[data-testid="user-memory-item-um-1"]').exists()).toBe(true);
    expect(accountWrapper.find('[data-testid="user-memory-item-um-2"]').exists()).toBe(true);

    const profileWrapper = mount(ProfileDrawer, {
      props: {
        open: true,
        bot: BOT,
        botMemories: [BOT_MEMORY, BOT_MEMORY_STYLE],
        executionTargetStatus: {
          kind: 'cloud_sandbox',
          status: 'ready',
          label: 'Personal Cloud Sandbox',
        },
      },
    });

    const botSearch = profileWrapper.get('[data-testid="bot-memory-search"]');
    expect(botSearch.attributes('type')).toBe('search');
    expect(profileWrapper.get('[data-testid="bot-memory-count"]').text().trim()).toBe('2');

    await botSearch.setValue('PNPM');
    expect(profileWrapper.get('[data-testid="bot-memory-count"]').text().trim()).toBe('1 / 2');
    expect(profileWrapper.find('[data-testid="bot-memory-item-bm-1"]').exists()).toBe(true);
    expect(profileWrapper.find('[data-testid="bot-memory-item-bm-2"]').exists()).toBe(false);

    await botSearch.setValue('frontend');
    expect(profileWrapper.get('[data-testid="bot-memory-count"]').text().trim()).toBe('1 / 2');
    expect(profileWrapper.find('[data-testid="bot-memory-item-bm-1"]').exists()).toBe(false);
    expect(profileWrapper.find('[data-testid="bot-memory-item-bm-2"]').exists()).toBe(true);
  });

  it('shows 未找到匹配的记忆 when a search query matches zero loaded items', async () => {
    const wrapper = mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [USER_MEMORY, USER_MEMORY_WORK],
      },
    });

    const searchInput = wrapper.get('[data-testid="user-memory-search"]');
    await searchInput.setValue('nonexistent-query-xyz');

    expect(wrapper.get('[data-testid="user-memory-count"]').text().trim()).toBe('0 / 2');
    expect(wrapper.get('[data-testid="user-memory-search-empty"]').text().trim()).toBe(
      '未找到匹配的记忆',
    );
    expect(wrapper.find('[data-testid="user-memory-list"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="user-memory-empty"]').exists()).toBe(false);

    await searchInput.setValue('');
    expect(wrapper.find('[data-testid="user-memory-search-empty"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="user-memory-list"]').exists()).toBe(true);
  });

  it('displays loaded-window hint only when searching a list of 100 or more loaded memories', async () => {
    const makeMemories = (count: number): MemoryDto[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: `um-${idx + 1}`,
        scope: 'user' as const,
        botId: null,
        content: `Loaded memory item ${idx + 1}`,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      }));

    const belowLimitWrapper = mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: makeMemories(99),
      },
    });
    await belowLimitWrapper.get('[data-testid="user-memory-search"]').setValue('item 1');
    expect(belowLimitWrapper.get('[data-testid="user-memory-section"]').text()).not.toContain(
      '仅搜索已加载的 100 条记忆',
    );

    const atLimitWrapper = mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: makeMemories(100),
      },
    });
    const searchInput = atLimitWrapper.get('[data-testid="user-memory-search"]');
    expect(atLimitWrapper.get('[data-testid="user-memory-section"]').text()).not.toContain(
      '仅搜索已加载的 100 条记忆',
    );

    await searchInput.setValue('   ');
    expect(atLimitWrapper.get('[data-testid="user-memory-section"]').text()).not.toContain(
      '仅搜索已加载的 100 条记忆',
    );

    await searchInput.setValue('item 42');
    expect(atLimitWrapper.get('[data-testid="user-memory-count"]').text().trim()).toBe('1 / 100');
    expect(atLimitWrapper.get('[data-testid="user-memory-section"]').text()).toContain(
      '仅搜索已加载的 100 条记忆',
    );
  });
});
