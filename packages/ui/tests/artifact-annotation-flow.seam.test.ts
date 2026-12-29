import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, reactive } from 'vue';
import type { ClientState } from '@bots/client-core';
import {
  ARTIFACT_BRIDGE_CHANNEL,
  type ArtifactDetailDto,
  type ArtifactSummaryDto,
  type BotDto,
  type GroupDto,
  type UserDto,
} from '@bots/protocol';
import type { ComposerArtifactAnnotationInput } from '../src/utils/artifactAnnotations.js';
import type { ArtifactSelectionCapture } from '../src/utils/artifactSelection.js';
import { createTestClientState } from './support/test-client-state.js';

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

import AppShell from '../src/components/AppShell.vue';
import ArtifactPreviewPanel from '../src/components/ArtifactPreviewPanel.vue';

const NOW = '2026-04-12T10:00:00.000Z';

const TEST_USER: UserDto = {
  id: 'user-1',
  email: 'annotator@example.com',
  displayName: 'Annotator',
  createdAt: NOW,
};

function makeBot(overrides: Partial<BotDto> & { id: string; name: string }): BotDto {
  return {
    userId: 'user-1', description: '', avatar: 'sparkles', systemPrompt: '',
    memoryNotes: '', executionEnabled: true, webSearchEnabled: false,
    targetPreference: 'auto', skillIds: [], secretIds: [], isDefault: false,
    createdAt: NOW, updatedAt: NOW, ...overrides,
  };
}

function makeGroup(overrides: Partial<GroupDto> & { id: string; name: string }): GroupDto {
  return {
    userId: 'user-1', description: '', memberBotIds: ['bot-default'],
    createdAt: NOW, updatedAt: NOW, ...overrides,
  };
}

function setDesktopViewport(): void {
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true, writable: true });
  Object.defineProperty(window, 'matchMedia', {
    value: (query: string) => ({
      matches: query.includes('768px'), media: query, onchange: null,
      addListener: () => undefined, removeListener: () => undefined,
      addEventListener: () => undefined, removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
    configurable: true, writable: true,
  });
}

function makeArtifact(overrides: Partial<ArtifactSummaryDto> & { id: string }): ArtifactSummaryDto {
  return {
    title: 'Quarterly Report', kind: 'html', currentVersion: 1, pinned: false,
    summary: null, sourceSessionId: 'bot-a', creatorBotId: 'bot-a',
    lastAuthorBotId: 'bot-a', createdAt: NOW, updatedAt: NOW, ...overrides,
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
      artifactId: artifact.id, version, content, summary: artifact.summary,
      authorBotId: artifact.lastAuthorBotId, createdAt: artifact.updatedAt,
    },
    availableVersions: availableVersions ?? [version],
  };
}

function extractNonceFromSrcdoc(srcdoc: string): string {
  const match = /"nonce":"([^"]+)"/.exec(srcdoc);
  if (!match?.[1]) throw new Error('Could not extract bridge nonce from srcdoc');
  return match[1];
}

function dispatchBridgeMessage(source: Window | null, data: unknown): void {
  window.dispatchEvent(new MessageEvent('message', { origin: 'null', source, data }));
}

function findFirstTextNode(root: Node): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if ((node.textContent ?? '').trim().length > 0) return node as Text;
    node = walker.nextNode();
  }
  throw new Error('No non-empty text node found inside root');
}

function selectTextIn(root: Node): void {
  const textNode = findFirstTextNode(root);
  const selection = document.getSelection();
  if (!selection) throw new Error('document.getSelection() unavailable');
  selection.removeAllRanges();
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, textNode.textContent?.length ?? 0);
  selection.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
}

describe('ArtifactPreviewPanel & ArtifactAnnotationBar seam', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  beforeEach(() => {
    mermaidInitialize.mockReset();
    mermaidRender.mockReset();
    mermaidRender.mockResolvedValue({
      svg: '<svg><g><text>Checkout Service</text></g></svg>',
    });
  });

  afterEach(() => {
    while (wrappers.length > 0) {
      wrappers.pop()?.unmount();
    }
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  it('forwards valid HTML bridge selections (dropping forged nonce/source), auto-expands annotation bar, attaches with note, and clears draft', async () => {
    const artifact = makeArtifact({
      id: 'art-html',
      title: 'Q4 Dashboard',
      kind: 'html',
      currentVersion: 2,
    });
    const detail = makeDetail(artifact, 2, '<h1>Revenue grew 20%</h1>', [1, 2]);

    const wrapper = mount(ArtifactPreviewPanel, {
      attachTo: document.body,
      props: { detail, mode: 'split' },
    });
    wrappers.push(wrapper);

    expect(wrapper.find('[data-testid="artifact-annotation-bar"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-annotation-editor"]').exists()).toBe(false);

    const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
    const nonce = extractNonceFromSrcdoc(iframe.attributes('srcdoc') ?? '');
    const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;

    // Forged source and forged nonce are ignored
    dispatchBridgeMessage(window, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-html',
      nonce,
      text: 'forged source text',
    });
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-html',
      nonce: 'wrong-nonce',
      text: 'forged nonce text',
    });
    await nextTick();
    expect(wrapper.emitted('selectionChange')).toBeUndefined();
    expect(wrapper.find('[data-testid="artifact-annotation-editor"]').exists()).toBe(false);

    // Valid selection forwards selectionChange and auto-expands bar
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-html',
      nonce,
      text: '  Revenue grew 20%  ',
    });
    await nextTick();

    const selectionEvents = wrapper.emitted('selectionChange') as Array<
      [ArtifactSelectionCapture | null]
    >;
    expect(selectionEvents).toEqual([
      [{ artifactId: 'art-html', text: 'Revenue grew 20%', origin: 'bridge' }],
    ]);
    expect(wrapper.find('[data-testid="artifact-annotation-editor"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Revenue grew 20%',
    );

    // Enter note and submit
    const noteInput = wrapper.find('[data-testid="artifact-annotation-note-input"]');
    await noteInput.setValue('把柱状图改成折线图');
    await wrapper.find('[data-testid="artifact-annotation-submit-btn"]').trigger('click');
    await nextTick();

    const attachEvents = wrapper.emitted('attachAnnotation') as Array<
      [ComposerArtifactAnnotationInput]
    >;
    expect(attachEvents).toEqual([
      [
        {
          artifactId: 'art-html',
          title: 'Q4 Dashboard',
          kind: 'html',
          version: 2,
          quote: 'Revenue grew 20%',
          note: '把柱状图改成折线图',
        },
      ],
    ]);

    // Draft quote & note clear and bar collapses after attaching
    expect(wrapper.find('[data-testid="artifact-annotation-editor"]').exists()).toBe(false);
    await wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-annotation-quote"]').exists()).toBe(false);
    expect(
      (
        wrapper.find('[data-testid="artifact-annotation-note-input"]')
          .element as HTMLTextAreaElement
      ).value,
    ).toBe('');
  });

  it('captures Markdown, Mermaid, and Source DOM selection and allows clearing quote or resetting on artifact/version switch', async () => {
    const mdArtifact = makeArtifact({
      id: 'art-md',
      title: 'Release Notes',
      kind: 'markdown',
      currentVersion: 2,
    });
    const wrapper = mount(ArtifactPreviewPanel, {
      attachTo: document.body,
      props: {
        detail: makeDetail(mdArtifact, 2, '## Highlights\n\nFaster cold starts', [1, 2]),
        mode: 'split',
      },
    });
    wrappers.push(wrapper);
    await nextTick();

    const mdView = wrapper.find('[data-testid="artifact-markdown-view"]').element;
    selectTextIn(mdView.querySelector('p')!);
    await nextTick();

    expect(wrapper.find('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Faster cold starts',
    );

    // Clear quote explicitly while keeping editor open
    await wrapper.find('[data-testid="artifact-annotation-clear-quote-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-annotation-quote"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="artifact-annotation-whole-hint"]').exists()).toBe(true);

    // Type a draft note, then switch revision v2 -> v1 -> draft clears
    await wrapper.find('[data-testid="artifact-annotation-note-input"]').setValue('临时草稿');
    await wrapper.setProps({
      detail: makeDetail(mdArtifact, 1, '## v1\n\nOld text', [1, 2]),
    });
    await nextTick();
    expect(wrapper.find('[data-testid="artifact-annotation-editor"]').exists()).toBe(false);

    // Switch to Mermaid artifact and select rendered SVG text
    const mmdArtifact = makeArtifact({
      id: 'art-mmd',
      title: 'Service Flow',
      kind: 'mermaid',
      currentVersion: 1,
    });
    await wrapper.setProps({
      detail: makeDetail(mmdArtifact, 1, 'graph TD; A-->B;'),
    });
    await flushPromises();
    await nextTick();

    const mmdView = wrapper.find('[data-testid="artifact-mermaid-view"]').element;
    selectTextIn(mmdView);
    await nextTick();
    expect(wrapper.find('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Checkout Service',
    );

    // Switch to Source view and select raw source code
    await wrapper.find('[data-testid="artifact-mode-source-btn"]').trigger('click');
    await nextTick();
    const srcView = wrapper.find('[data-testid="artifact-source-view"]').element;
    selectTextIn(srcView);
    await nextTick();
    expect(wrapper.find('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'graph TD; A-->B;',
    );
  });

  it('supports unselected SVG whole-artifact follow-up note (clamped to 1,000 chars) and bare artifact reference', async () => {
    const svgArtifact = makeArtifact({
      id: 'art-svg',
      title: 'Logo Mark',
      kind: 'svg',
      currentVersion: 1,
    });
    const wrapper = mount(ArtifactPreviewPanel, {
      attachTo: document.body,
      props: {
        detail: makeDetail(svgArtifact, 1, '<svg><circle r="10" /></svg>'),
        mode: 'split',
      },
    });
    wrappers.push(wrapper);

    // Expand manually without selection
    await wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-annotation-whole-hint"]').text()).toContain(
      'Logo Mark',
    );

    // Oversized note is clamped to 1,000 chars
    await wrapper
      .find('[data-testid="artifact-annotation-note-input"]')
      .setValue('改'.repeat(1200));
    await wrapper.find('[data-testid="artifact-annotation-submit-btn"]').trigger('click');

    // Also allow bare artifact reference (empty note & no quote)
    await wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').trigger('click');
    await wrapper.find('[data-testid="artifact-annotation-submit-btn"]').trigger('click');

    const attachEvents = wrapper.emitted('attachAnnotation') as Array<
      [ComposerArtifactAnnotationInput]
    >;
    expect(attachEvents).toEqual([
      [
        {
          artifactId: 'art-svg',
          title: 'Logo Mark',
          kind: 'svg',
          version: 1,
          note: '改'.repeat(1000),
        },
      ],
      [
        {
          artifactId: 'art-svg',
          title: 'Logo Mark',
          kind: 'svg',
          version: 1,
        },
      ],
    ]);
  });
});

describe('AppShell artifact annotation routing seam', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  beforeEach(() => {
    setDesktopViewport();
    mermaidInitialize.mockReset();
    mermaidRender.mockReset();
    mermaidRender.mockResolvedValue({
      svg: '<svg><g><text>Checkout Service</text></g></svg>',
    });
  });

  afterEach(() => {
    while (wrappers.length > 0) {
      wrappers.pop()?.unmount();
    }
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  function mountShell(options: {
    artifacts: ArtifactSummaryDto[];
    detailsById: Record<string, ArtifactDetailDto>;
    selectedSessionId?: string;
    bots?: BotDto[];
    groups?: GroupDto[];
  }) {
    const bots = options.bots ?? [
      makeBot({ id: 'bot-default', name: 'Prime', isDefault: true }),
      makeBot({ id: 'bot-design', name: 'Designer' }),
    ];
    const groups = options.groups ?? [
      makeGroup({
        id: 'group-eng',
        name: 'Engineering',
        memberBotIds: ['bot-default', 'bot-design'],
      }),
    ];
    const state = reactive<ClientState>(
      createTestClientState({
        user: TEST_USER,
        bots,
        groups,
        selectedSessionId: options.selectedSessionId ?? 'bot-default',
        artifacts: [...options.artifacts],
        messagesBySessionId: {
          'bot-default': [
            {
              id: 'msg-1',
              role: 'assistant',
              content: 'Here is the draft.',
              createdAt: NOW,
              toolCalls: [
                {
                  id: 'tc-1',
                  name: 'mcp__artifacts__artifact_create',
                  summary: 'Created artifact',
                  status: 'completed',
                  isError: false,
                  output: JSON.stringify({
                    ok: true,
                    data: {
                      artifactId: options.artifacts[0]?.id ?? 'art-1',
                      title: options.artifacts[0]?.title ?? 'Draft',
                      kind: options.artifacts[0]?.kind ?? 'html',
                      version: options.artifacts[0]?.currentVersion ?? 1,
                      pinned: options.artifacts[0]?.pinned ?? false,
                    },
                  }),
                },
              ],
            },
          ],
          'bot-design': [],
          'group-eng': [],
        },
      }),
    );

    const getArtifact = vi.fn(async (artifactId: string) => {
      const detail = options.detailsById[artifactId];
      if (!detail) throw new Error(`Missing artifact ${artifactId}`);
      return detail;
    });

    const wrapper = mount(AppShell, {
      attachTo: document.body,
      props: {
        state,
        getArtifact,
        onSelectSession: (sessionId: string) => {
          state.selectedSessionId = sessionId;
        },
      },
    });
    wrappers.push(wrapper);
    return { wrapper, state, getArtifact };
  }

  it('routes Gallery (modal) annotation to source session (or default bot fallback), closes gallery, switches to split preview, attaches chip, and focuses composer', async () => {
    const artDesign = makeArtifact({
      id: 'art-design',
      title: 'Pricing Table',
      kind: 'html',
      currentVersion: 3,
      sourceSessionId: 'bot-design',
    });
    const artOrphan = makeArtifact({
      id: 'art-orphan',
      title: 'Legacy Poster',
      kind: 'svg',
      currentVersion: 1,
      sourceSessionId: 'bot-deleted',
    });

    const { wrapper, state } = mountShell({
      artifacts: [artDesign, artOrphan],
      detailsById: {
        'art-design': makeDetail(artDesign, 3, '<h2>Pro Plan $29</h2>', [1, 2, 3]),
        'art-orphan': makeDetail(artOrphan, 1, '<svg><rect width="10" height="10" /></svg>'),
      },
      selectedSessionId: 'bot-default',
    });

    // Open Gallery and click card for art-design (modal viewer)
    await wrapper.find('[data-testid="open-artifact-gallery-btn"]').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(true);

    await wrapper
      .find('[data-testid="gallery-card-art-design"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();
    await nextTick();

    const modalPanel = wrapper.find('[data-testid="artifact-preview-panel"]');
    expect(modalPanel.attributes('data-mode')).toBe('modal');

    // Select text via HTML bridge inside modal
    const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
    const nonce = extractNonceFromSrcdoc(iframe.attributes('srcdoc') ?? '');
    const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-design',
      nonce,
      text: 'Pro Plan $29',
    });
    await nextTick();

    await wrapper
      .find('[data-testid="artifact-annotation-note-input"]')
      .setValue('改成按年付费折扣价');
    await wrapper
      .find('[data-testid="artifact-annotation-submit-btn"]')
      .trigger('click');
    await flushPromises();
    await nextTick();

    // Gallery closed, switched to source session bot-design, preview is split, chip attached, composer focused
    expect(wrapper.find('[data-testid="artifact-gallery-view"]').exists()).toBe(false);
    expect(state.selectedSessionId).toBe('bot-design');
    expect(
      wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('split');
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(1);
    expect(wrapper.find('[data-testid="composer-annotation-quote"]').text()).toContain(
      'Pro Plan $29',
    );
    expect(wrapper.find('[data-testid="composer-annotation-note"]').text()).toContain(
      '改成按年付费折扣价',
    );
    expect(document.activeElement).toBe(
      wrapper.find('[data-testid="chat-input"]').element,
    );

    // Deleted sourceSessionId from Gallery falls back to default bot (bot-default)
    await wrapper.find('[data-testid="open-artifact-gallery-btn"]').trigger('click');
    await nextTick();
    await wrapper
      .find('[data-testid="gallery-card-art-orphan"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();
    await nextTick();

    await wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').trigger('click');
    await wrapper
      .find('[data-testid="artifact-annotation-note-input"]')
      .setValue('换成深色主题');
    await wrapper
      .find('[data-testid="artifact-annotation-submit-btn"]')
      .trigger('click');
    await flushPromises();
    await nextTick();

    expect(state.selectedSessionId).toBe('bot-default');
    expect(
      wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('split');
    const defaultChips = wrapper.findAll('[data-testid="composer-annotation-chip"]');
    expect(defaultChips).toHaveLength(1);
    expect(defaultChips[0]!.attributes('data-artifact-id')).toBe('art-orphan');
    expect(document.activeElement).toBe(
      wrapper.find('[data-testid="chat-input"]').element,
    );
  });

  it('routes Space (full) annotation to source group in split preview and attaches split-mode annotation directly to current session without switching', async () => {
    const spaceArtifact = makeArtifact({
      id: 'art-space',
      title: 'Architecture Spec',
      kind: 'markdown',
      currentVersion: 2,
      pinned: true,
      sourceSessionId: 'group-eng',
    });

    const { wrapper, state } = mountShell({
      artifacts: [spaceArtifact],
      detailsById: {
        'art-space': makeDetail(
          spaceArtifact,
          2,
          '# Architecture\n\nZero-ops sandbox runtime',
          [1, 2],
        ),
      },
      selectedSessionId: 'bot-default',
    });

    // Open Space (full mode) from sidebar
    await wrapper
      .find('[data-testid="sidebar-space-item"][data-artifact-id="art-space"]')
      .trigger('click');
    await flushPromises();
    await nextTick();
    expect(
      wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('full');

    // Select Markdown passage in Space and attach
    const mdView = wrapper.find('[data-testid="artifact-markdown-view"]').element;
    selectTextIn(mdView.querySelector('p')!);
    await nextTick();
    await wrapper
      .find('[data-testid="artifact-annotation-note-input"]')
      .setValue('补充并发上限说明');
    await wrapper
      .find('[data-testid="artifact-annotation-submit-btn"]')
      .trigger('click');
    await flushPromises();
    await nextTick();

    // Routed from Space (full) to group-eng in split mode with chip & focus
    expect(state.selectedSessionId).toBe('group-eng');
    expect(
      wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('split');
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(1);
    expect(document.activeElement).toBe(
      wrapper.find('[data-testid="chat-input"]').element,
    );

    // Switch session to bot-default while keeping split preview open (split artifact sourceSessionId is group-eng!)
    state.selectedSessionId = 'bot-default';
    await nextTick();
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(0);
    expect(
      wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('split');

    // Attach from split mode -> attaches to bot-default WITHOUT switching back to group-eng
    await wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').trigger('click');
    await wrapper
      .find('[data-testid="artifact-annotation-note-input"]')
      .setValue('在当前会话总结重点');
    await wrapper
      .find('[data-testid="artifact-annotation-submit-btn"]')
      .trigger('click');
    await flushPromises();
    await nextTick();

    expect(state.selectedSessionId).toBe('bot-default');
    expect(
      wrapper.find('[data-testid="artifact-preview-panel"]').attributes('data-mode'),
    ).toBe('split');
    const chips = wrapper.findAll('[data-testid="composer-annotation-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips[0]!.text()).toContain('在当前会话总结重点');
    expect(document.activeElement).toBe(
      wrapper.find('[data-testid="chat-input"]').element,
    );
  });

  it('isolates pending chips across sessions, prunes chips when an artifact is deleted, enforces 5-chip cap, and emits formatted Markdown on send', async () => {
    const artHtml = makeArtifact({
      id: 'art-html',
      title: 'Revenue Chart',
      kind: 'html',
      currentVersion: 2,
      sourceSessionId: 'bot-default',
    });
    const artSvg = makeArtifact({
      id: 'art-svg',
      title: 'Hero Icon',
      kind: 'svg',
      currentVersion: 1,
      sourceSessionId: 'bot-design',
    });

    const { wrapper, state } = mountShell({
      artifacts: [artHtml, artSvg],
      detailsById: {
        'art-html': makeDetail(artHtml, 2, '<p>ARR $1.2M</p>', [1, 2]),
        'art-svg': makeDetail(artSvg, 1, '<svg><circle r="5" /></svg>'),
      },
      selectedSessionId: 'bot-default',
    });

    // Open art-html in split preview from inline card and attach a bare quote (send stays disabled until draft or note)
    await wrapper.find('[data-testid="artifact-inline-card-art-html-v2"]').trigger('click');
    await flushPromises();
    await nextTick();

    const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
    const nonce = extractNonceFromSrcdoc(iframe.attributes('srcdoc') ?? '');
    const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-html',
      nonce,
      text: 'ARR $1.2M',
    });
    await nextTick();
    await wrapper.find('[data-testid="artifact-annotation-submit-btn"]').trigger('click');
    await nextTick();

    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(1);
    expect(
      wrapper.find('[data-testid="chat-send-btn"]').attributes('disabled'),
    ).toBeDefined();

    // Switch to bot-design -> bot-default chip does not leak; attach art-svg chip in bot-design
    await wrapper.find('[data-testid="open-artifact-gallery-btn"]').trigger('click');
    await nextTick();
    await wrapper
      .find('[data-testid="gallery-card-art-svg"] [data-testid="gallery-card-body-btn"]')
      .trigger('click');
    await flushPromises();
    await nextTick();
    await wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').trigger('click');
    await wrapper.find('[data-testid="artifact-annotation-note-input"]').setValue('加大描边');
    await wrapper.find('[data-testid="artifact-annotation-submit-btn"]').trigger('click');
    await flushPromises();
    await nextTick();

    expect(state.selectedSessionId).toBe('bot-design');
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(1);
    expect(
      wrapper.find('[data-testid="composer-annotation-chip"]').attributes('data-artifact-id'),
    ).toBe('art-svg');

    // Fill 4 more chips on bot-design (total 5) -> bar shows limit notice & disables submit
    for (let i = 0; i < 4; i += 1) {
      await wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').trigger('click');
      await wrapper.find('[data-testid="artifact-annotation-note-input"]').setValue(`批注 ${i}`);
      await wrapper.find('[data-testid="artifact-annotation-submit-btn"]').trigger('click');
    }
    await nextTick();
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(5);
    await wrapper.find('[data-testid="artifact-annotation-trigger-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-annotation-notice"]').exists()).toBe(true);
    expect(
      wrapper.find('[data-testid="artifact-annotation-submit-btn"]').attributes('disabled'),
    ).toBeDefined();

    // Removing one chip via composer remove button re-enables attaching
    await wrapper.find('[data-testid="composer-annotation-remove-btn"]').trigger('click');
    await nextTick();
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(4);
    expect(
      wrapper.find('[data-testid="artifact-annotation-submit-btn"]').attributes('disabled'),
    ).toBeUndefined();

    // Deleting art-svg from state.artifacts prunes remaining bot-design chips immediately
    state.artifacts = [artHtml];
    await nextTick();
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(0);

    // Switch back to bot-default -> surviving art-html chip is still intact; type draft and send
    state.selectedSessionId = 'bot-default';
    await nextTick();
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(1);
    await wrapper.find('[data-testid="chat-input"]').setValue('请把这个指标高亮显示');
    await wrapper.find('[data-testid="chat-send-btn"]').trigger('click');
    await nextTick();

    const sent = wrapper.emitted('sendMessage');
    expect(sent).toEqual([
      [
        'bot-default',
        {
          content: [
            '[Artifact: Revenue Chart | id=art-html | v2 | html]',
            '> ARR $1.2M',
            '',
            '请把这个指标高亮显示',
          ].join('\n'),
        },
      ],
    ]);
    expect(wrapper.findAll('[data-testid="composer-annotation-chip"]')).toHaveLength(0);
  });
});
