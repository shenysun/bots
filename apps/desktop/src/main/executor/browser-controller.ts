import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BrowserTabSummary } from '@bots/protocol';
import {
  assertDesktopBrowserHttpUrl,
  assertScreenshotPayloadBudget,
  BROWSER_SCREENSHOT_JPEG_QUALITY,
  createPlaywrightBrowserLauncher,
  DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
  DEFAULT_BROWSER_IDLE_TIMEOUT_MS,
  launchBrowserWithFallback,
  MAX_BROWSER_SNAPSHOT_BYTES,
  MAX_BROWSER_TABS,
  MAX_SCREENSHOT_WIDTH,
  normalizeBrowserError,
  parseJpegDimensions,
  performBrowserAction,
  type BrowserActArgs,
  type BrowserActResult,
  type BrowserContextLike,
  type BrowserLauncherLike,
  type BrowserNavigateArgs,
  type BrowserNavigateResult,
  type BrowserPageLike,
  type BrowserScreenshotArgs,
  type BrowserScreenshotResult,
  type BrowserSnapshotArgs,
  type BrowserSnapshotResult,
  type JpegResizer,
} from './browser-helpers.js';
import {
  assertAborted,
  DesktopToolError,
  truncateUtf8WithMarker,
} from './types.js';

export type {
  BrowserActArgs,
  BrowserActResult,
  BrowserContextLike,
  BrowserLaunchOptions,
  BrowserLauncherLike,
  BrowserLocatorLike,
  BrowserNavigateArgs,
  BrowserNavigateResult,
  BrowserPageLike,
  BrowserScreenshotArgs,
  BrowserScreenshotResult,
  BrowserSnapshotArgs,
  BrowserSnapshotResult,
  JpegResizer,
} from './browser-helpers.js';

export interface BrowserControllerOptions {
  readonly profileDir?: string;
  readonly launcher?: BrowserLauncherLike;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly idleTimeoutMs?: number;
  readonly resizeJpeg?: JpegResizer;
}

const DEFAULT_THREAD_KEY = '__default__';

interface TabEntry {
  readonly tabId: string;
  readonly page: BrowserPageLike;
  claimedByThread: string | null;
}

export class BrowserController {
  private readonly profileDir: string;
  private readonly launcher: BrowserLauncherLike;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly idleTimeoutMs: number;
  private readonly resizeJpeg?: JpegResizer;

  private context: BrowserContextLike | null = null;
  private launching: Promise<BrowserContextLike> | null = null;
  private releasing: Promise<void> | null = null;
  private closeGeneration = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private queueTail: Promise<void> = Promise.resolve();
  private activeOperations = 0;

  private readonly tabs = new Map<string, TabEntry>();
  private readonly threadTabs = new Map<string, string>();
  private activeTabId: string | null = null;
  private nextTabSeq = 1;

  constructor(options: BrowserControllerOptions = {}) {
    this.profileDir =
      options.profileDir ?? join(homedir(), '.bots', 'browser-profile');
    this.launcher = options.launcher ?? createPlaywrightBrowserLauncher();
    this.env = options.env ?? process.env;
    this.idleTimeoutMs =
      options.idleTimeoutMs ?? DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
    this.resizeJpeg = options.resizeJpeg;
  }

  isRunning(): boolean {
    return this.context !== null && this.releasing === null;
  }

  async navigate(
    args: BrowserNavigateArgs,
    signal?: AbortSignal,
  ): Promise<BrowserNavigateResult> {
    return this.enqueue(async () => {
      assertAborted(signal);
      const action = args.action ?? (args.url ? 'goto' : 'list_tabs');

      // Validate URL before launching browser so bad schemes fail fast.
      const validatedUrl =
        args.url !== undefined ? assertDesktopBrowserHttpUrl(args.url) : undefined;
      if (action === 'goto' && !validatedUrl) {
        throw new DesktopToolError(
          'VALIDATION_ERROR',
          'browser_navigate with action "goto" requires a valid http:// or https:// url.',
        );
      }

      const context = await this.ensureContext(signal);
      const threadKey = args.threadId ?? DEFAULT_THREAD_KEY;

      if (action === 'list_tabs') {
        const entry = await this.resolveOrCreateTab(context, threadKey, args.tabId);
        return this.buildNavigateResult(entry);
      }

      if (action === 'new_tab') {
        const entry = await this.createTab(context, threadKey);
        if (validatedUrl) {
          await this.runPageNav('new_tab', signal, () =>
            entry.page.goto(validatedUrl, {
              waitUntil: 'domcontentloaded',
              timeout: DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
              signal,
            }),
          );
        }
        return this.buildNavigateResult(entry);
      }

      if (action === 'switch_tab') {
        if (!args.tabId) {
          throw new DesktopToolError(
            'VALIDATION_ERROR',
            'browser_navigate with action "switch_tab" requires tabId.',
          );
        }
        const entry = this.requireTab(args.tabId);
        this.activeTabId = entry.tabId;
        this.threadTabs.set(threadKey, entry.tabId);
        await entry.page.bringToFront();
        return this.buildNavigateResult(entry);
      }

      if (action === 'close_tab') {
        const target = args.tabId
          ? this.requireTab(args.tabId)
          : await this.resolveOrCreateTab(context, threadKey, undefined);
        await target.page.close();
        this.removeTab(target.tabId);
        this.pruneClosedTabs();
        const nextActive =
          this.tabs.values().next().value ?? (await this.createTab(context, threadKey));
        this.activeTabId = nextActive.tabId;
        return this.buildNavigateResult(nextActive);
      }

      const entry = await this.resolveOrCreateTab(context, threadKey, args.tabId);
      const navOpts = { timeout: DEFAULT_BROWSER_ACTION_TIMEOUT_MS, signal };
      await this.runPageNav(action, signal, () => {
        switch (action) {
          case 'goto':
            return entry.page.goto(validatedUrl!, {
              waitUntil: 'domcontentloaded',
              ...navOpts,
            });
          case 'back':
            return entry.page.goBack(navOpts);
          case 'forward':
            return entry.page.goForward(navOpts);
          case 'reload':
            return entry.page.reload(navOpts);
        }
      });

      return this.buildNavigateResult(entry);
    }, signal);
  }

  private async runPageNav(
    action: string,
    signal: AbortSignal | undefined,
    op: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await op();
    } catch (err) {
      assertAborted(signal);
      throw normalizeBrowserError(err, `Browser navigation "${action}" failed.`);
    }
  }

  async snapshot(
    args: BrowserSnapshotArgs,
    signal?: AbortSignal,
  ): Promise<BrowserSnapshotResult> {
    return this.enqueue(async () => {
      assertAborted(signal);
      const context = await this.ensureContext(signal);
      const threadKey = args.threadId ?? DEFAULT_THREAD_KEY;
      const entry = await this.resolveOrCreateTab(context, threadKey, args.tabId);

      try {
        const rawSnapshot = await entry.page.ariaSnapshot({
          mode: 'ai',
          timeout: DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
          signal,
        });
        const { text: snapshot, truncated } = truncateUtf8WithMarker(
          rawSnapshot,
          MAX_BROWSER_SNAPSHOT_BYTES,
        );
        const nav = await this.buildNavigateResult(entry);
        return {
          ...nav,
          snapshot,
          truncated,
        };
      } catch (err) {
        assertAborted(signal);
        throw normalizeBrowserError(err, 'Failed to capture browser snapshot.');
      }
    }, signal);
  }

  async screenshot(
    args: BrowserScreenshotArgs,
    signal?: AbortSignal,
  ): Promise<BrowserScreenshotResult> {
    return this.enqueue(async () => {
      assertAborted(signal);
      const context = await this.ensureContext(signal);
      const threadKey = args.threadId ?? DEFAULT_THREAD_KEY;
      const entry = await this.resolveOrCreateTab(context, threadKey, args.tabId);

      try {
        const rawBuffer = await entry.page.screenshot({
          type: 'jpeg',
          quality: BROWSER_SCREENSHOT_JPEG_QUALITY,
          fullPage: args.fullPage ?? false,
          timeout: DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
          signal,
        });

        let finalBuffer = rawBuffer;
        let { width, height } = parseJpegDimensions(rawBuffer);
        if (this.resizeJpeg) {
          const resized = this.resizeJpeg(
            rawBuffer,
            MAX_SCREENSHOT_WIDTH,
            BROWSER_SCREENSHOT_JPEG_QUALITY,
          );
          finalBuffer = resized.buffer;
          width = resized.width;
          height = resized.height;
        }

        const base64 = finalBuffer.toString('base64');
        assertScreenshotPayloadBudget(base64);

        return {
          url: entry.page.url(),
          title: await entry.page.title(),
          mimeType: 'image/jpeg',
          base64,
          width,
          height,
        };
      } catch (err) {
        assertAborted(signal);
        throw normalizeBrowserError(err, 'Failed to capture browser screenshot.');
      }
    }, signal);
  }

  async act(
    args: BrowserActArgs,
    signal?: AbortSignal,
  ): Promise<BrowserActResult> {
    return this.enqueue(async () => {
      assertAborted(signal);
      const context = await this.ensureContext(signal);
      const threadKey = args.threadId ?? DEFAULT_THREAD_KEY;
      const entry = await this.resolveOrCreateTab(context, threadKey, args.tabId);
      const timeout = args.timeoutMs ?? DEFAULT_BROWSER_ACTION_TIMEOUT_MS;

      try {
        await performBrowserAction(entry.page, args, timeout, signal);
      } catch (err) {
        assertAborted(signal);
        throw normalizeBrowserError(err, `Browser action "${args.action}" failed.`);
      }

      return {
        action: args.action,
        url: entry.page.url(),
        title: await entry.page.title(),
        activeTabId: entry.tabId,
      };
    }, signal);
  }

  close(): Promise<void> {
    if (this.releasing) {
      return this.releasing;
    }
    this.closeGeneration += 1;
    this.clearIdleTimer();
    const ctx = this.context;
    const inFlightLaunch = this.launching;
    if (!ctx && !inFlightLaunch) {
      this.resetTabState();
      return Promise.resolve();
    }
    this.context = null;
    this.resetTabState();

    let releasePromise: Promise<void> | null = null;
    releasePromise = (async () => {
      try {
        if (ctx) {
          await ctx.close();
        }
        if (inFlightLaunch) {
          const launchedCtx = await inFlightLaunch.catch(() => null);
          if (launchedCtx && launchedCtx !== ctx) {
            await launchedCtx.close();
          }
        }
      } catch {
        // Ignore teardown errors from an already-exited browser process.
      } finally {
        if (this.releasing === releasePromise) {
          this.releasing = null;
        }
      }
    })();
    this.releasing = releasePromise;
    return releasePromise;
  }

  private async enqueue<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    assertAborted(signal);
    const prev = this.queueTail;
    let releaseQueue!: () => void;
    this.queueTail = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });

    await prev;
    this.activeOperations += 1;
    this.clearIdleTimer();
    try {
      assertAborted(signal);
      return await operation();
    } finally {
      this.activeOperations -= 1;
      if (this.activeOperations === 0 && this.context && !this.releasing) {
        this.scheduleIdleClose();
      }
      releaseQueue();
    }
  }

  private async ensureContext(signal?: AbortSignal): Promise<BrowserContextLike> {
    while (this.releasing) {
      await this.releasing;
    }
    assertAborted(signal);

    if (this.context) {
      this.pruneClosedTabs();
      return this.context;
    }

    const launchGen = this.closeGeneration;
    await mkdir(this.profileDir, { recursive: true });
    await this.assertNotClosedDuringLaunch(launchGen);
    assertAborted(signal);

    const launchPromise = launchBrowserWithFallback(
      this.launcher,
      this.profileDir,
      this.env,
    );
    this.launching = launchPromise;
    let ctx: BrowserContextLike;
    try {
      ctx = await launchPromise;
    } finally {
      if (this.launching === launchPromise) {
        this.launching = null;
      }
    }

    // If close() was called while launch was in flight, close() owns closing ctx.
    await this.assertNotClosedDuringLaunch(launchGen);
    if (signal?.aborted) {
      await ctx.close().catch(() => undefined);
      assertAborted(signal);
    }

    this.context = ctx;
    this.resetTabState();

    for (const existingPage of ctx.pages()) {
      if (!existingPage.isClosed()) {
        this.registerPage(existingPage, null);
      }
    }

    ctx.on('close', () => {
      if (this.context === ctx) {
        this.context = null;
        this.clearIdleTimer();
        this.resetTabState();
      }
    });

    return ctx;
  }

  private async assertNotClosedDuringLaunch(launchGen: number): Promise<void> {
    if (this.closeGeneration !== launchGen || this.releasing) {
      if (this.releasing) {
        await this.releasing;
      }
      throw new DesktopToolError(
        'EXECUTION_ERROR',
        'Browser was closed during launch.',
      );
    }
  }

  private registerPage(
    page: BrowserPageLike,
    claimedByThread: string | null,
  ): TabEntry {
    const tabId = `tab-${this.nextTabSeq++}`;
    const entry: TabEntry = { tabId, page, claimedByThread };
    this.tabs.set(tabId, entry);
    this.activeTabId = tabId;
    if (claimedByThread) {
      this.threadTabs.set(claimedByThread, tabId);
    }
    page.on('close', () => {
      this.removeTab(tabId);
    });
    return entry;
  }

  private async createTab(
    context: BrowserContextLike,
    threadKey: string,
  ): Promise<TabEntry> {
    this.pruneClosedTabs();
    if (this.tabs.size >= MAX_BROWSER_TABS) {
      throw new DesktopToolError(
        'VALIDATION_ERROR',
        `Maximum open browser tabs (${MAX_BROWSER_TABS}) reached. Close an existing tab before opening a new one.`,
      );
    }
    const page = await context.newPage();
    return this.registerPage(page, threadKey);
  }

  private async resolveOrCreateTab(
    context: BrowserContextLike,
    threadKey: string,
    explicitTabId: string | undefined,
  ): Promise<TabEntry> {
    this.pruneClosedTabs();

    if (explicitTabId) {
      const entry = this.requireTab(explicitTabId);
      this.activeTabId = entry.tabId;
      return entry;
    }

    const existingId = this.threadTabs.get(threadKey);
    if (existingId) {
      const existing = this.tabs.get(existingId);
      if (existing && !existing.page.isClosed()) {
        this.activeTabId = existing.tabId;
        return existing;
      }
      this.threadTabs.delete(threadKey);
    }

    // Claim an unclaimed initial tab (e.g. first blank page opened with context).
    for (const entry of this.tabs.values()) {
      if (entry.claimedByThread === null && !entry.page.isClosed()) {
        entry.claimedByThread = threadKey;
        this.threadTabs.set(threadKey, entry.tabId);
        this.activeTabId = entry.tabId;
        return entry;
      }
    }

    return this.createTab(context, threadKey);
  }

  private requireTab(tabId: string): TabEntry {
    this.pruneClosedTabs();
    const entry = this.tabs.get(tabId);
    if (!entry || entry.page.isClosed()) {
      throw new DesktopToolError('NOT_FOUND', `Browser tab "${tabId}" not found.`);
    }
    return entry;
  }

  private removeTab(tabId: string): void {
    this.tabs.delete(tabId);
    for (const [threadKey, mappedId] of this.threadTabs.entries()) {
      if (mappedId === tabId) {
        this.threadTabs.delete(threadKey);
      }
    }
    if (this.activeTabId === tabId) {
      const firstRemaining = this.tabs.keys().next().value;
      this.activeTabId = firstRemaining ?? null;
    }
  }

  private pruneClosedTabs(): void {
    for (const [tabId, entry] of [...this.tabs.entries()]) {
      if (entry.page.isClosed()) {
        this.removeTab(tabId);
      }
    }
  }

  private resetTabState(): void {
    this.tabs.clear();
    this.threadTabs.clear();
    this.activeTabId = null;
  }

  private async buildNavigateResult(
    activeEntry: TabEntry,
  ): Promise<BrowserNavigateResult> {
    this.pruneClosedTabs();
    this.activeTabId = activeEntry.tabId;
    const tabs: BrowserTabSummary[] = [];
    for (const entry of this.tabs.values()) {
      if (entry.page.isClosed()) continue;
      tabs.push({
        tabId: entry.tabId,
        url: entry.page.url(),
        title: await entry.page.title(),
        active: entry.tabId === activeEntry.tabId,
      });
    }
    return {
      url: activeEntry.page.url(),
      title: await activeEntry.page.title(),
      activeTabId: activeEntry.tabId,
      tabs,
    };
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeOperations === 0) {
        void this.close();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
