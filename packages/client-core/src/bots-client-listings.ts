import type {
  BotListingDetailDto,
  BotListingSummaryDto,
  WsMethodMap,
} from '@bots/protocol';
import {
  showSessionInClient,
  type BotsClientSessionContext,
} from './bots-client-sessions.js';
import { reduceBotCreated } from './bots-client-state.js';

export type InstallListingResult = WsMethodMap['listings.install']['result'];
export type ListingsPreviewResult = WsMethodMap['listings.preview']['result'];

export async function listListingsInClient(
  ctx: Pick<BotsClientSessionContext, 'ws'>,
): Promise<BotListingSummaryDto[]> {
  const { listings } = await ctx.ws.call('listings.list', {});
  return listings;
}

export async function getListingInClient(
  ctx: Pick<BotsClientSessionContext, 'ws'>,
  listingId: string,
): Promise<BotListingDetailDto> {
  const { listing } = await ctx.ws.call('listings.get', { listingId });
  return listing;
}

export async function previewListingInClient(
  ctx: Pick<BotsClientSessionContext, 'ws'>,
  botId: string,
): Promise<ListingsPreviewResult> {
  return ctx.ws.call('listings.preview', { botId });
}

export async function publishListingInClient(
  ctx: Pick<BotsClientSessionContext, 'ws'>,
  botId: string,
): Promise<BotListingDetailDto> {
  const { listing } = await ctx.ws.call('listings.publish', { botId });
  return listing;
}

export async function unpublishListingInClient(
  ctx: Pick<BotsClientSessionContext, 'ws'>,
  listingId: string,
): Promise<void> {
  await ctx.ws.call('listings.unpublish', { listingId });
}

export async function installListingInClient(
  ctx: BotsClientSessionContext,
  listingId: string,
): Promise<InstallListingResult> {
  const result = await ctx.ws.call('listings.install', { listingId });
  ctx.updateState({
    ...reduceBotCreated(ctx.getState(), { bot: result.bot }),
    selectedSessionId: result.bot.id,
  });
  await showSessionInClient(ctx, result.bot.id, false);
  return result;
}
