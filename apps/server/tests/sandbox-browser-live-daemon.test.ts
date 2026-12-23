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
});
