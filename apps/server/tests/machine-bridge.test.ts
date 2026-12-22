import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  MachineBridgeClient,
  createBotsClient,
  type BotsClient,
  type MachineCredentialSource,
  type MachineWebSocketLike,
  type PlatformBridge,
  type WebSocketLike,
} from '@bots/client-core';
import type {
  DesktopHostDto,
  ServerToMachineFrame,
} from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';

function createBearerBridge(initialToken: string | null = null): {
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
      return globalThis.fetch(input, { ...init, headers });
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
  return { bridge, getStoredToken: () => storedToken };
}

function createNodeMachineWsAdapter(url: string): MachineWebSocketLike {
  const ws = new WebSocket(url);
  const adapter: MachineWebSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data: string) => ws.send(data),
    close: (code?: number, reason?: string) => ws.close(code, reason),
  };
  ws.on('open', () => adapter.onopen?.({}));
  ws.on('message', (raw) =>
    adapter.onmessage?.({
      data: typeof raw === 'string' ? raw : raw.toString('utf8'),
    }),
  );
  ws.on('close', (code, reason) =>
    adapter.onclose?.({ code, reason: reason.toString() }),
  );
  ws.on('error', (err) => adapter.onerror?.(err));
  return adapter;
}

function createMemoryMachineCredentials(
  machineId: string,
  initialToken: string | null = null,
) {
  let token = initialToken;
  let clearedCount = 0;
  const listeners = new Set<(next: string | null) => void>();

  const store: MachineCredentialSource = {
    getSessionToken: async () => token,
    getOrCreateMachineId: async () => machineId,
    clearSessionToken: async () => {
      clearedCount += 1;
      token = null;
      for (const listener of listeners) {
        listener(null);
      }
    },
    onTokenChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    store,
    getToken: () => token,
    getClearedCount: () => clearedCount,
    setToken: (next: string | null) => {
      token = next;
      for (const listener of listeners) {
        listener(next);
      }
    },
  };
}

function waitForClose(ws: WebSocket): Promise<number> {
  return new Promise<number>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve(1006);
      return;
    }
    ws.once('close', (code) => resolve(code));
  });
}

function waitForMachineFrame(
  ws: WebSocket,
  predicate: (frame: ServerToMachineFrame) => boolean,
): Promise<ServerToMachineFrame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for machine frame'));
    }, 3000);
    const onMessage = (raw: WebSocket.RawData) => {
      const frame = JSON.parse(raw.toString()) as ServerToMachineFrame;
      if (predicate(frame)) {
        cleanup();
        resolve(frame);
      }
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(
        new Error(
          `Socket closed (${code}: ${reason.toString()}) before receiving frame`,
        ),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
    };
    ws.on('message', onMessage);
    ws.once('close', onClose);
  });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Machine Bridge (/ws/machine) & Cross-End Remote Use Sync', () => {
  const cleanupClients: BotsClient[] = [];
  const cleanupMachines: MachineBridgeClient[] = [];
  const cleanupSockets: WebSocket[] = [];
  let serverCtx: BotsServerContext | null = null;

  afterEach(async () => {
    for (const m of cleanupMachines) {
      m.dispose();
    }
    cleanupMachines.length = 0;
    for (const s of cleanupSockets) {
      if (
        s.readyState === WebSocket.OPEN ||
        s.readyState === WebSocket.CONNECTING
      ) {
        s.close();
      }
    }
    cleanupSockets.length = 0;
    for (const c of cleanupClients) {
      c.dispose();
    }
    cleanupClients.length = 0;
    if (serverCtx) {
      await serverCtx.app.close();
      serverCtx = null;
    }
  });

  async function startServer(options?: {
    machineHeartbeatIntervalMs?: number;
    machineHeartbeatTimeoutMs?: number;
  }) {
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
    serverCtx = await buildServer({
      env,
      repository,
      machineGatewayConfig:
        options?.machineHeartbeatIntervalMs !== undefined ||
        options?.machineHeartbeatTimeoutMs !== undefined
          ? {
              heartbeatIntervalMs: options.machineHeartbeatIntervalMs,
              readTimeoutMs: options.machineHeartbeatTimeoutMs,
            }
          : undefined,
    });
    await serverCtx.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = serverCtx.app.server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      machineWsUrl: `ws://127.0.0.1:${addr.port}/ws/machine`,
    };
  }

  async function issueMachineTicket(
    baseUrl: string,
    token: string,
    purpose: 'client' | 'machine' = 'machine',
  ): Promise<string> {
    const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ purpose }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ticket: string };
    return json.ticket;
  }

  async function connectRawMachine(
    machineWsUrl: string,
    ticket: string,
    machineId: string,
    label = 'Test Mac',
  ): Promise<{ ws: WebSocket; machine: DesktopHostDto; generation: number }> {
    const ws = new WebSocket(
      `${machineWsUrl}?ticket=${encodeURIComponent(ticket)}`,
    );
    cleanupSockets.push(ws);
    const ackPromise = waitForMachineFrame(
      ws,
      (f) => f.type === 'machine.hello.ack',
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(
      JSON.stringify({
        type: 'machine.hello',
        machineId,
        label,
        platform: 'darwin',
        arch: 'arm64',
        appVersion: '0.1.0',
      }),
    );
    const ack = await ackPromise;
    if (ack.type !== 'machine.hello.ack') {
      throw new Error('Unexpected ack frame');
    }
    return { ws, machine: ack.machine, generation: ack.generation };
  }

  it('rejects client-purpose tickets and reused machine tickets on /ws/machine', async () => {
    const { baseUrl, wsUrl, machineWsUrl } = await startServer();
    const { bridge, getStoredToken } = createBearerBridge();
    const client = createBotsClient({ baseUrl, wsUrl, bridge });
    cleanupClients.push(client);
    await client.devQuickLogin();
    const token = getStoredToken()!;

    const clientTicket = await issueMachineTicket(baseUrl, token, 'client');
    const wrongPurposeWs = new WebSocket(
      `${machineWsUrl}?ticket=${encodeURIComponent(clientTicket)}`,
    );
    cleanupSockets.push(wrongPurposeWs);
    expect(await waitForClose(wrongPurposeWs)).toBe(4001);

    const machineTicket = await issueMachineTicket(baseUrl, token, 'machine');
    const { ws } = await connectRawMachine(
      machineWsUrl,
      machineTicket,
      `machine-${randomUUID()}`,
    );
    expect(ws.readyState).toBe(WebSocket.OPEN);

    const reuseWs = new WebSocket(
      `${machineWsUrl}?ticket=${encodeURIComponent(machineTicket)}`,
    );
    cleanupSockets.push(reuseWs);
    expect(await waitForClose(reuseWs)).toBe(4001);
  });

  it('syncs two concurrent BotsClients with real MachineBridgeClient, preserves remoteUseEnabled=false across reconnect, and removes online machine remotely', async () => {
    const { baseUrl, wsUrl, machineWsUrl } = await startServer();
    const email = `sync-${randomUUID()}@bots.local`;
    const password = 'strong-password-123';

    const bridgeA = createBearerBridge();
    const clientA = createBotsClient({ baseUrl, wsUrl, bridge: bridgeA.bridge });
    cleanupClients.push(clientA);
    await clientA.register({ email, password, displayName: 'User A' });
    const tokenA = bridgeA.getStoredToken()!;

    const bridgeB = createBearerBridge();
    const clientB = createBotsClient({ baseUrl, wsUrl, bridge: bridgeB.bridge });
    cleanupClients.push(clientB);
    await clientB.login({ email, password });

    await waitUntil(
      () =>
        clientA.getState().wsStatus === 'connected' &&
        clientB.getState().wsStatus === 'connected',
    );

    const machineId = `mac-${randomUUID()}`;
    const creds = createMemoryMachineCredentials(machineId, tokenA);
    const machineClient = new MachineBridgeClient({
      serverBaseUrl: baseUrl,
      serverMachineWsUrl: machineWsUrl,
      credentialStore: creds.store,
      appVersion: '0.1.0',
      label: 'Studio Mac',
      platform: 'darwin',
      arch: 'arm64',
      createWebSocket: createNodeMachineWsAdapter,
      baseReconnectDelayMs: 25,
      maxReconnectDelayMs: 50,
    });
    cleanupMachines.push(machineClient);
    machineClient.start();

    await waitUntil(() => machineClient.getSnapshot().status === 'connected');
    await waitUntil(
      () =>
        clientA.getState().machines.find((m) => m.machineId === machineId)
          ?.online === true &&
        clientB.getState().machines.find((m) => m.machineId === machineId)
          ?.online === true,
    );

    // Tray -> Server -> both BotsClients
    expect(machineClient.setRemoteUseEnabled(false)).toBe(true);
    await waitUntil(
      () =>
        machineClient.getSnapshot().remoteUseEnabled === false &&
        clientA.getState().machines.find((m) => m.machineId === machineId)
          ?.remoteUseEnabled === false &&
        clientB.getState().machines.find((m) => m.machineId === machineId)
          ?.remoteUseEnabled === false,
    );

    // Disconnect and reconnect machineClient: remoteUseEnabled=false must persist
    machineClient.dispose();
    await waitUntil(
      () =>
        clientA.getState().machines.find((m) => m.machineId === machineId)
          ?.online === false,
    );

    const reconnectedMachine = new MachineBridgeClient({
      serverBaseUrl: baseUrl,
      serverMachineWsUrl: machineWsUrl,
      credentialStore: creds.store,
      appVersion: '0.1.0',
      label: 'Studio Mac',
      platform: 'darwin',
      arch: 'arm64',
      createWebSocket: createNodeMachineWsAdapter,
      baseReconnectDelayMs: 25,
      maxReconnectDelayMs: 50,
    });
    cleanupMachines.push(reconnectedMachine);
    reconnectedMachine.start();

    await waitUntil(
      () => reconnectedMachine.getSnapshot().status === 'connected',
    );
    expect(reconnectedMachine.getSnapshot().remoteUseEnabled).toBe(false);

    // Web clientA -> Server -> Tray + clientB
    await clientA.toggleMachineRemoteUse(machineId, true);
    await waitUntil(
      () =>
        reconnectedMachine.getSnapshot().remoteUseEnabled === true &&
        clientB.getState().machines.find((m) => m.machineId === machineId)
          ?.remoteUseEnabled === true,
    );

    // Online removal succeeds: revokes live Machine Bridge (stops reconnects) and broadcasts to both clients
    await clientA.removeMachine(machineId);
    await waitUntil(
      () =>
        reconnectedMachine.getSnapshot().status === 'stopped' &&
        !clientA.getState().machines.some((m) => m.machineId === machineId) &&
        !clientB.getState().machines.some((m) => m.machineId === machineId),
    );
  });

  it('isolates multiple machines on same account and identical machineIds across users', async () => {
    const { baseUrl, wsUrl, machineWsUrl } = await startServer();

    const user1Bridge = createBearerBridge();
    const client1 = createBotsClient({ baseUrl, wsUrl, bridge: user1Bridge.bridge });
    cleanupClients.push(client1);
    await client1.register({
      email: `u1-${randomUUID()}@bots.local`,
      password: 'strong-password-123',
    });
    const token1 = user1Bridge.getStoredToken()!;

    const user2Bridge = createBearerBridge();
    const client2 = createBotsClient({ baseUrl, wsUrl, bridge: user2Bridge.bridge });
    cleanupClients.push(client2);
    await client2.register({
      email: `u2-${randomUUID()}@bots.local`,
      password: 'strong-password-123',
    });
    const token2 = user2Bridge.getStoredToken()!;

    await waitUntil(
      () =>
        client1.getState().wsStatus === 'connected' &&
        client2.getState().wsStatus === 'connected',
    );

    const sharedMachineId = `shared-mac-${randomUUID()}`;
    const secondMachineId = `second-mac-${randomUUID()}`;

    const u1Shared = new MachineBridgeClient({
      serverBaseUrl: baseUrl,
      serverMachineWsUrl: machineWsUrl,
      credentialStore: createMemoryMachineCredentials(sharedMachineId, token1)
        .store,
      appVersion: '0.1.0',
      label: 'User1 Shared',
      createWebSocket: createNodeMachineWsAdapter,
    });
    const u1Second = new MachineBridgeClient({
      serverBaseUrl: baseUrl,
      serverMachineWsUrl: machineWsUrl,
      credentialStore: createMemoryMachineCredentials(secondMachineId, token1)
        .store,
      appVersion: '0.1.0',
      label: 'User1 Second',
      createWebSocket: createNodeMachineWsAdapter,
    });
    const u2Shared = new MachineBridgeClient({
      serverBaseUrl: baseUrl,
      serverMachineWsUrl: machineWsUrl,
      credentialStore: createMemoryMachineCredentials(sharedMachineId, token2)
        .store,
      appVersion: '0.1.0',
      label: 'User2 Shared',
      createWebSocket: createNodeMachineWsAdapter,
    });
    cleanupMachines.push(u1Shared, u1Second, u2Shared);
    u1Shared.start();
    u1Second.start();
    u2Shared.start();

    await waitUntil(
      () =>
        u1Shared.getSnapshot().status === 'connected' &&
        u1Second.getSnapshot().status === 'connected' &&
        u2Shared.getSnapshot().status === 'connected',
    );
    await waitUntil(
      () =>
        client1.getState().machines.length === 2 &&
        client2.getState().machines.length === 1,
    );

    // Toggling user1's sharedMachineId does not affect user1's secondMachineId or user2's sharedMachineId
    await client1.toggleMachineRemoteUse(sharedMachineId, false);
    await waitUntil(() => u1Shared.getSnapshot().remoteUseEnabled === false);
    expect(u1Second.getSnapshot().remoteUseEnabled).toBe(true);
    expect(u2Shared.getSnapshot().remoteUseEnabled).toBe(true);
    expect(
      client2.getState().machines.find((m) => m.machineId === sharedMachineId)
        ?.remoteUseEnabled,
    ).toBe(true);
  });

  it('supersedes older socket with monotonic generation and stops reconnect + clears credentials on 4001 logout', async () => {
    const { baseUrl, wsUrl, machineWsUrl } = await startServer();
    const { bridge, getStoredToken } = createBearerBridge();
    const client = createBotsClient({ baseUrl, wsUrl, bridge });
    cleanupClients.push(client);
    await client.register({
      email: `gen-${randomUUID()}@bots.local`,
      password: 'strong-password-123',
    });
    const token = getStoredToken()!;

    await waitUntil(() => client.getState().wsStatus === 'connected');

    const machineId = `machine-gen-${randomUUID()}`;
    const t1 = await issueMachineTicket(baseUrl, token);
    const first = await connectRawMachine(machineWsUrl, t1, machineId);
    const ws1ClosePromise = waitForClose(first.ws);

    const t2 = await issueMachineTicket(baseUrl, token);
    const second = await connectRawMachine(machineWsUrl, t2, machineId);
    expect(await ws1ClosePromise).toBe(4002);
    expect(second.generation).toBeGreaterThan(first.generation);
    second.ws.close();
    await waitForClose(second.ws);

    // Real MachineBridgeClient: logout triggers 4001 -> clears credentials & stops reconnects
    const creds = createMemoryMachineCredentials(machineId, token);
    const machineClient = new MachineBridgeClient({
      serverBaseUrl: baseUrl,
      serverMachineWsUrl: machineWsUrl,
      credentialStore: creds.store,
      appVersion: '0.1.0',
      createWebSocket: createNodeMachineWsAdapter,
      baseReconnectDelayMs: 20,
      maxReconnectDelayMs: 40,
    });
    cleanupMachines.push(machineClient);
    machineClient.start();

    await waitUntil(() => machineClient.getSnapshot().status === 'connected');
    await client.logout();

    await waitUntil(
      () =>
        machineClient.getSnapshot().status === 'stopped' &&
        creds.getToken() === null &&
        creds.getClearedCount() >= 1,
    );
  });

  it('sends machine.ping and closes unresponsive machine sockets after heartbeat timeout', async () => {
    const { baseUrl, wsUrl, machineWsUrl } = await startServer({
      machineHeartbeatIntervalMs: 40,
      machineHeartbeatTimeoutMs: 90,
    });
    const { bridge, getStoredToken } = createBearerBridge();
    const client = createBotsClient({ baseUrl, wsUrl, bridge });
    cleanupClients.push(client);
    await client.register({
      email: `hb-${randomUUID()}@bots.local`,
      password: 'strong-password-123',
    });
    const token = getStoredToken()!;

    const ticket = await issueMachineTicket(baseUrl, token);
    const { ws } = await connectRawMachine(
      machineWsUrl,
      ticket,
      `machine-hb-${randomUUID()}`,
    );

    const ping = await waitForMachineFrame(ws, (f) => f.type === 'machine.ping');
    expect(ping.type).toBe('machine.ping');

    // Do not reply with machine.pong; server should close socket after timeout
    const closeCode = await waitForClose(ws);
    expect(closeCode).toBe(4000);
  });

  it('fails fast on in-flight tool call, closes with 4001, and clears approval exemptions when removing an online machine', async () => {
    const { baseUrl, wsUrl, machineWsUrl } = await startServer();
    const { bridge, getStoredToken } = createBearerBridge();
    const client = createBotsClient({ baseUrl, wsUrl, bridge });
    cleanupClients.push(client);
    await client.register({
      email: `online-remove-${randomUUID()}@bots.local`,
      password: 'strong-password-123',
    });
    const token = getStoredToken()!;
    await waitUntil(() => client.getState().wsStatus === 'connected');

    const userId = client.getState().user!.id;
    const machineId = `machine-inflight-${randomUUID()}`;
    const ticket = await issueMachineTicket(baseUrl, token);
    const { ws, generation } = await connectRawMachine(
      machineWsUrl,
      ticket,
      machineId,
      'In-Flight Mac',
    );
    await waitUntil(
      () =>
        client.getState().machines.find((m) => m.machineId === machineId)
          ?.online === true,
    );

    // Seed an allow_for_session exemption for this machine
    const approvalPromise = serverCtx!.approvalCoordinator.requestApproval({
      userId,
      sessionId: 'session-1',
      runId: 'run-1',
      machineId,
      machineLabel: 'In-Flight Mac',
      tool: 'shell',
      args: { command: 'echo hi' },
      onRequested: (notice) => {
        serverCtx!.approvalCoordinator.resolveApproval({
          userId,
          sessionId: 'session-1',
          runId: 'run-1',
          approvalId: notice.approvalId,
          decision: 'allow_for_session',
        });
      },
    });
    await approvalPromise;
    expect(
      serverCtx!.approvalCoordinator.hasSessionExemption(
        userId,
        'session-1',
        machineId,
        'shell',
      ),
    ).toBe(true);

    // Start an in-flight tool call and wait until the desktop host receives it
    const callReceived = waitForMachineFrame(ws, (f) => f.type === 'machine.call');
    const cancelReceived = waitForMachineFrame(
      ws,
      (f) => f.type === 'machine.cancel',
    );
    const closePromise = waitForClose(ws);

    const inFlightCall = serverCtx!.machineCallCoordinator
      .call({
        userId,
        machineId,
        tool: 'shell',
        args: { command: 'sleep 60' },
        expectedGeneration: generation,
        timeoutMs: 30_000,
      })
      .then(
        () => null,
        (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      );
    await callReceived;

    // Remove the online machine remotely
    await client.removeMachine(machineId);

    // In-flight call fails fast, machine receives cancel + 4001 close, exemptions & DB record cleared
    const callErr = await inFlightCall;
    expect(callErr).toBeInstanceOf(Error);
    expect(callErr?.message).toContain('Desktop host removed');
    const cancelFrame = await cancelReceived;
    expect(cancelFrame.type).toBe('machine.cancel');
    expect(await closePromise).toBe(4001);
    expect(
      serverCtx!.approvalCoordinator.hasSessionExemption(
        userId,
        'session-1',
        machineId,
        'shell',
      ),
    ).toBe(false);
    expect(
      await serverCtx!.repository.findDesktopHost(userId, machineId),
    ).toBeNull();
    expect(
      client.getState().machines.some((m) => m.machineId === machineId),
    ).toBe(false);
  });
});
