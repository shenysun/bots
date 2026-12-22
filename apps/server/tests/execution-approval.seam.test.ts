import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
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
import type { MachineApprovalRequestedFrame } from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

function createBearerBridge(): {
  bridge: PlatformBridge;
  getStoredToken: () => string | null;
} {
  let storedToken: string | null = null;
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

function createTestMachineBridge(input: {
  baseUrl: string;
  machineId: string;
  label: string;
  defaultCwd: string;
  token: string;
  toolHandler: MachineToolCallHandler;
  onApprovalRequested?: (frame: MachineApprovalRequestedFrame) => void;
}): MachineBridgeClient {
  const credentialStore: MachineCredentialSource = {
    getSessionToken: async () => input.token,
    getOrCreateMachineId: async () => input.machineId,
    clearSessionToken: async () => undefined,
    onTokenChange: () => () => undefined,
  };
  return new MachineBridgeClient({
    serverBaseUrl: input.baseUrl,
    serverMachineWsUrl: `${input.baseUrl.replace(/^http/, 'ws')}/ws/machine`,
    credentialStore,
    appVersion: '0.2.0',
    label: input.label,
    platform: 'darwin',
    arch: 'arm64',
    defaultCwd: input.defaultCwd,
    fetchFn: (url, init) => globalThis.fetch(url, init),
    createWebSocket: (url) => createNodeMachineWsAdapter(url),
    toolHandler: input.toolHandler,
    onApprovalRequested: input.onApprovalRequested,
  });
}

async function waitFor(
  predicate: () => boolean,
  label = 'condition',
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function findPendingApproval(client: BotsClient, threadId: string) {
  const run = client.getState().activeRunBySessionId[threadId];
  const tool = run?.toolCalls.find(
    (tc) => tc.status === 'awaiting_approval' && tc.approval,
  );
  return run && tool?.approval ? { runId: run.runId, approval: tool.approval } : null;
}

describe('Execution Approval Seam', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  async function bootServer(
    onTurn: (input: InferenceRunRequest) => Promise<string>,
    approvalTimeoutMs = 60_000,
  ): Promise<{ server: BotsServerContext; baseUrl: string; turns: string[] }> {
    const repository = new InMemoryBotsRepository();
    const driver = new InMemoryCloudSandboxDriver();
    const turns: string[] = [];

    const runner: InferenceRunner = {
      async *runTurn(input): AsyncGenerator<InferenceStreamEvent> {
        yield { type: 'session_id', sessionId: `sess-${turns.length + 1}` };
        const resultText = await onTurn(input);
        turns.push(resultText);
        yield { type: 'text_delta', delta: resultText };
        yield {
          type: 'completed',
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: resultText,
            createdAt: new Date().toISOString(),
          },
        };
      },
    };

    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL: 'mysql://localhost:3306/bots_test',
      SESSION_SECRET: 'seam-test-secret-0123456789abcdef',
      ANTHROPIC_API_KEY: 'test-key',
      ENABLE_DEV_LOGIN: 'true',
      BOTS_SESSION_LEASE_TTL_MS: '60000',
    });

    const server = await buildServer({
      env,
      repository,
      sandboxDriver: driver,
      inferenceRunner: runner,
      approvalCoordinator: new ApprovalCoordinator({ approvalTimeoutMs }),
    });
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = server.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => server.app.close());
    return { server, baseUrl, turns };
  }

  async function registerClient(
    baseUrl: string,
    email: string,
  ): Promise<{ client: BotsClient; getToken: () => string }> {
    const { bridge, getStoredToken } = createBearerBridge();
    const client = createBotsClient({
      baseUrl,
      wsUrl: `${baseUrl.replace(/^http/, 'ws')}/ws`,
      bridge,
    });
    cleanups.push(async () => {
      client.dispose();
    });
    await client.register({
      email,
      password: 'password1234',
      displayName: email,
    });
    await client.refreshMachines();
    return { client, getToken: () => getStoredToken()! };
  }

  async function connectDesktopHost(
    baseUrl: string,
    client: BotsClient,
    token: string,
    toolHandler: MachineToolCallHandler,
    onApprovalRequested?: (frame: MachineApprovalRequestedFrame) => void,
    machineId = `machine-${randomUUID().slice(0, 8)}`,
  ): Promise<{ bridge: MachineBridgeClient; machineId: string }> {
    const bridge = createTestMachineBridge({
      baseUrl,
      machineId,
      label: 'Test Mac',
      defaultCwd: '/Users/test/repo',
      token,
      toolHandler,
      onApprovalRequested,
    });
    cleanups.push(async () => {
      bridge.dispose();
    });
    bridge.start();
    await waitFor(
      () =>
        client
          .getState()
          .machines.some((m) => m.machineId === machineId && m.online),
      'machine connected',
    );
    const machine = client
      .getState()
      .machines.find((m) => m.machineId === machineId)!;
    if (!machine.remoteUseEnabled) {
      await client.toggleMachineRemoteUse(machineId, true);
    }
    await waitFor(
      () =>
        client.getState().executionTargetStatus.kind === 'desktop_host' &&
        client.getState().executionTargetStatus.status === 'connected',
      'desktop ready',
    );
    return { bridge, machineId };
  }

  it('skips approval for read-only tools, prompts for shell with machine notification, and honors allow_once vs allow_for_session vs deny', async () => {
    const executedTools: string[] = [];
    const machineNotices: MachineApprovalRequestedFrame[] = [];

    const { baseUrl, turns } = await bootServer(async (input) => {
      const prompt = input.userMessage;
      if (prompt === 'read') {
        const res = await input.computerTools.invoke('read_file', {
          path: 'README.md',
        });
        return res?.ok ? 'read-ok' : `read-err:${res?.code}`;
      }
      if (prompt === 'shell-1' || prompt === 'shell-2' || prompt === 'shell-3') {
        const res = await input.computerTools.invoke('shell', {
          command: `echo ${prompt}`,
        });
        return res?.ok ? `shell-ok:${prompt}` : `shell-err:${res?.code}`;
      }
      if (prompt === 'write-1') {
        const res = await input.computerTools.invoke('write_file', {
          path: 'a.txt',
          content: 'hello',
        });
        return res?.ok ? 'write-ok' : `write-err:${res?.code}`;
      }
      return 'unknown';
    });

    const { client, getToken } = await registerClient(baseUrl, 'approve@bots.local');
    const threadId = client.getState().selectedSessionId!;
    await connectDesktopHost(
      baseUrl,
      client,
      getToken(),
      async (tool, args) => {
        executedTools.push(`${tool}:${String(args.command ?? args.path ?? '')}`);
        if (tool === 'read_file') {
          return {
            path: 'README.md',
            content: 'hi',
            totalLines: 1,
            startLine: 1,
            endLine: 1,
            truncated: false,
          };
        }
        if (tool === 'write_file') {
          return { path: 'a.txt', bytesWritten: 5 };
        }
        return {
          stdout: 'ok',
          stderr: '',
          exitCode: 0,
          stdoutTruncated: false,
          stderrTruncated: false,
          cwd: '/Users/test/repo',
        };
      },
      (frame) => {
        machineNotices.push(frame);
      },
    );

    // 1. Read-only tool executes immediately without approval
    await client.sendMessage(threadId, 'read');
    await waitFor(() => turns.length === 1);
    expect(turns[0]).toBe('read-ok');
    expect(machineNotices).toHaveLength(0);

    // 2. Shell requires approval -> allow_once executes it and clears pending state
    await client.sendMessage(threadId, 'shell-1');
    await waitFor(() => findPendingApproval(client, threadId) !== null, 'pending shell-1');
    await waitFor(() => machineNotices.length === 1, 'machine approval notice 1');
    expect(machineNotices[0]!.category).toBe('shell');
    const pending1 = findPendingApproval(client, threadId)!;
    await client.resolveExecutionApproval({
sessionId: threadId,
      runId: pending1.runId,
      approvalId: pending1.approval.approvalId,
      decision: 'allow_once',
    });
    await waitFor(() => turns.length === 2);
    expect(turns[1]).toBe('shell-ok:shell-1');

    // 3. Second shell still prompts (allow_once did not exempt thread) -> allow_for_session
    await client.sendMessage(threadId, 'shell-2');
    await waitFor(() => findPendingApproval(client, threadId) !== null, 'pending shell-2');
    const pending2 = findPendingApproval(client, threadId)!;
    await client.resolveExecutionApproval({
sessionId: threadId,
      runId: pending2.runId,
      approvalId: pending2.approval.approvalId,
      decision: 'allow_for_session',
    });
    await waitFor(() => turns.length === 3);
    expect(turns[2]).toBe('shell-ok:shell-2');

    // 4. Third shell executes automatically without prompting
    await client.sendMessage(threadId, 'shell-3');
    await waitFor(() => turns.length === 4);
    expect(turns[3]).toBe('shell-ok:shell-3');
    expect(machineNotices).toHaveLength(2);

    // 5. Different category (file_write) still prompts -> deny rejects without invoking tool handler
    await client.sendMessage(threadId, 'write-1');
    await waitFor(() => findPendingApproval(client, threadId) !== null, 'pending write-1');
    const pendingWrite = findPendingApproval(client, threadId)!;
    expect(pendingWrite.approval.category).toBe('file_write');
    await client.resolveExecutionApproval({
sessionId: threadId,
      runId: pendingWrite.runId,
      approvalId: pendingWrite.approval.approvalId,
      decision: 'deny',
    });
    await waitFor(() => turns.length === 5);
    expect(turns[4]).toBe('write-err:APPROVAL_DENIED');
    expect(executedTools).not.toContain('write_file:a.txt');
  });

  it('syncs approval across multiple clients of the same user and blocks other users', async () => {
    const { baseUrl, turns } = await bootServer(async (input) => {
      const res = await input.computerTools.invoke('shell', {
        command: 'uname',
      });
      return res?.ok ? 'synced-ok' : `err:${res?.code}`;
    });

    const { client: clientA, getToken } = await registerClient(baseUrl, 'sync@bots.local');
    const tokenA = getToken();
    const { bridge: bridgeB } = createBearerBridge();
    const clientB = createBotsClient({
      baseUrl,
      wsUrl: `${baseUrl.replace(/^http/, 'ws')}/ws`,
      bridge: bridgeB,
    });
    cleanups.push(async () => {
      clientB.dispose();
    });
    await clientB.login({ email: 'sync@bots.local', password: 'password1234' });

    const { client: otherUserClient } = await registerClient(baseUrl, 'other@bots.local');

    const threadId = clientA.getState().selectedSessionId!;
    await clientB.selectSession(threadId);
    await connectDesktopHost(baseUrl, clientA, tokenA, async () => ({
      stdout: 'Darwin',
      stderr: '',
      exitCode: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      cwd: '/Users/test/repo',
    }));

    await clientA.sendMessage(threadId, 'run uname');
    await waitFor(() => findPendingApproval(clientB, threadId) !== null, 'clientB sees approval');

    const pending = findPendingApproval(clientB, threadId)!;
    await expect(
      otherUserClient.resolveExecutionApproval({
  sessionId: threadId,
        runId: pending.runId,
        approvalId: pending.approval.approvalId,
        decision: 'allow_once',
      }),
    ).rejects.toThrow();

    await clientB.resolveExecutionApproval({
sessionId: threadId,
      runId: pending.runId,
      approvalId: pending.approval.approvalId,
      decision: 'allow_once',
    });

    await waitFor(() => turns.length === 1);
    expect(turns[0]).toBe('synced-ok');
    expect(findPendingApproval(clientA, threadId)).toBeNull();
    expect(findPendingApproval(clientB, threadId)).toBeNull();
  });

  it('rejects tool call with APPROVAL_TIMEOUT when approval expires', async () => {
    const { baseUrl, turns } = await bootServer(async (input) => {
      const res = await input.computerTools.invoke('shell', {
        command: 'sleep 1',
      });
      return res?.ok ? 'unexpected-ok' : `timeout:${res?.code}`;
    }, 80);

    const { client, getToken } = await registerClient(baseUrl, 'timeout@bots.local');
    const threadId = client.getState().selectedSessionId!;
    await connectDesktopHost(baseUrl, client, getToken(), async () => ({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }));

    await client.sendMessage(threadId, 'trigger timeout');
    await waitFor(() => turns.length === 1);
    expect(turns[0]).toBe('timeout:APPROVAL_TIMEOUT');
  });

  it('restores pending approval via chat.subscribe snapshot, isolates exemptions across sessions, and revokes on stopRun / remote-use disable', async () => {
    const { server, baseUrl, turns } = await bootServer(async (input) => {
      const res = await input.computerTools.invoke('shell', {
        command: input.userMessage,
      });
      return res?.ok ? `ok:${input.userMessage}` : `err:${res?.code}`;
    }, 5_000);

    const { client: clientA, getToken } = await registerClient(
      baseUrl,
      'lifecycle@bots.local',
    );
    const tokenA = getToken();
    const thread1 = clientA.getState().selectedSessionId!;
    await connectDesktopHost(baseUrl, clientA, tokenA, async () => ({
      stdout: 'ok',
      stderr: '',
      exitCode: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      cwd: '/Users/test/repo',
    }));

    // 1. Trigger pending approval on clientA, then attach a fresh clientB (simulating refresh)
    //    and verify ChatRunSnapshot restores the awaiting_approval card.
    await clientA.sendMessage(thread1, 'cmd-snapshot');
    await waitFor(
      () => findPendingApproval(clientA, thread1) !== null,
      'pending cmd-snapshot',
    );

    const { bridge: bridgeB } = createBearerBridge();
    const clientB = createBotsClient({
      baseUrl,
      wsUrl: `${baseUrl.replace(/^http/, 'ws')}/ws`,
      bridge: bridgeB,
    });
    cleanups.push(async () => {
      clientB.dispose();
    });
    await clientB.login({
      email: 'lifecycle@bots.local',
      password: 'password1234',
    });
    await clientB.selectSession(thread1);
    await waitFor(
      () => findPendingApproval(clientB, thread1) !== null,
      'clientB restores pending approval from snapshot',
    );

    const restored = findPendingApproval(clientB, thread1)!;
    await clientB.resolveExecutionApproval({
      sessionId: thread1,
      runId: restored.runId,
      approvalId: restored.approval.approvalId,
      decision: 'allow_for_session',
    });
    await waitFor(() => turns.length === 1);
    expect(turns[0]).toBe('ok:cmd-snapshot');

    // 2. Cross-session isolation: another Bot's session must NOT inherit thread1's exemption.
    const userId = clientA.getState().user!.id;
    const { bot: bot2 } = await server.repository.createDerivedBot({
      userId,
      name: 'Second Bot',
      description: 'Isolated session',
      avatar: 'spark',
      systemPrompt: 'sys',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
    });
    await clientA.refreshBots();
    const thread2 = { id: bot2.id };
    await clientA.selectSession(thread2.id);
    await clientA.sendMessage(thread2.id, 'cmd-thread2');
    await waitFor(
      () => findPendingApproval(clientA, thread2.id) !== null,
      'thread2 requires fresh approval',
    );

    // 3. stopRun cancels the pending approval cleanly.
    await clientA.stopRun(thread2.id);
    await waitFor(
      () =>
        clientA.getState().activeRunBySessionId[thread2.id] === undefined &&
        turns.length === 2,
      'thread2 run stopped',
    );
    expect(turns[1]).toBe('err:EXECUTION_ERROR');

    // 4. Disabling remote use revokes thread1's allow_for_session exemption.
    const machineId = clientA.getState().machines[0]!.machineId;
    await clientA.toggleMachineRemoteUse(machineId, false);
    await clientA.toggleMachineRemoteUse(machineId, true);
    await waitFor(
      () =>
        clientA.getState().executionTargetStatus.kind === 'desktop_host' &&
        clientA.getState().executionTargetStatus.status === 'connected',
      'desktop re-enabled',
    );

    await clientA.selectSession(thread1);
    await clientA.sendMessage(thread1, 'cmd-after-revoke');
    await waitFor(
      () => findPendingApproval(clientA, thread1) !== null,
      'thread1 requires approval again after remote-use disable',
    );
    const afterRevoke = findPendingApproval(clientA, thread1)!;
    await clientA.resolveExecutionApproval({
      sessionId: thread1,
      runId: afterRevoke.runId,
      approvalId: afterRevoke.approval.approvalId,
      decision: 'allow_once',
    });
    await waitFor(() => turns.length === 3);
    expect(turns[2]).toBe('ok:cmd-after-revoke');
  });

  it('starts tool execution timeout only after approval is granted', async () => {
    const { baseUrl, turns } = await bootServer(async (input) => {
      const res = await input.computerTools.invoke('shell', {
        command: 'echo fast-after-wait',
        timeoutMs: 120,
      });
      return res?.ok ? 'post-approval-ok' : `err:${res?.code}`;
    }, 5_000);

    const { client, getToken } = await registerClient(
      baseUrl,
      'timeout-budget@bots.local',
    );
    const threadId = client.getState().selectedSessionId!;
    await connectDesktopHost(baseUrl, client, getToken(), async () => ({
      stdout: 'fast-after-wait\n',
      stderr: '',
      exitCode: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      cwd: '/Users/test/repo',
    }));

    await client.sendMessage(threadId, 'wait longer than tool timeout');
    await waitFor(() => findPendingApproval(client, threadId) !== null);

    // Wait longer than the 120ms tool timeout BEFORE granting approval.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const pending = findPendingApproval(client, threadId)!;
    await client.resolveExecutionApproval({
sessionId: threadId,
      runId: pending.runId,
      approvalId: pending.approval.approvalId,
      decision: 'allow_once',
    });

    await waitFor(() => turns.length === 1);
    expect(turns[0]).toBe('post-approval-ok');
  });

  it('preserves an awaiting Execution Approval when queueing a pending message, and cancels it only on explicit interrupt-and-send', async () => {
    const resolvedEvents: Array<{ approvalId: string; outcome: string }> = [];
    const { baseUrl, turns } = await bootServer(async (input) => {
      if (input.userMessage.startsWith('run-shell')) {
        const res = await input.computerTools.invoke('shell', {
          command: `echo ${input.userMessage}`,
        });
        return res?.ok ? `ok:${input.userMessage}` : `err:${res?.code}`;
      }
      return `plain:${input.userMessage}`;
    }, 5_000);
    const { client, getToken } = await registerClient(baseUrl, 'pending-approval@bots.local');
    client.ws.onEvent('chat.tool.approval.resolved', (payload) => {
      resolvedEvents.push({ approvalId: payload.approvalId, outcome: payload.outcome });
    });
    const threadId = client.getState().selectedSessionId!;
    await connectDesktopHost(baseUrl, client, getToken(), async () => ({
      stdout: 'ok\n', stderr: '', exitCode: 0, stdoutTruncated: false, stderrTruncated: false, cwd: '/Users/test/repo',
    }));

    await client.sendMessage(threadId, 'run-shell-1');
    await waitFor(() => findPendingApproval(client, threadId) !== null);
    const firstApproval = findPendingApproval(client, threadId)!;
    const queued1 = await client.ws.call('chat.send', { sessionId: threadId, content: 'follow-up-after-approval' });
    expect(queued1).toMatchObject({ runId: null, queued: true });
    expect(resolvedEvents).toHaveLength(0);
    expect(findPendingApproval(client, threadId)?.approval.approvalId).toBe(firstApproval.approval.approvalId);
    await client.resolveExecutionApproval({
      sessionId: threadId, runId: firstApproval.runId, approvalId: firstApproval.approval.approvalId, decision: 'allow_once',
    });
    await waitFor(() => turns.length === 2);
    expect(turns).toEqual(['ok:run-shell-1', 'plain:follow-up-after-approval']);

    await client.sendMessage(threadId, 'run-shell-2');
    await waitFor(() => findPendingApproval(client, threadId) !== null);
    const secondApproval = findPendingApproval(client, threadId)!;
    await client.ws.call('chat.send', { sessionId: threadId, content: 'interrupt-now' });
    expect(findPendingApproval(client, threadId)?.approval.approvalId).toBe(secondApproval.approval.approvalId);
    const interrupted = await client.ws.call('chat.pending.interrupt', { sessionId: threadId });
    expect(interrupted.interruptedRunId).toBe(secondApproval.runId);
    expect(interrupted.dispatchedRunId).toBeTruthy();
    await waitFor(() => turns.includes('plain:interrupt-now'));
    expect(resolvedEvents).toContainEqual({ approvalId: secondApproval.approval.approvalId, outcome: 'cancelled' });
  });

  it('retains allow_for_session exemptions across transient Machine Bridge disconnect/reconnect and clears on machines.remove', async () => {
    const { baseUrl, turns } = await bootServer(async (input) => {
      const res = await input.computerTools.invoke('shell', {
        command: `echo ${input.userMessage}`,
      });
      return res?.ok ? `ok:${input.userMessage}` : `err:${res?.code}`;
    }, 5_000);
    const { client, getToken } = await registerClient(baseUrl, 'reconnect-exempt@bots.local');
    const token = getToken();
    const threadId = client.getState().selectedSessionId!;
    const toolHandler: MachineToolCallHandler = async () => ({
      stdout: 'ok\n', stderr: '', exitCode: 0, stdoutTruncated: false, stderrTruncated: false, cwd: '/Users/test/repo',
    });
    const firstConn = await connectDesktopHost(baseUrl, client, token, toolHandler);

    await client.sendMessage(threadId, 'before-disconnect');
    await waitFor(() => findPendingApproval(client, threadId) !== null, 'pending before-disconnect');
    const pending1 = findPendingApproval(client, threadId)!;
    await client.resolveExecutionApproval({
      sessionId: threadId, runId: pending1.runId, approvalId: pending1.approval.approvalId, decision: 'allow_for_session',
    });
    await waitFor(() => turns.length === 1);
    expect(turns[0]).toBe('ok:before-disconnect');

    firstConn.bridge.dispose();
    await waitFor(
      () => client.getState().machines.some((m) => m.machineId === firstConn.machineId && !m.online),
      'machine offline after disconnect',
    );
    const secondConn = await connectDesktopHost(baseUrl, client, token, toolHandler, undefined, firstConn.machineId);
    await client.sendMessage(threadId, 'after-reconnect');
    await waitFor(() => turns.length === 2);
    expect(turns[1]).toBe('ok:after-reconnect');

    secondConn.bridge.dispose();
    await waitFor(
      () => client.getState().machines.some((m) => m.machineId === firstConn.machineId && !m.online),
      'machine offline before remove',
    );
    await client.removeMachine(firstConn.machineId);
    await connectDesktopHost(baseUrl, client, token, toolHandler, undefined, firstConn.machineId);
    await client.sendMessage(threadId, 'after-remove');
    await waitFor(() => findPendingApproval(client, threadId) !== null, 'prompts again after machine removal');
    const pendingAfterRemove = findPendingApproval(client, threadId)!;
    await client.resolveExecutionApproval({
      sessionId: threadId, runId: pendingAfterRemove.runId, approvalId: pendingAfterRemove.approval.approvalId, decision: 'allow_once',
    });
    await waitFor(() => turns.length === 3);
    expect(turns[2]).toBe('ok:after-remove');
  });
});
