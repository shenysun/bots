import { ref } from 'vue';
import type { BotsClient } from '@bots/client-core';
import type {
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  McpConnectorApprovalMode,
  McpConnectorTransport,
} from '@bots/protocol';

export interface CreateConnectorActionPayload {
  readonly name: string;
  readonly slug?: string;
  readonly transport?: McpConnectorTransport;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly approvalMode: McpConnectorApprovalMode;
  readonly mountBotId?: string;
  readonly sessionId?: string;
}

export interface UpdateConnectorActionPayload {
  readonly connectorId: string;
  readonly name?: string;
  readonly transport?: McpConnectorTransport;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  readonly approvalMode?: McpConnectorApprovalMode;
  readonly enabled?: boolean;
  readonly onSuccess?: () => void;
}

export type TestConnectorActionInput =
  | { readonly connectorId: string }
  | {
      readonly transport?: McpConnectorTransport;
      readonly url: string;
      readonly headers?: Record<string, string>;
    };

export function useConnectorActions(getClient: () => BotsClient) {
  const connectorError = ref<string | null>(null);
  const busyConnectorBotIds = ref<Readonly<Record<string, boolean>>>({});

  async function handleCreateConnector(
    payload: CreateConnectorActionPayload,
  ): Promise<boolean> {
    connectorError.value = null;
    try {
      const created = await getClient().createConnector(payload);
      if (created.authType === 'oauth2' && created.oauthStatus !== 'connected') {
        const clientOrigin =
          typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : undefined;
        const started = await getClient().startConnectorOAuth({
          connectorId: created.id,
          ...(payload.mountBotId ? { mountBotId: payload.mountBotId } : {}),
          ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
          ...(clientOrigin ? { clientOrigin } : {}),
        });
        if (typeof window !== 'undefined') {
          window.open(started.authorizationUrl, '_blank', 'noopener,noreferrer');
        }
      }
      return true;
    } catch (err) {
      connectorError.value =
        err instanceof Error ? err.message : '添加连接器失败，请重试';
      return false;
    }
  }

  async function handleUpdateConnector(
    payload: UpdateConnectorActionPayload,
  ): Promise<boolean> {
    connectorError.value = null;
    try {
      const { onSuccess, ...rpcParams } = payload;
      await getClient().updateConnector(rpcParams);
      onSuccess?.();
      return true;
    } catch (err) {
      connectorError.value =
        err instanceof Error ? err.message : '更新连接器失败，请重试';
      return false;
    }
  }

  async function handleDeleteConnector(connectorId: string): Promise<void> {
    connectorError.value = null;
    try {
      await getClient().deleteConnector(connectorId);
    } catch (err) {
      connectorError.value =
        err instanceof Error ? err.message : '删除连接器失败，请重试';
    }
  }

  function handleTestConnector(
    input: TestConnectorActionInput,
  ): Promise<ConnectorsTestResult> {
    return getClient().testConnector(input);
  }

  function handleStartConnectorOAuth(
    input: ConnectorsOAuthStartParams,
  ): Promise<ConnectorsOAuthStartResult> {
    connectorError.value = null;
    return getClient().startConnectorOAuth(input);
  }

  async function handleRevokeConnectorOAuth(connectorId: string): Promise<void> {
    connectorError.value = null;
    try {
      await getClient().revokeConnectorOAuth(connectorId);
    } catch (err) {
      connectorError.value =
        err instanceof Error ? err.message : '取消授权失败，请重试';
    }
  }

  async function handleSetBotConnectors(
    botId: string,
    connectorIds: string[],
  ): Promise<boolean> {
    if (busyConnectorBotIds.value[botId]) {
      return false;
    }
    connectorError.value = null;
    busyConnectorBotIds.value = {
      ...busyConnectorBotIds.value,
      [botId]: true,
    };
    try {
      await getClient().setBotConnectors(botId, connectorIds);
      return true;
    } catch (err) {
      connectorError.value =
        err instanceof Error ? err.message : '更新 Bot 连接器挂载失败，请重试';
      return false;
    } finally {
      const { [botId]: _removed, ...rest } = busyConnectorBotIds.value;
      busyConnectorBotIds.value = rest;
    }
  }

  return {
    connectorError,
    busyConnectorBotIds,
    handleCreateConnector,
    handleUpdateConnector,
    handleDeleteConnector,
    handleTestConnector,
    handleStartConnectorOAuth,
    handleRevokeConnectorOAuth,
    handleSetBotConnectors,
  };
}
