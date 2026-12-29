import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { ARTIFACT_BRIDGE_CHANNEL } from '@bots/protocol';
import type { ArtifactSelectionCapture } from '../src/utils/artifactSelection.js';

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

import ArtifactPreviewContent from '../src/components/ArtifactPreviewContent.vue';
import ArtifactPreviewPanel from '../src/components/ArtifactPreviewPanel.vue';

function extractNonceFromSrcdoc(srcdoc: string): string {
  const match = /"nonce":"([^"]+)"/.exec(srcdoc);
  if (!match?.[1]) {
    throw new Error('Could not extract bridge nonce from srcdoc');
  }
  return match[1];
}

function dispatchBridgeMessage(source: Window | null, data: unknown): void {
  window.dispatchEvent(
    new MessageEvent('message', {
      origin: 'null',
      source,
      data,
    }),
  );
}

describe('ArtifactPreviewContent selection capture seam', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  beforeEach(() => {
    mermaidInitialize.mockReset();
    mermaidRender.mockReset();
    mermaidRender.mockResolvedValue({
      svg: '<svg><g><text>Mermaid Node Alpha</text></g></svg>',
    });
  });

  afterEach(() => {
    while (wrappers.length > 0) {
      wrappers.pop()?.unmount();
    }
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  it('emits selectionChange for valid HTML bridge frames and drops forged or readonly frames', async () => {
    const wrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-1',
        kind: 'html',
        content: '<h1>Quarterly Report</h1>',
        viewMode: 'preview',
      },
    });
    wrappers.push(wrapper);

    const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
    const nonce = extractNonceFromSrcdoc(iframe.attributes('srcdoc') ?? '');
    const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;

    // Forged: wrong source
    dispatchBridgeMessage(window, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-1',
      nonce,
      text: 'from wrong source',
    });

    // Forged: wrong nonce
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-1',
      nonce: 'forged-nonce',
      text: 'from wrong nonce',
    });

    // Forged: wrong artifactId
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-other',
      nonce,
      text: 'from wrong artifact',
    });

    // Oversized (> 1,000 chars) rejected by Zod schema
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-1',
      nonce,
      text: 'x'.repeat(1001),
    });

    await nextTick();
    expect(wrapper.emitted('selectionChange')).toBeUndefined();

    // Valid selection frame emits normalized ArtifactSelectionCapture
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-1',
      nonce,
      text: '  Revenue grew 20%  ',
    });
    await nextTick();

    const emitted = wrapper.emitted('selectionChange') as
      | Array<[ArtifactSelectionCapture | null]>
      | undefined;
    expect(emitted).toEqual([
      [{ artifactId: 'art-1', text: 'Revenue grew 20%', origin: 'bridge' }],
    ]);

    // Empty text clears selection
    dispatchBridgeMessage(iframeWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-1',
      nonce,
      text: '',
    });
    await nextTick();
    expect(wrapper.emitted('selectionChange')).toEqual([
      [{ artifactId: 'art-1', text: 'Revenue grew 20%', origin: 'bridge' }],
      [null],
    ]);

    // Readonly HTML iframe drops selection.changed even if forged with active nonce
    const readonlyWrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-ro',
        kind: 'html',
        content: '<h1>Readonly</h1>',
        viewMode: 'preview',
        readonly: true,
      },
    });
    wrappers.push(readonlyWrapper);

    const roIframe = readonlyWrapper.find('[data-testid="artifact-html-iframe"]');
    const roSrcdoc = roIframe.attributes('srcdoc') ?? '';
    expect(roSrcdoc).not.toContain('selectionchange');
    const roNonce = extractNonceFromSrcdoc(roSrcdoc);
    const roWin = (roIframe.element as HTMLIFrameElement).contentWindow;

    dispatchBridgeMessage(roWin, {
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'selection.changed',
      artifactId: 'art-ro',
      nonce: roNonce,
      text: 'should be ignored',
    });
    await nextTick();
    expect(readonlyWrapper.emitted('selectionChange')).toBeUndefined();
  });

  it('clears active HTML bridge selection on content switch, artifact switch, viewMode switch, and unmount', async () => {
    const received: Array<ArtifactSelectionCapture | null> = [];
    const wrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-1',
        kind: 'html',
        content: '<p>v1</p>',
        viewMode: 'preview',
        onSelectionChange: (capture: ArtifactSelectionCapture | null) => {
          received.push(capture);
        },
      },
    });
    wrappers.push(wrapper);

    const emitValidSelection = async (artifactId: string, text: string) => {
      const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
      const nonce = extractNonceFromSrcdoc(iframe.attributes('srcdoc') ?? '');
      const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;
      dispatchBridgeMessage(iframeWin, {
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId,
        nonce,
        text,
      });
      await nextTick();
    };

    // Content (version) switch clears selection
    await emitValidSelection('art-1', 'v1 text');
    await wrapper.setProps({ content: '<p>v2</p>' });
    await nextTick();

    // Artifact switch clears selection
    await emitValidSelection('art-1', 'v2 text');
    await wrapper.setProps({ artifactId: 'art-2', content: '<p>other</p>' });
    await nextTick();

    // View mode switch clears selection
    await emitValidSelection('art-2', 'other text');
    await wrapper.setProps({ viewMode: 'source' });
    await nextTick();

    // Switching back to preview, selecting, and unmounting clears selection
    await wrapper.setProps({ viewMode: 'preview' });
    await nextTick();
    await emitValidSelection('art-2', 'before unmount');
    wrapper.unmount();
    wrappers.pop();

    await flushPromises();
    expect(received).toEqual([
      { artifactId: 'art-1', text: 'v1 text', origin: 'bridge' },
      null,
      { artifactId: 'art-1', text: 'v2 text', origin: 'bridge' },
      null,
      { artifactId: 'art-2', text: 'other text', origin: 'bridge' },
      null,
      { artifactId: 'art-2', text: 'before unmount', origin: 'bridge' },
      null,
    ]);
  });

  function selectTextNodes(startNode: Node, endNode: Node = startNode): void {
    const selection = document.getSelection();
    if (!selection) {
      throw new Error('document.getSelection() unavailable in jsdom');
    }
    selection.removeAllRanges();
    const range = document.createRange();
    range.setStart(startNode, 0);
    const endLen = endNode.textContent?.length ?? 0;
    range.setEnd(endNode, endLen);
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  }

  function findFirstTextNode(root: Node): Text {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      if ((node.textContent ?? '').trim().length > 0) {
        return node as Text;
      }
      node = walker.nextNode();
    }
    throw new Error('No non-empty text node found inside root');
  }

  it('captures and clamps DOM selection to 1,000 chars in markdown view and clears on collapse', async () => {
    const longParagraph = `  ${'M'.repeat(1200)}  `;
    const wrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-md',
        kind: 'markdown',
        content: `## Summary\n\n${longParagraph}`,
        viewMode: 'preview',
      },
    });
    wrappers.push(wrapper);
    await nextTick();

    const mdView = wrapper.find('[data-testid="artifact-markdown-view"]').element;
    const heading = mdView.querySelector('h2');
    expect(heading).not.toBeNull();
    selectTextNodes(findFirstTextNode(heading!));
    await nextTick();

    const paragraph = mdView.querySelector('p');
    expect(paragraph).not.toBeNull();
    selectTextNodes(findFirstTextNode(paragraph!));
    await nextTick();

    // Collapse selection inside container -> emits null
    const sel = document.getSelection()!;
    sel.collapse(findFirstTextNode(heading!), 0);
    document.dispatchEvent(new Event('selectionchange'));
    await nextTick();

    expect(wrapper.emitted('selectionChange')).toEqual([
      [{ artifactId: 'art-md', text: 'Summary', origin: 'dom' }],
      [{ artifactId: 'art-md', text: 'M'.repeat(1000), origin: 'dom' }],
      [null],
    ]);
  });

  it('captures DOM selection in mermaid and source views (including svg source)', async () => {
    const mermaidWrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-mmd',
        kind: 'mermaid',
        content: 'graph TD; A-->B;',
        viewMode: 'preview',
      },
    });
    wrappers.push(mermaidWrapper);
    await flushPromises();
    await nextTick();

    const mermaidView = mermaidWrapper.find('[data-testid="artifact-mermaid-view"]').element;
    selectTextNodes(findFirstTextNode(mermaidView));
    await nextTick();

    expect(mermaidWrapper.emitted('selectionChange')).toEqual([
      [{ artifactId: 'art-mmd', text: 'Mermaid Node Alpha', origin: 'dom' }],
    ]);

    const sourceWrapper = mount(ArtifactPreviewContent, {
      attachTo: document.body,
      props: {
        artifactId: 'art-svg-src',
        kind: 'svg',
        content: '<svg><circle r="10" /></svg>',
        viewMode: 'source',
      },
    });
    wrappers.push(sourceWrapper);
    await nextTick();

    const sourceView = sourceWrapper.find('[data-testid="artifact-source-view"]').element;
    selectTextNodes(findFirstTextNode(sourceView));
    await nextTick();

    expect(sourceWrapper.emitted('selectionChange')).toEqual([
      [
        {
          artifactId: 'art-svg-src',
          text: '<svg><circle r="10" /></svg>',
          origin: 'dom',
        },
      ],
    ]);
  });

  it('ignores selections outside or crossing the preview container boundary and keeps svg preview zero-script without DOM capture', async () => {
    const outsideEl = document.createElement('p');
    outsideEl.textContent = 'Outside chat transcript text';
    document.body.appendChild(outsideEl);

    try {
      const wrapper = mount(ArtifactPreviewContent, {
        attachTo: document.body,
        props: {
          artifactId: 'art-md-boundary',
          kind: 'markdown',
          content: 'Inside artifact passage',
          viewMode: 'preview',
        },
      });
      wrappers.push(wrapper);
      await nextTick();

      const outsideText = findFirstTextNode(outsideEl);
      const insideText = findFirstTextNode(
        wrapper.find('[data-testid="artifact-markdown-view"]').element,
      );

      // Completely outside container -> ignored
      selectTextNodes(outsideText);
      await nextTick();
      expect(wrapper.emitted('selectionChange')).toBeUndefined();

      // Starts inside container, ends outside -> ignored
      selectTextNodes(insideText, outsideText);
      await nextTick();
      expect(wrapper.emitted('selectionChange')).toBeUndefined();

      // Completely inside -> captured
      selectTextNodes(insideText);
      await nextTick();
      expect(wrapper.emitted('selectionChange')).toEqual([
        [
          {
            artifactId: 'art-md-boundary',
            text: 'Inside artifact passage',
            origin: 'dom',
          },
        ],
      ]);

      // Selecting outside afterwards does not overwrite or clobber capture
      selectTextNodes(outsideText);
      await nextTick();
      expect(wrapper.emitted('selectionChange')).toHaveLength(1);

      // SVG preview stays zero-script sandbox="" with no DOM selection capture
      const svgWrapper = mount(ArtifactPreviewContent, {
        attachTo: document.body,
        props: {
          artifactId: 'art-svg-preview',
          kind: 'svg',
          content: '<svg><text>SVG Graphic</text></svg>',
          viewMode: 'preview',
        },
      });
      wrappers.push(svgWrapper);
      await nextTick();

      const svgIframe = svgWrapper.find('[data-testid="artifact-svg-iframe"]');
      expect(svgIframe.attributes('sandbox')).toBe('');
      expect(svgIframe.attributes('referrerpolicy')).toBe('no-referrer');

      selectTextNodes(outsideText);
      await nextTick();
      expect(svgWrapper.emitted('selectionChange')).toBeUndefined();
    } finally {
      outsideEl.remove();
    }
  });

  it('allows re-quoting identical text after clearing quote or attaching in split mode for both host DOM and HTML bridge', async () => {
    const NOW = '2026-04-12T10:00:00.000Z';
    const mdDetail = {
      artifact: {
        id: 'art-md-repeat',
        title: 'Repeat Markdown',
        kind: 'markdown' as const,
        currentVersion: 1,
        pinned: false,
        summary: null,
        sourceSessionId: 'bot-1',
        creatorBotId: 'bot-1',
        lastAuthorBotId: 'bot-1',
        createdAt: NOW,
        updatedAt: NOW,
      },
      revision: {
        artifactId: 'art-md-repeat',
        version: 1,
        content: '## Section\n\nRepeatable passage',
        summary: null,
        authorBotId: 'bot-1',
        createdAt: NOW,
      },
      availableVersions: [1],
    };

    const mdPanel = mount(ArtifactPreviewPanel, {
      attachTo: document.body,
      props: { detail: mdDetail, mode: 'split' },
    });
    wrappers.push(mdPanel);
    await nextTick();

    const paragraph = mdPanel.find('[data-testid="artifact-markdown-view"] p').element;
    selectTextNodes(findFirstTextNode(paragraph));
    await nextTick();
    expect(mdPanel.get('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Repeatable passage',
    );

    // Clear quote, then re-select identical text -> quote must repopulate
    await mdPanel.get('[data-testid="artifact-annotation-clear-quote-btn"]').trigger('click');
    expect(mdPanel.find('[data-testid="artifact-annotation-quote"]').exists()).toBe(false);

    selectTextNodes(findFirstTextNode(paragraph));
    await nextTick();
    expect(mdPanel.get('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Repeatable passage',
    );

    // Attach annotation in split mode, then re-select identical text -> quote must repopulate again
    await mdPanel.get('[data-testid="artifact-annotation-submit-btn"]').trigger('click');
    await nextTick();
    expect(mdPanel.find('[data-testid="artifact-annotation-editor"]').exists()).toBe(false);

    selectTextNodes(findFirstTextNode(paragraph));
    await nextTick();
    expect(mdPanel.get('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Repeatable passage',
    );

    // HTML iframe bridge: clear quote and attach in split mode, then re-emit identical text
    const htmlDetail = {
      ...mdDetail,
      artifact: { ...mdDetail.artifact, id: 'art-html-repeat', kind: 'html' as const },
      revision: {
        ...mdDetail.revision,
        artifactId: 'art-html-repeat',
        content: '<p>Bridge repeatable</p>',
      },
    };
    const htmlPanel = mount(ArtifactPreviewPanel, {
      attachTo: document.body,
      props: { detail: htmlDetail, mode: 'split' },
    });
    wrappers.push(htmlPanel);
    await nextTick();

    const iframe = htmlPanel.get('[data-testid="artifact-html-iframe"]');
    const nonce = extractNonceFromSrcdoc(iframe.attributes('srcdoc') ?? '');
    const iframeWin = (iframe.element as HTMLIFrameElement).contentWindow;
    const emitHtmlSelection = async () => {
      dispatchBridgeMessage(iframeWin, {
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'selection.changed',
        artifactId: 'art-html-repeat',
        nonce,
        text: 'Bridge repeatable',
      });
      await nextTick();
    };

    await emitHtmlSelection();
    expect(htmlPanel.get('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Bridge repeatable',
    );

    await htmlPanel.get('[data-testid="artifact-annotation-clear-quote-btn"]').trigger('click');
    expect(htmlPanel.find('[data-testid="artifact-annotation-quote"]').exists()).toBe(false);

    await emitHtmlSelection();
    expect(htmlPanel.get('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Bridge repeatable',
    );

    await htmlPanel.get('[data-testid="artifact-annotation-submit-btn"]').trigger('click');
    await nextTick();
    expect(htmlPanel.find('[data-testid="artifact-annotation-editor"]').exists()).toBe(false);

    await emitHtmlSelection();
    expect(htmlPanel.get('[data-testid="artifact-annotation-quote"]').text()).toContain(
      'Bridge repeatable',
    );
  });
});
