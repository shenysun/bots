import type { ChatMessageDto } from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import { appendOnce, messagesOf, withMessages } from './run-events.js';
import type { RunCursor, SessionResynchronizer } from './session-sync.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientSessionContext {
  readonly ws: WsClient;
  readonly sync: SessionResynchronizer;
  readonly currentSessionIds: Set<string>;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export function showStoredSessionMessages(
  ctx: BotsClientSessionContext,
  sessionId: string,
  messages: ChatMessageDto[],
): void {
  const state = ctx.getState();
  const run = state.activeRunBySessionId[sessionId];
  const shown = run === undefined ? messages : appendOnce(messages, run.prompt);
  ctx.currentSessionIds.add(sessionId);
  ctx.updateState({
    messagesBySessionId: withMessages(state.messagesBySessionId, sessionId, shown),
  });
}

export async function readSessionMessagesFromServer(
  ctx: BotsClientSessionContext,
  sessionId: string,
): Promise<ChatMessageDto[]> {
  await ctx.ws.call('chat.messages.list', { sessionId }, ({ messages }) =>
    showStoredSessionMessages(ctx, sessionId, messages),
  );
  return messagesOf(ctx.getState(), sessionId);
}

export function followSessionRun(
  ctx: BotsClientSessionContext,
  sessionId: string,
  cursor?: RunCursor,
): void {
  void ctx.sync.attach(sessionId, cursor).catch(() => undefined);
}

export async function showSessionInClient(
  ctx: BotsClientSessionContext,
  sessionId: string,
  reload: boolean,
): Promise<void> {
  if (reload || !ctx.currentSessionIds.has(sessionId)) {
    await ctx.sync.settled(sessionId);
    await readSessionMessagesFromServer(ctx, sessionId);
  }
  followSessionRun(ctx, sessionId);
}

/** Resolves the client's current IANA timezone via Intl, or undefined if unavailable. */
export function detectClientTimezone(): string | undefined {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && tz.trim().length > 0 ? tz.trim() : undefined;
  } catch {
    return undefined;
  }
}
