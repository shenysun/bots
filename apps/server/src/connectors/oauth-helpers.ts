import { OAUTH_CALLBACK_PATH, type McpConnectorDto } from '@bots/protocol';
import {
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthProtectedResourceMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type {
  BotsRepository,
  McpConnectorRecord,
} from '../repositories/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  decryptConnectorSecretJson,
  encryptConnectorSecretJson,
} from './crypto.js';
import type { PendingOAuthFlowStore } from './oauth-flow-store.js';
import {
  resolveEffectiveOAuthClientInformation,
  stripServerDefaultClientSecret,
} from './oauth-google.js';
import { validateConnectorUrl } from './validation.js';

export { OAUTH_CALLBACK_PATH };

export type ConnectorOAuthErrorCode =
  | 'OAUTH_CLIENT_NOT_CONFIGURED'
  | 'DCR_UNSUPPORTED'
  | 'DISCOVERY_FAILED'
  | 'NOT_AUTHORIZED'
  | 'TOKEN_EXPIRED'
  | 'REFRESH_FAILED'
  | 'INVALID_REDIRECT_ORIGIN';

export type OAuthClientSource = 'server_default' | 'user_provided' | 'dcr';

export class ConnectorOAuthError extends Error {
  constructor(
    public readonly code: ConnectorOAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ConnectorOAuthError';
  }
}

export interface StoredOAuthTokens extends OAuthTokens {
  expires_at?: number;
}

export interface StoredOAuthGrantContext {
  authorizationServerUrl: string;
  resourceUrl?: string;
  clientId: string;
  requestedScope?: string;
}

export interface StoredConnectorOAuthState {
  authorizationServerUrl?: string;
  authorizationServerMetadata?: AuthorizationServerMetadata;
  resourceMetadata?: OAuthProtectedResourceMetadata;
  resourceUrl?: string;
  oauthClientSource?: OAuthClientSource;
  requestedScope?: string;
  clientInformation?: OAuthClientInformationMixed;
  clientRedirectUri?: string;
  grantedContext?: StoredOAuthGrantContext;
  stateEpoch?: number;
  tokens?: StoredOAuthTokens;
  lastError?: string;
}

export interface StaticOAuthClientCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export function resolveGoogleWorkspaceOAuthClientFromEnv(env: {
  readonly GOOGLE_WORKSPACE_OAUTH_CLIENT_ID?: string;
  readonly GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET?: string;
}): StaticOAuthClientCredentials | undefined {
  if (
    env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID &&
    env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET
  ) {
    return {
      clientId: env.GOOGLE_WORKSPACE_OAUTH_CLIENT_ID,
      clientSecret: env.GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET,
    };
  }
  return undefined;
}

export interface ConnectorOAuthServiceOptions {
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly encryptionKey: Buffer;
  readonly allowInsecureLocalhost: boolean;
  readonly publicBaseUrl?: string;
  readonly fallbackPort?: number;
  readonly googleWorkspaceOAuthClient?: StaticOAuthClientCredentials;
  readonly flowStore?: PendingOAuthFlowStore;
  readonly fetchFn?: FetchLike;
  readonly onBotMounted?: (botId: string) => Promise<void> | void;
  readonly onConnectorSetupCompleted?: (info: {
    readonly userId: string;
    readonly sessionId: string;
    readonly botId: string;
    readonly connectorName: string;
    readonly expectedUserMessageSeq?: number;
  }) => Promise<void> | void;
}

export interface StartConnectorOAuthInput {
  readonly userId: string;
  readonly connector: McpConnectorRecord;
  readonly mountBotId?: string;
  readonly sessionId?: string;
  readonly userMessageSeq?: number;
  readonly clientOrigin?: string;
  readonly scope?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
}

export interface StartConnectorOAuthResult {
  readonly connector: McpConnectorDto;
  readonly authorizationUrl: string;
  readonly state: string;
}

export interface OAuthCallbackParams {
  readonly state?: string;
  readonly code?: string;
  readonly error?: string;
  readonly errorDescription?: string;
}

export interface OAuthCallbackResult {
  readonly ok: boolean;
  readonly connectorName?: string;
  readonly error?: string;
}

/**
 * Wraps `fetch` with `validateConnectorUrl` so OAuth metadata cannot redirect
 * server-side discovery, registration, or token requests to private networks.
 */
export function createSafeOAuthFetch(
  allowInsecureLocalhost: boolean,
  baseFetch: FetchLike = fetch,
): FetchLike {
  return async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input.toString();
    validateConnectorUrl(rawUrl, allowInsecureLocalhost);
    return baseFetch(input, init);
  };
}

export function resolveOAuthRedirectUri(options: {
  publicBaseUrl?: string;
  clientOrigin?: string;
  fallbackPort?: number;
  allowInsecureLocalhost: boolean;
}): string {
  if (options.publicBaseUrl) {
    const validated = validateConnectorUrl(
      options.publicBaseUrl,
      options.allowInsecureLocalhost,
    );
    return new URL(OAUTH_CALLBACK_PATH, validated).toString();
  }
  if (options.clientOrigin) {
    try {
      const validated = validateConnectorUrl(
        options.clientOrigin,
        options.allowInsecureLocalhost,
      );
      const origin = new URL(validated).origin;
      return new URL(OAUTH_CALLBACK_PATH, origin).toString();
    } catch {
      throw new ConnectorOAuthError(
        'INVALID_REDIRECT_ORIGIN',
        'Invalid clientOrigin for OAuth callback',
      );
    }
  }
  const port = options.fallbackPort ?? 3000;
  return `http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`;
}

export function computeExpiresAtMs(tokens: OAuthTokens): number | undefined {
  if (typeof tokens.expires_in === 'number' && tokens.expires_in > 0) {
    return Date.now() + tokens.expires_in * 1000;
  }
  return undefined;
}

export function formatOAuthErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim().slice(0, 300);
  }
  return fallback;
}

export type DetectedMcpAuthType = 'none' | 'oauth2' | 'token';

/**
 * Probes a remote MCP endpoint without credentials to auto-detect whether it
 * is open (`none`), advertises OAuth 2.1 metadata (`oauth2`), or requires a
 * static Bearer/Header token (`token`). Never throws on network errors.
 */
export async function detectRemoteMcpAuthType(
  url: string,
  allowInsecureLocalhost: boolean,
  baseFetch: FetchLike = fetch,
  timeoutMs = 3_000,
): Promise<DetectedMcpAuthType> {
  const safeFetch = createSafeOAuthFetch(allowInsecureLocalhost, baseFetch);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timedFetch: FetchLike = (input, init) =>
    safeFetch(input, { ...init, signal: init?.signal ?? controller.signal });

  try {
    const res = await timedFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'bots-auth-probe', version: '0.1.0' },
        },
      }),
    });

    if (res.ok) {
      return 'none';
    }
    if (res.status === 401) {
      const www = extractWWWAuthenticateParams(res);
      const info = await discoverOAuthServerInfo(url, {
        ...(www.resourceMetadataUrl
          ? { resourceMetadataUrl: www.resourceMetadataUrl }
          : {}),
        fetchFn: timedFetch,
      });
      if (info.authorizationServerMetadata?.authorization_endpoint) {
        return 'oauth2';
      }
    }
    return 'token';
  } catch {
    return 'token';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Best-effort RFC 7009 token revocation against `revocation_endpoint`.
 * Never throws so local token wiping always succeeds.
 */
export async function revokeRemoteOAuthToken(options: {
  revocationEndpoint?: string;
  token?: string;
  clientId?: string;
  clientSecret?: string;
  fetchFn: FetchLike;
  timeoutMs?: number;
}): Promise<void> {
  if (!options.revocationEndpoint || !options.token) {
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 3_000);
  try {
    const params = new URLSearchParams({ token: options.token });
    if (options.clientId) params.set('client_id', options.clientId);
    if (options.clientSecret) params.set('client_secret', options.clientSecret);
    await options.fetchFn(options.revocationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: controller.signal,
    });
  } catch {
    // Local token wipe proceeds even if remote revocation is unavailable.
  } finally {
    clearTimeout(timer);
  }
}

export function readStoredConnectorOAuthState(
  record: McpConnectorRecord,
  encryptionKey: Buffer,
): StoredConnectorOAuthState {
  if (!record.encryptedOAuthState) {
    return {};
  }
  try {
    return (
      decryptConnectorSecretJson<StoredConnectorOAuthState>(
        record.encryptedOAuthState,
        encryptionKey,
      ) ?? {}
    );
  } catch {
    return {};
  }
}

export async function releaseConnectorBotLeases(
  options: Pick<ConnectorOAuthServiceOptions, 'repository' | 'onBotMounted'>,
  userId: string,
  connectorId: string,
): Promise<void> {
  if (!options.onBotMounted) return;
  const affectedBotIds = await options.repository.listBotIdsByConnectorId(
    userId,
    connectorId,
  );
  if (affectedBotIds.length === 0) return;
  await Promise.all(
    affectedBotIds.map((botId) => options.onBotMounted!(botId)),
  );
}

export async function broadcastUserConnectorsUpdated(
  options: Pick<ConnectorOAuthServiceOptions, 'repository' | 'registry'>,
  userId: string,
): Promise<void> {
  const connectors = await options.repository.listConnectorsByUserId(userId);
  options.registry.broadcastToUser(userId, 'connectors.updated', {
    connectors,
  });
}

export async function markConnectorOAuthStatus(params: {
  readonly options: ConnectorOAuthServiceOptions;
  readonly userId: string;
  readonly connectorId: string;
  readonly status: 'expired' | 'error';
  readonly reason: string;
  readonly emitCompletedFailure?: boolean;
  readonly stateEpoch?: number;
}): Promise<void> {
  const {
    options,
    userId,
    connectorId,
    status,
    reason,
    emitCompletedFailure,
    stateEpoch,
  } = params;
  const [current] = await options.repository.listConnectorRecordsByIds(userId, [
    connectorId,
  ]);
  if (current) {
    const state = readStoredConnectorOAuthState(current, options.encryptionKey);
    await options.repository.updateConnector(connectorId, userId, {
      oauthStatus: status,
      encryptedOAuthState: encryptConnectorSecretJson(
        {
          ...state,
          lastError: reason,
          ...(stateEpoch !== undefined ? { stateEpoch } : {}),
        },
        options.encryptionKey,
      ),
    });
  } else if (status === 'expired') {
    return;
  }
  await releaseConnectorBotLeases(options, userId, connectorId);
  await broadcastUserConnectorsUpdated(options, userId);
  if (emitCompletedFailure) {
    options.registry.broadcastToUser(userId, 'connectors.oauth.completed', {
      connectorId,
      ok: false,
      error: reason,
    });
  }
}

export async function revokeConnectorAuthorization(params: {
  readonly options: ConnectorOAuthServiceOptions;
  readonly safeFetch: FetchLike;
  readonly userId: string;
  readonly connectorId: string;
  readonly nextStateEpoch?: (persistedEpoch?: number) => number;
  readonly broadcastConnectorsUpdated: (userId: string) => Promise<void>;
}): Promise<McpConnectorDto | null> {
  const {
    options,
    safeFetch,
    userId,
    connectorId,
    nextStateEpoch,
    broadcastConnectorsUpdated,
  } = params;
  const [record] = await options.repository.listConnectorRecordsByIds(userId, [
    connectorId,
  ]);
  if (!record) return null;

  const oauthState = readStoredConnectorOAuthState(
    record,
    options.encryptionKey,
  );
  const meta = oauthState.authorizationServerMetadata;
  const revocationEndpoint =
    meta && 'revocation_endpoint' in meta
      ? meta.revocation_endpoint
      : undefined;
  const tokenToRevoke =
    oauthState.tokens?.refresh_token ?? oauthState.tokens?.access_token;
  const effectiveClient = resolveEffectiveOAuthClientInformation({
    source: oauthState.oauthClientSource,
    storedClientInformation: oauthState.clientInformation,
    googleWorkspaceOAuthClient: options.googleWorkspaceOAuthClient,
    requireConfigured: false,
  });
  const revokeClientId = effectiveClient?.client_id;
  const revokeClientSecret =
    effectiveClient && 'client_secret' in effectiveClient
      ? effectiveClient.client_secret
      : undefined;

  await revokeRemoteOAuthToken({
    revocationEndpoint:
      typeof revocationEndpoint === 'string' ? revocationEndpoint : undefined,
    token: tokenToRevoke,
    clientId: revokeClientId,
    clientSecret: revokeClientSecret,
    fetchFn: safeFetch,
  });

  const persistedClientInfo = stripServerDefaultClientSecret(
    oauthState.oauthClientSource,
    oauthState.clientInformation,
  );
  const persistedEpoch = nextStateEpoch
    ? nextStateEpoch(oauthState.stateEpoch)
    : (oauthState.stateEpoch ?? 0) + 1;
  const updated = await options.repository.updateConnector(
    connectorId,
    userId,
    {
      oauthStatus: 'none',
      oauthExpiresAt: null,
      encryptedOAuthState: encryptConnectorSecretJson(
        {
          ...oauthState,
          clientInformation: persistedClientInfo,
          grantedContext: undefined,
          tokens: undefined,
          lastError: undefined,
          stateEpoch: persistedEpoch,
        },
        options.encryptionKey,
      ),
    },
  );
  if (updated) {
    // State-before-Broadcast: release affected Bot leases before emitting events.
    await releaseConnectorBotLeases(options, userId, connectorId);
    await broadcastConnectorsUpdated(userId);
  }
  return updated;
}
