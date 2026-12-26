import type {
  BotDto,
  ExecutionSecretDto,
  WsMethodMap,
} from '@bots/protocol';
import { reduceBotsMerged, type ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientSecretContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export type CreateSecretInput = WsMethodMap['secrets.create']['params'];
export type UpdateSecretInput = WsMethodMap['secrets.update']['params'];

function cloneSecret(secret: ExecutionSecretDto): ExecutionSecretDto {
  return { ...secret };
}

export function reduceSecretsUpdated(
  secrets: readonly ExecutionSecretDto[],
): Partial<ClientState> {
  return { secrets: secrets.map(cloneSecret) };
}

export function reduceSecretUpserted(
  state: Pick<ClientState, 'secrets'>,
  secret: ExecutionSecretDto,
): Partial<ClientState> {
  const cloned = cloneSecret(secret);
  const exists = state.secrets.some((item) => item.id === cloned.id);
  return {
    secrets: exists
      ? state.secrets.map((item) => (item.id === cloned.id ? cloned : item))
      : [...state.secrets, cloned],
  };
}

export function reduceSecretDeleted(
  state: Pick<ClientState, 'secrets' | 'bots'>,
  secretId: string,
): Partial<ClientState> {
  return {
    secrets: state.secrets.filter((item) => item.id !== secretId),
    bots: state.bots.map((bot) =>
      bot.secretIds.includes(secretId)
        ? {
            ...bot,
            secretIds: bot.secretIds.filter((id) => id !== secretId),
          }
        : bot,
    ),
  };
}

export async function listSecretsInClient(
  ctx: BotsClientSecretContext,
): Promise<ExecutionSecretDto[]> {
  const { secrets } = await ctx.ws.call('secrets.list', {});
  ctx.updateState(reduceSecretsUpdated(secrets));
  return secrets.map(cloneSecret);
}

export async function createSecretInClient(
  ctx: BotsClientSecretContext,
  input: CreateSecretInput,
): Promise<ExecutionSecretDto> {
  const { secret } = await ctx.ws.call('secrets.create', input);
  ctx.updateState(reduceSecretUpserted(ctx.getState(), secret));
  return cloneSecret(secret);
}

export async function updateSecretInClient(
  ctx: BotsClientSecretContext,
  input: UpdateSecretInput,
): Promise<ExecutionSecretDto> {
  const { secret } = await ctx.ws.call('secrets.update', input);
  ctx.updateState(reduceSecretUpserted(ctx.getState(), secret));
  return cloneSecret(secret);
}

export async function deleteSecretInClient(
  ctx: BotsClientSecretContext,
  secretId: string,
): Promise<void> {
  await ctx.ws.call('secrets.delete', { secretId });
  ctx.updateState(reduceSecretDeleted(ctx.getState(), secretId));
}

export async function setBotSecretsInClient(
  ctx: BotsClientSecretContext,
  botId: string,
  secretIds: string[],
): Promise<BotDto> {
  const { bot } = await ctx.ws.call('bots.setSecrets', {
    botId,
    secretIds,
  });
  ctx.updateState(reduceBotsMerged(ctx.getState(), [bot]));
  return bot;
}
