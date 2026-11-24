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
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import { DefaultBotProtectedError } from '../src/repositories/types.js';

function createNodePlatformBridge(): {
  bridge: PlatformBridge;
  getCookies: () => Map<string, string>;
} {
  const cookies = new Map<string, string>();
  const storageMap = new Map<string, string>();

  const nodeFetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookies.size > 0) {
      const cookieHeader = [...cookies.entries()]
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      headers.set('cookie', cookieHeader);
    }

    const res = await globalThis.fetch(input, {
      ...init,
      headers,
    });

    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      if (val === '' || raw.includes('Max-Age=0')) {
        cookies.delete(name);
      } else {
        cookies.set(name, val);
      }
    }

    return res;
  };

  const bridge: PlatformBridge = {
    fetch: nodeFetch,
    createWebSocket: (url: string) => new WebSocket(url) as unknown as WebSocketLike,
    storage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => {
        storageMap.set(k, v);
      },
      removeItem: (k) => {
        storageMap.delete(k);
      },
    },
    randomUUID: () => crypto.randomUUID(),
  };

  return { bridge, getCookies: () => cookies };
}

describe('Primary Seam: Real client-core <-> Real Fastify HTTP/WS Server', () => {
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

  async function startTestServer(enableDevLogin = true) {
    const mysqlUrl = process.env.BOTS_TEST_MYSQL_URL;
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-must-be-long-enough',
      ENABLE_DEV_LOGIN: enableDevLogin ? 'true' : 'false',
      ...(mysqlUrl ? { MYSQL_URL: mysqlUrl } : {}),
    });

    const repository = mysqlUrl
      ? new MySqlBotsRepository(mysqlUrl)
      : new InMemoryBotsRepository();

    serverCtx = await buildServer({ env, repository });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = serverCtx.app.server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      ctx: serverCtx,
    };
  }

  it('registers user with default main Bot & Thread, enforces single-use WS ticket, logs out, and restores on re-login', async () => {
    const { baseUrl, wsUrl, ctx } = await startTestServer(true);
    const { bridge } = createNodePlatformBridge();

    const client = createBotsClient({
      baseUrl,
      wsUrl,
      bridge,
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(client);

    await client.initialize();
    expect(client.getState().authStatus).toBe('unauthenticated');
    expect(client.getState().devLoginEnabled).toBe(true);

    // 1. Register new user
    const email = `alice-${Date.now()}@example.com`;
    await client.register({
      email,
      password: 'password123',
      displayName: 'Alice',
    });

    const stateAfterRegister = client.getState();
    expect(stateAfterRegister.authStatus).toBe('authenticated');
    expect(stateAfterRegister.wsStatus).toBe('connected');
    expect(stateAfterRegister.user?.email).toBe(email);
    expect(stateAfterRegister.bots).toHaveLength(1);

    const defaultBot = stateAfterRegister.bots[0]!;
    expect(defaultBot.isDefault).toBe(true);
    expect(defaultBot.name).toBe('Prime');
    expect(stateAfterRegister.selectedBotId).toBe(defaultBot.id);

    const threads = stateAfterRegister.threadsByBotId[defaultBot.id];
    expect(threads).toHaveLength(1);
    expect(stateAfterRegister.selectedThreadId).toBe(threads![0]!.id);

    // 2. Default main Bot cannot be deleted
    await expect(
      ctx.repository.deleteBot(defaultBot.id, stateAfterRegister.user!.id),
    ).rejects.toThrow(DefaultBotProtectedError);

    // 3. One-time WS ticket cannot be reused
    const ticketRes = await bridge.fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const ws1 = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => resolve());
      ws1.once('error', reject);
    });
    ws1.close();

    // Second handshake with the exact same ticket must fail (close code 4001)
    const ws2 = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
    const closeCode = await new Promise<number>((resolve) => {
      ws2.once('close', (code) => resolve(code));
    });
    expect(closeCode).toBe(4001);

    // 4. Logout revokes session, disconnects WS, and clears client state
    await client.logout();
    const stateAfterLogout = client.getState();
    expect(stateAfterLogout.authStatus).toBe('unauthenticated');
    expect(stateAfterLogout.wsStatus).toBe('disconnected');
    expect(stateAfterLogout.user).toBeNull();
    expect(stateAfterLogout.bots).toHaveLength(0);

    const meAfterLogout = await bridge.fetch(`${baseUrl}/api/auth/me`);
    expect(meAfterLogout.status).toBe(401);

    // 5. Re-login restores existing default Bot & Thread
    await client.login({ email, password: 'password123' });
    const stateAfterRelogin = client.getState();
    expect(stateAfterRelogin.authStatus).toBe('authenticated');
    expect(stateAfterRelogin.wsStatus).toBe('connected');
    expect(stateAfterRelogin.bots).toHaveLength(1);
    expect(stateAfterRelogin.bots[0]!.id).toBe(defaultBot.id);
    expect(stateAfterRelogin.threadsByBotId[defaultBot.id]).toHaveLength(1);
  });

  it('supports dev quick login when enabled, rejects when disabled, and broadcasts to multiple clients of the same user', async () => {
    const { baseUrl, wsUrl, ctx } = await startTestServer(true);

    const bridgeA = createNodePlatformBridge().bridge;
    const bridgeB = createNodePlatformBridge().bridge;

    const clientA = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: bridgeA,
      heartbeatIntervalMs: 0,
    });
    const clientB = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: bridgeB,
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(clientA, clientB);

    await clientA.devQuickLogin();
    await clientB.devQuickLogin();

    const userId = clientA.getState().user!.id;
    expect(clientB.getState().user!.id).toBe(userId);
    expect(ctx.registry.getConnectionCountForUser(userId)).toBe(2);

    // Broadcast a bots.updated event to user channel and verify both clients receive it
    const updatedBot = {
      ...clientA.getState().bots[0]!,
      name: 'Prime Evolved',
    };
    const sent = ctx.registry.broadcastToUser(userId, 'bots.updated', {
      bots: [updatedBot],
    });
    expect(sent).toBe(2);

    await new Promise((r) => setTimeout(r, 30));
    expect(clientA.getState().bots[0]!.name).toBe('Prime Evolved');
    expect(clientB.getState().bots[0]!.name).toBe('Prime Evolved');
  });

  it('forbids dev quick login when ENABLE_DEV_LOGIN is false', async () => {
    const { baseUrl, wsUrl } = await startTestServer(false);
    const { bridge } = createNodePlatformBridge();
    const client = createBotsClient({
      baseUrl,
      wsUrl,
      bridge,
      heartbeatIntervalMs: 0,
    });
    cleanupClients.push(client);

    await client.initialize();
    expect(client.getState().devLoginEnabled).toBe(false);
    await expect(client.devQuickLogin()).rejects.toThrow(/disabled/i);
  });
});
