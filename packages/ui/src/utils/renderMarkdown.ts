import MarkdownIt, { type Token } from 'markdown-it';
import DOMPurify from 'dompurify';

export interface RenderMarkdownOptions {
  readonly streaming?: boolean;
}

const SAFE_LINK_PROTOCOL_RE = /^(https?:|mailto:|#)/i;

const COPY_ICON_SVG =
  '<svg class="md-copy-icon md-copy-icon--copy" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="5.5" y="5.5" width="8" height="8" rx="1.75" />' +
  '<path d="M10.5 5.5V3.75A1.75 1.75 0 0 0 8.75 2h-5A1.75 1.75 0 0 0 2 3.75v5c0 .97.78 1.75 1.75 1.75H5.5" />' +
  '</svg>';

const CHECK_ICON_SVG =
  '<svg class="md-copy-icon md-copy-icon--check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<polyline points="3.5 8.5 6.5 11.5 12.5 4.5" />' +
  '</svg>';

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function createMarkdownRenderer() {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks: true,
    typographer: false,
  });

  const defaultValidateLink = md.validateLink.bind(md);
  md.validateLink = (url: string): boolean => {
    const trimmed = url.trim();
    if (!SAFE_LINK_PROTOCOL_RE.test(trimmed)) {
      return false;
    }
    return defaultValidateLink(url);
  };

  const defaultLinkOpen =
    md.renderer.rules.link_open ??
    ((tokens, idx, options, _env, self) =>
      self.renderToken(tokens, idx, options));

  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    if (token) {
      const href = token.attrGet('href') ?? '';
      if (/^https?:/i.test(String(href))) {
        token.attrSet('target', '_blank');
        token.attrSet('rel', 'noopener noreferrer');
      }
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  md.renderer.rules.table_open = () => '<div class="md-table-wrap"><table>';
  md.renderer.rules.table_close = () => '</table></div>';

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    if (!token) return '';
    const info = token.info.trim();
    const lang = info ? (info.split(/\s+/)[0] ?? '') : '';
    const safeLang = escapeHtmlAttr(lang);
    const escapedCode = md.utils.escapeHtml(token.content);

    return (
      '<div class="md-code-block">' +
      '<div class="md-code-header">' +
      `<span class="md-code-lang">${safeLang || 'code'}</span>` +
      '<button type="button" class="md-copy-btn" data-copy-code aria-label="复制代码">' +
      COPY_ICON_SVG +
      CHECK_ICON_SVG +
      '<span class="md-copy-label">复制</span>' +
      '</button>' +
      '</div>' +
      `<pre><code>${escapedCode}</code></pre>` +
      '</div>'
    );
  };

  return md;
}

const markdown = createMarkdownRenderer();

function closeUnfinishedFence(source: string): string {
  const lines = source.split('\n');
  let activeFence: { char: string; length: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const match = /^(`{3,}|~{3,})/.exec(trimmed);
    if (!match) continue;
    const marker = match[1]!;
    const char = marker[0]!;
    if (!activeFence) {
      activeFence = { char, length: marker.length };
    } else if (
      char === activeFence.char &&
      marker.length >= activeFence.length &&
      trimmed.slice(marker.length).trim() === ''
    ) {
      activeFence = null;
    }
  }

  if (!activeFence) {
    return source;
  }

  const closing = activeFence.char.repeat(activeFence.length);
  return `${source}\n${closing}`;
}

const PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'p',
    'br',
    'strong',
    'b',
    'em',
    'i',
    's',
    'del',
    'code',
    'pre',
    'blockquote',
    'ul',
    'ol',
    'li',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'a',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
    'div',
    'span',
    'button',
    'svg',
    'path',
    'rect',
    'polyline',
  ],
  ALLOWED_ATTR: [
    'href',
    'target',
    'rel',
    'class',
    'type',
    'aria-label',
    'aria-hidden',
    'data-copy-code',
    'viewBox',
    'fill',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'x',
    'y',
    'width',
    'height',
    'rx',
    'd',
    'points',
    'style',
  ],
  ALLOW_DATA_ATTR: false,
};

export function renderMarkdown(
  source: string,
  options?: RenderMarkdownOptions,
): string {
  if (!source) {
    return '';
  }

  const prepared = options?.streaming ? closeUnfinishedFence(source) : source;
  const rawHtml = markdown.render(prepared);
  const sanitized = DOMPurify.sanitize(rawHtml, PURIFY_CONFIG).trim();

  if (options?.streaming) {
    const trailingSpaces = /[ \t]+$/.exec(source)?.[0];
    if (trailingSpaces && sanitized.endsWith('</p>')) {
      return `${sanitized.slice(0, -4)}${trailingSpaces}</p>`;
    }
  }

  return sanitized;
}

function collectSpokenText(tokens: readonly Token[], parts: string[]): void {
  for (const token of tokens) {
    if (token.type === 'fence' || token.type === 'code_block') {
      continue;
    }
    if (token.type === 'inline' && token.children) {
      collectSpokenText(token.children, parts);
      continue;
    }
    if (token.type === 'text' || token.type === 'code_inline') {
      parts.push(token.content);
      continue;
    }
    if (token.type === 'softbreak' || token.type === 'hardbreak') {
      parts.push(' ');
      continue;
    }
    if (token.type === 'image') {
      if (token.children && token.children.length > 0) {
        collectSpokenText(token.children, parts);
      } else if (token.content) {
        parts.push(token.content);
      }
      continue;
    }
    if (
      token.type === 'paragraph_close' ||
      token.type === 'heading_close' ||
      token.type === 'list_item_close' ||
      token.type === 'tr_close' ||
      token.type === 'blockquote_close' ||
      token.type === 'hr'
    ) {
      parts.push('\n');
    } else if (token.type === 'th_close' || token.type === 'td_close') {
      parts.push(' ');
    }
  }
}

export function extractPlainTextForSpeech(source: string): string {
  if (!source.trim()) {
    return '';
  }

  const tokens = markdown.parse(source, {});
  const parts: string[] = [];
  collectSpokenText(tokens, parts);

  return parts
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}
