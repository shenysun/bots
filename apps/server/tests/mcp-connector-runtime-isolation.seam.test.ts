import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildExternalMcpRuntimeConfig,
  resolveExternalMcpRuntimeConfig,
} from '../src/connectors/can-use-tool.js';
import {
  deriveConnectorEncryptionKey,
  encryptConnectorHeaders,
  encryptConnectorSecretJson,
} from '../src/connectors/crypto.js';
import type { ConnectorOAuthService } from '../src/connectors/oauth-service.js';
import type { McpConnectorRecord } from '../src/repositories/types.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';
import { startedTurn } from './support/controlled-inference-runner.js';

describe('MCP Connector Multi-Bot Runtime Isolation Seam (#176)', () => {
  const openRigs: ChatRig[] = [];

  afterEach(async () => {
    while (openRigs.length > 0) {
      await openRigs.pop()!.close();
    }
  });

  it('enforces multi-Bot runtime isolation and omits alwaysLoad across 1v1 Thread, Group relay, and Routine turns', async () => {
    const sessionSecret = 'test-session-secret-must-be-long-enough';
    const encryptionKey = deriveConnectorEncryptionKey(sessionSecret);
    let botBId = '';

    const rig = await startChatRig({
      seed: async ({ repository, userId, botId: botAId }) => {
        const { bot: botB } = await repository.createDerivedBot({
          userId,
          name: 'Ops Bot',
          description: 'Infrastructure specialist',
          systemPrompt: 'You are Ops Bot.',
        });
        botBId = botB.id;

        const encHttp = encryptConnectorHeaders(
          { Authorization: 'Bearer tok_http_a' },
          encryptionKey,
        );
        const encSse = encryptConnectorHeaders(
          { 'X-Api-Key': 'key_sse_b' },
          encryptionKey,
        );
        const liveOAuthState = encryptConnectorSecretJson(
          {
            tokens: {
              access_token: 'live_oauth_tok',
              token_type: 'Bearer',
              expires_at: Date.now() + 3_600_000,
            },
          },
          encryptionKey,
        );

        const httpActive = await repository.createConnector({
          userId,
          name: 'GitHub HTTP',
          slug: 'http_active',
          transport: 'http',
          url: 'https://github.example.test/mcp',
          encryptedHeaders: encHttp.ciphertext,
          headerKeys: encHttp.headerKeys,
          approvalMode: 'write_only',
          enabled: true,
        });
        const sseActive = await repository.createConnector({
          userId,
          name: 'Grafana SSE',
          slug: 'sse_active',
          transport: 'sse',
          url: 'https://grafana.example.test/sse',
          encryptedHeaders: encSse.ciphertext,
          headerKeys: encSse.headerKeys,
          approvalMode: 'always_ask',
          enabled: true,
        });
        const oauthConnected = await repository.createConnector({
          userId,
          name: 'Notion OAuth',
          slug: 'oauth_connected',
          transport: 'http',
          url: 'https://notion.example.test/mcp',
          authType: 'oauth2',
          oauthStatus: 'connected',
          encryptedHeaders: '',
          headerKeys: [],
          encryptedOAuthState: liveOAuthState,
          approvalMode: 'write_only',
          enabled: true,
        });
        const disabledConn = await repository.createConnector({
          userId,
          name: 'Disabled MCP',
          slug: 'disabled_conn',
          transport: 'http',
          url: 'https://disabled.example.test/mcp',
          encryptedHeaders: '',
          headerKeys: [],
          approvalMode: 'auto_allow',
          enabled: false,
        });
        // Pending/expired/error/none OAuth connectors must never enter mcpServers even if stale tokens exist.
        const oauthPending = await repository.createConnector({
          userId,
          name: 'Pending OAuth',
          slug: 'oauth_pending',
          transport: 'http',
          url: 'https://pending.example.test/mcp',
          authType: 'oauth2',
          oauthStatus: 'pending',
          encryptedHeaders: '',
          headerKeys: [],
          encryptedOAuthState: liveOAuthState,
          approvalMode: 'write_only',
          enabled: true,
        });
        const oauthNone = await repository.createConnector({
          userId,
          name: 'Unauth OAuth',
          slug: 'oauth_none',
          transport: 'http',
          url: 'https://none.example.test/mcp',
          authType: 'oauth2',
          oauthStatus: 'none',
          encryptedHeaders: '',
          headerKeys: [],
          approvalMode: 'write_only',
          enabled: true,
        });
        const oauthExpired = await repository.createConnector({
          userId,
          name: 'Expired OAuth',
          slug: 'oauth_expired',
          transport: 'http',
          url: 'https://expired.example.test/mcp',
          authType: 'oauth2',
          oauthStatus: 'expired',
          encryptedHeaders: '',
          headerKeys: [],
          encryptedOAuthState: liveOAuthState,
          approvalMode: 'write_only',
          enabled: true,
        });
        const oauthError = await repository.createConnector({
          userId,
          name: 'Error OAuth',
          slug: 'oauth_error',
          transport: 'http',
          url: 'https://error.example.test/mcp',
          authType: 'oauth2',
          oauthStatus: 'error',
          encryptedHeaders: '',
          headerKeys: [],
          encryptedOAuthState: liveOAuthState,
          approvalMode: 'write_only',
          enabled: true,
        });
        // Account-level connector not mounted on any Bot.
        await repository.createConnector({
          userId,
          name: 'Unmounted MCP',
          slug: 'unmounted_conn',
          transport: 'http',
          url: 'https://unmounted.example.test/mcp',
          encryptedHeaders: '',
          headerKeys: [],
          approvalMode: 'auto_allow',
          enabled: true,
        });

        await repository.setBotConnectors(botAId, userId, [
          httpActive.id,
          disabledConn.id,
          oauthPending.id,
          oauthNone.id,
        ]);
        await repository.setBotConnectors(botB.id, userId, [
          sseActive.id,
          oauthConnected.id,
          oauthExpired.id,
          oauthError.id,
        ]);
      },
    });
    openRigs.push(rig);

    const assertBotAServers = (
      servers: Record<string, unknown> | undefined,
    ) => {
      expect(servers).toBeDefined();
      expect(Object.keys(servers!)).toEqual(['http_active']);
      const cfg = servers!.http_active as Record<string, unknown>;
      expect(cfg).toEqual({
        type: 'http',
        url: 'https://github.example.test/mcp',
        headers: { Authorization: 'Bearer tok_http_a' },
      });
      expect('alwaysLoad' in cfg).toBe(false);
    };

    const assertBotBServers = (
      servers: Record<string, unknown> | undefined,
    ) => {
      expect(servers).toBeDefined();
      expect(Object.keys(servers!).sort()).toEqual([
        'oauth_connected',
        'sse_active',
      ]);
      const sseCfg = servers!.sse_active as Record<string, unknown>;
      expect(sseCfg).toEqual({
        type: 'sse',
        url: 'https://grafana.example.test/sse',
        headers: { 'X-Api-Key': 'key_sse_b' },
      });
      expect('alwaysLoad' in sseCfg).toBe(false);

      const oauthCfg = servers!.oauth_connected as Record<string, unknown>;
      expect(oauthCfg).toEqual({
        type: 'http',
        url: 'https://notion.example.test/mcp',
        headers: { Authorization: 'Bearer live_oauth_tok' },
      });
      expect('alwaysLoad' in oauthCfg).toBe(false);
    };

    // 1. 1v1 Thread turn on Bot A
    const dmA = rig.first.client.ws.call('chat.send', {
      sessionId: rig.botId,
      content: 'Check PRs on Bot A',
    });
    const turnA = await startedTurn(rig.runner, 0);
    expect(turnA.request.bot.id).toBe(rig.botId);
    assertBotAServers(turnA.request.externalMcpServers);
    turnA.bindSession(`sdk-${randomUUID()}`);
    turnA.text('Bot A done.');
    turnA.complete();
    await dmA;

    // 2. 1v1 Thread turn on Bot B
    const dmB = rig.first.client.ws.call('chat.send', {
      sessionId: botBId,
      content: 'Check dashboards on Bot B',
    });
    const turnB = await startedTurn(rig.runner, 1);
    expect(turnB.request.bot.id).toBe(botBId);
    assertBotBServers(turnB.request.externalMcpServers);
    turnB.bindSession(`sdk-${randomUUID()}`);
    turnB.text('Bot B done.');
    turnB.complete();
    await dmB;

    // 3. Group relay turn with disjoint mounted connectors (Bot A then Bot B)
    const group = await rig.first.client.createGroup({
      name: 'Ops & Dev',
      memberBotIds: [rig.botId, botBId],
    });
    const groupSend = rig.first.client.ws.call('chat.send', {
      sessionId: group.id,
      content: 'Triage incident together',
      mentionBotIds: [rig.botId, botBId],
    });

    const relayTurn1 = await startedTurn(rig.runner, 2);
    expect(relayTurn1.request.bot.id).toBe(rig.botId);
    assertBotAServers(relayTurn1.request.externalMcpServers);
    relayTurn1.bindSession(`sdk-${randomUUID()}`);
    relayTurn1.text('Code side looks fine.');
    relayTurn1.complete();

    const relayTurn2 = await startedTurn(rig.runner, 3);
    expect(relayTurn2.request.bot.id).toBe(botBId);
    assertBotBServers(relayTurn2.request.externalMcpServers);
    relayTurn2.bindSession(`sdk-${randomUUID()}`);
    relayTurn2.text('Metrics look fine.');
    relayTurn2.complete();
    await groupSend;

    // 4. Routine turns: 1v1 Bot Routine (Bot A) and Group Routine (Bot B)
    const botRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Bot A Routine',
      prompt: 'Run Bot A scheduled check.',
      target: { type: 'bot', id: rig.botId },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_bota' },
      webhookTokenHash: 'a'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const botRoutinePromise = rig.server.routineDispatcher.dispatchRoutine(
      botRoutine,
      { triggerKind: 'webhook' },
    );
    const routineTurnA = await startedTurn(rig.runner, 4);
    expect(routineTurnA.request.bot.id).toBe(rig.botId);
    assertBotAServers(routineTurnA.request.externalMcpServers);
    routineTurnA.bindSession(`sdk-${randomUUID()}`);
    routineTurnA.text('Routine A done.');
    routineTurnA.complete();
    expect((await botRoutinePromise).outcome).toBe('succeeded');

    const groupRoutine = await rig.repository.createRoutine({
      userId: rig.userId,
      name: 'Group Bot B Routine',
      prompt: 'Run Group scheduled check on Bot B.',
      target: { type: 'group', id: group.id, mentionBotIds: [botBId] },
      trigger: { kind: 'webhook', tokenPrefix: 'rtk_grpb' },
      webhookTokenHash: 'b'.repeat(64),
      enabled: true,
      nextRunAt: null,
    });
    const groupRoutinePromise = rig.server.routineDispatcher.dispatchRoutine(
      groupRoutine,
      { triggerKind: 'webhook' },
    );
    const routineTurnB = await startedTurn(rig.runner, 5);
    expect(routineTurnB.request.bot.id).toBe(botBId);
    assertBotBServers(routineTurnB.request.externalMcpServers);
    routineTurnB.bindSession(`sdk-${randomUUID()}`);
    routineTurnB.text('Routine B done.');
    routineTurnB.complete();
    expect((await groupRoutinePromise).outcome).toBe('succeeded');
  });

  it('skips mounted legacy connectors with reserved slugs in buildExternalMcpRuntimeConfig and resolveExternalMcpRuntimeConfig without invoking OAuth header resolution', async () => {
    const encryptionKey = deriveConnectorEncryptionKey(
      'reserved-slug-runtime-secret-key-16',
    );
    const encHeaders = encryptConnectorHeaders(
      { Authorization: 'Bearer tok_reserved' },
      encryptionKey,
    );
    const encHealthy = encryptConnectorHeaders(
      { Authorization: 'Bearer tok_healthy' },
      encryptionKey,
    );
    const encOAuthState = encryptConnectorSecretJson(
      {
        tokens: {
          access_token: 'tok_reserved_oauth',
          token_type: 'Bearer',
          expires_at: Date.now() + 3_600_000,
        },
      },
      encryptionKey,
    );
    const now = new Date().toISOString();

    const reservedHeadersRecord: McpConnectorRecord = {
      id: 'conn-reserved-headers',
      userId: 'user-1',
      name: 'Legacy Artifacts Headers',
      slug: 'artifacts',
      transport: 'http',
      url: 'https://legacy.example.test/mcp',
      authType: 'headers',
      oauthStatus: 'none',
      encryptedHeaders: encHeaders.ciphertext,
      headerKeys: encHeaders.headerKeys,
      encryptedOAuthState: '',
      approvalMode: 'write_only',
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };

    const reservedOAuthRecord: McpConnectorRecord = {
      id: 'conn-reserved-oauth',
      userId: 'user-1',
      name: 'Legacy Artifacts OAuth',
      slug: 'artifacts',
      transport: 'http',
      url: 'https://legacy-oauth.example.test/mcp',
      authType: 'oauth2',
      oauthStatus: 'connected',
      oauthExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      encryptedHeaders: '',
      headerKeys: [],
      encryptedOAuthState: encOAuthState,
      approvalMode: 'write_only',
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };

    const healthyRecord: McpConnectorRecord = {
      id: 'conn-healthy',
      userId: 'user-1',
      name: 'Healthy MCP',
      slug: 'github',
      transport: 'http',
      url: 'https://github.example.test/mcp',
      authType: 'headers',
      oauthStatus: 'none',
      encryptedHeaders: encHealthy.ciphertext,
      headerKeys: encHealthy.headerKeys,
      encryptedOAuthState: '',
      approvalMode: 'write_only',
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };

    const syncConfig = buildExternalMcpRuntimeConfig(
      [reservedHeadersRecord, healthyRecord],
      encryptionKey,
    );
    expect(Object.keys(syncConfig.servers)).toEqual(['github']);
    expect(syncConfig.connectorsBySlug.has('artifacts')).toBe(false);
    expect(syncConfig.connectorsBySlug.has('github')).toBe(true);

    const resolveConnectorHeaders = vi.fn(async () => ({
      Authorization: 'Bearer should-not-be-called',
    }));
    const mockOAuthService = {
      resolveConnectorHeaders,
    } as unknown as ConnectorOAuthService;

    const asyncHeadersConfig = await resolveExternalMcpRuntimeConfig(
      [reservedHeadersRecord],
      encryptionKey,
      mockOAuthService,
    );
    expect(asyncHeadersConfig.servers).toEqual({});
    expect(asyncHeadersConfig.connectorsBySlug.size).toBe(0);

    const asyncOAuthConfig = await resolveExternalMcpRuntimeConfig(
      [reservedOAuthRecord, healthyRecord],
      encryptionKey,
      mockOAuthService,
    );
    expect(Object.keys(asyncOAuthConfig.servers)).toEqual(['github']);
    expect(asyncOAuthConfig.connectorsBySlug.has('artifacts')).toBe(false);
    expect(asyncOAuthConfig.connectorsBySlug.has('github')).toBe(true);
    expect(resolveConnectorHeaders).not.toHaveBeenCalled();
  });
});
