import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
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

class ContinuationProgrammableRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];
  private readonly queue: Array<{
    calls: PlannedToolCall[];
    reply?: string;
    gate?: Promise<void>;
    onStarted?: () => void;
    inspectTargetAfterTools?: (req: InferenceRunRequest) => Promise<void>;
  }> = [];

  planTurn(
    calls: PlannedToolCall[],
    reply?: string,
    opts?: {
      gate?: Promise<void>;
      onStarted?: () => void;
      inspectTargetAfterTools?: (req: InferenceRunRequest) => Promise<void>;
    },
  ): void {
    this.queue.push({ calls, reply, ...opts });
  }

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const plan = this.queue.shift() ?? { calls: [] };

    const sessionId = request.resumeSessionId ?? `sdk-sess-${randomUUID()}`;
    const projectKey = request.claudeConfigDir.replace(/[^a-zA-Z0-9_-]/g, '-');
    yield { type: 'session_id', sessionId };
    plan.onStarted?.();
    if (plan.gate) {
      await plan.gate;
    }

    const resultsSummary: string[] = [];
    for (const call of plan.calls) {
      const toolCallId = `tool-${randomUUID()}`;
      yield {
        type: 'tool_started',
        toolCallId,
        name: call.name,
        summary: call.name,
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
    if (plan.inspectTargetAfterTools) {
      await plan.inspectTargetAfterTools(request);
    }

    const replyText =
      plan.reply ??
      (resultsSummary.length > 0
        ? `Done [${resultsSummary.join(', ')}]`
        : `Continued with target=${request.bot.targetPreference}, exec=${request.bot.executionEnabled}, connectors=${(request.bot.connectorIds ?? []).length}`);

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

describe('Primary Seam: Bounded Auto-Continuation (Self-Config & Inline Setup)', () => {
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

  async function setupEnv(connectorOAuthFetchFn?: FetchLike) {
    const env = parseServerEnv({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-secret-value-at-least-16',
      BOTS_SESSION_LEASE_TTL_MS: '60000',
    });
    const repository = new InMemoryBotsRepository();
    const runner = new ContinuationProgrammableRunner();
    serverCtx = await buildServer({
      env,
      repository,
      inferenceRunner: runner,
      connectorOAuthFetchFn,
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
      email: `cont-${randomUUID()}@bots.local`,
      password: 'password123',
      displayName: 'Continuation Tester',
    });
    return {
      client,
      runner,
      repository,
      botId: client.getState().selectedSessionId!,
      userId: client.getState().user!.id,
    };
  }

  it('auto-continues once when update_self_bot signals continueAfterApply, enforces 1-turn cap, and does not auto-continue without signal', async () => {
    const { client, runner, botId } = await setupEnv();

    // 1. Without continueAfterApply, even a "and then do X" user message does NOT auto-continue
    runner.planTurn([
      {
        name: 'update_self_bot',
        args: { executionEnabled: false },
      },
    ]);
    await client.sendMessage(
      botId,
      'Disable execution and then immediately check my files',
    );
    await waitFor(
      () =>
        runner.requests.length === 1 &&
        !client.getState().activeRunBySessionId[botId],
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(runner.requests).toHaveLength(1);

    // 2. With continueAfterApply: true, server starts 1 continuation turn with updated config
    //    AND caps at 1 even if the continuation turn also signals continueAfterApply: true
    runner.planTurn(
      [
        {
          name: 'update_self_bot',
          args: {
            executionEnabled: true,
            preferredMachineId: 'machine-studio',
            continueAfterApply: true,
          },
        },
      ],
      'Enabled execution on machine-studio, continuing now.',
    );
    runner.planTurn(
      [
        {
          name: 'update_self_bot',
          args: {
            description: 'Updated during continuation',
            continueAfterApply: true,
          },
        },
      ],
      'Continuation reply executed with new capabilities.',
    );

    await client.sendMessage(
      botId,
      'Enable execution on Studio and list my workspace',
    );
    await waitFor(
      () =>
        runner.requests.length === 3 &&
        !client.getState().activeRunBySessionId[botId],
    );
    // Wait briefly to confirm cap prevents a 4th turn
    await new Promise((r) => setTimeout(r, 100));
    expect(runner.requests).toHaveLength(3);

    // The continuation turn (index 2) must see newly persisted bot config & resumed SDK session
    const turnBefore = runner.requests[1]!;
    const contTurn = runner.requests[2]!;
    expect(turnBefore.bot.executionEnabled).toBe(false);
    expect(contTurn.bot.executionEnabled).toBe(true);
    expect(contTurn.bot.preferredMachineId).toBe('machine-studio');
    expect(contTurn.resumeSessionId).toBeTruthy();

    // Transcript reload must not surface synthetic internal continuation prompt as a user bubble
    const persisted = await client.loadSessionMessages(botId);
    const userMessages = persisted.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(2);
    const assistantMessages = persisted.filter((m) => m.role === 'assistant');
    expect(assistantMessages.at(-1)?.content).toContain(
      'Continuation reply executed with new capabilities.',
    );

    // 3. Immediate setup_connector (no-auth context7) with continueAfterApply: true
    //    auto-continues once with the newly mounted connector in bot.connectorIds
    runner.planTurn(
      [
        {
          name: 'setup_connector',
          args: { templateId: 'context7', continueAfterApply: true },
        },
      ],
      'Mounted Context7, continuing.',
    );
    runner.planTurn([], 'Looked up docs via Context7.');

    await client.sendMessage(botId, 'Connect Context7 and look up Vue docs');
    await waitFor(
      () =>
        runner.requests.length === 5 &&
        !client.getState().activeRunBySessionId[botId],
    );
    const afterMountReq = runner.requests[4]!;
    expect(afterMountReq.bot.connectorIds?.length ?? 0).toBe(1);
  });

  it('yields auto-continuation to a user-queued pending message and never drifts Execution Target mid-turn', async () => {
    const { client, runner, botId } = await setupEnv();

    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });
    let turn1Started = false;
    let midTurnActiveTargetKind: string | undefined;

    runner.planTurn(
      [
        {
          name: 'update_self_bot',
          args: {
            targetPreference: 'prefer_desktop',
            continueAfterApply: true,
          },
        },
      ],
      'Switched to prefer_desktop.',
      {
        gate: turn1Gate,
        onStarted: () => {
          turn1Started = true;
        },
        inspectTargetAfterTools: async (req) => {
          const snapshot = await req.computerTools.invoke('list_machines', {});
          const data = snapshot.data as {
            activeTarget?: { kind?: string };
          };
          midTurnActiveTargetKind = data?.activeTarget?.kind;
        },
      },
    );
    runner.planTurn([], 'Handled queued user message.');

    await client.sendMessage(botId, 'Switch to desktop and run ls');
    await waitFor(() => turn1Started);

    // Queue a pending user message while turn 1 is still active
    await client.sendMessage(botId, 'Actually, never mind — check status instead');
    expect(serverCtx!.orchestrator.hasPendingMessage(botId)).toBe(true);

    releaseTurn1();
    await waitFor(
      () =>
        runner.requests.length === 2 &&
        !client.getState().activeRunBySessionId[botId] &&
        !serverCtx!.orchestrator.hasPendingMessage(botId),
    );
    await new Promise((r) => setTimeout(r, 100));

    // Only 2 runs total: turn 1 + queued user message (auto-continuation yielded!)
    expect(runner.requests).toHaveLength(2);
    expect(runner.requests[1]!.userMessage).toBe(
      'Actually, never mind — check status instead',
    );
    // Mid-turn target in turn 1 stayed locked to cloud_sandbox (no mid-turn drift),
    // while turn 2 picked up the persisted targetPreference='prefer_desktop'
    expect(midTurnActiveTargetKind).toBe('cloud_sandbox');
    expect(runner.requests[1]!.bot.targetPreference).toBe('prefer_desktop');
  });

  it('auto-continues once on idle Thread after inline OAuth callback, skips when superseded, and auto-continues on originating Group after inline credential save', async () => {
    const createMockOAuthFetch = (baseUrl: string): FetchLike => async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const parsed = new URL(url);
      if (parsed.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return new Response(
          JSON.stringify({
            resource: `${baseUrl}/mcp`,
            authorization_servers: [baseUrl],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (parsed.pathname === '/.well-known/oauth-authorization-server') {
        return new Response(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/oauth/authorize`,
            token_endpoint: `${baseUrl}/oauth/token`,
            registration_endpoint: `${baseUrl}/oauth/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (parsed.pathname === '/oauth/register') {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        return new Response(
          JSON.stringify({
            client_id: 'dyn_client_1',
            client_name: body.client_name ?? 'Bots',
            redirect_uris: body.redirect_uris ?? [],
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (parsed.pathname === '/oauth/token') {
        return new Response(
          JSON.stringify({
            access_token: 'access_tok_1',
            refresh_token: 'refresh_tok_1',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const { client, runner, botId } = await setupEnv(
      createMockOAuthFetch('https://mcp.oauth.example'),
    );

    // 1. Thread inline OAuth completion triggers 1 continuation turn
    runner.planTurn(
      [{ name: 'setup_connector', args: { templateId: 'notion' } }],
      'Please authorize Notion.',
    );
    runner.planTurn(
      [
        {
          name: 'update_self_bot',
          args: { description: 'Cap check', continueAfterApply: true },
        },
      ],
      'Resumed after Notion OAuth!',
    );

    await client.sendMessage(botId, 'Connect Notion and search my notes');
    await waitFor(
      () =>
        client.getState().pendingConnectorSetup?.templateId === 'notion' &&
        !client.getState().activeRunBySessionId[botId],
    );
    const setupPayload = client.getState().pendingConnectorSetup!;
    expect(setupPayload.sessionId).toBe(botId);

    const started = await client.startConnectorOAuth({
      name: 'Notion',
      slug: 'notion',
      transport: 'http',
      url: 'https://mcp.oauth.example/mcp',
      mountBotId: botId,
      sessionId: botId,
    });

    const cbRes = await serverCtx!.app.inject({
      method: 'GET',
      url: `/api/connectors/oauth/callback?state=${encodeURIComponent(started.state)}&code=auth_code_1`,
    });
    expect(cbRes.statusCode).toBe(200);

    await waitFor(
      () =>
        runner.requests.length === 2 &&
        !client.getState().activeRunBySessionId[botId],
    );
    await new Promise((r) => setTimeout(r, 100));
    // Strictly capped at 1 continuation turn (total 2 requests)
    expect(runner.requests).toHaveLength(2);
    expect(runner.requests[1]!.bot.connectorIds).toContain(started.connector.id);

    // 2. Supersession: if user sends a newer message before OAuth completes, NO continuation runs
    runner.planTurn(
      [{ name: 'setup_connector', args: { templateId: 'sentry' } }],
      'Please authorize Sentry.',
    );
    runner.planTurn([], 'Answered newer user message.');

    await client.sendMessage(botId, 'Connect Sentry');
    await waitFor(
      () =>
        runner.requests.length === 3 &&
        !client.getState().activeRunBySessionId[botId],
    );

    const startedSentry = await client.startConnectorOAuth({
      name: 'Sentry',
      slug: 'sentry',
      transport: 'http',
      url: 'https://mcp.oauth.example/mcp',
      mountBotId: botId,
      sessionId: botId,
    });

    // User sends a newer message that supersedes the setup
    await client.sendMessage(botId, 'Never mind, tell me a joke');
    await waitFor(
      () =>
        runner.requests.length === 4 &&
        !client.getState().activeRunBySessionId[botId],
    );

    const cbSentry = await serverCtx!.app.inject({
      method: 'GET',
      url: `/api/connectors/oauth/callback?state=${encodeURIComponent(startedSentry.state)}&code=auth_code_2`,
    });
    expect(cbSentry.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 120));
    expect(runner.requests).toHaveLength(4);

    // 3. Inline credential save on an idle Group triggers 1 continuation turn on the Group
    const group = await client.createGroup({
      name: 'Ops Group',
      memberBotIds: [botId],
    });
    runner.planTurn(
      [{ name: 'setup_connector', args: { templateId: 'github' } }],
      'Please enter GitHub token.',
    );
    runner.planTurn([], 'Checked GitHub issues in Ops Group.');

    await client.sendMessage(group.id, 'Connect GitHub and list issues');
    await waitFor(
      () =>
        runner.requests.length === 5 &&
        client.getState().pendingConnectorSetup?.sessionId === group.id &&
        !client.getState().activeRunBySessionId[group.id],
    );

    const createdGithub = await client.createConnector({
      name: 'GitHub',
      slug: 'github',
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ghp_secret' },
      mountBotId: botId,
      sessionId: group.id,
    });

    await waitFor(
      () =>
        runner.requests.length === 6 &&
        !client.getState().activeRunBySessionId[group.id],
    );
    expect(runner.requests[5]!.sessionId).toBe(group.id);
    expect(runner.requests[5]!.bot.connectorIds).toContain(createdGithub.id);
  });
});
