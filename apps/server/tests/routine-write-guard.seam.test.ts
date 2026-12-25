import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  SELF_CONFIG_MCP_SERVER_NAME,
  type MemoryDto,
  type RoutineTriggerMeta,
} from '@bots/protocol';
import {
  createBotsClient,
  type BotsClient,
} from '@bots/client-core';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import type { SelfConfigToolName, SelfConfigToolResult } from '../src/mcp/self-config-mcp.js';
import type { MemoryProvider, MemoryScopeTarget, MemoryTurnMessage } from '../src/memory/types.js';
import { RunEventLog } from '../src/orchestrator/run-buffer.js';
import { createActiveRun } from '../src/orchestrator/run-state.js';
import { streamRunTurn } from '../src/orchestrator/run-turn.js';
import { SessionLeaseManager } from '../src/orchestrator/session-leases.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { BotsSessionStore } from '../src/transcript/session-store.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';
import { tick, waitFor } from './support/async.js';
import { createRecordingPlatformBridge } from './support/node-platform-bridge.js';

interface PlannedCall {
  readonly name: SelfConfigToolName;
  readonly args: unknown;
  readonly emitToolName?: string;
}

class ProgrammableGuardRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];
  readonly toolResults: Array<{ name: SelfConfigToolName; result: SelfConfigToolResult }> = [];
  private readonly queue: Array<{
    calls: readonly PlannedCall[];
    reply?: string;
  }> = [];

  planTurn(calls: readonly PlannedCall[], reply?: string): void {
    this.queue.push({ calls, reply });
  }

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const plan = this.queue.shift() ?? { calls: [] };
    const sessionId = request.resumeSessionId ?? `sdk-${randomUUID()}`;
    const projectKey = request.claudeConfigDir.replace(/[^a-zA-Z0-9_-]/g, '-');
    yield { type: 'session_id', sessionId };

    for (const call of plan.calls) {
      const toolCallId = `tc-${randomUUID()}`;
      const emitName = call.emitToolName ?? call.name;
      yield {
        type: 'tool_started',
        toolCallId,
        name: emitName,
        summary: emitName,
        input: call.args,
      };
      const result = await request.selfConfigTools.invoke(call.name, call.args);
      this.toolResults.push({ name: call.name, result });
      yield {
        type: 'tool_completed',
        toolCallId,
        name: emitName,
        summary: `${emitName} (${result.code})`,
        output: result,
        isError: !result.ok,
      };
    }

    const replyText = plan.reply ?? 'Turn completed.';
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

class StubCloudMemoryProvider implements MemoryProvider {
  readonly kind = 'mem0_cloud' as const;
  readonly extractCalls: Array<{
    target: MemoryScopeTarget;
    messages: readonly MemoryTurnMessage[];
  }> = [];
  private readonly items: MemoryDto[] = [];

  async list(target: MemoryScopeTarget): Promise<MemoryDto[]> {
    return this.items.filter(
      (m) =>
        m.scope === target.scope &&
        (target.scope === 'user' || m.botId === target.botId),
    );
  }

  async search(target: MemoryScopeTarget): Promise<MemoryDto[]> {
    return this.list(target);
  }

  async save(
    target: MemoryScopeTarget,
    content: string,
  ): Promise<MemoryDto[]> {
    const now = new Date().toISOString();
    const item: MemoryDto = {
      id: `mem-${randomUUID()}`,
      scope: target.scope,
      botId: target.scope === 'bot' ? (target.botId ?? null) : null,
      content,
      createdAt: now,
      updatedAt: now,
    };
    this.items.push(item);
    return [item];
  }

  async extractFromTurn(
    target: MemoryScopeTarget,
    messages: readonly MemoryTurnMessage[],
  ): Promise<MemoryDto[]> {
    this.extractCalls.push({ target, messages });
    return this.save(target, `extracted:${target.scope}`);
  }

  async update(): Promise<MemoryDto | null> { return null; }

  async delete(_target: MemoryScopeTarget, memoryId: string): Promise<boolean> {
    const idx = this.items.findIndex((m) => m.id === memoryId);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    return true;
  }

  async clearBotMemories(_userId: string, botId: string): Promise<void> {
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      if (this.items[i]!.botId === botId) this.items.splice(i, 1);
    }
  }
}

describe('Routine Write Guard orchestrator, propagation, and settlement seams', () => {
  let serverCtx: BotsServerContext | null = null;
  const cleanupClients: BotsClient[] = [];

  afterEach(async () => {
    for (const client of cleanupClients) client.dispose();
    cleanupClients.length = 0;
    if (serverCtx) {
      await serverCtx.app.close();
      serverCtx = null;
    }
  });

  async function setupEnv(options?: {
    memoryProvider?: MemoryProvider;
    groupResponders?: (members: readonly { id: string }[]) => string[];
  }) {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-secret-value-at-least-16',
      BOTS_SESSION_LEASE_TTL_MS: '60000',
      BOTS_LLM_TIER_FAST: 'claude-haiku-fast',
    });
    const repository = new InMemoryBotsRepository();
    const runner = new ProgrammableGuardRunner();
    serverCtx = await buildServer({
      env,
      repository,
      inferenceRunner: runner,
      memoryProvider: options?.memoryProvider,
      groupResponderRouter: options?.groupResponders
        ? {
            selectResponders: async ({ members }) =>
              options.groupResponders!(members),
          }
        : undefined,
    });
    await serverCtx.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = serverCtx.app.server.address() as AddressInfo;

    const client = createBotsClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws`,
      bridge: createRecordingPlatformBridge().bridge,
    });
    cleanupClients.push(client);
    await client.register({
      email: `rwg-${randomUUID()}@bots.local`,
      password: 'password123',
      displayName: 'Guard Verifier',
    });
    const botId = client.getState().selectedSessionId!;
    const userId = client.getState().user!.id;
    return { client, runner, repository, botId, userId, server: serverCtx };
  }

  it('enforces Routine Write Guard live on routines.runNow, attaches to mcp__self_config__ tool blocks, supports deny/allow_once/disable, and leaves interactive turns unguarded', async () => {
    const { client, runner, repository, botId, userId, server } = await setupEnv();

    // 1. Interactive turn is unaffected
    runner.planTurn([
      {
        name: 'memory_save',
        args: { scope: 'user', content: 'Interactive preference' },
      },
    ]);
    await client.sendMessage(botId, 'Remember this interactively');
    await waitFor(
      () =>
        runner.toolResults.length === 1 &&
        !client.getState().activeRunBySessionId[botId],
    );
    expect(runner.toolResults[0]?.result).toMatchObject({
      ok: true,
      code: 'MEMORY_SAVED',
    });

    // Create a Routine targeting the default Bot
    const routine = await repository.createRoutine({
      userId,
      name: 'Daily Digest',
      prompt: 'Update user memory',
      target: { type: 'bot', id: botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rwg-1' },
      webhookTokenHash: 'hash-1',
      nextRunAt: null,
      enabled: true,
    });

    // 2. Guarded Routine run via routines.runNow: deny blocks mutation and attaches to mcp__self_config__ tool block without duplicating rows
    runner.planTurn([
      {
        name: 'memory_save',
        emitToolName: `mcp__${SELF_CONFIG_MCP_SERVER_NAME}__memory_save`,
        args: { scope: 'user', content: 'Blocked routine memory' },
      },
    ]);
    await client.ws.call('routines.runNow', { routineId: routine.id });
    await waitFor(
      () =>
        server.approvalCoordinator.pendingCount === 1 &&
        client.getState().activeRunBySessionId[botId]?.toolCalls[0]?.status === 'awaiting_approval',
    );

    const activeRun = client.getState().activeRunBySessionId[botId];
    expect(activeRun?.toolCalls).toHaveLength(1);
    expect(activeRun?.toolCalls[0]?.status).toBe('awaiting_approval');
    expect(activeRun?.toolCalls[0]?.approval?.category).toBe('routine_write');

    const pendingItem = server.approvalCoordinator.listPendingByUser(userId)[0]!;
    expect(pendingItem.category).toBe('routine_write');
    expect(pendingItem.machineId).toBe(`routine:${routine.id}`);
    expect(pendingItem.machineLabel).toBe('Routine: Daily Digest');

    // Resolve with deny
    await client.ws.call('chat.approval.resolve', {
      sessionId: pendingItem.sessionId,
      runId: pendingItem.runId,
      approvalId: pendingItem.approvalId,
      decision: 'deny',
    });
    await waitFor(
      () =>
        runner.toolResults.length === 2 &&
        !client.getState().activeRunBySessionId[botId],
    );
    expect(runner.toolResults[1]?.result).toMatchObject({
      ok: false,
      code: 'APPROVAL_DENIED',
    });
    const memsAfterDeny = await server.memoryProvider.list({
      userId,
      scope: 'user',
    });
    expect(memsAfterDeny.map((m) => m.content)).toEqual([
      'Interactive preference',
    ]);

    // 3. Repeat run with allow_once persists mutation; disabling guard immediately unblocks subsequent routine write
    runner.planTurn([
      {
        name: 'memory_save',
        args: { scope: 'user', content: 'Approved routine memory' },
      },
    ]);
    await client.ws.call('routines.runNow', { routineId: routine.id });
    await waitFor(
      () =>
        server.approvalCoordinator.pendingCount === 1 &&
        client.getState().activeRunBySessionId[botId]?.toolCalls[0]?.status === 'awaiting_approval',
    );
    const pending2 = server.approvalCoordinator.listPendingByUser(userId)[0]!;
    await client.ws.call('chat.approval.resolve', {
      sessionId: pending2.sessionId,
      runId: pending2.runId,
      approvalId: pending2.approvalId,
      decision: 'allow_once',
    });
    await waitFor(
      () =>
        runner.toolResults.length === 3 &&
        !client.getState().activeRunBySessionId[botId],
    );
    expect(runner.toolResults[2]?.result).toMatchObject({
      ok: true,
      code: 'MEMORY_SAVED',
    });

    // Disable guard via WS RPC and run again -> proceeds immediately with zero approvals
    await client.setRoutineWriteGuard(false);
    runner.planTurn([
      {
        name: 'memory_save',
        args: { scope: 'user', content: 'Unguarded routine memory' },
      },
    ]);
    await client.ws.call('routines.runNow', { routineId: routine.id });
    await waitFor(
      () =>
        runner.toolResults.length === 4 &&
        !client.getState().activeRunBySessionId[botId],
    );
    expect(runner.toolResults[3]?.result).toMatchObject({
      ok: true,
      code: 'MEMORY_SAVED',
    });
    expect(server.approvalCoordinator.pendingCount).toBe(0);
  });

  it('fails closed when user lookup returns null (logging warning) or when approvalCoordinator is absent', async () => {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'failclosed@bots.local',
      passwordHash: 'hash',
      displayName: 'FailClosed',
    });
    const sessionStore = new BotsSessionStore(repository);
    const leases = new SessionLeaseManager(60_000);
    const registry = new WsConnectionRegistry();
    const runner = new ProgrammableGuardRunner();
    const warnFn = vi.fn();
    const logger = {
      warn: warnFn,
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as FastifyBaseLogger;

    // Override getRoutineWriteGuardEnabled to return null (missing user row)
    repository.getRoutineWriteGuardEnabled = async () => null;

    const runLog = new RunEventLog(1_000);
    const routineMeta: RoutineTriggerMeta = {
      routineId: 'rt-fc',
      routineName: 'Fail Closed Routine',
      triggerKind: 'schedule',
    };
    const run = createActiveRun(
      {
        runId: `run-${randomUUID()}`,
        sessionId: defaultBot.id,
        userId: user.id,
        botId: defaultBot.id,
        bot: defaultBot,
        systemPrompt: 'Test',
        prompt: 'Update persona',
        sdkSessionId: null,
        routineMeta,
      },
      runLog.begin(defaultBot.id, 'run-fc'),
    );

    runner.planTurn([
      {
        name: 'update_self_bot',
        args: { systemPrompt: 'Should be blocked with APPROVAL_UNAVAILABLE' },
      },
    ]);

    const result = await streamRunTurn(
      run,
      {
        repository,
        sessionStore,
        runner,
        registry,
        model: 'claude-sonnet-4-6',
        leases,
        logger,
        // Intentionally omit approvalCoordinator
      },
      {
        onOpen: () => {},
        onEvent: (current) => current,
      },
    );

    expect(result.kind).toBe('completed');
    expect(runner.toolResults[0]?.result).toMatchObject({
      ok: false,
      code: 'APPROVAL_UNAVAILABLE',
    });
    expect(warnFn).toHaveBeenCalled();
    const botAfter = await repository.findBotByIdForUser(defaultBot.id, user.id);
    expect(botAfter?.systemPrompt).toBe(defaultBot.systemPrompt);

    // Timeout and abort return structured APPROVAL_TIMEOUT and EXECUTION_ERROR without mutating
    repository.getRoutineWriteGuardEnabled = async () => true;
    const shortCoordinator = new ApprovalCoordinator({ approvalTimeoutMs: 20 });
    const timeoutRun = createActiveRun(
      {
        runId: `run-${randomUUID()}`,
        sessionId: defaultBot.id,
        userId: user.id,
        botId: defaultBot.id,
        bot: defaultBot,
        systemPrompt: 'Test',
        prompt: 'Timeout test',
        sdkSessionId: null,
        routineMeta,
      },
      runLog.begin(defaultBot.id, 'run-timeout'),
    );
    runner.planTurn([
      {
        name: 'update_self_bot',
        args: { systemPrompt: 'Timed out persona' },
      },
    ]);
    await streamRunTurn(
      timeoutRun,
      {
        repository,
        sessionStore,
        runner,
        registry,
        model: 'claude-sonnet-4-6',
        leases,
        approvalCoordinator: shortCoordinator,
      },
      { onOpen: () => {}, onEvent: (current) => current },
    );
    expect(runner.toolResults[1]?.result).toMatchObject({
      ok: false,
      code: 'APPROVAL_TIMEOUT',
    });

    const abortCoordinator = new ApprovalCoordinator({ approvalTimeoutMs: 5_000 });
    const abortRun = createActiveRun(
      {
        runId: `run-${randomUUID()}`,
        sessionId: defaultBot.id,
        userId: user.id,
        botId: defaultBot.id,
        bot: defaultBot,
        systemPrompt: 'Test',
        prompt: 'Abort test',
        sdkSessionId: null,
        routineMeta,
      },
      runLog.begin(defaultBot.id, 'run-abort'),
    );
    runner.planTurn([
      {
        name: 'update_self_bot',
        args: { systemPrompt: 'Aborted persona' },
      },
    ]);
    await streamRunTurn(
      abortRun,
      {
        repository,
        sessionStore,
        runner,
        registry,
        model: 'claude-sonnet-4-6',
        leases,
        approvalCoordinator: abortCoordinator,
        onApprovalRequested: () => {
          abortRun.controller.abort();
        },
      },
      { onOpen: () => {}, onEvent: (current) => current },
    );
    expect(runner.toolResults[2]?.result).toMatchObject({
      ok: false,
      code: 'EXECUTION_ERROR',
    });
    const botAfterTimeoutAbort = await repository.findBotByIdForUser(
      defaultBot.id,
      user.id,
    );
    expect(botAfterTimeoutAbort?.systemPrompt).toBe(defaultBot.systemPrompt);
    shortCoordinator.dispose();
    abortCoordinator.dispose();
    await leases.dropAll();
  });

  it('propagates routineMeta across multi-Bot Group relays, continueAfterApply continuations, and connector-setup continuations', async () => {
    const { client, runner, repository, botId, userId, server } = await setupEnv({
      groupResponders: (members) => members.map((m) => m.id),
    });

    // 1. Multi-Bot Group relay: second responder inherits routineMeta and is guarded
    const derived = await repository.createDerivedBot({
      userId,
      name: 'Reviewer Bot',
      systemPrompt: 'Reviewer prompt',
    });
    const group = await client.createGroup({
      name: 'Relay Group',
      memberBotIds: [botId, derived.bot.id],
    });
    const groupRoutine = await repository.createRoutine({
      userId,
      name: 'Group Sync',
      prompt: 'Coordinate and write memory',
      target: { type: 'group', id: group.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rwg-grp' },
      webhookTokenHash: 'hash-grp',
      nextRunAt: null,
      enabled: true,
    });

    // Responder 1 does no guarded writes; Responder 2 tries update_self_bot(systemPrompt)
    runner.planTurn([], 'Responder 1 done.');
    runner.planTurn([
      {
        name: 'update_self_bot',
        args: { systemPrompt: 'Relay hijack attempt' },
      },
    ]);

    await client.ws.call('routines.runNow', { routineId: groupRoutine.id });
    await waitFor(() => server.approvalCoordinator.pendingCount === 1);
    const groupPending = server.approvalCoordinator.listPendingByUser(userId)[0]!;
    expect(groupPending.category).toBe('routine_write');
    expect(groupPending.sessionId).toBe(group.id);
    expect(groupPending.machineId).toBe(`routine:${groupRoutine.id}`);
    await client.ws.call('chat.approval.resolve', {
      sessionId: groupPending.sessionId,
      runId: groupPending.runId,
      approvalId: groupPending.approvalId,
      decision: 'deny',
    });
    await waitFor(
      () =>
        runner.toolResults.length === 1 &&
        !client.getState().activeRunBySessionId[group.id],
    );
    expect(runner.toolResults[0]?.result).toMatchObject({
      ok: false,
      code: 'APPROVAL_DENIED',
    });

    // 2. continueAfterApply continuation on a Routine Thread preserves routineMeta while omitting duplicate userMessage.routineMeta
    const threadRoutine = await repository.createRoutine({
      userId,
      name: 'Auto-Continue Routine',
      prompt: 'Update description and continue',
      target: { type: 'bot', id: botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rwg-cont' },
      webhookTokenHash: 'hash-cont',
      nextRunAt: null,
      enabled: true,
    });
    // Turn 1: non-persona update with continueAfterApply: true (proceeds without approval)
    runner.planTurn([
      {
        name: 'update_self_bot',
        args: { description: 'Step 1 update', continueAfterApply: true },
      },
    ]);
    // Turn 2 (auto-continuation): tries guarded User Memory save -> MUST still prompt!
    runner.planTurn([
      {
        name: 'memory_save',
        args: { scope: 'user', content: 'From continuation turn' },
      },
    ]);

    await client.ws.call('routines.runNow', { routineId: threadRoutine.id });
    await waitFor(() => server.approvalCoordinator.pendingCount === 1);
    const contPending = server.approvalCoordinator.listPendingByUser(userId)[0]!;
    expect(contPending.category).toBe('routine_write');
    expect(contPending.machineId).toBe(`routine:${threadRoutine.id}`);
    await client.ws.call('chat.approval.resolve', {
      sessionId: contPending.sessionId,
      runId: contPending.runId,
      approvalId: contPending.approvalId,
      decision: 'deny',
    });
    await waitFor(
      () =>
        runner.toolResults.length === 3 &&
        !client.getState().activeRunBySessionId[botId],
    );
    expect(runner.toolResults[2]?.result).toMatchObject({
      ok: false,
      code: 'APPROVAL_DENIED',
    });
    // Verify transcript has only 1 routineMeta user message (continuation did NOT duplicate badge)
    const persistedMsgs = await client.loadSessionMessages(botId);
    const routineHeaderMsgs = persistedMsgs.filter(
      (m) => m.role === 'user' && m.routineMeta?.routineId === threadRoutine.id,
    );
    expect(routineHeaderMsgs).toHaveLength(1);

    // 3. Connector-setup continuation preserves routineMeta and routineModelTier recorded from Routine turn
    const connRoutine = await repository.createRoutine({
      userId,
      name: 'Connector Routine',
      prompt: 'Connect GitHub and save user memory',
      target: { type: 'bot', id: botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rwg-conn' },
      webhookTokenHash: 'hash-conn',
      modelTier: 'fast',
      nextRunAt: null,
      enabled: true,
    });
    const requestsBeforeConn = runner.requests.length;
    runner.planTurn([{ name: 'setup_connector', args: { templateId: 'github' } }]);
    runner.planTurn([
      { name: 'memory_save', args: { scope: 'user', content: 'After connector setup' } },
    ]);

    await client.ws.call('routines.runNow', { routineId: connRoutine.id });
    await waitFor(
      () =>
        client.getState().pendingConnectorSetup?.templateId === 'github' &&
        !client.getState().activeRunBySessionId[botId],
    );
    expect(runner.requests[requestsBeforeConn]?.model).toBe('claude-haiku-fast');

    // User completes inline credential save -> triggers connector-setup continuation
    await client.createConnector({
      name: 'GitHub',
      slug: 'github',
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ghp_test' },
      mountBotId: botId,
      sessionId: botId,
    });

    await waitFor(() => server.approvalCoordinator.pendingCount === 1);
    const connPending = server.approvalCoordinator.listPendingByUser(userId)[0]!;
    expect(connPending.category).toBe('routine_write');
    expect(connPending.machineId).toBe(`routine:${connRoutine.id}`);
    expect(runner.requests[requestsBeforeConn + 1]?.model).toBe('claude-haiku-fast');
    await client.ws.call('chat.approval.resolve', {
      sessionId: connPending.sessionId,
      runId: connPending.runId,
      approvalId: connPending.approvalId,
      decision: 'deny',
    });
    await waitFor(
      () =>
        runner.toolResults.length === 5 &&
        !client.getState().activeRunBySessionId[botId],
    );
    expect(runner.toolResults[4]?.result).toMatchObject({
      ok: false,
      code: 'APPROVAL_DENIED',
    });
  });

  it('suppresses silent post-turn User Memory extraction for guarded default-Bot Routine runs (and fail-closes on null) while preserving interactive, derived-Bot, and unguarded extraction', async () => {
    const stubMemory = new StubCloudMemoryProvider();
    const { client, runner, repository, botId, userId } = await setupEnv({
      memoryProvider: stubMemory,
    });

    const defaultRoutine = await repository.createRoutine({
      userId,
      name: 'Default Bot Routine',
      prompt: 'Summarize inbox',
      target: { type: 'bot', id: botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rwg-ext-1' },
      webhookTokenHash: 'hash-ext-1',
      nextRunAt: null,
      enabled: true,
    });

    // Track post-turn guard lookups deterministically instead of sleeping.
    const originalGet = repository.getRoutineWriteGuardEnabled.bind(repository);
    const pendingGuardChecks: Promise<unknown>[] = [];
    const spyGuardCheck = (impl: (id: string) => Promise<boolean | null>) => {
      repository.getRoutineWriteGuardEnabled = (id: string) => {
        const pending = impl(id);
        pendingGuardChecks.push(pending);
        return pending;
      };
    };

    // 1. Guarded (default true) default-Bot Routine -> skips extractFromTurn
    spyGuardCheck(originalGet);
    runner.planTurn([], 'Routine summary 1');
    await client.ws.call('routines.runNow', { routineId: defaultRoutine.id });
    await waitFor(
      () => runner.requests.length === 1 && !client.getState().activeRunBySessionId[botId] && pendingGuardChecks.length > 0,
    );
    await Promise.all(pendingGuardChecks.splice(0));
    await tick();
    expect(stubMemory.extractCalls).toHaveLength(0);

    // 2. Missing user row (null) -> fails closed and skips extractFromTurn
    spyGuardCheck(async () => null);
    runner.planTurn([], 'Routine summary null');
    await client.ws.call('routines.runNow', { routineId: defaultRoutine.id });
    await waitFor(
      () => runner.requests.length === 2 && !client.getState().activeRunBySessionId[botId] && pendingGuardChecks.length > 0,
    );
    await Promise.all(pendingGuardChecks.splice(0));
    await tick();
    expect(stubMemory.extractCalls).toHaveLength(0);
    repository.getRoutineWriteGuardEnabled = originalGet;

    // 3. Interactive default-Bot turn while guard enabled -> extracts User Memory normally
    runner.planTurn([], 'Interactive reply');
    await client.sendMessage(botId, 'I prefer concise responses');
    await waitFor(() => stubMemory.extractCalls.length === 1);
    expect(stubMemory.extractCalls[0]?.target.scope).toBe('user');

    // 4. Derived-Bot Routine run while guard enabled -> scope is 'bot', extracts normally
    const derived = await repository.createDerivedBot({
      userId,
      name: 'Ops Bot',
      systemPrompt: 'Ops specialist',
    });
    const derivedRoutine = await repository.createRoutine({
      userId,
      name: 'Derived Bot Routine',
      prompt: 'Check ops metrics',
      target: { type: 'bot', id: derived.bot.id },
      trigger: { kind: 'webhook', tokenPrefix: 'rwg-ext-2' },
      webhookTokenHash: 'hash-ext-2',
      nextRunAt: null,
      enabled: true,
    });
    runner.planTurn([], 'Derived bot summary');
    await client.ws.call('routines.runNow', { routineId: derivedRoutine.id });
    await waitFor(() => stubMemory.extractCalls.length === 2);
    expect(stubMemory.extractCalls[1]?.target).toMatchObject({
      scope: 'bot',
      botId: derived.bot.id,
    });

    // 5. Unguarded (false) default-Bot Routine -> extracts User Memory normally
    await client.setRoutineWriteGuard(false);
    runner.planTurn([], 'Routine summary unguarded');
    await client.ws.call('routines.runNow', { routineId: defaultRoutine.id });
    await waitFor(() => stubMemory.extractCalls.length === 3);
    expect(stubMemory.extractCalls[2]?.target.scope).toBe('user');
  });
});
