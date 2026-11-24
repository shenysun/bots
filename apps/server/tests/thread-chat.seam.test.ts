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
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';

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

class ProgrammableInferenceRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];
  readonly seenConfigDirs: string[] = [];

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    this.seenConfigDirs.push(request.claudeConfigDir);

    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    const projectKey = request.claudeConfigDir.replace(/[^a-zA-Z0-9_-]/g, '-');

    // If resuming, verify SessionStore has prior entries
    const priorEntries = request.resumeSessionId
      ? await request.sessionStore.load({
          projectKey,
          sessionId,
        })
      : null;

    yield { type: 'session_id', sessionId };
    yield { type: 'thinking_delta', delta: 'Analyzing request…' };

    const toolCallId = `tool-${randomUUID()}`;
    yield {
      type: 'tool_started',
      toolCallId,
      name: 'sandbox_exec',
      summary: 'sandbox_exec: echo hello',
      input: { command: 'echo hello' },
    };

    const replyText = priorEntries
      ? `Resumed (${priorEntries.length} prior entries): ${request.userMessage}`
      : `Reply to: ${request.userMessage}`;

    for (const chunk of replyText.match(/.{1,8}/g) ?? [replyText]) {
      yield { type: 'text_delta', delta: chunk };
    }

    yield {
      type: 'tool_completed',
      toolCallId,
      name: 'sandbox_exec',
      summary: 'sandbox_exec: echo hello',
      output: 'hello\n',
      isError: false,
    };

    const userUuid = `u-${randomUUID()}`;
    const assistantToolUuid = `a1-${randomUUID()}`;
    const toolResultUuid = `u2-${randomUUID()}`;
    const assistantTextUuid = `a2-${randomUUID()}`;
    const nowIso = new Date().toISOString();

    await request.sessionStore.append(
      { projectKey, sessionId },
      [
        {
          type: 'user',
          uuid: userUuid,
          timestamp: nowIso,
          message: { role: 'user', content: request.userMessage },
        },
        {
          type: 'assistant',
          uuid: assistantToolUuid,
          timestamp: nowIso,
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: toolCallId,
                name: 'sandbox_exec',
                input: { command: 'echo hello' },
              },
            ],
          },
        },
        {
          type: 'user',
          uuid: toolResultUuid,
          timestamp: nowIso,
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: toolCallId,
                content: 'hello\n',
                is_error: false,
              },
            ],
          },
        },
        {
          type: 'assistant',
          uuid: assistantTextUuid,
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
        id: assistantTextUuid,
        role: 'assistant',
        content: replyText,
        thinking: 'Analyzing request…',
        toolCalls: [
          {
            id: toolCallId,
            name: 'sandbox_exec',
            status: 'completed',
            summary: 'sandbox_exec: echo hello',
            input: { command: 'echo hello' },
            output: 'hello\n',
            isError: false,
          },
        ],
        createdAt: nowIso,
      },
    };
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('Primary Seam: Thread Lifecycle, Streaming Chat & SessionStore Resume', () => {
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

  it('creates threads, streams responses with tool events, auto-titles new threads, resumes after lease expiry, and soft-deletes threads', async () => {
    const mysqlUrl = process.env.BOTS_TEST_MYSQL_URL;
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-must-be-long-enough',
      ENABLE_DEV_LOGIN: 'true',
      BOTS_LLM_MODEL: 'claude-sonnet-4-6',
      BOTS_THREAD_LEASE_TTL_MS: '60',
      ...(mysqlUrl ? { MYSQL_URL: mysqlUrl } : {}),
    });

    const repository = mysqlUrl
      ? new MySqlBotsRepository(mysqlUrl)
      : new InMemoryBotsRepository();
    const runner = new ProgrammableInferenceRunner();

    serverCtx = await buildServer({
      env,
      repository,
      inferenceRunner: runner,
    });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = serverCtx.app.server.address() as AddressInfo;

    const client = createBotsClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      bridge: createNodePlatformBridge(),
    });
    cleanupClients.push(client);

    await client.register({
      email: `seam-${randomUUID()}@bots.local`,
      password: 'password123',
      displayName: 'Seam Tester',
    });

    const botId = client.getState().selectedBotId!;
    expect(botId).toBeTruthy();

    // 1. Create a new Thread
    const createdThread = await client.createThread(botId);
    expect(createdThread.title).toBe('New Thread');
    expect(client.getState().selectedThreadId).toBe(createdThread.id);

    // 2. Send first message and observe streaming + auto-title
    await client.sendMessage(
      createdThread.id,
      'Explain how SessionStore works in Bots',
    );

    await waitFor(() => {
      const msgs = client.getState().messagesByThreadId[createdThread.id] ?? [];
      return msgs.length >= 2 && !client.getState().activeRunByThreadId[createdThread.id];
    });

    const firstTurnMsgs =
      client.getState().messagesByThreadId[createdThread.id]!;
    expect(firstTurnMsgs[0]?.role).toBe('user');
    expect(firstTurnMsgs[1]?.role).toBe('assistant');
    expect(firstTurnMsgs[1]?.content).toContain(
      'Reply to: Explain how SessionStore works in Bots',
    );
    expect(firstTurnMsgs[1]?.toolCalls).toHaveLength(1);
    expect(firstTurnMsgs[1]?.toolCalls?.[0]?.status).toBe('completed');

    // Auto-title updated via threads.updated broadcast
    await waitFor(() => {
      const threads = client.getState().threadsByBotId[botId] ?? [];
      const updated = threads.find((t) => t.id === createdThread.id);
      return updated?.title === 'Explain how SessionStore works in Bots';
    });

    // 3. Wait for short lease to expire and verify temp CLAUDE_CONFIG_DIR is cleaned up
    const firstConfigDir = runner.seenConfigDirs[0]!;
    expect(serverCtx.orchestrator.hasActiveLease(createdThread.id)).toBe(true);
    await waitFor(
      () => !serverCtx!.orchestrator.hasActiveLease(createdThread.id),
      2000,
    );
    expect(existsSync(firstConfigDir)).toBe(false);

    // 4. Send follow-up message after lease expiry -> resumes via SessionStore
    await client.sendMessage(createdThread.id, 'Follow-up question');
    await waitFor(() => {
      const msgs = client.getState().messagesByThreadId[createdThread.id] ?? [];
      return msgs.length >= 4 && !client.getState().activeRunByThreadId[createdThread.id];
    });

    expect(runner.requests).toHaveLength(2);
    expect(runner.requests[1]?.resumeSessionId).toBeTruthy();
    const secondReply =
      client.getState().messagesByThreadId[createdThread.id]![3]!;
    expect(secondReply.content).toContain('Resumed (4 prior entries): Follow-up question');

    // 5. Verify threads.messages.list derives projection from SessionStore
    const projected = await client.loadThreadMessages(createdThread.id);
    expect(projected).toHaveLength(4);
    expect(projected[1]?.toolCalls?.[0]?.output).toBe('hello\n');

    // 6. Soft-delete the thread
    await client.deleteThread(createdThread.id);
    expect(
      client
        .getState()
        .threadsByBotId[botId]?.some((t) => t.id === createdThread.id),
    ).toBe(false);
    expect(serverCtx.orchestrator.hasActiveLease(createdThread.id)).toBe(false);
  });
});
