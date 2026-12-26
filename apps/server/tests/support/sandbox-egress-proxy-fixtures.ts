import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../..',
);
const EGRESS_GUARD_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/egress-guard.mjs',
);
const BROWSER_HELPERS_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/browser-helpers.mjs',
);

export interface LookupRecord {
  address: string;
  family: number;
}

export type LookupFn = (
  hostname: string,
  options?: { all?: boolean; verbatim?: boolean },
) => Promise<LookupRecord[]>;

export type DialFn = (options: { host: string; port: number }) => net.Socket;

export interface RecentBlockRecord {
  seq: number;
  host: string;
  target: string;
  method: string;
  reason: string;
  timestampMs: number;
}

export interface EgressGuardProxy {
  readonly url: string;
  readonly port: number;
  getBlockSeq(): number;
  consumeRecentBlock(
    hint?: string,
    options?: { sinceSeq?: number },
  ): RecentBlockRecord | null;
  close(): Promise<void>;
}

export interface EgressGuardModule {
  assertSafeNavigationUrl(
    rawUrl: string,
    options?: {
      lookup?: LookupFn;
      policy?: 'cloud_sandbox' | 'desktop_metadata_only';
    },
  ): Promise<void>;
  createEgressGuardProxy(options?: {
    lookup?: LookupFn;
    dial?: DialFn;
    policy?: 'cloud_sandbox' | 'desktop_metadata_only';
  }): Promise<EgressGuardProxy>;
}

export interface BrowserHelpersModule {
  BrowserDaemonError: new (code: string, message: string) => Error & {
    code: string;
  };
}

export async function loadEgressGuard(): Promise<EgressGuardModule> {
  return (await import(
    pathToFileURL(EGRESS_GUARD_PATH).href
  )) as EgressGuardModule;
}

export async function loadBrowserHelpers(): Promise<BrowserHelpersModule> {
  return (await import(
    pathToFileURL(BROWSER_HELPERS_PATH).href
  )) as BrowserHelpersModule;
}

export interface ProxyHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export function sendViaHttpProxy(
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

export function sendRawToProxy(
  proxyPort: number,
  rawRequest: string,
): Promise<{
  statusLine: string;
  headers: Record<string, string>;
  body: string;
}> {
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

export async function startFixtureServers(): Promise<{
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
  if (
    !httpAddr ||
    typeof httpAddr === 'string' ||
    !tcpAddr ||
    typeof tcpAddr === 'string'
  ) {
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
