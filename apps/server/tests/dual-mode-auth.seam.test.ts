import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  createBotsClient,
  type BotsClient,
  type PlatformBridge,
  type WebSocketLike,
} from '@bots/client-core';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { WsTicketStore } from '../src/auth/ws-ticket-store.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';

/**
 * Pure Bearer-token PlatformBridge: never reads or sends HTTP Cookies,
 * proving Electron / native hosts work 100% cookie-free.
 */
function createPureBearerBridge(initialToken: string | null = null): {
  bridge: PlatformBridge;
  getStoredToken: () => string | null;
} {
  let storedToken = initialToken;
  const storageMap = new Map<string, string>();

  const bridge: PlatformBridge = {
    sessionToken: {
      get: () => storedToken,
      set: (token) => {
        storedToken = token;
      },
      clear: () => {
        storedToken = null;
      },
    },
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete('cookie');
      return globalThis.fetch(input, {
        ...init,
        headers,
      });
    },
    createWebSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    storage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => {
        storageMap.set(k, v);
      },
      removeItem: (k) => {
        storageMap.delete(k);
      },
    },
    randomUUID: () => randomUUID(),
  };

  return {
    bridge,
    getStoredToken: () => storedToken,
  };
}

function waitForCloseCode(ws: WebSocket): Promise<number> {
  return new Promise<number>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve(4001);
      return;
    }
    ws.once('close', (code) => resolve(code));
  });
}

describe('Primary Seam: Dual-Mode Auth (Cookie + Bearer) & Scoped Single-Use Tickets', () => {
  const cleanupClients: BotsClient[] = [];
  let serverCtx: BotsServerContext | null = null;

  afterEach(async () => {
    for (const c of cleanupClients) {
      c.dispose();
    }
    cleanupClients.length = 0;
    if (serverCtx) {
      await serverCtx.app.close();
      serverCtx = null;
    }
  });

  async function startTestServer(wsTicketStore?: WsTicketStore) {
    const mysqlUrl = process.env.BOTS_TEST_MYSQL_URL;
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-must-be-long-enough',
      ENABLE_DEV_LOGIN: 'true',
      ...(mysqlUrl ? { MYSQL_URL: mysqlUrl } : {}),
    });

    const repository = mysqlUrl
      ? new MySqlBotsRepository(mysqlUrl)
      : new InMemoryBotsRepository();

    serverCtx = await buildServer({ env, repository, wsTicketStore });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = serverCtx.app.server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      machineWsUrl: `ws://127.0.0.1:${addr.port}/ws/machine`,
      env,
    };
  }

  it('defaults WS_TICKET_TTL_MS to 60 seconds and enforces 60s expiry + single-use + purpose isolation', async () => {
    let nowMs = 1_700_000_000_000;
    const ticketStore = new WsTicketStore(60_000, () => nowMs);
    const { baseUrl, wsUrl, machineWsUrl, env } =
      await startTestServer(ticketStore);

    expect(env.WS_TICKET_TTL_MS).toBe(60_000);

    // Register and capture Bearer token from JSON body (while Set-Cookie is also present for Web)
    const email = `desktop-${Date.now()}@example.com`;
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'password123',
        displayName: 'Desktop User',
      }),
    });
    expect(regRes.status).toBe(201);
    expect(regRes.headers.get('set-cookie')).toContain('bots_session=');
    expect(regRes.headers.get('cache-control')).toBe('no-store');
    const regBody = (await regRes.json()) as {
      user: { id: string };
      sessionToken?: string;
    };
    expect(typeof regBody.sessionToken).toBe('string');
    const bearer = `Bearer ${regBody.sessionToken!}`;

    // 1. Issue client ticket via Bearer (no cookie) -> rejected on /ws/machine!
    const clientTicketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        authorization: bearer,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(clientTicketRes.status).toBe(200);
    const clientTicketBody = (await clientTicketRes.json()) as {
      ticket: string;
      purpose?: string;
    };
    expect(clientTicketBody.purpose).toBe('client');

    const badMachineWs = new WebSocket(
      `${machineWsUrl}?ticket=${encodeURIComponent(clientTicketBody.ticket)}`,
    );
    expect(await waitForCloseCode(badMachineWs)).toBe(4001);

    // Single-use: even the cross-channel attempt consumed that ticket, so /ws also rejects it!
    const replayClientWs = new WebSocket(
      `${wsUrl}?ticket=${encodeURIComponent(clientTicketBody.ticket)}`,
    );
    expect(await waitForCloseCode(replayClientWs)).toBe(4001);

    // 2. Issue machine ticket via Bearer -> rejected on /ws!
    const machineTicketRes = await fetch(`${baseUrl}/api/auth/machine-ticket`, {
      method: 'POST',
      headers: {
        authorization: bearer,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(machineTicketRes.status).toBe(200);
    const machineTicketBody = (await machineTicketRes.json()) as {
      ticket: string;
      purpose?: string;
    };
    expect(machineTicketBody.purpose).toBe('machine');

    const badClientWs = new WebSocket(
      `${wsUrl}?ticket=${encodeURIComponent(machineTicketBody.ticket)}`,
    );
    expect(await waitForCloseCode(badClientWs)).toBe(4001);

    // 3. Valid machine ticket succeeds on /ws/machine once, then fails on reuse
    const machineTicketRes2 = await fetch(`${baseUrl}/api/auth/machine-ticket`, {
      method: 'POST',
      headers: {
        authorization: bearer,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    const { ticket: validMachineTicket } = (await machineTicketRes2.json()) as {
      ticket: string;
    };

    const goodMachineWs = new WebSocket(
      `${machineWsUrl}?ticket=${encodeURIComponent(validMachineTicket)}`,
    );
    await new Promise<void>((resolve, reject) => {
      goodMachineWs.once('open', () => resolve());
      goodMachineWs.once('error', reject);
    });
    // Wait briefly to verify server did not immediately reject with 4001
    await new Promise((r) => setTimeout(r, 30));
    expect(goodMachineWs.readyState).toBe(WebSocket.OPEN);
    goodMachineWs.close();

    const reusedMachineWs = new WebSocket(
      `${machineWsUrl}?ticket=${encodeURIComponent(validMachineTicket)}`,
    );
    expect(await waitForCloseCode(reusedMachineWs)).toBe(4001);

    // 4. 60-second TTL expiration check
    const expiringRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        authorization: bearer,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    const { ticket: expiringTicket } = (await expiringRes.json()) as {
      ticket: string;
    };

    nowMs += 60_001;
    const expiredWs = new WebSocket(
      `${wsUrl}?ticket=${encodeURIComponent(expiringTicket)}`,
    );
    expect(await waitForCloseCode(expiredWs)).toBe(4001);
  });

  it('runs full BotsClient lifecycle purely via Bearer token (login, restart session restore, logout revocation)', async () => {
    const { baseUrl, wsUrl } = await startTestServer();
    const first = createPureBearerBridge();

    const client1 = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: first.bridge,
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(client1);

    await client1.devQuickLogin();
    expect(client1.getState().authStatus).toBe('authenticated');
    expect(client1.getState().wsStatus).toBe('connected');
    expect(client1.getState().bots).toHaveLength(1);

    const savedToken = first.getStoredToken();
    expect(typeof savedToken).toBe('string');
    client1.dispose();

    // Simulate desktop app restart with persisted token loaded from safeStorage
    const restarted = createPureBearerBridge(savedToken);
    const client2 = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: restarted.bridge,
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(client2);

    await client2.initialize();
    expect(client2.getState().authStatus).toBe('authenticated');
    expect(client2.getState().wsStatus).toBe('connected');
    expect(client2.getState().bots).toHaveLength(1);

    // Open a live /ws/machine socket AND issue another unconsumed machine ticket before logout;
    // logout must close the live machine socket with 4001 and purge the unconsumed ticket!
    const liveMachineTicketRes = await fetch(`${baseUrl}/api/auth/machine-ticket`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${savedToken!}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    const { ticket: liveMachineTicket } =
      (await liveMachineTicketRes.json()) as { ticket: string };
    const liveMachineWs = new WebSocket(
      `${wsUrl.replace(/\/ws$/, '/ws/machine')}?ticket=${encodeURIComponent(liveMachineTicket)}`,
    );
    await new Promise<void>((resolve, reject) => {
      liveMachineWs.once('open', () => resolve());
      liveMachineWs.once('error', reject);
    });
    const liveMachineClosed = waitForCloseCode(liveMachineWs);

    const preLogoutTicketRes = await fetch(`${baseUrl}/api/auth/machine-ticket`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${savedToken!}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    const { ticket: preLogoutMachineTicket } =
      (await preLogoutTicketRes.json()) as { ticket: string };

    // Logout via Bearer revokes server session, closes live machine WS, purges unconsumed tickets, and wipes stored token
    await client2.logout();
    expect(await liveMachineClosed).toBe(4001);
    expect(restarted.getStoredToken()).toBeNull();
    expect(client2.getState().authStatus).toBe('unauthenticated');

    const meAfterLogout = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { authorization: `Bearer ${savedToken!}` },
    });
    expect(meAfterLogout.status).toBe(401);

    const revokedTicketWs = new WebSocket(
      `${wsUrl.replace(/\/ws$/, '/ws/machine')}?ticket=${encodeURIComponent(preLogoutMachineTicket)}`,
    );
    expect(await waitForCloseCode(revokedTicketWs)).toBe(4001);
  });
});
