import { exchangeAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ConnectorNotFoundError } from '../repositories/types.js';
import { encryptConnectorSecretJson } from './crypto.js';
import type { PendingOAuthFlow } from './oauth-flow-store.js';
import {
  findMissingRequestedScopes,
  isGoogleAuthorizationServer,
  resolveCallbackRefreshToken,
  resolveEffectiveOAuthClientInformation,
  stripServerDefaultClientSecret,
} from './oauth-google.js';
import {
  broadcastUserConnectorsUpdated,
  computeExpiresAtMs,
  formatOAuthErrorMessage,
  markConnectorOAuthStatus,
  readStoredConnectorOAuthState,
  releaseConnectorBotLeases,
  type ConnectorOAuthServiceOptions,
  type OAuthCallbackParams,
  type OAuthCallbackResult,
  type StoredConnectorOAuthState,
} from './oauth-helpers.js';

export interface SettleOAuthCallbackDeps {
  readonly options: ConnectorOAuthServiceOptions;
  readonly safeFetch: FetchLike;
  readonly flow: PendingOAuthFlow;
  readonly params: OAuthCallbackParams;
  readonly bumpStateEpoch: (connectorId: string) => number;
  readonly setStateEpoch: (connectorId: string, epoch: number) => void;
  readonly waitForInFlightRefresh: (connectorId: string) => Promise<void>;
  readonly withCallbackWriteLock: <T>(
    connectorId: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
}

async function failCallback(
  options: ConnectorOAuthServiceOptions,
  flow: PendingOAuthFlow,
  reason: string,
): Promise<OAuthCallbackResult> {
  await markConnectorOAuthStatus({
    options,
    userId: flow.userId,
    connectorId: flow.connectorId,
    status: 'error',
    reason,
    emitCompletedFailure: true,
  });
  return { ok: false, connectorName: flow.connectorName, error: reason };
}

export async function settleOAuthCallback(
  deps: SettleOAuthCallbackDeps,
): Promise<OAuthCallbackResult> {
  const { options, safeFetch, flow, params } = deps;

  if (params.error) {
    const message = params.errorDescription
      ? `${params.error}: ${params.errorDescription}`
      : params.error;
    return failCallback(options, flow, message);
  }

  if (!params.code) {
    return failCallback(options, flow, '授权服务器未返回授权码（code）。');
  }

  let effectiveClientInfo;
  try {
    effectiveClientInfo = resolveEffectiveOAuthClientInformation({
      source: flow.oauthClientSource,
      storedClientInformation: flow.clientInformation,
      googleWorkspaceOAuthClient: options.googleWorkspaceOAuthClient,
      requireConfigured: true,
    });
  } catch (err) {
    return failCallback(
      options,
      flow,
      formatOAuthErrorMessage(err, 'OAuth 客户端未配置'),
    );
  }

  const clientForExchange = effectiveClientInfo ?? flow.clientInformation;
  let tokens: OAuthTokens;
  try {
    tokens = await exchangeAuthorization(flow.authorizationServerUrl, {
      metadata: flow.authorizationServerMetadata,
      clientInformation: clientForExchange,
      authorizationCode: params.code,
      codeVerifier: flow.codeVerifier,
      redirectUri: flow.redirectUri,
      ...(flow.resourceUrl ? { resource: flow.resourceUrl } : {}),
      fetchFn: safeFetch,
    });
  } catch (err) {
    return failCallback(
      options,
      flow,
      formatOAuthErrorMessage(err, '交换 OAuth 访问令牌失败'),
    );
  }

  const isGoogle = isGoogleAuthorizationServer(
    flow.authorizationServerUrl,
    flow.authorizationServerMetadata?.authorization_endpoint,
  );
  if (isGoogle) {
    const missingScopes = findMissingRequestedScopes(
      flow.requestedScope,
      tokens.scope,
    );
    if (missingScopes.length > 0) {
      return failCallback(
        options,
        flow,
        `Google 仅授予了部分权限，缺少必需的 scope（${missingScopes.join(', ')}）。请重新授权并勾选全部请求的权限。`,
      );
    }
  }

  // Bump state epoch before awaiting any in-flight refresh so stale refresh
  // results (success or failure) cannot overwrite this newer callback.
  const bumpedEpoch = deps.bumpStateEpoch(flow.connectorId);
  await deps.waitForInFlightRefresh(flow.connectorId);

  return deps.withCallbackWriteLock(flow.connectorId, async () => {
    const [currentRecord] =
      await options.repository.listConnectorRecordsByIds(flow.userId, [
        flow.connectorId,
      ]);
    const existingState = currentRecord
      ? readStoredConnectorOAuthState(currentRecord, options.encryptionKey)
      : {};
    const refreshResolution = resolveCallbackRefreshToken({
      isGoogle,
      flow,
      effectiveClientId: clientForExchange.client_id,
      tokens,
      existingState,
    });
    if (!refreshResolution.ok) {
      return failCallback(options, flow, refreshResolution.error);
    }

    const persistedEpoch = Math.max(
      bumpedEpoch,
      (existingState.stateEpoch ?? 0) + 1,
    );
    deps.setStateEpoch(flow.connectorId, persistedEpoch);

    const persistableClientInfo = stripServerDefaultClientSecret(
      flow.oauthClientSource,
      clientForExchange,
    );
    const expiresAtMs = computeExpiresAtMs(tokens);
    const nextState: StoredConnectorOAuthState = {
      authorizationServerUrl: flow.authorizationServerUrl,
      authorizationServerMetadata: flow.authorizationServerMetadata,
      resourceMetadata: flow.resourceMetadata,
      resourceUrl: flow.resourceUrl,
      oauthClientSource: flow.oauthClientSource,
      requestedScope: flow.requestedScope,
      clientInformation: persistableClientInfo,
      clientRedirectUri: flow.redirectUri,
      grantedContext: {
        authorizationServerUrl: flow.authorizationServerUrl,
        resourceUrl: flow.resourceUrl,
        clientId: clientForExchange.client_id,
        requestedScope: flow.requestedScope,
      },
      stateEpoch: persistedEpoch,
      tokens: {
        ...tokens,
        ...(refreshResolution.refreshToken
          ? { refresh_token: refreshResolution.refreshToken }
          : {}),
        ...(expiresAtMs !== undefined ? { expires_at: expiresAtMs } : {}),
      },
    };

    const updatedConnector = await options.repository.updateConnector(
      flow.connectorId,
      flow.userId,
      {
        authType: 'oauth2',
        oauthStatus: 'connected',
        oauthExpiresAt:
          expiresAtMs !== undefined
            ? new Date(expiresAtMs).toISOString()
            : null,
        encryptedOAuthState: encryptConnectorSecretJson(
          nextState,
          options.encryptionKey,
        ),
      },
    );

    let shouldBroadcastBotsUpdated = false;
    if (flow.mountBotId && updatedConnector) {
      let updatedBot = null;
      try {
        updatedBot = await options.repository.attachConnectorToBot(
          flow.mountBotId,
          flow.userId,
          flow.connectorId,
        );
      } catch (err) {
        if (!(err instanceof ConnectorNotFoundError)) throw err;
      }
      shouldBroadcastBotsUpdated = updatedBot !== null;
    }

    if (updatedConnector) {
      await releaseConnectorBotLeases(options, flow.userId, flow.connectorId);
    }
    if (shouldBroadcastBotsUpdated) {
      const bots = await options.repository.listBotsByUserId(flow.userId);
      options.registry.broadcastToUser(flow.userId, 'bots.updated', { bots });
    }
    await broadcastUserConnectorsUpdated(options, flow.userId);
    options.registry.broadcastToUser(
      flow.userId,
      'connectors.oauth.completed',
      { connectorId: flow.connectorId, ok: true },
    );
    if (flow.mountBotId) {
      void options.onConnectorSetupCompleted?.({
        userId: flow.userId,
        sessionId: flow.sessionId ?? flow.mountBotId,
        botId: flow.mountBotId,
        connectorName: flow.connectorName,
        expectedUserMessageSeq: flow.userMessageSeq,
      });
    }
    return { ok: true, connectorName: flow.connectorName };
  });
}
