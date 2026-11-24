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
      BOTS_THREAD_LEASE_TTL_MS: '60000',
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

    const defaultBotId = clientA.getState().selectedBotId!;
    const initialThreadId = clientA.getState().selectedThreadId!;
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
        !clientA.getState().activeRunByThreadId[initialThreadId]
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
        !clientA.getState().activeRunByThreadId[initialThreadId],
    );

    const secondReq = runner.requests[1]!;
    expect(secondReq.resumeSessionId).toBeTruthy();
    expect(secondReq.systemPrompt).toContain('You are "Coach Nova"');
    expect(secondReq.systemPrompt).toContain('Always respond with crisp architectural guidance.');
    expect(secondReq.systemPrompt).toContain('User prefers Zod schemas and immutable patterns.');
    expect(secondReq.disallowedTools).toContain('WebSearch');
    expect(secondReq.disallowedTools).toContain('WebFetch');
    expect(secondReq.allowedTools).not.toContain('WebSearch');

    // 3. New Thread under same Bot shares memoryNotes
    const secondThread = await clientA.createThread(defaultBotId);
    await clientA.sendMessage(secondThread.id, 'Hello in thread 2');
    await waitFor(() => runner.requests.length === 3);
    expect(runner.requests[2]!.systemPrompt).toContain(
      'User prefers Zod schemas and immutable patterns.',
    );

    // 4. Create derived Bot via real create_bot MCP handler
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
        !clientA.getState().activeRunByThreadId[initialThreadId],
    );

    const derivedBot = clientB
      .getState()
      .bots.find((b) => b.name === 'SQL Reviewer')!;
    expect(derivedBot).toBeTruthy();
    expect(derivedBot.isDefault).toBe(false);
    expect(clientB.getState().threadsByBotId[derivedBot.id]?.length).toBe(1);

    // Select derived Bot on clientB so we can also test fallback on delete
    await clientB.selectBot(derivedBot.id);
    expect(clientB.getState().selectedBotId).toBe(derivedBot.id);

    // 5. Delete validation: missing userConfirmed=true is rejected, then confirmed delete succeeds
    runner.planToolCalls([
      {
        name: 'delete_bot',
        args: { botId: derivedBot.id, userConfirmed: false },
      },
    ]);
    await clientA.sendMessage(initialThreadId, 'Delete SQL Reviewer');
    await waitFor(
      () =>
        runner.requests.length === 5 &&
        !clientA.getState().activeRunByThreadId[initialThreadId],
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
        !clientA.getState().activeRunByThreadId[initialThreadId],
    );

    expect(clientA.getState().bots.some((b) => b.id === derivedBot.id)).toBe(false);
    expect(clientB.getState().selectedBotId).toBe(defaultBotId);

    // 6. Default main Bot protection (tool layer + repository layer) and reset_self_bot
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
        runner.requests.length === 7 &&
        !clientA.getState().activeRunByThreadId[initialThreadId],
    );
    const msgsAfterProtected =
      clientA.getState().messagesByThreadId[initialThreadId] ?? [];
    expect(msgsAfterProtected.at(-1)?.content).toContain('DEFAULT_BOT_PROTECTED');
    expect(clientA.getState().bots.some((b) => b.id === defaultBotId)).toBe(true);

    // Reset default Bot
    runner.planToolCalls([{ name: 'reset_self_bot', args: {} }]);
    await clientA.sendMessage(initialThreadId, 'Okay, reset to factory defaults.');
    await waitFor(() => {
      const botB = clientB.getState().bots.find((b) => b.id === defaultBotId);
      return (
        botB?.name === 'Prime' &&
        botB.memoryNotes === '' &&
        !clientA.getState().activeRunByThreadId[initialThreadId]
      );
    });

    const resetBot = clientA.getState().bots.find((b) => b.id === defaultBotId)!;
    expect(resetBot.webSearchEnabled).toBe(true);
    expect(resetBot.executionEnabled).toBe(true);
    expect(resetBot.targetPreference).toBe('auto');

    // Next turn restores WebSearch/WebFetch allowed tools
    await clientA.sendMessage(initialThreadId, 'Can you search the web now?');
    await waitFor(() => runner.requests.length === 9);
    expect(runner.requests[8]!.disallowedTools).not.toContain('WebSearch');
    expect(runner.requests[8]!.allowedTools).toContain('WebSearch');
  });
});
