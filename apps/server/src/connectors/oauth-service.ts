import { randomBytes } from 'node:crypto';
import type { McpConnectorDto } from '@bots/protocol';
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpConnectorRecord } from '../repositories/types.js';
import {
  decryptConnectorHeaders,
  decryptConnectorSecretJson,
  encryptConnectorSecretJson,
} from './crypto.js';
import { PendingOAuthFlowStore } from './oauth-flow-store.js';
import {
  ConnectorOAuthError,
  computeExpiresAtMs,
  createSafeOAuthFetch,
  detectRemoteMcpAuthType,
  formatOAuthErrorMessage,
  resolveOAuthRedirectUri,
  revokeRemoteOAuthToken,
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
  resolveOAuthRedirectUri,
  type ConnectorOAuthErrorCode,
  type ConnectorOAuthServiceOptions,
  type OAuthCallbackParams,
  type OAuthCallbackResult,
  type StartConnectorOAuthInput,
  type StartConnectorOAuthResult,
  type StoredConnectorOAuthState,
  type StoredOAuthTokens,
} from './oauth-helpers.js';

const TOKEN_EXPIRY_SKEW_MS = 60_000;

export class ConnectorOAuthService {
  private readonly flowStore: PendingOAuthFlowStore;
  private readonly safeFetch: FetchLike;
  private readonly refreshInFlight = new Map<string, Promise<string>>();

  constructor(private readonly options: ConnectorOAuthServiceOptions) {
    this.flowStore = options.flowStore ?? new PendingOAuthFlowStore();
    this.safeFetch = createSafeOAuthFetch(
      options.allowInsecureLocalhost,
      options.fetchFn,
    );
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

    const scope =
      input.scope ??
      serverInfo.resourceMetadata?.scopes_supported?.join(' ') ??
      undefined;

    let clientInformation: OAuthClientInformationMixed;
    if (input.clientId) {
      clientInformation = {
        client_id: input.clientId,
        ...(input.clientSecret ? { client_secret: input.clientSecret } : {}),
      };
    } else if (
      existingState.clientInformation &&
      existingState.authorizationServerUrl === serverInfo.authorizationServerUrl &&
      existingState.clientRedirectUri === redirectUri
    ) {
      clientInformation = existingState.clientInformation;
    } else {
      try {
        clientInformation = await registerClient(
          serverInfo.authorizationServerUrl,
          {
            metadata: serverInfo.authorizationServerMetadata,
            clientMetadata: {
              client_name: 'Bots',
              redirect_uris: [redirectUri],
              grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'],
              token_endpoint_auth_method: 'none',
            },
            ...(scope ? { scope } : {}),
            fetchFn: this.safeFetch,
          },
        );
      } catch (err) {
        if (err instanceof ConnectorValidationError) {
          throw err;
        }
        throw new ConnectorOAuthError(
          'DCR_UNSUPPORTED',
          '该 MCP 服务不支持动态客户端注册（DCR），请在高级选项中填写 Client ID 或改用手动粘贴 Token 模式。',
        );
      }
    }

    const state = randomBytes(24).toString('base64url');
    const resourceUrl = serverInfo.resourceMetadata?.resource;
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
      clientInformation,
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
      clientInformation,
      resourceUrl,
      mountBotId: input.mountBotId,
      sessionId: input.sessionId,
      userMessageSeq: input.userMessageSeq,
    });

    await this.broadcastConnectorsUpdated(input.userId);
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

    if (params.error) {
      const message = params.errorDescription
        ? `${params.error}: ${params.errorDescription}`
        : params.error;
      await this.markConnectorError(flow.userId, flow.connectorId, message);
      return {
        ok: false,
        connectorName: flow.connectorName,
        error: message,
      };
    }

    if (!params.code) {
      const message = '授权服务器未返回授权码（code）。';
      await this.markConnectorError(flow.userId, flow.connectorId, message);
      return {
        ok: false,
        connectorName: flow.connectorName,
        error: message,
      };
    }

    let tokens: OAuthTokens;
    try {
      tokens = await exchangeAuthorization(flow.authorizationServerUrl, {
        metadata: flow.authorizationServerMetadata,
        clientInformation: flow.clientInformation,
        authorizationCode: params.code,
        codeVerifier: flow.codeVerifier,
        redirectUri: flow.redirectUri,
        ...(flow.resourceUrl ? { resource: flow.resourceUrl } : {}),
        fetchFn: this.safeFetch,
      });
    } catch (err) {
      const message = formatOAuthErrorMessage(err, '交换 OAuth 访问令牌失败');
      await this.markConnectorError(flow.userId, flow.connectorId, message);
      return {
        ok: false,
        connectorName: flow.connectorName,
        error: message,
      };
    }

    const expiresAtMs = computeExpiresAtMs(tokens);
    const nextState: StoredConnectorOAuthState = {
      authorizationServerUrl: flow.authorizationServerUrl,
      authorizationServerMetadata: flow.authorizationServerMetadata,
      resourceMetadata: flow.resourceMetadata,
      clientInformation: flow.clientInformation,
      clientRedirectUri: flow.redirectUri,
      tokens: {
        ...tokens,
        ...(expiresAtMs !== undefined ? { expires_at: expiresAtMs } : {}),
      },
    };

    await this.options.repository.updateConnector(
      flow.connectorId,
      flow.userId,
      {
        authType: 'oauth2',
        oauthStatus: 'connected',
        oauthExpiresAt:
          expiresAtMs !== undefined ? new Date(expiresAtMs).toISOString() : null,
        encryptedOAuthState: encryptConnectorSecretJson(
          nextState,
          this.options.encryptionKey,
        ),
      },
    );

    if (flow.mountBotId) {
      const bot = await this.options.repository.findBotByIdForUser(
        flow.mountBotId,
        flow.userId,
      );
      if (bot) {
        const nextIds = Array.from(
          new Set([...(bot.connectorIds ?? []), flow.connectorId]),
        );
        const updatedBot = await this.options.repository.setBotConnectors(
          bot.id,
          flow.userId,
          nextIds,
        );
        if (updatedBot) {
          await this.options.onBotMounted?.(updatedBot.id);
          const bots = await this.options.repository.listBotsByUserId(
            flow.userId,
          );
          this.options.registry.broadcastToUser(flow.userId, 'bots.updated', {
            bots,
          });
        }
      }
    }

    await this.broadcastConnectorsUpdated(flow.userId);
    this.options.registry.broadcastToUser(
      flow.userId,
      'connectors.oauth.completed',
      {
        connectorId: flow.connectorId,
        ok: true,
      },
    );
    if (flow.mountBotId) {
      void this.options.onConnectorSetupCompleted?.({
        userId: flow.userId,
        sessionId: flow.sessionId ?? flow.mountBotId,
        botId: flow.mountBotId,
        connectorName: flow.connectorName,
        expectedUserMessageSeq: flow.userMessageSeq,
      });
    }

    return { ok: true, connectorName: flow.connectorName };
  }

  async revokeAuthorization(
    userId: string,
    connectorId: string,
  ): Promise<McpConnectorDto | null> {
    const [record] = await this.options.repository.listConnectorRecordsByIds(userId, [connectorId]);
    if (!record) return null;

    const oauthState = this.readOAuthState(record);
    const meta = oauthState.authorizationServerMetadata;
    const revocationEndpoint =
      meta && 'revocation_endpoint' in meta ? meta.revocation_endpoint : undefined;
    const tokenToRevoke = oauthState.tokens?.refresh_token ?? oauthState.tokens?.access_token;
    await revokeRemoteOAuthToken({
      revocationEndpoint: typeof revocationEndpoint === 'string' ? revocationEndpoint : undefined,
      token: tokenToRevoke,
      clientId: oauthState.clientInformation?.client_id,
      clientSecret:
        oauthState.clientInformation && 'client_secret' in oauthState.clientInformation
          ? oauthState.clientInformation.client_secret
          : undefined,
      fetchFn: this.safeFetch,
    });

    const updated = await this.options.repository.updateConnector(connectorId, userId, {
      oauthStatus: 'none',
      oauthExpiresAt: null,
      encryptedOAuthState: encryptConnectorSecretJson(
        { ...oauthState, tokens: undefined, lastError: undefined },
        this.options.encryptionKey,
      ),
    });
    if (updated) await this.broadcastConnectorsUpdated(userId);
    return updated;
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

    const oauthState = this.readOAuthState(record);
    const tokens = oauthState.tokens;
    if (!tokens?.access_token) {
      throw new ConnectorOAuthError(
        'NOT_AUTHORIZED',
        `连接器「${record.name}」尚未完成 OAuth 授权，请先授权后再试。`,
      );
    }

    const isExpiring =
      typeof tokens.expires_at === 'number' &&
      tokens.expires_at <= Date.now() + TOKEN_EXPIRY_SKEW_MS;

    if (!isExpiring) {
      return {
        ...baseHeaders,
        Authorization: `Bearer ${tokens.access_token}`,
      };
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
    const existing = this.refreshInFlight.get(record.id);
    if (existing) {
      return existing;
    }
    const promise = this.performTokenRefresh(record, oauthState).finally(() => {
      this.refreshInFlight.delete(record.id);
    });
    this.refreshInFlight.set(record.id, promise);
    return promise;
  }

  private async performTokenRefresh(
    record: McpConnectorRecord,
    oauthState: StoredConnectorOAuthState,
  ): Promise<string> {
    const refreshToken = oauthState.tokens?.refresh_token;
    if (
      !refreshToken ||
      !oauthState.authorizationServerUrl ||
      !oauthState.clientInformation
    ) {
      await this.markConnectorExpired(
        record.userId,
        record.id,
        'OAuth 授权已过期，请重新授权。',
      );
      throw new ConnectorOAuthError(
        'TOKEN_EXPIRED',
        `连接器「${record.name}」的 OAuth 授权已过期，请重新授权。`,
      );
    }

    let nextTokens: OAuthTokens;
    try {
      nextTokens = await refreshAuthorization(
        oauthState.authorizationServerUrl,
        {
          metadata: oauthState.authorizationServerMetadata,
          clientInformation: oauthState.clientInformation,
          refreshToken,
          ...(oauthState.resourceMetadata?.resource
            ? { resource: oauthState.resourceMetadata.resource }
            : {}),
          fetchFn: this.safeFetch,
        },
      );
    } catch (err) {
      const reason = formatOAuthErrorMessage(err, '刷新 OAuth 令牌失败');
      await this.markConnectorExpired(record.userId, record.id, reason);
      throw new ConnectorOAuthError(
        'REFRESH_FAILED',
        `连接器「${record.name}」刷新 OAuth 令牌失败，请重新授权：${reason}`,
      );
    }

    const expiresAtMs = computeExpiresAtMs(nextTokens);
    const updatedState: StoredConnectorOAuthState = {
      ...oauthState,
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
    await this.broadcastConnectorsUpdated(record.userId);
    return nextTokens.access_token;
  }

  private readOAuthState(record: McpConnectorRecord): StoredConnectorOAuthState {
    if (!record.encryptedOAuthState) {
      return {};
    }
    try {
      return (
        decryptConnectorSecretJson<StoredConnectorOAuthState>(
          record.encryptedOAuthState,
          this.options.encryptionKey,
        ) ?? {}
      );
    } catch {
      return {};
    }
  }

  private async markConnectorExpired(
    userId: string,
    connectorId: string,
    reason: string,
  ): Promise<void> {
    const records = await this.options.repository.listConnectorRecordsByIds(
      userId,
      [connectorId],
    );
    const current = records[0];
    if (!current) return;
    const state = this.readOAuthState(current);
    await this.options.repository.updateConnector(connectorId, userId, {
      oauthStatus: 'expired',
      encryptedOAuthState: encryptConnectorSecretJson(
        { ...state, lastError: reason },
        this.options.encryptionKey,
      ),
    });
    await this.broadcastConnectorsUpdated(userId);
  }

  private async markConnectorError(
    userId: string,
    connectorId: string,
    reason: string,
  ): Promise<void> {
    const records = await this.options.repository.listConnectorRecordsByIds(
      userId,
      [connectorId],
    );
    const current = records[0];
    if (current) {
      const state = this.readOAuthState(current);
      await this.options.repository.updateConnector(connectorId, userId, {
        oauthStatus: 'error',
        encryptedOAuthState: encryptConnectorSecretJson(
          { ...state, lastError: reason },
          this.options.encryptionKey,
        ),
      });
    }
    await this.broadcastConnectorsUpdated(userId);
    this.options.registry.broadcastToUser(userId, 'connectors.oauth.completed', {
      connectorId,
      ok: false,
      error: reason,
    });
  }

  private async broadcastConnectorsUpdated(userId: string): Promise<void> {
    const connectors =
      await this.options.repository.listConnectorsByUserId(userId);
    this.options.registry.broadcastToUser(userId, 'connectors.updated', {
      connectors,
    });
  }
}
