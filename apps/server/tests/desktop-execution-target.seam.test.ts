import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  MachineBridgeClient,
  createBotsClient,
  type BotsClient,
  type MachineCredentialSource,
  type MachineToolCallHandler,
  type MachineWebSocketLike,
  type PlatformBridge,
  type WebSocketLike,
} from '@bots/client-core';
import {
  CLIENT_WS_MAX_PAYLOAD_BYTES,
  MACHINE_CALL_ARGS_MAX_BYTES,
  MACHINE_CALL_RESULT_MAX_BYTES,
  type ServerToMachineFrame,
} from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { createDesktopHostExecutionTarget } from '../src/execution/desktop-target-adapter.js';
import { ExecutionTargetError } from '../src/execution/types.js';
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
  const listeners = new Set<(next: string | null) => void>();
  const store: MachineCredentialSource = {
    getSessionToken: async () => token,
    getOrCreateMachineId: async () => machineId,
    clearSessionToken: async () => {
      token = null;
      for (const listener of listeners) listener(null);
    },
    onTokenChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { store };
}

async function loadDesktopToolCallHandler(
  defaultCwd: string,
): Promise<MachineToolCallHandler> {
  const executorPath = path.resolve(
    import.meta.dirname,
    '../../desktop/src/main/executor/index.ts',
  );
  const mod = (await import(executorPath)) as {
    createDesktopToolCallHandler: (options?: {
      defaultCwd?: string;
    }) => MachineToolCallHandler;
  };
  return mod.createDesktopToolCallHandler({ defaultCwd });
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

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;
const repoBackends: Array<{
  label: string;
  createRepo: () => InMemoryBotsRepository | MySqlBotsRepository;
}> = [
  { label: 'InMemoryBotsRepository', createRepo: () => new InMemoryBotsRepository() },
  ...(mysqlTestUrl
    ? [
        {
          label: 'MySqlBotsRepository',
          createRepo: () => new MySqlBotsRepository(mysqlTestUrl),
        },
      ]
    : []),
];

describe.each(repoBackends)(
  'DesktopHostExecutionTarget Seam ($label)',
  ({ createRepo }) => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        await fn?.();
      }
    });

    async function setupServerAndClient() {
      const env = parseServerEnv({
        NODE_ENV: 'test',
        HOST: '127.0.0.1',
        PORT: '0',
        SESSION_SECRET: 'test-session-secret-must-be-long-enough',
        ENABLE_DEV_LOGIN: 'true',
      });
      const repository = createRepo();
      const ctx: BotsServerContext = await buildServer({ env, repository });
      await ctx.app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = ctx.app.server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      const wsUrl = `ws://127.0.0.1:${port}/ws`;
      const machineWsUrl = `ws://127.0.0.1:${port}/ws/machine`;

      cleanups.push(async () => {
        await ctx.app.close();
      });

      const { bridge, getStoredToken } = createBearerBridge();
      const client: BotsClient = createBotsClient({
        baseUrl,
        wsUrl,
        bridge,
      });
      cleanups.push(async () => {
        client.dispose();
      });

      await client.devQuickLogin();
      const user = client.getState().user;
      if (!user) throw new Error('Expected authenticated user');
      const token = getStoredToken();
      if (!token) throw new Error('Expected session token');

      return { ctx, client, user, token, baseUrl, machineWsUrl };
    }

    it('executes all 7 primitives end-to-end over /ws/machine and enforces 256 KiB / 4 MiB budgets', async () => {
      const { ctx, client, user, token, baseUrl, machineWsUrl } =
        await setupServerAndClient();
      const tempDir = await mkdtemp(path.join(tmpdir(), 'bots-seam-'));
      cleanups.push(async () => {
        await rm(tempDir, { recursive: true, force: true });
      });

      const machineId = `m-${randomUUID().slice(0, 8)}`;
      const creds = createMemoryMachineCredentials(machineId, token);
      const bridgeClient = new MachineBridgeClient({
        serverBaseUrl: baseUrl,
        serverMachineWsUrl: machineWsUrl,
        credentialStore: creds.store,
        appVersion: '0.1.0',
        label: 'Seam Desktop',
        platform: 'darwin',
        arch: 'arm64',
        createWebSocket: createNodeMachineWsAdapter,
        toolHandler: await loadDesktopToolCallHandler(tempDir),
      });
      cleanups.push(async () => {
        bridgeClient.dispose();
      });

      bridgeClient.start();
      await waitUntil(() => bridgeClient.getSnapshot().status === 'connected');
      await client.toggleMachineRemoteUse(machineId, true);
      await waitUntil(() => bridgeClient.getSnapshot().remoteUseEnabled);

      const target = createDesktopHostExecutionTarget({
        userId: user.id,
        machineId,
        coordinator: ctx.machineCallCoordinator,
      });

      const written = await target.writeFile({
        path: 'src/demo.ts',
        content: 'export const x = 1;\nexport const y = 2;\n',
      });
      expect(written.path).toBe(path.join(tempDir, 'src/demo.ts'));

      const readRes = await target.readFile({ path: 'src/demo.ts', offset: 2, limit: 1 });
      expect(readRes.content).toBe('export const y = 2;');

      const editRes = await target.editFile({
        path: 'src/demo.ts',
        oldText: 'x = 1',
        newText: 'x = 42',
      });
      expect(editRes.replacements).toBe(1);

      const listRes = await target.listDirectory({ path: 'src' });
      expect(listRes.entries.map((e) => e.name)).toEqual(['demo.ts']);

      const findRes = await target.findFiles({ pattern: '**/*.ts' });
      expect(findRes.files).toEqual([path.join(tempDir, 'src/demo.ts')]);

      const searchRes = await target.searchContent({ query: 'x = 42' });
      expect(searchRes.matches).toHaveLength(1);

      const shellRes = await target.shell({ command: 'echo hello-seam' });
      expect(shellRes.exitCode).toBe(0);
      expect(shellRes.stdout.trim()).toBe('hello-seam');

      // 256 KiB args budget exceeded
      await expect(
        ctx.machineCallCoordinator.call({
          userId: user.id,
          machineId,
          tool: 'write_file',
          args: {
            path: 'too-big.txt',
            content: 'x'.repeat(MACHINE_CALL_ARGS_MAX_BYTES + 100),
          },
        }),
      ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });

      // > 1 MiB (e.g. 1.5 MiB) succeeds because maxPayload was raised, > 4 MiB fails
      const bigBridgeId = `m-big-${randomUUID().slice(0, 8)}`;
      const bigCreds = createMemoryMachineCredentials(bigBridgeId, token);
      const bigBridge = new MachineBridgeClient({
        serverBaseUrl: baseUrl,
        serverMachineWsUrl: machineWsUrl,
        credentialStore: bigCreds.store,
        appVersion: '0.1.0',
        createWebSocket: createNodeMachineWsAdapter,
        toolHandler: async (_tool, args) => ({
          data: 'Z'.repeat(Number(args.size)),
        }),
      });
      cleanups.push(async () => {
        bigBridge.dispose();
      });
      bigBridge.start();
      await waitUntil(() => bigBridge.getSnapshot().status === 'connected');
      await client.toggleMachineRemoteUse(bigBridgeId, true);
      await waitUntil(() => bigBridge.getSnapshot().remoteUseEnabled);

      const near4MbBytes = 3_800_000;
      const okNear4Mb = (await ctx.machineCallCoordinator.call({
        userId: user.id,
        machineId: bigBridgeId,
        tool: 'read_file',
        args: { path: 'a', size: near4MbBytes },
      })) as { data: string };
      expect(okNear4Mb.data.length).toBe(near4MbBytes);

      await expect(
        ctx.machineCallCoordinator.call({
          userId: user.id,
          machineId: bigBridgeId,
          tool: 'read_file',
          args: { path: 'b', size: MACHINE_CALL_RESULT_MAX_BYTES + 1024 },
        }),
      ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });

      // Client /ws route remains capped at 1 MiB (rejects >1 MiB payload with 1009)
      const clientTicketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ purpose: 'client' }),
      });
      const { ticket: clientTicket } = (await clientTicketRes.json()) as {
        ticket: string;
      };
      const wsUrl = `${baseUrl.replace('http://', 'ws://')}/ws?ticket=${encodeURIComponent(clientTicket)}`;
      const clientWs = new WebSocket(wsUrl);
      cleanups.push(async () => {
        clientWs.close();
      });
      await new Promise<void>((resolve) => clientWs.once('open', () => resolve()));
      const closeCodePromise = new Promise<number>((resolve) => {
        clientWs.once('close', (code) => resolve(code));
      });
      clientWs.send(
        JSON.stringify({
          type: 'req',
          id: 'oversized-client-frame',
          method: 'chat.send',
          params: { blob: 'x'.repeat(CLIENT_WS_MAX_PAYLOAD_BYTES + 4096) },
        }),
      );
      expect(await closeCodePromise).toBe(1009);
    });

    it('fails fast and sends machine.cancel on AbortSignal, remoteUse toggle off, disconnect, and generation fence', async () => {
      const { ctx, client, user, token, baseUrl, machineWsUrl } =
        await setupServerAndClient();

      const machineId = `m-cancel-${randomUUID().slice(0, 8)}`;
      const creds = createMemoryMachineCredentials(machineId, token);
      const abortedByDesktop: string[] = [];

      const bridgeClient = new MachineBridgeClient({
        serverBaseUrl: baseUrl,
        serverMachineWsUrl: machineWsUrl,
        credentialStore: creds.store,
        appVersion: '0.1.0',
        createWebSocket: createNodeMachineWsAdapter,
        toolHandler: (_tool, _args, callCtx) =>
          new Promise((_resolve, reject) => {
            callCtx.signal.addEventListener('abort', () => {
              abortedByDesktop.push(callCtx.callId);
              reject(new ExecutionTargetError('EXECUTION_ERROR', 'aborted'));
            });
          }),
      });
      cleanups.push(async () => {
        bridgeClient.dispose();
      });

      bridgeClient.start();
      await waitUntil(() => bridgeClient.getSnapshot().status === 'connected');
      await client.toggleMachineRemoteUse(machineId, true);
      await waitUntil(() => bridgeClient.getSnapshot().remoteUseEnabled);

      // 1. Caller AbortSignal (Stop) cancels in-flight call and sends machine.cancel
      const stopController = new AbortController();
      const target = createDesktopHostExecutionTarget({
        userId: user.id,
        machineId,
        coordinator: ctx.machineCallCoordinator,
        signal: stopController.signal,
      });

      const stopPromise = target.shell({ command: 'sleep 30' });
      const stopAssertion = expect(stopPromise).rejects.toMatchObject({
        code: 'EXECUTION_ERROR',
      });
      await waitUntil(() => ctx.machineCallCoordinator.pendingCount === 1);
      stopController.abort();
      await stopAssertion;
      await waitUntil(() => abortedByDesktop.length === 1);
      expect(ctx.machineCallCoordinator.pendingCount).toBe(0);

      // 2. Client disabling remoteUseEnabled aborts in-flight call and sends machine.cancel
      const togglePromise = ctx.machineCallCoordinator.call({
        userId: user.id,
        machineId,
        tool: 'shell',
        args: { command: 'sleep 30' },
      });
      const toggleAssertion = expect(togglePromise).rejects.toMatchObject({
        code: 'SANDBOX_UNAVAILABLE',
      });
      await waitUntil(() => ctx.machineCallCoordinator.pendingCount === 1);
      await client.toggleMachineRemoteUse(machineId, false);
      await toggleAssertion;
      await waitUntil(() => abortedByDesktop.length === 2);

      // 3. Abrupt disconnect fails fast
      await client.toggleMachineRemoteUse(machineId, true);
      await waitUntil(() => bridgeClient.getSnapshot().remoteUseEnabled);

      const disconnectPromise = ctx.machineCallCoordinator.call({
        userId: user.id,
        machineId,
        tool: 'shell',
        args: { command: 'sleep 30' },
      });
      const disconnectAssertion = expect(disconnectPromise).rejects.toMatchObject({
        code: 'SANDBOX_UNAVAILABLE',
      });
      await waitUntil(() => ctx.machineCallCoordinator.pendingCount === 1);
      bridgeClient.dispose();
      await disconnectAssertion;
      expect(ctx.machineCallCoordinator.pendingCount).toBe(0);

      // 4. Generation fence verification on raw socket
      const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ purpose: 'machine' }),
      });
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const rawWs = new WebSocket(`${machineWsUrl}?ticket=${encodeURIComponent(ticket)}`);
      cleanups.push(async () => {
        rawWs.close();
      });

      await new Promise<void>((resolve) => rawWs.once('open', () => resolve()));
      const helloAckPromise = new Promise<ServerToMachineFrame>((resolve) => {
        rawWs.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString()) as ServerToMachineFrame;
          if (parsed.type === 'machine.hello.ack') resolve(parsed);
        });
      });
      rawWs.send(
        JSON.stringify({
          type: 'machine.hello',
          machineId,
          label: 'Raw',
          platform: 'darwin',
          arch: 'arm64',
          appVersion: '0.1.0',
        }),
      );
      const ack = await helloAckPromise;
      if (ack.type !== 'machine.hello.ack') throw new Error('Expected hello ack');

      const callFrames: ServerToMachineFrame[] = [];
      rawWs.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString()) as ServerToMachineFrame;
        if (parsed.type === 'machine.call') callFrames.push(parsed);
      });

      const fencedCall = ctx.machineCallCoordinator.call({
        userId: user.id,
        machineId,
        tool: 'write_file',
        args: { path: 'a.txt', content: 'hi' },
      });
      await waitUntil(() => callFrames.length === 1);
      const callFrame = callFrames[0];
      if (!callFrame || callFrame.type !== 'machine.call') {
        throw new Error('Expected machine.call frame');
      }

      // Wrong generation result is ignored
      rawWs.send(
        JSON.stringify({
          type: 'machine.call.result',
          callId: callFrame.callId,
          generation: ack.generation + 99,
          ok: true,
          result: { path: 'a.txt', bytesWritten: 2 },
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
      expect(ctx.machineCallCoordinator.pendingCount).toBe(1);

      // Matching generation resolves
      rawWs.send(
        JSON.stringify({
          type: 'machine.call.result',
          callId: callFrame.callId,
          generation: ack.generation,
          ok: true,
          result: { path: 'a.txt', bytesWritten: 2 },
        }),
      );
      await expect(fencedCall).resolves.toEqual({ path: 'a.txt', bytesWritten: 2 });
    });

    it('enforces callId idempotency, desktop remoteUse toggle off, and generation supersession abort', async () => {
      const { ctx, client, user, token, baseUrl, machineWsUrl } =
        await setupServerAndClient();

      const machineId = `m-lifecycle-${randomUUID().slice(0, 8)}`;
      const creds1 = createMemoryMachineCredentials(machineId, token);
      let execCount = 0;
      let releaseCall = (): void => {};
      const abortedByDesktop: string[] = [];

      const bridge1 = new MachineBridgeClient({
        serverBaseUrl: baseUrl,
        serverMachineWsUrl: machineWsUrl,
        credentialStore: creds1.store,
        appVersion: '0.1.0',
        createWebSocket: createNodeMachineWsAdapter,
        toolHandler: (_tool, args, callCtx) => {
          execCount += 1;
          if (args.mode === 'hang') {
            return new Promise((_resolve, reject) => {
              callCtx.signal.addEventListener('abort', () => {
                abortedByDesktop.push(callCtx.callId);
                reject(new ExecutionTargetError('EXECUTION_ERROR', 'aborted'));
              });
            });
          }
          return new Promise((resolve) => {
            releaseCall = () => resolve({ count: execCount });
          });
        },
      });
      cleanups.push(async () => {
        bridge1.dispose();
      });

      bridge1.start();
      await waitUntil(() => bridge1.getSnapshot().status === 'connected');
      await client.toggleMachineRemoteUse(machineId, true);
      await waitUntil(() => bridge1.getSnapshot().remoteUseEnabled);

      // 1. Desktop disabling remoteUseEnabled aborts in-flight call on both sides
      const remoteOffPromise = ctx.machineCallCoordinator.call({
        userId: user.id,
        machineId,
        tool: 'shell',
        args: { mode: 'hang', command: 'sleep 30' },
      });
      const remoteOffAssert = expect(remoteOffPromise).rejects.toMatchObject({
        code: 'SANDBOX_UNAVAILABLE',
      });
      await waitUntil(() => ctx.machineCallCoordinator.pendingCount === 1);
      await bridge1.setRemoteUseEnabled(false);
      await remoteOffAssert;
      await waitUntil(() => abortedByDesktop.length === 1);
      await waitUntil(() => !bridge1.getSnapshot().remoteUseEnabled);

      // Re-enable for in-flight & tombstone duplicate callId check via socket
      await bridge1.setRemoteUseEnabled(true);
      await waitUntil(() => bridge1.getSnapshot().remoteUseEnabled);

      const conn = ctx.machineRegistry.getConnection(user.id, machineId);
      if (!conn) throw new Error('Expected active machine connection');

      const dupCallId = `dup-${randomUUID().slice(0, 8)}`;
      const dupResults: Array<{ callId: string; ok: boolean; result?: unknown }> = [];
      conn.socket.on('message', (raw: WebSocket.RawData) => {
        const frame = JSON.parse(raw.toString()) as {
          type?: string;
          callId?: string;
          ok?: boolean;
          result?: unknown;
        };
        if (frame.type === 'machine.call.result' && frame.callId === dupCallId) {
          dupResults.push({
            callId: frame.callId,
            ok: Boolean(frame.ok),
            result: frame.result,
          });
        }
      });

      const callPayload = JSON.stringify({
        type: 'machine.call',
        callId: dupCallId,
        generation: conn.generation,
        tool: 'read_file',
        args: { path: 'x.txt' },
      });
      conn.socket.send(callPayload);
      await waitUntil(() => execCount === 2);

      // Duplicate in-flight frame with same callId does not re-execute
      conn.socket.send(callPayload);
      await new Promise((r) => setTimeout(r, 30));
      expect(execCount).toBe(2);

      releaseCall();
      await waitUntil(() => dupResults.length === 1);
      expect(dupResults[0]).toEqual({
        callId: dupCallId,
        ok: true,
        result: { count: 2 },
      });

      // Completed tombstone duplicate replays cached result without re-executing
      conn.socket.send(callPayload);
      await waitUntil(() => dupResults.length === 2);
      expect(dupResults[1]).toEqual(dupResults[0]);
      expect(execCount).toBe(2);

      // 2. New connection with same machineId supersedes old generation and aborts in-flight call
      const supersededPromise = ctx.machineCallCoordinator.call({
        userId: user.id,
        machineId,
        tool: 'shell',
        args: { mode: 'hang', command: 'sleep 30' },
      });
      const supersededAssert = expect(supersededPromise).rejects.toMatchObject({
        code: 'SANDBOX_UNAVAILABLE',
      });
      await waitUntil(() => ctx.machineCallCoordinator.pendingCount === 1);

      const creds2 = createMemoryMachineCredentials(machineId, token);
      const bridge2 = new MachineBridgeClient({
        serverBaseUrl: baseUrl,
        serverMachineWsUrl: machineWsUrl,
        credentialStore: creds2.store,
        appVersion: '0.1.0',
        createWebSocket: createNodeMachineWsAdapter,
        toolHandler: async () => ({ ok: true }),
      });
      cleanups.push(async () => {
        bridge2.dispose();
      });
      bridge2.start();
      await waitUntil(() => bridge2.getSnapshot().status === 'connected');
      await supersededAssert;
      expect(ctx.machineCallCoordinator.pendingCount).toBe(0);
    });

    it('does not leak WsConnectionRegistry when a /ws client closes during async admit', async () => {
      const { ctx, client, user, token, baseUrl } = await setupServerAndClient();
      client.dispose();
      await waitUntil(() => ctx.registry.getConnectionCountForUser(user.id) === 0);

      const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ purpose: 'client' }),
      });
      const { ticket } = (await ticketRes.json()) as { ticket: string };

      let releaseLookup = (): void => {};
      let lookupStarted = false;
      const originalFindUser = ctx.repository.findUserById.bind(ctx.repository);
      ctx.repository.findUserById = async (id: string) => {
        lookupStarted = true;
        await new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        return originalFindUser(id);
      };

      const wsUrl = `${baseUrl.replace('http://', 'ws://')}/ws?ticket=${encodeURIComponent(ticket)}`;
      const earlyWs = new WebSocket(wsUrl);
      await waitUntil(() => lookupStarted);
      earlyWs.close();
      await new Promise<void>((resolve) => {
        if (earlyWs.readyState === WebSocket.CLOSED) resolve();
        else earlyWs.once('close', () => resolve());
      });

      releaseLookup();
      await new Promise((r) => setTimeout(r, 40));
      expect(ctx.registry.getConnectionCountForUser(user.id)).toBe(0);
    });
  },
);
