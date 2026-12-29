import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getArtifactInClient,
  type ActiveSessionRun,
  type ClientState,
  type WsClient,
} from '@bots/client-core';
import type {
  ArtifactDetailDto,
  ArtifactShareDto,
  ArtifactSummaryDto,
  ArtifactsUpdatedPayload,
  BotDto,
  GroupDto,
  UserDto,
} from '@bots/protocol';
import AppShell from '../src/components/AppShell.vue';
import { createTestClientState } from './support/test-client-state.js';

const NOW = '2026-04-12T10:00:00.000Z';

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

function makeBot(overrides: Partial<BotDto> & { id: string; name: string }): BotDto {
  return {
    userId: 'user-1',
    description: '',
    avatar: 'sparkles',
    systemPrompt: '',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillIds: [],
    secretIds: [],
    isDefault: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeGroup(
  overrides: Partial<GroupDto> & { id: string; name: string },
): GroupDto {
  return {
    userId: 'user-1',
    description: '',
    memberBotIds: ['bot-prime'],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeArtifact(
  overrides: Partial<ArtifactSummaryDto> & { id: string },
): ArtifactSummaryDto {
  return {
    title: 'Sample Artifact',
    kind: 'html',
    currentVersion: 1,
    pinned: false,
    summary: null,
    sourceSessionId: 'bot-prime',
    creatorBotId: 'bot-prime',
    lastAuthorBotId: 'bot-prime',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeDetail(
  artifact: ArtifactSummaryDto,
  version: number,
  content: string,
  availableVersions?: number[],
): ArtifactDetailDto {
  return {
    artifact,
    revision: {
      artifactId: artifact.id,
      version,
      content,
      summary: artifact.summary,
      authorBotId: artifact.lastAuthorBotId,
      createdAt: artifact.updatedAt,
    },
    availableVersions: availableVersions ?? [version],
  };
}

function createState(options?: {
  bots?: BotDto[];
  groups?: GroupDto[];
  selectedSessionId?: string | null;
  artifacts?: ArtifactSummaryDto[];
  artifactRevisionsByKey?: Record<string, ArtifactDetailDto>;
  activeRunBySessionId?: Record<string, ActiveSessionRun | undefined>;
  lastArtifactUpdatedEvent?: ArtifactsUpdatedPayload | null;
}): ClientState {
  const user: UserDto = {
    id: 'user-1',
    email: 'dev@bots.local',
    displayName: 'Dev',
    createdAt: NOW,
  };
  const bots = options?.bots ?? [
    makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true }),
    makeBot({ id: 'bot-analyst', name: 'Analyst' }),
  ];
  return createTestClientState({
    user,
    bots,
    groups: options?.groups ?? [],
    selectedSessionId:
      options?.selectedSessionId !== undefined
        ? options.selectedSessionId
        : (bots[0]?.id ?? null),
    artifacts: options?.artifacts ?? [],
    artifactRevisionsByKey: options?.artifactRevisionsByKey ?? {},
    activeRunBySessionId: options?.activeRunBySessionId ?? {},
    lastArtifactUpdatedEvent: options?.lastArtifactUpdatedEvent ?? null,
  });
}

describe('AppShell Artifact Gallery integration & modal viewer (#244)', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
    setViewportWidth(1280);
  });

  it('exposes a single persistent sidebar footer Gallery entry with count badge and enforces main-stage mutual exclusion on desktop and mobile', async () => {
    setViewportWidth(1280);
    const spaceArt = makeArtifact({
      id: 'art-space',
      title: 'Ops Space',
      pinned: true,
    });
    const draftArt = makeArtifact({
      id: 'art-draft',
      title: 'Draft Report',
      kind: 'markdown',
      pinned: false,
    });
    const getArtifact = vi.fn(async (id: string) => {
      const target = id === 'art-space' ? spaceArt : draftArt;
      return makeDetail(target, 1, `<p>${target.title}</p>`);
    });

    const wrapper = mount(AppShell, {
      props: {
        state: createState({ artifacts: [spaceArt, draftArt] }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    const desktopSidebar = wrapper.get('[data-testid="desktop-sidebar"]');
    const galleryBtns = desktopSidebar.findAll(
      '[data-testid="open-artifact-gallery-btn"]',
    );
    expect(galleryBtns).toHaveLength(1);
    expect(galleryBtns[0]!.text()).toContain('产物');
    expect(
      desktopSidebar.get('[data-testid="sidebar-artifact-count"]').text(),
    ).toBe('2');

    // No duplicate Gallery entry in SidebarSpacesSection
    const spacesSection = desktopSidebar.get(
      '[data-testid="sidebar-spaces-section"]',
    );
    expect(
      spacesSection.find('[data-testid="open-artifact-gallery-btn"]').exists(),
    ).toBe(false);

    // Open Space first, then open Gallery -> closes Space and mounts Gallery
    await spacesSection.get('[data-artifact-id="art-space"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('full');

    await galleryBtns[0]!.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // Opening a Space closes Gallery
    await spacesSection.get('[data-artifact-id="art-space"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(false);
    expect(
      wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('full');

    // Open Gallery again, then selecting a session closes Gallery
    await galleryBtns[0]!.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);

    await desktopSidebar.findAll('[data-testid="bot-item"]')[0]!.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(false);
    expect(wrapper.emitted('selectSession')?.at(-1)).toEqual(['bot-prime']);

    // Zero artifacts hides the count badge while keeping the persistent entry button
    await wrapper.setProps({
      state: createState({ artifacts: [] }),
    });
    expect(
      desktopSidebar.find('[data-testid="open-artifact-gallery-btn"]').exists(),
    ).toBe(true);
    expect(
      desktopSidebar.find('[data-testid="sidebar-artifact-count"]').exists(),
    ).toBe(false);

    // Mobile (< md): opening Gallery closes mobile drawer and Gallery header reopens it
    setViewportWidth(390);
    await wrapper.setProps({
      state: createState({ artifacts: [spaceArt, draftArt] }),
    });
    await wrapper.get('[data-testid="mobile-drawer-toggle"]').trigger('click');
    const mobileDrawer = wrapper.get('[data-testid="mobile-drawer"]');
    expect(mobileDrawer.attributes('data-open')).toBe('true');

    await mobileDrawer
      .get('[data-testid="open-artifact-gallery-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);
    expect(mobileDrawer.attributes('data-open')).toBe('false');

    await wrapper
      .get('[data-testid="gallery-mobile-sidebar-toggle-btn"]')
      .trigger('click');
    expect(mobileDrawer.attributes('data-open')).toBe('true');
  });

  it('clears sidebar session highlight on both Bot and Group rows whenever a Space or Artifact Gallery is active', async () => {
    setViewportWidth(1280);
    const group = makeGroup({ id: 'grp-ops', name: 'Ops Room' });
    const spaceArt = makeArtifact({
      id: 'art-space',
      title: 'Ops Space',
      pinned: true,
    });
    const getArtifact = vi.fn(async () =>
      makeDetail(spaceArt, 1, '<p>Ops</p>'),
    );

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          groups: [group],
          selectedSessionId: 'bot-prime',
          artifacts: [spaceArt],
        }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    const desktopSidebar = wrapper.get('[data-testid="desktop-sidebar"]');
    const isHighlighted = (el: { classes: () => string[] }) =>
      el.classes().includes('bg-[image:var(--glass-item-active)]');

    // Bot selected initially
    expect(isHighlighted(desktopSidebar.findAll('[data-testid="bot-item"]')[0]!)).toBe(true);
    expect(isHighlighted(desktopSidebar.get('[data-testid="group-item"]'))).toBe(false);

    // Open Gallery -> clears Bot highlight and highlights Gallery footer button
    await desktopSidebar
      .get('[data-testid="open-artifact-gallery-btn"]')
      .trigger('click');
    expect(isHighlighted(desktopSidebar.findAll('[data-testid="bot-item"]')[0]!)).toBe(false);
    expect(isHighlighted(desktopSidebar.get('[data-testid="group-item"]'))).toBe(false);
    expect(
      desktopSidebar
        .get('[data-testid="open-artifact-gallery-btn"]')
        .attributes('aria-current'),
    ).toBe('page');

    // Open Space -> Bot still unhighlighted, Gallery unhighlighted, Space highlighted
    await desktopSidebar.get('[data-artifact-id="art-space"]').trigger('click');
    await flushPromises();
    expect(isHighlighted(desktopSidebar.findAll('[data-testid="bot-item"]')[0]!)).toBe(false);
    expect(
      desktopSidebar
        .get('[data-testid="open-artifact-gallery-btn"]')
        .attributes('aria-current'),
    ).toBeUndefined();
    expect(
      desktopSidebar
        .get('[data-artifact-id="art-space"]')
        .attributes('aria-current'),
    ).toBe('page');

    // Switch selected session to Group
    await desktopSidebar.get('[data-testid="group-item"]').trigger('click');
    await wrapper.setProps({
      state: createState({
        groups: [group],
        selectedSessionId: 'grp-ops',
        artifacts: [spaceArt],
      }),
    });
    expect(isHighlighted(desktopSidebar.get('[data-testid="group-item"]'))).toBe(true);
    expect(isHighlighted(desktopSidebar.findAll('[data-testid="bot-item"]')[0]!)).toBe(false);

    // Open Space while Group is selected -> Group row MUST NOT appear selected
    await desktopSidebar.get('[data-artifact-id="art-space"]').trigger('click');
    await flushPromises();
    expect(isHighlighted(desktopSidebar.get('[data-testid="group-item"]'))).toBe(false);
    expect(isHighlighted(desktopSidebar.findAll('[data-testid="bot-item"]')[0]!)).toBe(false);

    // Open Gallery while Group is selected -> Group row MUST NOT appear selected
    await desktopSidebar
      .get('[data-testid="open-artifact-gallery-btn"]')
      .trigger('click');
    expect(isHighlighted(desktopSidebar.get('[data-testid="group-item"]'))).toBe(false);
    expect(isHighlighted(desktopSidebar.findAll('[data-testid="bot-item"]')[0]!)).toBe(false);
  });

  it('opens centered modal viewer on desktop (backdrop + focus trap Escape) and fullscreen sheet on mobile while preserving Gallery filters', async () => {
    setViewportWidth(1280);
    const htmlArt = makeArtifact({
      id: 'art-html',
      title: 'Revenue Simulator',
      kind: 'html',
      pinned: true,
    });
    const mdArt = makeArtifact({
      id: 'art-md',
      title: 'Launch Checklist',
      kind: 'markdown',
      pinned: false,
    });
    const getArtifact = vi.fn(async (id: string) => {
      const target = id === 'art-html' ? htmlArt : mdArt;
      return makeDetail(target, 1, `<h1>${target.title}</h1>`);
    });

    const wrapper = mount(AppShell, {
      attachTo: document.body,
      props: {
        state: createState({ artifacts: [htmlArt, mdArt] }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    // Open Gallery and apply search + kind + Spaces filters
    await wrapper
      .get('[data-testid="desktop-sidebar"] [data-testid="open-artifact-gallery-btn"]')
      .trigger('click');
    await wrapper.get('[data-testid="gallery-search-input"]').setValue('Revenue');
    await wrapper.get('[data-testid="gallery-filter-kind-html"]').trigger('click');
    await wrapper.get('[data-testid="gallery-filter-pinned-btn"]').trigger('click');
    expect(wrapper.findAll('[data-artifact-gallery-card="true"]')).toHaveLength(1);

    // Click card body -> opens centered modal viewer with backdrop & dialog role
    await wrapper
      .get('[data-testid="gallery-card-art-html"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();

    const panel = wrapper.get('[data-testid="artifact-preview-panel"]');
    expect(panel.attributes('data-mode')).toBe('modal');
    expect(panel.attributes('role')).toBe('dialog');
    expect(panel.attributes('aria-modal')).toBe('true');
    expect(wrapper.find('[data-testid="artifact-modal-backdrop"]').exists()).toBe(true);
    // Gallery remains mounted underneath
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);

    // Pressing Escape via focus trap closes modal and preserves all Gallery filters
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);
    expect(
      (wrapper.get('[data-testid="gallery-search-input"]').element as HTMLInputElement).value,
    ).toBe('Revenue');
    expect(
      wrapper.get('[data-testid="gallery-filter-kind-html"]').attributes('aria-pressed'),
    ).toBe('true');
    expect(
      wrapper.get('[data-testid="gallery-filter-pinned-btn"]').attributes('aria-pressed'),
    ).toBe('true');
    expect(wrapper.findAll('[data-artifact-gallery-card="true"]')).toHaveLength(1);

    // Reopen modal and click backdrop -> closes modal cleanly
    await wrapper
      .get('[data-testid="gallery-card-art-html"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="artifact-modal-backdrop"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // Mobile (< md): opens fullscreen sheet with back button that returns to Gallery with filters intact
    setViewportWidth(390);
    await wrapper
      .get('[data-testid="gallery-card-art-html"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();
    const backBtn = wrapper.get('[data-testid="artifact-preview-back-btn"]');
    expect(backBtn.classes()).toContain('md:hidden');
    await backBtn.trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);
    expect(
      (wrapper.get('[data-testid="gallery-search-input"]').element as HTMLInputElement).value,
    ).toBe('Revenue');
  });

  it('handles Space pin-and-open with error recovery, direct Share (HTML + non-HTML guard), and Delete confirmation without pre-fetching revisions', async () => {
    setViewportWidth(1280);
    const pinnedHtml = makeArtifact({
      id: 'art-pinned',
      title: 'Pinned Tracker',
      kind: 'html',
      pinned: true,
    });
    const unpinnedHtml = makeArtifact({
      id: 'art-unpinned',
      title: 'Draft Dashboard',
      kind: 'html',
      pinned: false,
    });
    const mdArt = makeArtifact({
      id: 'art-md',
      title: 'Spec Notes',
      kind: 'markdown',
      pinned: false,
    });

    const getArtifact = vi.fn(async (id: string) => {
      const target =
        [pinnedHtml, unpinnedHtml, mdArt].find((a) => a.id === id) ?? pinnedHtml;
      return makeDetail(target, 1, `<p>${target.title}</p>`);
    });
    const pinArtifact = vi
      .fn<(id: string, pinned: boolean) => Promise<ArtifactSummaryDto>>()
      .mockRejectedValueOnce(new Error('Pin RPC failed'))
      .mockResolvedValueOnce({ ...unpinnedHtml, pinned: true });
    const getArtifactShare = vi.fn(async () => null as ArtifactShareDto | null);
    const createArtifactShare = vi.fn(async (artifactId: string) => ({
      share: {
        artifactId,
        tokenPrefix: 'shr_abc1',
        snapshotVersion: 1,
        createdAt: NOW,
      },
      url: 'https://bots.test/share/shr_abc1',
    }));
    const deleteArtifact = vi.fn(async () => undefined);

    const wrapper = mount(AppShell, {
      props: {
        state: createState({ artifacts: [pinnedHtml, unpinnedHtml, mdArt] }),
        getArtifact,
        pinArtifact,
        getArtifactShare,
        createArtifactShare,
        deleteArtifact,
      },
    });
    wrappers.push(wrapper);

    const openGallery = () =>
      wrapper
        .get('[data-testid="desktop-sidebar"] [data-testid="open-artifact-gallery-btn"]')
        .trigger('click');

    await openGallery();

    // 1. Direct Share on HTML card does NOT pre-fetch revision content, enforces confirmation checkbox
    await wrapper
      .get('[data-testid="gallery-card-art-unpinned"] [data-testid="gallery-card-share-btn"]')
      .trigger('click');
    await flushPromises();
    expect(getArtifact).not.toHaveBeenCalled();
    expect(getArtifactShare).toHaveBeenCalledWith('art-unpinned');
    expect(wrapper.find('[data-testid="artifact-share-dialog"]').exists()).toBe(true);
    const createBtn = wrapper.get('[data-testid="artifact-share-create-btn"]');
    expect(createBtn.attributes('disabled')).toBeDefined();
    await wrapper.get('[data-testid="artifact-share-confirm-checkbox"]').setValue(true);
    await createBtn.trigger('click');
    await flushPromises();
    expect(createArtifactShare).toHaveBeenCalledWith('art-unpinned');
    expect(wrapper.get('[data-testid="artifact-share-url"]').text()).toContain(
      'https://bots.test/share/shr_abc1',
    );
    await wrapper.get('[data-testid="artifact-share-close-btn"]').trigger('click');

    // 2. Direct Share on non-HTML card shows unsupported guard without fetching revision or share state
    getArtifactShare.mockClear();
    await wrapper
      .get('[data-testid="gallery-card-art-md"] [data-testid="gallery-card-share-btn"]')
      .trigger('click');
    await flushPromises();
    expect(getArtifact).not.toHaveBeenCalled();
    expect(getArtifactShare).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="artifact-share-unsupported"]').exists()).toBe(true);
    await wrapper.get('[data-testid="artifact-share-close-btn"]').trigger('click');

    // 3. Direct Delete reuses ArtifactDeleteDialog without pre-fetching revision content
    await wrapper
      .get('[data-testid="gallery-card-art-md"] [data-testid="gallery-card-delete-btn"]')
      .trigger('click');
    expect(getArtifact).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="artifact-delete-dialog"]').text()).toContain(
      'Spec Notes',
    );
    expect(deleteArtifact).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="artifact-delete-cancel-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-delete-dialog"]').exists()).toBe(false);

    await wrapper
      .get('[data-testid="gallery-card-art-md"] [data-testid="gallery-card-delete-btn"]')
      .trigger('click');
    await wrapper.get('[data-testid="artifact-delete-confirm-btn"]').trigger('click');
    await flushPromises();
    expect(deleteArtifact).toHaveBeenCalledWith('art-md');

    // 4. Pin-and-open Space on unpinned card: failure surfaces inline error and stays in Gallery
    await wrapper
      .get('[data-testid="gallery-card-art-unpinned"] [data-testid="gallery-card-space-btn"]')
      .trigger('click');
    await flushPromises();
    expect(pinArtifact).toHaveBeenCalledWith('art-unpinned', true);
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="gallery-action-error"]').text()).toContain(
      'Pin RPC failed',
    );
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // Retry succeeds -> closes Gallery and opens Full Space
    await wrapper
      .get('[data-testid="gallery-card-art-unpinned"] [data-testid="gallery-card-space-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(false);
    expect(
      wrapper.get('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('full');
    expect(wrapper.get('[data-testid="artifact-preview-title"]').text()).toBe(
      'Draft Dashboard',
    );

    // 5. Already-pinned card opens Space directly without calling pinArtifact again
    pinArtifact.mockClear();
    await openGallery();
    await wrapper
      .get('[data-testid="gallery-card-art-pinned"] [data-testid="gallery-card-space-btn"]')
      .trigger('click');
    await flushPromises();
    expect(pinArtifact).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(false);
    expect(
      wrapper.get('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('full');
  });

  it('jumps from Gallery to archived source sessions directly and falls back to default Bot for deleted sources, opening split preview and closing split when returning to Gallery', async () => {
    setViewportWidth(1280);
    const archivedGroup = makeGroup({
      id: 'grp-archived',
      name: 'Old Launch Group',
      archivedAt: NOW,
    });
    const archivedArt = makeArtifact({
      id: 'art-arch',
      title: 'Archived Brief',
      sourceSessionId: 'grp-archived',
    });
    const deletedSourceArt = makeArtifact({
      id: 'art-orphan',
      title: 'Orphaned Widget',
      sourceSessionId: 'deleted-session-404',
    });
    const getArtifact = vi.fn(async (id: string) => {
      const target = id === 'art-arch' ? archivedArt : deletedSourceArt;
      return makeDetail(target, 1, `<p>${target.title}</p>`);
    });

    const wrapper = mount(AppShell, {
      props: {
        state: createState({
          groups: [archivedGroup],
          artifacts: [archivedArt, deletedSourceArt],
        }),
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    const openGallery = () =>
      wrapper
        .get('[data-testid="desktop-sidebar"] [data-testid="open-artifact-gallery-btn"]')
        .trigger('click');

    // Archived source jump -> selects archived Group & opens split preview
    await openGallery();
    await wrapper
      .get('[data-testid="gallery-card-art-arch"] [data-testid="gallery-card-source-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(false);
    expect(wrapper.emitted('selectSession')?.at(-1)).toEqual(['grp-archived']);
    expect(
      wrapper.get('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('split');

    // Opening Gallery closes active split preview
    await openGallery();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // Deleted source jump -> falls back to default Bot (bot-prime) & opens split preview
    await wrapper
      .get('[data-testid="gallery-card-art-orphan"] [data-testid="gallery-card-source-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(false);
    expect(wrapper.emitted('selectSession')?.at(-1)).toEqual(['bot-prime']);
    expect(
      wrapper.get('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('split');
    expect(wrapper.get('[data-testid="artifact-preview-title"]').text()).toBe(
      'Orphaned Widget',
    );
  });

  it('refreshes LRU recency on cache hit when opening or switching revisions and guards auto-open while Gallery or modal viewer is open', async () => {
    setViewportWidth(1280);
    const artA = makeArtifact({
      id: 'art-a',
      title: 'Alpha Widget',
      currentVersion: 2,
    });
    const artB = makeArtifact({
      id: 'art-b',
      title: 'Beta Widget',
      currentVersion: 1,
    });
    const incomingArt = makeArtifact({
      id: 'art-incoming',
      title: 'Fresh Foreground Artifact',
      sourceSessionId: 'bot-prime',
    });

    const activeRun: ActiveSessionRun = {
      runId: 'run-active',
      botId: 'bot-prime',
      prompt: {
        id: 'p-1',
        role: 'user',
        content: 'Build widget',
        createdAt: NOW,
      },
      lastSeq: 1,
      status: 'streaming',
      thinking: '',
      content: '',
      toolCalls: [],
      subagents: [],
    };

    let currentState = createState({
      artifacts: [artA, artB],
      activeRunBySessionId: { 'bot-prime': activeRun },
      artifactRevisionsByKey: {
        'art-a:2': makeDetail(artA, 2, '<p>Alpha v2</p>', [1, 2]),
        'art-a:1': makeDetail(artA, 1, '<p>Alpha v1</p>', [1, 2]),
        'art-b:1': makeDetail(artB, 1, '<p>Beta v1</p>', [1]),
      },
    });
    const wsCall = vi.fn();
    const fakeWs = { call: wsCall } as unknown as WsClient;

    const wrapper = mount(AppShell, {
      props: {
        state: currentState,
        getArtifact: (artifactId, version) =>
          getArtifactInClient(
            {
              ws: fakeWs,
              getState: () => currentState,
              updateState: (patch) => {
                currentState = { ...currentState, ...patch };
              },
            },
            artifactId,
            version,
          ),
      },
    });
    wrappers.push(wrapper);

    // 1. Open Gallery -> active-session artifact update MUST NOT hijack Gallery into split preview
    await wrapper
      .get('[data-testid="desktop-sidebar"] [data-testid="open-artifact-gallery-btn"]')
      .trigger('click');
    currentState = {
      ...currentState,
      artifacts: [incomingArt, artA, artB],
      lastArtifactUpdatedEvent: {
        artifact: incomingArt,
        sourceSessionId: 'bot-prime',
        runId: 'run-active',
      },
    };
    await wrapper.setProps({ state: currentState });
    await flushPromises();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-preview-panel"]').exists()).toBe(false);

    // 2. Open cached art-a (v2) in modal -> cache hit refreshes art-a:2 to MRU tail with zero WS calls
    await wrapper
      .get('[data-testid="gallery-card-art-a"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();
    expect(wsCall).not.toHaveBeenCalled();
    expect(Object.keys(currentState.artifactRevisionsByKey)).toEqual([
      'art-a:1',
      'art-b:1',
      'art-a:2',
    ]);

    // 3. Switch to cached v1 -> cache hit refreshes art-a:1 to MRU tail with zero WS calls
    await wrapper.setProps({ state: currentState });
    await wrapper.get('[data-testid="artifact-version-select"]').setValue('1');
    await flushPromises();
    expect(wsCall).not.toHaveBeenCalled();
    expect(Object.keys(currentState.artifactRevisionsByKey)).toEqual([
      'art-b:1',
      'art-a:2',
      'art-a:1',
    ]);

    // 4. Incoming active-session update while modal is open MUST NOT hijack modal into split mode
    currentState = {
      ...currentState,
      lastArtifactUpdatedEvent: {
        artifact: { ...incomingArt, currentVersion: 2 },
        sourceSessionId: 'bot-prime',
        runId: 'run-active',
      },
    };
    await wrapper.setProps({ state: currentState });
    await flushPromises();
    expect(
      wrapper.get('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('modal');
    expect(wrapper.get('[data-testid="artifact-preview-title"]').text()).toBe(
      'Alpha Widget',
    );
  });
});
