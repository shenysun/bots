import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const EGRESS_GUARD_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/egress-guard.mjs',
);
const BROWSER_HELPERS_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/browser-helpers.mjs',
);

interface LookupRecord {
  address: string;
  family: number;
}

type LookupFn = (
  hostname: string,
  options?: { all?: boolean; verbatim?: boolean },
) => Promise<LookupRecord[]>;

type DialFn = (options: { host: string; port: number }) => net.Socket;

interface RecentBlockRecord {
  host: string;
  target: string;
  method: string;
  reason: string;
  timestampMs: number;
}

interface EgressGuardProxy {
  readonly url: string;
  readonly port: number;
  consumeRecentBlock(hint?: string): RecentBlockRecord | null;
  close(): Promise<void>;
}

interface EgressGuardModule {
  assertSafeNavigationUrl(
    rawUrl: string,
    options?: { lookup?: LookupFn; policy?: 'cloud_sandbox' | 'desktop_metadata_only' },
  ): Promise<void>;
  createEgressGuardProxy(options?: {
    lookup?: LookupFn;
    dial?: DialFn;
    policy?: 'cloud_sandbox' | 'desktop_metadata_only';
  }): Promise<EgressGuardProxy>;
}

interface BrowserHelpersModule {
  BrowserDaemonError: new (code: string, message: string) => Error & {
    code: string;
  };
}

async function loadEgressGuard(): Promise<EgressGuardModule> {
  return (await import(
    pathToFileURL(EGRESS_GUARD_PATH).href
  )) as EgressGuardModule;
}

async function loadBrowserHelpers(): Promise<BrowserHelpersModule> {
  return (await import(
    pathToFileURL(BROWSER_HELPERS_PATH).href
  )) as BrowserHelpersModule;
}

describe('assertSafeNavigationUrl', () => {
  it('throws VALIDATION_ERROR for malformed URLs and non-http(s) schemes', async () => {
    const guard = await loadEgressGuard();
    const { BrowserDaemonError } = await loadBrowserHelpers();
    const lookup = vi.fn<LookupFn>();

    await expect(
      guard.assertSafeNavigationUrl('not-a-url', { lookup }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrowserDaemonError && err.code === 'VALIDATION_ERROR',
    );

    await expect(
      guard.assertSafeNavigationUrl('file:///etc/passwd', { lookup }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrowserDaemonError && err.code === 'VALIDATION_ERROR',
    );

    expect(lookup).not.toHaveBeenCalled();
  });

  it('throws NETWORK_BLOCKED for blocked literal hosts/IPs without invoking lookup', async () => {
    const guard = await loadEgressGuard();
    const { BrowserDaemonError } = await loadBrowserHelpers();
    const lookup = vi.fn<LookupFn>();

    const blockedUrls = [
      'http://127.0.0.1:8080/secret',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:3000/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://0x7f000001/',
    ];

    for (const rawUrl of blockedUrls) {
      await expect(
        guard.assertSafeNavigationUrl(rawUrl, { lookup }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof BrowserDaemonError && err.code === 'NETWORK_BLOCKED',
      );
    }

    expect(lookup).not.toHaveBeenCalled();
  });

  it('resolves hostnames with all:true, verbatim:true and rejects if any resolved IP is blocked', async () => {
    const guard = await loadEgressGuard();
    const { BrowserDaemonError } = await loadBrowserHelpers();

    const mixedLookup = vi.fn<LookupFn>(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);

    await expect(
      guard.assertSafeNavigationUrl('https://dual.example/path', {
        lookup: mixedLookup,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrowserDaemonError && err.code === 'NETWORK_BLOCKED',
    );
    expect(mixedLookup).toHaveBeenCalledWith('dual.example', {
      all: true,
      verbatim: true,
    });

    const v6MetadataLookup = vi.fn<LookupFn>(async () => [
      { address: 'fd00:ec2::254', family: 6 },
    ]);
    await expect(
      guard.assertSafeNavigationUrl('https://imds6.example/', {
        lookup: v6MetadataLookup,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrowserDaemonError && err.code === 'NETWORK_BLOCKED',
    );
  });

  it('allows public hostnames and literal public IPs', async () => {
    const guard = await loadEgressGuard();
    const lookup = vi.fn<LookupFn>(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);

    await expect(
      guard.assertSafeNavigationUrl('https://public.example/ok', { lookup }),
    ).resolves.toBeUndefined();
    expect(lookup).toHaveBeenCalledTimes(1);

    await expect(
      guard.assertSafeNavigationUrl('https://93.184.216.34/direct', { lookup }),
    ).resolves.toBeUndefined();
    // Literal public IP does not require DNS lookup
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

interface ProxyHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendViaHttpProxy(
  proxyPort: number,
  options: {
    method?: string;
    targetUrl: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<ProxyHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: options.method ?? 'GET',
        path: options.targetUrl,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function sendRawToProxy(
  proxyPort: number,
  rawRequest: string,
): Promise<{ statusLine: string; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sepIdx = raw.indexOf('\r\n\r\n');
      const head = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
      const body = sepIdx === -1 ? '' : raw.slice(sepIdx + 4);
      const lines = head.split('\r\n');
      const statusLine = lines[0] ?? '';
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon !== -1) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line
            .slice(colon + 1)
            .trim();
        }
      }
      resolve({ statusLine, headers, body });
    });
  });
}

async function startFixtureServers(): Promise<{
  httpPort: number;
  tcpPort: number;
  close(): Promise<void>;
}> {
  const openSockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy();
    });
  };

  const httpServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const payload = {
        method: req.method,
        url: req.url,
        host: req.headers.host,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Fixture-Seen': 'yes',
      });
      res.end(JSON.stringify(payload));
    });
  });

  httpServer.on('connection', track);
  httpServer.on('upgrade', (req, socket) => {
    track(socket as net.Socket);
    const hasProxyAuth = 'proxy-authorization' in req.headers;
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `X-Fixture-Proxy-Auth-Seen: ${hasProxyAuth ? 'yes' : 'no'}\r\n` +
        `X-Fixture-Host: ${req.headers.host ?? ''}\r\n` +
        '\r\n',
    );
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('ws-echo:'), chunk]));
    });
  });

  const tcpServer = net.createServer((socket) => {
    track(socket);
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('tunnel-echo:'), chunk]));
    });
  });

  await new Promise<void>((resolve) =>
    httpServer.listen(0, '127.0.0.1', () => resolve()),
  );
  await new Promise<void>((resolve) =>
    tcpServer.listen(0, '127.0.0.1', () => resolve()),
  );

  const httpAddr = httpServer.address();
  const tcpAddr = tcpServer.address();
  if (!httpAddr || typeof httpAddr === 'string' || !tcpAddr || typeof tcpAddr === 'string') {
    throw new Error('Failed to bind local fixture servers');
  }

  return {
    httpPort: httpAddr.port,
    tcpPort: tcpAddr.port,
    async close() {
      for (const s of openSockets) {
        if (!s.destroyed) s.destroy();
      }
      openSockets.clear();
      httpServer.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((resolve) => httpServer.close(() => resolve())),
        new Promise<void>((resolve) => tcpServer.close(() => resolve())),
      ]);
    },
  };
}

describe('createEgressGuardProxy', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn().catch(() => undefined);
      }
    }
  });

  it('binds strictly to 127.0.0.1 ephemeral port and supports idempotent close()', async () => {
    const guard = await loadEgressGuard();
    const proxy = await guard.createEgressGuardProxy();
    cleanups.push(() => proxy.close());

    expect(proxy.port).toBeGreaterThan(0);
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`);
    expect(proxy.consumeRecentBlock()).toBeNull();

    await proxy.close();
    await proxy.close();
  });

  it('blocks direct HTTP requests to loopback, private, metadata, IPv6, and hex IPs with 403 + X-Bots-Egress-Blocked: 1', async () => {
    const guard = await loadEgressGuard();
    const dial = vi.fn<DialFn>();
    const lookup = vi.fn<LookupFn>();
    const proxy = await guard.createEgressGuardProxy({ lookup, dial });
    cleanups.push(() => proxy.close());

    const blockedUrls = [
      'http://127.0.0.1:8080/secret',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:3000/admin',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://0x7f000001/',
    ];

    for (const targetUrl of blockedUrls) {
      const res = await sendViaHttpProxy(proxy.port, { targetUrl });
      expect(res.statusCode, `expected 403 for ${targetUrl}`).toBe(403);
      expect(res.headers['x-bots-egress-blocked']).toBe('1');
      const parsed = JSON.parse(res.body) as {
        error?: { code?: string; message?: string };
      };
      expect(parsed.error?.code).toBe('NETWORK_BLOCKED');

      const recorded = proxy.consumeRecentBlock(targetUrl);
      expect(recorded).not.toBeNull();
      expect(recorded?.reason.length).toBeGreaterThan(0);
      expect(proxy.consumeRecentBlock(targetUrl)).toBeNull();
    }

    expect(lookup).not.toHaveBeenCalled();
    expect(dial).not.toHaveBeenCalled();
  });

  it('blocks HTTP and CONNECT when DNS resolves to 127.0.0.1, 169.254.169.254, fd00:ec2::254, or mixed public+private IPs', async () => {
    const guard = await loadEgressGuard();
    const dial = vi.fn<DialFn>();
    const dnsMap: Record<string, LookupRecord[]> = {
      'loopback.example': [{ address: '127.0.0.1', family: 4 }],
      'imds4.example': [{ address: '169.254.169.254', family: 4 }],
      'imds6.example': [{ address: 'fd00:ec2::254', family: 6 }],
      'mixed.example': [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ],
    };
    const lookup = vi.fn<LookupFn>(async (hostname) => {
      const records = dnsMap[hostname];
      if (!records) {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        throw err;
      }
      return records;
    });

    const proxy = await guard.createEgressGuardProxy({ lookup, dial });
    cleanups.push(() => proxy.close());

    for (const host of Object.keys(dnsMap)) {
      const httpRes = await sendViaHttpProxy(proxy.port, {
        targetUrl: `http://${host}/test`,
      });
      expect(httpRes.statusCode, `HTTP ${host}`).toBe(403);
      expect(httpRes.headers['x-bots-egress-blocked']).toBe('1');
      expect(proxy.consumeRecentBlock(host)?.host).toBe(host);

      const connectRes = await sendRawToProxy(
        proxy.port,
        `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`,
      );
      expect(connectRes.statusLine, `CONNECT ${host}`).toContain('403');
      expect(connectRes.headers['x-bots-egress-blocked']).toBe('1');
      expect(proxy.consumeRecentBlock(host)?.method).toBe('CONNECT');
    }

    // DNS failure returns 502 without X-Bots-Egress-Blocked header and never dials
    const nxRes = await sendViaHttpProxy(proxy.port, {
      targetUrl: 'http://nonexistent.invalid/',
    });
    expect(nxRes.statusCode).toBe(502);
    expect(nxRes.headers['x-bots-egress-blocked']).toBeUndefined();
    expect(dial).not.toHaveBeenCalled();
  });

  it('blocks HTTPS CONNECT to literal blocked IPv4/IPv6/hex/decimal/metadata hosts', async () => {
    const guard = await loadEgressGuard();
    const dial = vi.fn<DialFn>();
    const lookup = vi.fn<LookupFn>();
    const proxy = await guard.createEgressGuardProxy({ lookup, dial });
    cleanups.push(() => proxy.close());

    const targets = [
      '127.0.0.1:443',
      '169.254.169.254:443',
      '[::1]:443',
      '[fd00:ec2::254]:443',
      'metadata.google.internal:443',
      '0x7f000001:443',
      '2130706433:443',
    ];

    for (const target of targets) {
      const res = await sendRawToProxy(
        proxy.port,
        `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`,
      );
      expect(res.statusLine, `CONNECT ${target}`).toContain('403');
      expect(res.headers['x-bots-egress-blocked']).toBe('1');
      expect(proxy.consumeRecentBlock()).not.toBeNull();
    }

    expect(lookup).not.toHaveBeenCalled();
    expect(dial).not.toHaveBeenCalled();
  });

  it('prevents DNS rebinding by pinning validated IP on single lookup for both HTTP and CONNECT', async () => {
    const guard = await loadEgressGuard();
    const fixtures = await startFixtureServers();
    cleanups.push(() => fixtures.close());

    const httpCalls: Array<{ host: string; port: number }> = [];
    let httpLookupCount = 0;
    let connectLookupCount = 0;

    const lookup = vi.fn<LookupFn>(async (hostname) => {
      if (hostname === 'rebind-http.example') {
        httpLookupCount += 1;
        return httpLookupCount === 1
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '127.0.0.1', family: 4 }];
      }
      if (hostname === 'rebind-connect.example') {
        connectLookupCount += 1;
        return connectLookupCount === 1
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '127.0.0.1', family: 4 }];
      }
      throw new Error(`Unexpected hostname: ${hostname}`);
    });

    const dial = vi.fn<DialFn>((opts) => {
      httpCalls.push(opts);
      const targetPort = opts.port === 443 ? fixtures.tcpPort : fixtures.httpPort;
      return net.connect({ host: '127.0.0.1', port: targetPort });
    });

    const proxy = await guard.createEgressGuardProxy({ lookup, dial });
    cleanups.push(() => proxy.close());

    // 1st HTTP request resolves once to 93.184.216.34 and dials that exact pinned IP
    const firstHttp = await sendViaHttpProxy(proxy.port, {
      targetUrl: 'http://rebind-http.example/first',
    });
    expect(firstHttp.statusCode).toBe(200);
    expect(httpLookupCount).toBe(1);
    expect(httpCalls[0]).toEqual({ host: '93.184.216.34', port: 80 });

    // 2nd HTTP request gets rebound 127.0.0.1 -> blocked without dialing
    const secondHttp = await sendViaHttpProxy(proxy.port, {
      targetUrl: 'http://rebind-http.example/second',
    });
    expect(secondHttp.statusCode).toBe(403);
    expect(secondHttp.headers['x-bots-egress-blocked']).toBe('1');
    expect(httpCalls).toHaveLength(1);

    // 1st CONNECT resolves once to 93.184.216.34 and tunnels raw bytes over pinned IP
    const tunnelResult = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: proxy.port }, () => {
        socket.write(
          'CONNECT rebind-connect.example:443 HTTP/1.1\r\n' +
            'Host: rebind-connect.example:443\r\n\r\n',
        );
      });
      let established = false;
      let buf = '';
      socket.on('error', reject);
      socket.on('data', (chunk) => {
        if (!established) {
          buf += chunk.toString('utf8');
          const idx = buf.indexOf('\r\n\r\n');
          if (idx !== -1) {
            expect(buf.slice(0, idx)).toContain('200 Connection Established');
            established = true;
            socket.write('hello-tls');
          }
          return;
        }
        const reply = chunk.toString('utf8');
        socket.destroy();
        resolve(reply);
      });
    });
    expect(tunnelResult).toBe('tunnel-echo:hello-tls');
    expect(connectLookupCount).toBe(1);
    expect(httpCalls[1]).toEqual({ host: '93.184.216.34', port: 443 });

    // 2nd CONNECT gets rebound 127.0.0.1 -> blocked without dialing
    const secondConnect = await sendRawToProxy(
      proxy.port,
      'CONNECT rebind-connect.example:443 HTTP/1.1\r\nHost: rebind-connect.example:443\r\n\r\n',
    );
    expect(secondConnect.statusLine).toContain('403');
    expect(secondConnect.headers['x-bots-egress-blocked']).toBe('1');
    expect(httpCalls).toHaveLength(2);
  });

  it('forwards allowed HTTP GET/POST end-to-end while stripping hop-by-hop proxy headers', async () => {
    const guard = await loadEgressGuard();
    const fixtures = await startFixtureServers();
    cleanups.push(() => fixtures.close());

    const lookup = vi.fn<LookupFn>(async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    const dial = vi.fn<DialFn>((opts) => {
      expect(opts.host).toBe('93.184.216.34');
      return net.connect({ host: '127.0.0.1', port: fixtures.httpPort });
    });

    const proxy = await guard.createEgressGuardProxy({ lookup, dial });
    cleanups.push(() => proxy.close());

    const res = await sendViaHttpProxy(proxy.port, {
      method: 'POST',
      targetUrl: 'http://fixture.example:8080/api/echo?ok=1',
      headers: {
        'Content-Type': 'application/json',
        'Proxy-Connection': 'keep-alive',
        'Proxy-Authorization': 'Basic c2VjcmV0',
        'X-Custom-Header': 'preserved',
      },
      body: JSON.stringify({ hello: 'world' }),
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-fixture-seen']).toBe('yes');
    const echoed = JSON.parse(res.body) as {
      method: string;
      url: string;
      host: string;
      headers: Record<string, string | undefined>;
      body: string;
    };
    expect(echoed.method).toBe('POST');
    expect(echoed.url).toBe('/api/echo?ok=1');
    expect(echoed.host).toBe('fixture.example:8080');
    expect(echoed.headers['x-custom-header']).toBe('preserved');
    expect(echoed.headers['proxy-connection']).toBeUndefined();
    expect(echoed.headers['proxy-authorization']).toBeUndefined();
    expect(JSON.parse(echoed.body)).toEqual({ hello: 'world' });
  });

  it('blocks disallowed ws:// Upgrade requests and forwards allowed ws:// Upgrade over pinned IP', async () => {
    const guard = await loadEgressGuard();
    const fixtures = await startFixtureServers();
    cleanups.push(() => fixtures.close());

    const lookup = vi.fn<LookupFn>(async (hostname) => {
      if (hostname === 'ws-ok.example') {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      return [{ address: '169.254.169.254', family: 4 }];
    });
    const dial = vi.fn<DialFn>((opts) => {
      expect(opts.host).toBe('93.184.216.34');
      return net.connect({ host: '127.0.0.1', port: fixtures.httpPort });
    });

    const proxy = await guard.createEgressGuardProxy({ lookup, dial });
    cleanups.push(() => proxy.close());

    // Blocked literal loopback Upgrade
    const blockedWs = await sendRawToProxy(
      proxy.port,
      'GET http://127.0.0.1:8080/ws HTTP/1.1\r\n' +
        'Host: 127.0.0.1:8080\r\n' +
        'Connection: Upgrade\r\n' +
        'Upgrade: websocket\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    expect(blockedWs.statusLine).toContain('403');
    expect(blockedWs.headers['x-bots-egress-blocked']).toBe('1');
    expect(proxy.consumeRecentBlock('127.0.0.1')).not.toBeNull();
    expect(dial).not.toHaveBeenCalled();

    // Allowed Upgrade forwards cleanly, strips Proxy-Authorization, and pipes bytes
    const wsResult = await new Promise<{ head: string; echo: string }>(
      (resolve, reject) => {
        const socket = net.connect(
          { host: '127.0.0.1', port: proxy.port },
          () => {
            socket.write(
              'GET http://ws-ok.example/ws HTTP/1.1\r\n' +
                'Host: ws-ok.example\r\n' +
                'Connection: Upgrade\r\n' +
                'Upgrade: websocket\r\n' +
                'Proxy-Authorization: Basic secret\r\n' +
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
                'Sec-WebSocket-Version: 13\r\n\r\n',
            );
          },
        );
        let head = '';
        let upgraded = false;
        socket.on('error', reject);
        socket.on('data', (chunk) => {
          if (!upgraded) {
            head += chunk.toString('utf8');
            const idx = head.indexOf('\r\n\r\n');
            if (idx !== -1) {
              upgraded = true;
              socket.write('ping-frame');
            }
            return;
          }
          const echo = chunk.toString('utf8');
          socket.destroy();
          resolve({ head, echo });
        });
      },
    );

    expect(wsResult.head).toContain('101 Switching Protocols');
    expect(wsResult.head).toContain('X-Fixture-Proxy-Auth-Seen: no');
    expect(wsResult.head).toContain('X-Fixture-Host: ws-ok.example');
    expect(wsResult.echo).toBe('ws-echo:ping-frame');
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it('bounds recent-block history and closes cleanly even with an active CONNECT tunnel', async () => {
    const guard = await loadEgressGuard();
    const fixtures = await startFixtureServers();
    cleanups.push(() => fixtures.close());

    const lookup = vi.fn<LookupFn>(async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    const dial = vi.fn<DialFn>(() =>
      net.connect({ host: '127.0.0.1', port: fixtures.tcpPort }),
    );

    const proxy = await guard.createEgressGuardProxy({ lookup, dial });
    cleanups.push(() => proxy.close());

    // Emit 80 blocked requests to ensure bounded tracker keeps recent entries without growing unbounded
    for (let i = 0; i < 80; i += 1) {
      const res = await sendViaHttpProxy(proxy.port, {
        targetUrl: `http://127.0.0.1:${10000 + i}/probe`,
      });
      expect(res.statusCode).toBe(403);
    }
    expect(proxy.consumeRecentBlock('unmatched.example')).toBeNull();
    let drained = 0;
    while (proxy.consumeRecentBlock() !== null) {
      drained += 1;
    }
    expect(drained).toBeGreaterThan(0);
    expect(drained).toBeLessThanOrEqual(64);

    // Open an active CONNECT tunnel and verify close() tears it down without hanging
    const tunnelSocket = await new Promise<net.Socket>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: proxy.port }, () => {
        socket.write(
          'CONNECT open.example:443 HTTP/1.1\r\nHost: open.example:443\r\n\r\n',
        );
      });
      socket.on('error', reject);
      socket.once('data', (chunk) => {
        expect(chunk.toString('utf8')).toContain('200 Connection Established');
        resolve(socket);
      });
    });

    const closedEvent = new Promise<void>((resolve) => {
      tunnelSocket.on('close', () => resolve());
      tunnelSocket.on('error', () => resolve());
    });

    await proxy.close();
    await closedEvent;
  });
});
