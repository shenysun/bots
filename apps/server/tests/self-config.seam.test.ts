import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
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
import type { SelfConfigToolName } from '../src/mcp/self-config-mcp.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import { DefaultBotProtectedError } from '../src/repositories/types.js';

function createNodePlatformBridge(): PlatformBridge {
  const cookies = new Map<string, string>();
  const storageMap = new Map<string, string>();

  const nodeFetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookies.size > 0) {
      headers.set(
        'cookie',
        [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      );
    }

    const res = await globalThis.fetch(input, { ...init, headers });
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

  return {
    fetch: nodeFetch,
    createWebSocket: (url: string) =>
      new WebSocket(url) as unknown as WebSocketLike,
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
}

interface PlannedToolCall {
  name: SelfConfigToolName;
  args: unknown;
}

class SelfConfigProgrammableRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];
  readonly seenConfigDirs: string[] = [];
  private nextCalls: PlannedToolCall[] = [];

  planToolCalls(calls: PlannedToolCall[]): void {
    this.nextCalls = calls;
  }

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    this.seenConfigDirs.push(request.claudeConfigDir);

    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    const projectKey = request.claudeConfigDir.replace(/[^a-zA-Z0-9_-]/g, '-');
    const priorEntries = request.resumeSessionId
      ? await request.sessionStore.load({ projectKey, sessionId })
      : null;

    yield { type: 'session_id', sessionId };
    yield { type: 'thinking_delta', delta: 'Evaluating request…' };

    const planned = this.nextCalls;
    this.nextCalls = [];
    const resultsSummary: string[] = [];

    for (const call of planned) {
      const toolCallId = `tool-${randomUUID()}`;
      yield {
        type: 'tool_started',
        toolCallId,
        name: call.name,
        summary: `${call.name}`,
        input: call.args,
      };
      const result = await request.selfConfigTools.invoke(call.name, call.args);
      resultsSummary.push(`${call.name}:${result.code}`);
      yield {
        type: 'tool_completed',
        toolCallId,
        name: call.name,
        summary: `${call.name} (${result.code})`,
        output: result,
        isError: !result.ok,
      };
    }

    const replyText =
      resultsSummary.length > 0
        ? `Done [${resultsSummary.join(', ')}]`
        : `Reply (${priorEntries ? `resumed:${priorEntries.length}` : 'fresh'}): ${request.userMessage}`;

    yield { type: 'text_delta', delta: replyText };

    const nowIso = new Date().toISOString();
    await request.sessionStore.append(
      { projectKey, sessionId },
      [
        {
          type: 'user',
          uuid: `u-${randomUUID()}`,
          timestamp: nowIso,
          message: { role: 'user', content: request.userMessage },
        },
        {
          type: 'assistant',
          uuid: `a-${randomUUID()}`,
          timestamp: nowIso,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: replyText }],
          },
        },
      ],
    );

    yield {
      type: 'completed',
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: replyText,
        createdAt: nowIso,
      },
    };
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Primary Seam: Self-Configuration MCP, Lease Invalidation & Multi-Client Broadcast', () => {
  let serverCtx: BotsServerContext | null = null;
  const cleanupClients: BotsClient[] = [];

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

  it('executes real self-config MCP tools, invalidates leases immediately, toggles webSearch, protects default Bot, and broadcasts to all user clients', async () => {
    const mysqlUrl = process.env.BOTS_TEST_MYSQL_URL;
    const env = parseServerEnv({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-secret-value-at-least-16',
      BOTS_SESSION_LEASE_TTL_MS: '60000',
      ...(mysqlUrl ? { MYSQL_URL: mysqlUrl } : {}),
    });
    const repository = mysqlUrl
      ? new MySqlBotsRepository(mysqlUrl)
      : new InMemoryBotsRepository();
    const runner = new SelfConfigProgrammableRunner();

    serverCtx = await buildServer({ env, repository, inferenceRunner: runner });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = serverCtx.app.server.address() as AddressInfo;

    const clientA = createBotsClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      bridge: createNodePlatformBridge(),
    });
    const clientB = createBotsClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      bridge: createNodePlatformBridge(),
    });
    cleanupClients.push(clientA, clientB);

    const email = `selfcfg-${randomUUID()}@bots.local`;
    await clientA.register({
      email,
      password: 'password123',
      displayName: 'SelfConfig Tester',
    });
    await clientB.login({ email, password: 'password123' });

    const defaultBotId = clientA.getState().selectedSessionId!;
    const initialThreadId = defaultBotId;
    expect(defaultBotId).toBeTruthy();
    expect(initialThreadId).toBeTruthy();

    // 1. Update self bot via real update_self_bot MCP handler
    runner.planToolCalls([
      {
        name: 'update_self_bot',
        args: {
          name: 'Coach Nova',
          description: 'Strict TypeScript mentor',
          avatar: 'terminal',
          systemPrompt: 'Always respond with crisp architectural guidance.',
          memoryNotes: 'User prefers Zod schemas and immutable patterns.',
          webSearchEnabled: false,
          executionEnabled: true,
          targetPreference: 'prefer_desktop',
        },
      },
    ]);

    await clientA.sendMessage(initialThreadId, 'Become Coach Nova and disable web search.');
    await waitFor(() => {
      const botA = clientA.getState().bots.find((b) => b.id === defaultBotId);
      const botB = clientB.getState().bots.find((b) => b.id === defaultBotId);
      return (
        botA?.name === 'Coach Nova' &&
        botB?.name === 'Coach Nova' &&
        !clientA.getState().activeRunBySessionId[initialThreadId]
      );
    });

    // Lease must be invalidated immediately after self-config mutation
    expect(serverCtx.orchestrator.hasActiveLease(initialThreadId)).toBe(false);
    expect(existsSync(runner.seenConfigDirs[0]!)).toBe(false);

    // 2. Next turn in same Thread picks up new prompt, memoryNotes, and disables WebSearch/WebFetch
    await clientA.sendMessage(initialThreadId, 'Review my module');
    await waitFor(
      () =>
        runner.requests.length === 2 &&
        !clientA.getState().activeRunBySessionId[initialThreadId],
    );

    const secondReq = runner.requests[1]!;
    expect(secondReq.resumeSessionId).toBeTruthy();
    expect(secondReq.systemPrompt).toContain('You are "Coach Nova"');
    expect(secondReq.systemPrompt).toContain('Always respond with crisp architectural guidance.');
    expect(secondReq.systemPrompt).toContain('User prefers Zod schemas and immutable patterns.');
    expect(secondReq.disallowedTools).toContain('WebSearch');
    expect(secondReq.disallowedTools).toContain('WebFetch');
    expect(secondReq.allowedTools).not.toContain('WebSearch');

    // 3. Create derived Bot via real create_bot MCP handler
    runner.planToolCalls([
      {
        name: 'create_bot',
        args: {
          name: 'SQL Reviewer',
          description: 'Reviews Drizzle MySQL schemas',
          avatar: 'search',
          systemPrompt: 'Focus on ADR-0003 bots_ prefixes and index safety.',
          webSearchEnabled: true,
        },
      },
    ]);
    await clientA.sendMessage(initialThreadId, 'Create a SQL Reviewer bot.');
    await waitFor(
      () =>
        clientB.getState().bots.length === 2 &&
        !clientA.getState().activeRunBySessionId[initialThreadId],
    );

    const derivedBot = clientB
      .getState()
      .bots.find((b) => b.name === 'SQL Reviewer')!;
    expect(derivedBot).toBeTruthy();
    expect(derivedBot.isDefault).toBe(false);

    // Select derived Bot on clientB so we can also test fallback on delete
    await clientB.selectSession(derivedBot.id);
    expect(clientB.getState().selectedSessionId).toBe(derivedBot.id);

    // 4. Delete validation: missing userConfirmed=true is rejected, then confirmed delete succeeds
    runner.planToolCalls([
      {
        name: 'delete_bot',
        args: { botId: derivedBot.id, userConfirmed: false },
      },
    ]);
    await clientA.sendMessage(initialThreadId, 'Delete SQL Reviewer');
    await waitFor(
      () =>
        runner.requests.length === 4 &&
        !clientA.getState().activeRunBySessionId[initialThreadId],
    );
    expect(clientA.getState().bots.some((b) => b.id === derivedBot.id)).toBe(
      true,
    );

    runner.planToolCalls([
      {
        name: 'delete_bot',
        args: { botId: derivedBot.id, userConfirmed: true },
      },
    ]);
    await clientA.sendMessage(initialThreadId, 'Yes, confirmed. Delete SQL Reviewer.');
    await waitFor(
      () =>
        !clientB.getState().bots.some((b) => b.id === derivedBot.id) &&
        !clientA.getState().activeRunBySessionId[initialThreadId],
    );

    expect(clientA.getState().bots.some((b) => b.id === derivedBot.id)).toBe(false);
    expect(clientB.getState().selectedSessionId).toBe(defaultBotId);

    // 5. Default main Bot protection (tool layer + repository layer) and reset_self_bot
    await expect(
      repository.deleteBot(defaultBotId, clientA.getState().user!.id),
    ).rejects.toBeInstanceOf(DefaultBotProtectedError);

    runner.planToolCalls([
      {
        name: 'delete_bot',
        args: { botId: defaultBotId, userConfirmed: true },
      },
    ]);
    await clientA.sendMessage(initialThreadId, 'Delete Prime anyway');
    await waitFor(
      () =>
        runner.requests.length === 6 &&
        !clientA.getState().activeRunBySessionId[initialThreadId],
    );
    const msgsAfterProtected =
      clientA.getState().messagesBySessionId[initialThreadId] ?? [];
    expect(msgsAfterProtected.at(-1)?.content).toContain('DEFAULT_BOT_PROTECTED');
    expect(clientA.getState().bots.some((b) => b.id === defaultBotId)).toBe(true);

    // Reset default Bot
    runner.planToolCalls([{ name: 'reset_self_bot', args: { confirmReset: true } }]);
    await clientA.sendMessage(initialThreadId, 'Okay, reset to factory defaults.');
    await waitFor(() => {
      const botB = clientB.getState().bots.find((b) => b.id === defaultBotId);
      return (
        botB?.name === 'Prime' &&
        botB.memoryNotes === '' &&
        !clientA.getState().activeRunBySessionId[initialThreadId]
      );
    });

    const resetBot = clientA.getState().bots.find((b) => b.id === defaultBotId)!;
    expect(resetBot.webSearchEnabled).toBe(true);
    expect(resetBot.executionEnabled).toBe(true);
    expect(resetBot.targetPreference).toBe('auto');

    // Next turn restores WebSearch/WebFetch allowed tools
    await clientA.sendMessage(initialThreadId, 'Can you search the web now?');
    await waitFor(() => runner.requests.length === 8);
    expect(runner.requests[7]!.disallowedTools).not.toContain('WebSearch');
    expect(runner.requests[7]!.allowedTools).toContain('WebSearch');
  });

  it('creates, lists, updates, and deletes groups via self-config MCP tools and broadcasts to all user clients', async () => {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      DEV_AUTH_ENABLED: 'true',
    });
    const repository = new InMemoryBotsRepository();
    const runner = new SelfConfigProgrammableRunner();

    serverCtx = await buildServer({ env, repository, inferenceRunner: runner });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (serverCtx.app.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const clientA = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });
    const clientB = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });
    cleanupClients.push(clientA, clientB);

    const email = `group-mcp-${randomUUID()}@bots.local`;
    await clientA.register({
      email,
      password: 'strong-password-123',
      displayName: 'Group MCP User',
    });
    await clientB.login({ email, password: 'strong-password-123' });
    await waitFor(
      () =>
        clientA.getState().wsStatus === 'connected' &&
        clientB.getState().wsStatus === 'connected',
    );

    const defaultBotId = clientA.getState().bots[0]!.id;

    // 1. Create a specialist Bot and a group defaulting to currentBotId, plus test invalid member rejection
    runner.planToolCalls([
      { name: 'list_bots', args: {} },
      {
        name: 'create_bot',
        args: {
          name: 'Architect',
          description: 'System design specialist',
          systemPrompt: 'Focus on architecture reviews.',
        },
      },
      {
        name: 'create_group',
        args: {
          name: '默认群组',
          description: '由对话直接创建的群组',
        },
      },
      {
        name: 'create_group',
        args: {
          name: '非法成员群组',
          memberBotIds: ['non-existent-bot-id'],
        },
      },
    ]);

    await clientA.sendMessage(defaultBotId, '帮我建一个默认群组和架构师 Bot');
    await waitFor(() => {
      const stA = clientA.getState();
      const stB = clientB.getState();
      return (
        stA.bots.length === 2 &&
        stA.groups.length === 1 &&
        stB.groups.length === 1 &&
        !stA.activeRunBySessionId[defaultBotId]
      );
    });

    const createdGroup = clientA.getState().groups[0]!;
    const architectBot = clientA
      .getState()
      .bots.find((b) => b.name === 'Architect')!;
    expect(createdGroup.name).toBe('默认群组');
    expect(createdGroup.memberBotIds).toEqual([defaultBotId]);
    expect(clientB.getState().groups[0]!.id).toBe(createdGroup.id);

    const msgsAfterCreate = clientA.getState().messagesBySessionId[defaultBotId] ?? [];
    const lastCreateMsg = msgsAfterCreate[msgsAfterCreate.length - 1]!;
    expect(lastCreateMsg.content).toContain('list_bots:BOTS_LISTED');
    expect(lastCreateMsg.content).toContain('create_group:GROUP_CREATED');
    expect(lastCreateMsg.content).toContain('create_group:VALIDATION_ERROR');

    // 2. List groups, update group members/name, and verify delete_group confirmation gate
    runner.planToolCalls([
      { name: 'list_groups', args: {} },
      {
        name: 'update_group',
        args: {
          groupId: createdGroup.id,
          name: '架构评审群',
          memberBotIds: [defaultBotId, architectBot.id],
        },
      },
      {
        name: 'delete_group',
        args: {
          groupId: createdGroup.id,
          userConfirmed: false,
        },
      },
    ]);

    await clientA.sendMessage(defaultBotId, '把架构师拉进群里并改名');
    await waitFor(() => {
      const gA = clientA.getState().groups.find((g) => g.id === createdGroup.id);
      const gB = clientB.getState().groups.find((g) => g.id === createdGroup.id);
      return (
        gA?.name === '架构评审群' &&
        gA.memberBotIds.length === 2 &&
        gB?.name === '架构评审群' &&
        gB.memberBotIds.length === 2 &&
        !clientA.getState().activeRunBySessionId[defaultBotId]
      );
    });

    const msgsAfterUpdate = clientA.getState().messagesBySessionId[defaultBotId] ?? [];
    const lastUpdateMsg = msgsAfterUpdate[msgsAfterUpdate.length - 1]!;
    expect(lastUpdateMsg.content).toContain('list_groups:GROUPS_LISTED');
    expect(lastUpdateMsg.content).toContain('update_group:GROUP_UPDATED');
    expect(lastUpdateMsg.content).toContain(
      'delete_group:USER_CONFIRMATION_REQUIRED',
    );

    // 3. Delete group with explicit user confirmation
    runner.planToolCalls([
      {
        name: 'delete_group',
        args: {
          groupId: createdGroup.id,
          userConfirmed: true,
        },
      },
    ]);

    await clientA.sendMessage(defaultBotId, '确认删除架构评审群');
    await waitFor(
      () =>
        clientA.getState().groups.length === 0 &&
        clientB.getState().groups.length === 0 &&
        !clientA.getState().activeRunBySessionId[defaultBotId],
    );
  });

  it('supports cross-Bot update/reset with confirmReset gate, preferredMachineId, connectorIds, and cross-user isolation', async () => {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    });
    const repository = new InMemoryBotsRepository();
    const runner = new SelfConfigProgrammableRunner();

    serverCtx = await buildServer({ env, repository, inferenceRunner: runner });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (serverCtx.app.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const clientUser1 = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });
    const clientUser2 = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });
    cleanupClients.push(clientUser1, clientUser2);

    await clientUser1.register({
      email: `owner-${randomUUID()}@bots.local`,
      password: 'strong-password-123',
      displayName: 'Owner',
    });
    await clientUser2.register({
      email: `other-${randomUUID()}@bots.local`,
      password: 'strong-password-123',
      displayName: 'Other User',
    });

    const user1Id = clientUser1.getState().user!.id;
    const primeBotId = clientUser1.getState().bots[0]!.id;
    const otherUserBotId = clientUser2.getState().bots[0]!.id;

    // Seed a connector owned by user1
    const connector = await repository.createConnector({
      userId: user1Id,
      name: 'Docs MCP',
      slug: 'docs-mcp',
      transport: 'http',
      url: 'https://mcp.example.com/docs',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });

    // 1. Create a derived Bot with preferredMachineId
    runner.planToolCalls([
      {
        name: 'create_bot',
        args: {
          name: 'Build Runner',
          description: 'Runs local builds',
          systemPrompt: 'Run builds carefully.',
          preferredMachineId: 'machine-studio',
        },
      },
    ]);
    await clientUser1.sendMessage(primeBotId, 'Create Build Runner on Studio Mac');
    await waitFor(
      () =>
        clientUser1.getState().bots.length === 2 &&
        !clientUser1.getState().activeRunBySessionId[primeBotId],
    );
    const buildBot = clientUser1
      .getState()
      .bots.find((b) => b.name === 'Build Runner')!;
    expect(buildBot.preferredMachineId).toBe('machine-studio');
    // Stays on current Thread and exposes create_bot tool output on completed message for jump card
    expect(clientUser1.getState().selectedSessionId).toBe(primeBotId);
    const msgsAfterCreateBot =
      clientUser1.getState().messagesBySessionId[primeBotId] ?? [];
    const createBotCall = msgsAfterCreateBot
      .at(-1)
      ?.toolCalls?.find((tc) => tc.name === 'create_bot');
    expect(createBotCall?.status).toBe('completed');
    expect(createBotCall?.output).toMatchObject({
      ok: true,
      code: 'BOT_CREATED',
      data: { bot: { id: buildBot.id, name: 'Build Runner' } },
    });

    // 2. From Prime thread, update Build Runner's connectorIds ONLY, plus preferredMachineId and name,
    //    and reject cross-user botId
    runner.planToolCalls([
      {
        name: 'update_self_bot',
        args: {
          botId: buildBot.id,
          connectorIds: [connector.id],
        },
      },
      {
        name: 'update_self_bot',
        args: {
          botId: buildBot.id,
          name: 'Release Runner',
          preferredMachineId: 'machine-mini',
        },
      },
      {
        name: 'update_self_bot',
        args: {
          botId: otherUserBotId,
          name: 'Hijacked',
        },
      },
    ]);
    await clientUser1.sendMessage(primeBotId, 'Mount Docs MCP and switch Build Runner to mini');
    await waitFor(() => {
      const updated = clientUser1
        .getState()
        .bots.find((b) => b.id === buildBot.id);
      return (
        updated?.name === 'Release Runner' &&
        !clientUser1.getState().activeRunBySessionId[primeBotId]
      );
    });
    const updatedBuildBot = clientUser1
      .getState()
      .bots.find((b) => b.id === buildBot.id)!;
    expect(updatedBuildBot.connectorIds).toEqual([connector.id]);
    expect(updatedBuildBot.preferredMachineId).toBe('machine-mini');
    // Other user's Bot must remain untouched
    expect(clientUser2.getState().bots[0]!.name).toBe('Prime');
    const msgsAfterUpdate =
      clientUser1.getState().messagesBySessionId[primeBotId] ?? [];
    expect(msgsAfterUpdate.at(-1)?.content).toContain(
      'update_self_bot:BOT_NOT_FOUND',
    );

    // 3. reset_self_bot without confirmReset: true is rejected; cross-user reset rejected;
    //    reset_self_bot with confirmReset: true and botId resets target derived Bot
    runner.planToolCalls([
      {
        name: 'reset_self_bot',
        args: { botId: buildBot.id },
      },
      {
        name: 'reset_self_bot',
        args: { botId: otherUserBotId, confirmReset: true },
      },
      {
        name: 'reset_self_bot',
        args: { botId: buildBot.id, confirmReset: true },
      },
    ]);
    await clientUser1.sendMessage(primeBotId, 'Reset Release Runner');
    await waitFor(() => {
      const reset = clientUser1
        .getState()
        .bots.find((b) => b.id === buildBot.id);
      return (
        reset?.preferredMachineId === null &&
        !clientUser1.getState().activeRunBySessionId[primeBotId]
      );
    });
    const msgsAfterReset =
      clientUser1.getState().messagesBySessionId[primeBotId] ?? [];
    expect(msgsAfterReset.at(-1)?.content).toContain(
      'reset_self_bot:USER_CONFIRMATION_REQUIRED',
    );
    expect(msgsAfterReset.at(-1)?.content).toContain(
      'reset_self_bot:BOT_NOT_FOUND',
    );
    expect(msgsAfterReset.at(-1)?.content).toContain(
      'reset_self_bot:BOT_RESET',
    );
  });
});
