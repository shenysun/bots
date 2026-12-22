import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactDetailDto, ArtifactKind } from '@bots/protocol';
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

import ArtifactPreviewPanel from '../src/components/ArtifactPreviewPanel.vue';

function makeDetail(options: {
  id?: string;
  title?: string;
  kind: ArtifactKind;
  version?: number;
  currentVersion?: number;
  content: string;
  availableVersions?: number[];
}): ArtifactDetailDto {
  const now = '2026-04-01T00:00:00.000Z';
  const id = options.id ?? 'art-1';
  const version = options.version ?? 1;
  const currentVersion = options.currentVersion ?? version;
  return {
    artifact: {
      id,
      title: options.title ?? 'Demo Artifact',
      kind: options.kind,
      currentVersion,
      pinned: false,
      summary: null,
      sourceSessionId: 'bot-1',
      creatorBotId: 'bot-1',
      lastAuthorBotId: 'bot-1',
      createdAt: now,
      updatedAt: now,
    },
    revision: {
      artifactId: id,
      version,
      content: options.content,
      summary: null,
      authorBotId: 'bot-1',
      createdAt: now,
    },
    availableVersions: options.availableVersions ?? [version],
  };
}

describe('ArtifactPreviewPanel & sandboxed renderers', () => {
  const wrappers: Array<{ unmount: () => void }> = [];

  beforeEach(() => {
    mermaidInitialize.mockReset();
    mermaidRender.mockReset();
  });

  afterEach(() => {
    for (const w of wrappers) w.unmount();
    wrappers.length = 0;
  });

  it('renders html inside an iframe with sandbox="allow-scripts", no-referrer, and strict zero-network CSP', () => {
    const wrapper = mount(ArtifactPreviewPanel, {
      props: {
        detail: makeDetail({
          kind: 'html',
          content: '<html><head></head><body><h1>Hello</h1></body></html>',
        }),
        loading: false,
        unavailable: null,
      },
    });
    wrappers.push(wrapper);

    const iframe = wrapper.find('[data-testid="artifact-html-iframe"]');
    expect(iframe.exists()).toBe(true);
    const sandbox = iframe.attributes('sandbox') ?? '';
    expect(sandbox).toBe('allow-scripts');
    expect(sandbox).not.toContain('allow-same-origin');
    expect(sandbox).not.toContain('allow-top-navigation');
    expect(iframe.attributes('referrerpolicy')).toBe('no-referrer');

    const srcdoc = iframe.attributes('srcdoc') ?? '';
    expect(srcdoc).toContain('http-equiv="Content-Security-Policy"');
    expect(srcdoc).toContain(ARTIFACT_HTML_CSP);
  });

  it('renders markdown via sanitized MarkdownContent renderer', () => {
    const wrapper = mount(ArtifactPreviewPanel, {
      props: {
        detail: makeDetail({
          kind: 'markdown',
          content: '# Heading\n\n<script>alert("xss")</script>\n\n**Safe**',
        }),
        loading: false,
        unavailable: null,
      },
    });
    wrappers.push(wrapper);

    const md = wrapper.find('[data-testid="artifact-markdown-view"]');
    expect(md.exists()).toBe(true);
    expect(md.html()).toContain('<h1>Heading</h1>');
    expect(md.html()).toContain('<strong>Safe</strong>');
    expect(md.html().toLowerCase()).not.toContain('<script');
  });

  it('renders svg inside a zero-script sandbox iframe with scripts, handlers, and foreignObject stripped', () => {
    const wrapper = mount(ArtifactPreviewPanel, {
      props: {
        detail: makeDetail({
          kind: 'svg',
          content:
            '<svg xmlns="http://www.w3.org/2000/svg" onload="evil()"><script>evil()</script><foreignObject><div>no</div></foreignObject><circle cx="10" cy="10" r="8" onclick="evil()"/></svg>',
        }),
        loading: false,
        unavailable: null,
      },
    });
    wrappers.push(wrapper);

    const iframe = wrapper.find('[data-testid="artifact-svg-iframe"]');
    expect(iframe.exists()).toBe(true);
    expect(iframe.attributes('sandbox')).toBe('');
    expect(iframe.attributes('referrerpolicy')).toBe('no-referrer');

    const srcdoc = iframe.attributes('srcdoc') ?? '';
    expect(srcdoc.toLowerCase()).not.toContain('<script');
    expect(srcdoc.toLowerCase()).not.toContain('foreignobject');
    expect(srcdoc.toLowerCase()).not.toContain('onload=');
    expect(srcdoc.toLowerCase()).not.toContain('onclick=');
    expect(srcdoc).toContain('<circle');
  });

  it('renders mermaid via bundled mermaid with securityLevel: strict and shows fallback on syntax error', async () => {
    mermaidRender.mockResolvedValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>evil</div></foreignObject><text>Flow OK</text></svg>',
    });

    const wrapper = mount(ArtifactPreviewPanel, {
      props: {
        detail: makeDetail({
          kind: 'mermaid',
          content: 'graph TD; A-->B;',
        }),
        loading: false,
        unavailable: null,
      },
    });
    wrappers.push(wrapper);
    await flushPromises();

    expect(mermaidInitialize).toHaveBeenCalledWith(
      expect.objectContaining({
        startOnLoad: false,
        securityLevel: 'strict',
      }),
    );
    expect(mermaidRender).toHaveBeenCalled();
    const mermaidHtml = wrapper.find('[data-testid="artifact-mermaid-view"]').html();
    expect(mermaidHtml).toContain('Flow OK');
    expect(mermaidHtml.toLowerCase()).not.toContain('foreignobject');

    // Now test invalid diagram syntax fallback
    mermaidRender.mockRejectedValueOnce(new Error('Parse error on line 1'));
    await wrapper.setProps({
      detail: makeDetail({
        kind: 'mermaid',
        version: 2,
        content: 'graph TD; >>> invalid',
      }),
    });
    await flushPromises();

    const errBox = wrapper.find('[data-testid="artifact-mermaid-error"]');
    expect(errBox.exists()).toBe(true);
    expect(errBox.text()).toContain('Parse error on line 1');
  });

  it('supports version switching, Preview/Source toggle, Copy Source, and Close controls', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const wrapper = mount(ArtifactPreviewPanel, {
      props: {
        detail: makeDetail({
          kind: 'html',
          version: 2,
          currentVersion: 3,
          availableVersions: [1, 2, 3],
          content: '<div>Version 2 Source</div>',
        }),
        loading: false,
        unavailable: null,
      },
    });
    wrappers.push(wrapper);

    // Version switching
    const versionSelect = wrapper.find('[data-testid="artifact-version-select"]');
    expect(versionSelect.exists()).toBe(true);
    await versionSelect.setValue('1');
    expect(wrapper.emitted('selectVersion')).toEqual([[1]]);

    // Preview/Source toggle
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').exists()).toBe(true);
    await wrapper.find('[data-testid="artifact-mode-source-btn"]').trigger('click');
    const sourceView = wrapper.find('[data-testid="artifact-source-view"]');
    expect(sourceView.exists()).toBe(true);
    expect(sourceView.text()).toContain('<div>Version 2 Source</div>');
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').exists()).toBe(false);

    await wrapper.find('[data-testid="artifact-mode-preview-btn"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-html-iframe"]').exists()).toBe(true);

    // Copy Source
    await wrapper.find('[data-testid="artifact-copy-source-btn"]').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('<div>Version 2 Source</div>');

    // Close
    await wrapper.find('[data-testid="artifact-preview-close-btn"]').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('displays graceful unavailable notices for deleted artifacts and pruned revisions', async () => {
    const wrapper = mount(ArtifactPreviewPanel, {
      props: {
        detail: null,
        loading: false,
        unavailable: {
          reason: 'pruned',
          title: 'Sales Chart',
          requestedVersion: 1,
          latestVersion: 55,
        },
      },
    });
    wrappers.push(wrapper);

    const notice = wrapper.find('[data-testid="artifact-unavailable-notice"]');
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain('v1');
    expect(notice.text()).toContain('50');

    const latestBtn = wrapper.find('[data-testid="artifact-open-latest-btn"]');
    expect(latestBtn.exists()).toBe(true);
    await latestBtn.trigger('click');
    expect(wrapper.emitted('selectVersion')).toEqual([[55]]);
  });
});
