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
import type { ExecutionTargetStatusCode } from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import { FakeSandboxClock } from '../src/execution/sandbox-idle-scheduler.js';
import {
  type ExecutionTargetToolName,
} from '../src/mcp/execution-target-mcp.js';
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
      headers.set('cookie', [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '));
    }
    const res = await globalThis.fetch(input, { ...init, headers });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const eqIdx = pair ? pair.indexOf('=') : -1;
      if (eqIdx <= 0 || !pair) continue;
      const name = pair.slice(0, eqIdx).trim();
      const val = pair.slice(eqIdx + 1).trim();
      if (val === '' || raw.includes('Max-Age=0')) cookies.delete(name);
      else cookies.set(name, val);
    }
    return res;
  };
  return {
    fetch: nodeFetch,
    createWebSocket: (url: string) => new WebSocket(url) as unknown as WebSocketLike,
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
  name: ExecutionTargetToolName;
  args: unknown;
}

class LifecycleProgrammableRunner implements InferenceRunner {
  private queuedPlans: Array<{
    calls: PlannedToolCall[];
    replyText: string;
    parallel?: boolean;
  }> = [];

  enqueuePlan(
    calls: PlannedToolCall[],
    replyText = 'Done.',
    options: { parallel?: boolean } = {},
  ): void {
    this.queuedPlans.push({ calls, replyText, parallel: options.parallel });
  }

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    const sessionId = request.resumeSessionId ?? `sdk-life-${randomUUID()}`;
    yield { type: 'session_id', sessionId };

    const plan = this.queuedPlans.shift() ?? {
      calls: [],
      replyText: 'Done.',
    };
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
    if (plan.calls.length > 0 && request.executionTargetTools) {
      const execOne = async (call: PlannedToolCall) => {
        const toolCallId = `tool-${randomUUID().slice(0, 8)}`;
        const mcpName = `mcp__execution_target__${call.name}`;
        const res = await request.executionTargetTools!.invoke(
          call.name,
          call.args,
        );
        return { call, toolCallId, mcpName, res };
      };

      const executed = plan.parallel
        ? await Promise.all(plan.calls.map(execOne))
        : await (async () => {
            const list = [];
            for (const c of plan.calls) {
              list.push(await execOne(c));
            }
            return list;
          })();

      for (const { call, toolCallId, mcpName, res } of executed) {
        const summary = `${call.name}: ${res.code}`;
        yield { type: 'tool_started', toolCallId, name: mcpName, summary: call.name, input: call.args };
        yield { type: 'tool_completed', toolCallId, name: mcpName, summary, output: res, isError: !res.ok };
        toolCallsProjection.push({
          id: toolCallId,
          name: mcpName,
          status: res.ok ? ('completed' as const) : ('error' as const),
          summary,
          input: call.args,
          output: res,
          isError: !res.ok,
        });
      }
    }

    yield { type: 'text_delta', delta: plan.replyText };
    await request.sessionStore.append(
      { projectKey: 'bots', sessionId },
      [
        {
          type: 'assistant',
          uuid: assistantEntryUuid,
          parentUuid: userEntryUuid,
          sessionId,
          timestamp: new Date().toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: plan.replyText }],
          },
        },
      ],
    );

    yield {
      type: 'completed',
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: plan.replyText,
        ...(toolCallsProjection.length > 0
          ? { toolCalls: toolCallsProjection }
          : {}),
        createdAt: new Date().toISOString(),
      },
    };
  }
}

async function waitFor<T>(
  predicate: () => T | undefined | false,
  timeoutMs = 2000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

async function sendAndAwaitReply(
  client: BotsClient,
  threadId: string,
  text: string,
  expectedReply: string,
): Promise<void> {
  const prevCount =
    client
      .getState()
      .messagesByThreadId[threadId]?.filter((m) => m.role === 'assistant')
      .length ?? 0;
  await client.sendMessage(threadId, text);
  await waitFor(() => {
    const assistants =
      client
        .getState()
        .messagesByThreadId[threadId]?.filter((m) => m.role === 'assistant') ??
      [];
    return (
      assistants.length > prevCount &&
      assistants.at(-1)?.content === expectedReply
    );
  });
}

describe('Cloud Sandbox Lifecycle Primary Seam (Idle Sleep, Wakeup, Self-Healing)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function setupHarness() {
    const mysqlUrl = process.env.BOTS_TEST_MYSQL_URL;
    const repository = mysqlUrl
      ? new MySqlBotsRepository(mysqlUrl)
      : new InMemoryBotsRepository();
    const runner = new LifecycleProgrammableRunner();
    const driver = new InMemoryCloudSandboxDriver();
    const clock = new FakeSandboxClock();

    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      SESSION_SECRET: 'sandbox-lifecycle-seam-secret-key',
      ENABLE_DEV_LOGIN: 'true',
      BOTS_SANDBOX_IDLE_TIMEOUT_MS: String(10 * 60 * 1000),
    });

    const server: BotsServerContext = await buildServer({
      env,
      repository,
      inferenceRunner: runner,
      sandboxDriver: driver,
      sandboxClock: clock,
      sandboxIdleTimeoutMs: 10 * 60 * 1000,
    });

    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (server.app.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const clientA: BotsClient = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });
    const clientB: BotsClient = createBotsClient({
      baseUrl,
      wsUrl,
      bridge: createNodePlatformBridge(),
    });

    const statusHistoryA: ExecutionTargetStatusCode[] = [];
    const statusHistoryB: ExecutionTargetStatusCode[] = [];
    clientA.subscribe((s) => {
      const last = statusHistoryA.at(-1);
      if (s.executionTargetStatus.status !== last) {
        statusHistoryA.push(s.executionTargetStatus.status);
      }
    });
    clientB.subscribe((s) => {
      const last = statusHistoryB.at(-1);
      if (s.executionTargetStatus.status !== last) {
        statusHistoryB.push(s.executionTargetStatus.status);
      }
    });

    cleanups.push(async () => {
      clientA.dispose();
      clientB.dispose();
      await server.app.close();
    });

    const email = `life-${randomUUID().slice(0, 8)}@bots.local`;
    await clientA.register({
      email,
      password: 'password123',
      displayName: 'Lifecycle User',
    });
    await clientB.login({ email, password: 'password123' });

    await waitFor(
      () =>
        clientA.getState().wsStatus === 'connected' &&
        clientB.getState().wsStatus === 'connected',
    );

    const botA = clientA.getState().bots[0]!;
    const threadA = clientA.getState().threadsByBotId[botA.id]![0]!;
    const userId = clientA.getState().user!.id;

    return {
      server,
      runner,
      driver,
      clock,
      clientA,
      clientB,
      botA,
      threadA,
      userId,
      statusHistoryA,
      statusHistoryB,
    };
  }

  it('renews idle timer on tool interaction, prevents premature sleep, and auto-pauses after 10m idle', async () => {
    const h = await setupHarness();

    h.runner.enqueuePlan([
      {
        name: 'write_file',
        args: { path: 'workspace.txt', content: 'persisted before sleep' },
      },
    ]);
    await sendAndAwaitReply(
      h.clientA,
      h.threadA.id,
      'write workspace file',
      'Done.',
    );

    expect(h.driver.createdCount).toBe(1);
    expect(h.driver.pauseCount).toBe(0);
    expect(h.clientA.getState().executionTargetStatus.status).toBe('ready');

    // Advance 6 minutes (< 10 min threshold): must remain ready
    await h.clock.advanceBy(6 * 60 * 1000);
    await h.server.cloudSandboxManager.waitForIdleTasks();
    expect(h.driver.pauseCount).toBe(0);

    // Interact again at minute 6 -> resets 10-minute idle window
    h.runner.enqueuePlan([
      {
        name: 'write_file',
        args: {
          path: '/home/user/workspace/shared/collab.txt',
          content: 'shared before sleep',
        },
      },
    ]);
    await sendAndAwaitReply(
      h.clientA,
      h.threadA.id,
      'write shared file',
      'Done.',
    );

    // Advance another 6 minutes (12m total, 6m since last interaction): still ready
    await h.clock.advanceBy(6 * 60 * 1000);
    await h.server.cloudSandboxManager.waitForIdleTasks();
    expect(h.driver.pauseCount).toBe(0);
    expect(h.clientA.getState().executionTargetStatus.status).toBe('ready');

    // Advance remaining 4 minutes (10m continuous idle) -> auto-pause
    await h.clock.advanceBy(4 * 60 * 1000);
    await h.server.cloudSandboxManager.waitForIdleTasks();

    expect(h.driver.pauseCount).toBe(1);
    await waitFor(
      () =>
        h.clientA.getState().executionTargetStatus.status === 'sleeping' &&
        h.clientB.getState().executionTargetStatus.status === 'sleeping',
    );
    const dbRecord = await h.server.repository.findCloudSandboxByUserId(
      h.userId,
    );
    expect(dbRecord?.status).toBe('sleeping');
  });

  it('wakes sleeping sandbox once under concurrent calls, broadcasts waking->ready, and preserves files', async () => {
    const h = await setupHarness();

    h.runner.enqueuePlan([
      {
        name: 'write_file',
        args: { path: 'alpha.txt', content: 'alpha-secret' },
      },
      {
        name: 'write_file',
        args: {
          path: '/home/user/workspace/shared/handoff.txt',
          content: 'shared-secret',
        },
      },
    ]);
    await sendAndAwaitReply(h.clientA, h.threadA.id, 'seed files', 'Done.');

    await h.clock.advanceBy(10 * 60 * 1000);
    await h.server.cloudSandboxManager.waitForIdleTasks();
    await waitFor(
      () => h.clientA.getState().executionTargetStatus.status === 'sleeping',
    );

    const connectBefore = h.driver.connectCount;
    h.statusHistoryA.length = 0;

    // Issue parallel tool calls from Bot while sleeping -> single wakeup connection
    h.runner.enqueuePlan(
      [
        { name: 'read_file', args: { path: 'alpha.txt' } },
        {
          name: 'read_file',
          args: { path: '/home/user/workspace/shared/handoff.txt' },
        },
      ],
      'Recovered both.',
      { parallel: true },
    );

    await sendAndAwaitReply(
      h.clientA,
      h.threadA.id,
      'read both after sleep',
      'Recovered both.',
    );

    expect(h.driver.connectCount - connectBefore).toBe(1);
    expect(h.statusHistoryA).toContain('waking');
    expect(h.statusHistoryA.at(-1)).toBe('ready');

    const lastMsg = h.clientA
      .getState()
      .messagesByThreadId[h.threadA.id]?.at(-1);
    const outputs = (lastMsg?.toolCalls ?? []).map((t) =>
      JSON.stringify(t.output),
    );
    expect(outputs.some((o) => o.includes('alpha-secret'))).toBe(true);
    expect(outputs.some((o) => o.includes('shared-secret'))).toBe(true);
  });

  it('transparently recreates sandbox when expired during sleep or active execution', async () => {
    const h = await setupHarness();

    // 1. Provision initial sandbox
    h.runner.enqueuePlan([
      {
        name: 'write_file',
        args: { path: 'ephemeral.txt', content: 'old-data' },
      },
    ]);
    await sendAndAwaitReply(
      h.clientA,
      h.threadA.id,
      'create initial',
      'Done.',
    );
    const firstRecord = await h.server.repository.findCloudSandboxByUserId(
      h.userId,
    );
    expect(firstRecord).not.toBeNull();
    const firstSandboxId = firstRecord!.sandboxId;

    // 2. Sleep, then simulate platform reclamation while sleeping
    await h.clock.advanceBy(10 * 60 * 1000);
    await h.server.cloudSandboxManager.waitForIdleTasks();
    expect(h.driver.expireSandbox(firstSandboxId)).toBe(true);

    h.statusHistoryA.length = 0;
    h.runner.enqueuePlan(
      [
        { name: 'read_file', args: { path: 'ephemeral.txt' } },
        {
          name: 'write_file',
          args: { path: 'reborn.txt', content: 'new-sandbox-ok' },
        },
      ],
      'Healed after sleep expiry.',
    );

    await sendAndAwaitReply(
      h.clientA,
      h.threadA.id,
      'use after platform expiry',
      'Healed after sleep expiry.',
    );

    expect(h.statusHistoryA).toContain('recreating');
    expect(h.statusHistoryA.at(-1)).toBe('ready');

    const secondRecord = await h.server.repository.findCloudSandboxByUserId(
      h.userId,
    );
    expect(secondRecord?.sandboxId).toBeTruthy();
    expect(secondRecord?.sandboxId).not.toBe(firstSandboxId);
    const secondSandboxId = secondRecord!.sandboxId;

    // Verify read_file on old unpersisted file returned NOT_FOUND with self-healing note
    const msgAfterSleepHeal = h.clientA
      .getState()
      .messagesByThreadId[h.threadA.id]?.at(-1);
    const readTool = msgAfterSleepHeal?.toolCalls?.[0];
    expect(readTool?.isError).toBe(true);
    expect(JSON.stringify(readTool?.output)).toContain('NOT_FOUND');
    expect(JSON.stringify(readTool?.output)).toContain('recreated');

    // 3. Simulate unexpected active-sandbox expiration mid-operation
    expect(h.driver.expireSandbox(secondSandboxId)).toBe(true);
    h.statusHistoryA.length = 0;
    h.runner.enqueuePlan(
      [{ name: 'shell', args: { command: 'pwd' } }],
      'Healed active expiry.',
    );

    await sendAndAwaitReply(
      h.clientA,
      h.threadA.id,
      'run pwd after active loss',
      'Healed active expiry.',
    );

    expect(h.statusHistoryA).toContain('recreating');
    expect(h.statusHistoryA.at(-1)).toBe('ready');
    const thirdRecord = await h.server.repository.findCloudSandboxByUserId(
      h.userId,
    );
    expect(thirdRecord?.sandboxId).not.toBe(secondSandboxId);
    const pwdMsg = h.clientA.getState().messagesByThreadId[h.threadA.id]?.at(-1);
    expect(pwdMsg?.toolCalls?.[0]?.isError).toBe(false);
    expect(JSON.stringify(pwdMsg?.toolCalls?.[0]?.output)).toContain(
      `/home/user/workspace/bots/${h.botA.id}`,
    );
  });

  it('never pauses while an operation is actively in flight even if clock passes 10 minutes', async () => {
    const h = await setupHarness();

    let releaseCommand!: () => void;
    const commandGate = new Promise<void>((resolve) => {
      releaseCommand = resolve;
    });

    h.driver.setCommandHandler(async (command) => {
      if (command === 'long-running-task') {
        await commandGate;
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    });

    h.runner.enqueuePlan(
      [{ name: 'shell', args: { command: 'long-running-task' } }],
      'Long task done.',
    );

    const sendPromise = h.clientA.sendMessage(h.threadA.id, 'run long task');
    await waitFor(() => h.driver.createdCount === 1);

    // Advance 12 minutes while command is still in flight
    await h.clock.advanceBy(12 * 60 * 1000);
    await h.server.cloudSandboxManager.waitForIdleTasks();
    expect(h.driver.pauseCount).toBe(0);
    await waitFor(
      () => h.clientA.getState().executionTargetStatus.status === 'ready',
    );

    // Release command and wait for turn completion
    releaseCommand();
    await sendPromise;
    await waitFor(() =>
      h.clientA
        .getState()
        .messagesByThreadId[h.threadA.id]?.some(
          (m) => m.role === 'assistant' && m.content === 'Long task done.',
        ),
    );

    // Now advance 10 minutes after completion -> pauses
    await h.clock.advanceBy(10 * 60 * 1000);
    await h.server.cloudSandboxManager.waitForIdleTasks();
    expect(h.driver.pauseCount).toBe(1);
    await waitFor(
      () => h.clientA.getState().executionTargetStatus.status === 'sleeping',
    );
  });
});
