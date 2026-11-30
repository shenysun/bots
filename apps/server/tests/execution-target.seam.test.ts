import { randomUUID } from 'node:crypto';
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
import { MAX_SHELL_OUTPUT_BYTES } from '../src/execution/guards.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import {
  COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS,
  COMPUTER_MCP_SERVER_NAME,
  COMPUTER_READONLY_ALLOWED_MCP_TOOLS,
  type ComputerExecutionToolName,
} from '../src/mcp/computer-mcp.js';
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

interface PlannedToolCall {
  name: ComputerExecutionToolName;
  args: unknown;
}

class ExecutionProgrammableRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];
  private queuedPlans: Array<{
    calls: PlannedToolCall[];
    replyText: string;
    parallel: boolean;
  }> = [];

  enqueuePlan(
    calls: PlannedToolCall[],
    replyText = 'Done.',
    options: { parallel?: boolean } = {},
  ): void {
    this.queuedPlans.push({
      calls,
      replyText,
      parallel: options.parallel ?? false,
    });
  }

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const sessionId = request.resumeSessionId ?? `sdk-exec-${randomUUID()}`;
    yield { type: 'session_id', sessionId };

    const plan = this.queuedPlans.shift() ?? {
      calls: [],
      replyText: 'Done.',
      parallel: false,
    };
    const planned = plan.calls;
    const replyText = plan.replyText;
    const now = new Date().toISOString();
    const userEntryUuid = randomUUID();
    const assistantEntryUuid = randomUUID();

    await request.sessionStore.append(
      { projectKey: 'bots', sessionId },
      [
        {
          type: 'user',
          uuid: userEntryUuid,
          parentUuid: null,
          sessionId,
          timestamp: now,
          message: { role: 'user', content: request.userMessage },
        },
      ],
    );

    const toolCallsProjection = [];
    const toolUseBlocks: Array<{
      type: 'tool_use';
      id: string;
      name: string;
      input: unknown;
    }> = [];
    const toolResultBlocks: Array<{
      type: 'tool_result';
      tool_use_id: string;
      content: string;
      is_error: boolean;
    }> = [];

    if (planned.length > 0) {
      const invokeCall = async (call: PlannedToolCall) => {
        const toolCallId = `tool-${randomUUID().slice(0, 8)}`;
        const mcpName = `mcp__${COMPUTER_MCP_SERVER_NAME}__${call.name}`;
        const res = await request.computerTools.invoke(
          call.name,
          call.args,
        );
        return { call, toolCallId, mcpName, res };
      };

      const results = plan.parallel
        ? await Promise.all(planned.map(invokeCall))
        : await (async () => {
            const seq: Array<Awaited<ReturnType<typeof invokeCall>>> = [];
            for (const call of planned) {
              seq.push(await invokeCall(call));
            }
            return seq;
          })();

      for (const { call, toolCallId, mcpName, res } of results) {
        yield {
          type: 'tool_started',
          toolCallId,
          name: mcpName,
          summary: `${call.name}`,
          input: call.args,
        };
        yield {
          type: 'tool_completed',
          toolCallId,
          name: mcpName,
          summary: `${call.name}: ${res.code}`,
          output: res,
          isError: !res.ok,
        };

        toolCallsProjection.push({
          id: toolCallId,
          name: mcpName,
          status: (res.ok ? 'completed' : 'error') as 'completed' | 'error',
          summary: `${call.name}: ${res.code}`,
          input: call.args,
          output: res,
          isError: !res.ok,
        });
        toolUseBlocks.push({
          type: 'tool_use',
          id: toolCallId,
          name: mcpName,
          input: call.args,
        });
        toolResultBlocks.push({
          type: 'tool_result',
          tool_use_id: toolCallId,
          content: JSON.stringify(res),
          is_error: !res.ok,
        });
      }
    }

    const assistantText = replyText;
    yield { type: 'text_delta', delta: assistantText };

    const transcriptEntries = [
      {
        type: 'assistant',
        uuid: assistantEntryUuid,
        parentUuid: userEntryUuid,
        sessionId,
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [
            ...toolUseBlocks,
            ...(toolUseBlocks.length === 0
              ? [{ type: 'text', text: assistantText }]
              : []),
          ],
        },
      },
      ...(toolResultBlocks.length > 0
        ? [
            {
              type: 'user',
              uuid: randomUUID(),
              parentUuid: assistantEntryUuid,
              sessionId,
              timestamp: new Date().toISOString(),
              message: {
                role: 'user',
                content: toolResultBlocks,
              },
            },
            {
              type: 'assistant',
              uuid: randomUUID(),
              parentUuid: assistantEntryUuid,
              sessionId,
              timestamp: new Date().toISOString(),
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: assistantText }],
              },
            },
          ]
        : []),
    ];

    await request.sessionStore.append(
      { projectKey: 'bots', sessionId },
      transcriptEntries,
    );

    yield {
      type: 'completed',
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: assistantText,
        ...(toolCallsProjection.length > 0
          ? { toolCalls: toolCallsProjection }
          : {}),
        createdAt: new Date().toISOString(),
      },
    };
  }
}

async function waitFor<T>(
  predicate: () => T | undefined | null | false,
  timeoutMs = 5000,
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function sendAndWaitForReply(
  client: BotsClient,
  threadId: string,
  content: string,
): Promise<void> {
  const beforeCount =
    client.getState().messagesBySessionId[threadId]?.length ?? 0;
  await client.sendMessage(threadId, content);
  await waitFor(
    () =>
      !client.getState().activeRunBySessionId[threadId] &&
      (client.getState().messagesBySessionId[threadId]?.length ?? 0) >=
        beforeCount + 2,
  );
}

describe('Execution Target & Cloud Sandbox Primary Seam', () => {
  const servers: BotsServerContext[] = [];
  const clients: BotsClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.dispose();
    }
    for (const ctx of servers.splice(0)) {
      await ctx.app.close();
    }
  });

  async function setupTestHarness() {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET: 'execution-target-test-secret-key-32-chars',
      ENABLE_DEV_LOGIN: 'true',
      ...(process.env.BOTS_TEST_MYSQL_URL
        ? { MYSQL_URL: process.env.BOTS_TEST_MYSQL_URL }
        : {}),
    });

    const repository = process.env.BOTS_TEST_MYSQL_URL
      ? new MySqlBotsRepository(process.env.BOTS_TEST_MYSQL_URL)
      : new InMemoryBotsRepository();

    const driver = new InMemoryCloudSandboxDriver();
    const runner = new ExecutionProgrammableRunner();

    const server = await buildServer({
      env,
      repository,
      inferenceRunner: runner,
      sandboxDriver: driver,
    });
    servers.push(server);

    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const address = server.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const wsUrl = `ws://127.0.0.1:${address.port}/ws`;

    const client = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });
    clients.push(client);

    return { server, client, driver, runner, repository, baseUrl, wsUrl };
  }

  it('keeps zero sandboxes on registration & plain chat, then lazily provisions once under concurrent tool calls and broadcasts ready status', async () => {
    const { client, driver, runner, repository } = await setupTestHarness();

    await client.register({
      email: `lazy-${randomUUID()}@bots.local`,
      password: 'password123',
      displayName: 'Lazy User',
    });

    expect(client.getState().executionTargetStatus.status).toBe('uninitialized');
    expect(driver.createdCount).toBe(0);

    const threadId = client.getState().selectedSessionId!;
    const userId = client.getState().user!.id;

    // 1. Plain chat turn -> zero sandbox creation
    runner.enqueuePlan([], 'Hello without tools!');
    await client.sendMessage(threadId, 'Hi there');
    await waitFor(
      () =>
        !client.getState().activeRunBySessionId[threadId] &&
        (client.getState().messagesBySessionId[threadId]?.length ?? 0) >= 2,
    );

    expect(driver.createdCount).toBe(0);
    expect(client.getState().executionTargetStatus.status).toBe('uninitialized');
    expect(await repository.findCloudSandboxByUserId(userId)).toBeNull();

    // 2. Concurrent tool calls on first execution turn -> mutex ensures exactly 1 sandbox created
    driver.setCreateDelayMs(50);
    runner.enqueuePlan(
      [
        { name: 'write_file', args: { path: 'a.txt', content: 'alpha' } },
        { name: 'write_file', args: { path: 'b.txt', content: 'beta' } },
        { name: 'shell', args: { command: 'pwd' } },
      ],
      'Created files concurrently.',
      { parallel: true },
    );

    await client.sendMessage(threadId, 'Create two files and check pwd');
    await waitFor(
      () =>
        !client.getState().activeRunBySessionId[threadId] &&
        client.getState().executionTargetStatus.status === 'ready',
    );

    expect(driver.createdCount).toBe(1);
    const dbSandbox = await repository.findCloudSandboxByUserId(userId);
    expect(dbSandbox).not.toBeNull();
    expect(dbSandbox?.status).toBe('ready');

    // Verify execution.status.get RPC also returns ready
    const statusRes = await client.ws.call('execution.status.get', {});
    expect(statusRes.status.status).toBe('ready');
    expect(statusRes.status.kind).toBe('cloud_sandbox');
  });

  it('executes all 7 atomic tools end-to-end and projects tool calls/results into SessionStore transcript', async () => {
    const { client, runner } = await setupTestHarness();

    await client.register({
      email: `tools7-${randomUUID()}@bots.local`,
      password: 'password123',
      displayName: 'Seven Tools',
    });

    const threadId = client.getState().selectedSessionId!;
    const botId = client.getState().selectedSessionId!;

    runner.enqueuePlan(
      [
        {
          name: 'write_file',
          args: { path: 'src/hello.ts', content: 'export const msg = "hello world";\nline2\n' },
        },
        {
          name: 'edit_file',
          args: {
            path: 'src/hello.ts',
            oldText: 'hello world',
            newText: 'hello bots',
          },
        },
        {
          name: 'read_file',
          args: { path: 'src/hello.ts', offset: 1, limit: 1 },
        },
        {
          name: 'list_directory',
          args: { path: 'src' },
        },
        {
          name: 'find_files',
          args: { pattern: '*.ts' },
        },
        {
          name: 'search_content',
          args: { query: 'hello bots' },
        },
        {
          name: 'shell',
          args: { command: 'cat src/hello.ts' },
        },
      ],
      'All 7 tools succeeded.',
    );

    await sendAndWaitForReply(client, threadId, 'Run all 7 tools');

    // Reload messages from SessionStore via threads.messages.list
    await client.loadSessionMessages(threadId);
    const messages = client.getState().messagesBySessionId[threadId] ?? [];
    const assistantMsg = messages.find(
      (m) => m.role === 'assistant' && m.toolCalls && m.toolCalls.length === 7,
    );
    expect(assistantMsg).toBeDefined();
    const calls = assistantMsg!.toolCalls!;
    expect(calls.every((tc) => tc.status === 'completed')).toBe(true);

    const parseOut = <T>(output: unknown): T =>
      typeof output === 'string' ? (JSON.parse(output) as T) : (output as T);

    const readOut = parseOut<{ data: { content: string; path: string } }>(
      calls[2]!.output,
    );
    expect(readOut.data.path).toBe(`/home/user/workspace/bots/${botId}/src/hello.ts`);
    expect(readOut.data.content).toBe('export const msg = "hello bots";');

    const listOut = parseOut<{ data: { entries: Array<{ name: string }> } }>(
      calls[3]!.output,
    );
    expect(listOut.data.entries.map((e) => e.name)).toContain('hello.ts');

    const findOut = parseOut<{ data: { files: string[] } }>(calls[4]!.output);
    expect(findOut.data.files).toContain(
      `/home/user/workspace/bots/${botId}/src/hello.ts`,
    );

    const searchOut = parseOut<{
      data: { matches: Array<{ line: number; text: string }> };
    }>(calls[5]!.output);
    expect(searchOut.data.matches[0]?.line).toBe(1);
    expect(searchOut.data.matches[0]?.text).toContain('hello bots');

    const shellOut = parseOut<{ data: { stdout: string; exitCode: number } }>(
      calls[6]!.output,
    );
    expect(shellOut.data.exitCode).toBe(0);
    expect(shellOut.data.stdout).toContain('hello bots');
  });

  it('enforces payload budget, timeout hard limits, output truncation, and path escape guards', async () => {
    const { client, driver, runner } = await setupTestHarness();

    await client.register({
      email: `guards-${randomUUID()}@bots.local`,
      password: 'password123',
      displayName: 'Guards Tester',
    });

    const threadId = client.getState().selectedSessionId!;
    const hugeOutput = 'X'.repeat(MAX_SHELL_OUTPUT_BYTES + 2048);

    driver.setCommandHandler(async (cmd) => {
      if (cmd === 'big-output') {
        return { exitCode: 0, stdout: hugeOutput, stderr: hugeOutput };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    });

    runner.enqueuePlan(
      [
        // 1. Oversized args (> 256 KiB)
        {
          name: 'write_file',
          args: { path: 'big.txt', content: 'A'.repeat(270 * 1024) },
        },
        // 2. Timeout exceeding hard limit (> 120_000ms)
        {
          name: 'shell',
          args: { command: 'echo hi', timeoutMs: 180_000 },
        },
        // 3. Path escape outside workspace root
        {
          name: 'read_file',
          args: { path: '../../../etc/passwd' },
        },
        // 4. Oversized stdout/stderr truncation
        {
          name: 'shell',
          args: { command: 'big-output' },
        },
      ],
      'Guards tested.',
    );

    await sendAndWaitForReply(client, threadId, 'Test guards');

    const messages = client.getState().messagesBySessionId[threadId] ?? [];
    const last = messages[messages.length - 1]!;
    const calls = last.toolCalls!;
    expect(calls).toHaveLength(4);

    expect((calls[0]!.output as { ok: boolean; code: string }).code).toBe(
      'PAYLOAD_TOO_LARGE',
    );
    expect((calls[1]!.output as { ok: boolean; code: string }).code).toBe(
      'VALIDATION_ERROR',
    );
    expect((calls[2]!.output as { ok: boolean; code: string }).code).toBe(
      'PATH_ESCAPE',
    );

    const truncRes = calls[3]!.output as {
      ok: boolean;
      data: {
        stdout: string;
        stderr: string;
        stdoutTruncated: boolean;
        stderrTruncated: boolean;
      };
    };
    expect(truncRes.ok).toBe(true);
    expect(truncRes.data.stdoutTruncated).toBe(true);
    expect(truncRes.data.stderrTruncated).toBe(true);
    expect(truncRes.data.stdout).toContain('[output truncated]');
    expect(Buffer.byteLength(truncRes.data.stdout, 'utf8')).toBeLessThanOrEqual(
      MAX_SHELL_OUTPUT_BYTES,
    );
  });

  it('allows read-only list_machines while blocking execution tools when bot.executionEnabled is false', async () => {
    const { client, driver, runner, repository } = await setupTestHarness();

    await client.register({
      email: `disabled-${randomUUID()}@bots.local`,
      password: 'password123',
      displayName: 'Disabled Bot User',
    });

    const userId = client.getState().user!.id;
    const botId = client.getState().selectedSessionId!;
    const threadId = client.getState().selectedSessionId!;

    await repository.updateBot(botId, userId, { executionEnabled: false });
    await client.refreshBots();

    runner.enqueuePlan([], 'Execution is disabled.');
    await sendAndWaitForReply(client, threadId, 'Try running shell');

    const req = runner.requests[runner.requests.length - 1]!;
    expect(req.computerMcpServer).toBeDefined();
    for (const toolName of COMPUTER_READONLY_ALLOWED_MCP_TOOLS) {
      expect(req.allowedTools).toContain(toolName);
      expect(req.disallowedTools).not.toContain(toolName);
    }
    for (const toolName of COMPUTER_EXECUTION_ALLOWED_MCP_TOOLS) {
      expect(req.allowedTools).not.toContain(toolName);
      expect(req.disallowedTools).toContain(toolName);
    }
    const listRes = await req.computerTools.invoke('list_machines', {});
    expect(listRes.ok).toBe(true);
    expect(listRes.code).toBe('MACHINES_LISTED');

    const shellRes = await req.computerTools.invoke('shell', { command: 'pwd' });
    expect(shellRes.ok).toBe(false);
    expect(shellRes.code).toBe('EXECUTION_DISABLED');
    expect(driver.createdCount).toBe(0);
  });

  it('isolates per-Bot default workspaces and enables cross-Bot collaboration via /home/user/workspace/shared', async () => {
    const { client, driver, runner, repository } = await setupTestHarness();

    await client.register({
      email: `collab-${randomUUID()}@bots.local`,
      password: 'password123',
      displayName: 'Collab User',
    });

    const userId = client.getState().user!.id;
    const botAId = client.getState().selectedSessionId!;
    const threadAId = client.getState().selectedSessionId!;

    const { bot: botB } = await repository.createDerivedBot({
      userId,
      name: 'Reviewer Bot',
      description: 'Reads shared artifacts',
      avatar: 'bot',
      systemPrompt: 'You review artifacts.',
      executionEnabled: true,
    });
    const threadB = { id: botB.id };

    // Bot A writes private file + shared artifact
    runner.enqueuePlan(
      [
        {
          name: 'write_file',
          args: { path: 'private.txt', content: 'bot-a-secret' },
        },
        {
          name: 'write_file',
          args: {
            path: '/home/user/workspace/shared/handoff.json',
            content: '{"from":"botA","status":"ready"}',
          },
        },
      ],
      'Bot A wrote private and shared files.',
    );
    await sendAndWaitForReply(client, threadAId, 'Write private and shared');

    // Bot B reads shared artifact, writes its own private file, and is blocked from Bot A's private dir
    runner.enqueuePlan(
      [
        {
          name: 'read_file',
          args: { path: '../../shared/handoff.json' },
        },
        {
          name: 'shell',
          args: { command: 'pwd' },
        },
        {
          name: 'read_file',
          args: { path: `/home/user/workspace/bots/${botAId}/private.txt` },
        },
      ],
      'Bot B collaborated via shared.',
    );
    await sendAndWaitForReply(client, threadB.id, 'Read handoff');

    expect(driver.createdCount).toBe(1);

    const botBMessages = client.getState().messagesBySessionId[threadB.id] ?? [];
    const lastB = botBMessages[botBMessages.length - 1]!;
    const calls = lastB.toolCalls!;

    const sharedRead = calls[0]!.output as {
      ok: boolean;
      data: { content: string; path: string };
    };
    expect(sharedRead.ok).toBe(true);
    expect(sharedRead.data.path).toBe('/home/user/workspace/shared/handoff.json');
    expect(sharedRead.data.content).toContain('"from":"botA"');

    const pwdRes = calls[1]!.output as { data: { cwd: string; stdout: string } };
    expect(pwdRes.data.cwd).toBe(`/home/user/workspace/bots/${botB.id}`);

    const escapeRes = calls[2]!.output as { ok: boolean; code: string };
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.code).toBe('PATH_ESCAPE');
  });
});
