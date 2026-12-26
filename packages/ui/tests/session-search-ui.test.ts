import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BotDto,
  ChatMessageDto,
  GroupDto,
  SessionSearchHitDto,
  SessionsSearchResult,
  UserDto,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import ChatStage from '../src/components/ChatStage.vue';
import SidebarContent from '../src/components/SidebarContent.vue';
import { createTestClientState } from './support/test-client-state.js';

const NOW = '2026-12-26T00:00:00.000Z';

const TEST_USER: UserDto = {
  id: 'user-1',
  email: 'search@bots.local',
  displayName: '搜索测试',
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

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SidebarContent cross-tab search and debounced message hits', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('searches active and archived titles across tabs, labels archived matches, and restores 已归档 tab on clear', async () => {
    vi.useFakeTimers();
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const activeCoder = makeBot({
      id: 'bot-coder',
      name: 'Alpha Coder',
      isDefault: false,
      archivedAt: null,
    });
    const archivedNotes = makeBot({
      id: 'bot-archived',
      name: 'Alpha Notes',
      isDefault: false,
      archivedAt: NOW,
    });
    const archivedGroup = makeGroup({
      id: 'group-archived',
      name: 'Alpha Archive Group',
      archivedAt: NOW,
    });

    const hit: SessionSearchHitDto = {
      sessionId: 'bot-archived',
      kind: 'bot',
      title: 'Alpha Notes',
      archived: true,
      messageId: 'msg-42',
      role: 'assistant',
      snippet: '…Alpha 项目复盘摘要…',
      matchedAt: NOW,
    };
    const searchSessions = vi.fn(async (query: string): Promise<SessionsSearchResult> => ({
      query,
      results: [hit],
      truncated: true,
    }));

    const wrapper = mount(SidebarContent, {
      props: {
        user: TEST_USER,
        bots: [prime, activeCoder, archivedNotes],
        groups: [archivedGroup],
        selectedSessionId: 'bot-prime',
        wsStatus: 'connected',
        searchSessions,
      },
    });

    // Switch to 已归档 tab first
    await wrapper.get('[data-testid="filter-archived-btn"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('[data-testid="bot-item"]').map((el) => el.text())).toEqual([
      expect.stringContaining('Alpha Notes'),
    ]);

    // Type query while on 已归档 tab -> immediately surfaces BOTH active & archived session matches
    const input = wrapper.get('[data-testid="sidebar-search-input"]');
    await input.setValue('Alpha');
    await flushPromises();

    const botItems = wrapper.findAll('[data-testid="bot-item"]');
    expect(botItems).toHaveLength(2);
    expect(botItems[0]!.text()).toContain('Alpha Coder');
    expect(botItems[0]!.find('[data-testid="session-archived-badge"]').exists()).toBe(false);
    expect(botItems[1]!.text()).toContain('Alpha Notes');
    expect(botItems[1]!.find('[data-testid="session-archived-badge"]').exists()).toBe(true);

    const groupItems = wrapper.findAll('[data-testid="group-item"]');
    expect(groupItems).toHaveLength(1);
    expect(groupItems[0]!.find('[data-testid="session-archived-badge"]').exists()).toBe(true);

    // Debounce guard: not called before 250ms
    await vi.advanceTimersByTimeAsync(200);
    expect(searchSessions).not.toHaveBeenCalled();

    // Fires at 250ms and renders SidebarSearchHits
    await vi.advanceTimersByTimeAsync(50);
    await flushPromises();
    expect(searchSessions).toHaveBeenCalledTimes(1);
    expect(searchSessions).toHaveBeenCalledWith('Alpha');

    const hitsSection = wrapper.get('[data-testid="sidebar-search-hits"]');
    expect(hitsSection.text()).toContain('消息记录');
    const hitButtons = wrapper.findAll('[data-testid="search-hit-item"]');
    expect(hitButtons).toHaveLength(1);
    expect(hitButtons[0]!.text()).toContain('Alpha Notes');
    expect(hitButtons[0]!.text()).toContain('Alpha 项目复盘摘要');
    expect(hitButtons[0]!.find('[data-testid="search-hit-archived-badge"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="search-hits-truncated"]').exists()).toBe(true);

    // Clicking a hit emits selectSearchHit
    await hitButtons[0]!.trigger('click');
    expect(wrapper.emitted('selectSearchHit')).toEqual([
      [{ sessionId: 'bot-archived', messageId: 'msg-42' }],
    ]);

    // Clearing search via inline clear button resets hits and restores 已归档 tab
    await wrapper.get('[data-testid="sidebar-search-clear-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="sidebar-search-hits"]').exists()).toBe(false);
    const restoredBots = wrapper.findAll('[data-testid="bot-item"]');
    expect(restoredBots).toHaveLength(1);
    expect(restoredBots[0]!.text()).toContain('Alpha Notes');
    expect(wrapper.findAll('[data-testid="group-item"]')).toHaveLength(1);
    wrapper.unmount();
  });

  it('discards stale out-of-order search responses and cancels pending results on clear', async () => {
    vi.useFakeTimers();
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true });
    const req1 = makeDeferred<SessionsSearchResult>();
    const req2 = makeDeferred<SessionsSearchResult>();
    const req3 = makeDeferred<SessionsSearchResult>();
    const searchSessions = vi
      .fn<(query: string) => Promise<SessionsSearchResult>>()
      .mockReturnValueOnce(req1.promise)
      .mockReturnValueOnce(req2.promise)
      .mockReturnValueOnce(req3.promise);

    const wrapper = mount(SidebarContent, {
      props: {
        user: TEST_USER,
        bots: [prime],
        groups: [],
        selectedSessionId: 'bot-prime',
        wsStatus: 'connected',
        searchSessions,
      },
    });

    const input = wrapper.get('[data-testid="sidebar-search-input"]');

    // First query "first" fires after 250ms (stays in-flight)
    await input.setValue('first');
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(searchSessions).toHaveBeenCalledWith('first');

    // Second query "second" fires after 250ms
    await input.setValue('second');
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(searchSessions).toHaveBeenCalledWith('second');

    // Second resolves first
    req2.resolve({
      query: 'second',
      results: [
        {
          sessionId: 'bot-prime',
          kind: 'bot',
          title: 'Prime',
          archived: false,
          messageId: 'm-second',
          role: 'user',
          snippet: 'fresh second hit',
          matchedAt: NOW,
        },
      ],
      truncated: false,
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="search-hit-item"]').text()).toContain('fresh second hit');

    // Stale first response arrives later -> MUST be discarded
    req1.resolve({
      query: 'first',
      results: [
        {
          sessionId: 'bot-prime',
          kind: 'bot',
          title: 'Prime',
          archived: false,
          messageId: 'm-first',
          role: 'user',
          snippet: 'stale first hit',
          matchedAt: NOW,
        },
      ],
      truncated: false,
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="search-hit-item"]').text()).toContain('fresh second hit');
    expect(wrapper.text()).not.toContain('stale first hit');

    // Third query fired, then cleared before it resolves -> late resolution ignored
    await input.setValue('third');
    await vi.advanceTimersByTimeAsync(250);
    await flushPromises();
    expect(searchSessions).toHaveBeenCalledWith('third');

    await input.setValue('');
    await flushPromises();
    expect(wrapper.find('[data-testid="sidebar-search-hits"]').exists()).toBe(false);

    req3.resolve({
      query: 'third',
      results: [
        {
          sessionId: 'bot-prime',
          kind: 'bot',
          title: 'Prime',
          archived: false,
          messageId: 'm-third',
          role: 'user',
          snippet: 'late third hit',
          matchedAt: NOW,
        },
      ],
      truncated: false,
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="sidebar-search-hits"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('late third hit');
    wrapper.unmount();
  });
});

function makeMessage(id: string, content: string, role: 'user' | 'assistant' = 'assistant'): ChatMessageDto {
  return {
    id,
    role,
    content,
    createdAt: NOW,
  };
}

describe('ChatStage jump-to-message scroll and temporary highlight', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for async message load, scrolls target [data-message-id] into view without snapping to bottom, and clears highlight after timeout', async () => {
    vi.useFakeTimers();
    const botA = makeBot({ id: 'bot-a', name: 'Prime', isDefault: true });
    const botB = makeBot({ id: 'bot-b', name: 'Archived Bot', isDefault: false, archivedAt: NOW });

    const wrapper = mount(ChatStage, {
      props: {
        bot: botA,
        messages: [makeMessage('m-a1', 'Hello A', 'user')],
        wsStatus: 'connected',
        highlightMessageId: null,
      },
    });

    const scrollArea = wrapper.get('[data-testid="chat-scroll-area"]').element as HTMLElement;
    Object.defineProperty(scrollArea, 'scrollHeight', { value: 2400, configurable: true });
    scrollArea.scrollTop = 120;

    // Switch to unopened archived session with a pending highlight target (messages still empty)
    await wrapper.setProps({
      bot: botB,
      messages: [],
      highlightMessageId: 'm-b2',
    });
    await flushPromises();
    expect(scrollArea.scrollTop).toBe(120);

    // Async chat.messages.list resolves and populates messages
    const messagesB = [
      makeMessage('m-b1', 'First message', 'user'),
      makeMessage('m-b2', 'Target historical answer', 'assistant'),
      makeMessage('m-b3', 'Latest message at bottom', 'assistant'),
    ];
    const scrollIntoViewSpy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;

    try {
      await wrapper.setProps({ messages: messagesB });
      await flushPromises();

      const targetEl = wrapper.get('[data-message-id="m-b2"]');
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({
        behavior: 'smooth',
        block: 'center',
      });
      expect(targetEl.attributes('data-highlighted')).toBe('true');
      // Auto-scroll-to-bottom MUST NOT snap scrollTop to scrollHeight (2400)
      expect(scrollArea.scrollTop).toBe(120);

      // Highlight clears after timeout and emits clearHighlight
      await vi.advanceTimersByTimeAsync(2500);
      await flushPromises();
      expect(targetEl.attributes('data-highlighted')).toBeUndefined();
      expect(wrapper.emitted('clearHighlight')).toHaveLength(1);

      // Once cleared, subsequent new message resumes normal auto-scroll-to-bottom
      await wrapper.setProps({
        highlightMessageId: null,
        messages: [...messagesB, makeMessage('m-b4', 'Brand new reply', 'assistant')],
      });
      await flushPromises();
      expect(scrollArea.scrollTop).toBe(2400);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      wrapper.unmount();
    }
  });

  it('clears active highlight immediately when switching to another session', async () => {
    vi.useFakeTimers();
    const botA = makeBot({ id: 'bot-a', name: 'Prime', isDefault: true });
    const botB = makeBot({ id: 'bot-b', name: 'Coder', isDefault: false });
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();

    const wrapper = mount(ChatStage, {
      props: {
        bot: botA,
        messages: [makeMessage('m-a1', 'Matched msg', 'assistant')],
        wsStatus: 'connected',
        highlightMessageId: 'm-a1',
      },
    });

    try {
      await flushPromises();
      expect(wrapper.get('[data-message-id="m-a1"]').attributes('data-highlighted')).toBe('true');

      // Switch to botB before timeout expires -> highlight clears immediately
      await wrapper.setProps({
        bot: botB,
        messages: [makeMessage('m-b1', 'Other msg', 'assistant')],
      });
      await flushPromises();

      expect(wrapper.find('[data-highlighted="true"]').exists()).toBe(false);
      expect(wrapper.emitted('clearHighlight')).toHaveLength(1);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      wrapper.unmount();
    }
  });
});

describe('AppShell end-to-end search hit jump wiring', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('wires searchSessions through desktop and mobile sidebars, switches to archived session, and highlights target message after async load', async () => {
    vi.useFakeTimers();
    const prime = makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true, archivedAt: null });
    const archivedCoder = makeBot({
      id: 'bot-archived',
      name: 'Archived Coder',
      isDefault: false,
      archivedAt: NOW,
    });

    const hit: SessionSearchHitDto = {
      sessionId: 'bot-archived',
      kind: 'bot',
      title: 'Archived Coder',
      archived: true,
      messageId: 'm-hit-2',
      role: 'assistant',
      snippet: '…找到关键历史结论…',
      matchedAt: NOW,
    };
    const searchSessions = vi.fn(async (query: string): Promise<SessionsSearchResult> => ({
      query,
      results: [hit],
      truncated: false,
    }));

    const initialState = createTestClientState({
      user: TEST_USER,
      bots: [prime, archivedCoder],
      groups: [],
      selectedSessionId: 'bot-prime',
      messagesBySessionId: {
        'bot-prime': [makeMessage('m-prime-1', 'Prime hello', 'user')],
      },
    });

    const scrollIntoViewSpy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy;

    const wrapper = mount(AppShell, {
      props: {
        state: initialState,
        searchSessions,
      },
    });

    try {
      const desktopSidebar = wrapper.get('[data-testid="desktop-sidebar"]');
      await desktopSidebar.get('[data-testid="sidebar-search-input"]').setValue('关键历史');
      await vi.advanceTimersByTimeAsync(250);
      await flushPromises();

      expect(searchSessions).toHaveBeenCalledWith('关键历史');
      await desktopSidebar.get('[data-testid="search-hit-item"]').trigger('click');
      await flushPromises();

      expect(wrapper.emitted('selectSession')).toEqual([['bot-archived']]);

      // Parent switches selectedSessionId first (unopened session -> messages still empty)
      await wrapper.setProps({
        state: createTestClientState({
          ...initialState,
          selectedSessionId: 'bot-archived',
        }),
      });
      await flushPromises();

      const scrollArea = wrapper.get('[data-testid="chat-scroll-area"]').element as HTMLElement;
      Object.defineProperty(scrollArea, 'scrollHeight', { value: 1800, configurable: true });
      scrollArea.scrollTop = 80;

      // Async messages arrive for the archived session
      await wrapper.setProps({
        state: createTestClientState({
          ...initialState,
          selectedSessionId: 'bot-archived',
          messagesBySessionId: {
            ...initialState.messagesBySessionId,
            'bot-archived': [
              makeMessage('m-hit-1', 'Earlier question', 'user'),
              makeMessage('m-hit-2', '找到关键历史结论', 'assistant'),
              makeMessage('m-hit-3', 'Later follow-up', 'assistant'),
            ],
          },
        }),
      });
      await flushPromises();

      expect(wrapper.find('[data-testid="archived-session-banner"]').exists()).toBe(true);
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
      expect(wrapper.get('[data-message-id="m-hit-2"]').attributes('data-highlighted')).toBe('true');
      expect(scrollArea.scrollTop).toBe(80);

      // Mobile drawer sidebar also forwards searchSessions and closes drawer on hit select
      await wrapper.get('[data-testid="mobile-drawer-toggle"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-testid="mobile-drawer"]').attributes('data-open')).toBe('true');

      const mobileDrawer = wrapper.get('[data-testid="mobile-drawer"]');
      await mobileDrawer.get('[data-testid="sidebar-search-input"]').setValue('关键历史');
      await vi.advanceTimersByTimeAsync(250);
      await flushPromises();
      await mobileDrawer.get('[data-testid="search-hit-item"]').trigger('click');
      await flushPromises();

      expect(wrapper.get('[data-testid="mobile-drawer"]').attributes('data-open')).toBe('false');
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      wrapper.unmount();
    }
  });
});
