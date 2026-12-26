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

interface FakeCdpSession {
  readonly sent: Array<{ method: string; params?: Record<string, unknown> }>;
  detached: boolean;
  emitScreencastFrame(params: {
    data: string;
    sessionId: number;
    metadata: {
      offsetTop: number;
      pageScaleFactor: number;
      deviceWidth: number;
      deviceHeight: number;
      timestamp?: number;
    };
  }): void;
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(event: string, listener: (params: unknown) => void): void;
  off(event: string, listener: (params: unknown) => void): void;
  detach(): Promise<void>;
}

function createFakeCdpSession(): FakeCdpSession {
  const listeners = new Map<string, Array<(params: unknown) => void>>();
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const session: FakeCdpSession = {
    sent,
    detached: false,
    emitScreencastFrame(params) {
      for (const fn of listeners.get('Page.screencastFrame') ?? []) {
        fn(params);
      }
    },
    async send(method, params) {
      sent.push({ method, params });
      return {};
    },
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    off(event, listener) {
      const list = listeners.get(event) ?? [];
      listeners.set(
        event,
        list.filter((fn) => fn !== listener),
      );
    },
    async detach() {
      session.detached = true;
    },
  };
  return session;
}

function createFakePage(id: string) {
  const listeners = new Map<string, Array<() => void>>();
  return {
    id,
    currentUrl: 'https://example.com/login',
    currentTitle: 'Example Login',
    closed: false,
    url() {
      return this.currentUrl;
    },
    async title() {
      return this.currentTitle;
    },
    async goto(url: string) {
      this.currentUrl = url;
    },
    async close() {
      this.closed = true;
      for (const fn of listeners.get('close') ?? []) fn();
    },
    isClosed() {
      return this.closed;
    },
    on(event: string, listener: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    async ariaSnapshot() {
      return '- document: Example Login';
    },
    async screenshot() {
      return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    },
  };
}

function createFakeContext(cdpSession: FakeCdpSession) {
  const initialPage = createFakePage('initial');
  const openPages = [initialPage];
  const listeners = new Map<string, Array<() => void>>();
  let closed = false;
  return {
    openPages,
    get closed() {
      return closed;
    },
    pages() {
      return openPages.filter((p) => !p.closed);
    },
    async newPage() {
      const p = createFakePage(`page-${openPages.length + 1}`);
      openPages.push(p);
      return p;
    },
    async newCDPSession() {
      return cdpSession;
    },
    async close() {
      closed = true;
      for (const fn of listeners.get('close') ?? []) fn();
    },
    on(event: string, listener: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
  };
}

async function loadBrowserCore() {
  return (await import(pathToFileURL(BROWSER_CORE_PATH).href)) as {
    createBrowserDaemonHandler: (options: Record<string, unknown>) => {
      handleRpc: (req: { method: string; args?: Record<string, unknown> }) => Promise<{
        ok: boolean;
        result?: Record<string, unknown>;
        error?: { code: string; message: string };
      }>;
      startLiveSession: (
        cmd: Record<string, unknown>,
        onEvent: (event: Record<string, unknown>) => void,
      ) => Promise<{
        sendCommand: (cmd: Record<string, unknown>) => Promise<void>;
        stop: (reason?: string) => Promise<void>;
      }>;
      getHealth: () => {
        ok: boolean;
        openTabs: number;
        running: boolean;
        liveViewActive: number;
      };
      dispose: () => Promise<void>;
    };
    createBrowserDaemonServer: (handler: unknown) => http.Server;
  };
}

const PUBLIC_GUARD_OPTS = {
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
};

// Minimal valid 1x1 JPEG header + EOI so readJpegDimensions returns width=1, height=1.
const TINY_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x01, 0x00, 0x01, 0x03, 0x01,
  0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]).toString('base64');

describe('browser-core CDP live screencast', () => {
  it('emits ready + JPEG frame metadata, blocks idle close without stalling RPCs, and cleans up via two-phase release', async () => {
    vi.useFakeTimers();
    try {
      const { createBrowserDaemonHandler } = await loadBrowserCore();
      const cdp = createFakeCdpSession();
      const ctx = createFakeContext(cdp);

      const handler = createBrowserDaemonHandler({
        idleTimeoutMs: 500,
        guardProxyOptions: PUBLIC_GUARD_OPTS,
        launchPersistentContext: async () => ctx,
      });

      const navRes = await handler.handleRpc({
        method: 'browser_navigate',
        args: { threadId: 'thread-1', action: 'list_tabs' },
      });
      expect(navRes.ok).toBe(true);
      const tabId = navRes.result!.activeTabId as string;

      const events: Array<Record<string, unknown>> = [];
      const live = await handler.startLiveSession(
        {
          type: 'start',
          liveSessionId: 'live-1',
          threadId: 'thread-1',
          tabId,
          mode: 'view',
        },
        (ev) => events.push(ev),
      );

      expect(handler.getHealth().liveViewActive).toBe(1);
      expect(events[0]).toMatchObject({
        type: 'ready',
        liveSessionId: 'live-1',
        tabId,
        url: 'https://example.com/login',
        title: 'Example Login',
        mode: 'view',
      });
      expect(cdp.sent[0]).toEqual({
        method: 'Page.startScreencast',
        params: {
          format: 'jpeg',
          quality: 60,
          maxWidth: 1280,
          maxHeight: 1280,
          everyNthFrame: 1,
        },
      });

      // Emit a frame and verify metadata
      cdp.emitScreencastFrame({
        data: TINY_JPEG_BASE64,
        sessionId: 42,
        metadata: {
          offsetTop: 24,
          pageScaleFactor: 2,
          deviceWidth: 1280,
          deviceHeight: 720,
          timestamp: 1700000000.5,
        },
      });
      // Wait one microtask for async title/url reads
      await vi.advanceTimersByTimeAsync(10);

      const frameEv = events.find((e) => e.type === 'frame');
      expect(frameEv).toBeDefined();
      expect(frameEv!.meta).toMatchObject({
        seq: 0,
        offsetTop: 24,
        pageScaleFactor: 2,
        deviceWidth: 1280,
        deviceHeight: 720,
        tabId,
        mode: 'view',
        width: 1,
        height: 1,
      });

      // Acknowledge the frame and verify CDP receives Page.screencastFrameAck
      await live.sendCommand({ type: 'ack', seq: 0 });
      expect(cdp.sent).toContainEqual({
        method: 'Page.screencastFrameAck',
        params: { sessionId: 42 },
      });

      // RPCs must not stall while liveViewActive > 0
      const rpcDuringLive = await handler.handleRpc({
        method: 'browser_navigate',
        args: { threadId: 'thread-1', action: 'list_tabs' },
      });
      expect(rpcDuringLive.ok).toBe(true);

      // Advance well past idleTimeoutMs: daemon MUST NOT close while liveViewActive > 0
      await vi.advanceTimersByTimeAsync(2000);
      expect(ctx.closed).toBe(false);
      expect(handler.getHealth().running).toBe(true);

      // Stop live session: two-phase cleanup detaches CDP and clears liveViewActive
      await live.stop('viewer_closed');
      await live.stop('viewer_closed'); // idempotent
      expect(handler.getHealth().liveViewActive).toBe(0);
      expect(cdp.detached).toBe(true);
      expect(events.some((e) => e.type === 'stopped')).toBe(true);

      // After idle timeout with liveViewActive === 0, context closes
      await vi.advanceTimersByTimeAsync(600);
      expect(ctx.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('streams JSONL events over POST /live Unix socket endpoint', async () => {
    const { createBrowserDaemonHandler, createBrowserDaemonServer } =
      await loadBrowserCore();
    const cdp = createFakeCdpSession();
    const ctx = createFakeContext(cdp);
    const handler = createBrowserDaemonHandler({
      idleTimeoutMs: 60_000,
      guardProxyOptions: PUBLIC_GUARD_OPTS,
      launchPersistentContext: async () => ctx,
    });
    const server = createBrowserDaemonServer(handler);
    const sockPath = path.join(
      os.tmpdir(),
      `bots-live-test-${process.pid}-${Date.now()}.sock`,
    );

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const navRes = await handler.handleRpc({
        method: 'browser_navigate',
        args: { threadId: 'thread-1', action: 'list_tabs' },
      });
      const tabId = navRes.result!.activeTabId as string;

      const received: Array<Record<string, unknown>> = [];
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            socketPath: sockPath,
            path: '/live',
            method: 'POST',
            headers: { 'content-type': 'application/x-ndjson' },
          },
          (res) => {
            let buf = '';
            res.on('data', (chunk) => {
              buf += chunk.toString('utf8');
              const lines = buf.split('\n');
              buf = lines.pop() ?? '';
              for (const line of lines) {
                if (!line.trim()) continue;
                const parsed = JSON.parse(line) as Record<string, unknown>;
                received.push(parsed);
                if (parsed.type === 'ready') {
                  cdp.emitScreencastFrame({
                    data: TINY_JPEG_BASE64,
                    sessionId: 7,
                    metadata: {
                      offsetTop: 0,
                      pageScaleFactor: 1,
                      deviceWidth: 1280,
                      deviceHeight: 720,
                    },
                  });
                }
                if (parsed.type === 'frame') {
                  req.write(
                    `${JSON.stringify({ type: 'stop', reason: 'test_done' })}\n`,
                  );
                }
                if (parsed.type === 'stopped') {
                  req.end();
                }
              }
            });
            res.on('end', resolve);
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.write(
          `${JSON.stringify({
            type: 'start',
            liveSessionId: 'live-http-1',
            threadId: 'thread-1',
            tabId,
            mode: 'view',
          })}\n`,
        );
      });

      expect(received.map((e) => e.type)).toEqual(['ready', 'frame', 'stopped']);
      expect(handler.getHealth().liveViewActive).toBe(0);
    } finally {
      await handler.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(sockPath, { force: true });
    }
  });

  it('injects ordered CDP input, rejects cross-Thread tabId access, and enforces tab-level BROWSER_TAKEOVER_ACTIVE lock/release', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const cdp = createFakeCdpSession();
    const ctx = createFakeContext(cdp);
    const handler = createBrowserDaemonHandler({
      idleTimeoutMs: 60_000,
      guardProxyOptions: PUBLIC_GUARD_OPTS,
      launchPersistentContext: async () => ctx,
    });

    try {
      const navRes = await handler.handleRpc({
        method: 'browser_navigate',
        args: { threadId: 'thread-owner', action: 'list_tabs' },
      });
      expect(navRes.ok).toBe(true);
      const tabId = navRes.result!.activeTabId as string;

      // Cross-Thread tabId access via RPC is rejected.
      const crossThreadRpc = await handler.handleRpc({
        method: 'browser_navigate',
        args: { threadId: 'thread-other', tabId, action: 'reload' },
      });
      expect(crossThreadRpc.ok).toBe(false);
      expect(crossThreadRpc.error?.code).toBe('NOT_FOUND');

      // Cross-Thread tabId access via startLiveSession is rejected.
      await expect(
        handler.startLiveSession(
          {
            type: 'start',
            liveSessionId: 'live-cross',
            threadId: 'thread-other',
            tabId,
            mode: 'takeover',
          },
          () => {},
        ),
      ).rejects.toThrow();

      // Owner opens takeover live session -> acquires tab-level lock.
      const events: Array<Record<string, unknown>> = [];
      const live = await handler.startLiveSession(
        {
          type: 'start',
          liveSessionId: 'live-takeover',
          threadId: 'thread-owner',
          tabId,
          mode: 'takeover',
        },
        (ev) => events.push(ev),
      );

      // Concurrent Bot browser_act / browser_navigate on the locked tab fail fast with BROWSER_TAKEOVER_ACTIVE.
      const actDuringTakeover = await handler.handleRpc({
        method: 'browser_act',
        args: { threadId: 'thread-owner', tabId, action: 'click', selector: '#ok' },
      });
      expect(actDuringTakeover.ok).toBe(false);
      expect(actDuringTakeover.error?.code).toBe('BROWSER_TAKEOVER_ACTIVE');

      const navDuringTakeover = await handler.handleRpc({
        method: 'browser_navigate',
        args: {
          threadId: 'thread-owner',
          tabId,
          action: 'goto',
          url: 'https://example.com/other',
        },
      });
      expect(navDuringTakeover.ok).toBe(false);
      expect(navDuringTakeover.error?.code).toBe('BROWSER_TAKEOVER_ACTIVE');

      // list_tabs still works while locked.
      const listDuringTakeover = await handler.handleRpc({
        method: 'browser_navigate',
        args: { threadId: 'thread-owner', action: 'list_tabs' },
      });
      expect(listDuringTakeover.ok).toBe(true);

      // Ordered mouse, wheel, keyboard, and insertText commands reach CDP in exact order.
      cdp.sent.length = 0;
      await live.sendCommand({
        type: 'input_mouse',
        event: 'move',
        x: 100,
        y: 120,
        button: 'none',
        clickCount: 0,
      });
      await live.sendCommand({
        type: 'input_mouse',
        event: 'click',
        x: 100,
        y: 120,
        button: 'left',
        clickCount: 1,
        modifiers: 2,
      });
      await live.sendCommand({
        type: 'input_wheel',
        x: 100,
        y: 120,
        deltaX: 0,
        deltaY: 240,
      });
      await live.sendCommand({
        type: 'input_key',
        event: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        text: '\r',
      });
      await live.sendCommand({
        type: 'input_key',
        event: 'keyUp',
        key: 'Enter',
        code: 'Enter',
      });
      await live.sendCommand({
        type: 'input_text',
        text: 'hello@example.com',
      });

      expect(cdp.sent).toEqual([
        {
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mouseMoved', x: 100, y: 120, button: 'none' },
        },
        {
          method: 'Input.dispatchMouseEvent',
          params: {
            type: 'mousePressed',
            x: 100,
            y: 120,
            button: 'left',
            clickCount: 1,
            modifiers: 2,
          },
        },
        {
          method: 'Input.dispatchMouseEvent',
          params: {
            type: 'mouseReleased',
            x: 100,
            y: 120,
            button: 'left',
            clickCount: 1,
            modifiers: 2,
          },
        },
        {
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mouseWheel', x: 100, y: 120, deltaX: 0, deltaY: 240 },
        },
        {
          method: 'Input.dispatchKeyEvent',
          params: { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' },
        },
        {
          method: 'Input.dispatchKeyEvent',
          params: { type: 'keyUp', key: 'Enter', code: 'Enter' },
        },
        {
          method: 'Input.insertText',
          params: { text: 'hello@example.com' },
        },
      ]);

      // Downgrade to view releases lock and rejects further input.
      cdp.sent.length = 0;
      await live.sendCommand({ type: 'set_mode', mode: 'view' });
      await live.sendCommand({ type: 'input_text', text: 'should-be-blocked' });
      expect(cdp.sent).toEqual([]);
      expect(
        events.some((e) => e.type === 'error' && e.code === 'VALIDATION_ERROR'),
      ).toBe(true);

      const navAfterDowngrade = await handler.handleRpc({
        method: 'browser_navigate',
        args: {
          threadId: 'thread-owner',
          tabId,
          action: 'goto',
          url: 'https://example.com/after',
        },
      });
      expect(navAfterDowngrade.ok).toBe(true);

      // Re-acquire takeover and release on stop.
      await live.sendCommand({ type: 'set_mode', mode: 'takeover' });
      const lockedAgain = await handler.handleRpc({
        method: 'browser_navigate',
        args: {
          threadId: 'thread-owner',
          tabId,
          action: 'goto',
          url: 'https://example.com/blocked-again',
        },
      });
      expect(lockedAgain.ok).toBe(false);
      expect(lockedAgain.error?.code).toBe('BROWSER_TAKEOVER_ACTIVE');

      await live.stop('handoff_settled');
      const unlockedAfterStop = await handler.handleRpc({
        method: 'browser_navigate',
        args: {
          threadId: 'thread-owner',
          tabId,
          action: 'goto',
          url: 'https://example.com/unlocked',
        },
      });
      expect(unlockedAfterStop.ok).toBe(true);
    } finally {
      await handler.dispose();
    }
  });

  it('decodes multi-byte UTF-8 JSONL commands split across raw byte boundaries over POST /live', async () => {
    const { createBrowserDaemonHandler, createBrowserDaemonServer } =
      await loadBrowserCore();
    const cdp = createFakeCdpSession();
    const ctx = createFakeContext(cdp);
    const handler = createBrowserDaemonHandler({
      idleTimeoutMs: 60_000,
      guardProxyOptions: PUBLIC_GUARD_OPTS,
      launchPersistentContext: async () => ctx,
    });
    const server = createBrowserDaemonServer(handler);
    const sockPath = path.join(
      os.tmpdir(),
      `bots-live-utf8-${process.pid}-${Date.now()}.sock`,
    );

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const navRes = await handler.handleRpc({
        method: 'browser_navigate',
        args: { threadId: 'thread-utf8', action: 'list_tabs' },
      });
      const tabId = navRes.result!.activeTabId as string;

      const textValue = '你好🚀';
      const cmdBuf = Buffer.from(
        `${JSON.stringify({ type: 'input_text', text: textValue })}\n${JSON.stringify({ type: 'stop', reason: 'done' })}\n`,
        'utf8',
      );
      // Split squarely inside the 3-byte UTF-8 encoding of '你'
      const splitIdx = cmdBuf.indexOf(Buffer.from('你', 'utf8')) + 1;

      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            socketPath: sockPath,
            path: '/live',
            method: 'POST',
            headers: { 'content-type': 'application/x-ndjson' },
          },
          (res) => {
            res.resume();
            res.on('end', resolve);
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.write(
          `${JSON.stringify({
            type: 'start',
            liveSessionId: 'live-utf8',
            threadId: 'thread-utf8',
            tabId,
            mode: 'takeover',
          })}\n`,
        );
        req.write(cmdBuf.subarray(0, splitIdx));
        setTimeout(() => {
          req.write(cmdBuf.subarray(splitIdx));
          req.end();
        }, 10);
      });

      expect(cdp.sent).toContainEqual({
        method: 'Input.insertText',
        params: { text: textValue },
      });
      expect(handler.getHealth().liveViewActive).toBe(0);
    } finally {
      await handler.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(sockPath, { force: true });
    }
  });
});
