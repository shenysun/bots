import { createServer, type Server as HttpServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveConnectorEncryptionKey,
  encryptConnectorHeaders,
} from '../src/connectors/crypto.js';
import { probeMcpConnector } from '../src/connectors/probe.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';
import {
  handleConnectorsCreate,
  handleConnectorsTest,
  handleConnectorsUpdate,
} from '../src/ws/connector-handlers.js';

const openServers: HttpServer[] = [];

async function listenEphemeral(server: HttpServer): Promise<number> {
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  return addr.port;
}

function createSampleMcpServer(toolName: string): McpServer {
  const mcp = new McpServer({ name: 'test-mcp', version: '0.1.0' });
  mcp.registerTool(
    toolName,
    {
      description: 'Sample tool',
      annotations: { readOnlyHint: true },
    },
    async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  );
  return mcp;
}

async function startSseOnlyMcpServer(): Promise<string> {
  const transports = new Map<string, SSEServerTransport>();
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/sse') {
      const transport = new SSEServerTransport('/messages', res);
      transports.set(transport.sessionId, transport);
      res.on('close', () => {
        transports.delete(transport.sessionId);
      });
      const mcp = createSampleMcpServer('sse_list_items');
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
    // Streamable HTTP POST to /sse is rejected with 405 Method Not Allowed
    res.writeHead(405, { Allow: 'GET' }).end('Method Not Allowed');
  });
  const port = await listenEphemeral(server);
  return `http://127.0.0.1:${port}/sse`;
}

async function startStreamableHttpMcpServer(): Promise<string> {
  const server = createServer(async (req, res) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    const mcp = createSampleMcpServer('http_list_items');
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  const port = await listenEphemeral(server);
  return `http://127.0.0.1:${port}/mcp`;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe('MCP Connector Transport Auto-Negotiation & Lifecycle Seam', () => {
  it('negotiates Streamable HTTP first and falls back to SSE on transport mismatch', async () => {
    const httpUrl = await startStreamableHttpMcpServer();
    const httpResult = await probeMcpConnector({ url: httpUrl });
    expect(httpResult.ok).toBe(true);
    expect(httpResult.transport).toBe('http');
    expect(httpResult.tools.map((t) => t.name)).toContain('http_list_items');

    const sseUrl = await startSseOnlyMcpServer();
    const sseResult = await probeMcpConnector({ url: sseUrl });
    expect(sseResult.ok).toBe(true);
    expect(sseResult.transport).toBe('sse');
    expect(sseResult.tools.map((t) => t.name)).toContain('sse_list_items');
  });

  it('auto-negotiates transport on connectors.create and connectors.test when transport is omitted', async () => {
    const sseUrl = await startSseOnlyMcpServer();
    const repo = new InMemoryBotsRepository();
    const { user } = await repo.createUserWithDefaultBot({
      email: 'neg@bots.local',
      passwordHash: 'hash',
      displayName: 'Negotiate User',
    });
    const fakeRegistry = {
      broadcastToUser: () => 1,
    } as unknown as WsConnectionRegistry;
    const encryptionKey = Buffer.alloc(32, 9);

    const makeCtx = (rawParams: unknown, replies: unknown[]) => ({
      conn: { userId: user.id } as never,
      repository: repo,
      registry: fakeRegistry,
      connectorEncryptionKey: encryptionKey,
      allowInsecureLocalhost: true,
      reply: {
        ok: (data: unknown) => replies.push(data),
        error: (_code: string, message: string) => {
          throw new Error(message);
        },
        params: <
          S extends {
            safeParse: (v: unknown) => { success: boolean; data?: unknown };
          },
        >(
          schema: S,
        ) => {
          const res = schema.safeParse(rawParams);
          return res.success ? res.data : null;
        },
      },
    });

    // 1. Ad-hoc connectors.test with omitted transport negotiates SSE
    const testReplies: unknown[] = [];
    await handleConnectorsTest(
      makeCtx({ url: sseUrl }, testReplies) as never,
    );
    expect(testReplies[0]).toMatchObject({
      ok: true,
      transport: 'sse',
    });

    // 2. connectors.create with omitted transport negotiates and persists SSE
    const createReplies: unknown[] = [];
    await handleConnectorsCreate(
      makeCtx(
        {
          name: 'Legacy SSE',
          url: sseUrl,
        },
        createReplies,
      ) as never,
    );
    const created = (
      createReplies[0] as { connector: { id: string; transport: string } }
    ).connector;
    expect(created.transport).toBe('sse');

    // 3. connectors.update with a new URL and omitted transport auto-negotiates and persists transport
    const httpUrl = await startStreamableHttpMcpServer();
    const updateToHttpReplies: unknown[] = [];
    await handleConnectorsUpdate(
      makeCtx(
        {
          connectorId: created.id,
          url: httpUrl,
        },
        updateToHttpReplies,
      ) as never,
    );
    expect(
      (updateToHttpReplies[0] as { connector: { transport: string } }).connector
        .transport,
    ).toBe('http');

    const updateBackToSseReplies: unknown[] = [];
    await handleConnectorsUpdate(
      makeCtx(
        {
          connectorId: created.id,
          url: sseUrl,
        },
        updateBackToSseReplies,
      ) as never,
    );
    expect(
      (updateBackToSseReplies[0] as { connector: { transport: string } })
        .connector.transport,
    ).toBe('sse');
  });

  it('exposes update_connector (approvalMode + enable/disable), test_connector, and delete_connector (userConfirmed: true) via self_config', async () => {
    const httpUrl = await startStreamableHttpMcpServer();
    const sseUrl = await startSseOnlyMcpServer();
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'selfcfg-conn@bots.local',
      passwordHash: 'hash',
      displayName: 'SelfCfg Conn User',
    });
    const key = deriveConnectorEncryptionKey('test-secret-at-least-16-chars');
    const encrypted = encryptConnectorHeaders(
      { Authorization: 'Bearer tok_123' },
      key,
    );
    const created = await repo.createConnector({
      userId: user.id,
      name: 'Docs MCP',
      slug: 'docs_mcp',
      transport: 'http',
      url: httpUrl,
      encryptedHeaders: encrypted.ciphertext,
      headerKeys: encrypted.headerKeys,
      approvalMode: 'write_only',
      enabled: true,
    });
    await repo.setBotConnectors(defaultBot.id, user.id, [created.id]);

    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const fakeRegistry = {
      broadcastToUser: (_userId: string, event: string, payload: unknown) => {
        broadcasts.push({ event, payload });
        return 1;
      },
    } as unknown as WsConnectionRegistry;

    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository: repo,
      registry: fakeRegistry,
      connectorEncryptionKey: key,
      allowInsecureLocalhost: true,
    });

    // 1. update_connector updates approvalMode and disables connector
    const updatedRes = await dispatcher.invoke('update_connector', {
      connectorId: created.id,
      approvalMode: 'auto_allow',
      enabled: false,
      url: sseUrl,
    });
    expect(updatedRes.ok).toBe(true);
    expect(updatedRes.code).toBe('CONNECTOR_UPDATED');
    const afterUpdate = (await repo.listConnectorsByUserId(user.id))[0]!;
    expect(afterUpdate.approvalMode).toBe('auto_allow');
    expect(afterUpdate.enabled).toBe(false);
    expect(afterUpdate.url).toBe(sseUrl);

    // 2. test_connector probes connectivity and auto-negotiates SSE on mismatch
    const testRes = await dispatcher.invoke('test_connector', {
      connectorId: created.id,
    });
    expect(testRes.ok).toBe(true);
    expect(testRes.code).toBe('CONNECTOR_TESTED');
    expect(testRes.data).toMatchObject({
      ok: true,
      transport: 'sse',
    });
    const afterTest = (await repo.listConnectorsByUserId(user.id))[0]!;
    expect(afterTest.transport).toBe('sse');

    // 3. delete_connector rejects without userConfirmed: true
    const unconfirmed = await dispatcher.invoke('delete_connector', {
      connectorId: created.id,
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.code).toBe('USER_CONFIRMATION_REQUIRED');
    expect(await repo.listConnectorsByUserId(user.id)).toHaveLength(1);

    // 4. delete_connector succeeds with userConfirmed: true and broadcasts connectors.updated + bots.updated
    broadcasts.length = 0;
    const deletedRes = await dispatcher.invoke('delete_connector', {
      connectorId: created.id,
      userConfirmed: true,
    });
    expect(deletedRes.ok).toBe(true);
    expect(deletedRes.code).toBe('CONNECTOR_DELETED');
    expect(await repo.listConnectorsByUserId(user.id)).toHaveLength(0);
    const refreshedBot = await repo.findBotByIdForUser(defaultBot.id, user.id);
    expect(refreshedBot?.connectorIds).toEqual([]);
    expect(broadcasts.map((b) => b.event)).toEqual(
      expect.arrayContaining(['connectors.updated', 'bots.updated']),
    );

    // 5. System prompt documents the new connector lifecycle tools
    const prompt = buildBotSystemPrompt(defaultBot, {
      accountConnectors: [afterTest],
    });
    expect(prompt).toContain('update_connector');
    expect(prompt).toContain('test_connector');
    expect(prompt).toContain('delete_connector');
  });

  it('triggers onContinuationRequested when update_connector or create_bot receives continueAfterApply: true', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'cont-tools@bots.local',
      passwordHash: 'hash',
      displayName: 'Cont Tools User',
    });
    const connector = await repo.createConnector({
      userId: user.id,
      name: 'Docs',
      slug: 'docs',
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: false,
    });
    const fakeRegistry = {
      broadcastToUser: () => 1,
    } as unknown as WsConnectionRegistry;

    let continuationCount = 0;
    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository: repo,
      registry: fakeRegistry,
      onContinuationRequested: () => {
        continuationCount += 1;
      },
    });

    const updateRes = await dispatcher.invoke('update_connector', {
      connectorId: connector.id,
      enabled: true,
      continueAfterApply: true,
    });
    expect(updateRes.ok).toBe(true);
    expect(continuationCount).toBe(1);

    const createBotRes = await dispatcher.invoke('create_bot', {
      name: 'Research Bot',
      systemPrompt: 'Research deeply.',
      continueAfterApply: true,
    });
    expect(createBotRes.ok).toBe(true);
    expect(continuationCount).toBe(2);
    expect(
      (createBotRes.data as { bot: Record<string, unknown> }).bot,
    ).not.toHaveProperty('continueAfterApply');
  });
});
