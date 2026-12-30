import type {
  BotDto,
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  McpConnectorDto,
  WsMethodMap,
} from '@bots/protocol';
import { reduceBotsMerged, type ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientConnectorContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export type CreateConnectorInput = WsMethodMap['connectors.create']['params'];
export type UpdateConnectorInput = WsMethodMap['connectors.update']['params'];
export type TestConnectorInput = WsMethodMap['connectors.test']['params'];

export async function refreshConnectorsInClient(
  ctx: BotsClientConnectorContext,
): Promise<McpConnectorDto[]> {
  const { connectors, oauthProvidersConfigured } = await ctx.ws.call(
    'connectors.list',
    {},
  );
  ctx.updateState({
    connectors,
    oauthProvidersConfigured: oauthProvidersConfigured
      ? [...oauthProvidersConfigured]
      : [],
  });
  return connectors;
}

export async function createConnectorInClient(
  ctx: BotsClientConnectorContext,
  input: CreateConnectorInput,
): Promise<McpConnectorDto> {
  const { connector } = await ctx.ws.call('connectors.create', input);
  const current = ctx.getState().connectors;
  const exists = current.some((c) => c.id === connector.id);
  ctx.updateState({
    connectors: exists
      ? current.map((c) => (c.id === connector.id ? connector : c))
      : [...current, connector],
  });
  return connector;
}

export async function updateConnectorInClient(
  ctx: BotsClientConnectorContext,
  input: UpdateConnectorInput,
): Promise<McpConnectorDto> {
  const { connector } = await ctx.ws.call('connectors.update', input);
  ctx.updateState({
    connectors: ctx
      .getState()
      .connectors.map((c) => (c.id === connector.id ? connector : c)),
  });
  return connector;
}

export async function deleteConnectorInClient(
  ctx: BotsClientConnectorContext,
  connectorId: string,
): Promise<void> {
  await ctx.ws.call('connectors.delete', { connectorId });
  ctx.updateState({
    connectors: ctx
      .getState()
      .connectors.filter((c) => c.id !== connectorId),
  });
}

export async function testConnectorInClient(
  ctx: BotsClientConnectorContext,
  input: TestConnectorInput,
): Promise<ConnectorsTestResult> {
  return ctx.ws.call('connectors.test', input);
}

export async function startConnectorOAuthInClient(
  ctx: BotsClientConnectorContext,
  input: ConnectorsOAuthStartParams,
): Promise<ConnectorsOAuthStartResult> {
  const result = await ctx.ws.call('connectors.oauth.start', input);
  const current = ctx.getState().connectors;
  const exists = current.some((c) => c.id === result.connector.id);
  ctx.updateState({
    connectors: exists
      ? current.map((c) => (c.id === result.connector.id ? result.connector : c))
      : [...current, result.connector],
  });
  return result;
}

export async function revokeConnectorOAuthInClient(
  ctx: BotsClientConnectorContext,
  connectorId: string,
): Promise<McpConnectorDto> {
  const { connector } = await ctx.ws.call('connectors.oauth.revoke', {
    connectorId,
  });
  ctx.updateState({
    connectors: ctx
      .getState()
      .connectors.map((c) => (c.id === connector.id ? connector : c)),
  });
  return connector;
}

export async function setBotConnectorsInClient(
  ctx: BotsClientConnectorContext,
  botId: string,
  connectorIds: string[],
): Promise<BotDto> {
  const { bot } = await ctx.ws.call('bots.setConnectors', {
    botId,
    connectorIds,
  });
  ctx.updateState(reduceBotsMerged(ctx.getState(), [bot]));
  return bot;
}
