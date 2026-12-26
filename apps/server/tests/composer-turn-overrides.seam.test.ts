import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  MachineBridgeClient,
  WsRpcError,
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

function createBearerBridge(): { bridge: PlatformBridge; getStoredToken: () => string | null } {
  let storedToken: string | null = null;
  const storageMap = new Map<string, string>();
  const bridge: PlatformBridge = {
    sessionToken: {
      get: () => storedToken,
      set: (token) => { storedToken = token; },
      clear: () => { storedToken = null; },
    },
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.delete('cookie');
      return globalThis.fetch(input, { ...init, headers });
    },
    createWebSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    storage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => { storageMap.set(k, v); },
      removeItem: (k) => { storageMap.delete(k); },
    },
    randomUUID: () => randomUUID(),
  };
  return { bridge, getStoredToken: () => storedToken };
}

function createNodeMachineWsAdapter(url: string): MachineWebSocketLike {
  const ws = new WebSocket(url);
  const adapter: MachineWebSocketLike = {
    get readyState() { return ws.readyState; },
    onopen: null, onmessage: null, onclose: null, onerror: null,
    send: (data: string) => ws.send(data),
    close: (code?: number, reason?: string) => ws.close(code, reason),
  };
  ws.on('open', () => adapter.onopen?.({}));
  ws.on('message', (raw) => adapter.onmessage?.({ data: typeof raw === 'string' ? raw : raw.toString('utf8') }));
  ws.on('close', (code, reason) => adapter.onclose?.({ code, reason: reason.toString() }));
  ws.on('error', (err) => adapter.onerror?.(err));
  return adapter;
}

function createTestMachineBridge(input: {
  baseUrl: string; machineId: string; label: string; defaultCwd: string;
  token: string; toolHandler: MachineToolCallHandler;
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
    credentialStore, appVersion: '0.2.0', label: input.label,
    platform: 'darwin', arch: 'arm64', defaultCwd: input.defaultCwd,
    fetchFn: (url, init) => globalThis.fetch(url, init),
    createWebSocket: (url) => createNodeMachineWsAdapter(url),
    toolHandler: input.toolHandler,
  });
}

async function waitFor(predicate: () => boolean, label = 'condition', timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

interface RecordedTurn {
  readonly input: InferenceRunRequest;
  readonly reply: string;
}

describe('Primary Seam: Per-Turn Composer Overrides (/tier, /target, /skill)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function bootServer(options?: {
    envOverrides?: Record<string, string | undefined>;
    onTurn?: (input: InferenceRunRequest, index: number) => Promise<string>;
  }): Promise<{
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
        const reply = options?.onTurn
          ? await options.onTurn(input, turns.length)
          : `ok:${input.model}`;
        turns.push({ input, reply });
        yield { type: 'text_delta', delta: reply };
        yield {
          type: 'completed',
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: reply,
            createdAt: new Date().toISOString(),
          },
        };
      },
    };

    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL: 'mysql://localhost:3306/bots_test',
      SESSION_SECRET: 'turn-override-secret-0123456789abcdef',
      ANTHROPIC_API_KEY: 'test-key',
      ENABLE_DEV_LOGIN: 'true',
      BOTS_SESSION_LEASE_TTL_MS: '60000',
      BOTS_LLM_MODEL: 'claude-default-4',
      BOTS_LLM_TIER_FAST: 'claude-fast-4',
      BOTS_LLM_TIER_BALANCED: 'claude-balanced-4',
      BOTS_LLM_TIER_DEEP: 'claude-deep-4',
      ...options?.envOverrides,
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
    cleanups.push(async () => { client.dispose(); });
    await client.register({
      email,
      password: 'password1234',
      displayName: 'Override Tester',
    });
    await client.refreshMachines();
    return { client, getToken: () => getStoredToken()! };
  }

  async function waitForTurnSettled(
    client: BotsClient,
    sessionId: string,
    turns: readonly RecordedTurn[],
    expectedCount: number,
  ): Promise<void> {
    await waitFor(
      () =>
        turns.length >= expectedCount &&
        client.getState().activeRunBySessionId[sessionId] === undefined,
      `turn #${expectedCount} settled`,
    );
  }

  it('applies /tier overrides (fast, balanced, deep, null forcing default, unmapped fallback) without mutating Bot DB row or breaking sdkSessionId', async () => {
    const { server, baseUrl, turns } = await bootServer();
    const { client } = await registerClient(baseUrl, 'tier@bots.local');
    const userId = client.getState().user!.id;
    const botId = client.getState().selectedSessionId!;
    await server.repository.updateBot(botId, userId, { modelTier: 'balanced' });

    await client.sendMessage(botId, 'turn 1');
    await waitForTurnSettled(client, botId, turns, 1);
    expect(turns[0]!.input.model).toBe('claude-balanced-4');

    for (const [tier, expected, idx] of [
      ['fast', 'claude-fast-4', 2],
      ['deep', 'claude-deep-4', 3],
      ['balanced', 'claude-balanced-4', 4],
      [null, 'claude-default-4', 5],
    ] as const) {
      await client.sendMessage(botId, `turn ${idx}`, { turnOverrides: { modelTier: tier } });
      await waitForTurnSettled(client, botId, turns, idx);
      expect(turns[idx - 1]!.input.model).toBe(expected);
      expect(turns[idx - 1]!.input.resumeSessionId).toBe('sdk-sess-1');
    }

    await client.sendMessage(botId, 'turn 6');
    await waitForTurnSettled(client, botId, turns, 6);
    expect(turns[5]!.input.model).toBe('claude-balanced-4');
    expect(turns[5]!.input.resumeSessionId).toBe('sdk-sess-1');
    expect((await server.repository.findBotByIdForUser(botId, userId))?.modelTier).toBe('balanced');

    // Unmapped tier falls back to server defaultModel even when Bot persists a mapped tier
    const unmapped = await bootServer({ envOverrides: { BOTS_LLM_TIER_DEEP: undefined } });
    const { client: c2 } = await registerClient(unmapped.baseUrl, 'tier-unmapped@bots.local');
    const u2 = c2.getState().user!.id;
    const b2 = c2.getState().selectedSessionId!;
    await unmapped.server.repository.updateBot(b2, u2, { modelTier: 'balanced' });
    await c2.sendMessage(b2, 'unmapped deep', { turnOverrides: { modelTier: 'deep' } });
    await waitForTurnSettled(c2, b2, unmapped.turns, 1);
    expect(unmapped.turns[0]!.input.model).toBe('claude-default-4');
  });

  it('applies /target overrides (auto, cloud_only, inherited prefer_desktop, null clear, strict pin offline/disabled) without mutating Bot DB row', async () => {
    const callsByHost: string[] = [];
    const listMachinesSnapshots: Array<Record<string, unknown>> = [];
    const { server, baseUrl, driver, turns } = await bootServer({
      onTurn: async (input) => {
        const listed = await input.computerTools.invoke('list_machines', {});
        if (listed.ok && listed.data) {
          listMachinesSnapshots.push(listed.data as Record<string, unknown>);
        }
        const read = await input.computerTools.invoke('read_file', {
          path: 'README.md',
        });
        return read.ok ? `ok:${JSON.stringify(read.data)}` : `err:${read.code}:${read.message}`;
      },
    });
    const { client, getToken } = await registerClient(baseUrl, 'target@bots.local');
    const userId = client.getState().user!.id;
    const botId = client.getState().selectedSessionId!;
    const token = getToken();

    const makeBridge = (machineId: string, label: string) =>
      createTestMachineBridge({
        baseUrl,
        machineId,
        label,
        defaultCwd: `/Users/${machineId}`,
        token,
        toolHandler: async (tool) => {
          callsByHost.push(`${machineId}:${tool}`);
          return {
            path: 'README.md',
            content: `from-${machineId}`,
            totalLines: 1,
            startLine: 1,
            endLine: 1,
            truncated: false,
          };
        },
      });

    const bridgeA = makeBridge('mac-a', 'Mac A');
    const bridgeB = makeBridge('mac-b', 'Mac B');
    cleanups.push(async () => {
      bridgeA.dispose();
      bridgeB.dispose();
    });
    bridgeA.start();
    bridgeB.start();

    await waitFor(
      () =>
        client.getState().machines.some((m) => m.machineId === 'mac-a' && m.online) &&
        client.getState().machines.some((m) => m.machineId === 'mac-b' && m.online),
      'both desktop hosts online',
    );
    await client.toggleMachineRemoteUse('mac-a', true);
    await client.toggleMachineRemoteUse('mac-b', true);
    await server.repository.updateBot(botId, userId, {
      targetPreference: 'auto',
      preferredMachineId: 'mac-a',
    });

    // 1. /target cloud_only routes to Cloud Sandbox even while both Desktop Hosts are authorized
    await client.sendMessage(botId, 'use cloud once', {
      turnOverrides: { target: { targetPreference: 'cloud_only' } },
    });
    await waitForTurnSettled(client, botId, turns, 1);
    expect(driver.createdCount).toBe(1);
    expect(callsByHost).toEqual([]);
    expect(turns[0]!.input.systemPrompt).toContain('# Execution Workspace (Personal Cloud Sandbox)');
    expect(turns[0]!.input.systemPrompt).toContain('# Runtime Context');
    expect(turns[0]!.input.systemPrompt.split('# Runtime Context')[1]).toContain('cloud_only');
    expect(turns[0]!.input.systemPrompt.split('# Execution Workspace')[0]).toContain(
      'Execution Target Preference (targetPreference): auto',
    );
    expect(listMachinesSnapshots[0]?.targetPreference).toBe('cloud_only');

    // 2. /target prefer_desktop omitting preferredMachineId inherits stored mac-a
    await client.sendMessage(botId, 'prefer desktop inherit', {
      turnOverrides: { target: { targetPreference: 'prefer_desktop' } },
    });
    await waitForTurnSettled(client, botId, turns, 2);
    expect(callsByHost).toEqual(['mac-a:read_file']);
    expect(listMachinesSnapshots[1]?.targetPreference).toBe('prefer_desktop');

    // 3. Disable remoteUse on mac-a while mac-b remains online & authorized:
    //    strict single-host pin to mac-a must fail remote_use_disabled (never fall back to mac-b or cloud)
    await client.toggleMachineRemoteUse('mac-a', false);
    await waitFor(
      () =>
        client.getState().machines.find((m) => m.machineId === 'mac-a')
          ?.remoteUseEnabled === false,
      'mac-a remote use disabled',
    );
    await client.sendMessage(botId, 'pin disabled mac-a', {
      turnOverrides: {
        target: { targetPreference: 'prefer_desktop', preferredMachineId: 'mac-a' },
      },
    });
    await waitForTurnSettled(client, botId, turns, 3);
    expect(callsByHost).toEqual(['mac-a:read_file']);
    expect(driver.createdCount).toBe(1);
    expect(turns[2]!.reply).toContain('SANDBOX_UNAVAILABLE');
    expect(turns[2]!.reply).toContain('Allow Remote Use');

    // 4. /target prefer_desktop with preferredMachineId: null clears stored mac-a and routes to mac-b
    await client.sendMessage(botId, 'clear preferred host', {
      turnOverrides: {
        target: { targetPreference: 'prefer_desktop', preferredMachineId: null },
      },
    });
    await waitForTurnSettled(client, botId, turns, 4);
    expect(callsByHost).toEqual(['mac-a:read_file', 'mac-b:read_file']);

    // 5. Disconnect mac-a (offline) while mac-b is still online:
    //    strict single-host pin to mac-a must fail offline (never fall back to mac-b or cloud)
    bridgeA.dispose();
    await waitFor(
      () =>
        client.getState().machines.find((m) => m.machineId === 'mac-a')?.online ===
        false,
      'mac-a offline',
    );
    await client.sendMessage(botId, 'pin offline mac-a', {
      turnOverrides: {
        target: { targetPreference: 'prefer_desktop', preferredMachineId: 'mac-a' },
      },
    });
    await waitForTurnSettled(client, botId, turns, 5);
    expect(callsByHost).toEqual(['mac-a:read_file', 'mac-b:read_file']);
    expect(turns[4]!.reply).toContain('SANDBOX_UNAVAILABLE');
    expect(turns[4]!.reply).toMatch(/offline/i);

    // 6. Disconnect mac-b as well -> /target auto with preferredMachineId still falls back to Cloud Sandbox
    bridgeB.dispose();
    await waitFor(
      () =>
        client.getState().machines.find((m) => m.machineId === 'mac-b')?.online ===
        false,
      'mac-b offline',
    );
    await client.sendMessage(botId, 'auto fallback cloud', {
      turnOverrides: {
        target: { targetPreference: 'auto', preferredMachineId: 'mac-a' },
      },
    });
    await waitForTurnSettled(client, botId, turns, 6);
    expect(turns[5]!.input.systemPrompt).toContain('# Execution Workspace (Personal Cloud Sandbox)');
    expect(turns[5]!.reply).toContain('/home/user/workspace/bots/');
    expect(listMachinesSnapshots[5]?.activeTarget).toMatchObject({
      kind: 'cloud_sandbox',
      available: true,
    });

    // Persisted Bot row remains untouched
    const persisted = await server.repository.findBotByIdForUser(botId, userId);
    expect(persisted?.targetPreference).toBe('auto');
    expect(persisted?.preferredMachineId).toBe('mac-a');
  });

  it('does not bypass executionEnabled: false and rejects cross-user preferredMachineId before unarchiving', async () => {
    const { server, baseUrl, driver, turns } = await bootServer({
      onTurn: async (input) => {
        const res = await input.computerTools.invoke('read_file', { path: 'a.txt' });
        return res.ok ? 'executed' : `blocked:${res.code}`;
      },
    });

    const { client: clientA } = await registerClient(baseUrl, 'exec-a@bots.local');
    const { client: clientB, getToken: getTokenB } = await registerClient(
      baseUrl,
      'exec-b@bots.local',
    );

    const bridgeB = createTestMachineBridge({
      baseUrl,
      machineId: 'mac-owned-by-b',
      label: 'Bob Mac',
      defaultCwd: '/Users/bob',
      token: getTokenB(),
      toolHandler: async () => ({}),
    });
    cleanups.push(async () => { bridgeB.dispose(); });
    bridgeB.start();
    await waitFor(
      () =>
        clientB
          .getState()
          .machines.some((m) => m.machineId === 'mac-owned-by-b' && m.online),
      'bob machine online',
    );

    const userA = clientA.getState().user!.id;
    const { bot: noExecBot } = await server.repository.createDerivedBot({
      userId: userA,
      name: 'Chat Only Bot',
      systemPrompt: 'No execution allowed.',
      executionEnabled: false,
      targetPreference: 'auto',
    });
    await clientA.refreshBots();

    // 1. executionEnabled: false cannot be bypassed by /target cloud_only
    await clientA.sendMessage(noExecBot.id, 'try bypass', {
      turnOverrides: { target: { targetPreference: 'cloud_only' } },
    });
    await waitForTurnSettled(clientA, noExecBot.id, turns, 1);
    expect(driver.createdCount).toBe(0);
    expect(turns[0]!.reply).toBe('blocked:EXECUTION_DISABLED');

    // 2. Cross-user preferredMachineId on an archived Bot fails with VALIDATION_ERROR BEFORE unarchive
    await server.repository.setBotArchived(noExecBot.id, userA, true);
    let caught: unknown = null;
    try {
      await clientA.sendMessage(noExecBot.id, 'steal bob machine', {
        turnOverrides: {
          target: {
            targetPreference: 'prefer_desktop',
            preferredMachineId: 'mac-owned-by-b',
          },
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WsRpcError);
    expect((caught as WsRpcError).code).toBe('VALIDATION_ERROR');
    expect(turns).toHaveLength(1);
    const stillArchived = await server.repository.findBotByIdForUser(noExecBot.id, userA);
    expect(stillArchived?.archivedAt).not.toBeNull();
  });

  it('applies /skill in # Runtime Context with cache-stable static prefix, rejects unmounted slug before unarchive, preserves clientMessageId dedup, and does not inherit overrides on continueAfterApply', async () => {
    const { server, baseUrl, turns } = await bootServer({
      onTurn: async (input, index) => {
        if (index === 3) {
          const res = await input.selfConfigTools.invoke('update_self_bot', {
            description: 'Updated description',
            continueAfterApply: true,
          });
          expect(res.ok).toBe(true);
        }
        return `turn-${index + 1}:${input.model}`;
      },
    });
    const { client } = await registerClient(baseUrl, 'skill-dedup@bots.local');
    const userId = client.getState().user!.id;
    const botId = client.getState().selectedSessionId!;

    await server.repository.updateBot(botId, userId, { modelTier: 'balanced' });
    const mounted = await server.repository.createSkill({
      userId,
      name: 'Release Checklist',
      slug: 'release-checklist',
      description: 'Verify preflight checks',
      content: '# Release Checklist\nUNIQUE_BODY_MARKER_DO_NOT_INLINE',
      mountBotIds: [botId],
    });
    await server.repository.createSkill({
      userId,
      name: 'Unmounted Skill',
      slug: 'unmounted-skill',
      description: 'Not mounted on bot',
      content: '# Unmounted',
      mountBotIds: [],
    });

    // 1. Baseline turn captures static prompt prefix before # Runtime Context
    await client.sendMessage(botId, 'baseline');
    await waitForTurnSettled(client, botId, turns, 1);
    const baselinePrefix = turns[0]!.input.systemPrompt.split('# Runtime Context')[0]!;

    // 2. /skill mounted keeps mountedSkillSlugs whitelist, adds # Runtime Context directive, never inlines body, keeps static prefix identical
    await client.sendMessage(botId, 'run checklist', {
      clientMessageId: 'dedup-skill-msg-1',
      turnOverrides: { skillSlug: mounted.slug, modelTier: 'fast' },
    });
    await waitForTurnSettled(client, botId, turns, 2);
    expect(turns[1]!.input.mountedSkillSlugs).toEqual(['release-checklist']);
    expect(turns[1]!.input.model).toBe('claude-fast-4');
    const [overridePrefix, runtimeTail] =
      turns[1]!.input.systemPrompt.split('# Runtime Context');
    expect(overridePrefix).toBe(baselinePrefix);
    expect(runtimeTail).toContain('release-checklist');
    expect(runtimeTail).toContain('Skill');
    expect(turns[1]!.input.systemPrompt).not.toContain('UNIQUE_BODY_MARKER_DO_NOT_INLINE');

    // 3. clientMessageId retry deduplicates to original run even if skill is later unmounted
    await server.repository.setBotSkills(botId, userId, []);
    await client.sendMessage(botId, 'run checklist', {
      clientMessageId: 'dedup-skill-msg-1',
      turnOverrides: { skillSlug: mounted.slug, modelTier: 'deep' },
    });
    expect(turns).toHaveLength(2);

    // 4. Unmounted skill on archived Bot fails with VALIDATION_ERROR before unarchive
    const { bot: archivedBot } = await server.repository.createDerivedBot({
      userId,
      name: 'Archived Specialist',
      systemPrompt: 'Specialist',
    });
    await server.repository.setBotArchived(archivedBot.id, userId, true);
    let skillErr: unknown = null;
    try {
      await client.sendMessage(archivedBot.id, 'try unmounted', {
        turnOverrides: { skillSlug: 'unmounted-skill' },
      });
    } catch (err) {
      skillErr = err;
    }
    expect(skillErr).toBeInstanceOf(WsRpcError);
    expect((skillErr as WsRpcError).code).toBe('VALIDATION_ERROR');
    expect((await server.repository.findBotByIdForUser(archivedBot.id, userId))?.archivedAt).not.toBeNull();

    // 5. continueAfterApply follow-up turn does NOT inherit turnOverrides
    await server.repository.setBotSkills(botId, userId, [mounted.id]);
    await client.sendMessage(botId, 'noop turn 3');
    await waitForTurnSettled(client, botId, turns, 3);

    await client.sendMessage(botId, 'update description and continue', {
      turnOverrides: {
        modelTier: 'fast',
        target: { targetPreference: 'cloud_only' },
        skillSlug: mounted.slug,
      },
    });
    await waitForTurnSettled(client, botId, turns, 5);
    expect(turns[3]!.input.model).toBe('claude-fast-4');
    expect(turns[3]!.input.systemPrompt.split('# Runtime Context')[1]).toContain('release-checklist');
    expect(turns[4]!.input.model).toBe('claude-balanced-4');
    expect(turns[4]!.input.systemPrompt.split('# Runtime Context')[1]).not.toContain('Per-turn Skill request');
    expect(turns[4]!.input.systemPrompt.split('# Runtime Context')[1]).not.toContain('Per-turn Execution Target override');
  });
});
