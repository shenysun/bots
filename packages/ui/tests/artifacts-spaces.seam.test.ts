import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WsRpcError,
  type ActiveSessionRun,
  type ClientState,
} from '@bots/client-core';
import type {
  ArtifactDetailDto,
  ArtifactSummaryDto,
  ArtifactsUpdatedPayload,
  BotDto,
  ChatMessageDto,
  GroupDto,
  UserDto,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';

function setViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', {
    value: width,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'matchMedia', {
    value: (query: string) => ({
      matches: query.includes('768px') ? width >= 768 : false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
    configurable: true,
    writable: true,
  });
}

function makeArtifact(
  overrides?: Partial<ArtifactSummaryDto>,
): ArtifactSummaryDto {
  const now = '2026-04-01T10:00:00.000Z';
  return {
    id: 'art-1',
    title: 'Daily Ops Dashboard',
    kind: 'html',
    currentVersion: 2,
    pinned: false,
    summary: null,
    sourceSessionId: 'bot-other',
    creatorBotId: 'bot-other',
    lastAuthorBotId: 'bot-other',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeDetail(
  summary: ArtifactSummaryDto,
  version: number,
  content: string,
  availableVersions?: number[],
): ArtifactDetailDto {
  return {
    artifact: summary,
    revision: {
      artifactId: summary.id,
      version,
      content,
      summary: null,
      authorBotId: summary.lastAuthorBotId,
      createdAt: summary.updatedAt,
    },
    availableVersions: availableVersions ?? [version],
  };
}

function createState(options?: {
  bots?: BotDto[];
  groups?: GroupDto[];
  selectedSessionId?: string | null;
  messagesBySessionId?: Record<string, ChatMessageDto[]>;
  activeRunBySessionId?: Record<string, ActiveSessionRun | undefined>;
  artifacts?: ArtifactSummaryDto[];
  lastArtifactUpdatedEvent?: ArtifactsUpdatedPayload | null;
}): ClientState {
  const now = '2026-04-01T10:00:00.000Z';
  const user: UserDto = {
    id: 'user-1',
    email: 'dev@bots.local',
    displayName: 'Dev',
    createdAt: now,
  };
  const prime: BotDto = {
    id: 'bot-prime',
    userId: user.id,
    name: 'Prime',
    description: 'Default bot',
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
  const other: BotDto = {
    id: 'bot-other',
    userId: user.id,
    name: 'Analyst',
    description: 'Data bot',
    avatar: 'code',
    systemPrompt: 'You are Analyst.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    isDefault: false,
    createdAt: now,
    updatedAt: now,
  };
  const bots = options?.bots ?? [prime, other];

  return {
    authStatus: 'authenticated',
    wsStatus: 'connected',
    user,
    bots,
    groups: options?.groups ?? [],
    selectedSessionId:
      options?.selectedSessionId !== undefined
        ? options.selectedSessionId
        : (bots[0]?.id ?? null),
    messagesBySessionId: options?.messagesBySessionId ?? {},
    activeRunBySessionId: options?.activeRunBySessionId ?? {},
    pendingMessageBySessionId: {},
    chatErrorBySessionId: {},
    isLoadingAuth: false,
    isLoadingWorkspace: false,
    authError: null,
    devLoginEnabled: true,
    voiceSttEnabled: false,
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
    channels: [],
    connectors: [],
    skills: [],
    routines: [],
    rotatedRoutineWebhook: null,
    attentionItems: [],
    activityItems: [],
    pushCapability: { configured: false, vapidPublicKey: null, subscribed: false, subscriptionCount: 0 },
    userMemories: [],
    botMemoriesByBotId: {},
    artifacts: options?.artifacts ?? [],
    artifactRevisionsByKey: {},
    artifactStatesById: {},
    lastArtifactUpdatedEvent: options?.lastArtifactUpdatedEvent ?? null,
    pendingConnectorSetup: null,
    lastConnectorOAuthResult: null,
  };
}

describe('Pinned Spaces sidebar, Space view, Edit in chat & confirmed deletion (#51)', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
    setViewportWidth(1280);
  });

  it('hides sidebar Spaces section when zero artifacts are pinned and shows it when pinned, syncing Pin/Unpin in real time', async () => {
    setViewportWidth(1280);
    const unpinned = makeArtifact({ id: 'art-1', pinned: false, currentVersion: 1 });
    const pinned = { ...unpinned, pinned: true };
    const getArtifact = vi.fn(async () =>
      makeDetail(unpinned, 1, '<h1>Ops v1</h1>', [1]),
    );
    const pinArtifact = vi.fn(async (_id: string, nextPinned: boolean) => ({
      ...unpinned,
      pinned: nextPinned,
    }));

    const messages: ChatMessageDto[] = [
      {
        id: 'm-1',
        role: 'assistant',
        content: 'Created dashboard.',
        createdAt: '2026-04-01T10:00:00.000Z',
        toolCalls: [
          {
            id: 'tc-1',
            name: 'mcp__artifacts__artifact_create',
            summary: 'Daily Ops Dashboard',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-1',
                title: 'Daily Ops Dashboard',
                kind: 'html',
                version: 1,
                pinned: false,
              },
            }),
          },
        ],
      },
    ];

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          messagesBySessionId: { 'bot-prime': messages },
          artifacts: [unpinned],
        }),
        getArtifact,
        pinArtifact,
      },
    });
    wrappers.push(wrapper);

    // Zero pinned artifacts -> Spaces section MUST NOT exist in sidebar
    expect(wrapper.find('[data-testid="sidebar-spaces-section"]').exists()).toBe(false);

    // Open artifact in split preview and click Pin
    await wrapper.find('[data-testid="artifact-inline-card-art-1-v1"]').trigger('click');
    await flushPromises();

    const pinBtn = wrapper.find('[data-testid="artifact-pin-btn"]');
    expect(pinBtn.exists()).toBe(true);
    expect(pinBtn.attributes('aria-pressed')).toBe('false');

    await pinBtn.trigger('click');
    await flushPromises();
    expect(pinArtifact).toHaveBeenCalledWith('art-1', true);

    // Simulate real-time WS broadcast (or Bot artifact_pin update) updating state.artifacts
    await wrapper.setProps({
      state: createState({
        messagesBySessionId: { 'bot-prime': messages },
        artifacts: [pinned],
      }),
    });
    await flushPromises();

    // Sidebar Spaces section now appears with the pinned item
    const spacesSection = wrapper.find('[data-testid="sidebar-spaces-section"]');
    expect(spacesSection.exists()).toBe(true);
    expect(spacesSection.text()).toContain('Daily Ops Dashboard');
    // Pin button in preview header synced to pinned=true in real time
    expect(wrapper.find('[data-testid="artifact-pin-btn"]').attributes('aria-pressed')).toBe('true');

    // Simulate Bot-initiated unpin via real-time state update
    await wrapper.setProps({
      state: createState({
        messagesBySessionId: { 'bot-prime': messages },
        artifacts: [unpinned],
      }),
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="sidebar-spaces-section"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="artifact-pin-btn"]').attributes('aria-pressed')).toBe('false');
  });

  it('opens full-width Space view without chat composer and automatically reflects background Routine updates', async () => {
    setViewportWidth(1280);
    const v2Summary = makeArtifact({
      id: 'art-space',
      title: 'Revenue Monitor',
      kind: 'html',
      pinned: true,
      currentVersion: 2,
      updatedAt: '2026-04-01T10:00:00.000Z',
    });
    const v3Summary = {
      ...v2Summary,
      currentVersion: 3,
      updatedAt: '2026-04-01T11:30:00.000Z',
    };

    const getArtifact = vi.fn(async (_id: string, version?: number) => {
      const ver = version ?? 2;
      if (ver === 3) {
        return makeDetail(v3Summary, 3, '<h1>Routine Update v3</h1>', [1, 2, 3]);
      }
      if (ver === 1) {
        return makeDetail(v2Summary, 1, '<h1>Initial v1</h1>', [1, 2]);
      }
      return makeDetail(v2Summary, 2, '<h1>Snapshot v2</h1>', [1, 2]);
    });

    const wrapper = mount(AppShell, {
      props: {
        state: createState({ artifacts: [v2Summary] }),
        getArtifact,
        pinArtifact: vi.fn(),
        deleteArtifact: vi.fn(),
      },
    });
    wrappers.push(wrapper);

    // Click pinned item in sidebar Spaces section
    const spaceBtn = wrapper.find('[data-testid="sidebar-space-item"]');
    expect(spaceBtn.exists()).toBe(true);
    await spaceBtn.trigger('click');
    await flushPromises();

    // Full-width Space view is active, chat composer is NOT rendered
    const panel = wrapper.find('[data-testid="artifact-preview-panel"]');
    expect(panel.exists()).toBe(true);
    expect(panel.attributes('data-mode')).toBe('full');
    expect(wrapper.find('[data-testid="chat-composer-input"]').exists()).toBe(false);
    expect(wrapper.find('textarea').exists()).toBe(false);

    // All required Space controls are present
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').attributes('srcdoc')).toContain('Snapshot v2');
    const updatedAtEl = wrapper.find('[data-testid="artifact-updated-at"]');
    expect(updatedAtEl.exists()).toBe(true);
    expect(updatedAtEl.attributes('title')).toContain('2026-04-01T10:00:00.000Z');
    expect(wrapper.find('[data-testid="artifact-version-select"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-mode-preview-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-mode-source-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-copy-source-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-pin-btn"]').attributes('aria-pressed')).toBe('true');
    expect(wrapper.find('[data-testid="artifact-delete-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-edit-in-chat-btn"]').exists()).toBe(true);

    // Background Routine updates artifact to v3 -> Space view auto-refreshes content & timestamp
    await wrapper.setProps({
      state: createState({ artifacts: [v3Summary] }),
    });
    await flushPromises();

    expect(getArtifact).toHaveBeenCalledWith('art-space', 3);
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').attributes('srcdoc')).toContain('Routine Update v3');
    expect(wrapper.find('[data-testid="artifact-updated-at"]').attributes('title')).toContain('2026-04-01T11:30:00.000Z');

    // Switch back to historical v1; subsequent Routine bump to v4 must NOT yank user away from v1
    await wrapper.find('[data-testid="artifact-version-select"]').setValue('1');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').attributes('srcdoc')).toContain('Initial v1');

    const v4Summary = {
      ...v3Summary,
      currentVersion: 4,
      updatedAt: '2026-04-01T12:00:00.000Z',
    };
    await wrapper.setProps({
      state: createState({ artifacts: [v4Summary] }),
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').attributes('srcdoc')).toContain('Initial v1');
    expect(wrapper.find('[data-testid="artifact-version-select"]').text()).toContain('v4');
  });

  it('Edit in chat navigates to originating Thread or Group and opens split preview, or falls back to default Bot when source session is deleted', async () => {
    setViewportWidth(1280);
    const group: GroupDto = {
      id: 'grp-ops',
      userId: 'user-1',
      name: 'Ops War Room',
      description: 'Ops group',
      memberBotIds: ['bot-prime', 'bot-other'],
      createdAt: '2026-04-01T10:00:00.000Z',
      updatedAt: '2026-04-01T10:00:00.000Z',
    };

    const groupArtifact = makeArtifact({
      id: 'art-grp',
      title: 'Group Runbook',
      pinned: true,
      currentVersion: 1,
      sourceSessionId: 'grp-ops',
    });
    const orphanArtifact = makeArtifact({
      id: 'art-orphan',
      title: 'Orphan Dashboard',
      pinned: true,
      currentVersion: 1,
      sourceSessionId: 'deleted-bot-999',
    });

    const getArtifact = vi.fn(async (id: string) => {
      const target = id === 'art-grp' ? groupArtifact : orphanArtifact;
      return makeDetail(target, 1, `<p>${target.title}</p>`, [1]);
    });

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          groups: [group],
          artifacts: [groupArtifact, orphanArtifact],
        }),
        getArtifact,
        pinArtifact: vi.fn(),
        deleteArtifact: vi.fn(),
      },
    });
    wrappers.push(wrapper);

    // 1. Open group-originated Space -> click Edit in chat -> navigates to grp-ops & opens split preview
    await wrapper.find('[data-artifact-id="art-grp"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode')).toBe('full');

    await wrapper.find('[data-testid="artifact-edit-in-chat-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.emitted('selectSession')).toEqual([['grp-ops']]);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode')).toBe('split');
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').attributes('srcdoc')).toContain('Group Runbook');

    // 2. Open orphan Space (deleted source session) -> click Edit in chat -> falls back to default Bot (bot-prime)
    await wrapper.find('[data-artifact-id="art-orphan"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="artifact-edit-in-chat-btn"]').trigger('click');
    await flushPromises();

    expect(wrapper.emitted('selectSession')?.[1]).toEqual(['bot-prime']);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode')).toBe('split');

    // 3. When no bots or groups exist at all -> Edit in chat is cleanly disabled
    await wrapper.setProps({
      state: createState({
        bots: [],
        groups: [],
        selectedSessionId: null,
        artifacts: [orphanArtifact],
      }),
    });
    await wrapper.find('[data-artifact-id="art-orphan"]').trigger('click');
    await flushPromises();
    const editBtn = wrapper.find('[data-testid="artifact-edit-in-chat-btn"]');
    expect((editBtn.element as HTMLButtonElement).disabled).toBe(true);
  });

  it('unpinning while viewing a Space exits Space view gracefully without deleting revisions', async () => {
    setViewportWidth(1280);
    const pinned = makeArtifact({
      id: 'art-unpin',
      title: 'Weekly Metrics',
      pinned: true,
      currentVersion: 2,
    });
    const unpinned = { ...pinned, pinned: false };

    const getArtifact = vi.fn(async () =>
      makeDetail(unpinned, 2, '<p>Metrics v2</p>', [1, 2]),
    );
    const pinArtifact = vi.fn(async () => unpinned);

    const messages: ChatMessageDto[] = [
      {
        id: 'm-u1',
        role: 'assistant',
        content: 'Updated metrics.',
        createdAt: '2026-04-01T10:00:00.000Z',
        toolCalls: [
          {
            id: 'tc-u1',
            name: 'mcp__artifacts__artifact_update',
            summary: 'Weekly Metrics',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-unpin',
                title: 'Weekly Metrics',
                kind: 'html',
                version: 2,
                pinned: true,
              },
            }),
          },
        ],
      },
    ];

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          messagesBySessionId: { 'bot-prime': messages },
          artifacts: [pinned],
        }),
        getArtifact,
        pinArtifact,
      },
    });
    wrappers.push(wrapper);

    // Open Space view
    await wrapper.find('[data-artifact-id="art-unpin"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode')).toBe('full');

    // Click Unpin -> invokes pinArtifact(id, false)
    await wrapper.find('[data-testid="artifact-pin-btn"]').trigger('click');
    await flushPromises();
    expect(pinArtifact).toHaveBeenCalledWith('art-unpin', false);

    // State reflects unpinned artifact -> sidebar Spaces hides & Space view exits gracefully
    await wrapper.setProps({
      state: createState({
        messagesBySessionId: { 'bot-prime': messages },
        artifacts: [unpinned],
      }),
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="sidebar-spaces-section"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // Revisions are NOT deleted: clicking historical chat card still opens preview cleanly
    await wrapper.find('[data-testid="artifact-inline-card-art-unpin-v2"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode')).toBe('split');
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').attributes('srcdoc')).toContain('Metrics v2');
  });

  it('requires explicit confirmation before deleting, evicts from sidebar Spaces and open preview panels, and degrades chat cards gracefully', async () => {
    setViewportWidth(1280);
    const pinned = makeArtifact({
      id: 'art-del',
      title: 'Temp Prototype',
      pinned: true,
      currentVersion: 1,
    });
    let deleted = false;
    const getArtifact = vi.fn(async () => {
      if (deleted) {
        throw new WsRpcError('ARTIFACT_NOT_FOUND', 'Artifact not found');
      }
      return makeDetail(pinned, 1, '<p>Prototype</p>', [1]);
    });
    const deleteArtifact = vi.fn(async () => {
      deleted = true;
    });

    const messages: ChatMessageDto[] = [
      {
        id: 'm-d1',
        role: 'assistant',
        content: 'Prototype ready.',
        createdAt: '2026-04-01T10:00:00.000Z',
        toolCalls: [
          {
            id: 'tc-d1',
            name: 'mcp__artifacts__artifact_create',
            summary: 'Temp Prototype',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-del',
                title: 'Temp Prototype',
                kind: 'html',
                version: 1,
                pinned: true,
              },
            }),
          },
        ],
      },
    ];

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          messagesBySessionId: { 'bot-prime': messages },
          artifacts: [pinned],
        }),
        getArtifact,
        deleteArtifact,
      },
    });
    wrappers.push(wrapper);

    // Open Space view and click Delete -> opens confirmation dialog, does NOT delete yet
    await wrapper.find('[data-artifact-id="art-del"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="artifact-delete-btn"]').trigger('click');

    expect(wrapper.find('[data-testid="artifact-delete-dialog"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-delete-dialog"]').text()).toContain('Temp Prototype');
    expect(deleteArtifact).not.toHaveBeenCalled();

    // Cancel -> closes dialog without deleting
    await wrapper.find('[data-testid="artifact-delete-cancel-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-delete-dialog"]').exists()).toBe(false);
    expect(deleteArtifact).not.toHaveBeenCalled();

    // Open dialog again and Confirm -> invokes deleteArtifact
    await wrapper.find('[data-testid="artifact-delete-btn"]').trigger('click');
    await wrapper.find('[data-testid="artifact-delete-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(deleteArtifact).toHaveBeenCalledWith('art-del');
    expect(wrapper.find('[data-testid="artifact-delete-dialog"]').exists()).toBe(false);

    // Simulate artifacts.deleted eviction across clients -> sidebar Spaces & open Space view both evicted
    await wrapper.setProps({
      state: createState({
        messagesBySessionId: { 'bot-prime': messages },
        artifacts: [],
      }),
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="sidebar-spaces-section"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // Historical chat Artifact Card degrades gracefully when clicked
    await wrapper.find('[data-testid="artifact-inline-card-art-del-v1"]').trigger('click');
    await flushPromises();
    const notice = wrapper.find('[data-testid="artifact-unavailable-notice"]');
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain('已被删除');
  });

  it('does not hijack full-width Space view on active-session artifact updates and hides desktop sidebar toggle when expanded', async () => {
    setViewportWidth(1280);
    const spaceArtifact = makeArtifact({
      id: 'art-space-stay',
      title: 'Pinned Ops Space',
      pinned: true,
      currentVersion: 1,
    });
    const otherArtifact = makeArtifact({
      id: 'art-chat-new',
      title: 'New Chat Artifact',
      pinned: false,
      currentVersion: 1,
      sourceSessionId: 'bot-prime',
    });

    const activeRun: ActiveSessionRun = {
      runId: 'run-fg-space',
      botId: 'bot-prime',
      prompt: {
        id: 'p-1',
        role: 'user',
        content: 'Create another artifact',
        createdAt: '2026-04-01T10:00:00.000Z',
      },
      lastSeq: 1,
      status: 'streaming',
      thinking: '',
      content: '',
      toolCalls: [],
      subagents: [],
    };

    const getArtifact = vi.fn(async (id: string) => {
      const target = id === 'art-space-stay' ? spaceArtifact : otherArtifact;
      return makeDetail(target, 1, `<p>${target.title}</p>`, [1]);
    });

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          artifacts: [spaceArtifact],
          activeRunBySessionId: { 'bot-prime': activeRun },
        }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    // 1. Open Space view while desktop sidebar is expanded
    await wrapper.find('[data-artifact-id="art-space-stay"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode')).toBe('full');

    // Expanded desktop MUST NOT render desktop sidebar expand button; mobile button is md:hidden
    expect(wrapper.find('[data-testid="space-sidebar-toggle-btn"]').exists()).toBe(false);
    const mobileToggle = wrapper.find('[data-testid="space-mobile-sidebar-toggle-btn"]');
    expect(mobileToggle.exists()).toBe(true);
    expect(mobileToggle.classes()).toContain('md:hidden');

    // 2. Active-session update arrives while Space view is open -> MUST NOT hijack into split mode
    await wrapper.setProps({
      state: createState({
        artifacts: [spaceArtifact, otherArtifact],
        activeRunBySessionId: { 'bot-prime': activeRun },
        lastArtifactUpdatedEvent: {
          artifact: otherArtifact,
          sourceSessionId: 'bot-prime',
          runId: 'run-fg-space',
        },
      }),
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode')).toBe('full');
    expect(wrapper.find('[data-testid="artifact-preview-title"]').text()).toBe('Pinned Ops Space');

    // 3. Collapse desktop sidebar first, then re-open Space -> desktop expand toggle appears and expands desktop sidebar
    await wrapper.find('[data-testid="artifact-preview-close-btn"]').trigger('click');
    await wrapper.find('[data-testid="desktop-sidebar-toggle"]').trigger('click');
    await wrapper.find('[data-artifact-id="art-space-stay"]').trigger('click');
    await flushPromises();

    const desktopExpandBtn = wrapper.find('[data-testid="space-sidebar-toggle-btn"]');
    expect(desktopExpandBtn.exists()).toBe(true);
    expect(desktopExpandBtn.classes()).toContain('hidden');
    expect(desktopExpandBtn.classes()).toContain('md:inline-flex');

    await desktopExpandBtn.trigger('click');
    expect(wrapper.find('[data-testid="space-sidebar-toggle-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="mobile-drawer"]').attributes('data-open')).toBe('false');

    // 4. Clicking mobile toggle opens the mobile drawer without collapsing desktop sidebar
    await wrapper.find('[data-testid="space-mobile-sidebar-toggle-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="mobile-drawer"]').attributes('data-open')).toBe('true');
  });
});
