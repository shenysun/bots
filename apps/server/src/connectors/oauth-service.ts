import { randomBytes } from 'node:crypto';
import type { McpConnectorDto, OAuthConfiguredProvider } from '@bots/protocol';
import {
  discoverOAuthServerInfo,
  refreshAuthorization,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpConnectorRecord } from '../repositories/types.js';
import {
  decryptConnectorHeaders,
  encryptConnectorSecretJson,
} from './crypto.js';
import { settleOAuthCallback } from './oauth-callback.js';
import { PendingOAuthFlowStore } from './oauth-flow-store.js';
import {
  applyGoogleAuthorizationParams,
  resolveAuthorizationScope,
  resolveEffectiveOAuthClientInformation,
  resolveStartOAuthClient,
  stripServerDefaultClientSecret,
} from './oauth-google.js';
import {
  ConnectorOAuthError,
  broadcastUserConnectorsUpdated,
  computeExpiresAtMs,
  createSafeOAuthFetch,
  detectRemoteMcpAuthType,
  formatOAuthErrorMessage,
  markConnectorOAuthStatus,
  readStoredConnectorOAuthState,
  releaseConnectorBotLeases,
  resolveOAuthRedirectUri,
  revokeConnectorAuthorization,
  type ConnectorOAuthServiceOptions,
  type DetectedMcpAuthType,
  type OAuthCallbackParams,
  type OAuthCallbackResult,
  type StartConnectorOAuthInput,
  type StartConnectorOAuthResult,
  type StoredConnectorOAuthState,
} from './oauth-helpers.js';
import { ConnectorValidationError, validateConnectorUrl } from './validation.js';

export {
  ConnectorOAuthError,
  createSafeOAuthFetch,
  resolveGoogleWorkspaceOAuthClientFromEnv,
  resolveOAuthRedirectUri,
  type ConnectorOAuthErrorCode,
  type ConnectorOAuthServiceOptions,
  type OAuthCallbackParams,
  type OAuthCallbackResult,
  type OAuthClientSource,
  type StartConnectorOAuthInput,
  type StartConnectorOAuthResult,
  type StaticOAuthClientCredentials,
  type StoredConnectorOAuthState,
  type StoredOAuthGrantContext,
  type StoredOAuthTokens,
} from './oauth-helpers.js';

const TOKEN_EXPIRY_SKEW_MS = 60_000;

export class ConnectorOAuthService {
  private readonly flowStore: PendingOAuthFlowStore;
  private readonly safeFetch: FetchLike;
  private readonly refreshInFlight = new Map<string, Promise<string>>();
  private readonly callbackWriteLocks = new Map<string, Promise<void>>();
  private readonly stateEpochs = new Map<string, number>();

  constructor(private readonly options: ConnectorOAuthServiceOptions) {
    this.flowStore = options.flowStore ?? new PendingOAuthFlowStore();
    this.safeFetch = createSafeOAuthFetch(
      options.allowInsecureLocalhost,
      options.fetchFn,
    );
  }

  getConfiguredOAuthProviders(): readonly OAuthConfiguredProvider[] {
    return this.options.googleWorkspaceOAuthClient ? ['google_workspace'] : [];
  }

  async detectAuthType(url: string): Promise<DetectedMcpAuthType> {
    if (process.env.NODE_ENV === 'test' && !this.options.fetchFn) {
      return 'token';
    }
    return detectRemoteMcpAuthType(
      url,
      this.options.allowInsecureLocalhost,
      this.options.fetchFn,
    );
  }

  async startAuthorizationFlow(
    input: StartConnectorOAuthInput,
  ): Promise<StartConnectorOAuthResult> {
    const redirectUri = resolveOAuthRedirectUri({
      publicBaseUrl: this.options.publicBaseUrl,
      clientOrigin: input.clientOrigin,
      fallbackPort: this.options.fallbackPort,
      allowInsecureLocalhost: this.options.allowInsecureLocalhost,
    });

    const existingState = this.readOAuthState(input.connector);

    let serverInfo;
    try {
      serverInfo = await discoverOAuthServerInfo(input.connector.url, {
        fetchFn: this.safeFetch,
      });
    } catch (err) {
      if (err instanceof ConnectorValidationError) {
        throw err;
      }
      throw new ConnectorOAuthError(
        'DISCOVERY_FAILED',
        `无法发现 OAuth 授权服务元数据：${formatOAuthErrorMessage(err, 'discovery failed')}`,
      );
    }

    const resourceUrl = serverInfo.resourceMetadata?.resource;
    const scope = resolveAuthorizationScope({
      inputScope: input.scope,
      existingState,
      authorizationServerUrl: serverInfo.authorizationServerUrl,
      resourceUrl,
      resourceMetadata: serverInfo.resourceMetadata,
    });

    const {
      oauthClientSource,
      clientInformation,
      persistableClientInformation,
    } = await resolveStartOAuthClient({
      inputClientId: input.clientId,
      inputClientSecret: input.clientSecret,
      existingState,
      authorizationServerUrl: serverInfo.authorizationServerUrl,
      authorizationServerMetadata: serverInfo.authorizationServerMetadata,
      redirectUri,
      scope,
      googleWorkspaceOAuthClient: this.options.googleWorkspaceOAuthClient,
      fetchFn: this.safeFetch,
    });

    const state = randomBytes(24).toString('base64url');
    const { authorizationUrl, codeVerifier } = await startAuthorization(
      serverInfo.authorizationServerUrl,
      {
        metadata: serverInfo.authorizationServerMetadata,
        clientInformation,
        redirectUrl: redirectUri,
        ...(scope ? { scope } : {}),
        state,
        ...(resourceUrl ? { resource: resourceUrl } : {}),
      },
    );
    applyGoogleAuthorizationParams(authorizationUrl);

    // Ensure authorization endpoint itself is safe before sending it to the browser.
    validateConnectorUrl(
      authorizationUrl.toString(),
      this.options.allowInsecureLocalhost,
    );

    const nextState: StoredConnectorOAuthState = {
      ...existingState,
      authorizationServerUrl: serverInfo.authorizationServerUrl,
      authorizationServerMetadata: serverInfo.authorizationServerMetadata,
      resourceMetadata: serverInfo.resourceMetadata,
      resourceUrl,
      oauthClientSource,
      requestedScope: scope,
      clientInformation: persistableClientInformation,
      clientRedirectUri: redirectUri,
      lastError: undefined,
    };

    const updated = await this.options.repository.updateConnector(
      input.connector.id,
      input.userId,
      {
        authType: 'oauth2',
        oauthStatus: 'pending',
        encryptedOAuthState: encryptConnectorSecretJson(
          nextState,
          this.options.encryptionKey,
        ),
      },
    );
    if (!updated) {
      throw new ConnectorOAuthError('NOT_AUTHORIZED', 'Connector not found');
    }

    this.flowStore.save({
      state,
      userId: input.userId,
      connectorId: input.connector.id,
      connectorName: input.connector.name,
      codeVerifier,
      redirectUri,
      authorizationServerUrl: serverInfo.authorizationServerUrl,
      authorizationServerMetadata: serverInfo.authorizationServerMetadata,
      resourceMetadata: serverInfo.resourceMetadata,
      oauthClientSource,
      requestedScope: scope,
      clientInformation: persistableClientInformation,
      resourceUrl,
      mountBotId: input.mountBotId,
      sessionId: input.sessionId,
      userMessageSeq: input.userMessageSeq,
    });

    await releaseConnectorBotLeases(
      this.options,
      input.userId,
      input.connector.id,
    );
    await broadcastUserConnectorsUpdated(this.options, input.userId);
    return {
      connector: updated,
      authorizationUrl: authorizationUrl.toString(),
      state,
    };
  }

  async handleCallback(
    params: OAuthCallbackParams,
  ): Promise<OAuthCallbackResult> {
    if (!params.state) {
      return {
        ok: false,
        error: '缺少授权 state 参数，请回到 Bots 重新发起授权。',
      };
    }

    const flow = this.flowStore.consume(params.state);
    if (!flow) {
      return {
        ok: false,
        error: '授权会话已过期或无效，请回到 Bots 重新发起授权。',
      };
    }

    return settleOAuthCallback({
      options: this.options,
      safeFetch: this.safeFetch,
      flow,
      params,
      bumpStateEpoch: (connectorId) => this.bumpStateEpoch(connectorId),
      setStateEpoch: (connectorId, epoch) => {
        this.stateEpochs.set(connectorId, epoch);
      },
      waitForInFlightRefresh: async (connectorId) => {
        const inFlight = this.refreshInFlight.get(connectorId);
        if (inFlight) {
          await inFlight.catch(() => undefined);
        }
      },
      withCallbackWriteLock: (connectorId, fn) =>
        this.withCallbackWriteLock(connectorId, fn),
    });
  }

  async revokeAuthorization(
    userId: string,
    connectorId: string,
  ): Promise<McpConnectorDto | null> {
    this.bumpStateEpoch(connectorId);
    const inFlightRefresh = this.refreshInFlight.get(connectorId);
    if (inFlightRefresh) {
      await inFlightRefresh.catch(() => undefined);
    }
    return revokeConnectorAuthorization({
      options: this.options,
      safeFetch: this.safeFetch,
      userId,
      connectorId,
      broadcastConnectorsUpdated: (uid) =>
        broadcastUserConnectorsUpdated(this.options, uid),
    });
  }

  /**
   * Resolves runtime headers for a connector, automatically refreshing expiring
   * OAuth 2.1 access tokens with per-connector single-flight deduplication.
   */
  async resolveConnectorHeaders(
    record: McpConnectorRecord,
  ): Promise<Record<string, string>> {
    const baseHeaders = decryptConnectorHeaders(
      record.encryptedHeaders,
      this.options.encryptionKey,
    );
    if (record.authType !== 'oauth2') {
      return baseHeaders;
    }

    if (record.oauthStatus !== 'connected') {
      throw new ConnectorOAuthError(
        'NOT_AUTHORIZED',
        `连接器「${record.name}」尚未完成 OAuth 授权，请先授权后再试。`,
      );
    }

    const oauthState = this.readOAuthState(record);
    const tokens = oauthState.tokens;
    if (!tokens?.access_token) {
      throw new ConnectorOAuthError(
        'NOT_AUTHORIZED',
        `连接器「${record.name}」尚未完成 OAuth 授权，请先授权后再试。`,
      );
    }

    if (!this.isTokenExpiring(tokens.expires_at)) {
      return { ...baseHeaders, Authorization: `Bearer ${tokens.access_token}` };
    }

    const refreshedAccessToken = await this.refreshAccessTokenSingleFlight(
      record,
      oauthState,
    );
    return {
      ...baseHeaders,
      Authorization: `Bearer ${refreshedAccessToken}`,
    };
  }

  private async refreshAccessTokenSingleFlight(
    record: McpConnectorRecord,
    oauthState: StoredConnectorOAuthState,
  ): Promise<string> {
    const pendingCallback = this.callbackWriteLocks.get(record.id);
    if (pendingCallback) {
      await pendingCallback;
      const [latest] = await this.options.repository.listConnectorRecordsByIds(
        record.userId,
        [record.id],
      );
      if (latest && latest.oauthStatus === 'connected') {
        const latestState = this.readOAuthState(latest);
        if (
          latestState.tokens?.access_token &&
          !this.isTokenExpiring(latestState.tokens.expires_at)
        ) {
          return latestState.tokens.access_token;
        }
      }
    }

    const existing = this.refreshInFlight.get(record.id);
    if (existing) {
      return existing;
    }
    const promise = this.performTokenRefresh(record, oauthState).finally(() => {
      if (this.refreshInFlight.get(record.id) === promise) {
        this.refreshInFlight.delete(record.id);
      }
    });
    this.refreshInFlight.set(record.id, promise);
    return promise;
  }

  private async performTokenRefresh(
    record: McpConnectorRecord,
    oauthState: StoredConnectorOAuthState,
  ): Promise<string> {
    const startEpoch = this.syncStateEpoch(record.id, oauthState.stateEpoch);
    const refreshToken = oauthState.tokens?.refresh_token;
    if (!refreshToken || !oauthState.authorizationServerUrl) {
      await this.markExpiredIfCurrentEpoch(
        record,
        startEpoch,
        'OAuth 授权已过期，请重新授权。',
      );
      throw new ConnectorOAuthError(
        'TOKEN_EXPIRED',
        `连接器「${record.name}」的 OAuth 授权已过期，请重新授权。`,
      );
    }

    let effectiveClientInfo;
    try {
      effectiveClientInfo = resolveEffectiveOAuthClientInformation({
        source: oauthState.oauthClientSource,
        storedClientInformation: oauthState.clientInformation,
        googleWorkspaceOAuthClient: this.options.googleWorkspaceOAuthClient,
        requireConfigured: true,
      });
    } catch (err) {
      if (err instanceof ConnectorOAuthError) {
        await this.markExpiredIfCurrentEpoch(record, startEpoch, err.message);
        throw err;
      }
      throw err;
    }

    if (!effectiveClientInfo) {
      await this.markExpiredIfCurrentEpoch(
        record,
        startEpoch,
        'OAuth 授权已过期，请重新授权。',
      );
      throw new ConnectorOAuthError(
        'TOKEN_EXPIRED',
        `连接器「${record.name}」的 OAuth 授权已过期，请重新授权。`,
      );
    }

    const resource =
      oauthState.resourceUrl ?? oauthState.resourceMetadata?.resource;
    let nextTokens: OAuthTokens;
    try {
      nextTokens = await refreshAuthorization(
        oauthState.authorizationServerUrl,
        {
          metadata: oauthState.authorizationServerMetadata,
          clientInformation: effectiveClientInfo,
          refreshToken,
          ...(resource ? { resource } : {}),
          fetchFn: this.safeFetch,
        },
      );
    } catch (err) {
      const reason = formatOAuthErrorMessage(err, '刷新 OAuth 令牌失败');
      await this.markExpiredIfCurrentEpoch(record, startEpoch, reason);
      throw new ConnectorOAuthError(
        'REFRESH_FAILED',
        `连接器「${record.name}」刷新 OAuth 令牌失败，请重新授权：${reason}`,
      );
    }

    if (this.isStateEpochStale(record.id, startEpoch)) {
      return nextTokens.access_token;
    }
    const [latestRecord] =
      await this.options.repository.listConnectorRecordsByIds(record.userId, [
        record.id,
      ]);
    const latestState = latestRecord ? this.readOAuthState(latestRecord) : null;
    if (latestState && (latestState.stateEpoch ?? 0) > startEpoch) {
      return latestState.tokens?.access_token ?? nextTokens.access_token;
    }

    const expiresAtMs = computeExpiresAtMs(nextTokens);
    const updatedState: StoredConnectorOAuthState = {
      ...oauthState,
      clientInformation: stripServerDefaultClientSecret(
        oauthState.oauthClientSource,
        effectiveClientInfo,
      ),
      stateEpoch: startEpoch,
      tokens: {
        ...nextTokens,
        refresh_token: nextTokens.refresh_token ?? refreshToken,
        ...(expiresAtMs !== undefined ? { expires_at: expiresAtMs } : {}),
      },
      lastError: undefined,
    };

    await this.options.repository.updateConnector(record.id, record.userId, {
      oauthStatus: 'connected',
      oauthExpiresAt:
        expiresAtMs !== undefined ? new Date(expiresAtMs).toISOString() : null,
      encryptedOAuthState: encryptConnectorSecretJson(
        updatedState,
        this.options.encryptionKey,
      ),
    });
    await broadcastUserConnectorsUpdated(this.options, record.userId);
    return nextTokens.access_token;
  }

  private isTokenExpiring(expiresAtMs?: number): boolean {
    return (
      typeof expiresAtMs === 'number' &&
      expiresAtMs <= Date.now() + TOKEN_EXPIRY_SKEW_MS
    );
  }

  private syncStateEpoch(connectorId: string, persistedEpoch?: number): number {
    const current = Math.max(
      this.stateEpochs.get(connectorId) ?? 0,
      persistedEpoch ?? 0,
    );
    this.stateEpochs.set(connectorId, current);
    return current;
  }

  private bumpStateEpoch(connectorId: string, persistedEpoch?: number): number {
    const next = this.syncStateEpoch(connectorId, persistedEpoch) + 1;
    this.stateEpochs.set(connectorId, next);
    return next;
  }

  private isStateEpochStale(connectorId: string, startEpoch: number): boolean {
    return (this.stateEpochs.get(connectorId) ?? 0) > startEpoch;
  }

  private async withCallbackWriteLock<T>(
    connectorId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.callbackWriteLocks.get(connectorId);
    let release!: () => void;
    const lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.callbackWriteLocks.set(connectorId, lock);
    try {
      if (previous) {
        await previous;
      }
      return await fn();
    } finally {
      release();
      if (this.callbackWriteLocks.get(connectorId) === lock) {
        this.callbackWriteLocks.delete(connectorId);
      }
    }
  }

  private readOAuthState(record: McpConnectorRecord): StoredConnectorOAuthState {
    return readStoredConnectorOAuthState(record, this.options.encryptionKey);
  }

  private async markExpiredIfCurrentEpoch(
    record: McpConnectorRecord,
    startEpoch: number,
    reason: string,
  ): Promise<void> {
    if (this.isStateEpochStale(record.id, startEpoch)) {
      return;
    }
    const [latest] = await this.options.repository.listConnectorRecordsByIds(
      record.userId,
      [record.id],
    );
    if (latest) {
      const latestState = this.readOAuthState(latest);
      if ((latestState.stateEpoch ?? 0) > startEpoch) {
        return;
      }
    }
    await markConnectorOAuthStatus({
      options: this.options,
      userId: record.userId,
      connectorId: record.id,
      status: 'expired',
      reason,
    });
  }
}
