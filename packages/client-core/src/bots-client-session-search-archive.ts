import type { WsMethodMap } from '@bots/protocol';
import {
  showSessionInClient,
  type BotsClientSessionContext,
} from './bots-client-sessions.js';
import { pickPreferredSessionId, type ClientState } from './bots-client-state.js';

export async function archiveSessionInClient(
  ctx: BotsClientSessionContext,
  sessionId: string,
  archived: boolean,
): Promise<WsMethodMap['sessions.archive']['result']> {
  const result = await ctx.ws.call('sessions.archive', { sessionId, archived });
  const state = ctx.getState();

  const nextBots =
    result.kind === 'bot'
      ? state.bots.map((bot) =>
          bot.id === result.sessionId
            ? { ...bot, archivedAt: result.archivedAt }
            : bot,
        )
      : state.bots;

  const nextGroups =
    result.kind === 'group'
      ? state.groups.map((group) =>
          group.id === result.sessionId
            ? { ...group, archivedAt: result.archivedAt }
            : group,
        )
      : state.groups;

  const patch: Partial<ClientState> =
    result.kind === 'bot' ? { bots: nextBots } : { groups: nextGroups };

  const shouldRedirect = archived && state.selectedSessionId === result.sessionId;
  const nextSelectedSessionId = shouldRedirect
    ? pickPreferredSessionId(nextBots, nextGroups)
    : null;

  if (nextSelectedSessionId && nextSelectedSessionId !== result.sessionId) {
    ctx.updateState({ ...patch, selectedSessionId: nextSelectedSessionId });
    await showSessionInClient(ctx, nextSelectedSessionId, false);
  } else {
    ctx.updateState(patch);
  }

  return result;
}

export function searchSessionsInClient(
  ctx: BotsClientSessionContext,
  query: string,
): Promise<WsMethodMap['sessions.search']['result']> {
  return ctx.ws.call('sessions.search', { query });
}
