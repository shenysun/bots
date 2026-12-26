export const DEFAULT_PROFILE_DIR = '/home/user/.bots-browser';
export const DEFAULT_MAX_TABS = 10;
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_NAV_TIMEOUT_MS = 30_000;
export const DEFAULT_ACT_TIMEOUT_MS = 15_000;
export const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
export const MAX_SNAPSHOT_BYTES = 128 * 1024;
export const SCREENSHOT_MAX_DIMENSION = 1280;
export const SCREENSHOT_JPEG_QUALITY = 75;
export const MAX_RPC_BODY_BYTES = 512 * 1024;
// Matches EXECUTION_RESULT_MAX_BYTES in @bots/protocol (4 MiB)
export const EXECUTION_RESULT_MAX_BYTES = 4 * 1024 * 1024;

const DEFAULT_SCROLL_AMOUNT = 600;
const DEFAULT_WAIT_MS = 1000;
const TRUNCATION_MARKER = '\n[output truncated]';

export class BrowserDaemonError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BrowserDaemonError';
    this.code = code;
  }
}

const PROXY_BLOCK_ERROR_RE =
  /ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|ERR_HTTP_RESPONSE_CODE_FAILURE/i;

export function isProxyBlockError(err) {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return PROXY_BLOCK_ERROR_RE.test(message);
}

export function isEgressBlockedResponse(response) {
  if (!response || typeof response.status !== 'function') {
    return false;
  }
  if (response.status() !== 403) {
    return false;
  }
  const headers =
    typeof response.headers === 'function' ? response.headers() : null;
  if (!headers || typeof headers !== 'object') {
    return false;
  }
  for (const [key, val] of Object.entries(headers)) {
    if (
      key.toLowerCase() === 'x-bots-egress-blocked' &&
      String(val).trim() === '1'
    ) {
      return true;
    }
  }
  return false;
}

export function isMainFrameNavigationRequest(req, page) {
  if (
    !req ||
    typeof req.isNavigationRequest !== 'function' ||
    !req.isNavigationRequest()
  ) {
    return false;
  }
  try {
    const frame = typeof req.frame === 'function' ? req.frame() : null;
    if (!frame) return true;
    if (typeof frame.parentFrame === 'function') {
      return frame.parentFrame() === null;
    }
    if (page && typeof page.mainFrame === 'function') {
      return frame === page.mainFrame();
    }
  } catch {
    return true;
  }
  return true;
}

export async function extractBlockedResponseReason(
  response,
  guardProxy,
  hintUrl,
  sinceSeq = 0,
) {
  let reason = '';
  if (response && typeof response.text === 'function') {
    try {
      const body = await response.text();
      const parsed = JSON.parse(body);
      if (
        typeof parsed?.error?.message === 'string' &&
        parsed.error.message.trim().length > 0
      ) {
        reason = parsed.error.message.trim();
      }
    } catch {
      // Ignore non-JSON or unavailable response bodies.
    }
  }
  const resUrl = typeof response?.url === 'function' ? response.url() : '';
  const block =
    guardProxy?.consumeRecentBlock(resUrl || hintUrl, { sinceSeq }) ??
    guardProxy?.consumeRecentBlock(undefined, { sinceSeq }) ??
    null;
  return (
    reason ||
    block?.reason ||
    'Network egress was blocked by cloud_sandbox policy.'
  );
}

export async function resetTabToBlank(page, options = {}) {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
    return;
  }
  if (typeof page.goto !== 'function') {
    return;
  }
  // When a Chromium navigation throws (e.g. ERR_TUNNEL_CONNECTION_FAILED), Chromium
  // asynchronously commits chrome-error://chromewebdata/. Let that commit land before
  // navigating to about:blank so it cannot interrupt the next caller navigation.
  if (
    options.waitForErrorCommit &&
    typeof page.waitForEvent === 'function' &&
    typeof page.mainFrame === 'function' &&
    !String(page.url?.() ?? '').startsWith('chrome-error://')
  ) {
    const mainFrame = page.mainFrame();
    await page
      .waitForEvent('framenavigated', {
        predicate: (frame) => frame === mainFrame,
        timeout: 250,
      })
      .catch(() => undefined);
  }
  if (typeof page.url === 'function' && page.url() === 'about:blank') {
    return;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await page.goto('about:blank', { waitUntil: 'load', timeout: 5_000 });
      return;
    } catch {
      if (typeof page.isClosed === 'function' && page.isClosed()) {
        return;
      }
    }
  }
}

export function assertHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BrowserDaemonError(
      'VALIDATION_ERROR',
      'Browser navigation URL must be a valid http: or https: URL.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BrowserDaemonError(
      'VALIDATION_ERROR',
      `Disallowed URL scheme "${parsed.protocol}". Only http: and https: URLs are permitted.`,
    );
  }
}

export function normalizeThreadId(threadId) {
  return typeof threadId === 'string' && threadId.trim().length > 0
    ? threadId.trim()
    : 'default';
}

export function readJpegDimensions(buffer) {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length < 4 ||
    buffer[0] !== 0xff ||
    buffer[1] !== 0xd8
  ) {
    return { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height };
  }
  let offset = 2;
  while (offset + 2 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === undefined) break;
    // Skip 0xFF padding bytes
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // End of image or start of scan
    if (marker === 0xd9 || marker === 0xda) break;
    // Standalone markers without a length field (TEM 0x01, RST0..RST7 0xD0..0xD7, SOI 0xD8)
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (offset + 4 > buffer.length) break;
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2 || offset + 2 + segmentLength > buffer.length) {
      break;
    }
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 9 <= buffer.length) {
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return { width, height };
    }
    offset += 2 + segmentLength;
  }
  return { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height };
}

export function assertScreenshotPayloadBudget(base64) {
  // Reserve headroom for surrounding JSON envelope fields (matches Desktop).
  const maxBase64Bytes = EXECUTION_RESULT_MAX_BYTES - 32 * 1024;
  if (Buffer.byteLength(base64, 'utf8') > maxBase64Bytes) {
    throw new BrowserDaemonError(
      'PAYLOAD_TOO_LARGE',
      'Browser screenshot exceeds maximum execution result payload size.',
    );
  }
}

export function truncateSnapshot(rawText, maxBytes = MAX_SNAPSHOT_BYTES) {
  const text = typeof rawText === 'string' ? rawText : '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { snapshot: text, truncated: false };
  }
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
  const sliceBudget = Math.max(0, maxBytes - markerBytes);
  let end = sliceBudget;
  // Back up over any incomplete trailing UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0 && (buf[end - 1] & 0x80) !== 0) {
    let lead = -1;
    for (let i = end - 1; i >= Math.max(0, end - 4); i -= 1) {
      if ((buf[i] & 0xc0) !== 0x80) {
        lead = i;
        break;
      }
    }
    if (lead !== -1) {
      const b = buf[lead];
      const seqLen = (b & 0x80) === 0 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : 4;
      if (lead + seqLen > end) {
        end = lead;
      }
    }
  }
  return {
    snapshot: `${buf.subarray(0, end).toString('utf8')}${TRUNCATION_MARKER}`,
    truncated: true,
  };
}

function requireRef(ref, action) {
  if (!ref || typeof ref !== 'string') {
    throw new BrowserDaemonError(
      'VALIDATION_ERROR',
      `browser_act "${action}" requires ref from browser_snapshot.`,
    );
  }
  return ref;
}

export async function performBrowserAction(page, args, timeout) {
  const action = args.action;
  switch (action) {
    case 'click': {
      const ref = requireRef(args.ref, 'click');
      await page.getByRef(ref).click({ timeout });
      return;
    }
    case 'fill': {
      const ref = requireRef(args.ref, 'fill');
      const value = args.text ?? args.value;
      if (typeof value !== 'string') {
        throw new BrowserDaemonError(
          'VALIDATION_ERROR',
          'browser_act "fill" requires text or value.',
        );
      }
      await page.getByRef(ref).fill(value, { timeout });
      return;
    }
    case 'type': {
      const text = args.text ?? args.value;
      if (typeof text !== 'string') {
        throw new BrowserDaemonError(
          'VALIDATION_ERROR',
          'browser_act "type" requires text.',
        );
      }
      if (args.ref) {
        await page.getByRef(args.ref).pressSequentially(text, { timeout });
      } else {
        await page.keyboard.type(text);
      }
      return;
    }
    case 'press': {
      if (typeof args.key !== 'string' || args.key.length === 0) {
        throw new BrowserDaemonError(
          'VALIDATION_ERROR',
          'browser_act "press" requires non-empty "key".',
        );
      }
      if (args.ref) {
        await page.getByRef(args.ref).press(args.key, { timeout });
      } else {
        await page.keyboard.press(args.key);
      }
      return;
    }
    case 'select': {
      const ref = requireRef(args.ref, 'select');
      const value = args.value ?? args.text;
      if (typeof value !== 'string') {
        throw new BrowserDaemonError(
          'VALIDATION_ERROR',
          'browser_act "select" requires value.',
        );
      }
      await page.getByRef(ref).selectOption(value, { timeout });
      return;
    }
    case 'hover': {
      const ref = requireRef(args.ref, 'hover');
      await page.getByRef(ref).hover({ timeout });
      return;
    }
    case 'scroll': {
      const direction = args.direction ?? 'down';
      const amount =
        typeof args.amount === 'number' &&
        Number.isFinite(args.amount) &&
        args.amount > 0
          ? args.amount
          : DEFAULT_SCROLL_AMOUNT;
      const dx =
        direction === 'left' ? -amount : direction === 'right' ? amount : 0;
      const dy =
        direction === 'up' ? -amount : direction === 'down' ? amount : 0;
      await page.mouse.wheel(dx, dy);
      return;
    }
    case 'wait': {
      if (args.ref) {
        await page.getByRef(args.ref).waitFor({ state: 'visible', timeout });
        return;
      }
      const ms = Math.min(
        typeof args.timeoutMs === 'number' && args.timeoutMs > 0
          ? args.timeoutMs
          : DEFAULT_WAIT_MS,
        30_000,
      );
      await new Promise((resolve) => setTimeout(resolve, ms));
      return;
    }
    default:
      throw new BrowserDaemonError(
        'VALIDATION_ERROR',
        `Unsupported browser_act action "${String(action)}".`,
      );
  }
}

export async function defaultResizeJpeg(context, buffer, maxDimension) {
  const dims = readJpegDimensions(buffer);
  if (dims.width <= maxDimension && dims.height <= maxDimension) {
    return { buffer, width: dims.width, height: dims.height };
  }
  const scale = maxDimension / Math.max(dims.width, dims.height);
  const targetWidth = Math.max(1, Math.round(dims.width * scale));
  const targetHeight = Math.max(1, Math.round(dims.height * scale));
  // Downscale in-browser via an offscreen canvas on a scratch page to avoid native deps.
  if (context && typeof context.newPage === 'function') {
    const scratch = await context.newPage();
    try {
      const dataUrl = `data:image/jpeg;base64,${buffer.toString('base64')}`;
      const resizedBase64 = await scratch.evaluate(
        async ({ src, w, h, q }) => {
          const img = new Image();
          await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
            img.src = src;
          });
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx2d = canvas.getContext('2d');
          if (!ctx2d) throw new Error('2D canvas unavailable');
          ctx2d.drawImage(img, 0, 0, w, h);
          return canvas.toDataURL('image/jpeg', q).split(',')[1] ?? '';
        },
        {
          src: dataUrl,
          w: targetWidth,
          h: targetHeight,
          q: SCREENSHOT_JPEG_QUALITY / 100,
        },
      );
      if (typeof resizedBase64 === 'string' && resizedBase64.length > 0) {
        return {
          buffer: Buffer.from(resizedBase64, 'base64'),
          width: targetWidth,
          height: targetHeight,
        };
      }
    } finally {
      await scratch.close().catch(() => undefined);
    }
  }
  return { buffer, width: dims.width, height: dims.height };
}

export const MAX_CHALLENGE_SIGNAL_ITEMS = 16;

// Must stay in exact parity with BrowserChallenge*Schema in @bots/protocol.
export const ALLOWED_WAF_HEADERS = Object.freeze([
  'cf-mitigated:challenge', 'server:cloudflare', 'server:ddos-guard',
  'server:akamaighost', 'x-amzn-waf-action:captcha', 'x-amzn-waf-action:challenge',
  'x-datadome:protected', 'x-px-blocked', 'x-sucuri-block',
]);
export const ALLOWED_CHALLENGE_FRAMES = Object.freeze([
  'cloudflare_turnstile', 'recaptcha_bframe', 'hcaptcha_challenge',
  'datadome', 'arkose', 'aws_waf', 'incapsula',
]);
export const ALLOWED_DOM_MARKERS = Object.freeze([
  'cf_challenge_running', 'cf_challenge_form', 'cf_turnstile',
  'recaptcha_widget', 'hcaptcha_widget', 'datadome_captcha',
  'px_captcha', 'aws_waf_captcha', 'arkose_enforcement', 'incapsula_incident',
]);

const ALLOWED_WAF_HEADER_SET = new Set(ALLOWED_WAF_HEADERS);
const ALLOWED_CHALLENGE_FRAME_SET = new Set(ALLOWED_CHALLENGE_FRAMES);
const ALLOWED_DOM_MARKER_SET = new Set(ALLOWED_DOM_MARKERS);

const DOM_MARKER_SPECS = {
  interstitials: [
    ['cf_challenge_running', ['#challenge-running', '#cf-challenge-running', '#challenge-stage', '.cf-browser-verification']],
    ['cf_challenge_form', ['form#challenge-form', '#challenge-form', '#cf-please-wait']],
    ['datadome_captcha', ['#datadome-captcha', '#dd-captcha', '.datadome-captcha', '[data-datadome-captcha]']],
    ['px_captcha', ['#px-captcha', '.px-captcha-container', '#px-captcha-wrapper', '[data-px-captcha]']],
    ['aws_waf_captcha', ['aws-waf-captcha', '#aws-waf-captcha', '[data-aws-waf-captcha]']],
    ['incapsula_incident', ['#incapsula-incident', '#incapsula_incident', '.incapsula-incident', '[data-incapsula-incident]']],
  ],
  widgets: [
    ['cf_turnstile', ['.cf-turnstile', '[data-turnstile-widget]', 'cf-turnstile']],
    ['recaptcha_widget', ['.g-recaptcha', '#g-recaptcha']],
    ['hcaptcha_widget', ['.h-captcha', '#h-captcha']],
    ['arkose_enforcement', ['#arkose-enforcement', '#FunCaptcha', '.arkose-enforcement', '[data-arkose-enforcement]']],
  ],
};

export function extractAllowlistedWafHeaders(headers) {
  if (!headers || typeof headers !== 'object') return [];
  const found = new Set();
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = String(rawKey).toLowerCase().trim();
    const val = String(rawVal ?? '').toLowerCase().trim();
    if (!val) continue;
    const truthy = val !== '0' && val !== 'false';
    if (key === 'cf-mitigated' && val.includes('challenge')) found.add('cf-mitigated:challenge');
    else if (key === 'server') {
      if (val.includes('cloudflare')) found.add('server:cloudflare');
      if (val.includes('ddos-guard')) found.add('server:ddos-guard');
      if (val.includes('akamaighost')) found.add('server:akamaighost');
    } else if (key === 'x-amzn-waf-action') {
      if (val.includes('captcha')) found.add('x-amzn-waf-action:captcha');
      if (val.includes('challenge')) found.add('x-amzn-waf-action:challenge');
    } else if (key === 'x-datadome' && val.includes('protected')) found.add('x-datadome:protected');
    else if (key === 'x-px-blocked' && truthy) found.add('x-px-blocked');
    else if (key === 'x-sucuri-block' && truthy) found.add('x-sucuri-block');
  }
  return Array.from(found).filter((t) => ALLOWED_WAF_HEADER_SET.has(t)).slice(0, MAX_CHALLENGE_SIGNAL_ITEMS);
}

const matchesDomain = (host, domain) => host === domain || host.endsWith(`.${domain}`);

export function matchChallengeFrameUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  const hash = parsed.hash.toLowerCase();
  if (matchesDomain(host, 'challenges.cloudflare.com') || pathname === '/cdn-cgi/challenge-platform' || pathname.startsWith('/cdn-cgi/challenge-platform/')) {
    return 'cloudflare_turnstile';
  }
  if ((host === 'www.google.com' || host === 'google.com' || host === 'www.recaptcha.net' || host === 'recaptcha.net') && pathname.includes('/recaptcha/') && pathname.includes('/bframe')) {
    return 'recaptcha_bframe';
  }
  if (matchesDomain(host, 'hcaptcha.com') && (pathname.includes('/captcha') || hash.includes('challenge'))) {
    return 'hcaptcha_challenge';
  }
  if (matchesDomain(host, 'captcha-delivery.com') || (matchesDomain(host, 'datadome.co') && (pathname.includes('/captcha') || pathname.includes('/interstitial')))) {
    return 'datadome';
  }
  if (matchesDomain(host, 'arkoselabs.com') || matchesDomain(host, 'funcaptcha.com')) return 'arkose';
  if (matchesDomain(host, 'awswaf.com')) return 'aws_waf';
  if (pathname === '/_incapsula_resource' || pathname.startsWith('/_incapsula_resource/')) return 'incapsula';
  return null;
}

export function getOriginAndPathname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.origin === 'null') {
      return null;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function isMainFrameDocumentResponse(page, response) {
  if (!response || typeof response !== 'object') return false;
  try {
    if (typeof response.frame === 'function') {
      const frame = response.frame();
      if (typeof page?.mainFrame === 'function') {
        if (frame !== page.mainFrame()) return false;
      } else if (frame && typeof frame.parentFrame === 'function' && frame.parentFrame() !== null) {
        return false;
      }
    }
    const req = typeof response.request === 'function' ? response.request() : null;
    if (req) {
      if (typeof req.isNavigationRequest === 'function' && !req.isNavigationRequest()) return false;
      if (typeof req.resourceType === 'function' && req.resourceType() !== 'document') return false;
    }
    const status = typeof response.status === 'function' ? response.status() : response.status;
    return !(typeof status === 'number' && status >= 300 && status < 400);
  } catch {
    return false;
  }
}

export function extractMainFrameResponseMeta(response, fallbackUrl = '') {
  if (!response || typeof response !== 'object') return null;
  const read = (fn) => {
    try { return fn(); } catch { return undefined; }
  };
  const rawStatus = read(() => (typeof response.status === 'function' ? response.status() : response.status));
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  const rawHeaders = read(() => (typeof response.headers === 'function' ? response.headers() : response.headers));
  const wafHeaders = extractAllowlistedWafHeaders(rawHeaders && typeof rawHeaders === 'object' ? rawHeaders : null);
  const rawUrl = read(() => (typeof response.url === 'function' ? response.url() : response.url));
  const url = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : typeof fallbackUrl === 'string' ? fallbackUrl : '';
  if (status === undefined && wafHeaders.length === 0) return null;
  return { ...(status !== undefined ? { status } : {}), wafHeaders, url };
}

// Self-contained browser-context visibility check for ElementHandle.evaluate.
function isElementVisibleInDom(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
    const s = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(cur) : cur.style;
    if (!s) continue;
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false;
    const opacity = Number.parseFloat(s.opacity);
    if (Number.isFinite(opacity) && opacity <= 0) return false;
  }
  const rect = el.getBoundingClientRect();
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

// Self-contained browser-context zero-sleep read-only DOM probe.
function probeDomInPage(specs) {
  if (typeof document === 'undefined' || !document) return { domMarkers: [], iframeSrcs: [] };
  const hasVisibleStyle = (el) => {
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const s = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(cur) : cur.style;
      if (!s) continue;
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false;
      const opacity = Number.parseFloat(s.opacity);
      if (Number.isFinite(opacity) && opacity <= 0) return false;
    }
    return true;
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function' || !hasVisibleStyle(el)) return false;
    const rect = el.getBoundingClientRect();
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  };
  const isInvisibleAttr = (el) =>
    typeof el.getAttribute === 'function' && String(el.getAttribute('data-size') ?? '').toLowerCase() === 'invisible';
  const matchAny = (selectors, predicate) => {
    for (const sel of selectors) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const node of nodes) {
        if (predicate(node)) return true;
      }
    }
    return false;
  };
  const domMarkers = [];
  for (const [token, selectors] of specs.interstitials) {
    if (matchAny(selectors, hasVisibleStyle)) domMarkers.push(token);
  }
  for (const [token, selectors] of specs.widgets) {
    if (matchAny(selectors, (el) => !isInvisibleAttr(el) && isVisible(el))) domMarkers.push(token);
  }
  const iframeSrcs = [];
  try {
    for (const iframe of document.querySelectorAll('iframe[src]')) {
      if (!isVisible(iframe)) continue;
      const src = (typeof iframe.src === 'string' && iframe.src) || (typeof iframe.getAttribute === 'function' ? iframe.getAttribute('src') : '');
      if (typeof src === 'string' && src) iframeSrcs.push(src);
    }
  } catch {
    // Ignore DOM query errors on restricted documents.
  }
  return { domMarkers, iframeSrcs };
}

export async function probeChallengeSignals(page, cachedResponse) {
  const currentUrl = page && typeof page.url === 'function' ? String(page.url() ?? '') : '';
  const currentKey = getOriginAndPathname(currentUrl);
  const cachedKey = cachedResponse ? getOriginAndPathname(cachedResponse.url) : null;
  const usable = cachedResponse && currentKey && cachedKey && currentKey === cachedKey ? cachedResponse : null;

  const httpStatus = usable?.status;
  const wafHeaders = (usable?.wafHeaders ?? []).filter((t) => ALLOWED_WAF_HEADER_SET.has(t)).slice(0, MAX_CHALLENGE_SIGNAL_ITEMS);
  const domMarkerSet = new Set();
  const frameSet = new Set();

  if (page && typeof page.evaluate === 'function') {
    try {
      const probed = await page.evaluate(probeDomInPage, DOM_MARKER_SPECS);
      for (const marker of Array.isArray(probed?.domMarkers) ? probed.domMarkers : []) {
        if (ALLOWED_DOM_MARKER_SET.has(marker)) domMarkerSet.add(marker);
      }
      for (const src of Array.isArray(probed?.iframeSrcs) ? probed.iframeSrcs : []) {
        const token = matchChallengeFrameUrl(src);
        if (token && ALLOWED_CHALLENGE_FRAME_SET.has(token)) frameSet.add(token);
      }
    } catch {
      // Safe fallback on execution context errors or minimal fake pages.
    }
  }

  if (page && typeof page.frames === 'function') {
    try {
      const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : null;
      for (const frame of Array.isArray(page.frames()) ? page.frames() : []) {
        if (!frame || frame === mainFrame || frame.parentFrame?.() === null) continue;
        const token = matchChallengeFrameUrl(typeof frame.url === 'function' ? frame.url() : '');
        if (!token || frameSet.has(token) || typeof frame.frameElement !== 'function') continue;
        let el = null;
        try {
          el = await frame.frameElement();
          if (!el) continue;
          const visible =
            typeof el.evaluate === 'function'
              ? Boolean(await el.evaluate(isElementVisibleInDom))
              : typeof el.boundingBox === 'function'
                ? Boolean(((b) => b && b.width > 0 && b.height > 0)(await el.boundingBox()))
                : false;
          if (visible && ALLOWED_CHALLENGE_FRAME_SET.has(token)) frameSet.add(token);
        } catch {
          // Ignore detached or cross-origin restricted frames.
        } finally {
          await el?.dispose?.().catch(() => undefined);
        }
      }
    } catch {
      // Safe fallback when frames() throws on closed/minimal pages.
    }
  }

  const challengeFrames = Array.from(frameSet).slice(0, MAX_CHALLENGE_SIGNAL_ITEMS);
  const domMarkers = Array.from(domMarkerSet).slice(0, MAX_CHALLENGE_SIGNAL_ITEMS);
  const signals = {};
  if (httpStatus !== undefined) signals.httpStatus = httpStatus;
  if (wafHeaders.length > 0) signals.wafHeaders = wafHeaders;
  if (challengeFrames.length > 0) signals.challengeFrames = challengeFrames;
  if (domMarkers.length > 0) signals.domMarkers = domMarkers;
  return Object.keys(signals).length > 0 ? signals : undefined;
}
