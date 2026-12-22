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

const BOT_MEMORY: MemoryDto = {
  id: 'bm-1',
  scope: 'bot',
  botId: 'b1',
  content: 'Always run pnpm check before commit',
  categories: ['workflow'],
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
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
});
