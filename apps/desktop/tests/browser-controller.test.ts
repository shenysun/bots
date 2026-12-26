import { describe, expect, it, vi } from 'vitest';
import {
  BrowserController,
  type BrowserContextLike,
  type BrowserLaunchOptions,
  type BrowserLauncherLike,
} from '../src/main/executor/browser-controller.js';
import { createDesktopToolCallHandler } from '../src/main/executor/index.js';
import { DesktopToolError } from '../src/main/executor/types.js';
import {
  createMinimalJpeg,
  FakeContext,
  type FakePage,
} from './helpers/fake-browser.js';

const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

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
    expect(calls[0]?.options.args).toContain(
      '--host-resolver-rules=MAP metadata.google.internal ~NOTFOUND, MAP metadata.goog ~NOTFOUND, MAP instance-data ~NOTFOUND',
    );
    expect(calls[0]?.options.args?.some((a) => a.includes('--proxy-server'))).toBe(
      false,
    );
    expect('proxy' in (calls[0]?.options ?? {})).toBe(false);
    expect('serviceWorkers' in (calls[0]?.options ?? {})).toBe(false);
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
      launcher: { launchPersistentContext: launchSpy }, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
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
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const t1 = await controller.navigate({ url: 'https://one.example.com', threadId: 'thread-1' });
    const t2 = await controller.navigate({ url: 'https://two.example.com', threadId: 'thread-2' });
    expect(t1.activeTabId).not.toBe(t2.activeTabId);
    expect(t2.tabs).toHaveLength(2);

    const t1Again = await controller.navigate({ action: 'list_tabs', threadId: 'thread-1' });
    expect(t1Again.activeTabId).toBe(t1.activeTabId);

    for (let i = 3; i <= 10; i += 1) {
      await controller.navigate({ url: `https://site-${i}.example.com`, threadId: `thread-${i}` });
    }

    await expect(controller.navigate({ action: 'new_tab', threadId: 'thread-1' })).rejects.toSatisfy(
      (err: unknown) => err instanceof DesktopToolError && err.code === 'VALIDATION_ERROR' && /10/.test(err.message),
    );

    await controller.navigate({ action: 'close_tab', tabId: t2.activeTabId, threadId: 'thread-2' });
    const reopened = await controller.navigate({ action: 'new_tab', url: 'https://reopened.example.com', threadId: 'thread-2' });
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
      launcher: { launchPersistentContext: launchSpy }, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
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

  it('closes cleanly without leaking when close() is called while launch is in flight', async () => {
    let resolveLaunch!: (ctx: BrowserContextLike) => void;
    const ctx = new FakeContext();
    const launchSpy = vi.fn(
      () =>
        new Promise<BrowserContextLike>((resolve) => {
          resolveLaunch = resolve;
        }),
    );

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: launchSpy }, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const navPromise = controller.navigate({ url: 'https://inflight.example.com' });
    // Wait a tick for mkdir + launchBrowserWithFallback to start
    await vi.waitFor(() => {
      expect(launchSpy).toHaveBeenCalledTimes(1);
    });

    const closePromise = controller.close();
    expect(controller.isRunning()).toBe(false);

    // Resolve launch while close() is awaiting it
    resolveLaunch(ctx);

    await closePromise;
    expect(ctx.closed).toBe(true);
    expect(controller.isRunning()).toBe(false);
    await expect(navPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DesktopToolError && err.code === 'EXECUTION_ERROR',
    );
  });

  it('tracks close() in releasing when called while attachToContext is pending and does not leak or race context', async () => {
    let resolveRoute!: () => void;
    let routeCalled = false;
    let resolveClose!: () => void;
    let closeStarted = false;

    const ctx1 = new FakeContext();
    const origRoute = ctx1.route.bind(ctx1);
    ctx1.route = async (url, handler) => {
      routeCalled = true;
      await new Promise<void>((resolve) => { resolveRoute = resolve; });
      await origRoute(url, handler);
    };
    ctx1.closeHandler = () => {
      closeStarted = true;
      return new Promise<void>((resolve) => { resolveClose = resolve; });
    };

    const ctx2 = new FakeContext();
    const launchSpy = vi
      .fn<BrowserLauncherLike['launchPersistentContext']>()
      .mockResolvedValueOnce(ctx1)
      .mockResolvedValueOnce(ctx2);
    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: launchSpy },
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const nav1 = controller.navigate({ url: 'https://attach-race.example.com' });
    await vi.waitFor(() => { expect(routeCalled).toBe(true); });

    let closeSettled = false;
    const closePromise = controller.close().then(() => { closeSettled = true; });
    expect(controller.isRunning()).toBe(false);
    const nav2 = controller.navigate({ url: 'https://after-race.example.com' });

    await Promise.resolve();
    await Promise.resolve();
    expect(closeSettled).toBe(false);
    expect(launchSpy).toHaveBeenCalledTimes(1);

    resolveRoute();
    await vi.waitFor(() => { expect(closeStarted).toBe(true); });
    expect(closeSettled).toBe(false);
    expect(launchSpy).toHaveBeenCalledTimes(1);

    resolveClose();
    await closePromise;
    expect(closeSettled).toBe(true);
    expect(ctx1.closed).toBe(true);
    await expect(nav1).rejects.toSatisfy(
      (err: unknown) => err instanceof DesktopToolError && err.code === 'EXECUTION_ERROR',
    );
    const nav2Res = await nav2;
    expect(launchSpy).toHaveBeenCalledTimes(2);
    expect(nav2Res.url).toBe('https://after-race.example.com/');
    await controller.close();
  });

  it('normalizes timeout and execution errors during new_tab navigation', async () => {
    const context = new FakeContext();
    const origNewPage = context.newPage.bind(context);
    let mode: 'timeout' | 'boom' = 'timeout';
    context.newPage = async () => {
      const page = (await origNewPage()) as FakePage;
      page.goto = async () => {
        if (mode === 'timeout') {
          throw new Error('page.goto: Timeout 30000ms exceeded.');
        }
        throw new Error('net::ERR_CONNECTION_REFUSED');
      };
      return page;
    };

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: vi.fn(async () => context) },
    });

    await expect(
      controller.navigate({
        action: 'new_tab',
        url: 'https://slow.example.com',
        threadId: 't1',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DesktopToolError && err.code === 'TIMEOUT',
    );

    mode = 'boom';
    await expect(
      controller.navigate({
        action: 'new_tab',
        url: 'https://down.example.com',
        threadId: 't1',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DesktopToolError && err.code === 'EXECUTION_ERROR',
    );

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
      launcher: { launchPersistentContext: launchSpy }, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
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

  it('blocks cloud metadata URLs and DNS-to-metadata before launch while allowing localhost, LAN, and ENOTFOUND/EAI_AGAIN', async () => {
    const context = new FakeContext();
    const launchSpy = vi.fn(async () => context);
    const isNetworkBlocked = (err: unknown) =>
      err instanceof DesktopToolError && err.code === 'NETWORK_BLOCKED';
    const dnsLookup = vi.fn(async (hostname: string) => {
      if (hostname === 'rebind.example') return [{ address: '169.254.169.254', family: 4 }];
      if (hostname === 'enotfound.corp.example') {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      }
      if (hostname === 'eai-again.corp.example') {
        throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' });
      }
      return [{ address: hostname === 'localhost' ? '127.0.0.1' : '93.184.216.34', family: 4 }];
    });

    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: launchSpy },
      dnsLookup,
    });

    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://rebind.example/secret',
    ];
    for (const url of blockedUrls) {
      await expect(controller.navigate({ url })).rejects.toSatisfy(isNetworkBlocked);
      await expect(controller.navigate({ action: 'new_tab', url })).rejects.toSatisfy(isNetworkBlocked);
    }
    expect(launchSpy).not.toHaveBeenCalled();

    for (const allowedUrl of [
      'http://localhost:3000/app',
      'http://192.168.1.10:8080/',
      'https://enotfound.corp.example/app',
      'https://eai-again.corp.example/app',
    ]) {
      expect((await controller.navigate({ url: allowedUrl })).url).toBe(allowedUrl);
    }
    await controller.close();
  });

  it('attaches context.route("**/*") blocking metadata subresources/navigations and converts blocked errors and post-nav URLs to NETWORK_BLOCKED across nav and browser_act', async () => {
    let rebindTarget = '93.184.216.34';
    const isNetworkBlocked = (err: unknown) =>
      err instanceof DesktopToolError && err.code === 'NETWORK_BLOCKED';
    const dnsLookup = vi.fn(async (hostname: string) => {
      if (hostname === 'rebind.example') return [{ address: rebindTarget, family: 4 }];
      if (hostname === 'enotfound.example') {
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      }
      return [{ address: '93.184.216.34', family: 4 }];
    });

    const context = new FakeContext();
    const controller = new BrowserController({
      profileDir: '/tmp/test-browser-profile',
      launcher: { launchPersistentContext: vi.fn(async () => context) },
      dnsLookup,
    });

    await controller.navigate({ url: 'https://rebind.example/home', threadId: 't1' });
    const page = context.openPages[0]!;
    expect(context.routeHandlers.map((r) => r.url)).toContain('**/*');

    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/',
      'http://metadata.google.internal/computeMetadata/v1/',
    ]) {
      expect(
        await context.dispatchRequest(page, url, { isNavigationRequest: false }),
      ).toMatchObject({ aborted: true, errorCode: 'blockedbyclient' });
    }
    for (const url of [
      'http://localhost:3000/api',
      'http://192.168.1.10:8080/api',
      'https://enotfound.example/api',
      'data:text/plain,ok',
    ]) {
      expect(
        await context.dispatchRequest(page, url, { isNavigationRequest: false }),
      ).toMatchObject({ aborted: false, continued: true });
    }

    rebindTarget = '169.254.169.254';
    page.reload = async () => {
      const res = await context.dispatchRequest(page, page.url(), { isNavigationRequest: true });
      if (res.aborted) throw new Error('page.reload: net::ERR_BLOCKED_BY_CLIENT');
      return null;
    };
    await expect(controller.navigate({ action: 'reload', threadId: 't1' })).rejects.toSatisfy(isNetworkBlocked);

    const origGoto = page.goto.bind(page);
    page.goto = async (url: string) =>
      origGoto(url === 'https://public.example/redirect' ? 'http://169.254.169.254/latest/meta-data/' : url);
    await expect(
      controller.navigate({ url: 'https://public.example/redirect', threadId: 't1' }),
    ).rejects.toSatisfy(isNetworkBlocked);
    expect(page.url()).toBe('about:blank');

    page.goBack = async () => origGoto('http://169.254.169.254/latest/meta-data/');
    await expect(controller.navigate({ action: 'back', threadId: 't1' })).rejects.toSatisfy(isNetworkBlocked);
    expect(page.url()).toBe('about:blank');

    page.goForward = async () => {
      const res = await context.dispatchRequest(
        page,
        'http://metadata.google.internal/computeMetadata/v1/',
        { isNavigationRequest: true },
      );
      if (res.aborted) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
      return null;
    };
    await expect(controller.navigate({ action: 'forward', threadId: 't1' })).rejects.toSatisfy(isNetworkBlocked);

    const origGetByRef = page.getByRef.bind(page);
    page.getByRef = (ref: string) => ({
      ...origGetByRef(ref),
      click: async () => {
        if (ref === 'e-route') {
          await context.dispatchRequest(page, 'http://169.254.169.254/latest/', { isNavigationRequest: true });
        } else if (ref === 'e-redirect') {
          await origGoto('http://[fd00:ec2::254]/latest/meta-data/');
        }
      },
    });
    await expect(controller.act({ action: 'click', ref: 'e-route', threadId: 't1' })).rejects.toSatisfy(isNetworkBlocked);
    await expect(controller.act({ action: 'click', ref: 'e-redirect', threadId: 't1' })).rejects.toSatisfy(isNetworkBlocked);
    expect(page.url()).toBe('about:blank');

    await controller.close();
  });
});
