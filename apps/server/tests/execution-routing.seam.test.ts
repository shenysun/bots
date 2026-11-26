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
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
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
  });
}

async function waitFor(
  predicate: () => boolean,
  label = 'condition',
  timeoutMs = 1_500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

interface RecordedTurn {
  readonly input: InferenceRunRequest;
  readonly toolResultText: string;
}

describe('Primary Seam: Online-Aware Execution Target Routing & Lease Hot-Swap', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  async function bootTestServer(
    onTurn: (input: InferenceRunRequest) => Promise<string>,
  ): Promise<{
    server: BotsServerContext;
    baseUrl: string;
    driver: InMemoryCloudSandboxDriver;
    turns: RecordedTurn[];
  }> {
    const repository = new InMemoryBotsRepository();
    const driver = new InMemoryCloudSandboxDriver();
    const turns: RecordedTurn[] = [];
    let sessionCounter = 0;

    const runner: InferenceRunner = {
      async *runTurn(input): AsyncGenerator<InferenceStreamEvent> {
        const sessionId = input.resumeSessionId ?? `sdk-sess-${++sessionCounter}`;
        yield { type: 'session_id', sessionId };
        const toolResultText = await onTurn(input);
        turns.push({ input, toolResultText });
        yield { type: 'text_delta', delta: toolResultText };
        yield {
          type: 'completed',
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: toolResultText,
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
      BOTS_THREAD_LEASE_TTL_MS: '60000',
    });

    const server = await buildServer({
      env,
      repository,
      sandboxDriver: driver,
      inferenceRunner: runner,
    });
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = server.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => server.app.close());
    return { server, baseUrl, driver, turns };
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
      displayName: 'Routing Tester',
    });
    await client.refreshMachines();
    return { client, getToken: () => getStoredToken()! };
  }

  it('routes auto to cloud when offline, hot-swaps lease & prompt to desktop when online, and keeps prefer_desktop isolated', async () => {
    const desktopToolCalls: string[] = [];
    const { server, baseUrl, driver, turns } = await bootTestServer(
      async (input) => {
        const result = await input.computerTools.invoke('read_file', {
          path: 'README.md',
        });
        return result
          ? `${result.ok ? 'ok' : result.code}:${result.message}`
          : 'no-tools';
      },
    );

    const { client, getToken } = await registerClient(
      baseUrl,
      'routing@bots.local',
    );
    const defaultBot = client.getState().bots[0]!;
    const defaultThreadId = client.getState().selectedThreadId!;

    // 1. Offline + auto -> routes to CloudSandbox
    await client.sendMessage(defaultThreadId, 'run on cloud');
    await waitFor(() => turns.length === 1);
    expect(driver.createdCount).toBe(1);
    expect(turns[0]!.input.systemPrompt).toContain(
      '# Execution Workspace (Personal Cloud Sandbox)',
    );
    const cloudConfigDir = turns[0]!.input.claudeConfigDir;
    const sdkSessionId = turns[0]!.input.resumeSessionId ?? 'sdk-sess-1';

    // 2. Create a prefer_desktop Bot while offline -> never touches CloudSandbox
    const userId = client.getState().user!.id;
    const { bot: desktopOnlyBot, initialThread: desktopThread } =
      await server.repository.createDerivedBotWithInitialThread({
        userId,
        name: 'Desktop Specialist',
        description: 'Requires local machine',
        avatar: 'laptop',
        systemPrompt: 'Work on local files.',
        executionEnabled: true,
        webSearchEnabled: false,
        targetPreference: 'prefer_desktop',
      });
    await client.refreshBots();
    await client.selectBot(desktopOnlyBot.id);
    await waitFor(
      () =>
        client.getState().executionTargetStatus.kind === 'desktop_host' &&
        client.getState().executionTargetStatus.status === 'offline',
      'prefer_desktop offline status',
    );

    await client.sendMessage(desktopThread.id, 'try offline desktop');
    await waitFor(() => turns.length === 2);
    expect(driver.createdCount).toBe(1);
    expect(turns[1]!.input.systemPrompt).toContain(
      '# Execution Workspace (Desktop Host — Unavailable)',
    );
    expect(turns[1]!.toolResultText).toContain('No Desktop Host is currently online');

    // 3. Connect Desktop Host with remoteUseEnabled: true
    await client.selectBot(defaultBot.id);
    await client.selectThread(defaultThreadId);
    const bridge = createTestMachineBridge({
      baseUrl,
      machineId: 'machine-mac-1',
      label: 'Alice MacBook',
      defaultCwd: '/Users/alice/projects',
      token: getToken(),
      toolHandler: async (tool, args) => {
        desktopToolCalls.push(`${tool}:${String(args.path ?? '')}`);
        return {
          path: String(args.path ?? 'README.md'),
          content: '/Users/alice/projects\n',
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          truncated: false,
        };
      },
    });
    cleanups.push(async () => {
      bridge.dispose();
    });
    bridge.start();

    await waitFor(() => client.getState().machines.length === 1);
    const machines = client.getState().machines;
    await client.toggleMachineRemoteUse(machines[0]!.machineId, true);
    await waitFor(
      () =>
        client.getState().executionTargetStatus.kind === 'desktop_host' &&
        client.getState().executionTargetStatus.status === 'connected',
    );

    // 4. Next turn on defaultThread (same thread, auto) hot-swaps lease & preserves sdkSessionId
    await client.sendMessage(defaultThreadId, 'run on desktop');
    await waitFor(() => turns.length === 3);
    expect(desktopToolCalls).toEqual(['read_file:README.md']);
    expect(turns[2]!.input.systemPrompt).toContain(
      '# Execution Workspace (Desktop Host)',
    );
    expect(turns[2]!.input.systemPrompt).toContain('/Users/alice/projects');
    expect(turns[2]!.input.resumeSessionId).toBe(sdkSessionId);
    expect(turns[2]!.input.claudeConfigDir).not.toBe(cloudConfigDir);

    // 5. cloud_only Bot stays on CloudSandbox even while Desktop Host is ready
    const { bot: cloudOnlyBot, initialThread: cloudThread } =
      await server.repository.createDerivedBotWithInitialThread({
        userId,
        name: 'Cloud Specialist',
        description: 'Always cloud',
        avatar: 'cloud',
        systemPrompt: 'Work in cloud.',
        executionEnabled: true,
        webSearchEnabled: false,
        targetPreference: 'cloud_only',
      });
    await client.refreshBots();
    await client.selectBot(cloudOnlyBot.id);
    await waitFor(
      () => client.getState().executionTargetStatus.kind === 'cloud_sandbox',
    );
    await client.sendMessage(cloudThread.id, 'force cloud');
    await waitFor(() => turns.length === 4);
    expect(turns[3]!.input.systemPrompt).toContain(
      '# Execution Workspace (Personal Cloud Sandbox)',
    );
    expect(desktopToolCalls).toHaveLength(1);
  });

  it('enforces generation fence mid-turn if desktop reconnects during a turn', async () => {
    let releaseSecondToolCall!: () => void;
    const firstCallStarted = new Promise<void>((resolve) => {
      releaseSecondToolCall = resolve;
    });
    let step = 0;
    let secondCallError = '';

    const { baseUrl } = await bootTestServer(async (input) => {
      const first = await input.computerTools.invoke('read_file', {
        path: 'first.txt',
      });
      releaseSecondToolCall();
      await new Promise((resolve) => setTimeout(resolve, 120));
      const second = await input.computerTools.invoke('read_file', {
        path: 'second.txt',
      });
      secondCallError =
        second && !second.ok ? `${second.code}:${second.message}` : '';
      return `${first?.ok ? 'ok' : 'err'}|${secondCallError}`;
    });

    const { client, getToken } = await registerClient(
      baseUrl,
      'fence@bots.local',
    );
    const threadId = client.getState().selectedThreadId!;
    const token = getToken();

    let activeBridge = createTestMachineBridge({
      baseUrl,
      machineId: 'machine-fence',
      label: 'Fence Mac',
      defaultCwd: '/Users/fence',
      token,
      toolHandler: async () => {
        step += 1;
        return {
          path: 'first.txt',
          content: `ok-${step}`,
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          truncated: false,
        };
      },
    });
    cleanups.push(async () => {
      activeBridge.dispose();
    });
    activeBridge.start();

    await waitFor(
      () => client.getState().machines.length === 1,
      'machine-fence registered',
    );
    await client.toggleMachineRemoteUse('machine-fence', true);
    await waitFor(
      () =>
        client.getState().executionTargetStatus.kind === 'desktop_host' &&
        client.getState().executionTargetStatus.status === 'connected',
    );

    const turnDone = client.sendMessage(threadId, 'test generation fence');
    await firstCallStarted;

    // Reconnect same machineId -> bumps generation in MachineRegistry
    activeBridge.dispose();
    activeBridge = createTestMachineBridge({
      baseUrl,
      machineId: 'machine-fence',
      label: 'Fence Mac',
      defaultCwd: '/Users/fence',
      token,
      toolHandler: async () => ({
        path: 'second.txt',
        content: 'new-gen',
        totalLines: 1,
        startLine: 1,
        endLine: 1,
        truncated: false,
      }),
    });
    cleanups.push(async () => {
      activeBridge.dispose();
    });
    activeBridge.start();

    await turnDone;
    await waitFor(() => secondCallError.length > 0);
    expect(secondCallError).toMatch(/connection changed during turn|offline/i);
  });

  it('lists only the current user desktop machines and active target via computer MCP list_machines', async () => {
    let listedData: unknown = null;
    const { baseUrl } = await bootTestServer(async (input) => {
      const res = await input.computerTools.invoke('list_machines', {});
      expect(res.ok).toBe(true);
      listedData = res.data;
      return 'Listed machines.';
    });

    const { client: clientA, getToken: getTokenA } = await registerClient(
      baseUrl,
      'list-a@bots.local',
    );
    const threadAId = clientA.getState().selectedThreadId!;

    const { client: clientB, getToken: getTokenB } = await registerClient(
      baseUrl,
      'list-b@bots.local',
    );

    const bridgeA = createTestMachineBridge({
      baseUrl,
      machineId: 'mac-user-a',
      label: 'Alice Mac',
      defaultCwd: '/Users/alice',
      token: getTokenA(),
      toolHandler: async () => ({}),
    });
    const bridgeB = createTestMachineBridge({
      baseUrl,
      machineId: 'mac-user-b',
      label: 'Bob Mac',
      defaultCwd: '/Users/bob',
      token: getTokenB(),
      toolHandler: async () => ({}),
    });
    cleanups.push(async () => {
      bridgeA.dispose();
      bridgeB.dispose();
    });
    bridgeA.start();
    bridgeB.start();

    await waitFor(() =>
      clientA.getState().machines.some((m) => m.machineId === 'mac-user-a' && m.online),
    );
    await waitFor(() =>
      clientB.getState().machines.some((m) => m.machineId === 'mac-user-b' && m.online),
    );

    await clientA.toggleMachineRemoteUse('mac-user-a', true);
    await waitFor(
      () =>
        clientA.getState().executionTargetStatus.kind === 'desktop_host' &&
        clientA.getState().executionTargetStatus.status === 'connected',
    );

    await clientA.sendMessage(threadAId, 'list my machines');
    await waitFor(() => listedData !== null);

    expect(listedData).toMatchObject({
      executionEnabled: true,
      targetPreference: 'auto',
      activeTarget: {
        kind: 'desktop_host',
        available: true,
        machineId: 'mac-user-a',
        label: 'Alice Mac',
      },
      machines: [
        expect.objectContaining({
          machineId: 'mac-user-a',
          label: 'Alice Mac',
          online: true,
          remoteUseEnabled: true,
        }),
      ],
    });
    const snapshot = listedData as { machines: Array<{ machineId: string }> };
    expect(snapshot.machines).toHaveLength(1);
    expect(snapshot.machines.some((m) => m.machineId === 'mac-user-b')).toBe(false);
  });
});
