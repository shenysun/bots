import { nextTick } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  createBotsClient,
  WS_READY_STATE,
  type BotsClient,
  type PlatformBridge,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketMessageEventLike,
} from '@bots/client-core';
import type { BotDto, MemoriesUpdateParams, MemoryDto, MemoryScope, UserDto, WsReqFrame } from '@bots/protocol';
import AccountSettingsDrawer from '../src/components/AccountSettingsDrawer.vue';
import AppShell from '../src/components/AppShell.vue';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import MemoryListSection from '../src/components/MemoryListSection.vue';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';
import { createTestClientState } from './support/test-client-state.js';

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
  secretIds: [],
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
  const mountedWrappers: Array<{ unmount: () => void }> = [];

  function track<T extends { unmount: () => void }>(wrapper: T): T {
    mountedWrappers.push(wrapper);
    return wrapper;
  }

  afterEach(() => {
    for (const w of mountedWrappers) {
      w.unmount();
    }
    mountedWrappers.length = 0;
  });

  it('renders User Memory list in AccountSettingsDrawer and emits deleteUserMemory', async () => {
    const wrapper = track(mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [USER_MEMORY],
      },
    }));

    expect(wrapper.get('[data-testid="user-memory-item-um-1"]').text()).toContain(
      'Prefers concise Simplified Chinese replies',
    );
    await wrapper.get('[data-testid="user-memory-delete-um-1"]').trigger('click');
    expect(wrapper.emitted('deleteUserMemory')).toEqual([['um-1']]);
  });

  it('renders Bot Memory list in ProfileDrawer, emits deleteBotMemory, and hides empty legacy notes when structured memories exist', async () => {
    const wrapper = track(mount(ProfileDrawer, {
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
    }));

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
    const accountWrapper = track(mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [],
      },
    }));
    expect(accountWrapper.find('[data-testid="user-memory-search"]').exists()).toBe(false);
    expect(accountWrapper.findAll('input')).toHaveLength(0);

    const profileWrapper = track(mount(ProfileDrawer, {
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
    }));
    expect(profileWrapper.find('[data-testid="bot-memory-search"]').exists()).toBe(false);
    expect(profileWrapper.findAll('input')).toHaveLength(0);
  });

  it('filters User Memory and Bot Memory case-insensitively by content and categories and updates count pill', async () => {
    const accountWrapper = track(mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [USER_MEMORY, USER_MEMORY_WORK],
      },
    }));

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

    const profileWrapper = track(mount(ProfileDrawer, {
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
    }));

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
    const wrapper = track(mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [USER_MEMORY, USER_MEMORY_WORK],
      },
    }));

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

    const belowLimitWrapper = track(mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: makeMemories(99),
      },
    }));
    await belowLimitWrapper.get('[data-testid="user-memory-search"]').setValue('item 1');
    expect(belowLimitWrapper.get('[data-testid="user-memory-section"]').text()).not.toContain(
      '仅搜索已加载的 100 条记忆',
    );

    const atLimitWrapper = track(mount(AccountSettingsDrawer, {
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: makeMemories(100),
      },
    }));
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

  it('handles inline edit open, single-row editing, validation, unchanged no-op, Cmd/Ctrl+Enter save, and failure draft preservation', async () => {
    const readOnlyWrapper = mount(MemoryListSection, {
      props: {
        title: '用户记忆',
        emptyText: 'empty',
        memories: [USER_MEMORY],
        testIdPrefix: 'user-memory',
      },
    });
    expect(readOnlyWrapper.find('[data-testid="user-memory-edit-um-1"]').exists()).toBe(false);

    const longMemory: MemoryDto = {
      ...USER_MEMORY_WORK,
      content: 'x'.repeat(2_050),
    };
    const updateMemory = vi
      .fn<(memoryId: string, content: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);

    const wrapper = mount(MemoryListSection, {
      props: {
        title: '用户记忆',
        emptyText: 'empty',
        memories: [USER_MEMORY, longMemory],
        testIdPrefix: 'user-memory',
        updateMemory,
      },
    });

    // Open row 1, then open row 2 -> only one row edited at a time
    await wrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
    expect(wrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(true);
    await wrapper.get('[data-testid="user-memory-edit-um-2"]').trigger('click');
    expect(wrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(false);

    // >2,000-char entry opens without maxlength truncation, disables save, shows inline hint
    const longInput = wrapper.get('[data-testid="user-memory-edit-input-um-2"]');
    expect(longInput.attributes('maxlength')).toBeUndefined();
    expect((longInput.element as HTMLTextAreaElement).value).toHaveLength(2_050);
    const longSaveBtn = wrapper.get('[data-testid="user-memory-edit-save-um-2"]');
    expect(longSaveBtn.attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="user-memory-edit-hint-um-2"]').text()).toContain('2,000');

    // Blank draft disables save and shows inline hint
    await longInput.setValue('   ');
    expect(longSaveBtn.attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-testid="user-memory-edit-hint-um-2"]').text()).not.toBe('');

    // Cancel and edit row 1 for unchanged no-op
    await wrapper.get('[data-testid="user-memory-edit-cancel-um-2"]').trigger('click');
    await wrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
    const input1 = wrapper.get('[data-testid="user-memory-edit-input-um-1"]');
    await input1.setValue(`  ${USER_MEMORY.content}  `);
    await wrapper.get('[data-testid="user-memory-edit-save-um-1"]').trigger('click');
    expect(updateMemory).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(false);

    // Failure (false) and rejection both keep editor open with draft preserved
    await wrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
    await wrapper
      .get('[data-testid="user-memory-edit-input-um-1"]')
      .setValue('  Updated Chinese preference  ');
    await wrapper.get('[data-testid="user-memory-edit-save-um-1"]').trigger('click');
    await flushPromises();
    expect(updateMemory).toHaveBeenNthCalledWith(1, 'um-1', 'Updated Chinese preference');
    expect(
      (wrapper.get('[data-testid="user-memory-edit-input-um-1"]').element as HTMLTextAreaElement)
        .value,
    ).toBe('  Updated Chinese preference  ');

    // Reject keeps draft intact too
    await wrapper.get('[data-testid="user-memory-edit-save-um-1"]').trigger('click');
    await flushPromises();
    expect(updateMemory).toHaveBeenNthCalledWith(2, 'um-1', 'Updated Chinese preference');
    expect(wrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(true);

    // Cmd+Enter submits save and closes editor on true
    await wrapper
      .get('[data-testid="user-memory-edit-input-um-1"]')
      .trigger('keydown', { key: 'Enter', metaKey: true });
    await flushPromises();
    expect(updateMemory).toHaveBeenNthCalledWith(3, 'um-1', 'Updated Chinese preference');
    expect(wrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(false);

    // Ctrl+Enter submits save as well
    await wrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
    await wrapper
      .get('[data-testid="user-memory-edit-input-um-1"]')
      .setValue('Saved via Ctrl+Enter');
    await wrapper
      .get('[data-testid="user-memory-edit-input-um-1"]')
      .trigger('keydown', { key: 'Enter', ctrlKey: true });
    await flushPromises();
    expect(updateMemory).toHaveBeenNthCalledWith(4, 'um-1', 'Saved via Ctrl+Enter');
    expect(wrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(false);
    await nextTick();
  });

  it('restores focus on cancel, save success, and external removal to search input or section container', async () => {
    const updateMemory = vi.fn<(memoryId: string, content: string) => Promise<boolean>>(
      async () => true,
    );
    const wrapper = mount(MemoryListSection, {
      attachTo: document.body,
      props: {
        title: '用户记忆',
        emptyText: 'empty',
        memories: [USER_MEMORY, USER_MEMORY_WORK],
        testIdPrefix: 'user-memory',
        updateMemory,
      },
    });

    try {
      // Cancel restores focus to the row's edit button
      await wrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
      await nextTick();
      expect(document.activeElement).toBe(
        wrapper.get('[data-testid="user-memory-edit-input-um-1"]').element,
      );
      await wrapper.get('[data-testid="user-memory-edit-cancel-um-1"]').trigger('click');
      await nextTick();
      expect(document.activeElement).toBe(
        wrapper.get('[data-testid="user-memory-edit-um-1"]').element,
      );

      // Save success restores focus to the row's edit button
      await wrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
      await wrapper
        .get('[data-testid="user-memory-edit-input-um-1"]')
        .setValue('Refined Chinese reply preference');
      await wrapper.get('[data-testid="user-memory-edit-save-um-1"]').trigger('click');
      await flushPromises();
      await nextTick();
      expect(document.activeElement).toBe(
        wrapper.get('[data-testid="user-memory-edit-um-1"]').element,
      );

      // External removal while other items remain exits edit mode and focuses search input
      await wrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
      await nextTick();
      await wrapper.setProps({ memories: [USER_MEMORY_WORK] });
      await nextTick();
      expect(wrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(false);
      expect(document.activeElement).toBe(
        wrapper.get('[data-testid="user-memory-search"]').element,
      );

      // External removal of the last remaining item focuses the section container
      await wrapper.get('[data-testid="user-memory-edit-um-2"]').trigger('click');
      await nextTick();
      await wrapper.setProps({ memories: [] });
      await nextTick();
      expect(wrapper.find('[data-testid="user-memory-edit-input-um-2"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="user-memory-search"]').exists()).toBe(false);
      expect(document.activeElement).toBe(
        wrapper.get('[data-testid="user-memory-section"]').element,
      );
    } finally {
      wrapper.unmount();
    }
  });

  it('cancels inline edit on Escape without closing AccountSettingsDrawer or ProfileDrawer, and resets ProfileDrawer memory state on Bot switch', async () => {
    const dispatchEscape = (target: EventTarget) =>
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const updateUserMemory = vi.fn(async () => true);
    const accountWrapper = track(mount(AccountSettingsDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        userMemories: [USER_MEMORY, USER_MEMORY_WORK],
        updateUserMemory,
      },
    }));

    // Escape from textarea, Save button, Cancel button, and outside-section header button all cancel edit without closing drawer
    for (const focusTestId of [
      'user-memory-edit-input-um-1',
      'user-memory-edit-save-um-1',
      'user-memory-edit-cancel-um-1',
      'close-settings-drawer-btn',
    ]) {
      await accountWrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
      await nextTick();
      const target = accountWrapper.get(`[data-testid="${focusTestId}"]`).element as HTMLElement;
      target.focus();
      expect(document.activeElement).toBe(target);
      dispatchEscape(target);
      await nextTick();
      expect(accountWrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(false);
      expect(accountWrapper.emitted('close')).toBeUndefined();
      expect(document.activeElement).toBe(accountWrapper.get('[data-testid="user-memory-edit-um-1"]').element);
    }

    // Filtering out an actively edited row exits edit mode without stealing search focus so Escape closes the drawer
    await accountWrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
    await nextTick();
    const searchInput = accountWrapper.get('[data-testid="user-memory-search"]');
    (searchInput.element as HTMLInputElement).focus();
    await searchInput.setValue('TypeScript');
    await nextTick();
    expect(accountWrapper.find('[data-testid="user-memory-edit-input-um-1"]').exists()).toBe(false);
    expect(document.activeElement).toBe(searchInput.element);

    dispatchEscape(searchInput.element);
    await nextTick();
    expect(accountWrapper.emitted('close')).toHaveLength(1);
    accountWrapper.unmount();

    const bot2: BotDto = { ...BOT, id: 'b2', name: 'Reviewer' };
    const bot2Memory: MemoryDto = {
      ...BOT_MEMORY,
      id: 'bm-b2',
      botId: 'b2',
      content: 'Focus on security regressions',
    };
    const updateBotMemory = vi.fn(async () => true);
    const profileWrapper = track(mount(ProfileDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        bot: BOT,
        botMemories: [BOT_MEMORY],
        updateBotMemory,
        executionTargetStatus: {
          kind: 'cloud_sandbox',
          status: 'ready',
          label: 'Personal Cloud Sandbox',
        },
      },
    }));

    await profileWrapper.get('[data-testid="bot-memory-search"]').setValue('pnpm');
    await profileWrapper.get('[data-testid="bot-memory-edit-bm-1"]').trigger('click');
    await nextTick();
    dispatchEscape(profileWrapper.get('[data-testid="bot-memory-edit-input-bm-1"]').element);
    await nextTick();
    expect(profileWrapper.find('[data-testid="bot-memory-edit-input-bm-1"]').exists()).toBe(false);
    expect(profileWrapper.emitted('close')).toBeUndefined();

    // Re-open edit and switch active Bot -> keyed MemoryListSection resets search and edit state
    await profileWrapper.get('[data-testid="bot-memory-edit-bm-1"]').trigger('click');
    await nextTick();
    await profileWrapper.setProps({ bot: bot2, botMemories: [bot2Memory] });
    await nextTick();

    expect((profileWrapper.get('[data-testid="bot-memory-search"]').element as HTMLInputElement).value).toBe('');
    expect(profileWrapper.find('[data-testid="bot-memory-edit-input-bm-b2"]').exists()).toBe(false);
    expect(profileWrapper.get('[data-testid="bot-memory-item-bm-b2"]').text()).toContain(
      'Focus on security regressions',
    );
  });

  it('refreshes Bot Memory in AppShell when switching active Bot while ProfileDrawer is open', async () => {
    const bot2: BotDto = { ...BOT, id: 'b2', name: 'Reviewer' };
    const wrapper = track(mount(AppShell, {
      attachTo: document.body,
      props: {
        state: createTestClientState({
          user: USER,
          bots: [BOT, bot2],
          selectedSessionId: BOT.id,
          botMemoriesByBotId: { [BOT.id]: [BOT_MEMORY] },
        }),
      },
    }));

    // Switching Bot while ProfileDrawer is closed does not emit refreshMemories
    await wrapper.setProps({
      state: createTestClientState({
        user: USER,
        bots: [BOT, bot2],
        selectedSessionId: bot2.id,
      }),
    });
    expect(wrapper.emitted('refreshMemories')).toBeUndefined();

    // Open ProfileDrawer -> refreshes b2, then switch back to b1 -> refreshes b1
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await wrapper.setProps({
      state: createTestClientState({
        user: USER,
        bots: [BOT, bot2],
        selectedSessionId: BOT.id,
      }),
    });
    expect(wrapper.emitted('refreshMemories')).toEqual([
      [{ scope: 'bot', botId: 'b2' }],
      [{ scope: 'bot', botId: 'b1' }],
    ]);
  });
});

function createMemoryWorkspaceChannel() {
  const bot2: BotDto = { ...BOT, id: 'b2', name: 'Reviewer', isDefault: false };
  const bots: BotDto[] = [{ ...BOT, isDefault: true }, bot2];
  let userMemories: MemoryDto[] = [USER_MEMORY];
  const botMemoriesByBotId: Record<string, MemoryDto[]> = {
    b1: [BOT_MEMORY],
    b2: [{ ...BOT_MEMORY_STYLE, id: 'bm-b2', botId: 'b2', content: 'Review PR security boundaries' }],
  };
  const listedScopes: Array<{ scope: MemoryScope; botId?: string }> = [];
  const updateCalls: MemoriesUpdateParams[] = [];
  let failNextUpdate = true;

  class InMemoryWs implements WebSocketLike {
    readyState: number = WS_READY_STATE.CONNECTING;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: WebSocketMessageEventLike) => void) | null = null;
    onclose: ((event: WebSocketCloseEventLike) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    constructor() {
      queueMicrotask(() => {
        this.readyState = WS_READY_STATE.OPEN;
        this.onopen?.({});
        this.emitEvent('connection.ready', { user: USER, connectionId: 'conn-mem' });
      });
    }
    emitEvent(event: string, payload: unknown): void {
      this.onmessage?.({ data: JSON.stringify({ type: 'event', event, payload }) });
    }
    send(data: string): void {
      const req = JSON.parse(data) as WsReqFrame;
      const ok = (payload: unknown) =>
        this.onmessage?.({ data: JSON.stringify({ type: 'res', id: req.id, ok: true, data: payload }) });
      const fail = (message: string) =>
        this.onmessage?.({
          data: JSON.stringify({ type: 'res', id: req.id, ok: false, error: { code: 'INTERNAL_ERROR', message } }),
        });
      switch (req.method) {
        case 'bots.list': return ok({ bots });
        case 'groups.list': return ok({ groups: [] });
        case 'machines.list': return ok({ machines: [] });
        case 'connectors.list': return ok({ connectors: [] });
        case 'skills.list': return ok({ skills: [] });
        case 'chat.messages.list': return ok({ sessionId: (req.params as { sessionId: string }).sessionId, messages: [] });
        case 'chat.subscribe': return ok({ mode: 'snapshot', sessionId: (req.params as { sessionId: string }).sessionId, runId: null, status: null });
        case 'memories.list': {
          const p = req.params as { scope: MemoryScope; botId?: string };
          listedScopes.push(p);
          return ok({ memories: p.scope === 'user' ? userMemories : (botMemoriesByBotId[p.botId ?? ''] ?? []) });
        }
        case 'memories.update': {
          const p = req.params as { scope: MemoryScope; memoryId: string; content: string; botId?: string };
          updateCalls.push(p);
          if (failNextUpdate) {
            failNextUpdate = false;
            return fail('Memory backend temporarily unavailable');
          }
          const updatedAt = '2026-12-19T00:00:00.000Z';
          if (p.scope === 'user') {
            userMemories = userMemories.map((m) => (m.id === p.memoryId ? { ...m, content: p.content, updatedAt } : m));
            const updated = userMemories.find((m) => m.id === p.memoryId)!;
            this.emitEvent('memories.updated', { scope: 'user', botId: null, memories: userMemories });
            return ok({ memory: updated });
          }
          const targetBotId = p.botId ?? '';
          const next = (botMemoriesByBotId[targetBotId] ?? []).map((m) =>
            m.id === p.memoryId ? { ...m, content: p.content, updatedAt } : m,
          );
          botMemoriesByBotId[targetBotId] = next;
          const updated = next.find((m) => m.id === p.memoryId)!;
          this.emitEvent('memories.updated', { scope: 'bot', botId: targetBotId, memories: next });
          return ok({ memory: updated });
        }
        default: return ok({});
      }
    }
    close(code = 1000, reason = ''): void {
      this.readyState = WS_READY_STATE.CLOSED;
      this.onclose?.({ code, reason });
    }
  }

  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const path = new URL(typeof input === 'string' ? input : input.toString()).pathname;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path === '/healthz') return json({ ok: true, service: 'bots-server', devLoginEnabled: true });
    if (path === '/api/auth/me' || path === '/api/auth/dev-login') return json({ user: USER });
    if (path === '/api/auth/ws-ticket') return json({ ticket: 't-mem', expiresAt: new Date(Date.now() + 30_000).toISOString() });
    return new Response('{}', { status: 404 });
  };
  const storage = new Map<string, string>();
  const bridge: PlatformBridge = {
    fetch: fakeFetch,
    createWebSocket: () => new InMemoryWs(),
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); }, removeItem: (k) => { storage.delete(k); } },
    randomUUID: () => crypto.randomUUID(),
  };
  return { bridge, listedScopes, updateCalls };
}

describe('Memory Inline Edit Workspace Seam — BotsWorkspace -> AppShell -> Drawers', () => {
  const clients: BotsClient[] = [];
  const wrappers: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
    for (const c of clients) c.dispose();
    clients.length = 0;
  });

  it('wires User Memory and Bot Memory inline edits, preserves draft on host error, and refreshes Bot Memory on Bot switch', async () => {
    const channel = createMemoryWorkspaceChannel();
    const client = createBotsClient({
      baseUrl: 'http://localhost',
      wsUrl: 'ws://localhost/ws',
      bridge: channel.bridge,
      heartbeatIntervalMs: 60_000,
    });
    clients.push(client);
    await client.devQuickLogin();

    const wrapper = mount(BotsWorkspace, { attachTo: document.body, props: { client } });
    wrappers.push(wrapper);
    await flushPromises();

    // 1. AccountSettingsDrawer: error surfaces memoryError & preserves draft, retry succeeds
    await wrapper.get('[data-testid="desktop-sidebar"] [data-testid="open-settings-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="user-memory-edit-um-1"]').trigger('click');
    await wrapper.get('[data-testid="user-memory-edit-input-um-1"]').setValue('Prefers concise Chinese with examples');
    await wrapper.get('[data-testid="user-memory-edit-save-um-1"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="user-memory-error"]').text()).toContain('Memory backend temporarily unavailable');
    expect((wrapper.get('[data-testid="user-memory-edit-input-um-1"]').element as HTMLTextAreaElement).value).toBe(
      'Prefers concise Chinese with examples',
    );

    await wrapper.get('[data-testid="user-memory-edit-save-um-1"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="user-memory-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="user-memory-item-um-1"]').text()).toContain('Prefers concise Chinese with examples');

    // 2. ProfileDrawer: edit Bot 1 memory, then switch to Bot 2 while drawer stays open
    await wrapper.get('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="bot-memory-edit-bm-1"]').trigger('click');
    await wrapper.get('[data-testid="bot-memory-edit-input-bm-1"]').setValue('Run pnpm check and review checklist');
    await wrapper.get('[data-testid="bot-memory-edit-save-bm-1"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="bot-memory-item-bm-1"]').text()).toContain('Run pnpm check and review checklist');
    expect(channel.updateCalls).toContainEqual({
      scope: 'bot',
      botId: 'b1',
      memoryId: 'bm-1',
      content: 'Run pnpm check and review checklist',
    });

    // Switch to Bot 2 while ProfileDrawer is open -> loads Bot 2 memories and resets search
    await wrapper.get('[data-testid="bot-memory-search"]').setValue('check');
    await wrapper.get('[data-testid="desktop-sidebar"]').findAll('[data-testid="bot-item"]')[1]!.trigger('click');
    await flushPromises();
    expect(channel.listedScopes).toContainEqual({ scope: 'bot', botId: 'b2' });
    expect((wrapper.get('[data-testid="bot-memory-search"]').element as HTMLInputElement).value).toBe('');
    expect(wrapper.get('[data-testid="bot-memory-item-bm-b2"]').text()).toContain('Review PR security boundaries');
  });
});
