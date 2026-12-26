import type http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { vi } from 'vitest';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);
const BROWSER_CORE_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/browser-core.mjs',
);
const EGRESS_GUARD_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/egress-guard.mjs',
);

export interface FakeLocator {
  click(opts?: { timeout?: number }): Promise<void>;
  fill(value: string, opts?: { timeout?: number }): Promise<void>;
  pressSequentially(text: string, opts?: { timeout?: number }): Promise<void>;
  press(key: string, opts?: { timeout?: number }): Promise<void>;
  selectOption(value: string, opts?: { timeout?: number }): Promise<void>;
  hover(opts?: { timeout?: number }): Promise<void>;
  waitFor(opts?: { state?: string; timeout?: number }): Promise<void>;
}

export interface FakePage {
  readonly id: string;
  currentUrl: string;
  currentTitle: string;
  closed: boolean;
  snapshotText: string;
  screenshotBuffer: Buffer;
  readonly actions: Array<Record<string, unknown>>;
  nextResponse?: unknown;
  evaluateSpy?: ReturnType<typeof vi.fn>;
  url(): string;
  title(): Promise<string>;
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  goBack(opts?: Record<string, unknown>): Promise<unknown>;
  goForward(opts?: Record<string, unknown>): Promise<unknown>;
  reload(opts?: Record<string, unknown>): Promise<unknown>;
  bringToFront(): Promise<void>;
  close(): Promise<void>;
  isClosed(): boolean;
  on(event: string, listener: (...args: unknown[]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
  emit?(event: string, ...args: unknown[]): void;
  mainFrame?(): unknown;
  evaluate?(fn: (...args: unknown[]) => unknown, ...args: unknown[]): Promise<unknown>;
  ariaSnapshot(opts?: { mode?: string; timeout?: number }): Promise<string>;
  getByRef(ref: string): FakeLocator;
  keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
  mouse: { wheel(dx: number, dy: number): Promise<void> };
  screenshot(opts?: Record<string, unknown>): Promise<Buffer>;
}

export interface FakeContext {
  readonly profileDir: string;
  readonly launchOptions: Record<string, unknown>;
  readonly openPages: FakePage[];
  closed: boolean;
  pages(): FakePage[];
  newPage(): Promise<FakePage>;
  newCDPSession?(): Promise<unknown>;
  close(): Promise<void>;
  on(event: string, listener: () => void): void;
}

export interface DaemonRpcResponse {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface BrowserDaemonHandler {
  handleRpc(request: {
    method: string;
    args?: Record<string, unknown>;
  }): Promise<DaemonRpcResponse>;
  startLiveSession(
    cmd: Record<string, unknown>,
    onEvent: (event: Record<string, unknown>) => void,
  ): Promise<{
    sendCommand: (cmd: Record<string, unknown>) => Promise<void>;
    stop: (reason?: string) => Promise<void>;
  }>;
  getHealth(): { ok: boolean; profileDir: string; openTabs: number; running: boolean };
  dispose(): Promise<void>;
}

export interface FakeGuardProxy {
  url: string;
  port: number;
  getBlockSeq?: () => number;
  consumeRecentBlock(
    hint?: string,
    options?: { sinceSeq?: number },
  ): {
    seq?: number;
    host: string;
    target: string;
    method: string;
    reason: string;
    timestampMs: number;
  } | null;
  close(): Promise<void>;
}

export interface BrowserCoreModule {
  readJpegDimensions(buffer: Buffer): { width: number; height: number };
  createBrowserDaemonHandler(options: {
    profileDir?: string;
    maxTabs?: number;
    idleTimeoutMs?: number;
    createGuardProxy?: (
      options?: Record<string, unknown>,
    ) => Promise<FakeGuardProxy>;
    guardProxyOptions?: Record<string, unknown>;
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

export const PUBLIC_DNS_LOOKUP = async () => [
  { address: '93.184.216.34', family: 4 },
];
export const DEFAULT_GUARD_OPTS = { lookup: PUBLIC_DNS_LOOKUP };

export async function loadBrowserCore(): Promise<BrowserCoreModule> {
  return (await import(
    pathToFileURL(BROWSER_CORE_PATH).href
  )) as BrowserCoreModule;
}

export async function loadRealEgressGuardProxyFactory(): Promise<
  (opts?: Record<string, unknown>) => Promise<FakeGuardProxy>
> {
  const mod = (await import(pathToFileURL(EGRESS_GUARD_PATH).href)) as {
    createEgressGuardProxy: (
      opts?: Record<string, unknown>,
    ) => Promise<FakeGuardProxy>;
  };
  return mod.createEgressGuardProxy;
}

function createFakePage(id: string): FakePage {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const actions: Array<Record<string, unknown>> = [];

  const makeLocator = (ref: string): FakeLocator => ({
    async click() {
      actions.push({ op: 'click', ref });
    },
    async fill(value: string) {
      actions.push({ op: 'fill', ref, value });
    },
    async pressSequentially(text: string) {
      actions.push({ op: 'type', ref, text });
    },
    async press(key: string) {
      actions.push({ op: 'press', ref, key });
    },
    async selectOption(value: string) {
      actions.push({ op: 'select', ref, value });
    },
    async hover() {
      actions.push({ op: 'hover', ref });
    },
    async waitFor(opts?: { state?: string; timeout?: number }) {
      actions.push({ op: 'waitFor', ref, state: opts?.state });
    },
  });

  const page: FakePage = {
    id,
    currentUrl: 'about:blank',
    currentTitle: '',
    closed: false,
    snapshotText: '- heading "Example" [level=1] [ref=e1]\n- button "Sign in" [ref=e2]',
    screenshotBuffer: Buffer.from('fake-jpeg-bytes'),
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
      return page.nextResponse;
    },
    async goBack() {
      actions.push({ op: 'back' });
      return page.nextResponse;
    },
    async goForward() {
      actions.push({ op: 'forward' });
      return page.nextResponse;
    },
    async reload() {
      actions.push({ op: 'reload' });
      return page.nextResponse;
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
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((fn) => fn !== listener),
      );
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
    async ariaSnapshot(opts?: { mode?: string; timeout?: number }) {
      actions.push({ op: 'ariaSnapshot', mode: opts?.mode });
      return page.snapshotText;
    },
    getByRef(ref: string) {
      return makeLocator(ref);
    },
    keyboard: {
      async press(key: string) {
        actions.push({ op: 'keyboard.press', key });
      },
      async type(text: string) {
        actions.push({ op: 'keyboard.type', text });
      },
    },
    mouse: {
      async wheel(dx: number, dy: number) {
        actions.push({ op: 'mouse.wheel', dx, dy });
      },
    },
    async screenshot(opts?: Record<string, unknown>) {
      actions.push({ op: 'screenshot', opts });
      return page.screenshotBuffer;
    },
  };

  return page;
}

export function createFakeLauncher() {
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
        async newCDPSession() {
          return {
            on: () => undefined,
            off: () => undefined,
            send: async () => ({}),
            detach: async () => undefined,
          };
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
