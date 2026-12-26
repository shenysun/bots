import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import type { ApprovalRequestedNotice } from '../src/execution/approval-coordinator.js';
import { createDesktopHostExecutionTarget } from '../src/execution/desktop-target-adapter.js';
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

async function loadDesktopToolCallHandler(options: {
  readonly defaultCwd: string;
  readonly trashItem?: (absolutePath: string) => Promise<void>;
}): Promise<MachineToolCallHandler> {
  const executorPath = path.resolve(
    import.meta.dirname,
    '../../desktop/src/main/executor/index.ts',
  );
  const mod = (await import(executorPath)) as {
    createDesktopToolCallHandler: (opts?: {
      defaultCwd?: string;
      trashItem?: (absolutePath: string) => Promise<void>;
    }) => MachineToolCallHandler;
  };
  return mod.createDesktopToolCallHandler(options);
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
  'DesktopHostExecutionTarget delete_path Cross-Package Seam ($label)',
  ({ createRepo }) => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        await fn?.();
      }
    });

    async function setupServerAndDesktop(options?: {
      readonly capabilities?: readonly string[];
      readonly trashItem?: (absolutePath: string) => Promise<void>;
      readonly toolHandler?: MachineToolCallHandler;
    }) {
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
      const client: BotsClient = createBotsClient({ baseUrl, wsUrl, bridge });
      cleanups.push(async () => {
        client.dispose();
      });

      await client.devQuickLogin();
      const user = client.getState().user;
      if (!user) throw new Error('Expected authenticated user');
      const token = getStoredToken();
      if (!token) throw new Error('Expected session token');

      const tempDir = await realpath(
        await mkdtemp(path.join(tmpdir(), 'bots-delete-seam-')),
      );
      const trashDir = await mkdtemp(path.join(tmpdir(), 'bots-delete-trash-'));
      cleanups.push(async () => {
        await rm(tempDir, { recursive: true, force: true });
        await rm(trashDir, { recursive: true, force: true });
      });

      const trashedPaths: string[] = [];
      const defaultTrashSpy = vi.fn(async (resolvedPath: string) => {
        trashedPaths.push(resolvedPath);
        const dest = path.join(
          trashDir,
          `${trashedPaths.length}-${path.basename(resolvedPath)}`,
        );
        await rename(resolvedPath, dest);
      });
      const trashSpy = options?.trashItem ?? defaultTrashSpy;

      const machineId = `m-del-${randomUUID().slice(0, 8)}`;
      const creds = createMemoryMachineCredentials(machineId, token);
      const toolHandler =
        options?.toolHandler ??
        (await loadDesktopToolCallHandler({
          defaultCwd: tempDir,
          trashItem: trashSpy,
        }));
      const bridgeClient = new MachineBridgeClient({
        serverBaseUrl: baseUrl,
        serverMachineWsUrl: machineWsUrl,
        credentialStore: creds.store,
        appVersion: '0.1.0',
        label: 'Delete Seam Desktop',
        platform: 'darwin',
        arch: 'arm64',
        ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
        createWebSocket: createNodeMachineWsAdapter,
        toolHandler,
      });
      cleanups.push(async () => {
        bridgeClient.dispose();
      });

      bridgeClient.start();
      await waitUntil(() => bridgeClient.getSnapshot().status === 'connected');
      await client.toggleMachineRemoteUse(machineId, true);
      await waitUntil(() => bridgeClient.getSnapshot().remoteUseEnabled);

      const conn = ctx.machineRegistry.getConnection(user.id, machineId);
      if (!conn) throw new Error('Expected registered machine connection');

      const notices: ApprovalRequestedNotice[] = [];
      const sessionId = `session-${randomUUID().slice(0, 8)}`;
      const runId = `run-${randomUUID().slice(0, 8)}`;
      const approvalGateSpy = vi.fn(
        async (gateInput: {
          readonly tool: Parameters<
            typeof ctx.approvalCoordinator.requestApproval
          >[0]['tool'];
          readonly args: Record<string, unknown>;
          readonly signal?: AbortSignal;
          readonly destructivePreview?: Parameters<
            typeof ctx.approvalCoordinator.requestApproval
          >[0]['destructivePreview'];
        }) => {
          await ctx.approvalCoordinator.requestApproval({
            userId: user.id,
            sessionId,
            runId,
            machineId,
            machineLabel: 'Delete Seam Desktop',
            tool: gateInput.tool,
            args: gateInput.args,
            signal: gateInput.signal,
            ...(gateInput.destructivePreview
              ? { destructivePreview: gateInput.destructivePreview }
              : {}),
            onRequested: (notice) => {
              notices.push(notice);
            },
          });
        },
      );

      const target = createDesktopHostExecutionTarget({
        userId: user.id,
        machineId,
        expectedGeneration: conn.generation,
        capabilities: conn.capabilities,
        coordinator: ctx.machineCallCoordinator,
        approvalGate: approvalGateSpy,
      });

      return {
        ctx,
        user,
        machineId,
        sessionId,
        runId,
        tempDir,
        trashDir,
        trashedPaths,
        defaultTrashSpy,
        notices,
        approvalGateSpy,
        target,
      };
    }

    it('previews before approval, blocks allow_for_session, denies cleanly, then moves to Trash on allow_once', async () => {
      const {
        ctx,
        user,
        sessionId,
        runId,
        tempDir,
        trashDir,
        trashedPaths,
        notices,
        target,
      } = await setupServerAndDesktop({ capabilities: ['delete_path'] });

      const folderPath = path.join(tempDir, 'cleanup-dir');
      await mkdir(path.join(folderPath, 'nested'), { recursive: true });
      await writeFile(path.join(folderPath, 'a.txt'), 'hello', 'utf8'); // 5 bytes
      await writeFile(path.join(folderPath, 'nested', 'b.txt'), '0123456789', 'utf8'); // 10 bytes
      await symlink(path.join(folderPath, 'a.txt'), path.join(folderPath, 'link.txt'));

      // 1. Deny path + preview verification + non-exemptible check
      const denyPromise = target.deletePath({ paths: ['cleanup-dir'] });
      const denyAssertion = expect(denyPromise).rejects.toMatchObject({
        code: 'APPROVAL_DENIED',
      });

      await waitUntil(() => notices.length === 1);
      const denyNotice = notices[0]!;
      expect(denyNotice.category).toBe('file_delete');
      expect(denyNotice.destructivePreview).toMatchObject({
        mode: 'trash',
        fileCount: 2,
        dirCount: 2,
        symlinkCount: 1,
        totalBytes: 15,
        truncated: false,
        targets: [{ path: folderPath, kind: 'dir' }],
      });

      const pendingItems = ctx.approvalCoordinator.listPendingByUser(user.id);
      expect(pendingItems).toHaveLength(1);
      expect(pendingItems[0]?.destructivePreview).toEqual(denyNotice.destructivePreview);

      // Nothing deleted prior to user decision
      expect(existsSync(folderPath)).toBe(true);
      expect(trashedPaths).toHaveLength(0);

      // file_delete must reject allow_for_session and remain pending
      const sessionAttempt = ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId,
        runId,
        approvalId: denyNotice.approvalId,
        decision: 'allow_for_session',
      });
      expect(sessionAttempt.resolved).toBe(false);
      expect(ctx.approvalCoordinator.listPendingByUser(user.id)).toHaveLength(1);

      // Deny settles cleanly with zero filesystem mutation
      const denyResolved = ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId,
        runId,
        approvalId: denyNotice.approvalId,
        decision: 'deny',
      });
      expect(denyResolved).toEqual({
        resolved: true,
        approvalId: denyNotice.approvalId,
        outcome: 'deny',
      });
      await denyAssertion;
      expect(existsSync(path.join(folderPath, 'nested', 'b.txt'))).toBe(true);
      expect(trashedPaths).toHaveLength(0);

      // 2. Trash Approve path
      const approvePromise = target.deletePath({ paths: ['cleanup-dir'] });
      await waitUntil(() => notices.length === 2);
      const approveNotice = notices[1]!;

      const allowResolved = ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId,
        runId,
        approvalId: approveNotice.approvalId,
        decision: 'allow_once',
      });
      expect(allowResolved.resolved).toBe(true);

      const deleteResult = await approvePromise;
      expect(deleteResult).toEqual({
        mode: 'trash',
        deleted: [{ path: folderPath, kind: 'dir' }],
        missing: [],
        failed: [],
      });
      expect(trashedPaths).toEqual([folderPath]);
      expect(existsSync(folderPath)).toBe(false);
      expect(
        await readFile(path.join(trashDir, '1-cleanup-dir', 'nested', 'b.txt'), 'utf8'),
      ).toBe('0123456789');
    });

    it('permanently deletes without calling trashItem and aborts with EDIT_CONFLICT on approval-window drift', async () => {
      const {
        ctx,
        user,
        sessionId,
        runId,
        tempDir,
        trashedPaths,
        notices,
        target,
      } = await setupServerAndDesktop({ capabilities: ['delete_path'] });

      // Happy path: permanent: true removes file/dir directly without trashItem
      const permDir = path.join(tempDir, 'perm-dir');
      await mkdir(permDir, { recursive: true });
      await writeFile(path.join(permDir, 'wipe.txt'), 'gone forever', 'utf8');

      const permPromise = target.deletePath({
        paths: ['perm-dir'],
        permanent: true,
      });
      await waitUntil(() => notices.length === 1);
      expect(notices[0]?.destructivePreview?.mode).toBe('permanent');

      ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId,
        runId,
        approvalId: notices[0]!.approvalId,
        decision: 'allow_once',
      });

      const permResult = await permPromise;
      expect(permResult).toEqual({
        mode: 'permanent',
        deleted: [{ path: permDir, kind: 'dir' }],
        missing: [],
        failed: [],
      });
      expect(existsSync(permDir)).toBe(false);
      expect(trashedPaths).toHaveLength(0);

      // Drift path: mutating directory contents during approval window triggers EDIT_CONFLICT
      const driftDir = path.join(tempDir, 'drift-dir');
      await mkdir(driftDir, { recursive: true });
      await writeFile(path.join(driftDir, 'original.txt'), 'v1', 'utf8');

      const driftPromise = target.deletePath({
        paths: ['drift-dir'],
        permanent: true,
      });
      const driftAssertion = expect(driftPromise).rejects.toMatchObject({
        code: 'EDIT_CONFLICT',
      });
      await waitUntil(() => notices.length === 2);

      // Mutate directory contents after preview_delete computed expectedDigest
      await writeFile(path.join(driftDir, 'surprise.txt'), 'new file', 'utf8');

      ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId,
        runId,
        approvalId: notices[1]!.approvalId,
        decision: 'allow_once',
      });

      await driftAssertion;
      expect(existsSync(path.join(driftDir, 'original.txt'))).toBe(true);
      expect(existsSync(path.join(driftDir, 'surprise.txt'))).toBe(true);
    });

    it('surfaces TRASH_UNAVAILABLE with zero permanent fallback when trashItem fails', async () => {
      const failingTrash = vi.fn(async () => {
        throw new Error('OS trash daemon unavailable');
      });
      const {
        ctx,
        user,
        sessionId,
        runId,
        tempDir,
        notices,
        target,
      } = await setupServerAndDesktop({
        capabilities: ['delete_path'],
        trashItem: failingTrash,
      });

      const filePath = path.join(tempDir, 'precious.txt');
      await writeFile(filePath, 'do-not-destroy', 'utf8');

      const deletePromise = target.deletePath({ paths: ['precious.txt'] });
      const deleteAssertion = expect(deletePromise).rejects.toMatchObject({
        code: 'TRASH_UNAVAILABLE',
      });
      await waitUntil(() => notices.length === 1);

      ctx.approvalCoordinator.resolveApproval({
        userId: user.id,
        sessionId,
        runId,
        approvalId: notices[0]!.approvalId,
        decision: 'allow_once',
      });

      await deleteAssertion;
      expect(failingTrash).toHaveBeenCalledWith(filePath);
      expect(existsSync(filePath)).toBe(true);
      expect(await readFile(filePath, 'utf8')).toBe('do-not-destroy');
    });

    it('fails fast with SANDBOX_UNAVAILABLE on legacy host lacking delete_path capability and NOT_FOUND when all paths are missing', async () => {
      const legacyHandler = vi.fn(async () => ({}));
      const legacy = await setupServerAndDesktop({
        // Omit capabilities to simulate legacy Desktop Host
        toolHandler: legacyHandler,
      });

      await expect(
        legacy.target.deletePath({ paths: ['anything.txt'] }),
      ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
      expect(legacy.approvalGateSpy).not.toHaveBeenCalled();
      expect(legacyHandler).not.toHaveBeenCalled();

      // Capable host with all-missing targets fails fast with NOT_FOUND before approval
      const capable = await setupServerAndDesktop({
        capabilities: ['delete_path'],
      });
      await expect(
        capable.target.deletePath({ paths: ['does-not-exist.txt'] }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(capable.notices).toHaveLength(0);
      expect(capable.approvalGateSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ tool: 'delete_path' }),
      );
    });
  },
);
