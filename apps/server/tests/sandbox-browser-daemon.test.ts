import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const BROWSER_CORE_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/browser-core.mjs',
);

interface FakeLocator {
  ariaSnapshot(): Promise<string>;
  nth(index: number): FakeLocator;
  click(opts?: { timeout?: number }): Promise<void>;
  fill(value: string, opts?: { timeout?: number }): Promise<void>;
  pressSequentially(text: string, opts?: { timeout?: number }): Promise<void>;
  press(key: string, opts?: { timeout?: number }): Promise<void>;
  selectOption(value: string, opts?: { timeout?: number }): Promise<void>;
  hover(opts?: { timeout?: number }): Promise<void>;
}

interface FakePage {
  readonly id: string;
  currentUrl: string;
  currentTitle: string;
  closed: boolean;
  snapshotText: string;
  readonly actions: Array<Record<string, unknown>>;
  url(): string;
  title(): Promise<string>;
  goto(url: string, opts?: Record<string, unknown>): Promise<void>;
  goBack(opts?: Record<string, unknown>): Promise<void>;
  goForward(opts?: Record<string, unknown>): Promise<void>;
  reload(opts?: Record<string, unknown>): Promise<void>;
  bringToFront(): Promise<void>;
  close(): Promise<void>;
  isClosed(): boolean;
  on(event: string, listener: () => void): void;
  locator(selector: string): FakeLocator;
  getByRole(role: string, opts?: { name?: string; exact?: boolean }): FakeLocator;
  keyboard: { press(key: string): Promise<void> };
  mouse: { wheel(dx: number, dy: number): Promise<void> };
  screenshot(opts?: Record<string, unknown>): Promise<Buffer>;
}

interface FakeContext {
  readonly profileDir: string;
  readonly launchOptions: Record<string, unknown>;
  readonly openPages: FakePage[];
  closed: boolean;
  pages(): FakePage[];
  newPage(): Promise<FakePage>;
  close(): Promise<void>;
  on(event: string, listener: () => void): void;
}

interface DaemonRpcResponse {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

interface BrowserDaemonHandler {
  handleRpc(request: {
    method: string;
    args?: Record<string, unknown>;
  }): Promise<DaemonRpcResponse>;
  getHealth(): { ok: boolean; profileDir: string; openTabs: number; running: boolean };
  dispose(): Promise<void>;
}

interface BrowserCoreModule {
  createBrowserDaemonHandler(options: {
    profileDir?: string;
    maxTabs?: number;
    idleTimeoutMs?: number;
    launchPersistentContext: (
      profileDir: string,
      options: Record<string, unknown>,
    ) => Promise<FakeContext>;
    resizeJpeg?: (
      buffer: Buffer,
      maxDimension: number,
    ) => Promise<{ buffer: Buffer; width: number; height: number }>;
  }): BrowserDaemonHandler;
  createBrowserDaemonServer(handler: BrowserDaemonHandler): http.Server;
}

async function loadBrowserCore(): Promise<BrowserCoreModule> {
  return (await import(
    pathToFileURL(BROWSER_CORE_PATH).href
  )) as BrowserCoreModule;
}

function createFakePage(id: string): FakePage {
  const listeners = new Map<string, Array<() => void>>();
  const actions: Array<Record<string, unknown>> = [];

  const makeLocator = (target: Record<string, unknown>): FakeLocator => ({
    async ariaSnapshot() {
      return page.snapshotText;
    },
    nth(index: number) {
      return makeLocator({ ...target, nth: index });
    },
    async click() {
      actions.push({ op: 'click', ...target });
    },
    async fill(value: string) {
      actions.push({ op: 'fill', value, ...target });
    },
    async pressSequentially(text: string) {
      actions.push({ op: 'type', text, ...target });
    },
    async press(key: string) {
      actions.push({ op: 'press', key, ...target });
    },
    async selectOption(value: string) {
      actions.push({ op: 'select', value, ...target });
    },
    async hover() {
      actions.push({ op: 'hover', ...target });
    },
  });

  const page: FakePage = {
    id,
    currentUrl: 'about:blank',
    currentTitle: '',
    closed: false,
    snapshotText: '- heading "Example" [level=1]\n- button "Sign in"',
    actions,
    url() {
      return page.currentUrl;
    },
    async title() {
      return page.currentTitle;
    },
    async goto(url: string) {
      page.currentUrl = url;
      page.currentTitle = `Title:${url}`;
      actions.push({ op: 'goto', url });
    },
    async goBack() {
      actions.push({ op: 'back' });
    },
    async goForward() {
      actions.push({ op: 'forward' });
    },
    async reload() {
      actions.push({ op: 'reload' });
    },
    async bringToFront() {
      actions.push({ op: 'bringToFront' });
    },
    async close() {
      if (page.closed) return;
      page.closed = true;
      for (const fn of listeners.get('close') ?? []) fn();
    },
    isClosed() {
      return page.closed;
    },
    on(event: string, listener: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    locator(selector: string) {
      return makeLocator({ selector });
    },
    getByRole(role: string, opts?: { name?: string; exact?: boolean }) {
      return makeLocator({ role, name: opts?.name, exact: opts?.exact });
    },
    keyboard: {
      async press(key: string) {
        actions.push({ op: 'keyboard.press', key });
      },
    },
    mouse: {
      async wheel(dx: number, dy: number) {
        actions.push({ op: 'mouse.wheel', dx, dy });
      },
    },
    async screenshot(opts?: Record<string, unknown>) {
      actions.push({ op: 'screenshot', opts });
      return Buffer.from('fake-jpeg-bytes');
    },
  };

  return page;
}

function createFakeLauncher() {
  const contexts: FakeContext[] = [];
  let pageSeq = 0;

  const launchPersistentContext = vi.fn(
    async (profileDir: string, launchOptions: Record<string, unknown>) => {
      const listeners = new Map<string, Array<() => void>>();
      const openPages: FakePage[] = [createFakePage(`p-${++pageSeq}`)];
      const ctx: FakeContext = {
        profileDir,
        launchOptions,
        openPages,
        closed: false,
        pages() {
          return openPages.filter((p) => !p.closed);
        },
        async newPage() {
          const next = createFakePage(`p-${++pageSeq}`);
          openPages.push(next);
          return next;
        },
        async close() {
          if (ctx.closed) return;
          ctx.closed = true;
          for (const p of openPages) {
            await p.close();
          }
          for (const fn of listeners.get('close') ?? []) fn();
        },
        on(event: string, listener: () => void) {
          const list = listeners.get(event) ?? [];
          list.push(listener);
          listeners.set(event, list);
        },
      };
      contexts.push(ctx);
      return ctx;
    },
  );

  return { launchPersistentContext, contexts };
}

describe('Cloud Sandbox browser daemon core', () => {
  it('lazily launches headless persistent context at /home/user/.bots-browser, isolates default tabs per thread, and enforces 10-tab cap + http/https guard', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext, contexts } = createFakeLauncher();
    const handler = createBrowserDaemonHandler({ launchPersistentContext });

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

  it('captures Playwright ariaSnapshot with stable refs and executes browser_act actions against resolved refs', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext, contexts } = createFakeLauncher();
    const handler = createBrowserDaemonHandler({ launchPersistentContext });

    await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'goto', url: 'https://app.example.com/login', threadId: 't-1' },
    });

    const page = contexts[0]!.openPages[0]!;
    page.snapshotText = [
      '- heading "Sign in" [level=1]',
      '- textbox "Email"',
      '- button "Continue"',
      '- button "Continue"',
    ].join('\n');

    const snap = await handler.handleRpc({
      method: 'browser_snapshot',
      args: { threadId: 't-1' },
    });
    expect(snap.ok).toBe(true);
    expect(snap.result?.truncated).toBe(false);
    const snapshotText = String(snap.result?.snapshot ?? '');
    expect(snapshotText).toContain('- textbox "Email" [ref=e2]');
    expect(snapshotText).toContain('- button "Continue" [ref=e3]');
    expect(snapshotText).toContain('- button "Continue" [ref=e4]');

    // Fill textbox via ref e2
    const fillRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'fill', ref: 'e2', text: 'alice@example.com', threadId: 't-1' },
    });
    expect(fillRes.ok).toBe(true);
    expect(fillRes.result?.action).toBe('fill');

    // Click second "Continue" button via ref e4 (verifies nth=1 disambiguation)
    const clickRes = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'click', ref: 'e4', threadId: 't-1' },
    });
    expect(clickRes.ok).toBe(true);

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

    // Unknown ref fails cleanly
    const unknownRef = await handler.handleRpc({
      method: 'browser_act',
      args: { action: 'click', ref: 'e999', threadId: 't-1' },
    });
    expect(unknownRef.ok).toBe(false);
    expect(unknownRef.error?.code).toBe('NOT_FOUND');

    expect(page.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ op: 'fill', role: 'textbox', name: 'Email', nth: 0, value: 'alice@example.com' }),
        expect.objectContaining({ op: 'click', role: 'button', name: 'Continue', nth: 1 }),
        expect.objectContaining({ op: 'mouse.wheel', dx: 0, dy: 300 }),
        expect.objectContaining({ op: 'keyboard.press', key: 'Enter' }),
      ]),
    );

    await handler.dispose();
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
    const handler = createBrowserDaemonHandler({ launchPersistentContext });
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
});
