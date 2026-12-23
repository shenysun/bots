import type {
  ChannelBindingDto,
  ChannelPairingCodeDto,
  ExternalChannelDto,
  WsMethodMap,
} from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientChannelContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export type CreateChannelInput = WsMethodMap['channels.create']['params'];
export type UpdateChannelInput = WsMethodMap['channels.update']['params'];
export type TestChannelInput = WsMethodMap['channels.test']['params'];
export type TestChannelResult = WsMethodMap['channels.test']['result'];
export type CreateChannelPairingInput =
  WsMethodMap['channels.pairing.create']['params'];
export type UpdateChannelBindingInput =
  WsMethodMap['channels.bindings.update']['params'];

export function reduceChannelsUpdated(
  channels: readonly ExternalChannelDto[],
): Partial<ClientState> {
  return { channels: [...channels] };
}

export function reduceChannelUpserted(
  state: Pick<ClientState, 'channels'>,
  channel: ExternalChannelDto,
): Partial<ClientState> {
  const exists = state.channels.some((c) => c.id === channel.id);
  return {
    channels: exists
      ? state.channels.map((c) => (c.id === channel.id ? channel : c))
      : [...state.channels, channel],
  };
}

export function reduceChannelDeleted(
  state: Pick<ClientState, 'channels'>,
  channelId: string,
): Partial<ClientState> {
  return {
    channels: state.channels.filter((c) => c.id !== channelId),
  };
}

export function reduceChannelBindingUpserted(
  state: Pick<ClientState, 'channels'>,
  binding: ChannelBindingDto,
): Partial<ClientState> {
  return {
    channels: state.channels.map((channel) => {
      if (channel.id !== binding.channelId) {
        return channel;
      }
      const exists = channel.bindings.some((b) => b.id === binding.id);
      return {
        ...channel,
        bindings: exists
          ? channel.bindings.map((b) => (b.id === binding.id ? binding : b))
          : [...channel.bindings, binding],
      };
    }),
  };
}

export function reduceChannelBindingDeleted(
  state: Pick<ClientState, 'channels'>,
  bindingId: string,
): Partial<ClientState> {
  return {
    channels: state.channels.map((channel) =>
      channel.bindings.some((b) => b.id === bindingId)
        ? {
            ...channel,
            bindings: channel.bindings.filter((b) => b.id !== bindingId),
          }
        : channel,
    ),
  };
}

export async function listChannelsInClient(
  ctx: BotsClientChannelContext,
): Promise<ExternalChannelDto[]> {
  const { channels } = await ctx.ws.call('channels.list', {});
  ctx.updateState(reduceChannelsUpdated(channels));
  return channels;
}

export async function createChannelInClient(
  ctx: BotsClientChannelContext,
  input: CreateChannelInput,
): Promise<ExternalChannelDto> {
  const { channel } = await ctx.ws.call('channels.create', input);
  ctx.updateState(reduceChannelUpserted(ctx.getState(), channel));
  return channel;
}

export async function updateChannelInClient(
  ctx: BotsClientChannelContext,
  input: UpdateChannelInput,
): Promise<ExternalChannelDto> {
  const { channel } = await ctx.ws.call('channels.update', input);
  ctx.updateState(reduceChannelUpserted(ctx.getState(), channel));
  return channel;
}

export async function deleteChannelInClient(
  ctx: BotsClientChannelContext,
  channelId: string,
): Promise<void> {
  await ctx.ws.call('channels.delete', { channelId });
  ctx.updateState(reduceChannelDeleted(ctx.getState(), channelId));
}

export async function testChannelInClient(
  ctx: BotsClientChannelContext,
  input: TestChannelInput,
): Promise<TestChannelResult> {
  return ctx.ws.call('channels.test', input);
}

export async function createChannelPairingCodeInClient(
  ctx: BotsClientChannelContext,
  input: CreateChannelPairingInput,
): Promise<ChannelPairingCodeDto> {
  const { pairing } = await ctx.ws.call('channels.pairing.create', input);
  return pairing;
}

export async function updateChannelBindingInClient(
  ctx: BotsClientChannelContext,
  input: UpdateChannelBindingInput,
): Promise<ChannelBindingDto> {
  const { binding } = await ctx.ws.call('channels.bindings.update', input);
  ctx.updateState(reduceChannelBindingUpserted(ctx.getState(), binding));
  return binding;
}

export async function deleteChannelBindingInClient(
  ctx: BotsClientChannelContext,
  bindingId: string,
): Promise<void> {
  await ctx.ws.call('channels.bindings.delete', { bindingId });
  ctx.updateState(reduceChannelBindingDeleted(ctx.getState(), bindingId));
}
