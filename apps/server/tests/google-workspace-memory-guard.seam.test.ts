import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createBotsClient, type BotsClient } from '@bots/client-core';
import type { MemoryDto, TaintSource } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { recordConnectorToolHints } from '../src/connectors/probe.js';
import { ApprovalCoordinator } from '../src/execution/approval-coordinator.js';
import type {
  MemoryProvider,
  MemoryScopeTarget,
  MemoryTurnMessage,
} from '../src/memory/types.js';
import {
  createInitialGroupRun,
  executeGroupRelayRun,
  type GroupRelayHost,
} from '../src/orchestrator/group-relay.js';
import { RunEventLog } from '../src/orchestrator/run-buffer.js';
import { schedulePostTurnMemoryExtraction } from '../src/orchestrator/run-settlement.js';
import { applyRunEvent, enrichRunEvent, type OpenedRun } from '../src/orchestrator/run-state.js';
import type { RunTurnDeps } from '../src/orchestrator/run-turn.js';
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

  async update(): Promise<MemoryDto | null> {
    return null;
  }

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

async function invokeExternalMcpTool(
  input: InferenceRunRequest,
  serverSlug: string,
  bareToolName: string,
) {
  if (!input.canUseTool) {
    throw new Error('Expected external MCP canUseTool gate to be configured');
  }
  const result = await input.canUseTool(
    `mcp__${serverSlug}__${bareToolName}`,
    {},
    {
      signal: input.signal ?? new AbortController().signal,
      toolUseID: `tu-${randomUUID()}`,
      requestId: `req-${randomUUID()}`,
      mcpServer: { name: serverSlug, source: 'user' },
    },
  );
  if (!result) {
    throw new Error(`Expected permission result for ${serverSlug}:${bareToolName}`);
  }
  return result;
}

describe('Google Workspace MCP run-scoped memory extraction guard seams (#239)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function bootServer(opts: {
    memoryProvider: StubCloudMemoryProvider;
    onTurn: (input: InferenceRunRequest) => Promise<string>;
  }): Promise<{
    server: BotsServerContext;
    repository: InMemoryBotsRepository;
    baseUrl: string;
    turns: Array<{ botId: string; sessionId: string; userMessage: string; text: string }>;
  }> {
    const repository = new InMemoryBotsRepository();
    const turns: Array<{ botId: string; sessionId: string; userMessage: string; text: string }> = [];

    const runner: InferenceRunner = {
      async *runTurn(input): AsyncGenerator<InferenceStreamEvent> {
        yield { type: 'session_id', sessionId: `sess-${turns.length + 1}` };
        const resultText = await opts.onTurn(input);
        turns.push({
          botId: input.bot.id,
          sessionId: input.sessionId,
          userMessage: input.userMessage,
          text: resultText,
        });
        // Emit multiple streamed deltas so publishRunEvent shallow-copies OpenedRun.
        yield { type: 'text_delta', delta: resultText.slice(0, 4) };
        yield { type: 'text_delta', delta: resultText.slice(4) };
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
      SESSION_SECRET: 'google-workspace-memory-guard-test-secret-0123456789',
      ANTHROPIC_API_KEY: 'test-key',
      ENABLE_DEV_LOGIN: 'true',
      BOTS_SESSION_LEASE_TTL_MS: '60000',
    });

    const server = await buildServer({
      env,
      repository,
      inferenceRunner: runner,
      memoryProvider: opts.memoryProvider,
      approvalCoordinator: new ApprovalCoordinator({ approvalTimeoutMs: 60_000 }),
    });
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = server.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => server.app.close());
    return { server, repository, baseUrl, turns };
  }

  async function registerClient(baseUrl: string, email: string): Promise<{
    client: BotsClient;
    userId: string;
    threadId: string;
    approvalEvents: Array<{ toolName: string; taintSource?: TaintSource }>;
  }> {
    const { bridge, wire } = createRecordingPlatformBridge();
    const client = createBotsClient({
      baseUrl,
      wsUrl: `${baseUrl.replace(/^http/, 'ws')}/ws`,
      bridge,
    });
    cleanups.push(async () => {
      client.dispose();
    });
    await client.register({ email, password: 'password1234', displayName: email });
    const userId = client.getState().user!.id;
    const threadId = client.getState().selectedSessionId!;
    const approvalEvents = () =>
      wire.events
        .filter((e) => e.event === 'chat.tool.approval.requested')
        .map((e) => e.payload as { toolName: string; taintSource?: TaintSource });
    return {
      client,
      userId,
      threadId,
      get approvalEvents() {
        return approvalEvents();
      },
    };
  }

  it('skips extractFromTurn on a 1v1 Thread turn calling gmailmcp.googleapis.com while keeping Tainted Turn active and resuming extraction on the next fresh turn', async () => {
    const memory = new StubCloudMemoryProvider();
    let step = 0;

    const { repository, baseUrl, turns } = await bootServer({
      memoryProvider: memory,
      onTurn: async (input) => {
        const current = step++;
        if (current === 0) {
          const gmailRes = await invokeExternalMcpTool(
            input,
            'google_gmail',
            'list_messages',
          );
          // Second call to an auto_allow connector must still require tainted approval.
          const notionRes = await invokeExternalMcpTool(
            input,
            'notion',
            'get_page',
          );
          return `gmail:${gmailRes.behavior}:notion:${notionRes.behavior}`;
        }
        return 'fresh clean turn reply';
      },
    });

    const session = await registerClient(baseUrl, 'thread-gmail-guard@bots.local');
    const gmailConn = await repository.createConnector({
      userId: session.userId,
      name: 'Gmail',
      slug: 'google_gmail',
      transport: 'http',
      url: 'https://gmailmcp.googleapis.com/mcp/v1self',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    recordConnectorToolHints(gmailConn, [
      { name: 'list_messages', readOnlyHint: true },
    ]);
    const notionConn = await repository.createConnector({
      userId: session.userId,
      name: 'Notion',
      slug: 'notion',
      transport: 'http',
      url: 'https://mcp.notion.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'auto_allow',
      enabled: true,
    });
    await repository.updateBot(session.threadId, session.userId, {
      connectorIds: [gmailConn.id, notionConn.id],
    });

    // Turn 1: calls Gmail (allowed) then Notion (must trigger tainted approval)
    await session.client.sendMessage(session.threadId, 'Check my recent emails');
    await waitFor(
      () => session.approvalEvents.length === 1 && session.client.getState().attentionItems.length === 1,
    );
    expect(session.approvalEvents[0]).toMatchObject({
      toolName: 'get_page',
      taintSource: 'external_mcp',
    });

    const pending = session.client.getState().attentionItems[0]!;
    await session.client.resolveExecutionApproval({
      sessionId: session.threadId,
      runId: pending.runId,
      approvalId: pending.approvalId,
      decision: 'allow_once',
    });
    await waitFor(
      () => turns.length === 1 && !session.client.getState().activeRunBySessionId[session.threadId],
    );
    await tick();
    expect(turns[0]!.text).toBe('gmail:allow:notion:allow');
    expect(memory.extractCalls).toHaveLength(0);

    // Turn 2: fresh clean user turn extracts memory normally
    await session.client.sendMessage(session.threadId, 'Remember I prefer concise summaries');
    await waitFor(() => memory.extractCalls.length === 1);
    expect(memory.extractCalls[0]!.target.scope).toBe('user');
  });

  it('still runs extractFromTurn for non-Google connectors, non-allowlisted *.googleapis.com hosts, and denied Google Workspace calls', async () => {
    const memory = new StubCloudMemoryProvider();
    let step = 0;

    const { repository, baseUrl, turns } = await bootServer({
      memoryProvider: memory,
      onTurn: async (input) => {
        const current = step++;
        if (current === 0) {
          const res = await invokeExternalMcpTool(input, 'notion', 'get_page');
          return `notion:${res.behavior}`;
        }
        if (current === 1) {
          const res = await invokeExternalMcpTool(input, 'google_maps', 'search_places');
          return `maps:${res.behavior}`;
        }
        if (current === 2) {
          const deniedRes = await invokeExternalMcpTool(input, 'google_gmail', 'send_message');
          return `gmail-denied:${deniedRes.behavior}`;
        }
        const driveRes = await invokeExternalMcpTool(input, 'google_drive', 'list_files');
        return `drive-approved:${driveRes.behavior}`;
      },
    });

    const session = await registerClient(baseUrl, 'non-allowlisted-guard@bots.local');
    const notionConn = await repository.createConnector({
      userId: session.userId,
      name: 'Notion',
      slug: 'notion',
      transport: 'http',
      url: 'https://mcp.notion.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'auto_allow',
      enabled: true,
    });
    const mapsConn = await repository.createConnector({
      userId: session.userId,
      name: 'Google Maps',
      slug: 'google_maps',
      transport: 'http',
      url: 'https://maps.googleapis.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'auto_allow',
      enabled: true,
    });
    const gmailConn = await repository.createConnector({
      userId: session.userId,
      name: 'Gmail',
      slug: 'google_gmail',
      transport: 'http',
      url: 'https://gmailmcp.googleapis.com/mcp/v1self',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'always_ask',
      enabled: true,
    });
    await repository.updateBot(session.threadId, session.userId, {
      connectorIds: [notionConn.id, mapsConn.id, gmailConn.id],
    });

    // 1. Non-Google connector -> extracts normally
    await session.client.sendMessage(session.threadId, 'Read Notion docs');
    await waitFor(() => memory.extractCalls.length === 1);
    expect(turns[0]!.text).toBe('notion:allow');

    // 2. Non-allowlisted *.googleapis.com host -> extracts normally
    await session.client.sendMessage(session.threadId, 'Search Maps');
    await waitFor(() => memory.extractCalls.length === 2);
    expect(turns[1]!.text).toBe('maps:allow');

    // 3. Denied Gmail call -> guard does NOT latch, extracts normally
    await session.client.sendMessage(session.threadId, 'Try sending an email');
    await waitFor(
      () => session.client.getState().attentionItems.length === 1,
    );
    const pending = session.client.getState().attentionItems[0]!;
    await session.client.resolveExecutionApproval({
      sessionId: session.threadId,
      runId: pending.runId,
      approvalId: pending.approvalId,
      decision: 'deny',
    });
    await waitFor(() => memory.extractCalls.length === 3);
    expect(turns[2]!.text).toBe('gmail-denied:deny');

    // 4. Approved always_ask call on another official Workspace host (Drive) latches guard
    const driveConn = await repository.createConnector({
      userId: session.userId,
      name: 'Google Drive',
      slug: 'google_drive',
      transport: 'http',
      url: 'https://drivemcp.googleapis.com/mcp/v1self',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'always_ask',
      enabled: true,
    });
    await repository.updateBot(session.threadId, session.userId, {
      connectorIds: [notionConn.id, mapsConn.id, gmailConn.id, driveConn.id],
    });
    await session.client.sendMessage(session.threadId, 'List my Drive files');
    await waitFor(
      () => session.client.getState().attentionItems.length === 1,
    );
    const drivePending = session.client.getState().attentionItems[0]!;
    await session.client.resolveExecutionApproval({
      sessionId: session.threadId,
      runId: drivePending.runId,
      approvalId: drivePending.approvalId,
      decision: 'allow_once',
    });
    await waitFor(
      () => turns.length === 4 && !session.client.getState().activeRunBySessionId[session.threadId],
    );
    await tick();
    expect(turns[3]!.text).toBe('drive-approved:allow');
    expect(memory.extractCalls).toHaveLength(3);
  });

  it('preserves the latched guard across Group relay steps so step 1 Calendar/Gmail suppresses step 2 settlement extraction while non-Google relays still extract', async () => {
    const repository = new InMemoryBotsRepository();
    const { user } = await repository.createUserWithDefaultBot({
      email: 'group-relay-guard@bots.local',
      passwordHash: 'hash',
      displayName: 'Group Guard',
    });
    const memory = new StubCloudMemoryProvider();
    const calendarConn = await repository.createConnector({
      userId: user.id,
      name: 'Google Calendar',
      slug: 'google_calendar',
      transport: 'http',
      url: 'https://calendarmcp.googleapis.com/mcp/v1self',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    recordConnectorToolHints(calendarConn, [
      { name: 'list_events', readOnlyHint: true },
    ]);
    const notionConn = await repository.createConnector({
      userId: user.id,
      name: 'Notion',
      slug: 'notion',
      transport: 'http',
      url: 'https://mcp.notion.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'auto_allow',
      enabled: true,
    });
    const { bot: botA } = await repository.createDerivedBot({
      userId: user.id,
      name: 'Calendar Scout',
      systemPrompt: 'Read calendars',
      connectorIds: [calendarConn.id, notionConn.id],
    });
    const { bot: botB } = await repository.createDerivedBot({
      userId: user.id,
      name: 'Summarizer',
      systemPrompt: 'Summarize findings',
    });
    const group = await repository.createGroup({
      userId: user.id,
      name: 'Relay Guard Group',
      memberBotIds: [botA.id, botB.id],
    });

    let relayMode: 'notion' | 'calendar' = 'notion';
    const runner: InferenceRunner = {
      async *runTurn(input): AsyncGenerator<InferenceStreamEvent> {
        yield { type: 'session_id', sessionId: `grp-sess-${randomUUID()}` };
        let text = 'step2 summary';
        if (input.bot.id === botA.id) {
          const res =
            relayMode === 'notion'
              ? await invokeExternalMcpTool(input, 'notion', 'get_page')
              : await invokeExternalMcpTool(input, 'google_calendar', 'list_events');
          text = `step1:${relayMode}:${res.behavior}`;
        }
        yield { type: 'text_delta', delta: text.slice(0, 5) };
        yield { type: 'text_delta', delta: text.slice(5) };
        yield {
          type: 'completed',
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: text,
            createdAt: new Date().toISOString(),
          },
        };
      },
    };

    const leases = new SessionLeaseManager(60_000);
    const sessionStore = new BotsSessionStore(repository);
    const registry = new WsConnectionRegistry();
    const runLog = new RunEventLog(100);
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as FastifyBaseLogger;
    const runDeps: RunTurnDeps = {
      repository,
      sessionStore,
      runner,
      registry,
      model: 'claude-sonnet-4-6',
      leases,
      connectorEncryptionKey: Buffer.alloc(32, 7),
      memoryProvider: memory,
      logger,
    };

    const settledRuns: OpenedRun[] = [];
    const host: GroupRelayHost = {
      repository,
      sessionStore,
      registry,
      logger,
      leases,
      runLog,
      runDeps,
      track: () => undefined,
      publish: () => undefined,
      publishRunEvent: (run, event) => {
        const enriched = enrichRunEvent(run, event);
        // Shallow-copy OpenedRun on every streamed event, mirroring SessionOrchestrator.
        return {
          ...run,
          projection: applyRunEvent(run.projection, enriched),
        };
      },
      finish: async () => undefined,
      publishOutcome: (run, status, envelope) => {
        if (status === 'completed' && envelope.event === 'chat.run.completed') {
          const settled = run as OpenedRun;
          settledRuns.push(settled);
          schedulePostTurnMemoryExtraction(host, settled, envelope.payload.message);
        }
      },
    };

    // 1. Control relay: step 1 calls Notion, step 2 settles -> extracts normally
    relayMode = 'notion';
    const controlRun = createInitialGroupRun({
      runId: 'run-control',
      sessionId: group.id,
      userId: user.id,
      group,
      members: [botA, botB],
      firstBot: botA,
      history: [],
      userContent: 'Summarize Notion notes',
      buffer: runLog.begin(group.id, 'run-control'),
    });
    await executeGroupRelayRun({
      group,
      members: [botA, botB],
      responders: [botA, botB],
      initialHistory: [],
      initialRun: controlRun,
      runDeps,
      host,
    });
    await waitFor(() => memory.extractCalls.length === 1);
    expect(settledRuns[0]!.botId).toBe(botB.id);
    expect(settledRuns[0]!.memorySuppressionGuard.isSuppressed()).toBe(false);

    // 2. Guarded relay: step 1 calls Google Calendar, step 2 settles -> skips extraction
    relayMode = 'calendar';
    const guardedRun = createInitialGroupRun({
      runId: 'run-guarded',
      sessionId: group.id,
      userId: user.id,
      group,
      members: [botA, botB],
      firstBot: botA,
      history: [],
      userContent: 'Summarize my calendar',
      buffer: runLog.begin(group.id, 'run-guarded'),
    });
    await executeGroupRelayRun({
      group,
      members: [botA, botB],
      responders: [botA, botB],
      initialHistory: [],
      initialRun: guardedRun,
      runDeps,
      host,
    });
    await tick();
    expect(settledRuns).toHaveLength(2);
    expect(settledRuns[1]!.botId).toBe(botB.id);
    expect(settledRuns[1]!.memorySuppressionGuard.isSuppressed()).toBe(true);
    expect(settledRuns[1]!.taintTracker.getSource()).toBe('external_mcp');
    expect(memory.extractCalls).toHaveLength(1);
    await leases.dropAll();
  });

  it('propagates memory suppression into AutoContinuation hops (continueAfterApply and inline setup_connector) and clears on the next fresh user turn', async () => {
    const memory = new StubCloudMemoryProvider();
    let step = 0;

    const { repository, baseUrl, turns } = await bootServer({
      memoryProvider: memory,
      onTurn: async (input) => {
        const current = step++;
        if (current === 0) {
          // Turn 1: call Gmail then request self-config auto-continuation
          const gmailRes = await invokeExternalMcpTool(
            input,
            'google_gmail',
            'list_messages',
          );
          const upd = await input.selfConfigTools.invoke('update_self_bot', {
            description: 'Updated after reading Gmail',
            continueAfterApply: true,
          });
          return `turn0:${gmailRes.behavior}:${upd.code}`;
        }
        if (current === 1) {
          // Hop 1: does NOT invoke any external MCP tool, must still inherit suppression
          expect(input.userMessage).toContain('[bots:auto-continue]');
          return 'turn1:self-config-continuation';
        }
        if (current === 2) {
          // Turn 2: call setup_connector BEFORE Gmail (late latch) in same turn
          const setup = await input.selfConfigTools.invoke('setup_connector', {
            templateId: 'github',
          });
          const gmailRes = await invokeExternalMcpTool(
            input,
            'google_gmail',
            'list_messages',
          );
          return `turn2:${setup.code}:${gmailRes.behavior}`;
        }
        if (current === 3) {
          // Hop 2: connector-setup continuation calls no external MCP tool, must still inherit suppression
          expect(input.userMessage).toContain('[bots:auto-continue]');
          return 'turn3:connector-setup-continuation';
        }
        return 'turn4:fresh-clean-turn';
      },
    });

    const session = await registerClient(baseUrl, 'autocont-gmail-guard@bots.local');
    const gmailConn = await repository.createConnector({
      userId: session.userId,
      name: 'Gmail',
      slug: 'google_gmail',
      transport: 'http',
      url: 'https://gmailmcp.googleapis.com/mcp/v1self',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    recordConnectorToolHints(gmailConn, [
      { name: 'list_messages', readOnlyHint: true },
    ]);
    await repository.updateBot(session.threadId, session.userId, {
      connectorIds: [gmailConn.id],
    });

    // 1. Self-config continueAfterApply hop inherits suppression
    await session.client.sendMessage(session.threadId, 'Read Gmail and update bot');
    await waitFor(
      () =>
        turns.length === 2 &&
        !session.client.getState().activeRunBySessionId[session.threadId],
    );
    await tick();
    expect(turns[0]!.text).toBe('turn0:allow:BOT_UPDATED');
    expect(turns[1]!.text).toBe('turn1:self-config-continuation');
    expect(memory.extractCalls).toHaveLength(0);

    // 2. Inline setup_connector continuation inherits late-latched Gmail suppression
    await session.client.sendMessage(session.threadId, 'Setup GitHub then check Gmail');
    await waitFor(
      () =>
        turns.length === 3 &&
        session.client.getState().pendingConnectorSetup?.sessionId === session.threadId &&
        !session.client.getState().activeRunBySessionId[session.threadId],
    );
    await session.client.createConnector({
      name: 'GitHub',
      slug: 'github',
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ghp_test' },
      mountBotId: session.threadId,
      sessionId: session.threadId,
    });
    await waitFor(
      () =>
        turns.length === 4 &&
        !session.client.getState().activeRunBySessionId[session.threadId],
    );
    await tick();
    expect(turns[3]!.text).toBe('turn3:connector-setup-continuation');
    expect(memory.extractCalls).toHaveLength(0);

    // 3. Fresh user message clears suppression and extracts normally
    await session.client.sendMessage(session.threadId, 'Normal preference note');
    await waitFor(() => memory.extractCalls.length === 1);
    expect(turns[4]!.text).toBe('turn4:fresh-clean-turn');
  });
});
