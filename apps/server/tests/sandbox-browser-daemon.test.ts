import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { rmSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  createFakeLauncher,
  DEFAULT_GUARD_OPTS,
  loadBrowserCore,
  loadRealEgressGuardProxyFactory,
  type FakeContext,
  type FakeGuardProxy,
} from './support/fake-sandbox-browser.js';

describe('Cloud Sandbox browser daemon core', () => {
  it('lazily launches headless persistent context at /home/user/.bots-browser, isolates default tabs per thread, and enforces 10-tab cap + http/https guard', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext, contexts } = createFakeLauncher();
    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
    });

    expect(launchPersistentContext).not.toHaveBeenCalled();

    // Non-http/https scheme rejected without launching browser
    const badScheme = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'file:///etc/passwd', threadId: 'thread-a' },
    });
    expect(badScheme.ok).toBe(false);
    expect(badScheme.error?.code).toBe('VALIDATION_ERROR');
    expect(launchPersistentContext).not.toHaveBeenCalled();

    // Thread A navigates -> launches headless persistent context at /home/user/.bots-browser
    const navA = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://a.example.com', threadId: 'thread-a' },
    });
    expect(navA.ok).toBe(true);
    expect(launchPersistentContext).toHaveBeenCalledTimes(1);
    expect(contexts[0]?.profileDir).toBe('/home/user/.bots-browser');
    expect(contexts[0]?.launchOptions.headless).toBe(true);
    const tabA = navA.result?.activeTabId;
    expect(typeof tabA).toBe('string');

    // Thread B navigates -> gets its own isolated tab, does not overwrite Thread A
    const navB = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://b.example.com', threadId: 'thread-b' },
    });
    expect(navB.ok).toBe(true);
    const tabB = navB.result?.activeTabId;
    expect(tabB).not.toBe(tabA);
    expect(Array.isArray(navB.result?.tabs)).toBe(true);
    expect((navB.result?.tabs as unknown[]).length).toBe(2);

    // Opening up to 10 tabs succeeds; the 11th tab fails cleanly
    for (let i = 3; i <= 10; i += 1) {
      const opened = await handler.handleRpc({
        method: 'browser_navigate',
        args: {
          action: 'new_tab',
          url: `https://tab${i}.example.com`,
          threadId: 'thread-a',
        },
      });
      expect(opened.ok).toBe(true);
    }

    const eleventh = await handler.handleRpc({
      method: 'browser_navigate',
      args: {
        action: 'new_tab',
        url: 'https://tab11.example.com',
        threadId: 'thread-a',
      },
    });
    expect(eleventh.ok).toBe(false);
    expect(eleventh.error?.code).toBe('VALIDATION_ERROR');
    expect(eleventh.error?.message).toMatch(/10/);

    await handler.dispose();
  });

  it('captures Playwright native ariaSnapshot (mode=ai) and executes browser_act actions via getByRef with Desktop parity', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext, contexts } = createFakeLauncher();
    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
    });

    await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://app.example.com/login', threadId: 't-1' },
    });

    const page = contexts[0]!.openPages[0]!;
    page.snapshotText = [
      '- heading "Sign in" [level=1] [ref=e1]',
      '- textbox "Email" [ref=e2]',
      '- button "Continue" [ref=e3]',
      '- combobox "Role" [ref=e4]',
    ].join('\n');

    const snap = await handler.handleRpc({
      method: 'browser_snapshot',
      args: { threadId: 't-1' },
    });
    expect(snap.ok).toBe(true);
    expect(snap.result?.truncated).toBe(false);
    expect(String(snap.result?.snapshot ?? '')).toContain('- textbox "Email" [ref=e2]');

    // Fill textbox via value fallback (Desktop parity)
    const fillRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'fill', ref: 'e2', value: 'alice@example.com', threadId: 't-1' },
    });
    expect(fillRes.ok).toBe(true);

    // Click via native getByRef
    const clickRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'click', ref: 'e3', threadId: 't-1' },
    });
    expect(clickRes.ok).toBe(true);

    // Type without ref falls back to keyboard.type (Desktop parity)
    const typeNoRefRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'type', text: 'hello', threadId: 't-1' },
    });
    expect(typeNoRefRes.ok).toBe(true);

    // Select with text fallback (Desktop parity)
    const selectRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'select', ref: 'e4', text: 'admin', threadId: 't-1' },
    });
    expect(selectRes.ok).toBe(true);

    // Wait with ref calls waitFor({ state: 'visible' }) (Desktop parity)
    const waitRefRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'wait', ref: 'e3', threadId: 't-1' },
    });
    expect(waitRefRes.ok).toBe(true);

    // Scroll and keyboard press without ref
    const scrollRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'scroll', direction: 'down', amount: 300, threadId: 't-1' },
    });
    expect(scrollRes.ok).toBe(true);

    const pressRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'press', key: 'Enter', threadId: 't-1' },
    });
    expect(pressRes.ok).toBe(true);

    expect(page.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: 'ariaSnapshot', mode: 'ai' }),
        expect.objectContaining({ op: 'fill', ref: 'e2', value: 'alice@example.com' }),
        expect.objectContaining({ op: 'click', ref: 'e3' }),
        expect.objectContaining({ op: 'keyboard.type', text: 'hello' }),
        expect.objectContaining({ op: 'select', ref: 'e4', value: 'admin' }),
        expect.objectContaining({ op: 'waitFor', ref: 'e3', state: 'visible' }),
        expect.objectContaining({ op: 'mouse.wheel', dx: 0, dy: 300 }),
        expect.objectContaining({ op: 'keyboard.press', key: 'Enter' }),
      ]),
    );

    await handler.dispose();
  });

  it('parses JPEG dimensions across 0xFF padding, standalone markers, and SOF2/SOF3, and enforces EXECUTION_RESULT_MAX_BYTES', async () => {
    const { readJpegDimensions, createBrowserDaemonHandler } =
      await loadBrowserCore();

    // JPEG with SOI + 0xFF padding + standalone RST0 (0xD0) + TEM (0x01) + APP0 + SOF2 (0xC2)
    const jpegWithPaddingAndRst = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xff, 0xd0, // padding + RST0 (standalone)
      0xff, 0x01, // TEM (standalone)
      0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 length=4
      0xff, 0xff, 0xc2, // padding + SOF2 (progressive)
      0x00, 0x0b, // length=11
      0x08, // precision
      0x04, 0x38, // height = 1080
      0x07, 0x80, // width = 1920
      0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9, // EOI
    ]);
    expect(readJpegDimensions(jpegWithPaddingAndRst)).toEqual({
      width: 1920,
      height: 1080,
    });

    // Oversized screenshot exceeds EXECUTION_RESULT_MAX_BYTES -> PAYLOAD_TOO_LARGE
    const { launchPersistentContext } = createFakeLauncher();
    const hugeBuffer = Buffer.alloc(3_500_000, 0x41); // ~4.67 MiB as base64
    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
      resizeJpeg: async () => ({
        buffer: hugeBuffer,
        width: 1280,
        height: 720,
      }),
    });
    const shot = await handler.handleRpc({
      method: 'browser_screenshot',
      args: { threadId: 't-big' },
    });
    expect(shot.ok).toBe(false);
    expect(shot.error?.code).toBe('PAYLOAD_TOO_LARGE');

    await handler.dispose();
  });

  it('coordinates dispose() with an in-flight browser launch without leaking context', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext: makeCtx } = createFakeLauncher();
    let resolveLaunch!: (ctx: FakeContext) => void;
    const launchPersistentContext = vi.fn(
      () =>
        new Promise<FakeContext>((resolve) => {
          resolveLaunch = resolve;
        }),
    );

    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
    });
    const navPromise = handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://inflight.example.com', threadId: 't-1' },
    });

    await vi.waitFor(() => {
      expect(launchPersistentContext).toHaveBeenCalledTimes(1);
    });

    const disposePromise = handler.dispose();
    const realCtx = await makeCtx('/home/user/.bots-browser', { headless: true });
    resolveLaunch(realCtx);

    await disposePromise;
    expect(realCtx.closed).toBe(true);
    expect(handler.getHealth().running).toBe(false);

    const navRes = await navPromise;
    expect(navRes.ok).toBe(false);
    expect(navRes.error?.code).toBe('EXECUTION_ERROR');
  });

  it('captures JPEG screenshots at quality 75 and enforces <=1280px max dimension', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext, contexts } = createFakeLauncher();
    const resizeJpeg = vi.fn(async (buf: Buffer, maxDim: number) => ({
      buffer: Buffer.concat([buf, Buffer.from(`:resized:${maxDim}`)]),
      width: 1280,
      height: 720,
    }));
    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
      resizeJpeg,
    });

    await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://shot.example.com', threadId: 't-shot' },
    });

    const shot = await handler.handleRpc({
      method: 'browser_screenshot',
      args: { fullPage: true, threadId: 't-shot' },
    });
    expect(shot.ok).toBe(true);
    expect(shot.result).toMatchObject({
      url: 'https://shot.example.com',
      mimeType: 'image/jpeg',
      width: 1280,
      height: 720,
    });
    expect(typeof shot.result?.base64).toBe('string');
    expect(resizeJpeg).toHaveBeenCalledWith(expect.any(Buffer), 1280);

    const page = contexts[0]!.openPages[0]!;
    expect(page.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          op: 'screenshot',
          opts: expect.objectContaining({
            type: 'jpeg',
            quality: 75,
            fullPage: true,
          }),
        }),
      ]),
    );

    await handler.dispose();
  });

  it('closes the browser context after idle timeout and transparently relaunches on the next call', async () => {
    vi.useFakeTimers();
    try {
      const { createBrowserDaemonHandler } = await loadBrowserCore();
      const { launchPersistentContext, contexts } = createFakeLauncher();
      const handler = createBrowserDaemonHandler({
        launchPersistentContext,
        guardProxyOptions: DEFAULT_GUARD_OPTS,
        idleTimeoutMs: 15 * 60 * 1000,
      });

      const first = await handler.handleRpc({
        method: 'browser_navigate',
        args: { action: 'goto', url: 'https://idle.example.com', threadId: 't-idle' },
      });
      expect(first.ok).toBe(true);
      expect(handler.getHealth().running).toBe(true);
      expect(contexts).toHaveLength(1);
      expect(contexts[0]!.closed).toBe(false);

      // Advance 15 minutes -> idle close fires
      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(contexts[0]!.closed).toBe(true);
      expect(handler.getHealth().running).toBe(false);
      expect(handler.getHealth().openTabs).toBe(0);

      // Next call transparently relaunches with the same persistent profile
      const second = await handler.handleRpc({
        method: 'browser_navigate',
        args: { action: 'goto', url: 'https://relaunch.example.com', threadId: 't-idle' },
      });
      expect(second.ok).toBe(true);
      expect(launchPersistentContext).toHaveBeenCalledTimes(2);
      expect(contexts[1]!.profileDir).toBe('/home/user/.bots-browser');
      expect(handler.getHealth().running).toBe(true);

      await handler.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves /health and /rpc over a Unix domain socket', async () => {
    const { createBrowserDaemonHandler, createBrowserDaemonServer } =
      await loadBrowserCore();
    const { launchPersistentContext } = createFakeLauncher();
    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
    });
    const server = createBrowserDaemonServer(handler);
    const socketPath = path.join(
      os.tmpdir(),
      `bots-browser-test-${process.pid}-${Date.now()}.sock`,
    );

    const requestUnix = (method: string, reqPath: string, body?: string) =>
      new Promise<{ statusCode: number; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const req = http.request(
            {
              socketPath,
              path: reqPath,
              method,
              headers:
                body !== undefined
                  ? {
                      'content-type': 'application/json',
                      'content-length': Buffer.byteLength(body, 'utf8'),
                    }
                  : undefined,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => chunks.push(chunk));
              res.on('end', () => {
                resolve({
                  statusCode: res.statusCode ?? 0,
                  body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
                    string,
                    unknown
                  >,
                });
              });
            },
          );
          req.on('error', reject);
          if (body !== undefined) req.write(body);
          req.end();
        },
      );

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const health = await requestUnix('GET', '/health');
      expect(health.statusCode).toBe(200);
      expect(health.body).toMatchObject({
        ok: true,
        profileDir: '/home/user/.bots-browser',
        openTabs: 0,
      });
      expect('egressGuard' in health.body).toBe(false);

      const rpc = await requestUnix(
        'POST',
        '/rpc',
        JSON.stringify({
          method: 'browser_navigate',
          args: { action: 'goto', url: 'https://socket.example.com', threadId: 't-sock' },
        }),
      );
      expect(rpc.statusCode).toBe(200);
      expect(rpc.body.ok).toBe(true);
      expect((rpc.body.result as Record<string, unknown>).url).toBe(
        'https://socket.example.com',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await handler.dispose();
      rmSync(socketPath, { force: true });
    }
  });

  it('starts the egress guard proxy before Chromium, fails closed on bind error, and maps blocked navigations/actions to NETWORK_BLOCKED', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext: launchFail } = createFakeLauncher();
    const failingHandler = createBrowserDaemonHandler({
      launchPersistentContext: launchFail,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
      createGuardProxy: async () => { throw new Error('listen EADDRINUSE 127.0.0.1'); },
    });
    const failed = await failingHandler.handleRpc({ method: 'browser_navigate', args: { action: 'goto', url: 'https://example.com', threadId: 't-fail' } });
    expect(failed).toMatchObject({ ok: false, error: { code: 'BROWSER_UNAVAILABLE' } });
    expect(launchFail).not.toHaveBeenCalled();

    const { launchPersistentContext, contexts } = createFakeLauncher();
    const recentBlocks: Array<{ host: string; target: string; method: string; reason: string; timestampMs: number }> = [];
    const closeProxy = vi.fn(async () => undefined);
    const createGuardProxy = vi.fn(async () => ({
      url: 'http://127.0.0.1:43210',
      port: 43210,
      consumeRecentBlock: () => recentBlocks.pop() ?? null,
      close: closeProxy,
    }));
    const handler = createBrowserDaemonHandler({ launchPersistentContext, createGuardProxy, guardProxyOptions: DEFAULT_GUARD_OPTS });

    // Pre-navigation fast-fail on goto and new_tab without launching Chromium
    for (const action of ['goto', 'new_tab'] as const) {
      const blocked = await handler.handleRpc({ method: 'browser_navigate', args: { action, url: 'http://169.254.169.254/latest/meta-data/', threadId: 't-nav' } });
      expect(blocked).toMatchObject({ ok: false, error: { code: 'NETWORK_BLOCKED' } });
    }
    expect(launchPersistentContext).not.toHaveBeenCalled();

    // Launch verifies proxy wiring + <-loopback> bypass + no egressGuard field in health
    expect((await handler.handleRpc({ method: 'browser_navigate', args: { action: 'goto', url: 'https://ok.example/', threadId: 't-nav' } })).ok).toBe(true);
    expect(createGuardProxy).toHaveBeenCalledWith(DEFAULT_GUARD_OPTS);
    expect(contexts[0]?.launchOptions.proxy).toEqual({ server: 'http://127.0.0.1:43210', bypass: '<-loopback>' });
    expect('egressGuard' in handler.getHealth()).toBe(false);

    // 403 x-bots-egress-blocked across goto, back, forward, reload resets tab to about:blank
    const page = contexts[0]!.openPages[0]!;
    const blockedRes = {
      status: () => 403,
      headers: () => ({ 'x-bots-egress-blocked': '1' }),
      url: () => 'http://127.0.0.1/secret',
      text: async () => JSON.stringify({ error: { code: 'NETWORK_BLOCKED', message: 'Blocked by proxy' } }),
    };
    const origGoto = page.goto.bind(page);
    const castPage = page as unknown as Record<string, unknown>;
    castPage.goto = async (url: string) => (url === 'about:blank' ? origGoto(url) : ((page.currentUrl = url), blockedRes));
    castPage.goBack = async () => blockedRes;
    castPage.goForward = async () => blockedRes;
    castPage.reload = async () => blockedRes;

    for (const args of [
      { action: 'goto', url: 'https://redir.example/to-local', threadId: 't-nav' },
      { action: 'back', threadId: 't-nav' },
      { action: 'forward', threadId: 't-nav' },
      { action: 'reload', threadId: 't-nav' },
    ]) {
      expect(await handler.handleRpc({ method: 'browser_navigate', args })).toMatchObject({ ok: false, error: { code: 'NETWORK_BLOCKED' } });
      expect(page.currentUrl).toBe('about:blank');
    }

    // Correlated ERR_TUNNEL_CONNECTION_FAILED -> NETWORK_BLOCKED; uncorrelated -> EXECUTION_ERROR
    castPage.goto = async (url: string) => {
      if (url === 'about:blank') return origGoto(url);
      throw new Error('page.goto: net::ERR_TUNNEL_CONNECTION_FAILED');
    };
    recentBlocks.push({ host: '127.0.0.1', target: '127.0.0.1:443', method: 'CONNECT', reason: 'CONNECT blocked', timestampMs: Date.now() });
    expect(await handler.handleRpc({ method: 'browser_navigate', args: { action: 'goto', url: 'https://tunnel.example/', threadId: 't-nav' } })).toMatchObject({
      ok: false,
      error: { code: 'NETWORK_BLOCKED', message: expect.stringContaining('CONNECT blocked') },
    });
    expect(await handler.handleRpc({ method: 'browser_navigate', args: { action: 'goto', url: 'https://tunnel.example/', threadId: 't-nav' } })).toMatchObject({
      ok: false,
      error: { code: 'EXECUTION_ERROR' },
    });

    // browser_act click triggering proxy-blocked navigation surfaces NETWORK_BLOCKED
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    castPage.on = (ev: string, fn: (...args: unknown[]) => void) => {
      const set = listeners.get(ev) ?? new Set();
      set.add(fn);
      listeners.set(ev, set);
    };
    castPage.off = (ev: string, fn: (...args: unknown[]) => void) => listeners.get(ev)?.delete(fn);
    const origGetByRef = page.getByRef.bind(page);
    castPage.getByRef = (ref: string) => ({
      ...origGetByRef(ref),
      async click() {
        page.currentUrl = 'http://127.0.0.1/secret';
        const req = { isNavigationRequest: () => true, frame: () => ({ parentFrame: () => null }), url: () => 'http://127.0.0.1/secret' };
        for (const fn of listeners.get('request') ?? []) fn(req);
        for (const fn of listeners.get('response') ?? []) fn({ ...blockedRes, request: () => req });
      },
    });
    expect(await handler.handleRpc({ method: 'browser_act', args: { action: 'click', ref: 'e1', threadId: 't-nav' } })).toMatchObject({
      ok: false,
      error: { code: 'NETWORK_BLOCKED' },
    });
    expect(page.currentUrl).toBe('about:blank');

    await handler.dispose();
    expect(closeProxy).toHaveBeenCalledTimes(1);
  });

  it('tracks stale proxy close in releasing on external context exit so dispose() and relaunch await proxy teardown', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext, contexts } = createFakeLauncher();

    let resolveProxyClose!: () => void;
    let proxyCloseStarted = false;
    let proxyCount = 0;

    const createGuardProxy = vi.fn(async () => {
      proxyCount += 1;
      const isFirst = proxyCount === 1;
      return {
        url: `http://127.0.0.1:${44000 + proxyCount}`,
        port: 44000 + proxyCount,
        consumeRecentBlock: () => null,
        close: async () => {
          if (isFirst) {
            proxyCloseStarted = true;
            await new Promise<void>((resolve) => {
              resolveProxyClose = resolve;
            });
          }
        },
      };
    });

    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      createGuardProxy,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
    });

    const first = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://first.example/', threadId: 't-crash' },
    });
    expect(first.ok).toBe(true);
    expect(createGuardProxy).toHaveBeenCalledTimes(1);

    // Simulate external Chromium crash/close
    await contexts[0]!.close();
    expect(proxyCloseStarted).toBe(true);
    expect(handler.getHealth().running).toBe(false);

    // dispose() must await stale proxy teardown
    let disposeSettled = false;
    const disposePromise = handler.dispose().then(() => {
      disposeSettled = true;
    });

    // Racing relaunch must also await stale proxy teardown before creating replacement proxy
    const relaunchPromise = handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://second.example/', threadId: 't-crash' },
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(disposeSettled).toBe(false);
    expect(createGuardProxy).toHaveBeenCalledTimes(1);

    resolveProxyClose();
    await disposePromise;
    expect(disposeSettled).toBe(true);

    const relaunched = await relaunchPromise;
    expect(relaunched.ok).toBe(true);
    expect(createGuardProxy).toHaveBeenCalledTimes(2);
    expect(launchPersistentContext).toHaveBeenCalledTimes(2);

    await handler.dispose();
  });

  it('does not misattribute a prior subresource block to a subsequent unrelated navigation or action error', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const createEgressGuardProxy = await loadRealEgressGuardProxyFactory();

    let createdProxy: FakeGuardProxy | null = null;
    const { launchPersistentContext, contexts } = createFakeLauncher();
    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
      createGuardProxy: async (opts) => {
        createdProxy = await createEgressGuardProxy(opts);
        return createdProxy;
      },
    });

    const initial = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://ok.example/', threadId: 't-stale' },
    });
    expect(initial.ok).toBe(true);
    expect(createdProxy).not.toBeNull();

    const triggerProxyBlock = (targetUrl: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: createdProxy!.port,
            method: 'GET',
            path: targetUrl,
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });

    // Simulate an earlier page triggering a blocked subresource (recorded in proxy)
    expect(
      await triggerProxyBlock('http://169.254.169.254/latest/meta-data/'),
    ).toBe(403);

    const page = contexts[0]!.openPages[0]!;
    const origGoto = page.goto.bind(page);
    const castPage = page as unknown as Record<string, unknown>;

    // Subsequent unrelated navigation error (e.g. upstream 502 -> ERR_TUNNEL_CONNECTION_FAILED)
    castPage.goto = async (url: string) => {
      if (url === 'about:blank') return origGoto(url);
      throw new Error('page.goto: net::ERR_TUNNEL_CONNECTION_FAILED');
    };
    const navFail = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://unreachable.example/', threadId: 't-stale' },
    });
    expect(navFail).toMatchObject({
      ok: false,
      error: { code: 'EXECUTION_ERROR' },
    });
    expect(page.currentUrl).toBe('https://ok.example/');

    // Subsequent unrelated action error must also NOT pop the stale subresource block
    const origGetByRef = page.getByRef.bind(page);
    castPage.getByRef = (ref: string) => ({
      ...origGetByRef(ref),
      async click() {
        throw new Error('net::ERR_ABORTED');
      },
    });
    const actFail = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'click', ref: 'e1', threadId: 't-stale' },
    });
    expect(actFail).toMatchObject({
      ok: false,
      error: { code: 'EXECUTION_ERROR' },
    });
    expect(page.currentUrl).toBe('https://ok.example/');

    // A block occurring DURING the navigation still maps to NETWORK_BLOCKED and resets tab
    castPage.goto = async (url: string) => {
      if (url === 'about:blank') return origGoto(url);
      await triggerProxyBlock('http://127.0.0.1:9999/secret');
      throw new Error('page.goto: net::ERR_TUNNEL_CONNECTION_FAILED');
    };
    const realBlock = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://redirects-to-local.example/', threadId: 't-stale' },
    });
    expect(realBlock).toMatchObject({
      ok: false,
      error: { code: 'NETWORK_BLOCKED' },
    });
    expect(page.currentUrl).toBe('about:blank');

    await handler.dispose();
  });
});
