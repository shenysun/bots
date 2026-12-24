import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveSessionRun, ClientState } from '@bots/client-core';
import type { BotDto, UserDto } from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import { DONE_FEEDBACK_DURATION_MS } from '../src/composables/useSessionDoneFeedback.js';
import { resolveRunVisualState } from '../src/utils/botVisualState.js';

function createActiveRun(overrides?: Partial<ActiveSessionRun>): ActiveSessionRun {
  const now = new Date().toISOString();
  return {
    runId: 'run-1',
    botId: 'bot-prime',
    prompt: {
      id: 'msg-user-1',
      role: 'user',
      content: 'hello',
      createdAt: now,
    },
    status: 'streaming',
    content: 'Working on it…',
    thinking: '',
    toolCalls: [],
    subagents: [],
    lastSeq: 1,
    ...overrides,
  };
}

function createFixtureState(overrides?: Partial<ClientState>): ClientState {
  const now = new Date().toISOString();
  const user: UserDto = {
    id: 'user-1',
    email: 'motion@bots.local',
    displayName: 'Motion Tester',
    createdAt: now,
  };
  const prime: BotDto = {
    id: 'bot-prime',
    userId: user.id,
    name: 'Prime',
    description: 'Main orchestrator bot',
    avatar: 'sparkles',
    systemPrompt: 'You are Prime.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    skillIds: [],
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  };

  return {
    authStatus: 'authenticated',
    wsStatus: 'connected',
    user,
    bots: [prime],
    groups: [],
    selectedSessionId: prime.id,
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
    machines: [],
    ...overrides,
  };
}

function mockMatchMedia(options: {
  reducedMotion: boolean;
  finePointer: boolean;
}): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes('prefers-reduced-motion')
        ? options.reducedMotion
        : query.includes('pointer: fine')
          ? options.finePointer
          : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe('Liquid Motion, Pointer Sheen & Living Orb Done Loop (#18)', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('resolves done visual state only when recentlyCompleted is true and no active run or error', () => {
    expect(resolveRunVisualState(undefined, null, true)).toBe('done');
    expect(resolveRunVisualState(undefined, 'boom', true)).toBe('error');
    expect(resolveRunVisualState(createActiveRun(), null, true)).toBe('working');
    expect(resolveRunVisualState(undefined, null, false)).toBe('idle');
  });

  it('transitions orb to done state on clean run completion and settles back to idle after duration', async () => {
    const baseState = createFixtureState();
    const wrapper = mount(AppShell, { props: { state: baseState } });
    wrappers.push(wrapper);

    // Start streaming run
    await wrapper.setProps({
      state: {
        ...baseState,
        activeRunBySessionId: {
          'bot-prime': createActiveRun(),
        },
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="topbar-session-state"]').text()).toBe('执行中');

    // Complete run cleanly -> triggers `done`
    await wrapper.setProps({
      state: {
        ...baseState,
        activeRunBySessionId: {},
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="topbar-session-state"]').text()).toBe('已完成');
    expect(
      wrapper.get('[data-testid="open-profile-drawer-btn"] .bot-avatar').attributes('data-state'),
    ).toBe('done');

    // After DONE_FEEDBACK_DURATION_MS -> settles back to idle
    vi.advanceTimersByTime(DONE_FEEDBACK_DURATION_MS + 20);
    await flushPromises();
    expect(wrapper.get('[data-testid="topbar-session-state"]').text()).toBe('在线待命');
    expect(
      wrapper.get('[data-testid="open-profile-drawer-btn"] .bot-avatar').attributes('data-state'),
    ).toBe('idle');
  });

  it('does not trigger done state when run is manually stopped or ends with error', async () => {
    const baseState = createFixtureState();
    const wrapper = mount(AppShell, { props: { state: baseState } });
    wrappers.push(wrapper);

    // Manual stop case
    await wrapper.setProps({
      state: {
        ...baseState,
        activeRunBySessionId: {
          'bot-prime': createActiveRun({ runId: 'run-stop', content: 'Stopping…' }),
        },
      },
    });
    await flushPromises();
    await wrapper.get('[data-testid="chat-stop-btn"]').trigger('click');
    await wrapper.setProps({
      state: {
        ...baseState,
        activeRunBySessionId: {},
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="topbar-session-state"]').text()).toBe('在线待命');

    // Error completion case
    await wrapper.setProps({
      state: {
        ...baseState,
        activeRunBySessionId: {
          'bot-prime': createActiveRun({
            runId: 'run-err',
            status: 'thinking',
            content: '',
          }),
        },
      },
    });
    await flushPromises();
    await wrapper.setProps({
      state: {
        ...baseState,
        activeRunBySessionId: {},
        chatErrorBySessionId: { 'bot-prime': 'Upstream error' },
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="topbar-session-state"]').text()).toBe('异常');
  });

  it('updates pointer sheen CSS variables on fine pointers and stays inert under reduced motion', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    mockMatchMedia({ reducedMotion: false, finePointer: true });

    const state = createFixtureState();
    const wrapper = mount(AppShell, { props: { state } });
    wrappers.push(wrapper);

    const presenceBtn = wrapper.get('[data-testid="open-profile-drawer-btn"]').element as HTMLElement;
    vi.spyOn(presenceBtn, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 20,
      width: 240,
      height: 44,
      right: 340,
      bottom: 64,
      x: 100,
      y: 20,
      toJSON: () => ({}),
    });

    const moveEvent = new Event('pointermove', { bubbles: true }) as PointerEvent;
    Object.defineProperties(moveEvent, {
      clientX: { value: 164 },
      clientY: { value: 42 },
      pointerType: { value: 'mouse' },
    });
    presenceBtn.dispatchEvent(moveEvent);

    expect(presenceBtn.getAttribute('data-sheen-active')).toBe('true');
    expect(presenceBtn.style.getPropertyValue('--mx')).toBe('64px');
    expect(presenceBtn.style.getPropertyValue('--my')).toBe('22px');

    // Leaving root clears active sheen flag
    wrapper.element.dispatchEvent(new Event('pointerleave'));
    expect(presenceBtn.getAttribute('data-sheen-active')).toBeNull();

    // Reduced motion keeps pointer sheen completely inert
    mockMatchMedia({ reducedMotion: true, finePointer: true });
    presenceBtn.style.removeProperty('--mx');
    presenceBtn.dispatchEvent(moveEvent);
    expect(presenceBtn.getAttribute('data-sheen-active')).toBeNull();
    expect(presenceBtn.style.getPropertyValue('--mx')).toBe('');
  });

  it('collapses desktop sidebar using transform/opacity without animating layout width', async () => {
    const state = createFixtureState();
    const wrapper = mount(AppShell, { props: { state } });
    wrappers.push(wrapper);

    const sidebar = wrapper.get('[data-testid="desktop-sidebar"]');
    expect(sidebar.attributes('data-collapsed')).toBe('false');
    expect(sidebar.classes()).toContain('md:fixed');
    expect(sidebar.classes()).toContain('transition-[transform,opacity]');
    expect(sidebar.classes()).not.toContain('transition-all');

    await wrapper.get('[data-testid="desktop-sidebar-toggle"]').trigger('click');
    await flushPromises();

    expect(sidebar.attributes('data-collapsed')).toBe('true');
    expect(sidebar.classes()).toContain('-translate-x-full');
    expect(sidebar.classes()).not.toContain('w-0');
  });
});
