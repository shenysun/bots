import DOMPurify from 'dompurify';

export const ARTIFACT_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";

export const ARTIFACT_SVG_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:;";

const HTML_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_CSP}">`;
const SVG_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SVG_CSP}">`;

/**
 * Wraps an HTML Artifact for `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`
 * `srcdoc` rendering with a strict zero-network inline CSP meta tag.
 */
export function buildSandboxedHtmlSrcdoc(html: string): string {
  const headMatch = /<head(\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertAt)}${HTML_CSP_META}${html.slice(insertAt)}`;
  }

  const htmlTagMatch = /<html(\s[^>]*)?>/i.exec(html);
  if (htmlTagMatch) {
    const insertAt = htmlTagMatch.index + htmlTagMatch[0].length;
    return `${html.slice(0, insertAt)}<head><meta charset="utf-8">${HTML_CSP_META}</head>${html.slice(insertAt)}`;
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8">${HTML_CSP_META}</head><body>${html}</body></html>`;
}

/**
 * Sanitizes an SVG Artifact by stripping scripts, inline event handlers,
 * and `<foreignObject>` before placing it inside a zero-script sandbox.
 */
export function sanitizeArtifactSvg(svg: string): string {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed'],
  }).trim();
}

/**
 * Wraps a sanitized SVG Artifact for `<iframe sandbox="" referrerpolicy="no-referrer">`
 * zero-script `srcdoc` rendering.
 */
export function buildSandboxedSvgSrcdoc(svg: string): string {
  const safeSvg = sanitizeArtifactSvg(svg);
  return [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    SVG_CSP_META,
    '<style>html,body{margin:0;padding:16px;min-height:100%;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:transparent;}svg{max-width:100%;height:auto;}</style>',
    '</head>',
    `<body>${safeSvg}</body>`,
    '</html>',
  ].join('');
}
