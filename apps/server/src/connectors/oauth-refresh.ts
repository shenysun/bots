import { refreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpConnectorRecord } from '../repositories/types.js';
import { encryptConnectorSecretJson } from './crypto.js';
import {
  resolveEffectiveOAuthClientInformation,
  stripServerDefaultClientSecret,
} from './oauth-google.js';
import {
  ConnectorOAuthError,
  broadcastUserConnectorsUpdated,
  computeExpiresAtMs,
  formatOAuthErrorMessage,
  markConnectorOAuthStatus,
  readStoredConnectorOAuthState,
  type ConnectorOAuthServiceOptions,
  type StoredConnectorOAuthState,
} from './oauth-helpers.js';

export interface PerformConnectorTokenRefreshDeps {
  readonly options: ConnectorOAuthServiceOptions;
  readonly safeFetch: FetchLike;
  readonly record: McpConnectorRecord;
  readonly oauthState: StoredConnectorOAuthState;
  readonly getStateEpoch: (connectorId: string) => number;
  readonly setStateEpoch: (connectorId: string, epoch: number) => void;
}

async function markExpiredIfCurrentEpoch(
  deps: Pick<
    PerformConnectorTokenRefreshDeps,
    'options' | 'record' | 'getStateEpoch'
  >,
  startEpoch: number,
  reason: string,
): Promise<void> {
  const { options, record, getStateEpoch } = deps;
  if (getStateEpoch(record.id) > startEpoch) {
    return;
  }
  const [latest] = await options.repository.listConnectorRecordsByIds(
    record.userId,
    [record.id],
  );
  if (!latest || latest.oauthStatus !== 'connected') {
    return;
  }
  const latestState = readStoredConnectorOAuthState(
    latest,
    options.encryptionKey,
  );
  if (
    (latestState.stateEpoch ?? 0) > startEpoch ||
    getStateEpoch(record.id) > startEpoch
  ) {
    return;
  }
  await markConnectorOAuthStatus({
    options,
    userId: record.userId,
    connectorId: record.id,
    status: 'expired',
    reason,
  });
}

export async function performConnectorTokenRefresh(
  deps: PerformConnectorTokenRefreshDeps,
): Promise<string> {
  const { options, safeFetch, record, oauthState, getStateEpoch, setStateEpoch } =
    deps;
  const startEpoch = oauthState.stateEpoch ?? 0;
  if (getStateEpoch(record.id) > startEpoch) {
    throw new ConnectorOAuthError(
      'NOT_AUTHORIZED',
      `连接器「${record.name}」的授权状态已更新，请重试。`,
    );
  }
  setStateEpoch(record.id, startEpoch);

  const refreshToken = oauthState.tokens?.refresh_token;
  if (!refreshToken || !oauthState.authorizationServerUrl) {
    await markExpiredIfCurrentEpoch(
      deps,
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
      googleWorkspaceOAuthClient: options.googleWorkspaceOAuthClient,
      requireConfigured: true,
    });
  } catch (err) {
    if (err instanceof ConnectorOAuthError) {
      await markExpiredIfCurrentEpoch(deps, startEpoch, err.message);
      throw err;
    }
    throw err;
  }

  if (!effectiveClientInfo) {
    await markExpiredIfCurrentEpoch(
      deps,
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
    nextTokens = await refreshAuthorization(oauthState.authorizationServerUrl, {
      metadata: oauthState.authorizationServerMetadata,
      clientInformation: effectiveClientInfo,
      refreshToken,
      ...(resource ? { resource } : {}),
      fetchFn: safeFetch,
    });
  } catch (err) {
    const reason = formatOAuthErrorMessage(err, '刷新 OAuth 令牌失败');
    await markExpiredIfCurrentEpoch(deps, startEpoch, reason);
    throw new ConnectorOAuthError(
      'REFRESH_FAILED',
      `连接器「${record.name}」刷新 OAuth 令牌失败，请重新授权：${reason}`,
    );
  }

  if (getStateEpoch(record.id) > startEpoch) {
    return nextTokens.access_token;
  }
  const [latestRecord] = await options.repository.listConnectorRecordsByIds(
    record.userId,
    [record.id],
  );
  const latestState = latestRecord
    ? readStoredConnectorOAuthState(latestRecord, options.encryptionKey)
    : null;
  if (
    !latestRecord ||
    latestRecord.oauthStatus !== 'connected' ||
    (latestState && (latestState.stateEpoch ?? 0) > startEpoch) ||
    getStateEpoch(record.id) > startEpoch
  ) {
    return latestState?.tokens?.access_token ?? nextTokens.access_token;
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

  await options.repository.updateConnector(record.id, record.userId, {
    oauthStatus: 'connected',
    oauthExpiresAt:
      expiresAtMs !== undefined ? new Date(expiresAtMs).toISOString() : null,
    encryptedOAuthState: encryptConnectorSecretJson(
      updatedState,
      options.encryptionKey,
    ),
  });
  await broadcastUserConnectorsUpdated(options, record.userId);
  return nextTokens.access_token;
}
