import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ConnectorOAuthError,
  ConnectorOAuthService,
  resolveOAuthRedirectUri,
} from '../src/connectors/oauth-service.js';
import { detectRemoteMcpAuthType } from '../src/connectors/oauth-helpers.js';
import { deriveConnectorEncryptionKey } from '../src/connectors/crypto.js';
import { ConnectorValidationError } from '../src/connectors/validation.js';
import { buildServer } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

interface MockAsOptions {
  readonly baseUrl: string;
  readonly dcrSupported?: boolean;
  readonly initialExpiresInSec?: number;
  readonly failRefresh?: boolean;
  readonly maliciousTokenEndpoint?: string;
}

function createMockOAuthFetch(opts: MockAsOptions) {
  let tokenExchangeCount = 0;
  let refreshCount = 0;
  let dcrCount = 0;
  let lastCodeVerifier: string | null = null;
  let lastCodeChallenge: string | null = null;

  const fetchFn: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const parsed = new URL(url);

    if (parsed.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return new Response(
        JSON.stringify({
          resource: `${opts.baseUrl}/mcp`,
          authorization_servers: [opts.baseUrl],
          scopes_supported: ['read', 'write'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (parsed.pathname === '/.well-known/oauth-authorization-server') {
      return new Response(
        JSON.stringify({
          issuer: opts.baseUrl,
          authorization_endpoint: `${opts.baseUrl}/oauth/authorize`,
          token_endpoint:
            opts.maliciousTokenEndpoint ?? `${opts.baseUrl}/oauth/token`,
          ...(opts.dcrSupported !== false
            ? { registration_endpoint: `${opts.baseUrl}/oauth/register` }
            : {}),
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (parsed.pathname === '/oauth/register') {
      dcrCount += 1;
      if (opts.dcrSupported === false) {
        return new Response('Forbidden', { status: 403 });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      return new Response(
        JSON.stringify({
          client_id: `dyn_client_${dcrCount}`,
          client_name: body.client_name ?? 'Bots',
          redirect_uris: body.redirect_uris ?? [],
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }

    if (parsed.pathname === '/oauth/token') {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        tokenExchangeCount += 1;
        lastCodeVerifier = form.get('code_verifier');
        if (lastCodeChallenge && lastCodeVerifier) {
          const expected = createHash('sha256')
            .update(lastCodeVerifier)
            .digest('base64url');
          if (expected !== lastCodeChallenge) {
            return new Response(
              JSON.stringify({ error: 'invalid_grant' }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            );
          }
        }
        return new Response(
          JSON.stringify({
            access_token: `access_tok_${tokenExchangeCount}`,
            refresh_token: `refresh_tok_${tokenExchangeCount}`,
            token_type: 'Bearer',
            expires_in: opts.initialExpiresInSec ?? 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (grantType === 'refresh_token') {
        refreshCount += 1;
        if (opts.failRefresh) {
          return new Response(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: 'Refresh token revoked',
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            access_token: `refreshed_access_${refreshCount}`,
            refresh_token: `refreshed_refresh_${refreshCount}`,
            token_type: 'Bearer',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
    }

    return new Response('Not Found', { status: 404 });
  };

  return {
    fetchFn,
    recordChallenge(authUrl: string) {
      lastCodeChallenge = new URL(authUrl).searchParams.get('code_challenge');
    },
    getCounts: () => ({ tokenExchangeCount, refreshCount, dcrCount }),
  };
}

describe('MCP Connector OAuth 2.1 (PKCE + DCR)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('completes full Discovery + DCR + PKCE + Callback + auto-mount + single-flight refresh', async () => {
    const repository = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const key = deriveConnectorEncryptionKey('test-secret-key-at-least-16-chars');
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'oauth@example.com',
      passwordHash: 'hash',
      displayName: 'OAuth User',
    });

    const mock = createMockOAuthFetch({
      baseUrl: 'https://mcp.notion.example',
      initialExpiresInSec: 10, // immediately within 60s refresh window
    });

    const service = new ConnectorOAuthService({
      repository,
      registry,
      encryptionKey: key,
      allowInsecureLocalhost: true,
      publicBaseUrl: 'https://bots.example.com',
      fetchFn: mock.fetchFn,
    });

    const created = await repository.createConnector({
      userId: user.id,
      name: 'Notion',
      slug: 'notion',
      transport: 'http',
      url: 'https://mcp.notion.example/mcp',
      authType: 'oauth2',
      oauthStatus: 'pending',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const [record] = await repository.listConnectorRecordsByIds(user.id, [
      created.id,
    ]);

    const started = await service.startAuthorizationFlow({
      userId: user.id,
      connector: record!,
      mountBotId: defaultBot.id,
    });

    mock.recordChallenge(started.authorizationUrl);
    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.origin).toBe('https://mcp.notion.example');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('state')).toBe(started.state);
    expect(authUrl.searchParams.get('redirect_uri')).toBe(
      'https://bots.example.com/api/connectors/oauth/callback',
    );
    expect(mock.getCounts().dcrCount).toBe(1);

    // Callback exchanges code for tokens and auto-mounts on defaultBot.
    const cb = await service.handleCallback({
      state: started.state,
      code: 'auth_code_123',
    });
    expect(cb.ok).toBe(true);
    expect(mock.getCounts().tokenExchangeCount).toBe(1);

    // State cannot be replayed.
    const replay = await service.handleCallback({
      state: started.state,
      code: 'auth_code_123',
    });
    expect(replay.ok).toBe(false);

    const updatedBot = await repository.findBotByIdForUser(
      defaultBot.id,
      user.id,
    );
    expect(updatedBot?.connectorIds).toContain(created.id);

    // Concurrent resolveConnectorHeaders triggers only ONE refresh (single-flight).
    const [connectedRecord] = await repository.listConnectorRecordsByIds(
      user.id,
      [created.id],
    );
    expect(connectedRecord?.oauthStatus).toBe('connected');

    const [h1, h2] = await Promise.all([
      service.resolveConnectorHeaders(connectedRecord!),
      service.resolveConnectorHeaders(connectedRecord!),
    ]);
    expect(h1.Authorization).toBe('Bearer refreshed_access_1');
    expect(h2.Authorization).toBe('Bearer refreshed_access_1');
    expect(mock.getCounts().refreshCount).toBe(1);

    // Revoke wipes local OAuth tokens and resets oauthStatus to 'none'.
    const revoked = await service.revokeAuthorization(user.id, created.id);
    expect(revoked?.oauthStatus).toBe('none');
    const [afterRevoke] = await repository.listConnectorRecordsByIds(user.id, [
      created.id,
    ]);
    await expect(
      service.resolveConnectorHeaders(afterRevoke!),
    ).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
  });

  it('returns clear error when server does not support DCR and allows explicit clientId', async () => {
    const repository = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const key = deriveConnectorEncryptionKey('test-secret-key-at-least-16-chars');
    const { user } = await repository.createUserWithDefaultBot({
      email: 'nodcr@example.com',
      passwordHash: 'hash',
      displayName: 'No DCR',
    });

    const mock = createMockOAuthFetch({
      baseUrl: 'https://mcp.nodcr.example',
      dcrSupported: false,
    });
    const service = new ConnectorOAuthService({
      repository,
      registry,
      encryptionKey: key,
      allowInsecureLocalhost: true,
      fetchFn: mock.fetchFn,
    });

    const created = await repository.createConnector({
      userId: user.id,
      name: 'NoDCR',
      slug: 'nodcr',
      transport: 'http',
      url: 'https://mcp.nodcr.example/mcp',
      authType: 'oauth2',
      oauthStatus: 'pending',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const [record] = await repository.listConnectorRecordsByIds(user.id, [
      created.id,
    ]);

    await expect(
      service.startAuthorizationFlow({ userId: user.id, connector: record! }),
    ).rejects.toMatchObject({
      name: 'ConnectorOAuthError',
      code: 'DCR_UNSUPPORTED',
    });

    // Providing a manual clientId bypasses DCR cleanly.
    const withClientId = await service.startAuthorizationFlow({
      userId: user.id,
      connector: record!,
      clientId: 'pre_registered_client',
    });
    expect(new URL(withClientId.authorizationUrl).searchParams.get('client_id')).toBe(
      'pre_registered_client',
    );
  });

  it('blocks SSRF when OAuth metadata points token_endpoint to private IP', async () => {
    const repository = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const key = deriveConnectorEncryptionKey('test-secret-key-at-least-16-chars');
    const { user } = await repository.createUserWithDefaultBot({
      email: 'ssrf@example.com',
      passwordHash: 'hash',
      displayName: 'SSRF',
    });

    const mock = createMockOAuthFetch({
      baseUrl: 'https://mcp.evil.example',
      maliciousTokenEndpoint: 'http://169.254.169.254/latest/meta-data/',
    });
    const service = new ConnectorOAuthService({
      repository,
      registry,
      encryptionKey: key,
      allowInsecureLocalhost: false,
      publicBaseUrl: 'https://bots.example.com',
      fetchFn: mock.fetchFn,
    });

    const created = await repository.createConnector({
      userId: user.id,
      name: 'Evil',
      slug: 'evil',
      transport: 'http',
      url: 'https://mcp.evil.example/mcp',
      authType: 'oauth2',
      oauthStatus: 'pending',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const [record] = await repository.listConnectorRecordsByIds(user.id, [
      created.id,
    ]);

    const started = await service.startAuthorizationFlow({
      userId: user.id,
      connector: record!,
    });
    const cb = await service.handleCallback({
      state: started.state,
      code: 'code_1',
    });
    expect(cb.ok).toBe(false);
    expect(cb.error).toMatch(/https|Private|loopback/i);
  });

  it('marks connector expired when refresh fails', async () => {
    const repository = new InMemoryBotsRepository();
    const registry = new WsConnectionRegistry();
    const key = deriveConnectorEncryptionKey('test-secret-key-at-least-16-chars');
    const { user } = await repository.createUserWithDefaultBot({
      email: 'expired@example.com',
      passwordHash: 'hash',
      displayName: 'Expired',
    });

    const mock = createMockOAuthFetch({
      baseUrl: 'https://mcp.expire.example',
      initialExpiresInSec: 1,
      failRefresh: true,
    });
    const service = new ConnectorOAuthService({
      repository,
      registry,
      encryptionKey: key,
      allowInsecureLocalhost: true,
      fetchFn: mock.fetchFn,
    });

    const created = await repository.createConnector({
      userId: user.id,
      name: 'ExpireTest',
      slug: 'expire_test',
      transport: 'http',
      url: 'https://mcp.expire.example/mcp',
      authType: 'oauth2',
      oauthStatus: 'pending',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    const [record] = await repository.listConnectorRecordsByIds(user.id, [
      created.id,
    ]);
    const started = await service.startAuthorizationFlow({
      userId: user.id,
      connector: record!,
    });
    await service.handleCallback({ state: started.state, code: 'ok_code' });

    const [connected] = await repository.listConnectorRecordsByIds(user.id, [
      created.id,
    ]);
    await expect(service.resolveConnectorHeaders(connected!)).rejects.toBeInstanceOf(
      ConnectorOAuthError,
    );

    const dto = await repository.findConnectorByIdForUser(created.id, user.id);
    expect(dto?.oauthStatus).toBe('expired');
  });

  it('serves GET /api/connectors/oauth/callback over HTTP and escapes errors', async () => {
    const repository = new InMemoryBotsRepository();
    const ctx = await buildServer({
      env: parseServerEnv({
        NODE_ENV: 'test',
        SESSION_SECRET: 'test-session-secret-123456',
        ENABLE_DEV_LOGIN: 'true',
      }),
      repository,
    });
    cleanups.push(async () => {
      await ctx.app.close();
    });

    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/connectors/oauth/callback?state=invalid&error=%3Cscript%3E',
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).not.toContain('<script>alert');
  });

  it('validates redirect URI derivation', () => {
    expect(
      resolveOAuthRedirectUri({
        clientOrigin: 'http://localhost:5173',
        allowInsecureLocalhost: true,
      }),
    ).toBe('http://localhost:5173/api/connectors/oauth/callback');

    expect(() =>
      resolveOAuthRedirectUri({
        publicBaseUrl: 'http://127.0.0.1:3000',
        allowInsecureLocalhost: false,
      }),
    ).toThrow(ConnectorValidationError);
  });

  it('auto-detects none, oauth2, and static token auth modes from unauthenticated probe', async () => {
    const oauthMock = createMockOAuthFetch({
      baseUrl: 'https://mcp.auto.example',
    });
    const oauthFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (new URL(url).pathname === '/mcp') {
        return new Response('Unauthorized', {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="https://mcp.auto.example/.well-known/oauth-protected-resource/mcp"',
          },
        });
      }
      return oauthMock.fetchFn(input, init);
    };
    expect(
      await detectRemoteMcpAuthType('https://mcp.auto.example/mcp', true, oauthFetch),
    ).toBe('oauth2');

    const openFetch: FetchLike = async () =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
        status: 200,
      });
    expect(
      await detectRemoteMcpAuthType('https://mcp.open.example/mcp', true, openFetch),
    ).toBe('none');

    const tokenFetch: FetchLike = async () =>
      new Response('Unauthorized', { status: 401 });
    expect(
      await detectRemoteMcpAuthType('https://mcp.token.example/mcp', true, tokenFetch),
    ).toBe('token');
  });

  it('handleCallback with mountBotId awaits lease release for all mounted Bots before any broadcast', async () => {
    const repository = new InMemoryBotsRepository();
    const key = deriveConnectorEncryptionKey('oauth-callback-sbb-secret-16chars');
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'oauth-callback-sbb@example.com',
      passwordHash: 'hash',
      displayName: 'OAuth Callback Order',
    });
    const { bot: existingMountedBot } = await repository.createDerivedBot({
      userId: user.id,
      name: 'Existing Mounted Bot',
      systemPrompt: 'Already mounted.',
    });
    const { bot: unmountedBot } = await repository.createDerivedBot({
      userId: user.id,
      name: 'Unmounted Bot',
      systemPrompt: 'Not mounted.',
    });

    const mock = createMockOAuthFetch({
      baseUrl: 'https://mcp.callback-order.example',
    });
    const trace: string[] = [];
    const registry = {
      broadcastToUser: (_userId: string, event: string) => {
        trace.push(`broadcast:${event}`);
        return 1;
      },
    } as unknown as WsConnectionRegistry;

    const service = new ConnectorOAuthService({
      repository,
      registry,
      encryptionKey: key,
      allowInsecureLocalhost: true,
      fetchFn: mock.fetchFn,
      onBotMounted: async (botId) => {
        await Promise.resolve();
        if (botId === existingMountedBot.id) {
          await Promise.resolve();
        }
        trace.push(`release:${botId}`);
      },
    });

    const created = await repository.createConnector({
      userId: user.id,
      name: 'Shared OAuth MCP',
      slug: 'shared_oauth_mcp',
      transport: 'http',
      url: 'https://mcp.callback-order.example/mcp',
      authType: 'oauth2',
      oauthStatus: 'none',
      encryptedHeaders: '',
      headerKeys: [],
      approvalMode: 'write_only',
      enabled: true,
    });
    await repository.setBotConnectors(existingMountedBot.id, user.id, [created.id]);

    const [record] = await repository.listConnectorRecordsByIds(user.id, [
      created.id,
    ]);
    const started = await service.startAuthorizationFlow({
      userId: user.id,
      connector: record!,
      mountBotId: defaultBot.id,
    });
    mock.recordChallenge(started.authorizationUrl);

    trace.length = 0;
    const result = await service.handleCallback({
      state: started.state,
      code: 'auth_code_123',
    });

    expect(result.ok).toBe(true);
    expect(
      (await repository.findBotByIdForUser(defaultBot.id, user.id))?.connectorIds,
    ).toEqual([created.id]);
    expect(trace).not.toContain(`release:${unmountedBot.id}`);

    const releaseDefaultIdx = trace.indexOf(`release:${defaultBot.id}`);
    const releaseExistingIdx = trace.indexOf(`release:${existingMountedBot.id}`);
    const botsBroadcastIdx = trace.indexOf('broadcast:bots.updated');
    const connectorsBroadcastIdx = trace.indexOf('broadcast:connectors.updated');
    const oauthCompletedIdx = trace.indexOf(
      'broadcast:connectors.oauth.completed',
    );

    expect(releaseDefaultIdx).toBeGreaterThan(-1);
    expect(releaseExistingIdx).toBeGreaterThan(-1);
    expect(botsBroadcastIdx).toBeGreaterThan(-1);
    expect(connectorsBroadcastIdx).toBeGreaterThan(-1);
    expect(oauthCompletedIdx).toBeGreaterThan(-1);

    const lastReleaseIdx = Math.max(releaseDefaultIdx, releaseExistingIdx);
    expect(lastReleaseIdx).toBeLessThan(botsBroadcastIdx);
    expect(lastReleaseIdx).toBeLessThan(connectorsBroadcastIdx);
    expect(lastReleaseIdx).toBeLessThan(oauthCompletedIdx);
  });
});
