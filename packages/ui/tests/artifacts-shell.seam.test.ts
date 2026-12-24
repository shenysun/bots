import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WsRpcError,
  type ActiveSessionRun,
  type ClientState,
} from '@bots/client-core';
import {
  ARTIFACT_CREATE_MCP_TOOL,
  ARTIFACT_UPDATE_MCP_TOOL,
  type ArtifactDetailDto,
  type ArtifactSummaryDto,
  type ArtifactsUpdatedPayload,
  type BotDto,
  type ChatMessageDto,
  type UserDto,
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

function makeArtifactSummary(
  overrides?: Partial<ArtifactSummaryDto>,
): ArtifactSummaryDto {
  const now = '2026-04-01T00:00:00.000Z';
  return {
    id: 'art-1',
    title: 'Quarterly Revenue',
    kind: 'html',
    currentVersion: 2,
    pinned: false,
    summary: null,
    sourceSessionId: 'bot-prime',
    creatorBotId: 'bot-prime',
    lastAuthorBotId: 'bot-prime',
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
  messages?: ChatMessageDto[];
  artifacts?: ArtifactSummaryDto[];
  activeRunBySessionId?: Record<string, ActiveSessionRun | undefined>;
  lastArtifactUpdatedEvent?: ArtifactsUpdatedPayload | null;
}): ClientState {
  const now = '2026-04-01T00:00:00.000Z';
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
    description: 'Main bot',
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
    name: 'Other',
    description: 'Secondary bot',
    avatar: 'code',
    systemPrompt: 'You are Other.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    isDefault: false,
    createdAt: now,
    updatedAt: now,
  };

  return {
    authStatus: 'authenticated',
    wsStatus: 'connected',
    user,
    bots: [prime, other],
    groups: [],
    selectedSessionId: prime.id,
    messagesBySessionId: {
      [prime.id]: options?.messages ?? [],
    },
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

describe('Inline Artifact Cards, Desktop split-screen & Mobile sheet (#50)', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
    setViewportWidth(1024);
  });

  it('renders inline Artifact Cards from projected toolCalls, opens split preview mutually exclusive with Profile Drawer, and switches versions lazily', async () => {
    setViewportWidth(1280);
    const summary = makeArtifactSummary({ currentVersion: 2 });
    const getArtifact = vi.fn(async (artifactId: string, version?: number) => {
      const ver = version ?? summary.currentVersion;
      return makeDetail(summary, ver, `<h1>Revenue v${ver}</h1>`, [1, 2]);
    });

    const messages: ChatMessageDto[] = [
      {
        id: 'm-1',
        role: 'assistant',
        content: '',
        createdAt: '2026-04-01T00:00:00.000Z',
        toolCalls: [
          {
            id: 'tc-1',
            name: ARTIFACT_CREATE_MCP_TOOL,
            summary: 'Quarterly Revenue',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-1',
                title: 'Quarterly Revenue',
                kind: 'html',
                version: 1,
                pinned: false,
              },
            }),
          },
          {
            id: 'tc-2',
            name: ARTIFACT_UPDATE_MCP_TOOL,
            summary: 'Quarterly Revenue',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-1',
                title: 'Quarterly Revenue',
                kind: 'html',
                version: 2,
                pinned: false,
              },
            }),
          },
        ],
      },
    ];

    const wrapper = mount(AppShell, {
      props: {
        state: createState({ messages, artifacts: [summary] }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    // Inline cards rendered directly from toolCalls even with empty content
    const cardV1 = wrapper.find('[data-testid="artifact-inline-card-art-1-v1"]');
    const cardV2 = wrapper.find('[data-testid="artifact-inline-card-art-1-v2"]');
    expect(cardV1.exists()).toBe(true);
    expect(cardV2.exists()).toBe(true);
    expect(cardV2.text()).toContain('Quarterly Revenue');
    expect(cardV2.text()).toContain('HTML');
    expect(cardV2.text()).toContain('v2');

    // Open Profile Drawer first
    await wrapper.find('[data-testid="open-profile-drawer-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(true);

    // Click inline Artifact Card -> opens preview panel & closes Profile Drawer
    await cardV2.trigger('click');
    await flushPromises();

    expect(getArtifact).toHaveBeenCalledWith('art-1', 2);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(false);
    expect(
      wrapper.find('[data-testid="artifact-html-iframe"]').attributes('srcdoc'),
    ).toContain('Revenue v2');

    // Switch version to v1 lazily
    await wrapper.find('[data-testid="artifact-version-select"]').setValue('1');
    await flushPromises();
    expect(getArtifact).toHaveBeenCalledWith('art-1', 1);
    expect(
      wrapper.find('[data-testid="artifact-html-iframe"]').attributes('srcdoc'),
    ).toContain('Revenue v1');

    // Opening Profile Drawer closes Artifact Preview Panel (mutual exclusion)
    await wrapper.find('[data-testid="open-profile-drawer-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="profile-drawer"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);
  });

  it('displays graceful unavailable notice when clicking a deleted artifact or pruned revision', async () => {
    setViewportWidth(1280);
    const liveSummary = makeArtifactSummary({
      id: 'art-pruned',
      title: 'Long Running Report',
      currentVersion: 55,
    });
    const getArtifact = vi.fn(async (artifactId: string, version?: number) => {
      if (artifactId === 'art-deleted') {
        throw new WsRpcError('ARTIFACT_NOT_FOUND', 'Artifact not found');
      }
      if (artifactId === 'art-pruned' && version === 1) {
        throw new WsRpcError('ARTIFACT_VERSION_NOT_FOUND', 'Revision not found');
      }
      if (artifactId === 'art-transient' && version === 1) {
        throw new WsRpcError('REQUEST_TIMEOUT', 'Request timed out');
      }
      return makeDetail(liveSummary, 55, '<p>Latest v55</p>', [55]);
    });

    const transientSummary = makeArtifactSummary({
      id: 'art-transient',
      title: 'Flaky Network Report',
      currentVersion: 55,
    });

    const messages: ChatMessageDto[] = [
      {
        id: 'm-1',
        role: 'assistant',
        content: 'Here are the artifacts.',
        createdAt: '2026-04-01T00:00:00.000Z',
        toolCalls: [
          {
            id: 'tc-del',
            name: ARTIFACT_CREATE_MCP_TOOL,
            summary: 'Deleted Artifact',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-deleted',
                title: 'Deleted Artifact',
                kind: 'html',
                version: 1,
                pinned: false,
              },
            }),
          },
          {
            id: 'tc-pruned',
            name: ARTIFACT_CREATE_MCP_TOOL,
            summary: 'Long Running Report',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-pruned',
                title: 'Long Running Report',
                kind: 'html',
                version: 1,
                pinned: false,
              },
            }),
          },
          {
            id: 'tc-transient',
            name: ARTIFACT_CREATE_MCP_TOOL,
            summary: 'Flaky Network Report',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-transient',
                title: 'Flaky Network Report',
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
        state: createState({ messages, artifacts: [liveSummary, transientSummary] }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    // Deleted artifact -> graceful notice
    await wrapper.find('[data-testid="artifact-inline-card-art-deleted-v1"]').trigger('click');
    await flushPromises();
    const deletedNotice = wrapper.find('[data-testid="artifact-unavailable-notice"]');
    expect(deletedNotice.exists()).toBe(true);
    expect(deletedNotice.text()).toContain('已被删除');

    // Transient error on older version -> normal error notice, NOT misclassified as pruned/deleted
    await wrapper.find('[data-testid="artifact-inline-card-art-transient-v1"]').trigger('click');
    await flushPromises();
    const transientNotice = wrapper.find('[data-testid="artifact-unavailable-notice"]');
    expect(transientNotice.exists()).toBe(true);
    expect(transientNotice.text()).toContain('暂时无法加载该交互产物');
    expect(transientNotice.text()).toContain('Request timed out');
    expect(transientNotice.text()).not.toContain('已超出最近 50 个版本');
    expect(transientNotice.text()).not.toContain('已被删除');

    // Pruned revision -> graceful notice with jump to latest v55
    await wrapper.find('[data-testid="artifact-inline-card-art-pruned-v1"]').trigger('click');
    await flushPromises();
    const prunedNotice = wrapper.find('[data-testid="artifact-unavailable-notice"]');
    expect(prunedNotice.exists()).toBe(true);
    expect(prunedNotice.text()).toContain('v1');
    expect(prunedNotice.text()).toContain('50');

    await wrapper.find('[data-testid="artifact-open-latest-btn"]').trigger('click');
    await flushPromises();
    expect(getArtifact).toHaveBeenCalledWith('art-pruned', 55);
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').exists()).toBe(true);
  });

  it('auto-opens on Desktop ONLY for active run in currently selected session, never for background routines or inactive sessions', async () => {
    setViewportWidth(1280);
    const summary = makeArtifactSummary({ id: 'art-live', currentVersion: 1 });
    const getArtifact = vi.fn(async () =>
      makeDetail(summary, 1, '<p>Live preview</p>', [1]),
    );

    const activeRun: ActiveSessionRun = {
      runId: 'run-fg-1',
      botId: 'bot-prime',
      prompt: {
        id: 'p-1',
        role: 'user',
        content: 'Create artifact',
        createdAt: '2026-04-01T00:00:00.000Z',
      },
      lastSeq: 1,
      status: 'streaming',
      thinking: '',
      content: '',
      toolCalls: [],
      subagents: [],
    };

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          artifacts: [summary],
          activeRunBySessionId: { 'bot-prime': activeRun },
        }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    // 1. Inactive session update -> must NOT auto-open
    await wrapper.setProps({
      state: createState({
        artifacts: [summary],
        activeRunBySessionId: { 'bot-prime': activeRun },
        lastArtifactUpdatedEvent: {
          artifact: summary,
          sourceSessionId: 'bot-other',
          runId: 'run-other',
        },
      }),
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // 2. Background Routine run on same session (different runId) -> must NOT auto-open
    await wrapper.setProps({
      state: createState({
        artifacts: [summary],
        activeRunBySessionId: { 'bot-prime': activeRun },
        lastArtifactUpdatedEvent: {
          artifact: summary,
          sourceSessionId: 'bot-prime',
          runId: 'run-routine-99',
        },
      }),
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // 3. Matching active run in selected session -> MUST auto-open
    await wrapper.setProps({
      state: createState({
        artifacts: [summary],
        activeRunBySessionId: { 'bot-prime': activeRun },
        lastArtifactUpdatedEvent: {
          artifact: summary,
          sourceSessionId: 'bot-prime',
          runId: 'run-fg-1',
        },
      }),
    });
    await flushPromises();
    expect(getArtifact).toHaveBeenCalledWith('art-live', 1);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(true);
  });

  it('never auto-pops on Mobile (< md) and opens full-screen sheet with back/close button on tap', async () => {
    setViewportWidth(390);
    const summary = makeArtifactSummary({ id: 'art-mob', currentVersion: 1 });
    const getArtifact = vi.fn(async () =>
      makeDetail(summary, 1, '<p>Mobile preview</p>', [1]),
    );

    const activeRun: ActiveSessionRun = {
      runId: 'run-mob-1',
      botId: 'bot-prime',
      prompt: {
        id: 'p-1',
        role: 'user',
        content: 'Create artifact',
        createdAt: '2026-04-01T00:00:00.000Z',
      },
      lastSeq: 1,
      status: 'streaming',
      thinking: '',
      content: '',
      toolCalls: [],
      subagents: [],
    };

    const messages: ChatMessageDto[] = [
      {
        id: 'm-mob',
        role: 'assistant',
        content: 'Done!',
        createdAt: '2026-04-01T00:00:00.000Z',
        toolCalls: [
          {
            id: 'tc-mob',
            name: ARTIFACT_CREATE_MCP_TOOL,
            summary: 'Quarterly Revenue',
            status: 'completed',
            output: JSON.stringify({
              ok: true,
              data: {
                artifactId: 'art-mob',
                title: 'Quarterly Revenue',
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
          messages,
          artifacts: [summary],
          activeRunBySessionId: { 'bot-prime': activeRun },
        }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    // Incoming update during active run on Mobile -> must NOT auto-pop
    await wrapper.setProps({
      state: createState({
        messages,
        artifacts: [summary],
        activeRunBySessionId: { 'bot-prime': activeRun },
        lastArtifactUpdatedEvent: {
          artifact: summary,
          sourceSessionId: 'bot-prime',
          runId: 'run-mob-1',
        },
      }),
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // Tap Artifact Card -> opens full-screen sheet with Back/Close button
    await wrapper.find('[data-testid="artifact-inline-card-art-mob-v1"]').trigger('click');
    await flushPromises();
    const panel = wrapper.find('[data-testid="artifact-preview-panel"]');
    expect(panel.exists()).toBe(true);
    expect(panel.classes()).toContain('fixed');
    expect(panel.classes()).toContain('inset-0');

    await wrapper.find('[data-testid="artifact-preview-back-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);
  });

  it('guards non-html artifacts from sharing in v1 without calling share RPCs', async () => {
    setViewportWidth(1280);
    const mdSummary = makeArtifactSummary({
      id: 'art-md',
      title: 'Meeting Notes',
      kind: 'markdown',
      currentVersion: 1,
    });
    const getArtifact = vi.fn(async () =>
      makeDetail(mdSummary, 1, '# Notes', [1]),
    );
    const getArtifactShare = vi.fn(async () => null);
    const createArtifactShare = vi.fn();

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          artifacts: [mdSummary],
          messages: [
            {
              id: 'm-md',
              role: 'assistant',
              content: '',
              createdAt: '2026-04-01T00:00:00.000Z',
              toolCalls: [
                {
                  id: 'tc-md',
                  name: ARTIFACT_CREATE_MCP_TOOL,
                  summary: 'Meeting Notes',
                  status: 'completed',
                  output: JSON.stringify({
                    ok: true,
                    data: {
                      artifactId: 'art-md',
                      title: 'Meeting Notes',
                      kind: 'markdown',
                      version: 1,
                      pinned: false,
                    },
                  }),
                },
              ],
            },
          ],
        }),
        getArtifact,
        getArtifactShare,
        createArtifactShare,
      },
    });
    wrappers.push(wrapper);

    await wrapper.find('[data-testid="artifact-inline-card-art-md-v1"]').trigger('click');
    await flushPromises();

    await wrapper.find('[data-testid="artifact-share-btn"]').trigger('click');
    await flushPromises();

    const dialog = wrapper.find('[data-testid="artifact-share-dialog"]');
    expect(dialog.exists()).toBe(true);
    expect(dialog.find('[data-testid="artifact-share-unsupported"]').exists()).toBe(true);
    expect(dialog.text()).toContain('HTML');
    expect(dialog.find('[data-testid="artifact-share-create-btn"]').exists()).toBe(false);
    expect(getArtifactShare).not.toHaveBeenCalled();
    expect(createArtifactShare).not.toHaveBeenCalled();
  });

  it('requires explicit disclosure confirmation to create, shows URL once, shows metadata on reopen, warns on rotate, and revokes', async () => {
    setViewportWidth(1280);
    const summary = makeArtifactSummary({ id: 'art-share', currentVersion: 3 });
    const getArtifact = vi.fn(async () =>
      makeDetail(summary, 3, '<h1>Shared App</h1>', [1, 2, 3]),
    );
    let currentShare: {
      artifactId: string;
      tokenPrefix: string;
      snapshotVersion: number;
      createdAt: string;
    } | null = null;
    const getArtifactShare = vi.fn(async () => currentShare);
    let createCount = 0;
    const createArtifactShare = vi.fn(async () => {
      createCount += 1;
      currentShare = {
        artifactId: 'art-share',
        tokenPrefix: createCount === 1 ? 'shr_first123' : 'shr_second45',
        snapshotVersion: 3,
        createdAt: `2026-04-0${createCount}T00:00:00.000Z`,
      };
      return {
        share: currentShare,
        url: `http://127.0.0.1:8787/api/shared/artifacts/${currentShare.tokenPrefix}_secret`,
      };
    });
    const revokeArtifactShare = vi.fn(async () => {
      currentShare = null;
      return { revoked: true as const, artifactId: 'art-share' };
    });

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          artifacts: [summary],
          messages: [
            {
              id: 'm-sh',
              role: 'assistant',
              content: '',
              createdAt: '2026-04-01T00:00:00.000Z',
              toolCalls: [
                {
                  id: 'tc-sh',
                  name: ARTIFACT_CREATE_MCP_TOOL,
                  summary: 'Quarterly Revenue',
                  status: 'completed',
                  output: JSON.stringify({
                    ok: true,
                    data: {
                      artifactId: 'art-share',
                      title: 'Quarterly Revenue',
                      kind: 'html',
                      version: 3,
                      pinned: false,
                    },
                  }),
                },
              ],
            },
          ],
        }),
        getArtifact,
        getArtifactShare,
        createArtifactShare,
        revokeArtifactShare,
      },
    });
    wrappers.push(wrapper);

    await wrapper.find('[data-testid="artifact-inline-card-art-share-v3"]').trigger('click');
    await flushPromises();

    // Open share dialog
    await wrapper.find('[data-testid="artifact-share-btn"]').trigger('click');
    await flushPromises();
    expect(getArtifactShare).toHaveBeenCalledWith('art-share');

    const dialog = wrapper.find('[data-testid="artifact-share-dialog"]');
    expect(dialog.exists()).toBe(true);
    // Disclosure copy: full HTML + full JSON state + revoke only blocks future requests + frozen snapshot
    expect(dialog.text()).toContain('HTML');
    expect(dialog.text()).toContain('JSON');
    expect(dialog.text()).toContain('撤销');
    expect(dialog.text()).toContain('冻结');

    // Create button is disabled until confirmed
    const createBtn = dialog.find('[data-testid="artifact-share-create-btn"]');
    expect(createBtn.attributes('disabled')).toBeDefined();
    await dialog.find('[data-testid="artifact-share-confirm-checkbox"]').setValue(true);
    expect(createBtn.attributes('disabled')).toBeUndefined();

    // Create share link -> displays full URL once
    await createBtn.trigger('click');
    await flushPromises();
    expect(createArtifactShare).toHaveBeenCalledWith('art-share');
    expect(dialog.find('[data-testid="artifact-share-url"]').text()).toBe(
      'http://127.0.0.1:8787/api/shared/artifacts/shr_first123_secret',
    );
    expect(dialog.find('[data-testid="artifact-share-copy-btn"]').exists()).toBe(true);

    // Close & reopen -> shows metadata (prefix, snapshotVersion, createdAt) but NO raw URL
    await dialog.find('[data-testid="artifact-share-close-btn"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-testid="artifact-share-btn"]').trigger('click');
    await flushPromises();

    const reopened = wrapper.find('[data-testid="artifact-share-dialog"]');
    expect(reopened.find('[data-testid="artifact-share-url"]').exists()).toBe(false);
    expect(reopened.find('[data-testid="artifact-share-token-prefix"]').text()).toContain('shr_first123');
    expect(reopened.find('[data-testid="artifact-share-snapshot-version"]').text()).toContain('v3');
    expect(reopened.find('[data-testid="artifact-share-created-at"]').exists()).toBe(true);
    // Rotate warning mentions 404
    expect(reopened.text()).toContain('404');

    // Rotate -> calls createArtifactShare again and shows new URL
    await reopened.find('[data-testid="artifact-share-rotate-btn"]').trigger('click');
    await flushPromises();
    expect(createArtifactShare).toHaveBeenCalledTimes(2);
    expect(reopened.find('[data-testid="artifact-share-url"]').text()).toBe(
      'http://127.0.0.1:8787/api/shared/artifacts/shr_second45_secret',
    );

    // Revoke -> clears active share state
    await reopened.find('[data-testid="artifact-share-revoke-btn"]').trigger('click');
    await flushPromises();
    expect(revokeArtifactShare).toHaveBeenCalledWith('art-share');
    expect(reopened.find('[data-testid="artifact-share-token-prefix"]').exists()).toBe(false);
    expect(reopened.find('[data-testid="artifact-share-create-btn"]').exists()).toBe(true);
  });
});
