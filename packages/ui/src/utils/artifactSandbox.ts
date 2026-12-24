import DOMPurify from 'dompurify';

export {
  ARTIFACT_HTML_CSP,
  buildSandboxedHtmlSrcdoc,
  type ArtifactBridgeSrcdocOptions,
  type ArtifactBridgeSrcdocResult,
} from '@bots/protocol';

export const ARTIFACT_SVG_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:;";

const SVG_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_SVG_CSP}">`;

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
