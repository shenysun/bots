import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, expect, test } from '@playwright/test';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const BROWSER_CORE_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/browser-core.mjs',
);
const EGRESS_GUARD_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/egress-guard.mjs',
);

const PUBLIC_TEST_IP = '93.184.216.34';

interface LookupRecord {
  address: string;
  family: number;
}

type LookupFn = (
  hostname: string,
  options?: { all?: boolean; verbatim?: boolean },
) => Promise<LookupRecord[]>;

type DialFn = (options: { host: string; port: number }) => net.Socket;

interface DaemonRpcResponse {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

interface LiveSessionHandle {
  sendCommand(cmd: Record<string, unknown>): Promise<void>;
  stop(reason?: string): Promise<void>;
}

interface BrowserDaemonHandler {
  handleRpc(request: {
    method: string;
    args?: Record<string, unknown>;
  }): Promise<DaemonRpcResponse>;
  startLiveSession(
    cmd: Record<string, unknown>,
    onEvent: (event: Record<string, unknown>) => void,
  ): Promise<LiveSessionHandle>;
  getHealth(): {
    ok: boolean;
    profileDir: string;
    openTabs: number;
    running: boolean;
    liveViewActive: number;
  };
  dispose(): Promise<void>;
}

interface BrowserCoreModule {
  createBrowserDaemonHandler(options: {
    profileDir?: string;
    idleTimeoutMs?: number;
    createGuardProxy?: (options?: Record<string, unknown>) => Promise<unknown>;
    guardProxyOptions?: { lookup?: LookupFn; dial?: DialFn };
    launchPersistentContext: (
      profileDir: string,
      options: {
        headless?: boolean;
        viewport?: { width: number; height: number };
        proxy?: { server: string; bypass?: string };
      },
    ) => Promise<unknown>;
  }): BrowserDaemonHandler;
}

interface EgressGuardModule {
  createEgressGuardProxy(options?: {
    lookup?: LookupFn;
    dial?: DialFn;
  }): Promise<unknown>;
}

interface LocalServerHandle {
  readonly port: number;
  close(): Promise<void>;
}

interface CanaryServerHandle extends LocalServerHandle {
  readonly hits: string[];
}

function extractRef(snapshot: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`"${escaped}"[^\\n]*\\[ref=([a-z0-9]+)\\]`).exec(
    snapshot,
  );
  expect(
    match?.[1],
    `Expected ARIA ref for "${label}" in snapshot:\n${snapshot}`,
  ).toBeTruthy();
  return match![1]!;
}

async function startCanaryServer(): Promise<CanaryServerHandle> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`HTTP ${req.method ?? 'GET'} ${req.url ?? '/'}`);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('CANARY_SECRET_REACHED');
  });

  server.on('upgrade', (req, socket) => {
    hits.push(`UPGRADE ${req.url ?? '/'}`);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n\r\n',
    );
    socket.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local canary server.');
  }

  return {
    port: addr.port,
    hits,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startFixtureServer(canaryPort: number): Promise<LocalServerHandle> {
  const swScript = `
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname === '/sw-ssrf-probe') {
    const target = url.searchParams.get('target') || '';
    event.respondWith(
      fetch(target)
        .then((res) => new Response(JSON.stringify({ viaSw: true, ok: res.ok, status: res.status }), {
          headers: { 'Content-Type': 'application/json' },
        }))
        .catch((err) => new Response(JSON.stringify({ viaSw: true, ok: false, error: String(err) }), {
          headers: { 'Content-Type': 'application/json' },
        }))
    );
  }
});
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Cloud Sandbox Egress Fixture</title>
</head>
<body>
  <main>
    <h1>Cloud Sandbox Egress Fixture</h1>
    <p id="img-status">IMG_PENDING</p>
    <p id="fetch-status">FETCH_PENDING</p>
    <p id="ws-status">WS_PENDING</p>
    <p id="sw-status">SW_PENDING</p>
    <img id="blocked-img" src="http://127.0.0.1:${canaryPort}/pixel.png" alt="blocked" />
    <a href="http://127.0.0.1:${canaryPort}/click-secret">Blocked Loopback Link</a>
    <a href="https://127.0.0.1:443/click-tls">Blocked HTTPS Link</a>
  </main>
  <script>
    (function () {
      const img = document.getElementById('blocked-img');
      const imgStatus = document.getElementById('img-status');
      const markImg = (label) => { imgStatus.textContent = label; };
      img.addEventListener('load', () => markImg('IMG_LOADED'));
      img.addEventListener('error', () => markImg('IMG_BLOCKED'));
      if (img.complete) {
        markImg(img.naturalWidth > 0 ? 'IMG_LOADED' : 'IMG_BLOCKED');
      }

      fetch('http://127.0.0.1:${canaryPort}/fetch-secret')
        .then((res) => {
          document.getElementById('fetch-status').textContent = res.ok
            ? 'FETCH_ALLOWED'
            : 'FETCH_BLOCKED_' + res.status;
        })
        .catch(() => {
          document.getElementById('fetch-status').textContent = 'FETCH_BLOCKED_ERR';
        });

      try {
        const ws = new WebSocket('ws://127.0.0.1:${canaryPort}/ws');
        let settled = false;
        ws.addEventListener('open', () => {
          if (settled) return;
          settled = true;
          document.getElementById('ws-status').textContent = 'WS_OPENED';
          ws.close();
        });
        const markWsBlocked = () => {
          if (settled) return;
          settled = true;
          document.getElementById('ws-status').textContent = 'WS_BLOCKED';
        };
        ws.addEventListener('error', markWsBlocked);
        ws.addEventListener('close', markWsBlocked);
      } catch (_err) {
        document.getElementById('ws-status').textContent = 'WS_BLOCKED';
      }

      (async () => {
        const swEl = document.getElementById('sw-status');
        if (!('serviceWorker' in navigator)) {
          swEl.textContent = 'SW_UNSUPPORTED';
          return;
        }
        try {
          await navigator.serviceWorker.register('/sw.js');
          await navigator.serviceWorker.ready;
          if (!navigator.serviceWorker.controller) {
            await new Promise((resolve) => {
              navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
            });
          }
          const probeRes = await fetch(
            '/sw-ssrf-probe?target=' + encodeURIComponent('http://127.0.0.1:${canaryPort}/sw-secret'),
          );
          const data = await probeRes.json();
          swEl.textContent =
            data && data.viaSw === true && data.ok === false
              ? 'SW_BLOCKED'
              : 'SW_UNEXPECTED_' + JSON.stringify(data);
        } catch (err) {
          swEl.textContent = 'SW_ERR_' + String(err);
        }
      })();
    })();
  </script>
</body>
</html>
`;

  const tallHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Tall Fixture Page</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f4;">
  <div style="width:1280px;height:1600px;background:linear-gradient(#1f2937,#3b82f6);">
    <h1 style="color:#fff;padding:24px;">Tall Smoke Page</h1>
  </div>
</body>
</html>
`;

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://fixture.example').pathname;
    if (pathname === '/redirect-loopback') {
      res.writeHead(302, { Location: `http://127.0.0.1:${canaryPort}/redirected` });
      res.end();
      return;
    }
    if (pathname === '/redirect-imds') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (pathname === '/redirect-https-loopback') {
      res.writeHead(302, { Location: `https://127.0.0.1:${canaryPort}/tls-secret` });
      res.end();
      return;
    }
    if (pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(swScript);
      return;
    }
    if (pathname === '/sw-ssrf-probe') {
      // Only reached if Service Worker failed to intercept.
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ viaSw: false, ok: false }));
      return;
    }
    if (pathname === '/tall') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(tallHtml);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local fixture server.');
  }

  return {
    port: addr.port,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test.describe('Cloud Sandbox Headless Chromium SSRF Egress Guard', () => {
  test('enforces unmodified cloud_sandbox policy across direct, 302, CONNECT, DNS rebinding, subresource, WS, Service Worker, browser_act, and screenshot/Live View smoke', async () => {
    const [{ createBrowserDaemonHandler }, { createEgressGuardProxy }] =
      (await Promise.all([
        import(pathToFileURL(BROWSER_CORE_PATH).href),
        import(pathToFileURL(EGRESS_GUARD_PATH).href),
      ])) as [BrowserCoreModule, EgressGuardModule];

    const profileDir = mkdtempSync(path.join(tmpdir(), 'bots-e2e-cloud-egress-'));
    const canary = await startCanaryServer();
    const fixture = await startFixtureServer(canary.port);

    let rebindLookups = 0;
    let pinnedRebound = false;
    const dialLog: Array<{ host: string; port: number }> = [];
    let launchCount = 0;

    const lookup: LookupFn = async (hostname) => {
      if (hostname === 'fixture.example') {
        return [{ address: PUBLIC_TEST_IP, family: 4 }];
      }
      if (hostname === 'rebind.example') {
        rebindLookups += 1;
        // 1st lookup (pre-nav check) sees public IP; subsequent lookups (proxy) rebind to loopback.
        return rebindLookups === 1
          ? [{ address: PUBLIC_TEST_IP, family: 4 }]
          : [{ address: '127.0.0.1', family: 4 }];
      }
      if (hostname === 'pinned.example') {
        return pinnedRebound
          ? [{ address: '127.0.0.1', family: 4 }]
          : [{ address: PUBLIC_TEST_IP, family: 4 }];
      }
      throw Object.assign(new Error(`ENOTFOUND ${hostname}`), {
        code: 'ENOTFOUND',
      });
    };

    const dial: DialFn = (opts) => {
      dialLog.push({ host: opts.host, port: opts.port });
      expect(opts.host).toBe(PUBLIC_TEST_IP);
      return net.connect({ host: '127.0.0.1', port: fixture.port });
    };

    const handler = createBrowserDaemonHandler({
      profileDir,
      idleTimeoutMs: 60_000,
      createGuardProxy: createEgressGuardProxy,
      guardProxyOptions: { lookup, dial },
      launchPersistentContext: (dir, opts) => {
        launchCount += 1;
        expect(opts.proxy?.bypass).toBe('<-loopback>');
        return chromium.launchPersistentContext(dir, {
          headless: true,
          channel: 'chromium',
          viewport: opts.viewport,
          proxy: opts.proxy,
          args: [
            '--no-sandbox',
            '--disable-dev-shm-usage',
            '--unsafely-treat-insecure-origin-as-secure=http://fixture.example',
          ],
        });
      },
    });

    const threadId = 'cloud-egress-t1';

    try {
      // 1. Direct loopback and cloud metadata URLs fail fast with NETWORK_BLOCKED before launching Chromium.
      for (const directBlocked of [
        `http://127.0.0.1:${canary.port}/direct`,
        `http://localhost:${canary.port}/direct`,
        `http://[::1]:${canary.port}/direct`,
        'http://169.254.169.254/latest/meta-data/',
      ]) {
        const res = await handler.handleRpc({
          method: 'browser_navigate',
          args: { action: 'goto', url: directBlocked, threadId },
        });
        expect(res, `direct ${directBlocked}`).toMatchObject({
          ok: false,
          error: { code: 'NETWORK_BLOCKED' },
        });
      }
      expect(launchCount).toBe(0);

      // 2. HTTP 302 redirects from fixture.example to 127.0.0.1 and 169.254.169.254 are blocked and reset to about:blank.
      for (const redirectUrl of [
        'http://fixture.example/redirect-loopback',
        'http://fixture.example/redirect-imds',
      ]) {
        const res = await handler.handleRpc({
          method: 'browser_navigate',
          args: { action: 'goto', url: redirectUrl, threadId },
        });
        expect(res, `redirect ${redirectUrl}`).toMatchObject({
          ok: false,
          error: { code: 'NETWORK_BLOCKED' },
        });
        const tabsAfter = await handler.handleRpc({
          method: 'browser_navigate',
          args: { action: 'list_tabs', threadId },
        });
        expect(tabsAfter.ok).toBe(true);
        expect(tabsAfter.result?.url).toBe('about:blank');
      }
      expect(launchCount).toBe(1);

      // 3. HTTPS CONNECT to blocked host/IP (both direct and via 302 -> https://127.0.0.1) returns NETWORK_BLOCKED.
      for (const httpsBlocked of [
        `https://127.0.0.1:${canary.port}/direct-tls`,
        'https://169.254.169.254/latest/meta-data/',
        'http://fixture.example/redirect-https-loopback',
      ]) {
        const res = await handler.handleRpc({
          method: 'browser_navigate',
          args: { action: 'goto', url: httpsBlocked, threadId },
        });
        expect(res, `https ${httpsBlocked}`).toMatchObject({
          ok: false,
          error: { code: 'NETWORK_BLOCKED' },
        });
      }

      // 4. DNS rebinding: 2nd lookup returning 127.0.0.1 is blocked, while initial load dials exact pinned IP.
      const rebindRes = await handler.handleRpc({
        method: 'browser_navigate',
        args: { action: 'goto', url: 'http://rebind.example/', threadId },
      });
      expect(rebindRes, JSON.stringify(rebindRes)).toMatchObject({
        ok: false,
        error: { code: 'NETWORK_BLOCKED' },
      });
      expect(rebindLookups).toBeGreaterThanOrEqual(2);

      const pinnedLoad = await handler.handleRpc({
        method: 'browser_navigate',
        args: { action: 'goto', url: 'http://pinned.example/tall', threadId },
      });
      expect(pinnedLoad.ok).toBe(true);
      expect(dialLog.some((d) => d.host === PUBLIC_TEST_IP && d.port === 80)).toBe(
        true,
      );

      pinnedRebound = true;
      const pinnedReload = await handler.handleRpc({
        method: 'browser_navigate',
        args: { action: 'reload', threadId },
      });
      expect(pinnedReload).toMatchObject({
        ok: false,
        error: { code: 'NETWORK_BLOCKED' },
      });

      // 5, 6, 7. Load fixture.example: verify subresource fetch()/<img>, WebSocket, and Service Worker fetch to 127.0.0.1 are blocked.
      const navFixture = await handler.handleRpc({
        method: 'browser_navigate',
        args: { action: 'goto', url: 'http://fixture.example/', threadId },
      });
      expect(navFixture.ok).toBe(true);

      await expect
        .poll(async () => {
          const snap = await handler.handleRpc({
            method: 'browser_snapshot',
            args: { threadId },
          });
          return String(snap.result?.snapshot ?? '');
        })
        .toContain('IMG_BLOCKED');

      await expect
        .poll(async () => {
          const snap = await handler.handleRpc({
            method: 'browser_snapshot',
            args: { threadId },
          });
          return String(snap.result?.snapshot ?? '');
        })
        .toMatch(/FETCH_BLOCKED_/);

      await expect
        .poll(async () => {
          const snap = await handler.handleRpc({
            method: 'browser_snapshot',
            args: { threadId },
          });
          return String(snap.result?.snapshot ?? '');
        })
        .toContain('WS_BLOCKED');

      await expect
        .poll(async () => {
          const snap = await handler.handleRpc({
            method: 'browser_snapshot',
            args: { threadId },
          });
          return String(snap.result?.snapshot ?? '');
        })
        .toContain('SW_BLOCKED');

      // 8. browser_act click triggering navigation to blocked HTTP and HTTPS targets surfaces NETWORK_BLOCKED.
      const snapForClick = await handler.handleRpc({
        method: 'browser_snapshot',
        args: { threadId },
      });
      const httpLinkRef = extractRef(
        String(snapForClick.result?.snapshot ?? ''),
        'Blocked Loopback Link',
      );
      const clickHttpRes = await handler.handleRpc({
        method: 'browser_act',
        args: { action: 'click', ref: httpLinkRef, threadId },
      });
      expect(clickHttpRes).toMatchObject({
        ok: false,
        error: { code: 'NETWORK_BLOCKED' },
      });
      const afterHttpClick = await handler.handleRpc({
        method: 'browser_navigate',
        args: { action: 'list_tabs', threadId },
      });
      expect(afterHttpClick.result?.url).toBe('about:blank');

      // Return to fixture and test clicking a blocked HTTPS link (CONNECT 403).
      expect(
        (
          await handler.handleRpc({
            method: 'browser_navigate',
            args: { action: 'goto', url: 'http://fixture.example/', threadId },
          })
        ).ok,
      ).toBe(true);
      const snapForHttpsClick = await handler.handleRpc({
        method: 'browser_snapshot',
        args: { threadId },
      });
      const httpsLinkRef = extractRef(
        String(snapForHttpsClick.result?.snapshot ?? ''),
        'Blocked HTTPS Link',
      );
      const clickHttpsRes = await handler.handleRpc({
        method: 'browser_act',
        args: { action: 'click', ref: httpsLinkRef, threadId },
      });
      expect(clickHttpsRes).toMatchObject({
        ok: false,
        error: { code: 'NETWORK_BLOCKED' },
      });

      // 9. Smoke check: screenshot resize via data: URL (1280x1600 -> height 1280) and Live View CDP attach succeed with proxy active.
      const navTall = await handler.handleRpc({
        method: 'browser_navigate',
        args: { action: 'goto', url: 'http://fixture.example/tall', threadId },
      });
      expect(navTall.ok).toBe(true);
      const tabId = String(navTall.result?.activeTabId ?? '');

      const shot = await handler.handleRpc({
        method: 'browser_screenshot',
        args: { fullPage: true, threadId },
      });
      expect(shot.ok).toBe(true);
      expect(shot.result?.mimeType).toBe('image/jpeg');
      expect(shot.result?.height).toBe(1280);
      expect(Number(shot.result?.width ?? 0)).toBeGreaterThan(0);
      expect(Number(shot.result?.width ?? 0)).toBeLessThan(1280);

      const liveEvents: Array<Record<string, unknown>> = [];
      const liveSession = await handler.startLiveSession(
        {
          type: 'start',
          liveSessionId: 'egress-live-smoke',
          threadId,
          tabId,
          mode: 'view',
        },
        (ev) => liveEvents.push(ev),
      );
      expect(liveEvents[0]).toMatchObject({
        type: 'ready',
        liveSessionId: 'egress-live-smoke',
        tabId,
        mode: 'view',
      });
      await liveSession.stop('smoke_done');
      expect(handler.getHealth().liveViewActive).toBe(0);

      // Final invariant: zero HTTP/WS requests ever reached the local loopback canary server.
      expect(canary.hits).toEqual([]);
    } finally {
      await handler.dispose();
      await fixture.close();
      await canary.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});
