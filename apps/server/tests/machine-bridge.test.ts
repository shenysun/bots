import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  MachineBridgeClient,
  createBotsClient,
  type BotsClient,
} from '@bots/client-core';
import type { DesktopHostDto } from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  createAsyncGate,
  createBearerBridge,
  createMemoryMachineCredentials,
  createNodeMachineWsAdapter,
  sendRawMachineHello,
  waitForClose,
  waitForMachineFrame,
  waitUntil,
} from './support/machine-bridge-helpers.js';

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

  async function startRegisteredClient(
    emailPrefix: string,
    options?: {
      machineHeartbeatIntervalMs?: number;
      machineHeartbeatTimeoutMs?: number;
    },
  ) {
    const urls = await startServer(options);
    const { bridge, getStoredToken } = createBearerBridge();
    const client = createBotsClient({ baseUrl: urls.baseUrl, wsUrl: urls.wsUrl, bridge });
    cleanupClients.push(client);
    await client.register({
      email: `${emailPrefix}-${randomUUID()}@bots.local`,
      password: 'strong-password-123',
    });
    await waitUntil(() => client.getState().wsStatus === 'connected');
    return {
      ...urls,
      client,
      token: getStoredToken()!,
      userId: client.getState().user!.id,
    };
  }

  it('supersedes older socket with monotonic generation and stops reconnect + clears credentials on 4001 logout', async () => {
    const { baseUrl, machineWsUrl, client, token } =
      await startRegisteredClient('gen');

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
    const { baseUrl, machineWsUrl, token } = await startRegisteredClient('hb', {
      machineHeartbeatIntervalMs: 40,
      machineHeartbeatTimeoutMs: 90,
    });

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
    const { baseUrl, machineWsUrl, client, token, userId } =
      await startRegisteredClient('online-remove');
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

  function pauseNextUpsertDesktopHost(
    repository: BotsServerContext['repository'],
    targetMachineId: string,
    options?: { readonly afterWrite?: boolean },
  ) {
    const gate = createAsyncGate();
    const original = repository.upsertDesktopHost.bind(repository);
    repository.upsertDesktopHost = async (input) => {
      if (input.machineId !== targetMachineId) return original(input);
      repository.upsertDesktopHost = original;
      if (options?.afterWrite) {
        const record = await original(input);
        gate.markEntered();
        await gate.wait();
        return record;
      }
      gate.markEntered();
      await gate.wait();
      return original(input);
    };
    return gate;
  }

  it('aborts an in-flight machine.hello racing active-socket machines.remove without resurrecting the desktop host', async () => {
    const { baseUrl, machineWsUrl, client, token, userId } =
      await startRegisteredClient('race-active');
    const machineId = `machine-race-active-${randomUUID()}`;
    const { ws: wsA } = await connectRawMachine(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      'Active Mac',
    );
    const wsAClose = waitForClose(wsA);
    expect(serverCtx!.machineRegistry.isOnline(userId, machineId)).toBe(true);

    const upsertGate = pauseNextUpsertDesktopHost(serverCtx!.repository, machineId);
    const { ws: wsB, receivedAck } = await sendRawMachineHello(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      cleanupSockets,
    );
    const wsBClose = waitForClose(wsB);
    await upsertGate.entered;

    await client.removeMachine(machineId);
    expect(await wsAClose).toBe(4001);

    upsertGate.release();
    expect(await wsBClose).toBe(4001);
    expect(receivedAck()).toBe(false);
    expect(serverCtx!.machineRegistry.getConnection(userId, machineId)).toBeNull();
    expect(serverCtx!.machineRegistry.isOnline(userId, machineId)).toBe(false);
    expect(await serverCtx!.repository.findDesktopHost(userId, machineId)).toBeNull();
    expect(client.getState().machines.some((m) => m.machineId === machineId)).toBe(false);
  });

  it('aborts an in-flight machine.hello racing offline-host machines.remove by advancing revokeEpoch without an active socket', async () => {
    const { baseUrl, machineWsUrl, client, token, userId } =
      await startRegisteredClient('race-offline');
    const machineId = `machine-race-offline-${randomUUID()}`;
    await serverCtx!.repository.upsertDesktopHost({
      userId,
      machineId,
      label: 'Offline Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });
    expect(serverCtx!.machineRegistry.getConnection(userId, machineId)).toBeNull();
    expect(serverCtx!.machineRegistry.isOnline(userId, machineId)).toBe(false);
    const epochBefore = serverCtx!.machineRegistry.getRevokeEpoch(userId, machineId);

    const upsertGate = pauseNextUpsertDesktopHost(serverCtx!.repository, machineId);
    const { ws: wsB, receivedAck } = await sendRawMachineHello(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      cleanupSockets,
      'First Connect Mac',
    );
    const wsBClose = waitForClose(wsB);
    await upsertGate.entered;

    await client.removeMachine(machineId);
    expect(serverCtx!.machineRegistry.getRevokeEpoch(userId, machineId)).toBeGreaterThan(
      epochBefore,
    );

    upsertGate.release();
    expect(await wsBClose).toBe(4001);
    expect(receivedAck()).toBe(false);
    expect(serverCtx!.machineRegistry.getConnection(userId, machineId)).toBeNull();
    expect(serverCtx!.machineRegistry.isOnline(userId, machineId)).toBe(false);
    expect(await serverCtx!.repository.findDesktopHost(userId, machineId)).toBeNull();
    expect(client.getState().machines.some((m) => m.machineId === machineId)).toBe(false);
  });

  it('allows a fresh machine.hello arriving strictly after machines.remove completes to register normally', async () => {
    const { baseUrl, machineWsUrl, client, token, userId } =
      await startRegisteredClient('fresh-after-remove');
    const machineId = `machine-fresh-after-remove-${randomUUID()}`;
    const { ws: wsA } = await connectRawMachine(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      'Original Mac',
    );
    const wsAClose = waitForClose(wsA);

    await client.removeMachine(machineId);
    expect(await wsAClose).toBe(4001);
    expect(serverCtx!.machineRegistry.getConnection(userId, machineId)).toBeNull();
    expect(await serverCtx!.repository.findDesktopHost(userId, machineId)).toBeNull();

    const { ws: wsB, machine, generation } = await connectRawMachine(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      'Reconnected Mac',
    );
    expect(wsB.readyState).toBe(WebSocket.OPEN);
    expect(machine.machineId).toBe(machineId);
    expect(machine.label).toBe('Reconnected Mac');
    expect(machine.online).toBe(true);
    expect(serverCtx!.machineRegistry.getConnection(userId, machineId)?.generation).toBe(
      generation,
    );
    expect(serverCtx!.machineRegistry.isOnline(userId, machineId)).toBe(true);
    expect(await serverCtx!.repository.findDesktopHost(userId, machineId)).not.toBeNull();
    await waitUntil(
      () =>
        client.getState().machines.find((m) => m.machineId === machineId)?.online ===
        true,
    );
  });

  it('prevents a stale aborted machine.hello cleanup from deleting an in-flight post-revoke reconnect host row', async () => {
    const { baseUrl, machineWsUrl, client, token, userId } =
      await startRegisteredClient('stale-cleanup-vs-fresh');
    const machineId = `machine-stale-cleanup-${randomUUID()}`;
    const { ws: wsA } = await connectRawMachine(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      'Original Mac',
    );
    const wsAClose = waitForClose(wsA);

    const repo = serverCtx!.repository;
    const staleGate = pauseNextUpsertDesktopHost(repo, machineId, { afterWrite: true });
    const { ws: wsB, receivedAck: staleAck } = await sendRawMachineHello(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      cleanupSockets,
      'Stale Racing Mac',
    );
    const wsBClose = waitForClose(wsB);
    await staleGate.entered;

    await client.removeMachine(machineId);
    expect(await wsAClose).toBe(4001);
    expect(await repo.findDesktopHost(userId, machineId)).toBeNull();

    // Fresh post-revoke reconnect writes its DB row but pauses before registerHelloConnection.
    const freshGate = pauseNextUpsertDesktopHost(repo, machineId, { afterWrite: true });
    const { ws: wsC } = await sendRawMachineHello(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      cleanupSockets,
      'Fresh Post-Revoke Mac',
    );
    const wsCAck = waitForMachineFrame(wsC, (f) => f.type === 'machine.hello.ack');
    await freshGate.entered;
    expect(serverCtx!.machineRegistry.getConnection(userId, machineId)).toBeNull();

    // Release stale wsB while wsC is still unregistered; wsB must abort without deleting wsC's row.
    staleGate.release();
    expect(await wsBClose).toBe(4001);
    expect(staleAck()).toBe(false);
    expect((await repo.findDesktopHost(userId, machineId))?.label).toBe(
      'Fresh Post-Revoke Mac',
    );

    freshGate.release();
    expect((await wsCAck).type).toBe('machine.hello.ack');
    expect(serverCtx!.machineRegistry.isOnline(userId, machineId)).toBe(true);
    expect((await repo.findDesktopHost(userId, machineId))?.label).toBe(
      'Fresh Post-Revoke Mac',
    );
  });

  it('fences an in-flight machine.hello during the offline deleteDesktopHost pre-revoke window', async () => {
    const { baseUrl, machineWsUrl, client, token, userId } =
      await startRegisteredClient('offline-pre-revoke');
    const machineId = `machine-offline-window-${randomUUID()}`;
    const repo = serverCtx!.repository;
    await repo.upsertDesktopHost({
      userId,
      machineId,
      label: 'Offline Mac',
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.0',
    });

    const upsertGate = pauseNextUpsertDesktopHost(repo, machineId);
    const { ws: wsB, receivedAck } = await sendRawMachineHello(
      machineWsUrl,
      await issueMachineTicket(baseUrl, token),
      machineId,
      cleanupSockets,
      'Window Racing Mac',
    );
    const wsBClose = waitForClose(wsB);
    await upsertGate.entered;

    const deleteGate = createAsyncGate();
    const originalDelete = repo.deleteDesktopHost.bind(repo);
    repo.deleteDesktopHost = async (u, m) => {
      if (m !== machineId) return originalDelete(u, m);
      repo.deleteDesktopHost = originalDelete;
      const result = await originalDelete(u, m);
      deleteGate.markEntered();
      await deleteGate.wait();
      return result;
    };

    const removePromise = client.removeMachine(machineId);
    await deleteGate.entered;

    upsertGate.release();
    expect(await wsBClose).toBe(4001);
    expect(receivedAck()).toBe(false);

    deleteGate.release();
    await removePromise;
    expect(serverCtx!.machineRegistry.getConnection(userId, machineId)).toBeNull();
    expect(await repo.findDesktopHost(userId, machineId)).toBeNull();
  });
});
