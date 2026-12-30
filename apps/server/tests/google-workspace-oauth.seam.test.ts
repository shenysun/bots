import type { AddressInfo } from 'node:net';
import {
  ConnectorsOAuthStartResultSchema,
  type WsResFrame,
} from '@bots/protocol';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildServer } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { parseServerEnv } from '../src/config/env.js';
import {
  decryptConnectorSecretJson,
  deriveConnectorEncryptionKey,
} from '../src/connectors/crypto.js';
import type { StoredConnectorOAuthState } from '../src/connectors/oauth-helpers.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

const CALENDAR_MCP_URL = 'https://calendarmcp.googleapis.com/mcp/v1self';
const CALENDAR_READONLY_SCOPE =
  'https://www.googleapis.com/auth/calendar.readonly';
const CALENDAR_READWRITE_SCOPE =
  'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly';
const SERVER_CLIENT_ID = 'server-gws-client.apps.googleusercontent.com';
const SERVER_CLIENT_SECRET = 'super-secret-server-gws-value';
const SESSION_SECRET = 'google-oauth-seam-secret-123456';

interface TokenRequestCapture {
  readonly grantType: string | null;
  readonly clientId: string | null;
  readonly clientSecret: string | null;
  readonly resource: string | null;
  readonly refreshToken: string | null;
}

interface RevokeRequestCapture {
  readonly token: string | null;
  readonly clientId: string | null;
  readonly clientSecret: string | null;
}

interface MockGoogleOAuthOptions {
  readonly resourceUrl?: string;
  readonly scopesSupported?: readonly string[];
  readonly omitRefreshToken?: boolean;
  readonly grantedScope?: string;
  readonly initialExpiresInSec?: number;
  readonly failRefresh?: boolean;
  readonly onRefreshTokenRequest?: () => Promise<void>;
  readonly onAuthCodeExchange?: () => void;
}

function extractClientCredentials(
  headers: Headers,
  form: URLSearchParams,
): { clientId: string | null; clientSecret: string | null } {
  const authHeader = headers.get('authorization');
  if (authHeader?.startsWith('Basic ')) {
    const decoded = Buffer.from(
      authHeader.slice('Basic '.length),
      'base64',
    ).toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep !== -1) {
      return {
        clientId: decodeURIComponent(decoded.slice(0, sep)),
        clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
      };
    }
  }
  return {
    clientId: form.get('client_id'),
    clientSecret: form.get('client_secret'),
  };
}

function createMockGoogleOAuthFetch(initialOpts: MockGoogleOAuthOptions = {}) {
  const opts = { ...initialOpts };
  let tokenExchangeCount = 0;
  let refreshCount = 0;
  let dcrAttemptCount = 0;
  const tokenRequests: TokenRequestCapture[] = [];
  const revokeRequests: RevokeRequestCapture[] = [];

  const fetchFn: FetchLike = async (input, init) => {
    const parsed = new URL(typeof input === 'string' ? input : input.toString());

    if (
      parsed.hostname === 'calendarmcp.googleapis.com' &&
      parsed.pathname.startsWith('/.well-known/oauth-protected-resource')
    ) {
      return Response.json({
        resource: opts.resourceUrl ?? CALENDAR_MCP_URL,
        authorization_servers: ['https://accounts.google.com'],
        scopes_supported: opts.scopesSupported ?? [
          'https://www.googleapis.com/auth/calendar.readonly',
          'https://www.googleapis.com/auth/calendar.events',
        ],
      });
    }

    if (
      parsed.hostname === 'accounts.google.com' &&
      (parsed.pathname === '/.well-known/oauth-authorization-server' ||
        parsed.pathname === '/.well-known/openid-configuration')
    ) {
      return Response.json({
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        revocation_endpoint: 'https://oauth2.googleapis.com/revoke',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: [
          'client_secret_post',
          'client_secret_basic',
        ],
      });
    }

    if (parsed.pathname.includes('register')) {
      dcrAttemptCount += 1;
      return new Response('Forbidden', { status: 403 });
    }

    if (
      parsed.hostname === 'oauth2.googleapis.com' &&
      parsed.pathname === '/token'
    ) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const creds = extractClientCredentials(new Headers(init?.headers), form);
      const grantType = form.get('grant_type');
      tokenRequests.push({
        grantType,
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        resource: form.get('resource'),
        refreshToken: form.get('refresh_token'),
      });

      if (grantType === 'authorization_code') {
        tokenExchangeCount += 1;
        opts.onAuthCodeExchange?.();
        return Response.json({
          access_token: `gws_access_${tokenExchangeCount}`,
          ...(opts.omitRefreshToken
            ? {}
            : { refresh_token: `gws_refresh_${tokenExchangeCount}` }),
          token_type: 'Bearer',
          expires_in: opts.initialExpiresInSec ?? 3600,
          ...(opts.grantedScope !== undefined
            ? { scope: opts.grantedScope }
            : {}),
        });
      }

      if (grantType === 'refresh_token') {
        refreshCount += 1;
        if (opts.onRefreshTokenRequest) {
          await opts.onRefreshTokenRequest();
        }
        if (opts.failRefresh) {
          return Response.json(
            { error: 'invalid_grant', error_description: 'Token revoked' },
            { status: 400 },
          );
        }
        return Response.json({
          access_token: `gws_refreshed_${refreshCount}`,
          token_type: 'Bearer',
          expires_in: 3600,
        });
      }
    }

    if (
      parsed.hostname === 'oauth2.googleapis.com' &&
      parsed.pathname === '/revoke'
    ) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      revokeRequests.push({
        token: form.get('token'),
        clientId: form.get('client_id'),
        clientSecret: form.get('client_secret'),
      });
      return new Response('', { status: 200 });
    }

    return new Response('Not Found', { status: 404 });
  };

  return {
    fetchFn,
    opts,
    tokenRequests,
    revokeRequests,
    getCounts: () => ({ tokenExchangeCount, refreshCount, dcrAttemptCount }),
  };
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function bootTestServerWithWs(options: {
  repository?: InMemoryBotsRepository;
  envOverrides?: Record<string, string | undefined>;
  fetchFn: FetchLike;
}) {
  const repository = options.repository ?? new InMemoryBotsRepository();
  const password = 'password123';
  const existingUser = await repository.findUserByEmail('gws-oauth@example.com');
  const user =
    existingUser ??
    (
      await repository.createUserWithDefaultBot({
        email: 'gws-oauth@example.com',
        passwordHash: await hashPassword(password),
        displayName: 'GWS OAuth User',
      })
    ).user;

  const server = await buildServer({
    env: parseServerEnv({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      SESSION_SECRET,
      ENABLE_DEV_LOGIN: 'true',
      CHANNELS_ENABLED: 'false',
      ...options.envOverrides,
    }),
    repository,
    connectorOAuthFetchFn: options.fetchFn,
  });
  await server.app.listen({ host: '127.0.0.1', port: 0 });

  const addr = server.app.server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: user.email, password }),
  });
  const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { cookie: loginRes.headers.get('set-cookie') ?? '' },
  });
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?ticket=${ticket}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  cleanups.push(async () => {
    ws.close();
    await server.app.close();
  });

  const encryptionKey = deriveConnectorEncryptionKey(SESSION_SECRET);
  let reqSeq = 0;
  function callWs(method: string, params: Record<string, unknown>) {
    const id = `req-${++reqSeq}`;
    return new Promise<WsResFrame>((resolve, reject) => {
      const onMessage = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(raw.toString('utf8')) as {
          type?: string;
          id?: string;
        };
        if (frame.type === 'res' && frame.id === id) {
          ws.off('message', onMessage);
          resolve(frame as WsResFrame);
        }
      };
      ws.on('message', onMessage);
      ws.once('error', reject);
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  }

  async function startOAuth(params: Record<string, unknown>) {
    const res = await callWs('connectors.oauth.start', params);
    expect(res.ok).toBe(true);
    return ConnectorsOAuthStartResultSchema.parse(res.ok ? res.data : undefined);
  }

  function runCallback(state: string, code: string) {
    return server.app.inject({
      method: 'GET',
      url: `/api/connectors/oauth/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`,
    });
  }

  async function readStoredState(connectorId: string) {
    const [rec] = await repository.listConnectorRecordsByIds(user.id, [
      connectorId,
    ]);
    return {
      record: rec,
      state: rec?.encryptedOAuthState
        ? decryptConnectorSecretJson<StoredConnectorOAuthState>(
            rec.encryptedOAuthState,
            encryptionKey,
          )
        : null,
    };
  }

  return {
    server,
    repository,
    user,
    callWs,
    startOAuth,
    runCallback,
    readStoredState,
  };
}

const SERVER_GOOGLE_ENV = {
  GOOGLE_WORKSPACE_OAUTH_CLIENT_ID: SERVER_CLIENT_ID,
  GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: SERVER_CLIENT_SECRET,
};

describe('Google Workspace OAuth lifecycle hardening (#238)', () => {
  it('returns OAUTH_CLIENT_NOT_CONFIGURED over WS when Google has neither server defaults nor BYO credentials', async () => {
    const mock = createMockGoogleOAuthFetch();
    const rig = await bootTestServerWithWs({ fetchFn: mock.fetchFn });

    const res = await rig.callWs('connectors.oauth.start', {
      name: 'Google Calendar',
      slug: 'google_calendar',
      url: CALENDAR_MCP_URL,
      scope: CALENDAR_READONLY_SCOPE,
    });

    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('OAUTH_CLIENT_NOT_CONFIGURED');
    expect(mock.getCounts().dcrAttemptCount).toBe(0);
  });

  it('appends access_type=offline and prompt=consent, resolves server_default dynamically, and never persists server clientSecret in DB', async () => {
    const mock = createMockGoogleOAuthFetch({
      grantedScope: CALENDAR_READONLY_SCOPE,
    });
    const rig = await bootTestServerWithWs({
      fetchFn: mock.fetchFn,
      envOverrides: SERVER_GOOGLE_ENV,
    });

    const started = await rig.startOAuth({
      name: 'Google Calendar',
      slug: 'google_calendar',
      url: CALENDAR_MCP_URL,
      scope: CALENDAR_READONLY_SCOPE,
    });

    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.hostname).toBe('accounts.google.com');
    expect(authUrl.searchParams.get('client_id')).toBe(SERVER_CLIENT_ID);
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    expect(authUrl.searchParams.get('scope')).toBe(CALENDAR_READONLY_SCOPE);
    expect(authUrl.searchParams.get('resource')).toBe(CALENDAR_MCP_URL);
    expect(mock.getCounts().dcrAttemptCount).toBe(0);

    // Zero server clientSecret stored immediately after start
    const pending = await rig.readStoredState(started.connector.id);
    expect(JSON.stringify(pending.state)).not.toContain(SERVER_CLIENT_SECRET);
    expect(pending.state?.oauthClientSource).toBe('server_default');
    expect(pending.state?.requestedScope).toBe(CALENDAR_READONLY_SCOPE);
    expect(pending.state?.resourceUrl).toBe(CALENDAR_MCP_URL);

    const cbRes = await rig.runCallback(started.state, 'google_auth_code_1');
    expect(cbRes.statusCode).toBe(200);
    expect(mock.tokenRequests[0]).toMatchObject({
      grantType: 'authorization_code',
      clientId: SERVER_CLIENT_ID,
      clientSecret: SERVER_CLIENT_SECRET,
      resource: CALENDAR_MCP_URL,
    });

    // Zero server clientSecret stored after callback
    const connected = await rig.readStoredState(started.connector.id);
    expect(connected.record?.oauthStatus).toBe('connected');
    expect(JSON.stringify(connected.state)).not.toContain(SERVER_CLIENT_SECRET);
    expect(connected.state?.oauthClientSource).toBe('server_default');
    expect(connected.state?.requestedScope).toBe(CALENDAR_READONLY_SCOPE);
    expect(connected.state?.resourceUrl).toBe(CALENDAR_MCP_URL);
    expect(connected.state?.tokens?.refresh_token).toBe('gws_refresh_1');
  });

  it('reuses persisted requestedScope on re-auth without escalating to scopes_supported, and honors BYO clientId/clientSecret override precedence', async () => {
    const byoClientId = 'user-byo-client.apps.googleusercontent.com';
    const byoClientSecret = 'user-byo-secret-1';
    const mock = createMockGoogleOAuthFetch({
      grantedScope: CALENDAR_READONLY_SCOPE,
    });
    const rig = await bootTestServerWithWs({
      fetchFn: mock.fetchFn,
      envOverrides: SERVER_GOOGLE_ENV,
    });

    const started1 = await rig.startOAuth({
      name: 'Google Calendar',
      slug: 'google_calendar',
      url: CALENDAR_MCP_URL,
      scope: CALENDAR_READONLY_SCOPE,
      clientId: byoClientId,
      clientSecret: byoClientSecret,
    });
    expect(new URL(started1.authorizationUrl).searchParams.get('client_id')).toBe(
      byoClientId,
    );
    expect((await rig.runCallback(started1.state, 'byo_code_1')).statusCode).toBe(
      200,
    );
    expect(mock.tokenRequests[0]).toMatchObject({
      clientId: byoClientId,
      clientSecret: byoClientSecret,
    });

    const afterCb1 = await rig.readStoredState(started1.connector.id);
    expect(afterCb1.state?.oauthClientSource).toBe('user_provided');
    expect(afterCb1.state?.clientInformation).toMatchObject({
      client_id: byoClientId,
      client_secret: byoClientSecret,
    });

    // Re-auth without scope or clientId reuses persisted read_only scope & BYO client
    const started2 = await rig.startOAuth({
      connectorId: started1.connector.id,
    });
    const authUrl2 = new URL(started2.authorizationUrl);
    expect(authUrl2.searchParams.get('scope')).toBe(CALENDAR_READONLY_SCOPE);
    expect(authUrl2.searchParams.get('client_id')).toBe(byoClientId);

    // Explicit scope override updates requestedScope
    const started3 = await rig.startOAuth({
      connectorId: started1.connector.id,
      scope: CALENDAR_READWRITE_SCOPE,
    });
    expect(new URL(started3.authorizationUrl).searchParams.get('scope')).toBe(
      CALENDAR_READWRITE_SCOPE,
    );
  });

  it('resolves live server_default credentials dynamically on refresh and revoke (supports secret rotation and fails with OAUTH_CLIENT_NOT_CONFIGURED if removed)', async () => {
    const repository = new InMemoryBotsRepository();
    const initialSecret = 'server-secret-v1';
    const rotatedSecret = 'server-secret-v2';
    const mock = createMockGoogleOAuthFetch({
      initialExpiresInSec: 10,
      grantedScope: CALENDAR_READONLY_SCOPE,
    });

    const rig1 = await bootTestServerWithWs({
      repository,
      fetchFn: mock.fetchFn,
      envOverrides: {
        GOOGLE_WORKSPACE_OAUTH_CLIENT_ID: SERVER_CLIENT_ID,
        GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: initialSecret,
      },
    });
    const started = await rig1.startOAuth({
      name: 'Google Calendar',
      slug: 'google_calendar',
      url: CALENDAR_MCP_URL,
      scope: CALENDAR_READONLY_SCOPE,
    });
    expect((await rig1.runCallback(started.state, 'rot_code_1')).statusCode).toBe(
      200,
    );
    const { record: expiringRecord } = await rig1.readStoredState(
      started.connector.id,
    );

    // Server 2 boots with rotated secret v2 against same DB
    const rig2 = await bootTestServerWithWs({
      repository,
      fetchFn: mock.fetchFn,
      envOverrides: {
        GOOGLE_WORKSPACE_OAUTH_CLIENT_ID: SERVER_CLIENT_ID,
        GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: rotatedSecret,
      },
    });
    const headers = await rig2.server.connectorOAuthService.resolveConnectorHeaders(
      expiringRecord!,
    );
    expect(headers.Authorization).toBe('Bearer gws_refreshed_1');
    expect(
      mock.tokenRequests.find((r) => r.grantType === 'refresh_token'),
    ).toMatchObject({
      clientId: SERVER_CLIENT_ID,
      clientSecret: rotatedSecret,
      resource: CALENDAR_MCP_URL,
      refreshToken: 'gws_refresh_1',
    });

    const afterRefresh = await rig2.readStoredState(started.connector.id);
    expect(JSON.stringify(afterRefresh.state)).not.toContain(initialSecret);
    expect(JSON.stringify(afterRefresh.state)).not.toContain(rotatedSecret);

    // Server 3 boots WITHOUT Google credentials -> refresh throws OAUTH_CLIENT_NOT_CONFIGURED
    const rig3 = await bootTestServerWithWs({
      repository,
      fetchFn: mock.fetchFn,
    });
    await expect(
      rig3.server.connectorOAuthService.resolveConnectorHeaders({
        ...afterRefresh.record!,
        encryptedOAuthState: expiringRecord!.encryptedOAuthState,
      }),
    ).rejects.toMatchObject({
      name: 'ConnectorOAuthError',
      code: 'OAUTH_CLIENT_NOT_CONFIGURED',
    });

    // Revoking on Server 2 sends live rotatedSecret to revocation_endpoint
    const revokeRes = await rig2.callWs('connectors.oauth.revoke', {
      connectorId: started.connector.id,
    });
    expect(revokeRes.ok).toBe(true);
    expect(mock.revokeRequests).toEqual([
      {
        token: 'gws_refresh_1',
        clientId: SERVER_CLIENT_ID,
        clientSecret: rotatedSecret,
      },
    ]);
  });

  it('preserves existing refresh_token on Google callback only when (authServer, resourceUrl, clientId, requestedScope) match, otherwise fails with recovery guidance', async () => {
    const mock = createMockGoogleOAuthFetch({
      omitRefreshToken: true,
      grantedScope: CALENDAR_READONLY_SCOPE,
    });
    const rig = await bootTestServerWithWs({
      fetchFn: mock.fetchFn,
      envOverrides: SERVER_GOOGLE_ENV,
    });

    // 1. First-time auth omitting refresh_token fails with recovery guidance
    const first = await rig.startOAuth({
      name: 'Google Calendar',
      slug: 'google_calendar',
      url: CALENDAR_MCP_URL,
      scope: CALENDAR_READONLY_SCOPE,
    });
    const firstCb = await rig.runCallback(first.state, 'no_refresh_initial');
    expect(firstCb.statusCode).toBe(400);
    expect(firstCb.body).toContain('refresh_token');
    expect(firstCb.body).toContain('myaccount.google.com/permissions');
    expect((await rig.readStoredState(first.connector.id)).record?.oauthStatus).toBe(
      'error',
    );

    // 2. Normal auth WITH refresh_token succeeds
    mock.opts.omitRefreshToken = false;
    const good = await rig.startOAuth({ connectorId: first.connector.id });
    expect((await rig.runCallback(good.state, 'with_refresh')).statusCode).toBe(
      200,
    );
    const savedRefresh = (await rig.readStoredState(first.connector.id)).state
      ?.tokens?.refresh_token;
    expect(savedRefresh).toBeTruthy();

    // 3. Matching re-auth omitting refresh_token preserves prior refresh_token
    mock.opts.omitRefreshToken = true;
    const match = await rig.startOAuth({ connectorId: first.connector.id });
    expect((await rig.runCallback(match.state, 'reauth_same')).statusCode).toBe(
      200,
    );
    const afterMatch = await rig.readStoredState(first.connector.id);
    expect(afterMatch.record?.oauthStatus).toBe('connected');
    expect(afterMatch.state?.tokens?.refresh_token).toBe(savedRefresh);

    // 4. Changed scope omitting refresh_token fails with recovery guidance
    mock.opts.grantedScope = CALENDAR_READWRITE_SCOPE;
    const diffScope = await rig.startOAuth({
      connectorId: first.connector.id,
      scope: CALENDAR_READWRITE_SCOPE,
    });
    const diffScopeCb = await rig.runCallback(
      diffScope.state,
      'reauth_diff_scope',
    );
    expect(diffScopeCb.statusCode).toBe(400);
    expect(diffScopeCb.body).toContain('refresh_token');

    // 5. Changed clientId omitting refresh_token fails with recovery guidance
    mock.opts.grantedScope = CALENDAR_READONLY_SCOPE;
    const diffClient = await rig.startOAuth({
      connectorId: first.connector.id,
      scope: CALENDAR_READONLY_SCOPE,
      clientId: 'different-client.apps.googleusercontent.com',
      clientSecret: 'different-secret',
    });
    const diffClientCb = await rig.runCallback(
      diffClient.state,
      'reauth_diff_client',
    );
    expect(diffClientCb.statusCode).toBe(400);
    expect(diffClientCb.body).toContain('refresh_token');
  });

  it('detects partial granted scopes from Google and rejects the callback with clear missing-scope error', async () => {
    const mock = createMockGoogleOAuthFetch({
      grantedScope: CALENDAR_READONLY_SCOPE,
    });
    const rig = await bootTestServerWithWs({
      fetchFn: mock.fetchFn,
      envOverrides: SERVER_GOOGLE_ENV,
    });

    const started = await rig.startOAuth({
      name: 'Google Calendar',
      slug: 'google_calendar',
      url: CALENDAR_MCP_URL,
      scope: CALENDAR_READWRITE_SCOPE,
    });
    const cbRes = await rig.runCallback(started.state, 'partial_scope_code');
    expect(cbRes.statusCode).toBe(400);
    expect(cbRes.body).toContain(
      'https://www.googleapis.com/auth/calendar.events',
    );
    expect(
      (await rig.readStoredState(started.connector.id)).record?.oauthStatus,
    ).toBe('error');
  });

  it('serializes callback token persistence against in-flight refresh and prevents stale refresh writes from overwriting newer callback tokens', async () => {
    const mock = createMockGoogleOAuthFetch({
      initialExpiresInSec: 10,
      grantedScope: CALENDAR_READONLY_SCOPE,
    });
    const rig = await bootTestServerWithWs({
      fetchFn: mock.fetchFn,
      envOverrides: SERVER_GOOGLE_ENV,
    });

    const started1 = await rig.startOAuth({
      name: 'Google Calendar',
      slug: 'google_calendar',
      url: CALENDAR_MCP_URL,
      scope: CALENDAR_READONLY_SCOPE,
    });
    expect((await rig.runCallback(started1.state, 'init_code')).statusCode).toBe(
      200,
    );

    mock.opts.initialExpiresInSec = 3600;
    const started2 = await rig.startOAuth({
      connectorId: started1.connector.id,
    });
    const { record: pendingRec } = await rig.readStoredState(
      started1.connector.id,
    );
    const expiringConnected = {
      ...pendingRec!,
      oauthStatus: 'connected' as const,
    };

    const refreshEntered = createDeferred();
    const releaseRefresh = createDeferred();
    const authCodeExchanged = createDeferred();
    mock.opts.onRefreshTokenRequest = async () => {
      refreshEntered.resolve();
      await releaseRefresh.promise;
    };
    mock.opts.onAuthCodeExchange = () => authCodeExchanged.resolve();

    const refreshPromise =
      rig.server.connectorOAuthService.resolveConnectorHeaders(
        expiringConnected,
      );
    await refreshEntered.promise;

    let callbackSettled = false;
    const callbackPromise = rig.runCallback(started2.state, 'newer_code').then(
      (res) => {
        callbackSettled = true;
        return res;
      },
    );
    await authCodeExchanged.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(callbackSettled).toBe(false);

    releaseRefresh.resolve();
    const [refreshHeaders, cb2] = await Promise.all([
      refreshPromise,
      callbackPromise,
    ]);
    expect(cb2.statusCode).toBe(200);
    expect(refreshHeaders.Authorization).toMatch(/^Bearer gws_/);

    const final = await rig.readStoredState(started1.connector.id);
    expect(final.record?.oauthStatus).toBe('connected');
    expect(final.state?.tokens?.access_token).toBe('gws_access_2');
    expect(final.state?.tokens?.refresh_token).toBe('gws_refresh_2');

    const nextHeaders =
      await rig.server.connectorOAuthService.resolveConnectorHeaders(
        final.record!,
      );
    expect(nextHeaders.Authorization).toBe('Bearer gws_access_2');
  });

  it('prevents a stale failed in-flight refresh from marking a newer callback connector as expired', async () => {
    const mock = createMockGoogleOAuthFetch({
      initialExpiresInSec: 10,
      grantedScope: CALENDAR_READONLY_SCOPE,
    });
    const rig = await bootTestServerWithWs({
      fetchFn: mock.fetchFn,
      envOverrides: SERVER_GOOGLE_ENV,
    });

    const started1 = await rig.startOAuth({
      name: 'Google Calendar',
      slug: 'google_calendar',
      url: CALENDAR_MCP_URL,
      scope: CALENDAR_READONLY_SCOPE,
    });
    await rig.runCallback(started1.state, 'init_code');

    mock.opts.initialExpiresInSec = 3600;
    const started2 = await rig.startOAuth({
      connectorId: started1.connector.id,
    });
    const { record: pendingRec } = await rig.readStoredState(
      started1.connector.id,
    );

    const refreshEntered = createDeferred();
    const releaseRefresh = createDeferred();
    const authCodeExchanged = createDeferred();
    mock.opts.failRefresh = true;
    mock.opts.onRefreshTokenRequest = async () => {
      refreshEntered.resolve();
      await releaseRefresh.promise;
    };
    mock.opts.onAuthCodeExchange = () => authCodeExchanged.resolve();

    const refreshPromise = rig.server.connectorOAuthService
      .resolveConnectorHeaders({
        ...pendingRec!,
        oauthStatus: 'connected' as const,
      })
      .catch((err) => err);
    await refreshEntered.promise;

    const callbackPromise = rig.runCallback(started2.state, 'newer_code');
    await authCodeExchanged.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    releaseRefresh.resolve();
    const [refreshErr, cb2] = await Promise.all([
      refreshPromise,
      callbackPromise,
    ]);
    expect(refreshErr).toBeInstanceOf(Error);
    expect(cb2.statusCode).toBe(200);

    const final = await rig.readStoredState(started1.connector.id);
    expect(final.record?.oauthStatus).toBe('connected');
    expect(final.state?.tokens?.access_token).toBe('gws_access_2');
  });
});
