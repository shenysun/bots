import http from 'node:http';
import {
  assertHttpUrl,
  assertScreenshotPayloadBudget,
  BrowserDaemonError,
  DEFAULT_ACT_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_TABS,
  DEFAULT_NAV_TIMEOUT_MS,
  DEFAULT_PROFILE_DIR,
  DEFAULT_VIEWPORT,
  defaultResizeJpeg,
  EXECUTION_RESULT_MAX_BYTES,
  MAX_RPC_BODY_BYTES,
  MAX_SNAPSHOT_BYTES,
  normalizeThreadId,
  performBrowserAction,
  readJpegDimensions,
  SCREENSHOT_JPEG_QUALITY,
  SCREENSHOT_MAX_DIMENSION,
  truncateSnapshot,
} from './browser-helpers.mjs';

export {
  assertHttpUrl,
  assertScreenshotPayloadBudget,
  BrowserDaemonError,
  DEFAULT_ACT_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_TABS,
  DEFAULT_NAV_TIMEOUT_MS,
  DEFAULT_PROFILE_DIR,
  DEFAULT_VIEWPORT,
  EXECUTION_RESULT_MAX_BYTES,
  MAX_RPC_BODY_BYTES,
  MAX_SNAPSHOT_BYTES,
  readJpegDimensions,
  SCREENSHOT_JPEG_QUALITY,
  SCREENSHOT_MAX_DIMENSION,
};

export function createBrowserDaemonHandler(options) {
  const profileDir = options.profileDir ?? DEFAULT_PROFILE_DIR;
  const maxTabs = options.maxTabs ?? DEFAULT_MAX_TABS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const launchPersistentContext = options.launchPersistentContext;
  const resizeJpeg = options.resizeJpeg;

  let context = null;
  let launching = null;
  let releasing = null;
  let closeGeneration = 0;
  let idleTimer = null;
  let inFlight = 0;
  let tabSeq = 0;
  let queue = Promise.resolve();

  /** @type {Map<string, { tabId: string; page: any; claimedByThread: string | null }>} */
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

  function removeTab(tabId) {
    tabs.delete(tabId);
    for (const [tid, active] of threadActiveTab.entries()) {
      if (active === tabId) {
        threadActiveTab.delete(tid);
      }
    }
  }

  async function closeBrowserContext() {
    clearIdleTimer();
    if (releasing) {
      await releasing;
      return;
    }
    closeGeneration += 1;
    const target = context;
    const inFlightLaunch = launching;
    if (!target && !inFlightLaunch) {
      resetContextState();
      return;
    }
    resetContextState();
    const releasePromise = (async () => {
      try {
        if (target) {
          await target.close();
        }
        if (inFlightLaunch) {
          const launchedCtx = await inFlightLaunch.catch(() => null);
          if (launchedCtx && launchedCtx !== target) {
            await launchedCtx.close();
          }
        }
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
    };
    tabs.set(tabId, entry);
    if (typeof page.on === 'function') {
      page.on('close', () => {
        removeTab(tabId);
      });
    }
    return entry;
  }

  function pruneClosedTabs() {
    for (const [tabId, entry] of [...tabs.entries()]) {
      if (typeof entry.page.isClosed === 'function' && entry.page.isClosed()) {
        removeTab(tabId);
      }
    }
  }

  async function ensureContext() {
    while (releasing) {
      await releasing;
    }
    if (context) {
      pruneClosedTabs();
      return context;
    }
    const launchGen = closeGeneration;
    const launchPromise = Promise.resolve().then(() =>
      launchPersistentContext(profileDir, {
        headless: true,
        viewport: DEFAULT_VIEWPORT,
      }),
    );
    launching = launchPromise;
    let launched;
    try {
      launched = await launchPromise;
    } catch (err) {
      throw new BrowserDaemonError(
        'BROWSER_UNAVAILABLE',
        `Failed to launch headless Chromium: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (launching === launchPromise) {
        launching = null;
      }
    }
    if (closeGeneration !== launchGen || releasing) {
      if (releasing) {
        await releasing;
      }
      throw new BrowserDaemonError(
        'EXECUTION_ERROR',
        'Browser was closed during launch.',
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
    const existingPages =
      typeof launched.pages === 'function' ? launched.pages() : [];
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
      removeTab(entry.tabId);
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
    } else if (action === 'back') {
      await entry.page.goBack({
        waitUntil: 'domcontentloaded',
        timeout: DEFAULT_NAV_TIMEOUT_MS,
      });
    } else if (action === 'forward') {
      await entry.page.goForward({
        waitUntil: 'domcontentloaded',
        timeout: DEFAULT_NAV_TIMEOUT_MS,
      });
    } else if (action === 'reload') {
      await entry.page.reload({
        waitUntil: 'domcontentloaded',
        timeout: DEFAULT_NAV_TIMEOUT_MS,
      });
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
    const rawSnapshot = await entry.page.ariaSnapshot({
      mode: 'ai',
      timeout: DEFAULT_NAV_TIMEOUT_MS,
    });
    const { snapshot, truncated } = truncateSnapshot(rawSnapshot);
    return {
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      activeTabId: entry.tabId,
      tabs: await buildTabSummaries(entry.tabId),
      snapshot,
      truncated,
    };
  }

  async function handleAct(args = {}) {
    const { entry } = await resolveTab(args);
    const timeout = Math.min(
      typeof args.timeoutMs === 'number' && args.timeoutMs > 0
        ? args.timeoutMs
        : DEFAULT_ACT_TIMEOUT_MS,
      60_000,
    );
    await performBrowserAction(entry.page, args, timeout);
    return {
      action: args.action,
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      activeTabId: entry.tabId,
    };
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
      : await defaultResizeJpeg(context, buf, SCREENSHOT_MAX_DIMENSION);
    const base64 = resized.buffer.toString('base64');
    assertScreenshotPayloadBudget(base64);
    return {
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      mimeType: 'image/jpeg',
      base64,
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
      await closeBrowserContext();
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
