import { effectScope, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ARTIFACT_REVISION_CACHE_MAX_BYTES } from '@bots/client-core';
import type {
  ArtifactDetailDto,
  ArtifactSummaryDto,
  BotDto,
  GroupDto,
} from '@bots/protocol';
import { ARTIFACT_HTML_CSP } from '../src/utils/artifactSandbox.js';

const { mermaidInitialize, mermaidRender } = vi.hoisted(() => ({
  mermaidInitialize: vi.fn(),
  mermaidRender: vi.fn(),
}));

vi.mock('mermaid', () => ({
  default: {
    initialize: mermaidInitialize,
    render: mermaidRender,
  },
}));

import ArtifactGalleryView from '../src/components/ArtifactGalleryView.vue';
import {
  extractMarkdownPlainExcerpt,
  filterGalleryArtifacts,
  resolveArtifactSourceInfo,
} from '../src/utils/artifactGallery.js';
import {
  MAX_CONCURRENT_COVER_FETCHES,
  MAX_MOUNTED_HTML_COVERS,
  useArtifactGallery,
} from '../src/composables/useArtifactGallery.js';

const NOW = '2026-04-10T12:00:00.000Z';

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
    title: 'Untitled Artifact',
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

describe('artifactGallery pure helpers', () => {
  const bots: BotDto[] = [
    makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true }),
    makeBot({ id: 'bot-analyst', name: 'Revenue Analyst' }),
    makeBot({ id: 'bot-designer', name: 'Pixel Designer' }),
  ];
  const groups: GroupDto[] = [
    makeGroup({
      id: 'grp-launch',
      name: 'Q3 Launch War Room',
      memberBotIds: ['bot-prime', 'bot-analyst'],
    }),
  ];
  const artifacts: ArtifactSummaryDto[] = [
    makeArtifact({
      id: 'a-html',
      title: 'Quarterly Sales Tracker',
      kind: 'html',
      pinned: true,
      summary: 'Interactive revenue funnel widget',
      sourceSessionId: 'grp-launch',
      creatorBotId: 'bot-analyst',
      lastAuthorBotId: 'bot-designer',
    }),
    makeArtifact({
      id: 'a-md',
      title: 'Architecture Notes',
      kind: 'markdown',
      pinned: false,
      summary: 'Migration checklist for v2',
      sourceSessionId: 'bot-prime',
      creatorBotId: 'bot-prime',
      lastAuthorBotId: 'bot-prime',
    }),
    makeArtifact({
      id: 'a-svg',
      title: 'Brand Emblem',
      kind: 'svg',
      pinned: true,
      summary: null,
      sourceSessionId: 'deleted-session-99',
      creatorBotId: 'bot-designer',
      lastAuthorBotId: 'bot-designer',
    }),
  ];

  it('filters case-insensitively by title, summary, source Thread/Group name, creatorBotId, and lastAuthorBotId', () => {
    const run = (searchQuery: string) =>
      filterGalleryArtifacts({
        artifacts,
        searchQuery,
        kindFilter: 'all',
        pinnedOnly: false,
        bots,
        groups,
      }).map((a) => a.id);

    // Title
    expect(run('sales tracker')).toEqual(['a-html']);
    // Summary
    expect(run('MIGRATION CHECKLIST')).toEqual(['a-md']);
    // Source Group name
    expect(run('war room')).toEqual(['a-html']);
    // Source Thread (Bot) name
    expect(run('prime')).toEqual(['a-md']);
    // creatorBotId Bot name (distinct from lastAuthorBotId)
    expect(run('revenue analyst')).toEqual(['a-html']);
    // lastAuthorBotId Bot name (matches a-html as lastAuthor and a-svg as creator+lastAuthor)
    expect(run('pixel designer')).toEqual(['a-html', 'a-svg']);
    // Whitespace-only query returns all
    expect(run('   ')).toEqual(['a-html', 'a-md', 'a-svg']);
  });

  it('combines kind filter and Space-only (pinnedOnly) toggle with search', () => {
    expect(
      filterGalleryArtifacts({
        artifacts,
        searchQuery: '',
        kindFilter: 'markdown',
        pinnedOnly: false,
        bots,
        groups,
      }).map((a) => a.id),
    ).toEqual(['a-md']);

    expect(
      filterGalleryArtifacts({
        artifacts,
        searchQuery: '',
        kindFilter: 'all',
        pinnedOnly: true,
        bots,
        groups,
      }).map((a) => a.id),
    ).toEqual(['a-html', 'a-svg']);

    expect(
      filterGalleryArtifacts({
        artifacts,
        searchQuery: 'pixel',
        kindFilter: 'svg',
        pinnedOnly: true,
        bots,
        groups,
      }).map((a) => a.id),
    ).toEqual(['a-svg']);
  });

  it('resolves source conversation info with default Bot fallback when source session is deleted', () => {
    expect(resolveArtifactSourceInfo('grp-launch', bots, groups)).toEqual({
      label: 'Q3 Launch War Room',
      isFallback: false,
      targetSessionId: 'grp-launch',
      fallbackBotName: null,
    });

    expect(resolveArtifactSourceInfo('deleted-session-99', bots, groups)).toEqual({
      label: '来源对话已删除',
      isFallback: true,
      targetSessionId: 'bot-prime',
      fallbackBotName: 'Prime',
    });

    expect(resolveArtifactSourceInfo(null, bots, groups)).toEqual({
      label: '未关联来源对话',
      isFallback: true,
      targetSessionId: 'bot-prime',
      fallbackBotName: 'Prime',
    });
  });

  it('extracts a compact stripped plain-text excerpt from Markdown without raw syntax', () => {
    const md = [
      '# Release Plan',
      '',
      '> Ship **fast** and _safely_ with [the docs](https://example.com) and `pnpm check`.',
      '',
      '- ![badge](https://img.example.com/ok.png) Zero regressions',
      '```ts',
      'const ready = true;',
      '```',
      '<b>HTML note</b>',
    ].join('\n');

    const excerpt = extractMarkdownPlainExcerpt(md, 200);
    expect(excerpt).toContain('Release Plan');
    expect(excerpt).toContain('Ship fast and safely with the docs and pnpm check.');
    expect(excerpt).toContain('Zero regressions');
    expect(excerpt).toContain('HTML note');
    expect(excerpt).not.toContain('**');
    expect(excerpt).not.toContain('https://example.com');
    expect(excerpt).not.toContain('```');
    expect(excerpt).not.toContain('<b>');

    const truncated = extractMarkdownPlainExcerpt('Word '.repeat(100), 40);
    expect(truncated.length).toBeLessThanOrEqual(41);
    expect(truncated.endsWith('…')).toBe(true);
  });
});

function makeDetail(
  artifact: ArtifactSummaryDto,
  content: string,
): ArtifactDetailDto {
  return {
    artifact,
    revision: {
      artifactId: artifact.id,
      version: artifact.currentVersion,
      content,
      summary: artifact.summary,
      authorBotId: artifact.lastAuthorBotId,
      createdAt: artifact.updatedAt,
    },
    availableVersions: [artifact.currentVersion],
  };
}

describe('useArtifactGallery lazy cover queue & caps', () => {
  it('caps concurrent cover fetches at 3, skips mermaid, and reuses cached revisions', async () => {
    expect(MAX_CONCURRENT_COVER_FETCHES).toBe(3);
    expect(MAX_MOUNTED_HTML_COVERS).toBe(8);

    const artifacts: ArtifactSummaryDto[] = [
      makeArtifact({ id: 'md-1', kind: 'markdown' }),
      makeArtifact({ id: 'md-2', kind: 'markdown' }),
      makeArtifact({ id: 'svg-1', kind: 'svg' }),
      makeArtifact({ id: 'svg-2', kind: 'svg' }),
      makeArtifact({ id: 'html-1', kind: 'html' }),
      makeArtifact({ id: 'mermaid-1', kind: 'mermaid' }),
      makeArtifact({ id: 'cached-md', kind: 'markdown' }),
    ];

    const resolvers = new Map<string, (d: ArtifactDetailDto) => void>();
    let inFlight = 0;
    let peakInFlight = 0;
    const getArtifact = vi.fn((artifactId: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      return new Promise<ArtifactDetailDto>((resolve) => {
        resolvers.set(artifactId, (detail) => {
          inFlight -= 1;
          resolve(detail);
        });
      });
    });

    const cachedArtifact = artifacts.find((a) => a.id === 'cached-md')!;
    const revisions = ref<Record<string, ArtifactDetailDto>>({
      'cached-md:1': makeDetail(cachedArtifact, '# Already cached'),
    });

    const scope = effectScope();
    const gallery = scope.run(() =>
      useArtifactGallery({
        artifacts: () => artifacts,
        artifactRevisionsByKey: () => revisions.value,
        bots: () => [],
        groups: () => [],
        getArtifact: () => getArtifact,
      }),
    )!;

    for (const art of artifacts) {
      gallery.setCardVisible(art.id, true);
    }

    // Only 3 fetches start immediately; cached-md and mermaid-1 are never fetched
    expect(getArtifact).toHaveBeenCalledTimes(3);
    expect(peakInFlight).toBe(3);
    expect(gallery.getCoverContent(cachedArtifact)).toBe('# Already cached');

    // Resolve first 3 -> remaining 2 (svg-2, html-1) start, never exceeding 3 concurrent
    for (const id of ['md-1', 'md-2', 'svg-1']) {
      const art = artifacts.find((a) => a.id === id)!;
      resolvers.get(id)!(makeDetail(art, `content-${id}`));
    }
    await flushPromises();

    expect(getArtifact).toHaveBeenCalledTimes(5);
    expect(peakInFlight).toBe(3);
    expect(getArtifact).not.toHaveBeenCalledWith('mermaid-1', expect.anything());
    expect(getArtifact).not.toHaveBeenCalledWith('cached-md', expect.anything());

    for (const id of ['svg-2', 'html-1']) {
      const art = artifacts.find((a) => a.id === id)!;
      resolvers.get(id)!(makeDetail(art, `content-${id}`));
    }
    await flushPromises();

    expect(gallery.getCoverContent(artifacts[0]!)).toBe('content-md-1');
    expect(gallery.getCoverContent(artifacts[4]!)).toBe('content-html-1');
    scope.stop();
  });

  it('caps simultaneously mounted HTML covers at 8 and promotes the next visible HTML card on leave', () => {
    const artifacts = Array.from({ length: 10 }, (_, idx) =>
      makeArtifact({ id: `html-${idx + 1}`, kind: 'html' }),
    );
    const scope = effectScope();
    const gallery = scope.run(() =>
      useArtifactGallery({
        artifacts: () => artifacts,
        artifactRevisionsByKey: () => ({}),
        bots: () => [],
        groups: () => [],
      }),
    )!;

    for (const art of artifacts) {
      gallery.setCardVisible(art.id, true);
    }
    expect(gallery.mountedHtmlIds.value.size).toBe(8);
    expect(gallery.isHtmlCoverMounted('html-1')).toBe(true);
    expect(gallery.isHtmlCoverMounted('html-8')).toBe(true);
    expect(gallery.isHtmlCoverMounted('html-9')).toBe(false);
    expect(gallery.isHtmlCoverMounted('html-10')).toBe(false);

    // Leaving viewport frees a slot for html-9
    gallery.setCardVisible('html-1', false);
    expect(gallery.mountedHtmlIds.value.size).toBe(8);
    expect(gallery.isHtmlCoverMounted('html-1')).toBe(false);
    expect(gallery.isHtmlCoverMounted('html-9')).toBe(true);
    scope.stop();
  });

  it('enforces ARTIFACT_REVISION_CACHE_MAX_BYTES in local cover fallback cache', async () => {
    const chunkSize = Math.floor(ARTIFACT_REVISION_CACHE_MAX_BYTES / 2) + 1024;
    const artifacts = [
      makeArtifact({ id: 'big-1', kind: 'markdown' }),
      makeArtifact({ id: 'big-2', kind: 'markdown' }),
      makeArtifact({ id: 'big-3', kind: 'markdown' }),
    ];
    const getArtifact = vi.fn(async (artifactId: string) => {
      const art = artifacts.find((a) => a.id === artifactId)!;
      return makeDetail(art, artifactId.charAt(4).repeat(chunkSize));
    });

    const scope = effectScope();
    const gallery = scope.run(() =>
      useArtifactGallery({
        artifacts: () => artifacts,
        artifactRevisionsByKey: () => ({}),
        bots: () => [],
        groups: () => [],
        getArtifact: () => getArtifact,
      }),
    )!;

    for (const art of artifacts) {
      gallery.setCardVisible(art.id, true);
      await flushPromises();
    }

    // 3 entries of > 2 MiB exceed 4 MiB byte cap -> oldest entries evicted
    expect(gallery.getCoverContent(artifacts[0]!)).toBeNull();
    expect(gallery.getCoverContent(artifacts[1]!)).toBeNull();
    expect(gallery.getCoverContent(artifacts[2]!)).not.toBeNull();
    scope.stop();
  });
});

interface FakeIntersectionController {
  setIntersecting(el: Element, isIntersecting: boolean): void;
  restore(): void;
}

function installFakeIntersectionObserver(): FakeIntersectionController {
  const original = globalThis.IntersectionObserver;
  const listeners = new Map<Element, IntersectionObserverCallback>();

  class FakeIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = '0px';
    readonly thresholds = [0];
    private readonly cb: IntersectionObserverCallback;

    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
    }

    observe(target: Element): void {
      listeners.set(target, this.cb);
    }

    unobserve(target: Element): void {
      listeners.delete(target);
    }

    disconnect(): void {
      for (const [el, cb] of listeners.entries()) {
        if (cb === this.cb) {
          listeners.delete(el);
        }
      }
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }

  Object.defineProperty(globalThis, 'IntersectionObserver', {
    value: FakeIntersectionObserver,
    configurable: true,
    writable: true,
  });

  return {
    setIntersecting(el: Element, isIntersecting: boolean) {
      const cb = listeners.get(el);
      if (!cb) return;
      const entry = {
        target: el,
        isIntersecting,
        intersectionRatio: isIntersecting ? 1 : 0,
      } as IntersectionObserverEntry;
      cb([entry], {} as IntersectionObserver);
    },
    restore() {
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        value: original,
        configurable: true,
        writable: true,
      });
    },
  };
}

describe('ArtifactGalleryView & ArtifactGalleryCard seam', () => {
  const wrappers: Array<{ unmount: () => void }> = [];
  let io: FakeIntersectionController;

  const bots: BotDto[] = [
    makeBot({ id: 'bot-prime', name: 'Prime', isDefault: true }),
    makeBot({ id: 'bot-analyst', name: 'Revenue Analyst' }),
    makeBot({ id: 'bot-designer', name: 'Pixel Designer' }),
  ];
  const groups: GroupDto[] = [
    makeGroup({
      id: 'grp-launch',
      name: 'Q3 Launch War Room',
      memberBotIds: ['bot-prime', 'bot-analyst'],
    }),
  ];

  beforeEach(() => {
    mermaidInitialize.mockReset();
    mermaidRender.mockReset();
    io = installFakeIntersectionObserver();
  });

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
    io.restore();
  });

  it('renders empty state, no-match reset, instant search, kind + Space filters, and action error banner', async () => {
    const emptyWrapper = mount(ArtifactGalleryView, {
      props: {
        artifacts: [],
        bots,
        groups,
        showSidebarToggle: true,
        actionError: '固定 Space 失败，请稍后重试',
      },
    });
    wrappers.push(emptyWrapper);

    expect(emptyWrapper.find('[data-testid="gallery-empty-state"]').exists()).toBe(true);
    expect(emptyWrapper.get('[data-testid="artifact-gallery-view"]').attributes('aria-label')).toBe('产物库');
    expect(emptyWrapper.get('h1').text()).toBe('产物库');
    expect(emptyWrapper.get('[data-testid="gallery-search-input"]').attributes('aria-label')).toBe('搜索产物');
    expect(emptyWrapper.text()).not.toContain('作品');
    expect(emptyWrapper.find('[data-testid="gallery-action-error"]').text()).toContain(
      '固定 Space 失败',
    );
    await emptyWrapper.find('[data-testid="gallery-action-error-dismiss-btn"]').trigger('click');
    expect(emptyWrapper.emitted('dismissActionError')).toHaveLength(1);

    await emptyWrapper.find('[data-testid="gallery-sidebar-toggle-btn"]').trigger('click');
    expect(emptyWrapper.emitted('openSidebar')).toHaveLength(1);
    await emptyWrapper.find('[data-testid="gallery-mobile-sidebar-toggle-btn"]').trigger('click');
    expect(emptyWrapper.emitted('toggleMobileDrawer')).toHaveLength(1);

    const items = [
      makeArtifact({
        id: 'art-html',
        title: 'Sales Dashboard',
        kind: 'html',
        pinned: true,
        summary: 'Q3 funnel telemetry',
        sourceSessionId: 'grp-launch',
        creatorBotId: 'bot-analyst',
        lastAuthorBotId: 'bot-designer',
        currentVersion: 3,
      }),
      makeArtifact({
        id: 'art-md',
        title: 'Runbook',
        kind: 'markdown',
        pinned: false,
        summary: 'On-call triage guide',
        sourceSessionId: 'bot-prime',
        creatorBotId: 'bot-prime',
        lastAuthorBotId: 'bot-prime',
      }),
    ];

    const wrapper = mount(ArtifactGalleryView, {
      props: { artifacts: items, bots, groups },
    });
    wrappers.push(wrapper);

    expect(wrapper.findAll('[data-artifact-gallery-card="true"]')).toHaveLength(2);
    const htmlCard = wrapper.find('[data-testid="gallery-card-art-html"]');
    expect(htmlCard.text()).toContain('Sales Dashboard');
    expect(htmlCard.text()).toContain('HTML');
    expect(htmlCard.text()).toContain('Space');
    expect(htmlCard.text()).toContain('v3');
    expect(htmlCard.text()).toContain('Q3 Launch War Room');
    expect(htmlCard.text()).toContain('Pixel Designer');

    // Search by creatorBotId name
    const searchInput = wrapper.find('[data-testid="gallery-search-input"]');
    await searchInput.setValue('Revenue Analyst');
    expect(wrapper.findAll('[data-artifact-gallery-card="true"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="gallery-card-art-html"]').exists()).toBe(true);

    // Kind filter causes no-match -> reset restores all
    await wrapper.find('[data-testid="gallery-filter-kind-markdown"]').trigger('click');
    const noMatch = wrapper.get('[data-testid="gallery-no-match-state"]');
    expect(noMatch.text()).toContain('没有找到匹配的产物');
    expect(noMatch.text()).not.toContain('作品');
    await wrapper.find('[data-testid="gallery-reset-filters-btn"]').trigger('click');
    expect(wrapper.findAll('[data-artifact-gallery-card="true"]')).toHaveLength(2);

    // Space-only toggle
    await wrapper.find('[data-testid="gallery-filter-pinned-btn"]').trigger('click');
    expect(wrapper.findAll('[data-artifact-gallery-card="true"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="gallery-card-art-html"]').exists()).toBe(true);
  });

  it('loads lazy covers via IntersectionObserver with readonly HTML, zero-script SVG, Markdown excerpt, Mermaid zero-import, and 8-iframe cap', async () => {
    const htmlArtifacts = Array.from({ length: 10 }, (_, idx) =>
      makeArtifact({
        id: `html-${idx + 1}`,
        title: `HTML ${idx + 1}`,
        kind: 'html',
      }),
    );
    const svgArt = makeArtifact({ id: 'svg-1', title: 'Logo', kind: 'svg' });
    const mdArt = makeArtifact({ id: 'md-1', title: 'Spec', kind: 'markdown' });
    const mermaidArt = makeArtifact({
      id: 'mermaid-1',
      title: 'Flow',
      kind: 'mermaid',
    });

    const allArtifacts = [...htmlArtifacts, svgArt, mdArt, mermaidArt];
    let inFlight = 0;
    let peakInFlight = 0;

    const getArtifact = vi.fn(async (artifactId: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      const art = allArtifacts.find((a) => a.id === artifactId)!;
      if (art.kind === 'svg') {
        return makeDetail(
          art,
          '<svg><script>alert(1)</script><circle cx="10" cy="10" r="8"/></svg>',
        );
      }
      if (art.kind === 'markdown') {
        return makeDetail(art, '# Heading\n\n**Bold** summary with [link](https://x.test)');
      }
      return makeDetail(art, `<html><body><h1>${art.title}</h1></body></html>`);
    });

    const wrapper = mount(ArtifactGalleryView, {
      props: {
        artifacts: allArtifacts,
        bots,
        groups,
        getArtifact,
      },
    });
    wrappers.push(wrapper);

    // Trigger intersection for every card
    for (const art of allArtifacts) {
      const cardEl = wrapper.find(`[data-testid="gallery-card-${art.id}"]`).element;
      io.setIntersecting(cardEl, true);
    }
    await flushPromises();

    // Concurrency never exceeded 3; mermaid was never fetched or imported
    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(getArtifact).not.toHaveBeenCalledWith('mermaid-1', expect.anything());
    expect(mermaidInitialize).not.toHaveBeenCalled();
    expect(mermaidRender).not.toHaveBeenCalled();

    // At most 8 HTML iframes mounted simultaneously, all readonly & non-interactive
    const htmlIframes = wrapper.findAll('[data-testid="gallery-card-html-iframe"]');
    expect(htmlIframes).toHaveLength(8);
    const firstHtmlIframe = htmlIframes[0]!;
    expect(firstHtmlIframe.attributes('sandbox')).toBe('allow-scripts');
    expect(firstHtmlIframe.attributes('sandbox')).not.toContain('allow-same-origin');
    expect(firstHtmlIframe.attributes('referrerpolicy')).toBe('no-referrer');
    expect(firstHtmlIframe.attributes('tabindex')).toBe('-1');
    expect(firstHtmlIframe.attributes('aria-hidden')).toBe('true');
    expect(firstHtmlIframe.classes()).toContain('pointer-events-none');
    const htmlSrcdoc = firstHtmlIframe.attributes('srcdoc') ?? '';
    expect(htmlSrcdoc).toContain(ARTIFACT_HTML_CSP);
    expect(htmlSrcdoc).toContain('"mode":"readonly"');

    // Leaving viewport unmounts html-1 and promotes html-9
    const html1El = wrapper.find('[data-testid="gallery-card-html-1"]').element;
    io.setIntersecting(html1El, false);
    await flushPromises();
    expect(
      wrapper.find('[data-testid="gallery-card-html-1"] [data-testid="gallery-card-html-iframe"]').exists(),
    ).toBe(false);
    expect(
      wrapper.find('[data-testid="gallery-card-html-9"] [data-testid="gallery-card-html-iframe"]').exists(),
    ).toBe(true);
    expect(wrapper.findAll('[data-testid="gallery-card-html-iframe"]')).toHaveLength(8);

    // SVG cover uses zero-script sandbox="" and sanitized srcdoc
    const svgIframe = wrapper.find('[data-testid="gallery-card-svg-iframe"]');
    expect(svgIframe.exists()).toBe(true);
    expect(svgIframe.attributes('sandbox')).toBe('');
    expect(svgIframe.attributes('referrerpolicy')).toBe('no-referrer');
    const svgSrcdoc = svgIframe.attributes('srcdoc') ?? '';
    expect(svgSrcdoc).toContain('<circle');
    expect(svgSrcdoc).not.toContain('<script');

    // Markdown cover renders stripped plain-text excerpt
    const mdExcerpt = wrapper.find('[data-testid="gallery-card-markdown-excerpt"]');
    expect(mdExcerpt.exists()).toBe(true);
    expect(mdExcerpt.text()).toContain('Heading');
    expect(mdExcerpt.text()).toContain('Bold summary with link');
    expect(mdExcerpt.text()).not.toContain('**');

    // Mermaid stays on metadata cover
    expect(
      wrapper.find('[data-testid="gallery-card-mermaid-1"] [data-testid="gallery-card-metadata-cover"]').exists(),
    ).toBe(true);
  });

  it('emits quick actions with pinning loading state, reactive getArtifact prop, and distinct fallback tooltips for deleted vs null source sessions', async () => {
    const activeArt = makeArtifact({
      id: 'art-active',
      title: 'Active Chart',
      kind: 'markdown',
      sourceSessionId: 'bot-analyst',
    });
    const orphanedArt = makeArtifact({
      id: 'art-orphan',
      title: 'Orphaned Report',
      sourceSessionId: 'deleted-session',
    });
    const unlinkedArt = makeArtifact({
      id: 'art-unlinked',
      title: 'Unlinked Draft',
      sourceSessionId: null,
    });

    const wrapper = mount(ArtifactGalleryView, {
      props: {
        artifacts: [activeArt, orphanedArt, unlinkedArt],
        bots,
        groups,
        pinningArtifactIds: { 'art-active': true },
      },
    });
    wrappers.push(wrapper);

    const activeCard = wrapper.find('[data-testid="gallery-card-art-active"]');
    const orphanCard = wrapper.find('[data-testid="gallery-card-art-orphan"]');
    const unlinkedCard = wrapper.find('[data-testid="gallery-card-art-unlinked"]');

    // Pinning state disables Space button on activeArt
    const activeSpaceBtn = activeCard.find('[data-testid="gallery-card-space-btn"]');
    expect(activeSpaceBtn.attributes('disabled')).toBeDefined();

    // Deleted vs null source session tooltips use distinct copy
    const orphanSourceBtn = orphanCard.find('[data-testid="gallery-card-source-btn"]');
    expect(orphanSourceBtn.attributes('title')).toBe(
      '来源对话已删除，将跳转到默认 Bot（Prime）',
    );
    const unlinkedSourceBtn = unlinkedCard.find('[data-testid="gallery-card-source-btn"]');
    expect(unlinkedSourceBtn.attributes('title')).toBe(
      '未关联来源对话，将跳转到默认 Bot（Prime）',
    );

    // Reactive getArtifact prop: providing getArtifact later fetches cover for already-visible card
    io.setIntersecting(activeCard.element, true);
    await flushPromises();
    const lateGetArtifact = vi.fn(async () =>
      makeDetail(activeArt, '# Late Loaded Excerpt'),
    );
    await wrapper.setProps({ getArtifact: lateGetArtifact });
    await flushPromises();
    expect(lateGetArtifact).toHaveBeenCalledWith('art-active', 1);
    expect(activeCard.get('[data-testid="gallery-card-markdown-excerpt"]').text()).toContain(
      'Late Loaded Excerpt',
    );

    // Emit quick actions on orphanCard
    await orphanCard.find('[data-testid="gallery-card-body-btn"]').trigger('click');
    await orphanCard.find('[data-testid="gallery-card-space-btn"]').trigger('click');
    await orphanCard.find('[data-testid="gallery-card-share-btn"]').trigger('click');
    await orphanSourceBtn.trigger('click');
    await orphanCard.find('[data-testid="gallery-card-delete-btn"]').trigger('click');

    expect(wrapper.emitted('openViewer')?.[0]).toEqual([orphanedArt]);
    expect(wrapper.emitted('openAsSpace')?.[0]).toEqual([orphanedArt]);
    expect(wrapper.emitted('share')?.[0]).toEqual([orphanedArt]);
    expect(wrapper.emitted('jumpToSource')?.[0]).toEqual([orphanedArt]);
    expect(wrapper.emitted('delete')?.[0]).toEqual([orphanedArt]);
  });
});
