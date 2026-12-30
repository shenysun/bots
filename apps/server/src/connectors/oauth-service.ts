import { randomBytes } from 'node:crypto';
import type { McpConnectorDto, OAuthConfiguredProvider } from '@bots/protocol';
import {
  discoverOAuthServerInfo,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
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
  resolveStartOAuthClient,
} from './oauth-google.js';
import {
  ConnectorOAuthError,
  broadcastUserConnectorsUpdated,
  createSafeOAuthFetch,
  detectRemoteMcpAuthType,
  formatOAuthErrorMessage,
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
import { performConnectorTokenRefresh } from './oauth-refresh.js';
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

    const updated = await this.withCallbackWriteLock(
      input.connector.id,
      async () => {
        this.bumpStateEpoch(input.connector.id);
        await this.waitForInFlightRefresh(input.connector.id);

        const [latestRecord] =
          await this.options.repository.listConnectorRecordsByIds(
            input.userId,
            [input.connector.id],
          );
        const latestState = latestRecord
          ? this.readOAuthState(latestRecord)
          : existingState;
        const persistedEpoch = this.bumpStateEpoch(
          input.connector.id,
          latestState.stateEpoch,
        );

        const hasPriorGrant = Boolean(
          latestState.grantedContext ||
            latestState.tokens?.access_token ||
            latestState.tokens?.refresh_token,
        );
        const nextState: StoredConnectorOAuthState = hasPriorGrant
          ? {
              ...latestState,
              stateEpoch: persistedEpoch,
              lastError: undefined,
            }
          : {
              ...latestState,
              authorizationServerUrl: serverInfo.authorizationServerUrl,
              authorizationServerMetadata:
                serverInfo.authorizationServerMetadata,
              resourceMetadata: serverInfo.resourceMetadata,
              resourceUrl,
              oauthClientSource,
              requestedScope: scope,
              clientInformation: persistableClientInformation,
              clientRedirectUri: redirectUri,
              stateEpoch: persistedEpoch,
              lastError: undefined,
            };

        const saved = await this.options.repository.updateConnector(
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
        if (!saved) {
          throw new ConnectorOAuthError(
            'NOT_AUTHORIZED',
            'Connector not found',
          );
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
          startedEpoch: persistedEpoch,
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
        return saved;
      },
    );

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
      bumpStateEpoch: (connectorId, persistedEpoch) =>
        this.bumpStateEpoch(connectorId, persistedEpoch),
      waitForInFlightRefresh: (connectorId) =>
        this.waitForInFlightRefresh(connectorId),
      withCallbackWriteLock: (connectorId, fn) =>
        this.withCallbackWriteLock(connectorId, fn),
    });
  }

  async revokeAuthorization(
    userId: string,
    connectorId: string,
  ): Promise<McpConnectorDto | null> {
    return this.withCallbackWriteLock(connectorId, async () => {
      this.bumpStateEpoch(connectorId);
      await this.waitForInFlightRefresh(connectorId);
      return revokeConnectorAuthorization({
        options: this.options,
        safeFetch: this.safeFetch,
        userId,
        connectorId,
        nextStateEpoch: (persistedEpoch) =>
          this.bumpStateEpoch(connectorId, persistedEpoch),
        broadcastConnectorsUpdated: (uid) =>
          broadcastUserConnectorsUpdated(this.options, uid),
      });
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
    let currentRecord = record;
    let currentState = oauthState;
    let reloadedForStaleEpoch = false;

    while (true) {
      const pendingWrite = this.callbackWriteLocks.get(currentRecord.id);
      const isStale = this.isStateEpochStale(
        currentRecord.id,
        currentState.stateEpoch ?? 0,
      );
      if (!pendingWrite && (!isStale || reloadedForStaleEpoch)) {
        break;
      }
      if (pendingWrite) {
        await pendingWrite;
      } else {
        reloadedForStaleEpoch = true;
      }
      const [latest] = await this.options.repository.listConnectorRecordsByIds(
        currentRecord.userId,
        [currentRecord.id],
      );
      if (!latest || latest.oauthStatus !== 'connected') {
        throw new ConnectorOAuthError(
          'NOT_AUTHORIZED',
          `连接器「${latest?.name ?? currentRecord.name}」尚未完成 OAuth 授权，请先授权后再试。`,
        );
      }
      const latestState = this.readOAuthState(latest);
      const latestTokens = latestState.tokens;
      if (!latestTokens?.access_token) {
        throw new ConnectorOAuthError(
          'NOT_AUTHORIZED',
          `连接器「${latest.name}」尚未完成 OAuth 授权，请先授权后再试。`,
        );
      }
      if (!this.isTokenExpiring(latestTokens.expires_at)) {
        return latestTokens.access_token;
      }
      if (!latestTokens.refresh_token) {
        throw new ConnectorOAuthError(
          'TOKEN_EXPIRED',
          `连接器「${latest.name}」的 OAuth 授权已过期，请重新授权。`,
        );
      }
      currentRecord = latest;
      currentState = latestState;
    }

    const existing = this.refreshInFlight.get(currentRecord.id);
    if (existing) {
      return existing;
    }
    const promise = performConnectorTokenRefresh({
      options: this.options,
      safeFetch: this.safeFetch,
      record: currentRecord,
      oauthState: currentState,
      getStateEpoch: (id) => this.stateEpochs.get(id) ?? 0,
      setStateEpoch: (id, epoch) => {
        this.stateEpochs.set(id, epoch);
      },
    }).finally(() => {
      if (this.refreshInFlight.get(currentRecord.id) === promise) {
        this.refreshInFlight.delete(currentRecord.id);
      }
    });
    this.refreshInFlight.set(currentRecord.id, promise);
    return promise;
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

  private async waitForInFlightRefresh(connectorId: string): Promise<void> {
    const inFlight = this.refreshInFlight.get(connectorId);
    if (inFlight) {
      await inFlight.catch(() => undefined);
    }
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
}
