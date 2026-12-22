import { describe, expect, it, vi } from 'vitest';
import {
  BrowserController,
  type BrowserContextLike,
  type BrowserLaunchOptions,
  type BrowserLauncherLike,
  type BrowserLocatorLike,
  type BrowserPageLike,
} from '../src/main/executor/browser-controller.js';
import { createDesktopToolCallHandler } from '../src/main/executor/index.js';
import { DesktopToolError } from '../src/main/executor/types.js';

interface FakePageOptions {
  url?: string;
  title?: string;
  ariaSnapshot?: string;
  jpegBuffer?: Buffer;
}

function createMinimalJpeg(width: number, height: number): Buffer {
  // Minimal valid JPEG SOI + SOF0 segment carrying width & height
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0, // SOF0
    0x00,
    0x11, // length = 17
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03, // components
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
}

class FakePage implements BrowserPageLike {
  private currentUrl: string;
  private currentTitle: string;
  private closed = false;
  private readonly closeListeners = new Set<() => void>();
  ariaSnapshotText: string;
  jpegBuffer: Buffer;
  readonly actions: string[] = [];
  readonly history: string[] = [];
  private historyIndex = 0;

  constructor(options: FakePageOptions = {}) {
    this.currentUrl = options.url ?? 'about:blank';
    this.currentTitle = options.title ?? '';
    this.ariaSnapshotText =
      options.ariaSnapshot ?? '- heading "Example" [level=1] [ref=e1]';
    this.jpegBuffer = options.jpegBuffer ?? createMinimalJpeg(1280, 800);
    this.history.push(this.currentUrl);
  }

  url(): string {
    return this.currentUrl;
  }

  async title(): Promise<string> {
    return this.currentTitle;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async goto(url: string): Promise<unknown> {
    this.actions.push(`goto:${url}`);
    this.currentUrl = url;
    this.currentTitle = `Title of ${url}`;
    this.history.splice(this.historyIndex + 1);
    this.history.push(url);
    this.historyIndex = this.history.length - 1;
    return null;
  }

  async goBack(): Promise<unknown> {
    this.actions.push('back');
    if (this.historyIndex > 0) {
      this.historyIndex -= 1;
      this.currentUrl = this.history[this.historyIndex] ?? this.currentUrl;
      this.currentTitle = `Title of ${this.currentUrl}`;
    }
    return null;
  }

  async goForward(): Promise<unknown> {
    this.actions.push('forward');
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex += 1;
      this.currentUrl = this.history[this.historyIndex] ?? this.currentUrl;
      this.currentTitle = `Title of ${this.currentUrl}`;
    }
    return null;
  }

  async reload(): Promise<unknown> {
    this.actions.push('reload');
    return null;
  }

  async bringToFront(): Promise<void> {
    this.actions.push('bringToFront');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) {
      listener();
    }
  }

  on(event: 'close', listener: () => void): void {
    if (event === 'close') {
      this.closeListeners.add(listener);
    }
  }

  async ariaSnapshot(): Promise<string> {
    this.actions.push('ariaSnapshot');
    return this.ariaSnapshotText;
  }

  async screenshot(options?: {
    type?: 'jpeg' | 'png';
    quality?: number;
    fullPage?: boolean;
  }): Promise<Buffer> {
    this.actions.push(
      `screenshot:${options?.type ?? 'png'}:${options?.quality ?? ''}:${options?.fullPage ? 'full' : 'view'}`,
    );
    return this.jpegBuffer;
  }

  getByRef(ref: string): BrowserLocatorLike {
    const actions = this.actions;
    return {
      click: async () => {
        actions.push(`click:${ref}`);
      },
      fill: async (value: string) => {
        actions.push(`fill:${ref}:${value}`);
      },
      pressSequentially: async (text: string) => {
        actions.push(`type:${ref}:${text}`);
      },
      press: async (key: string) => {
        actions.push(`press:${ref}:${key}`);
      },
      selectOption: async (value: string) => {
        actions.push(`select:${ref}:${value}`);
        return [value];
      },
      hover: async () => {
        actions.push(`hover:${ref}`);
      },
      waitFor: async () => {
        actions.push(`waitFor:${ref}`);
      },
    };
  }

  keyboard = {
    press: async (key: string) => {
      this.actions.push(`keyboard.press:${key}`);
    },
    type: async (text: string) => {
      this.actions.push(`keyboard.type:${text}`);
    },
  };

  mouse = {
    wheel: async (deltaX: number, deltaY: number) => {
      this.actions.push(`mouse.wheel:${deltaX},${deltaY}`);
    },
  };
}

class FakeContext implements BrowserContextLike {
  readonly openPages: FakePage[] = [];
  private readonly closeListeners = new Set<() => void>();
  closed = false;
  closeHandler?: () => Promise<void>;

  constructor(initialPages = 1) {
    for (let i = 0; i < initialPages; i += 1) {
      this.openPages.push(new FakePage());
    }
  }

  pages(): BrowserPageLike[] {
    return this.openPages.filter((page) => !page.isClosed());
  }

  async newPage(): Promise<BrowserPageLike> {
    const page = new FakePage();
    this.openPages.push(page);
    return page;
  }

  on(event: 'close', listener: () => void): void {
    if (event === 'close') {
      this.closeListeners.add(listener);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.closeHandler) {
      await this.closeHandler();
    }
    this.closed = true;
    for (const page of this.openPages) {
      await page.close();
    }
    for (const listener of [...this.closeListeners]) {
      listener();
    }
  }

  simulateManualClose(): void {
    this.closed = true;
    for (const page of this.openPages) {
      void page.close();
    }
    for (const listener of [...this.closeListeners]) {
      listener();
    }
  }
}

describe('BrowserController', () => {
  it('probes chrome -> msedge -> BOTS_BROWSER_EXECUTABLE_PATH and launches persistent headed context', async () => {
    const calls: Array<{ profileDir: string; options: BrowserLaunchOptions }> = [];
    const context = new FakeContext();

    const launcher: BrowserLauncherLike = {
      launchPersistentContext: vi.fn(async (profileDir, options) => {
        calls.push({ profileDir, options });
        if (options.channel === 'chrome') {
          throw new Error('Chrome not installed');
        }
        return context;
      }),
    };

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher,
      env: {},
    });

    expect(controller.isRunning()).toBe(false);

    const res = await controller.navigate({
      url: 'https://example.com',
      threadId: 'thread-1',
    });

    expect(controller.isRunning()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      profileDir: '/tmp/test-browser-profile',
      options: { headless: false, channel: 'chrome' },
    });
    expect(calls[1]).toMatchObject({
      profileDir: '/tmp/test-browser-profile',
      options: { headless: false, channel: 'msedge' },
    });
    expect(res.url).toBe('https://example.com/');

    await controller.close();
  });

  it('falls back to BOTS_BROWSER_EXECUTABLE_PATH when chrome and msedge fail', async () => {
    const calls: BrowserLaunchOptions[] = [];
    const context = new FakeContext();

    const launcher: BrowserLauncherLike = {
      launchPersistentContext: vi.fn(async (_profileDir, options) => {
        calls.push(options);
        if (options.channel) {
          throw new Error(`${options.channel} missing`);
        }
        return context;
      }),
    };

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher,
      env: { BOTS_BROWSER_EXECUTABLE_PATH: '/opt/chromium/chrome' },
    });

    await controller.navigate({ action: 'list_tabs', threadId: 'thread-1' });

    expect(calls.map((c) => c.channel ?? c.executablePath)).toEqual([
      'chrome',
      'msedge',
      '/opt/chromium/chrome',
    ]);
    await controller.close();
  });

  it('throws BROWSER_UNAVAILABLE with actionable message when no browser can be launched', async () => {
    const launcher: BrowserLauncherLike = {
      launchPersistentContext: vi.fn(async () => {
        throw new Error('Executable not found');
      }),
    };

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher,
      env: {},
    });

    await expect(
      controller.navigate({ url: 'https://example.com' }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DesktopToolError &&
        err.code === 'BROWSER_UNAVAILABLE' &&
        /Chrome|Edge|BOTS_BROWSER_EXECUTABLE_PATH/i.test(err.message),
    );
  });

  it('enforces http/https URL scheme guard (allowing localhost/LAN, blocking dangerous schemes without launching)', async () => {
    const context = new FakeContext();
    const launchSpy = vi.fn(async () => context);
    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: launchSpy },
    });

    for (const blocked of [
      'file:///etc/passwd',
      'chrome://settings',
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'not-a-valid-url',
    ]) {
      await expect(controller.navigate({ url: blocked })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof DesktopToolError && err.code === 'VALIDATION_ERROR',
      );
    }
    expect(launchSpy).not.toHaveBeenCalled();

    const local = await controller.navigate({ url: 'http://localhost:3000/app' });
    expect(local.url).toBe('http://localhost:3000/app');
    const lan = await controller.navigate({ url: 'http://192.168.1.10:8080/' });
    expect(lan.url).toBe('http://192.168.1.10:8080/');
    await controller.close();
  });

  it('supports back, forward, reload, list_tabs, new_tab, switch_tab, and close_tab', async () => {
    const context = new FakeContext();
    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: vi.fn(async () => context) },
    });

    const first = await controller.navigate({
      url: 'https://a.example.com',
      threadId: 'thread-1',
    });
    await controller.navigate({
      url: 'https://b.example.com',
      threadId: 'thread-1',
    });
    const back = await controller.navigate({
      action: 'back',
      threadId: 'thread-1',
    });
    expect(back.url).toBe('https://a.example.com/');

    const forward = await controller.navigate({
      action: 'forward',
      threadId: 'thread-1',
    });
    expect(forward.url).toBe('https://b.example.com/');

    await controller.navigate({ action: 'reload', threadId: 'thread-1' });
    expect(context.openPages[0]?.actions).toContain('reload');

    const second = await controller.navigate({
      action: 'new_tab',
      url: 'https://c.example.com',
      threadId: 'thread-1',
    });
    expect(second.tabs).toHaveLength(2);
    expect(second.activeTabId).not.toBe(first.activeTabId);

    const switched = await controller.navigate({
      action: 'switch_tab',
      tabId: first.activeTabId,
      threadId: 'thread-1',
    });
    expect(switched.activeTabId).toBe(first.activeTabId);

    const closed = await controller.navigate({
      action: 'close_tab',
      tabId: second.activeTabId,
      threadId: 'thread-1',
    });
    expect(closed.tabs).toHaveLength(1);
    expect(closed.activeTabId).toBe(first.activeTabId);
    await controller.close();
  });

  it('isolates default tabs per Thread and enforces the 10-tab hard cap', async () => {
    const context = new FakeContext();
    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: vi.fn(async () => context) },
    });

    const t1 = await controller.navigate({
      url: 'https://one.example.com',
      threadId: 'thread-1',
    });
    const t2 = await controller.navigate({
      url: 'https://two.example.com',
      threadId: 'thread-2',
    });
    expect(t1.activeTabId).not.toBe(t2.activeTabId);
    expect(t2.tabs).toHaveLength(2);

    // Reusing thread-1 stays on thread-1's tab
    const t1Again = await controller.navigate({
      action: 'list_tabs',
      threadId: 'thread-1',
    });
    expect(t1Again.activeTabId).toBe(t1.activeTabId);

    // Fill up to 10 tabs total
    for (let i = 3; i <= 10; i += 1) {
      await controller.navigate({
        url: `https://site-${i}.example.com`,
        threadId: `thread-${i}`,
      });
    }

    // 11th tab must fail cleanly
    await expect(
      controller.navigate({ action: 'new_tab', threadId: 'thread-1' }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DesktopToolError &&
        err.code === 'VALIDATION_ERROR' &&
        /10/.test(err.message),
    );

    // Closing one tab frees capacity
    await controller.navigate({
      action: 'close_tab',
      tabId: t2.activeTabId,
      threadId: 'thread-2',
    });
    const reopened = await controller.navigate({
      action: 'new_tab',
      url: 'https://reopened.example.com',
      threadId: 'thread-2',
    });
    expect(reopened.tabs).toHaveLength(10);
    await controller.close();
  });

  it('serializes concurrent actions in a FIFO queue and respects AbortSignal', async () => {
    const context = new FakeContext();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstPage = context.openPages[0]!;
    const origGoto = firstPage.goto.bind(firstPage);
    firstPage.goto = async (url: string) => {
      order.push(`start:${url}`);
      if (url.includes('slow')) {
        await firstGate;
      }
      const res = await origGoto(url);
      order.push(`end:${url}`);
      return res;
    };

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: vi.fn(async () => context) },
    });

    const p1 = controller.navigate({
      url: 'https://slow.example.com',
      threadId: 'thread-1',
    });
    const abortedController = new AbortController();
    const pAborted = controller.navigate(
      { url: 'https://aborted.example.com', threadId: 'thread-1' },
      abortedController.signal,
    );
    const p2 = controller.navigate({
      url: 'https://fast.example.com',
      threadId: 'thread-1',
    });

    abortedController.abort(new Error('Cancelled by user'));
    releaseFirst();

    await p1;
    await expect(pAborted).rejects.toThrow(/Cancelled by user/);
    await p2;

    expect(order).toEqual([
      'start:https://slow.example.com/',
      'end:https://slow.example.com/',
      'start:https://fast.example.com/',
      'end:https://fast.example.com/',
    ]);
    await controller.close();
  });

  it('captures ariaSnapshot with truncation, resized JPEG screenshots, and executes browser_act actions', async () => {
    const context = new FakeContext();
    const page = context.openPages[0]!;
    page.ariaSnapshotText = 'x'.repeat(200_000);
    page.jpegBuffer = createMinimalJpeg(2560, 1600);

    const resizeSpy = vi.fn((_buf: Buffer, maxWidth: number, quality: number) => {
      expect(maxWidth).toBe(1280);
      expect(quality).toBe(75);
      return {
        buffer: createMinimalJpeg(1280, 800),
        width: 1280,
        height: 800,
      };
    });

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: vi.fn(async () => context) },
      resizeJpeg: resizeSpy,
    });

    await controller.navigate({ url: 'https://app.example.com', threadId: 't1' });

    const snap = await controller.snapshot({ threadId: 't1' });
    expect(snap.truncated).toBe(true);
    expect(snap.snapshot.length).toBeLessThan(200_000);

    const shot = await controller.screenshot({ threadId: 't1', fullPage: true });
    expect(resizeSpy).toHaveBeenCalledTimes(1);
    expect(shot.mimeType).toBe('image/jpeg');
    expect(shot.width).toBe(1280);
    expect(shot.height).toBe(800);
    expect(shot.base64.length).toBeGreaterThan(0);

    await controller.act({ action: 'click', ref: 'e1', threadId: 't1' });
    await controller.act({ action: 'fill', ref: 'e2', text: 'alice', threadId: 't1' });
    await controller.act({ action: 'type', ref: 'e2', text: '!', threadId: 't1' });
    await controller.act({ action: 'press', key: 'Enter', threadId: 't1' });
    await controller.act({ action: 'select', ref: 'e3', value: 'opt1', threadId: 't1' });
    await controller.act({ action: 'hover', ref: 'e4', threadId: 't1' });
    await controller.act({
      action: 'scroll',
      direction: 'down',
      amount: 400,
      threadId: 't1',
    });
    await controller.act({ action: 'wait', ref: 'e5', threadId: 't1' });

    expect(page.actions).toEqual(
      expect.arrayContaining([
        'click:e1',
        'fill:e2:alice',
        'type:e2:!',
        'keyboard.press:Enter',
        'select:e3:opt1',
        'hover:e4',
        'mouse.wheel:0,400',
        'waitFor:e5',
      ]),
    );

    // Abortable wait without ref
    const abortCtrl = new AbortController();
    const waitPromise = controller.act(
      { action: 'wait', timeoutMs: 5000, threadId: 't1' },
      abortCtrl.signal,
    );
    abortCtrl.abort(new Error('Wait cancelled'));
    await expect(waitPromise).rejects.toThrow(/Wait cancelled/);

    await controller.close();
  });

  it('auto-closes after 15-minute idle timeout and relaunches on next call', async () => {
    vi.useFakeTimers();
    try {
      const ctx1 = new FakeContext();
      const ctx2 = new FakeContext();
      const launchSpy = vi
        .fn()
        .mockResolvedValueOnce(ctx1)
        .mockResolvedValueOnce(ctx2);

      const controller = new BrowserController({
        profileDir: '/tmp/test-browser-profile',
        launcher: { launchPersistentContext: launchSpy },
        idleTimeoutMs: 15 * 60 * 1000,
      });

      await controller.navigate({ url: 'https://idle.example.com' });
      expect(controller.isRunning()).toBe(true);
      expect(ctx1.closed).toBe(false);

      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(ctx1.closed).toBe(true);
      expect(controller.isRunning()).toBe(false);

      await controller.navigate({ url: 'https://relaunch.example.com' });
      expect(launchSpy).toHaveBeenCalledTimes(2);
      expect(controller.isRunning()).toBe(true);
      await controller.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('implements two-phase async teardown (releasing promise) so concurrent callers wait before relaunching', async () => {
    let releaseClose!: () => void;
    const ctx1 = new FakeContext();
    ctx1.closeHandler = () =>
      new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
    const ctx2 = new FakeContext();
    const launchSpy = vi
      .fn()
      .mockResolvedValueOnce(ctx1)
      .mockResolvedValueOnce(ctx2);

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: launchSpy },
    });

    await controller.navigate({ url: 'https://first.example.com' });
    expect(controller.isRunning()).toBe(true);

    const closePromise1 = controller.close();
    const closePromise2 = controller.close();
    expect(closePromise1).toBe(closePromise2);
    // Status queries treat releasing entries as inactive (CODING_STANDARDS.md §2)
    expect(controller.isRunning()).toBe(false);

    // Concurrent acquirer must wait for releasing to settle before launching ctx2
    const nextNav = controller.navigate({ url: 'https://second.example.com' });
    await Promise.resolve();
    expect(launchSpy).toHaveBeenCalledTimes(1);

    releaseClose();
    await closePromise1;
    const result = await nextNav;
    expect(launchSpy).toHaveBeenCalledTimes(2);
    expect(result.url).toBe('https://second.example.com/');
    await controller.close();
  });

  it('recovers cleanly when the user manually closes the browser window between calls', async () => {
    const ctx1 = new FakeContext();
    const ctx2 = new FakeContext();
    const launchSpy = vi
      .fn()
      .mockResolvedValueOnce(ctx1)
      .mockResolvedValueOnce(ctx2);

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: launchSpy },
    });

    const first = await controller.navigate({
      url: 'https://before-close.example.com',
      threadId: 'thread-1',
    });
    expect(first.tabs).toHaveLength(1);

    // Simulate user closing the visible Chrome window manually
    ctx1.simulateManualClose();
    expect(controller.isRunning()).toBe(false);

    const recovered = await controller.navigate({
      url: 'https://after-close.example.com',
      threadId: 'thread-1',
    });
    expect(launchSpy).toHaveBeenCalledTimes(2);
    expect(recovered.tabs).toHaveLength(1);
    expect(recovered.activeTabId).not.toBe(first.activeTabId);
    expect(recovered.url).toBe('https://after-close.example.com/');
    await controller.close();
  });

  it('delegates all 4 browser_* tools through createDesktopToolCallHandler', async () => {
    const context = new FakeContext();
    const browserController = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: vi.fn(async () => context) },
    });

    const handler = createDesktopToolCallHandler({ browserController });
    const ctx = {
      callId: 'c1',
      signal: new AbortController().signal,
    };

    const nav = (await handler(
      'browser_navigate',
      { url: 'https://wired.example.com', threadId: 't1' },
      ctx,
    )) as { url: string };
    expect(nav.url).toBe('https://wired.example.com/');

    const snap = (await handler(
      'browser_snapshot',
      { threadId: 't1' },
      ctx,
    )) as { snapshot: string };
    expect(snap.snapshot).toContain('heading "Example"');

    const shot = (await handler(
      'browser_screenshot',
      { threadId: 't1' },
      ctx,
    )) as { mimeType: string };
    expect(shot.mimeType).toBe('image/jpeg');

    const act = (await handler(
      'browser_act',
      { action: 'click', ref: 'e1', threadId: 't1' },
      ctx,
    )) as { action: string };
    expect(act.action).toBe('click');

    await browserController.close();
  });
});
