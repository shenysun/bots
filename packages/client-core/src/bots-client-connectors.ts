import type {
  BotDto,
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  McpConnectorApprovalMode,
  McpConnectorDto,
  McpConnectorTransport,
} from '@bots/protocol';
import { reduceBotsList, type ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientConnectorContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export interface CreateConnectorInput {
  name: string;
  slug?: string;
  transport: McpConnectorTransport;
  url: string;
  headers?: Record<string, string>;
  approvalMode?: McpConnectorApprovalMode;
  enabled?: boolean;
  mountBotId?: string;
}

export interface UpdateConnectorInput {
  connectorId: string;
  name?: string;
  transport?: McpConnectorTransport;
  url?: string;
  headers?: Record<string, string>;
  approvalMode?: McpConnectorApprovalMode;
  enabled?: boolean;
  mountBotId?: string;
}

export async function refreshConnectorsInClient(
  ctx: BotsClientConnectorContext,
): Promise<McpConnectorDto[]> {
  const { connectors } = await ctx.ws.call('connectors.list', {});
  ctx.updateState({ connectors });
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
  input:
    | { connectorId: string }
    | {
        transport: McpConnectorTransport;
        url: string;
        headers?: Record<string, string>;
      },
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
  ctx.updateState(reduceBotsList(ctx.getState(), [bot]));
  return bot;
}
