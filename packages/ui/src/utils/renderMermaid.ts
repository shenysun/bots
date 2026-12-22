import DOMPurify from 'dompurify';

export type MermaidRenderResult =
  | { readonly ok: true; readonly svg: string }
  | { readonly ok: false; readonly error: string };

let mermaidInitialized = false;
let renderCounter = 0;

/**
 * Renders a Mermaid diagram locally using the bundled `mermaid` package with
 * `securityLevel: 'strict'` (no external CDN fetches) and sanitizes the output SVG.
 */
export async function renderMermaidDiagram(
  source: string,
): Promise<MermaidRenderResult> {
  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: false, error: 'Mermaid 图表源码为空' };
  }

  try {
    const mod = await import('mermaid');
    const mermaid = mod.default;
    if (!mermaidInitialized) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
      });
      mermaidInitialized = true;
    }

    renderCounter += 1;
    const id = `bots-mermaid-${renderCounter}`;
    const { svg } = await mermaid.render(id, trimmed);
    const sanitized = DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ['script', 'iframe', 'object', 'embed'],
    }).trim();

    return { ok: true, svg: sanitized };
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : 'Mermaid 语法解析失败';
    return { ok: false, error: message };
  }
}

/** Resets initialization state (intended for test isolation). */
export function resetMermaidInitializerForTests(): void {
  mermaidInitialized = false;
}
