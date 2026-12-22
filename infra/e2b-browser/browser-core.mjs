import http from 'node:http';

export const DEFAULT_PROFILE_DIR = '/home/user/.bots-browser';
export const DEFAULT_MAX_TABS = 10;
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_NAV_TIMEOUT_MS = 30_000;
export const DEFAULT_ACT_TIMEOUT_MS = 15_000;
export const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
export const MAX_SNAPSHOT_BYTES = 64 * 1024;
export const SCREENSHOT_MAX_DIMENSION = 1280;
export const SCREENSHOT_JPEG_QUALITY = 75;
export const MAX_RPC_BODY_BYTES = 512 * 1024;

export function readJpegDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height };
  }
  let offset = 2;
  while (offset + 8 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2) break;
    // SOF0 / SOF1 / SOF2 markers carry frame height & width
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return { width, height };
    }
    offset += 2 + segmentLength;
  }
  return { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height };
}

const REF_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'option',
  'switch',
  'slider',
  'spinbutton',
  'heading',
  'img',
  'treeitem',
  'cell',
  'row',
  'listitem',
]);

const ARIA_LINE_RE = /^(\s*-\s+)([a-zA-Z][\w-]*)(?:\s+"((?:\\.|[^"\\])*)")?(.*)$/;

function annotateAriaSnapshot(rawSnapshot) {
  const refs = new Map();
  const seenCounts = new Map();
  let refSeq = 0;
  const annotatedLines = [];

  for (const line of rawSnapshot.split('\n')) {
    const match = ARIA_LINE_RE.exec(line);
    if (!match) {
      annotatedLines.push(line);
      continue;
    }
    const [, prefix, role, rawName, rest] = match;
    if (!REF_ROLES.has(role)) {
      annotatedLines.push(line);
      continue;
    }
    const name =
      rawName !== undefined
        ? rawName.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
        : undefined;
    const key = `${role}\0${name ?? ''}`;
    const nth = seenCounts.get(key) ?? 0;
    seenCounts.set(key, nth + 1);
    const refId = `e${++refSeq}`;
    refs.set(refId, { role, name, nth });

    const trailingColon = rest.endsWith(':') ? ':' : '';
    const bodyRest = trailingColon ? rest.slice(0, -1) : rest;
    const namePart = rawName !== undefined ? ` "${rawName}"` : '';
    annotatedLines.push(
      `${prefix}${role}${namePart}${bodyRest} [ref=${refId}]${trailingColon}`,
    );
  }

  let text = annotatedLines.join('\n');
  let truncated = false;
  if (Buffer.byteLength(text, 'utf8') > MAX_SNAPSHOT_BYTES) {
    text = Buffer.from(text, 'utf8')
      .subarray(0, MAX_SNAPSHOT_BYTES)
      .toString('utf8');
    truncated = true;
  }
  return { snapshot: text, refs, truncated };
}

export class BrowserDaemonError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BrowserDaemonError';
    this.code = code;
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

function normalizeThreadId(threadId) {
  return typeof threadId === 'string' && threadId.trim().length > 0
    ? threadId.trim()
    : 'default';
}

export function createBrowserDaemonHandler(options) {
  const profileDir = options.profileDir ?? DEFAULT_PROFILE_DIR;
  const maxTabs = options.maxTabs ?? DEFAULT_MAX_TABS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const launchPersistentContext = options.launchPersistentContext;
  const resizeJpeg = options.resizeJpeg;

  let context = null;
  let releasing = null;
  let idleTimer = null;
  let inFlight = 0;
  let tabSeq = 0;
  let queue = Promise.resolve();

  /** @type {Map<string, { tabId: string; page: any; claimedByThread: string | null; refs: Map<string, { role: string; name?: string; nth: number }> }>} */
  const tabs = new Map();
  /** @type {Map<string, string>} */
  const threadActiveTab = new Map();

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleClose() {
    clearIdleTimer();
    if (!context || idleTimeoutMs <= 0 || inFlight > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlight === 0 && context && !releasing) {
        void closeBrowserContext();
      }
    }, idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') {
      idleTimer.unref();
    }
  }

  function resetContextState() {
    context = null;
    tabs.clear();
    threadActiveTab.clear();
  }

  async function closeBrowserContext() {
    clearIdleTimer();
    if (releasing) {
      await releasing;
      return;
    }
    const target = context;
    if (!target) return;
    resetContextState();
    const releasePromise = (async () => {
      try {
        await target.close();
      } catch {
        // Ignore teardown errors when browser already exited.
      }
    })();
    releasing = releasePromise;
    try {
      await releasePromise;
    } finally {
      if (releasing === releasePromise) {
        releasing = null;
      }
    }
  }

  function registerPage(page, claimedByThread = null) {
    const tabId = `tab-${++tabSeq}`;
    const entry = {
      tabId,
      page,
      claimedByThread,
      refs: new Map(),
    };
    tabs.set(tabId, entry);
    if (typeof page.on === 'function') {
      page.on('close', () => {
        tabs.delete(tabId);
        for (const [tid, active] of threadActiveTab.entries()) {
          if (active === tabId) {
            threadActiveTab.delete(tid);
          }
        }
      });
    }
    return entry;
  }

  function pruneClosedTabs() {
    for (const [tabId, entry] of tabs.entries()) {
      if (typeof entry.page.isClosed === 'function' && entry.page.isClosed()) {
        tabs.delete(tabId);
        for (const [tid, active] of threadActiveTab.entries()) {
          if (active === tabId) {
            threadActiveTab.delete(tid);
          }
        }
      }
    }
  }

  async function ensureContext() {
    if (releasing) {
      await releasing;
    }
    if (context) {
      pruneClosedTabs();
      return context;
    }
    let launched;
    try {
      launched = await launchPersistentContext(profileDir, {
        headless: true,
        viewport: DEFAULT_VIEWPORT,
      });
    } catch (err) {
      throw new BrowserDaemonError(
        'BROWSER_UNAVAILABLE',
        `Failed to launch headless Chromium: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    context = launched;
    if (typeof launched.on === 'function') {
      launched.on('close', () => {
        if (context === launched) {
          resetContextState();
        }
      });
    }
    const existingPages = typeof launched.pages === 'function' ? launched.pages() : [];
    for (const page of existingPages) {
      if (!page.isClosed?.()) {
        registerPage(page, null);
      }
    }
    return launched;
  }

  async function openNewTab(threadId) {
    const ctx = await ensureContext();
    pruneClosedTabs();
    if (tabs.size >= maxTabs) {
      throw new BrowserDaemonError(
        'VALIDATION_ERROR',
        `Maximum of ${maxTabs} open browser tabs reached. Close an existing tab first.`,
      );
    }
    const page = await ctx.newPage();
    const entry = registerPage(page, threadId);
    threadActiveTab.set(threadId, entry.tabId);
    return entry;
  }

  async function resolveTab(args) {
    const threadId = normalizeThreadId(args?.threadId);
    await ensureContext();
    pruneClosedTabs();

    if (typeof args?.tabId === 'string' && args.tabId.length > 0) {
      const explicit = tabs.get(args.tabId);
      if (!explicit) {
        throw new BrowserDaemonError(
          'NOT_FOUND',
          `Browser tab "${args.tabId}" was not found.`,
        );
      }
      return { entry: explicit, threadId };
    }

    const activeId = threadActiveTab.get(threadId);
    if (activeId && tabs.has(activeId)) {
      return { entry: tabs.get(activeId), threadId };
    }

    // Reuse an unclaimed initial blank tab if available; otherwise allocate a new tab for this thread.
    for (const entry of tabs.values()) {
      if (entry.claimedByThread === null) {
        entry.claimedByThread = threadId;
        threadActiveTab.set(threadId, entry.tabId);
        return { entry, threadId };
      }
    }

    const created = await openNewTab(threadId);
    return { entry: created, threadId };
  }

  async function buildTabSummaries(activeTabId) {
    pruneClosedTabs();
    const summaries = [];
    for (const entry of tabs.values()) {
      let title = '';
      try {
        title = await entry.page.title();
      } catch {
        title = '';
      }
      summaries.push({
        tabId: entry.tabId,
        url: entry.page.url() || 'about:blank',
        title,
        active: entry.tabId === activeTabId,
      });
    }
    return summaries;
  }

  async function handleNavigate(args = {}) {
    const action = args.action ?? (args.url ? 'goto' : 'list_tabs');
    const threadId = normalizeThreadId(args.threadId);

    if ((action === 'goto' || action === 'new_tab') && args.url !== undefined) {
      assertHttpUrl(args.url);
    }
    if (action === 'goto' && !args.url) {
      throw new BrowserDaemonError(
        'VALIDATION_ERROR',
        'browser_navigate with action "goto" requires a valid http: or https: url.',
      );
    }

    if (action === 'new_tab') {
      const entry = await openNewTab(threadId);
      if (args.url) {
        await entry.page.goto(args.url, {
          waitUntil: 'domcontentloaded',
          timeout: DEFAULT_NAV_TIMEOUT_MS,
        });
        entry.refs.clear();
      }
      return {
        url: entry.page.url() || 'about:blank',
        title: (await entry.page.title().catch(() => '')) || '',
        activeTabId: entry.tabId,
        tabs: await buildTabSummaries(entry.tabId),
      };
    }

    if (action === 'switch_tab') {
      if (!args.tabId) {
        throw new BrowserDaemonError(
          'VALIDATION_ERROR',
          'browser_navigate with action "switch_tab" requires tabId.',
        );
      }
      const { entry } = await resolveTab({ tabId: args.tabId, threadId });
      entry.claimedByThread = entry.claimedByThread ?? threadId;
      threadActiveTab.set(threadId, entry.tabId);
      await entry.page.bringToFront?.().catch(() => undefined);
      return {
        url: entry.page.url() || 'about:blank',
        title: (await entry.page.title().catch(() => '')) || '',
        activeTabId: entry.tabId,
        tabs: await buildTabSummaries(entry.tabId),
      };
    }

    if (action === 'close_tab') {
      const { entry } = await resolveTab(args);
      await entry.page.close();
      tabs.delete(entry.tabId);
      for (const [tid, active] of threadActiveTab.entries()) {
        if (active === entry.tabId) {
          threadActiveTab.delete(tid);
        }
      }
      const fallback = tabs.values().next().value ?? null;
      if (fallback) {
        threadActiveTab.set(threadId, fallback.tabId);
      }
      return {
        url: fallback ? fallback.page.url() || 'about:blank' : '',
        title: fallback
          ? (await fallback.page.title().catch(() => '')) || ''
          : '',
        activeTabId: fallback ? fallback.tabId : '',
        tabs: await buildTabSummaries(fallback ? fallback.tabId : ''),
      };
    }

    const { entry } = await resolveTab(args);
    if (action === 'goto') {
      await entry.page.goto(args.url, {
        waitUntil: 'domcontentloaded',
        timeout: DEFAULT_NAV_TIMEOUT_MS,
      });
      entry.refs.clear();
    } else if (action === 'back') {
      await entry.page.goBack({
        waitUntil: 'domcontentloaded',
        timeout: DEFAULT_NAV_TIMEOUT_MS,
      });
      entry.refs.clear();
    } else if (action === 'forward') {
      await entry.page.goForward({
        waitUntil: 'domcontentloaded',
        timeout: DEFAULT_NAV_TIMEOUT_MS,
      });
      entry.refs.clear();
    } else if (action === 'reload') {
      await entry.page.reload({
        waitUntil: 'domcontentloaded',
        timeout: DEFAULT_NAV_TIMEOUT_MS,
      });
      entry.refs.clear();
    } else if (action !== 'list_tabs') {
      throw new BrowserDaemonError(
        'VALIDATION_ERROR',
        `Unsupported browser_navigate action "${String(action)}".`,
      );
    }

    return {
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      activeTabId: entry.tabId,
      tabs: await buildTabSummaries(entry.tabId),
    };
  }

  async function handleSnapshot(args = {}) {
    const { entry } = await resolveTab(args);
    const rawSnapshot = await entry.page.locator('body').ariaSnapshot();
    const { snapshot, refs, truncated } = annotateAriaSnapshot(
      typeof rawSnapshot === 'string' ? rawSnapshot : '',
    );
    entry.refs = refs;
    return {
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      activeTabId: entry.tabId,
      tabs: await buildTabSummaries(entry.tabId),
      snapshot,
      truncated,
    };
  }

  function resolveRefLocator(entry, ref) {
    if (!ref || typeof ref !== 'string') {
      throw new BrowserDaemonError(
        'VALIDATION_ERROR',
        'This browser_act action requires a valid "ref" from browser_snapshot.',
      );
    }
    const target = entry.refs.get(ref);
    if (!target) {
      throw new BrowserDaemonError(
        'NOT_FOUND',
        `Browser ref "${ref}" not found on active tab. Call browser_snapshot first to refresh refs.`,
      );
    }
    const locator =
      target.name !== undefined
        ? entry.page.getByRole(target.role, { name: target.name, exact: true })
        : entry.page.getByRole(target.role);
    return locator.nth(target.nth);
  }

  async function handleAct(args = {}) {
    const { entry } = await resolveTab(args);
    const action = args.action;
    const timeout = Math.min(
      typeof args.timeoutMs === 'number' && args.timeoutMs > 0
        ? args.timeoutMs
        : DEFAULT_ACT_TIMEOUT_MS,
      60_000,
    );

    switch (action) {
      case 'click': {
        await resolveRefLocator(entry, args.ref).click({ timeout });
        break;
      }
      case 'fill': {
        if (typeof args.text !== 'string') {
          throw new BrowserDaemonError(
            'VALIDATION_ERROR',
            'browser_act "fill" requires string "text".',
          );
        }
        await resolveRefLocator(entry, args.ref).fill(args.text, { timeout });
        break;
      }
      case 'type': {
        if (typeof args.text !== 'string') {
          throw new BrowserDaemonError(
            'VALIDATION_ERROR',
            'browser_act "type" requires string "text".',
          );
        }
        await resolveRefLocator(entry, args.ref).pressSequentially(args.text, {
          timeout,
        });
        break;
      }
      case 'press': {
        if (typeof args.key !== 'string' || args.key.length === 0) {
          throw new BrowserDaemonError(
            'VALIDATION_ERROR',
            'browser_act "press" requires non-empty "key".',
          );
        }
        if (args.ref) {
          await resolveRefLocator(entry, args.ref).press(args.key, { timeout });
        } else {
          await entry.page.keyboard.press(args.key);
        }
        break;
      }
      case 'select': {
        if (typeof args.value !== 'string') {
          throw new BrowserDaemonError(
            'VALIDATION_ERROR',
            'browser_act "select" requires string "value".',
          );
        }
        await resolveRefLocator(entry, args.ref).selectOption(args.value, {
          timeout,
        });
        break;
      }
      case 'hover': {
        await resolveRefLocator(entry, args.ref).hover({ timeout });
        break;
      }
      case 'scroll': {
        const direction = args.direction ?? 'down';
        const amount =
          typeof args.amount === 'number' && Number.isFinite(args.amount) && args.amount > 0
            ? args.amount
            : 500;
        const dx =
          direction === 'left' ? -amount : direction === 'right' ? amount : 0;
        const dy =
          direction === 'up' ? -amount : direction === 'down' ? amount : 0;
        await entry.page.mouse.wheel(dx, dy);
        break;
      }
      case 'wait': {
        const ms = Math.min(
          typeof args.timeoutMs === 'number' && args.timeoutMs > 0
            ? args.timeoutMs
            : 1000,
          30_000,
        );
        await new Promise((resolve) => setTimeout(resolve, ms));
        break;
      }
      default:
        throw new BrowserDaemonError(
          'VALIDATION_ERROR',
          `Unsupported browser_act action "${String(action)}".`,
        );
    }

    return {
      action,
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      activeTabId: entry.tabId,
    };
  }

  async function defaultResizeJpeg(buffer, maxDimension) {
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

  async function handleScreenshot(args = {}) {
    const { entry } = await resolveTab(args);
    const rawBuffer = await entry.page.screenshot({
      type: 'jpeg',
      quality: SCREENSHOT_JPEG_QUALITY,
      fullPage: Boolean(args.fullPage),
      timeout: DEFAULT_NAV_TIMEOUT_MS,
    });
    const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
    const resized = resizeJpeg
      ? await resizeJpeg(buf, SCREENSHOT_MAX_DIMENSION)
      : await defaultResizeJpeg(buf, SCREENSHOT_MAX_DIMENSION);
    return {
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      mimeType: 'image/jpeg',
      base64: resized.buffer.toString('base64'),
      width: resized.width,
      height: resized.height,
    };
  }

  function enqueue(fn) {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function handleRpc(request) {
    return enqueue(async () => {
      inFlight += 1;
      clearIdleTimer();
      try {
        const method = request?.method;
        const args = request?.args ?? {};
        let result;
        switch (method) {
          case 'browser_navigate':
            result = await handleNavigate(args);
            break;
          case 'browser_snapshot':
            result = await handleSnapshot(args);
            break;
          case 'browser_screenshot':
            result = await handleScreenshot(args);
            break;
          case 'browser_act':
            result = await handleAct(args);
            break;
          default:
            throw new BrowserDaemonError(
              'VALIDATION_ERROR',
              `Unsupported browser RPC method "${String(method)}".`,
            );
        }
        return { ok: true, result };
      } catch (err) {
        if (err instanceof BrowserDaemonError) {
          return { ok: false, error: { code: err.code, message: err.message } };
        }
        const message = err instanceof Error ? err.message : String(err);
        const code = /timeout/i.test(message) ? 'TIMEOUT' : 'EXECUTION_ERROR';
        return { ok: false, error: { code, message } };
      } finally {
        inFlight -= 1;
        scheduleIdleClose();
      }
    });
  }

  return {
    handleRpc,
    getHealth() {
      pruneClosedTabs();
      return {
        ok: true,
        profileDir,
        openTabs: tabs.size,
        running: context !== null && releasing === null,
      };
    },
    async dispose() {
      await enqueue(() => closeBrowserContext());
    },
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

export function createBrowserDaemonServer(handler) {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, handler.getHealth());
      return;
    }
    if (req.method !== 'POST' || req.url !== '/rpc') {
      sendJson(res, 404, {
        ok: false,
        error: { code: 'NOT_FOUND', message: 'Not found' },
      });
      return;
    }
    const chunks = [];
    let totalBytes = 0;
    let overflow = false;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_RPC_BODY_BYTES) {
        overflow = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overflow) {
        sendJson(res, 413, {
          ok: false,
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message: 'RPC request body exceeds limit.',
          },
        });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: 'Invalid JSON body.' },
        });
        return;
      }
      void handler.handleRpc(parsed).then(
        (rpcResult) => sendJson(res, 200, rpcResult),
        (err) =>
          sendJson(res, 500, {
            ok: false,
            error: {
              code: 'EXECUTION_ERROR',
              message: err instanceof Error ? err.message : String(err),
            },
          }),
      );
    });
  });
}
