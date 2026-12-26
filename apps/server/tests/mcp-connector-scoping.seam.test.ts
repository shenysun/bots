import { createServer, type Server as HttpServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveConnectorEncryptionKey,
  encryptConnectorSecretJson,
} from '../src/connectors/crypto.js';
import { ConnectorOAuthService } from '../src/connectors/oauth-service.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import type { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';
import {
  handleBotsSetConnectors,
  handleConnectorsDelete,
  handleConnectorsOAuthRevoke,
  handleConnectorsOAuthStart,
  handleConnectorsTest,
  handleConnectorsUpdate,
  type ConnectorHandlerContext,
} from '../src/ws/connector-handlers.js';

const openServers: HttpServer[] = [];

async function startSseMcpServer(): Promise<string> {
  const transports = new Map<string, SSEServerTransport>();
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', res);
      transports.set(transport.sessionId, transport);
      res.on('close', () => transports.delete(transport.sessionId));
      const mcp = new McpServer({ name: 'test-sse-mcp', version: '0.1.0' });
      mcp.registerTool(
        'list_items',
        { description: 'List items', annotations: { readOnlyHint: true } },
        async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      );
      await mcp.connect(transport);
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/messages') {
      const sessionId = reqUrl.searchParams.get('sessionId') ?? '';
      const transport = transports.get(sessionId);
      if (!transport) {
        res.writeHead(404).end('Unknown session');
        return;
      }
      await transport.handlePostMessage(req, res);
      return;
    }
    res.writeHead(405, { Allow: 'GET' }).end('Method Not Allowed');
  });
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  return `http://127.0.0.1:${addr.port}/sse`;
}

function createMockOAuthDiscoveryFetch(baseUrl: string): FetchLike {
  return async (input) => {
    const parsed = new URL(typeof input === 'string' ? input : input.toString());
    if (parsed.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return new Response(
        JSON.stringify({
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
          scopes_supported: ['read'],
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
          revocation_endpoint: `${baseUrl}/oauth/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (parsed.pathname === '/oauth/register') {
      return new Response(
        JSON.stringify({
          client_id: 'dyn_client_1',
          client_name: 'Bots',
          redirect_uris: ['http://127.0.0.1:3000/api/connectors/oauth/callback'],
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    if (parsed.pathname === '/oauth/revoke') {
      return new Response('', { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

function createRecordingRegistry() {
  const events: Array<{ userId: string; event: string; payload: unknown }> = [];
  const registry = {
    broadcastToUser: (userId: string, event: string, payload: unknown) => {
      events.push({ userId, event, payload });
      return 1;
    },
  } as unknown as WsConnectionRegistry;
  return { registry, events };
}

function makeWsCtx(options: {
  userId: string;
  repository: InMemoryBotsRepository;
  registry: WsConnectionRegistry;
  rawParams: unknown;
  orchestrator?: SessionOrchestrator;
  connectorEncryptionKey?: Buffer;
  connectorOAuthService?: ConnectorHandlerContext['connectorOAuthService'];
  allowInsecureLocalhost?: boolean;
}) {
  const okReplies: unknown[] = [];
  const errorReplies: Array<{ code: string; message: string }> = [];
  const ctx: ConnectorHandlerContext = {
    conn: { userId: options.userId } as ConnectorHandlerContext['conn'],
    repository: options.repository,
    registry: options.registry,
    orchestrator: options.orchestrator,
    connectorEncryptionKey: options.connectorEncryptionKey,
    connectorOAuthService: options.connectorOAuthService,
    allowInsecureLocalhost: options.allowInsecureLocalhost,
    reply: {
      ok: (data) => {
        okReplies.push(data);
      },
      error: (code, message) => {
        errorReplies.push({ code, message });
      },
      params: (schema) => {
        const res = schema.safeParse(options.rawParams);
        return res.success ? res.data : null;
      },
    },
  };
  return { ctx, okReplies, errorReplies };
}

describe('MCP Connector Scoping Seam (#176)', () => {
  it('list_connectors returns accurate mountedBotIds across active Bots and excludes soft-deleted Bots', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'list-connectors@bots.local',
      passwordHash: 'hash',
      displayName: 'List User',
    });
    const { bot: opsBot } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Ops Bot',
      systemPrompt: 'Operate systems.',
    });
    const { bot: retiredBot } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Retired Bot',
      systemPrompt: 'Will be deleted.',
    });

    const github = await repo.createConnector({
      userId: user.id,
      name: 'GitHub',
      slug: 'github',
      transport: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const sentry = await repo.createConnector({
      userId: user.id,
      name: 'Sentry',
      slug: 'sentry',
      transport: 'http',
      url: 'https://mcp.sentry.dev/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'always_ask',
      enabled: true,
    });
    const unused = await repo.createConnector({
      userId: user.id,
      name: 'Linear',
      slug: 'linear',
      transport: 'sse',
      url: 'https://mcp.linear.app/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'auto_allow',
      enabled: false,
    });

    await repo.setBotConnectors(defaultBot.id, user.id, [github.id]);
    await repo.setBotConnectors(opsBot.id, user.id, [github.id, sentry.id]);
    await repo.setBotConnectors(retiredBot.id, user.id, [github.id, sentry.id]);
    await repo.deleteBot(retiredBot.id, user.id);

    const { registry } = createRecordingRegistry();
    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository: repo,
      registry,
    });

    const listed = await dispatcher.invoke('list_connectors', {});
    expect(listed.ok).toBe(true);
    expect(listed.code).toBe('CONNECTORS_LISTED');

    const connectors = (
      listed.data as {
        connectors: Array<{
          id: string;
          slug: string;
          mountedOnCurrentBot: boolean;
          mountedBotIds: string[];
        }>;
      }
    ).connectors;

    const bySlug = new Map(connectors.map((c) => [c.slug, c]));
    expect(bySlug.get('github')).toMatchObject({
      id: github.id,
      mountedOnCurrentBot: true,
    });
    expect(bySlug.get('github')?.mountedBotIds).toEqual(
      expect.arrayContaining([defaultBot.id, opsBot.id]),
    );
    expect(bySlug.get('github')?.mountedBotIds).toHaveLength(2);
    expect(bySlug.get('github')?.mountedBotIds).not.toContain(retiredBot.id);

    expect(bySlug.get('sentry')).toMatchObject({
      id: sentry.id,
      mountedOnCurrentBot: false,
      mountedBotIds: [opsBot.id],
    });
    expect(bySlug.get('linear')).toMatchObject({
      id: unused.id,
      mountedOnCurrentBot: false,
      mountedBotIds: [],
    });
  });

  it('enforces strict NOT_FOUND / CONNECTOR_NOT_FOUND with zero partial writes across bots.setConnectors, set_bot_connectors, update_self_bot, and create_bot', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'strict-owner@bots.local',
      passwordHash: 'hash',
      displayName: 'Owner',
    });
    const { user: otherUser } = await repo.createUserWithDefaultBot({
      email: 'strict-other@bots.local',
      passwordHash: 'hash',
      displayName: 'Other',
    });

    const owned = await repo.createConnector({
      userId: user.id,
      name: 'Owned MCP',
      slug: 'owned_mcp',
      transport: 'http',
      url: 'https://owned.example.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const deletedConn = await repo.createConnector({
      userId: user.id,
      name: 'Deleted MCP',
      slug: 'deleted_mcp',
      transport: 'http',
      url: 'https://deleted.example.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    await repo.deleteConnector(deletedConn.id, user.id);

    const foreignConn = await repo.createConnector({
      userId: otherUser.id,
      name: 'Foreign MCP',
      slug: 'foreign_mcp',
      transport: 'http',
      url: 'https://foreign.example.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });

    await repo.setBotConnectors(defaultBot.id, user.id, [owned.id]);

    const { registry, events } = createRecordingRegistry();
    const releasedBots: string[] = [];
    const fakeOrchestrator = {
      releaseLeasesForBot: async (botId: string) => {
        releasedBots.push(botId);
      },
    } as unknown as SessionOrchestrator;

    // 1. WS bots.setConnectors rejects unknown, deleted, and foreign connector IDs
    for (const badId of ['missing-conn', deletedConn.id, foreignConn.id]) {
      const wsCall = makeWsCtx({
        userId: user.id,
        repository: repo,
        registry,
        orchestrator: fakeOrchestrator,
        rawParams: { botId: defaultBot.id, connectorIds: [owned.id, badId] },
      });
      await handleBotsSetConnectors(wsCall.ctx);
      expect(wsCall.okReplies).toHaveLength(0);
      expect(wsCall.errorReplies).toHaveLength(1);
      expect(wsCall.errorReplies[0]?.code).toBe('NOT_FOUND');
    }
    expect(
      (await repo.findBotByIdForUser(defaultBot.id, user.id))?.connectorIds,
    ).toEqual([owned.id]);
    expect(events).toHaveLength(0);
    expect(releasedBots).toHaveLength(0);

    // 2. Self-config tools: set_bot_connectors, update_self_bot, create_bot
    const mutatedBots: string[] = [];
    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository: repo,
      registry,
      onBotMutated: async (botId) => {
        mutatedBots.push(botId);
      },
    });

    const setRes = await dispatcher.invoke('set_bot_connectors', {
      connectorIds: [owned.id, deletedConn.id],
    });
    expect(setRes.ok).toBe(false);
    expect(setRes.code).toBe('CONNECTOR_NOT_FOUND');
    expect(
      (await repo.findBotByIdForUser(defaultBot.id, user.id))?.connectorIds,
    ).toEqual([owned.id]);

    const originalName = defaultBot.name;
    const updateRes = await dispatcher.invoke('update_self_bot', {
      name: 'Should Not Persist',
      connectorIds: [owned.id, foreignConn.id],
    });
    expect(updateRes.ok).toBe(false);
    expect(updateRes.code).toBe('CONNECTOR_NOT_FOUND');
    const refreshed = await repo.findBotByIdForUser(defaultBot.id, user.id);
    expect(refreshed?.name).toBe(originalName);
    expect(refreshed?.connectorIds).toEqual([owned.id]);

    const botsBeforeCreate = await repo.listBotsByUserId(user.id);
    const createRes = await dispatcher.invoke('create_bot', {
      name: 'Should Not Be Created',
      systemPrompt: 'Never persisted.',
      connectorIds: [owned.id, 'nonexistent-conn'],
    });
    expect(createRes.ok).toBe(false);
    expect(createRes.code).toBe('CONNECTOR_NOT_FOUND');
    expect(await repo.listBotsByUserId(user.id)).toHaveLength(
      botsBeforeCreate.length,
    );

    expect(events).toHaveLength(0);
    expect(mutatedBots).toHaveLength(0);
  });

  it('awaits lease release for all affected active Bots BEFORE broadcasting across every WS, self_config, and OAuth connector write path', async () => {
    const sseUrl = await startSseMcpServer();
    const repo = new InMemoryBotsRepository();
    const encryptionKey = deriveConnectorEncryptionKey(
      'lease-order-secret-key-at-least-16-chars',
    );
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'sbb-order@bots.local',
      passwordHash: 'hash',
      displayName: 'Order User',
    });
    const { bot: mountedBotB } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Ops Bot',
      systemPrompt: 'Ops.',
    });
    const { bot: unmountedBot } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Unmounted Bot',
      systemPrompt: 'Isolated.',
    });
    const { bot: deletedBot } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Deleted Bot',
      systemPrompt: 'Gone.',
    });

    const trace: string[] = [];
    const registry = {
      broadcastToUser: (_userId: string, event: string) => {
        trace.push(`broadcast:${event}`);
        return 1;
      },
    } as unknown as WsConnectionRegistry;

    const releaseBot = async (botId: string) => {
      // Yield a microtask so fire-and-forget (unawaited) calls fail ordering checks.
      await Promise.resolve();
      trace.push(`release:${botId}`);
    };
    const orchestrator = {
      releaseLeasesForBot: releaseBot,
      resolveSetupUserMessageSeq: () => undefined,
    } as unknown as SessionOrchestrator;

    const oauthBaseUrl = 'https://oauth.example.test';
    const oauthService = new ConnectorOAuthService({
      repository: repo,
      registry,
      encryptionKey,
      allowInsecureLocalhost: true,
      fetchFn: createMockOAuthDiscoveryFetch(oauthBaseUrl),
      onBotMounted: releaseBot,
    });

    const assertReleasesBeforeBroadcast = (
      expectedBotIds: readonly string[],
      expectedBroadcastEvent: string,
    ) => {
      const broadcastIdx = trace.indexOf(`broadcast:${expectedBroadcastEvent}`);
      expect(broadcastIdx).toBeGreaterThan(-1);
      for (const botId of expectedBotIds) {
        const releaseIdx = trace.indexOf(`release:${botId}`);
        expect(releaseIdx).toBeGreaterThan(-1);
        expect(releaseIdx).toBeLessThan(broadcastIdx);
      }
      expect(trace).not.toContain(`release:${unmountedBot.id}`);
      expect(trace).not.toContain(`release:${deletedBot.id}`);
    };

    const conn = await repo.createConnector({
      userId: user.id,
      name: 'Primary MCP',
      slug: 'primary_mcp',
      transport: 'http',
      url: sseUrl,
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });

    // Mount on defaultBot, mountedBotB, and deletedBot (then soft-delete deletedBot)
    await repo.setBotConnectors(deletedBot.id, user.id, [conn.id]);
    await repo.deleteBot(deletedBot.id, user.id);

    // 1. WS bots.setConnectors
    trace.length = 0;
    const setWs = makeWsCtx({
      userId: user.id,
      repository: repo,
      registry,
      orchestrator,
      rawParams: { botId: defaultBot.id, connectorIds: [conn.id] },
    });
    await handleBotsSetConnectors(setWs.ctx);
    expect(setWs.errorReplies).toEqual([]);
    assertReleasesBeforeBroadcast([defaultBot.id], 'bots.updated');

    await repo.setBotConnectors(mountedBotB.id, user.id, [conn.id]);

    // 2. WS connectors.update
    trace.length = 0;
    const updateWs = makeWsCtx({
      userId: user.id,
      repository: repo,
      registry,
      orchestrator,
      connectorEncryptionKey: encryptionKey,
      allowInsecureLocalhost: true,
      rawParams: { connectorId: conn.id, approvalMode: 'always_ask' },
    });
    await handleConnectorsUpdate(updateWs.ctx);
    expect(updateWs.errorReplies).toEqual([]);
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'connectors.updated',
    );

    // 3. Self-config update_connector
    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository: repo,
      registry,
      connectorEncryptionKey: encryptionKey,
      connectorOAuthService: oauthService,
      allowInsecureLocalhost: true,
      onBotMutated: releaseBot,
    });
    trace.length = 0;
    const updateTool = await dispatcher.invoke('update_connector', {
      connectorId: conn.id,
      approvalMode: 'write_only',
    });
    expect(updateTool.ok).toBe(true);
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'connectors.updated',
    );

    // 4. WS connectors.test with transport auto-negotiation (http -> sse)
    trace.length = 0;
    const testWs = makeWsCtx({
      userId: user.id,
      repository: repo,
      registry,
      orchestrator,
      connectorEncryptionKey: encryptionKey,
      connectorOAuthService: oauthService,
      allowInsecureLocalhost: true,
      rawParams: { connectorId: conn.id },
    });
    await handleConnectorsTest(testWs.ctx);
    expect(testWs.errorReplies).toEqual([]);
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'connectors.updated',
    );

    // Re-running connectors.test when transport already matches does NOT release or broadcast
    trace.length = 0;
    const testWsNoChange = makeWsCtx({
      userId: user.id,
      repository: repo,
      registry,
      orchestrator,
      connectorEncryptionKey: encryptionKey,
      connectorOAuthService: oauthService,
      allowInsecureLocalhost: true,
      rawParams: { connectorId: conn.id },
    });
    await handleConnectorsTest(testWsNoChange.ctx);
    expect(trace).toEqual([]);

    // 5. Self-config test_connector with transport auto-negotiation (reset to http -> sse)
    await repo.updateConnector(conn.id, user.id, { transport: 'http' });
    trace.length = 0;
    const testTool = await dispatcher.invoke('test_connector', {
      connectorId: conn.id,
    });
    expect(testTool.ok).toBe(true);
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'connectors.updated',
    );

    // 6. WS connectors.oauth.start reusing and updating an existing slug
    trace.length = 0;
    const oauthStartWs = makeWsCtx({
      userId: user.id,
      repository: repo,
      registry,
      orchestrator,
      connectorEncryptionKey: encryptionKey,
      connectorOAuthService: oauthService,
      allowInsecureLocalhost: true,
      rawParams: {
        name: 'Primary MCP',
        slug: 'primary_mcp',
        url: `${oauthBaseUrl}/mcp`,
        transport: 'http',
      },
    });
    await handleConnectorsOAuthStart(oauthStartWs.ctx);
    expect(oauthStartWs.errorReplies).toEqual([]);
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'connectors.updated',
    );

    // 7. WS connectors.oauth.revoke (ConnectorOAuthService.revokeAuthorization)
    await repo.updateConnector(conn.id, user.id, {
      authType: 'oauth2',
      oauthStatus: 'connected',
      encryptedOAuthState: encryptConnectorSecretJson(
        {
          authorizationServerUrl: oauthBaseUrl,
          authorizationServerMetadata: {
            issuer: oauthBaseUrl,
            authorization_endpoint: `${oauthBaseUrl}/oauth/authorize`,
            token_endpoint: `${oauthBaseUrl}/oauth/token`,
            revocation_endpoint: `${oauthBaseUrl}/oauth/revoke`,
            response_types_supported: ['code'],
          } as never,
          clientInformation: { client_id: 'dyn_client_1' },
          tokens: {
            access_token: 'tok_live',
            refresh_token: 'ref_live',
            token_type: 'Bearer',
          },
        },
        encryptionKey,
      ),
    });
    trace.length = 0;
    const oauthRevokeWs = makeWsCtx({
      userId: user.id,
      repository: repo,
      registry,
      orchestrator,
      connectorOAuthService: oauthService,
      rawParams: { connectorId: conn.id },
    });
    await handleConnectorsOAuthRevoke(oauthRevokeWs.ctx);
    expect(oauthRevokeWs.errorReplies).toEqual([]);
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'connectors.updated',
    );

    // 8. WS connectors.delete
    trace.length = 0;
    const deleteWs = makeWsCtx({
      userId: user.id,
      repository: repo,
      registry,
      orchestrator,
      rawParams: { connectorId: conn.id },
    });
    await handleConnectorsDelete(deleteWs.ctx);
    expect(deleteWs.errorReplies).toEqual([]);
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'connectors.updated',
    );
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'bots.updated',
    );

    // 9. Self-config delete_connector
    const conn2 = await repo.createConnector({
      userId: user.id,
      name: 'Secondary MCP',
      slug: 'secondary_mcp',
      transport: 'http',
      url: 'https://secondary.example.test/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    await repo.setBotConnectors(defaultBot.id, user.id, [conn2.id]);
    await repo.setBotConnectors(mountedBotB.id, user.id, [conn2.id]);
    trace.length = 0;
    const deleteTool = await dispatcher.invoke('delete_connector', {
      connectorId: conn2.id,
      userConfirmed: true,
    });
    expect(deleteTool.ok).toBe(true);
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'connectors.updated',
    );
    assertReleasesBeforeBroadcast(
      [defaultBot.id, mountedBotB.id],
      'bots.updated',
    );
  });
});
