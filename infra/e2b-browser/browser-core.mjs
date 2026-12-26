import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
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
  extractBlockedResponseReason,
  extractMainFrameResponseMeta,
  getOriginAndPathname,
  isEgressBlockedResponse,
  isMainFrameDocumentResponse,
  isMainFrameNavigationRequest,
  isProxyBlockError,
  MAX_RPC_BODY_BYTES,
  MAX_SNAPSHOT_BYTES,
  normalizeThreadId,
  performBrowserAction,
  probeChallengeSignals,
  readJpegDimensions,
  resetTabToBlank,
  SCREENSHOT_JPEG_QUALITY,
  SCREENSHOT_MAX_DIMENSION,
  truncateSnapshot,
} from './browser-helpers.mjs';
import {
  assertSafeNavigationUrl,
  checkBrowserEgressUrl,
  createEgressGuardProxy,
} from './egress-guard.mjs';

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

const PROBING_ACT_ACTIONS = new Set([
  'click',
  'fill',
  'type',
  'press',
  'select',
  'wait',
]);

export function createBrowserDaemonHandler(options) {
  const profileDir = options.profileDir ?? DEFAULT_PROFILE_DIR;
  const maxTabs = options.maxTabs ?? DEFAULT_MAX_TABS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const launchPersistentContext = options.launchPersistentContext;
  const createGuardProxy = options.createGuardProxy ?? createEgressGuardProxy;
  const guardProxyOptions = options.guardProxyOptions;
  const egressPolicy = guardProxyOptions?.policy ?? 'cloud_sandbox';
  const resizeJpeg = options.resizeJpeg;

  let context = null;
  let guardProxy = null;
  let launching = null;
  let releasing = null;
  let closeGeneration = 0;
  let idleTimer = null;
  let inFlight = 0;
  let liveViewActive = 0;
  let tabSeq = 0;
  let queue = Promise.resolve();

  /** @type {Map<string, { tabId: string; page: any; claimedByThread: string | null; lastMainFrameResponse: { status?: number; wafHeaders: string[]; url: string } | null }>} */
  const tabs = new Map();
  /** @type {Map<string, string>} */
  const threadActiveTab = new Map();
  /** @type {Map<string, string>} tabId -> liveSessionId */
  const takeoverLocks = new Map();
  /** @type {Set<{ stop: (reason?: string) => Promise<void> }>} */
  const activeLiveSessions = new Set();

  function acquireTakeoverLock(tabId, liveSessionId) {
    const owner = takeoverLocks.get(tabId);
    if (owner && owner !== liveSessionId) {
      throw new BrowserDaemonError(
        'BROWSER_TAKEOVER_ACTIVE',
        `Tab "${tabId}" is currently locked by another active takeover session.`,
      );
    }
    takeoverLocks.set(tabId, liveSessionId);
  }

  function releaseTakeoverLock(tabId, liveSessionId) {
    if (takeoverLocks.get(tabId) === liveSessionId) {
      takeoverLocks.delete(tabId);
      const entry = tabs.get(tabId);
      if (entry) {
        entry.lastMainFrameResponse = null;
      }
    }
  }

  function recordMainFrameResponse(entry, response) {
    const fallbackUrl =
      typeof entry.page.url === 'function' ? entry.page.url() || '' : '';
    const meta = extractMainFrameResponseMeta(response, fallbackUrl);
    if (meta) {
      entry.lastMainFrameResponse = meta;
    }
  }

  async function probeEntryChallengeSignals(entry) {
    if (entry.lastMainFrameResponse) {
      const currentKey = getOriginAndPathname(entry.page.url?.() || '');
      const cachedKey = getOriginAndPathname(entry.lastMainFrameResponse.url);
      if (!currentKey || !cachedKey || currentKey !== cachedKey) {
        entry.lastMainFrameResponse = null;
      }
    }
    return probeChallengeSignals(entry.page, entry.lastMainFrameResponse);
  }

  function assertTabNotTakenOver(tabId) {
    if (takeoverLocks.has(tabId)) {
      throw new BrowserDaemonError(
        'BROWSER_TAKEOVER_ACTIVE',
        `Tab "${tabId}" is currently under manual human takeover. Retry after takeover ends.`,
      );
    }
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleClose() {
    clearIdleTimer();
    if (!context || idleTimeoutMs <= 0 || inFlight > 0 || liveViewActive > 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (inFlight === 0 && liveViewActive === 0 && context && !releasing) {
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
    takeoverLocks.clear();
  }

  function removeTab(tabId) {
    tabs.delete(tabId);
    takeoverLocks.delete(tabId);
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
    const targetProxy = guardProxy;
    const inFlightLaunch = launching;
    const sessionsToStop = [...activeLiveSessions];
    if (!target && !targetProxy && !inFlightLaunch && sessionsToStop.length === 0) {
      resetContextState();
      return;
    }
    guardProxy = null;
    resetContextState();
    const releasePromise = (async () => {
      try {
        for (const session of sessionsToStop) {
          await session.stop('browser_closed').catch(() => undefined);
        }
        if (target) {
          await target.close().catch(() => undefined);
        }
        if (targetProxy) {
          await targetProxy.close().catch(() => undefined);
        }
        if (inFlightLaunch) {
          const launchedResult = await inFlightLaunch.catch(() => null);
          if (launchedResult?.ctx && launchedResult.ctx !== target) {
            await launchedResult.ctx.close().catch(() => undefined);
          }
          if (launchedResult?.proxy && launchedResult.proxy !== targetProxy) {
            await launchedResult.proxy.close().catch(() => undefined);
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
      lastMainFrameResponse: null,
    };
    tabs.set(tabId, entry);
    if (typeof page.on === 'function') {
      page.on('close', () => {
        removeTab(tabId);
      });
      page.on('response', (response) => {
        if (
          !isEgressBlockedResponse(response) &&
          isMainFrameDocumentResponse(page, response)
        ) {
          recordMainFrameResponse(entry, response);
        }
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
    const launchPromise = (async () => {
      let proxy;
      try {
        proxy = await createGuardProxy(guardProxyOptions);
      } catch (err) {
        throw new BrowserDaemonError(
          'BROWSER_UNAVAILABLE',
          `Failed to start SSRF egress guard proxy: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (closeGeneration !== launchGen || releasing) {
        await proxy.close().catch(() => undefined);
        throw new BrowserDaemonError(
          'EXECUTION_ERROR',
          'Browser was closed during launch.',
        );
      }
      let launchedCtx;
      try {
        launchedCtx = await launchPersistentContext(profileDir, {
          headless: true,
          viewport: DEFAULT_VIEWPORT,
          proxy: {
            server: proxy.url,
            bypass: '<-loopback>',
          },
        });
      } catch (err) {
        await proxy.close().catch(() => undefined);
        throw new BrowserDaemonError(
          'BROWSER_UNAVAILABLE',
          `Failed to launch headless Chromium: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return { ctx: launchedCtx, proxy };
    })();
    launching = launchPromise;
    let launchedResult;
    try {
      launchedResult = await launchPromise;
    } finally {
      if (launching === launchPromise) {
        launching = null;
      }
    }
    if (closeGeneration !== launchGen || releasing) {
      if (releasing) {
        await releasing;
      } else {
        await launchedResult.ctx.close().catch(() => undefined);
        await launchedResult.proxy.close().catch(() => undefined);
      }
      throw new BrowserDaemonError(
        'EXECUTION_ERROR',
        'Browser was closed during launch.',
      );
    }
    const launched = launchedResult.ctx;
    context = launched;
    guardProxy = launchedResult.proxy;
    if (typeof launched.on === 'function') {
      launched.on('close', () => {
        if (context === launched) {
          clearIdleTimer();
          resetContextState();
          const staleProxy = guardProxy;
          guardProxy = null;
          if (staleProxy) {
            const prevReleasing = releasing;
            const proxyRelease = (async () => {
              if (prevReleasing) {
                await prevReleasing.catch(() => undefined);
              }
              await staleProxy.close().catch(() => undefined);
            })();
            releasing = proxyRelease;
            void proxyRelease.finally(() => {
              if (releasing === proxyRelease) {
                releasing = null;
              }
            });
          }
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
      if (explicit.claimedByThread !== null && explicit.claimedByThread !== threadId) {
        throw new BrowserDaemonError(
          'NOT_FOUND',
          `Browser tab "${args.tabId}" is not accessible from this thread.`,
        );
      }
      explicit.claimedByThread = threadId;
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

  async function assertPostNavPageAllowed(page, hintUrl, sinceSeq = 0) {
    const currentUrl = page.url?.() || '';
    if (currentUrl.startsWith('http://') || currentUrl.startsWith('https://')) {
      const urlCheck = checkBrowserEgressUrl(currentUrl, egressPolicy);
      if (!urlCheck.allowed) {
        await resetTabToBlank(page);
        throw new BrowserDaemonError('NETWORK_BLOCKED', urlCheck.reason);
      }
      return;
    }
    if (currentUrl.startsWith('chrome-error://')) {
      const block =
        guardProxy?.consumeRecentBlock(hintUrl, { sinceSeq }) ??
        guardProxy?.consumeRecentBlock(undefined, { sinceSeq }) ??
        null;
      if (block) {
        await resetTabToBlank(page);
        throw new BrowserDaemonError('NETWORK_BLOCKED', block.reason);
      }
    }
  }

  async function runGuardedNavigation(page, hintUrl, navFn) {
    const blockSeq = guardProxy?.getBlockSeq?.() ?? 0;
    let failedNavUrl = '';
    const canListen =
      typeof page.on === 'function' && typeof page.off === 'function';
    const onRequestFailed = (req) => {
      if (!isMainFrameNavigationRequest(req, page)) return;
      const errorText =
        typeof req.failure === 'function' ? req.failure()?.errorText ?? '' : '';
      if (isProxyBlockError(errorText)) {
        failedNavUrl = typeof req.url === 'function' ? req.url() : '';
      }
    };
    if (canListen) {
      page.on('requestfailed', onRequestFailed);
    }

    let response;
    try {
      response = await navFn();
    } catch (err) {
      if (canListen) {
        page.off('requestfailed', onRequestFailed);
      }
      if (err instanceof BrowserDaemonError) {
        throw err;
      }
      if (isProxyBlockError(err) || failedNavUrl) {
        const block =
          (failedNavUrl
            ? guardProxy?.consumeRecentBlock(failedNavUrl, { sinceSeq: blockSeq })
            : null) ??
          guardProxy?.consumeRecentBlock(hintUrl, { sinceSeq: blockSeq }) ??
          guardProxy?.consumeRecentBlock(undefined, { sinceSeq: blockSeq }) ??
          null;
        if (block) {
          await resetTabToBlank(page, { waitForErrorCommit: true });
          throw new BrowserDaemonError('NETWORK_BLOCKED', block.reason);
        }
      }
      throw err;
    }

    if (canListen) {
      page.off('requestfailed', onRequestFailed);
    }

    if (isEgressBlockedResponse(response)) {
      const reason = await extractBlockedResponseReason(
        response,
        guardProxy,
        hintUrl,
        blockSeq,
      );
      await resetTabToBlank(page);
      throw new BrowserDaemonError('NETWORK_BLOCKED', reason);
    }
    await assertPostNavPageAllowed(page, hintUrl, blockSeq);
    return response;
  }

  async function handleNavigate(args = {}) {
    const action = args.action ?? (args.url ? 'goto' : 'list_tabs');
    const threadId = normalizeThreadId(args.threadId);

    if ((action === 'goto' || action === 'new_tab') && args.url !== undefined) {
      await assertSafeNavigationUrl(args.url, {
        lookup: guardProxyOptions?.lookup,
        policy: egressPolicy,
      });
    }
    if (action === 'goto' && !args.url) {
      throw new BrowserDaemonError(
        'VALIDATION_ERROR',
        'browser_navigate with action "goto" requires a valid http: or https: url.',
      );
    }

    if (action === 'new_tab') {
      const entry = await openNewTab(threadId);
      let challengeSignals;
      if (args.url) {
        const response = await runGuardedNavigation(entry.page, args.url, () =>
          entry.page.goto(args.url, {
            waitUntil: 'domcontentloaded',
            timeout: DEFAULT_NAV_TIMEOUT_MS,
          }),
        );
        recordMainFrameResponse(entry, response);
        challengeSignals = await probeEntryChallengeSignals(entry);
      }
      return {
        url: entry.page.url() || 'about:blank',
        title: (await entry.page.title().catch(() => '')) || '',
        activeTabId: entry.tabId,
        tabs: await buildTabSummaries(entry.tabId),
        ...(challengeSignals ? { challengeSignals } : {}),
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
      assertTabNotTakenOver(entry.tabId);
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
    if (action !== 'list_tabs') {
      assertTabNotTakenOver(entry.tabId);
    }
    if (action === 'goto') {
      const response = await runGuardedNavigation(entry.page, args.url, () =>
        entry.page.goto(args.url, {
          waitUntil: 'domcontentloaded',
          timeout: DEFAULT_NAV_TIMEOUT_MS,
        }),
      );
      recordMainFrameResponse(entry, response);
    } else if (action === 'back') {
      const response = await runGuardedNavigation(entry.page, entry.page.url(), () =>
        entry.page.goBack({
          waitUntil: 'domcontentloaded',
          timeout: DEFAULT_NAV_TIMEOUT_MS,
        }),
      );
      recordMainFrameResponse(entry, response);
    } else if (action === 'forward') {
      const response = await runGuardedNavigation(entry.page, entry.page.url(), () =>
        entry.page.goForward({
          waitUntil: 'domcontentloaded',
          timeout: DEFAULT_NAV_TIMEOUT_MS,
        }),
      );
      recordMainFrameResponse(entry, response);
    } else if (action === 'reload') {
      const response = await runGuardedNavigation(entry.page, entry.page.url(), () =>
        entry.page.reload({
          waitUntil: 'domcontentloaded',
          timeout: DEFAULT_NAV_TIMEOUT_MS,
        }),
      );
      recordMainFrameResponse(entry, response);
    } else if (action !== 'list_tabs') {
      throw new BrowserDaemonError(
        'VALIDATION_ERROR',
        `Unsupported browser_navigate action "${String(action)}".`,
      );
    }

    const challengeSignals =
      action !== 'list_tabs'
        ? await probeEntryChallengeSignals(entry)
        : undefined;

    return {
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      activeTabId: entry.tabId,
      tabs: await buildTabSummaries(entry.tabId),
      ...(challengeSignals ? { challengeSignals } : {}),
    };
  }

  async function handleSnapshot(args = {}) {
    const { entry } = await resolveTab(args);
    if (args.clearChallengeCache === true) {
      entry.lastMainFrameResponse = null;
    }
    const rawSnapshot = await entry.page.ariaSnapshot({
      mode: 'ai',
      timeout: DEFAULT_NAV_TIMEOUT_MS,
    });
    const { snapshot, truncated } = truncateSnapshot(rawSnapshot);
    const challengeSignals = await probeEntryChallengeSignals(entry);
    return {
      url: entry.page.url() || 'about:blank',
      title: (await entry.page.title().catch(() => '')) || '',
      activeTabId: entry.tabId,
      tabs: await buildTabSummaries(entry.tabId),
      snapshot,
      truncated,
      ...(challengeSignals ? { challengeSignals } : {}),
    };
  }

  async function handleAct(args = {}) {
    const { entry } = await resolveTab(args);
    assertTabNotTakenOver(entry.tabId);
    const timeout = Math.min(
      typeof args.timeoutMs === 'number' && args.timeoutMs > 0
        ? args.timeoutMs
        : DEFAULT_ACT_TIMEOUT_MS,
      60_000,
    );
    const page = entry.page;
    const blockSeq = guardProxy?.getBlockSeq?.() ?? 0;
    const canListen =
      typeof page.on === 'function' && typeof page.off === 'function';
    let activeNavRequests = 0;
    let pendingRedirect = false;
    let blockedNav = null;
    let notifyNavIdle = null;

    const maybeNotifyIdle = () => {
      if ((blockedNav || (activeNavRequests === 0 && !pendingRedirect)) && notifyNavIdle) {
        const fn = notifyNavIdle;
        notifyNavIdle = null;
        fn();
      }
    };

    const onRequest = (req) => {
      if (!isMainFrameNavigationRequest(req, page)) return;
      pendingRedirect = false;
      activeNavRequests += 1;
    };
    const onResponse = (res) => {
      const req = typeof res?.request === 'function' ? res.request() : null;
      if (!isMainFrameNavigationRequest(req, page)) return;
      if (isEgressBlockedResponse(res)) {
        blockedNav = {
          response: res,
          url: typeof res.url === 'function' ? res.url() : '',
        };
      }
      const status = typeof res?.status === 'function' ? res.status() : 200;
      activeNavRequests = Math.max(0, activeNavRequests - 1);
      pendingRedirect = !blockedNav && status >= 300 && status < 400;
      maybeNotifyIdle();
    };
    const onRequestFailed = (req) => {
      if (!isMainFrameNavigationRequest(req, page)) return;
      activeNavRequests = Math.max(0, activeNavRequests - 1);
      pendingRedirect = false;
      const errorText =
        typeof req.failure === 'function' ? req.failure()?.errorText ?? '' : '';
      if (isProxyBlockError(errorText)) {
        blockedNav = {
          failedUrl: typeof req.url === 'function' ? req.url() : '',
        };
      }
      maybeNotifyIdle();
    };

    if (canListen) {
      page.on('request', onRequest);
      page.on('response', onResponse);
      page.on('requestfailed', onRequestFailed);
    }

    const resolveBlockedNav = async () => {
      if (!blockedNav) return;
      if (blockedNav.response) {
        const reason = await extractBlockedResponseReason(
          blockedNav.response,
          guardProxy,
          blockedNav.url,
          blockSeq,
        );
        await resetTabToBlank(page);
        throw new BrowserDaemonError('NETWORK_BLOCKED', reason);
      }
      if (blockedNav.failedUrl) {
        const block =
          guardProxy?.consumeRecentBlock(blockedNav.failedUrl, {
            sinceSeq: blockSeq,
          }) ??
          guardProxy?.consumeRecentBlock(undefined, { sinceSeq: blockSeq }) ??
          null;
        if (block) {
          await resetTabToBlank(page, { waitForErrorCommit: true });
          throw new BrowserDaemonError('NETWORK_BLOCKED', block.reason);
        }
      }
    };

    let title = '';
    try {
      try {
        await performBrowserAction(page, args, timeout);
      } catch (err) {
        await resolveBlockedNav();
        if (isProxyBlockError(err)) {
          const block =
            guardProxy?.consumeRecentBlock(page.url?.(), {
              sinceSeq: blockSeq,
            }) ??
            guardProxy?.consumeRecentBlock(undefined, { sinceSeq: blockSeq }) ??
            null;
          if (block) {
            await resetTabToBlank(page);
            throw new BrowserDaemonError('NETWORK_BLOCKED', block.reason);
          }
        }
        throw err;
      }

      // Reading title crosses Chromium IPC, ensuring click-triggered main-frame navigation requests surface.
      title = (await page.title().catch(() => '')) || '';

      if (canListen && !blockedNav && (activeNavRequests > 0 || pendingRedirect)) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            notifyNavIdle = null;
            resolve();
          }, Math.min(timeout, 5_000));
          notifyNavIdle = () => {
            clearTimeout(timer);
            resolve();
          };
          maybeNotifyIdle();
        });
        title = (await page.title().catch(() => '')) || '';
      }

      await resolveBlockedNav();
      await assertPostNavPageAllowed(page, page.url?.(), blockSeq);
    } finally {
      if (canListen) {
        page.off('request', onRequest);
        page.off('response', onResponse);
        page.off('requestfailed', onRequestFailed);
      }
    }

    const challengeSignals = PROBING_ACT_ACTIONS.has(args.action)
      ? await probeEntryChallengeSignals(entry)
      : undefined;

    return {
      action: args.action,
      url: page.url() || 'about:blank',
      title,
      activeTabId: entry.tabId,
      ...(challengeSignals ? { challengeSignals } : {}),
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

  async function startLiveSession(startCmd, onEvent) {
    const liveSessionId = String(startCmd?.liveSessionId ?? '').trim();
    if (!liveSessionId) {
      throw new BrowserDaemonError(
        'VALIDATION_ERROR',
        'start command requires liveSessionId.',
      );
    }
    const mode = startCmd?.mode === 'takeover' ? 'takeover' : 'view';
    const quality =
      typeof startCmd?.quality === 'number' &&
      startCmd.quality >= 1 &&
      startCmd.quality <= 100
        ? Math.round(startCmd.quality)
        : 60;
    const maxWidth =
      typeof startCmd?.maxWidth === 'number' && startCmd.maxWidth > 0
        ? Math.round(startCmd.maxWidth)
        : SCREENSHOT_MAX_DIMENSION;
    const maxHeight =
      typeof startCmd?.maxHeight === 'number' && startCmd.maxHeight > 0
        ? Math.round(startCmd.maxHeight)
        : SCREENSHOT_MAX_DIMENSION;

    liveViewActive += 1;
    clearIdleTimer();

    let cdp = null;
    let seq = 0;
    let currentMode = mode;
    let stopPromise = null;
    let stopped = false;
    /** @type {Map<number, number>} */
    const pendingAckSessionIds = new Map();

    const safeEmit = (event) => {
      try {
        onEvent(event);
      } catch {
        // Ignore downstream emit errors; socket close triggers stop().
      }
    };

    const onPageClose = () => {
      void sessionHandle.stop('tab_closed');
    };

    let entry;
    let onScreencastFrame;

    const sessionHandle = {
      async sendCommand(cmd) {
        if (stopped || !cmd || typeof cmd !== 'object') return;
        if (cmd.type === 'ack' && typeof cmd.seq === 'number') {
          const cdpSessionId = pendingAckSessionIds.get(cmd.seq);
          if (cdpSessionId !== undefined && cdp) {
            pendingAckSessionIds.delete(cmd.seq);
            await cdp
              .send('Page.screencastFrameAck', { sessionId: cdpSessionId })
              .catch(() => undefined);
            safeEmit({ type: 'ack', seq: cmd.seq });
          }
          return;
        }
        if (cmd.type === 'set_mode' && (cmd.mode === 'view' || cmd.mode === 'takeover')) {
          if (cmd.mode === 'takeover' && entry) {
            try {
              acquireTakeoverLock(entry.tabId, liveSessionId);
            } catch (err) {
              safeEmit({
                type: 'error',
                fatal: false,
                code: err instanceof BrowserDaemonError ? err.code : 'BROWSER_TAKEOVER_ACTIVE',
                message: err instanceof Error ? err.message : String(err),
              });
              return;
            }
          } else if (cmd.mode === 'view' && entry) {
            releaseTakeoverLock(entry.tabId, liveSessionId);
          }
          currentMode = cmd.mode;
          safeEmit({ type: 'mode', mode: currentMode });
          return;
        }
        if (
          cmd.type === 'input_mouse' ||
          cmd.type === 'input_wheel' ||
          cmd.type === 'input_key' ||
          cmd.type === 'input_text'
        ) {
          if (currentMode !== 'takeover' || !cdp) {
            safeEmit({
              type: 'error',
              code: 'VALIDATION_ERROR',
              message: 'Input rejected: live session is in view mode.',
            });
            return;
          }
          const modifiers =
            typeof cmd.modifiers === 'number' && cmd.modifiers > 0
              ? { modifiers: cmd.modifiers }
              : {};
          if (cmd.type === 'input_mouse') {
            if (cmd.event === 'move') {
              await cdp.send('Input.dispatchMouseEvent', {
                type: 'mouseMoved',
                x: cmd.x,
                y: cmd.y,
                button: 'none',
                ...modifiers,
              });
            } else if (cmd.event === 'down') {
              await cdp.send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x: cmd.x,
                y: cmd.y,
                button: cmd.button ?? 'left',
                clickCount: cmd.clickCount ?? 1,
                ...modifiers,
              });
            } else if (cmd.event === 'up') {
              await cdp.send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x: cmd.x,
                y: cmd.y,
                button: cmd.button ?? 'left',
                clickCount: cmd.clickCount ?? 1,
                ...modifiers,
              });
            } else if (cmd.event === 'click') {
              const base = {
                x: cmd.x,
                y: cmd.y,
                button: cmd.button ?? 'left',
                clickCount: cmd.clickCount ?? 1,
                ...modifiers,
              };
              await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
              await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
            }
            return;
          }
          if (cmd.type === 'input_wheel') {
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x: cmd.x,
              y: cmd.y,
              deltaX: cmd.deltaX,
              deltaY: cmd.deltaY,
              ...modifiers,
            });
            return;
          }
          if (cmd.type === 'input_key') {
            await cdp.send('Input.dispatchKeyEvent', {
              type: cmd.event,
              key: cmd.key,
              ...(cmd.code ? { code: cmd.code } : {}),
              ...(cmd.text ? { text: cmd.text } : {}),
              ...modifiers,
            });
            return;
          }
          if (cmd.type === 'input_text') {
            await cdp.send('Input.insertText', { text: cmd.text });
          }
          return;
        }
        if (cmd.type === 'stop') {
          await sessionHandle.stop(
            typeof cmd.reason === 'string' ? cmd.reason : 'requested',
          );
        }
      },
      async stop(reason = 'stopped') {
        if (stopPromise) {
          await stopPromise;
          return;
        }
        stopped = true;
        stopPromise = (async () => {
          // Phase 1: detach CDP screencast, release takeover lock, and clear listeners before decrementing liveViewActive.
          pendingAckSessionIds.clear();
          if (entry) {
            releaseTakeoverLock(entry.tabId, liveSessionId);
          }
          if (entry?.page && typeof entry.page.off === 'function') {
            entry.page.off('close', onPageClose);
          }
          if (cdp) {
            if (onScreencastFrame && typeof cdp.off === 'function') {
              cdp.off('Page.screencastFrame', onScreencastFrame);
            }
            await cdp.send('Page.stopScreencast').catch(() => undefined);
            await cdp.detach?.().catch(() => undefined);
            cdp = null;
          }
          // Phase 2: release live-view hold and allow idle close if nothing else is active.
          activeLiveSessions.delete(sessionHandle);
          liveViewActive = Math.max(0, liveViewActive - 1);
          safeEmit({ type: 'stopped', reason });
          scheduleIdleClose();
        })();
        await stopPromise;
      },
    };

    try {
      const resolved = await resolveTab({
        threadId: startCmd.threadId,
        tabId: startCmd.tabId,
      });
      entry = resolved.entry;
      if (mode === 'takeover') {
        acquireTakeoverLock(entry.tabId, liveSessionId);
      }
      const ctx = context;
      if (!ctx || typeof ctx.newCDPSession !== 'function') {
        throw new BrowserDaemonError(
          'BROWSER_UNAVAILABLE',
          'Browser context does not support CDP sessions.',
        );
      }
      cdp = await ctx.newCDPSession(entry.page);

      onScreencastFrame = (params) => {
        if (stopped || !params || typeof params.data !== 'string') return;
        const frameSeq = seq++;
        const rawBuf = Buffer.from(params.data, 'base64');
        const dims = readJpegDimensions(rawBuf);
        const meta = params.metadata ?? {};
        if (typeof params.sessionId === 'number') {
          pendingAckSessionIds.set(frameSeq, params.sessionId);
        }
        void entry.page
          .title()
          .catch(() => '')
          .then((title) => {
            if (stopped) return;
            safeEmit({
              type: 'frame',
              meta: {
                seq: frameSeq,
                timestampMs:
                  typeof meta.timestamp === 'number'
                    ? meta.timestamp * 1000
                    : Date.now(),
                width: Math.max(1, dims.width || Math.round(meta.deviceWidth || 1)),
                height: Math.max(1, dims.height || Math.round(meta.deviceHeight || 1)),
                offsetTop: typeof meta.offsetTop === 'number' ? meta.offsetTop : 0,
                pageScaleFactor:
                  typeof meta.pageScaleFactor === 'number' && meta.pageScaleFactor > 0
                    ? meta.pageScaleFactor
                    : 1,
                deviceWidth:
                  typeof meta.deviceWidth === 'number' && meta.deviceWidth > 0
                    ? meta.deviceWidth
                    : DEFAULT_VIEWPORT.width,
                deviceHeight:
                  typeof meta.deviceHeight === 'number' && meta.deviceHeight > 0
                    ? meta.deviceHeight
                    : DEFAULT_VIEWPORT.height,
                url: entry.page.url() || 'about:blank',
                title: title || '',
                tabId: entry.tabId,
                mode: currentMode,
                jpegByteLength: rawBuf.byteLength,
              },
              dataBase64: params.data,
            });
          });
      };

      cdp.on('Page.screencastFrame', onScreencastFrame);
      if (typeof entry.page.on === 'function') {
        entry.page.on('close', onPageClose);
      }

      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality,
        maxWidth,
        maxHeight,
        everyNthFrame: 1,
      });

      activeLiveSessions.add(sessionHandle);
      const title = (await entry.page.title().catch(() => '')) || '';
      safeEmit({
        type: 'ready',
        liveSessionId,
        tabId: entry.tabId,
        url: entry.page.url() || 'about:blank',
        title,
        mode: currentMode,
      });

      return sessionHandle;
    } catch (err) {
      await sessionHandle.stop('start_failed');
      throw err;
    }
  }

  return {
    handleRpc,
    startLiveSession,
    getHealth() {
      pruneClosedTabs();
      return {
        ok: true,
        profileDir,
        openTabs: tabs.size,
        running: context !== null && releasing === null,
        liveViewActive,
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

const MAX_LIVE_JSONL_LINE_BYTES = 256 * 1024;

export function createBrowserDaemonServer(handler) {
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, handler.getHealth());
      return;
    }
    if (req.method === 'POST' && req.url === '/live') {
      let headersSent = false;
      let session = null;
      let closed = false;
      let buffer = '';
      const decoder = new StringDecoder('utf8');
      let chain = Promise.resolve();

      const writeEvent = (event) => {
        if (closed || res.writableEnded) return;
        if (!headersSent) {
          headersSent = true;
          res.writeHead(200, {
            'content-type': 'application/x-ndjson; charset=utf-8',
            'cache-control': 'no-cache',
          });
        }
        res.write(`${JSON.stringify(event)}\n`);
      };

      const cleanup = (reason) => {
        if (closed) return;
        closed = true;
        if (session) {
          void session.stop(reason).finally(() => {
            if (!res.writableEnded) res.end();
          });
          return;
        }
        if (!res.writableEnded) res.end();
      };

      const processLine = (line) => {
        if (!line.trim()) return;
        if (Buffer.byteLength(line, 'utf8') > MAX_LIVE_JSONL_LINE_BYTES) {
          writeEvent({
            type: 'error',
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Live JSONL command exceeds limit.',
            fatal: true,
          });
          cleanup('line_too_large');
          return;
        }
        chain = chain.then(async () => {
          if (closed) return;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            writeEvent({
              type: 'error',
              code: 'VALIDATION_ERROR',
              message: 'Invalid JSONL command.',
            });
            return;
          }
          if (!session) {
            if (parsed?.type !== 'start') {
              writeEvent({
                type: 'error',
                code: 'VALIDATION_ERROR',
                message: 'First live command must be type "start".',
                fatal: true,
              });
              cleanup('invalid_start');
              return;
            }
            try {
              session = await handler.startLiveSession(parsed, writeEvent);
            } catch (err) {
              const code =
                err instanceof BrowserDaemonError ? err.code : 'EXECUTION_ERROR';
              const message = err instanceof Error ? err.message : String(err);
              writeEvent({ type: 'error', code, message, fatal: true });
              cleanup('start_failed');
            }
            return;
          }
          await session.sendCommand(parsed);
          if (parsed?.type === 'stop') {
            cleanup(
              typeof parsed.reason === 'string' ? parsed.reason : 'requested',
            );
          }
        });
      };

      req.on('data', (chunk) => {
        if (closed) return;
        buffer += decoder.write(chunk);
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        if (Buffer.byteLength(buffer, 'utf8') > MAX_LIVE_JSONL_LINE_BYTES) {
          buffer = '';
          writeEvent({
            type: 'error',
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Live JSONL command exceeds limit.',
            fatal: true,
          });
          cleanup('line_too_large');
          return;
        }
        for (const line of lines) {
          processLine(line);
        }
      });

      req.on('end', () => {
        if (!closed) {
          buffer += decoder.end();
          if (buffer.trim()) {
            processLine(buffer);
            buffer = '';
          }
        }
        void chain.then(() => cleanup('stdin_closed'));
      });
      req.on('close', () => {
        if (!req.complete) {
          cleanup('client_disconnected');
        }
      });
      res.on('close', () => {
        cleanup('response_closed');
      });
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
