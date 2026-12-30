import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { describe, expect, it } from 'vitest';
import {
  decryptConnectorSecretJson,
  deriveConnectorEncryptionKey,
} from '../src/connectors/crypto.js';
import type { StoredConnectorOAuthState } from '../src/connectors/oauth-helpers.js';
import {
  ConnectorOAuthError,
  ConnectorOAuthService,
} from '../src/connectors/oauth-service.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import type { McpConnectorRecord } from '../src/repositories/types.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

const CALENDAR_MCP_URL = 'https://calendarmcp.googleapis.com/mcp/v1self';
const CALENDAR_READONLY_SCOPE =
  'https://www.googleapis.com/auth/calendar.readonly';
const CALENDAR_READWRITE_SCOPE =
  'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly';
const SERVER_CLIENT_ID = 'server-gws-client.apps.googleusercontent.com';
const SERVER_CLIENT_SECRET = 'super-secret-server-gws-value';
const ENCRYPTION_KEY = deriveConnectorEncryptionKey(
  'google-oauth-races-seam-secret-1234',
);

interface MockGoogleOpts {
  initialExpiresInSec?: number;
  omitRefreshToken?: boolean;
  grantedScope?: string;
  onRefreshTokenRequest?: (count: number) => Promise<void>;
  onAuthCodeExchange?: (count: number) => Promise<void> | void;
  onRevokeRequest?: () => Promise<void>;
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function createMockGoogleFetch(initial: MockGoogleOpts = {}) {
  const opts: MockGoogleOpts = { ...initial };
  let exchangeCount = 0;
  let refreshCount = 0;
  const tokenRequests: Array<{
    grantType: string | null;
    clientId: string | null;
    clientSecret: string | null;
    refreshToken: string | null;
  }> = [];

  const fetchFn: FetchLike = async (input, init) => {
    const parsed = new URL(typeof input === 'string' ? input : input.toString());
    if (
      parsed.hostname === 'calendarmcp.googleapis.com' &&
      parsed.pathname.startsWith('/.well-known/oauth-protected-resource')
    ) {
      return Response.json({
        resource: CALENDAR_MCP_URL,
        authorization_servers: ['https://accounts.google.com'],
        scopes_supported: [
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
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      });
    }
    if (
      parsed.hostname === 'oauth2.googleapis.com' &&
      parsed.pathname === '/token'
    ) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const grantType = form.get('grant_type');
      tokenRequests.push({
        grantType,
        clientId: form.get('client_id'),
        clientSecret: form.get('client_secret'),
        refreshToken: form.get('refresh_token'),
      });
      if (grantType === 'authorization_code') {
        exchangeCount += 1;
        await opts.onAuthCodeExchange?.(exchangeCount);
        return Response.json({
          access_token: `gws_access_${exchangeCount}`,
          ...(opts.omitRefreshToken
            ? {}
            : { refresh_token: `gws_refresh_${exchangeCount}` }),
          token_type: 'Bearer',
          expires_in: opts.initialExpiresInSec ?? 3600,
          ...(opts.grantedScope !== undefined
            ? { scope: opts.grantedScope }
            : {}),
        });
      }
      if (grantType === 'refresh_token') {
        refreshCount += 1;
        await opts.onRefreshTokenRequest?.(refreshCount);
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
      await opts.onRevokeRequest?.();
      return new Response('', { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };

  return {
    fetchFn,
    opts,
    tokenRequests,
    getCounts: () => ({ exchangeCount, refreshCount }),
  };
}

async function setupHarness(options: {
  mockOpts?: MockGoogleOpts;
  serverDefaultClient?: boolean;
  repository?: InMemoryBotsRepository;
} = {}) {
  const repository = options.repository ?? new InMemoryBotsRepository();
  const registry = new WsConnectionRegistry();
  const { user } = await repository.createUserWithDefaultBot({
    email: 'oauth-races@example.com',
    passwordHash: 'hash',
    displayName: 'OAuth Races',
  });
  const mock = createMockGoogleFetch(options.mockOpts);
  const service = new ConnectorOAuthService({
    repository,
    registry,
    encryptionKey: ENCRYPTION_KEY,
    allowInsecureLocalhost: true,
    publicBaseUrl: 'https://bots.example.com',
    ...(options.serverDefaultClient !== false
      ? {
          googleWorkspaceOAuthClient: {
            clientId: SERVER_CLIENT_ID,
            clientSecret: SERVER_CLIENT_SECRET,
          },
        }
      : {}),
    fetchFn: mock.fetchFn,
  });

  const created = await repository.createConnector({
    userId: user.id,
    name: 'Google Calendar',
    slug: 'google_calendar',
    transport: 'http',
    url: CALENDAR_MCP_URL,
    authType: 'oauth2',
    oauthStatus: 'none',
    encryptedHeaders: '',
    headerKeys: [],
    approvalMode: 'write_only',
    enabled: true,
  });

  async function readRecord(): Promise<{
    record: McpConnectorRecord;
    state: StoredConnectorOAuthState;
  }> {
    const [rec] = await repository.listConnectorRecordsByIds(user.id, [
      created.id,
    ]);
    const state = rec?.encryptedOAuthState
      ? (decryptConnectorSecretJson<StoredConnectorOAuthState>(
          rec.encryptedOAuthState,
          ENCRYPTION_KEY,
        ) ?? {})
      : {};
    return { record: rec!, state };
  }

  return { repository, user, connectorId: created.id, service, mock, readRecord };
}

describe('Google Workspace OAuth concurrency & state serialization races', () => {
  it('stale refresh waiting on a failing callback does not overwrite error status back to connected', async () => {
    const listHook = {
      onNextRead: undefined as (() => Promise<void>) | undefined,
    };
    const repository = new InMemoryBotsRepository();
    const origList = repository.listConnectorRecordsByIds.bind(repository);
    repository.listConnectorRecordsByIds = async (userId, ids) => {
      const hook = listHook.onNextRead;
      if (hook) {
        listHook.onNextRead = undefined;
        await hook();
      }
      return origList(userId, ids);
    };

    const h = await setupHarness({
      repository,
      mockOpts: {
        initialExpiresInSec: 10,
        grantedScope: CALENDAR_READONLY_SCOPE,
      },
    });

    // Initial connect with short-lived token
    const { record: initRec } = await h.readRecord();
    const started1 = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: initRec,
      scope: CALENDAR_READONLY_SCOPE,
    });
    expect(
      (await h.service.handleCallback({ state: started1.state, code: 'c1' }))
        .ok,
    ).toBe(true);

    const { record: expiringConnected } = await h.readRecord();
    expect(expiringConnected.oauthStatus).toBe('connected');

    // Start a read_write re-auth whose callback will fail inside callback lock (missing refresh_token on scope change)
    h.mock.opts.omitRefreshToken = true;
    h.mock.opts.grantedScope = CALENDAR_READWRITE_SCOPE;
    const started2 = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: expiringConnected,
      scope: CALENDAR_READWRITE_SCOPE,
    });

    // Pause callback while it holds callbackWriteLock, then launch a refresh that waits on the lock
    const lockEntered = createDeferred();
    const releaseCallback = createDeferred();
    listHook.onNextRead = async () => {
      lockEntered.resolve();
      await releaseCallback.promise;
    };

    const callbackPromise = h.service.handleCallback({
      state: started2.state,
      code: 'c2_fail',
    });
    await lockEntered.promise;

    const refreshPromise = h.service
      .resolveConnectorHeaders(expiringConnected)
      .catch((err) => err);
    await new Promise<void>((r) => setImmediate(r));

    releaseCallback.resolve();
    const [cbResult, refreshResult] = await Promise.all([
      callbackPromise,
      refreshPromise,
    ]);

    expect(cbResult.ok).toBe(false);
    expect(refreshResult).toBeInstanceOf(ConnectorOAuthError);
    expect(h.mock.getCounts().refreshCount).toBe(0);

    const final = await h.readRecord();
    expect(final.record.oauthStatus).toBe('error');
  });

  it('a second refresh racing right after Refresh 1 completes cannot overwrite newer callback tokens', async () => {
    const h = await setupHarness({
      mockOpts: {
        initialExpiresInSec: 10,
        grantedScope: CALENDAR_READONLY_SCOPE,
      },
    });

    const { record: initRec } = await h.readRecord();
    const started1 = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: initRec,
      scope: CALENDAR_READONLY_SCOPE,
    });
    expect(
      (await h.service.handleCallback({ state: started1.state, code: 'c1' }))
        .ok,
    ).toBe(true);

    const { record: expiringConnected } = await h.readRecord();
    h.mock.opts.initialExpiresInSec = 3600;
    const started2 = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: expiringConnected,
      scope: CALENDAR_READONLY_SCOPE,
    });
    const { record: pendingRec } = await h.readRecord();
    const staleConnected = { ...pendingRec, oauthStatus: 'connected' as const };

    const refresh1Entered = createDeferred();
    const releaseRefresh1 = createDeferred();
    const refresh2Entered = createDeferred();
    const releaseRefresh2 = createDeferred();
    const exchangeDone = createDeferred();

    h.mock.opts.onRefreshTokenRequest = async (count) => {
      if (count === 1) {
        refresh1Entered.resolve();
        await releaseRefresh1.promise;
      } else if (count === 2) {
        refresh2Entered.resolve();
        await releaseRefresh2.promise;
      }
    };
    h.mock.opts.onAuthCodeExchange = () => {
      exchangeDone.resolve();
    };

    // Refresh 1 enters HTTP call
    const refresh1Promise = h.service.resolveConnectorHeaders(staleConnected);
    await refresh1Entered.promise;

    // Callback completes code exchange and waits for Refresh 1
    const callbackPromise = h.service.handleCallback({
      state: started2.state,
      code: 'c2_newer',
    });
    await exchangeDone.promise;
    await new Promise<void>((r) => setImmediate(r));

    // As soon as Refresh 1 resolves, immediately fire Refresh 2 with the stale expiring snapshot
    let refresh2Promise: Promise<Record<string, string>> | undefined;
    const raceLauncher = refresh1Promise.then(() => {
      refresh2Promise = h.service.resolveConnectorHeaders(staleConnected);
    });

    releaseRefresh1.resolve();
    await raceLauncher;
    releaseRefresh2.resolve();

    const [cbResult, refresh2Headers] = await Promise.all([
      callbackPromise,
      refresh2Promise!,
    ]);
    expect(cbResult.ok).toBe(true);
    expect(refresh2Headers.Authorization).toBe('Bearer gws_access_2');

    const final = await h.readRecord();
    expect(final.record.oauthStatus).toBe('connected');
    expect(final.state.tokens?.access_token).toBe('gws_access_2');
    expect(final.state.tokens?.refresh_token).toBe('gws_refresh_2');
  });

  it('revokeAuthorization serializes against concurrent refresh and callback so status stays none', async () => {
    const h = await setupHarness({
      mockOpts: {
        initialExpiresInSec: 10,
        grantedScope: CALENDAR_READONLY_SCOPE,
      },
    });

    const { record: initRec } = await h.readRecord();
    const started1 = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: initRec,
      scope: CALENDAR_READONLY_SCOPE,
    });
    expect(
      (await h.service.handleCallback({ state: started1.state, code: 'c1' }))
        .ok,
    ).toBe(true);

    const { record: expiringConnected } = await h.readRecord();
    const started2 = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: expiringConnected,
      scope: CALENDAR_READONLY_SCOPE,
    });

    const revokeEntered = createDeferred();
    const releaseRevoke = createDeferred();
    h.mock.opts.onRevokeRequest = async () => {
      revokeEntered.resolve();
      await releaseRevoke.promise;
    };

    const revokePromise = h.service.revokeAuthorization(
      h.user.id,
      h.connectorId,
    );
    await revokeEntered.promise;

    // Launch both a stale refresh and a callback from before revoke while revoke is in flight
    const refreshPromise = h.service
      .resolveConnectorHeaders(expiringConnected)
      .catch((err) => err);
    const cbPromise = h.service.handleCallback({
      state: started2.state,
      code: 'c2_stale_cb',
    });
    await new Promise<void>((r) => setImmediate(r));

    releaseRevoke.resolve();
    const [revoked, refreshRes, cbRes] = await Promise.all([
      revokePromise,
      refreshPromise,
      cbPromise,
    ]);

    expect(revoked?.oauthStatus).toBe('none');
    expect(refreshRes).toBeInstanceOf(ConnectorOAuthError);
    expect(cbRes.ok).toBe(false);

    const final = await h.readRecord();
    expect(final.record.oauthStatus).toBe('none');
    expect(final.state.tokens).toBeUndefined();
  });

  it('startAuthorizationFlow serializes persistence against in-flight refresh so pending status is not overwritten', async () => {
    const h = await setupHarness({
      mockOpts: {
        initialExpiresInSec: 10,
        grantedScope: CALENDAR_READONLY_SCOPE,
      },
    });

    const { record: initRec } = await h.readRecord();
    const started1 = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: initRec,
      scope: CALENDAR_READONLY_SCOPE,
    });
    expect(
      (await h.service.handleCallback({ state: started1.state, code: 'c1' }))
        .ok,
    ).toBe(true);
    const { record: expiringConnected } = await h.readRecord();

    const refreshEntered = createDeferred();
    const releaseRefresh = createDeferred();
    h.mock.opts.onRefreshTokenRequest = async () => {
      refreshEntered.resolve();
      await releaseRefresh.promise;
    };

    const refreshPromise = h.service.resolveConnectorHeaders(expiringConnected);
    await refreshEntered.promise;

    let startSettled = false;
    const startPromise = h.service
      .startAuthorizationFlow({
        userId: h.user.id,
        connector: expiringConnected,
        scope: CALENDAR_READONLY_SCOPE,
      })
      .then((res) => {
        startSettled = true;
        return res;
      });
    // Discovery finishes quickly; start persistence should wait for in-flight refresh
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    expect(startSettled).toBe(false);

    releaseRefresh.resolve();
    await Promise.all([refreshPromise, startPromise]);

    const final = await h.readRecord();
    expect(final.record.oauthStatus).toBe('pending');
  });

  it('failed or cancelled read_write re-auth does not clobber granted read_only scope or BYO clientInformation', async () => {
    const h = await setupHarness({
      mockOpts: {
        grantedScope: CALENDAR_READONLY_SCOPE,
      },
    });

    // 1. Connect initially with read_only scope and BYO credentials
    const { record: initRec } = await h.readRecord();
    const initial = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: initRec,
      scope: CALENDAR_READONLY_SCOPE,
      clientId: 'byo-granted-client',
      clientSecret: 'byo-granted-secret',
    });
    expect(
      (await h.service.handleCallback({ state: initial.state, code: 'c1' })).ok,
    ).toBe(true);

    // 2. Start a read_write re-auth with a different clientId and let callback fail (access_denied)
    const { record: grantedRec } = await h.readRecord();
    const escalatedFail = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: grantedRec,
      scope: CALENDAR_READWRITE_SCOPE,
      clientId: 'byo-ungranted-client',
      clientSecret: 'byo-ungranted-secret',
    });
    expect(
      new URL(escalatedFail.authorizationUrl).searchParams.get('scope'),
    ).toBe(CALENDAR_READWRITE_SCOPE);
    const failedCb = await h.service.handleCallback({
      state: escalatedFail.state,
      error: 'access_denied',
    });
    expect(failedCb.ok).toBe(false);

    // 3. Re-auth without explicit scope or clientId must retain granted read_only scope and BYO client
    const { record: afterFailRec } = await h.readRecord();
    const retryAfterFail = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: afterFailRec,
    });
    const retryUrl = new URL(retryAfterFail.authorizationUrl);
    expect(retryUrl.searchParams.get('scope')).toBe(CALENDAR_READONLY_SCOPE);
    expect(retryUrl.searchParams.get('client_id')).toBe('byo-granted-client');

    // 4. Cancelled read_write re-auth (no callback) must also not escalate subsequent re-auth
    const { record: beforeCancelRec } = await h.readRecord();
    await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: beforeCancelRec,
      scope: CALENDAR_READWRITE_SCOPE,
    });
    const { record: afterCancelRec } = await h.readRecord();
    const retryAfterCancel = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: afterCancelRec,
    });
    expect(
      new URL(retryAfterCancel.authorizationUrl).searchParams.get('scope'),
    ).toBe(CALENDAR_READONLY_SCOPE);
  });

  it('re-authorizing with the same BYO clientId without clientSecret preserves stored client_secret (and does not leak to a different clientId)', async () => {
    const h = await setupHarness({
      serverDefaultClient: false,
      mockOpts: {
        grantedScope: CALENDAR_READONLY_SCOPE,
      },
    });

    const { record: initRec } = await h.readRecord();
    const first = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: initRec,
      scope: CALENDAR_READONLY_SCOPE,
      clientId: 'byo-same-client',
      clientSecret: 'byo-preserved-secret',
    });
    expect(
      (await h.service.handleCallback({ state: first.state, code: 'c1' })).ok,
    ).toBe(true);
    expect(h.mock.tokenRequests[0]).toMatchObject({
      clientId: 'byo-same-client',
      clientSecret: 'byo-preserved-secret',
    });

    // Re-auth passing SAME clientId without clientSecret -> must preserve stored secret
    const { record: connectedRec } = await h.readRecord();
    const sameClientReauth = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: connectedRec,
      clientId: 'byo-same-client',
    });
    expect(
      (
        await h.service.handleCallback({
          state: sameClientReauth.state,
          code: 'c2',
        })
      ).ok,
    ).toBe(true);
    expect(h.mock.tokenRequests[1]).toMatchObject({
      clientId: 'byo-same-client',
      clientSecret: 'byo-preserved-secret',
    });

    // Re-auth passing DIFFERENT clientId without clientSecret -> must NOT copy old secret
    const { record: connectedRec2 } = await h.readRecord();
    const diffClientReauth = await h.service.startAuthorizationFlow({
      userId: h.user.id,
      connector: connectedRec2,
      clientId: 'byo-different-client',
    });
    expect(
      (
        await h.service.handleCallback({
          state: diffClientReauth.state,
          code: 'c3',
        })
      ).ok,
    ).toBe(true);
    expect(h.mock.tokenRequests[2]).toMatchObject({
      clientId: 'byo-different-client',
      clientSecret: null,
    });
  });

  it('revokeAuthorization gracefully wipes local tokens for a server_default connector even after server credentials are removed', async () => {
    const repository = new InMemoryBotsRepository();
    const h1 = await setupHarness({
      repository,
      serverDefaultClient: true,
      mockOpts: { grantedScope: CALENDAR_READONLY_SCOPE },
    });

    const { record: initRec } = await h1.readRecord();
    const started = await h1.service.startAuthorizationFlow({
      userId: h1.user.id,
      connector: initRec,
      scope: CALENDAR_READONLY_SCOPE,
    });
    expect(
      (await h1.service.handleCallback({ state: started.state, code: 'c1' }))
        .ok,
    ).toBe(true);

    // Boot a second service without Google server credentials
    const serviceWithoutServerCreds = new ConnectorOAuthService({
      repository,
      registry: new WsConnectionRegistry(),
      encryptionKey: ENCRYPTION_KEY,
      allowInsecureLocalhost: true,
      publicBaseUrl: 'https://bots.example.com',
      fetchFn: h1.mock.fetchFn,
    });

    const revoked = await serviceWithoutServerCreds.revokeAuthorization(
      h1.user.id,
      h1.connectorId,
    );
    expect(revoked?.oauthStatus).toBe('none');
    const final = await h1.readRecord();
    expect(final.record.oauthStatus).toBe('none');
    expect(final.state.tokens).toBeUndefined();
    expect(JSON.stringify(final.state)).not.toContain(SERVER_CLIENT_SECRET);
  });
});
