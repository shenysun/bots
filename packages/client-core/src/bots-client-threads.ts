import type { ThreadDto, ThreadMessageDto } from '@bots/protocol';
import { nextThreadIdOf, type ClientState } from './bots-client-state.js';
import {
  appendOnce,
  messagesOf,
  omitKeys,
  withMessages,
} from './run-events.js';
import type { RunCursor, ThreadResynchronizer } from './thread-sync.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientThreadContext {
  readonly ws: WsClient;
  readonly sync: ThreadResynchronizer;
  readonly currentThreadIds: Set<string>;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

/**
 * Adopts a Bot's updated Thread list, dropping deleted Threads from local state
 * and returning the Thread id whose messages should be loaded next (or `null`).
 */
export function adoptBotThreads(
  ctx: BotsClientThreadContext,
  botId: string,
  threads: ThreadDto[],
): string | null {
  const state = ctx.getState();
  const previousSelected = state.selectedThreadId;
  const known = state.threadsByBotId[botId] ?? [];
  const gone = known
    .filter((t) => !threads.some((n) => n.id === t.id))
    .map((t) => t.id);
  const selectedThreadId = nextThreadIdOf(state, botId, threads);

  ctx.updateState({
    threadsByBotId: { ...state.threadsByBotId, [botId]: threads },
    selectedThreadId,
    messagesByThreadId: omitKeys(state.messagesByThreadId, gone),
    activeRunByThreadId: omitKeys(state.activeRunByThreadId, gone),
    chatErrorByThreadId: omitKeys(state.chatErrorByThreadId, gone),
  });
  for (const threadId of gone) {
    ctx.currentThreadIds.delete(threadId);
    ctx.sync.forget(threadId);
  }
  if (
    selectedThreadId === null ||
    (selectedThreadId === previousSelected &&
      ctx.currentThreadIds.has(selectedThreadId))
  ) {
    return null;
  }
  return selectedThreadId;
}

export function showStoredThreadMessages(
  ctx: BotsClientThreadContext,
  threadId: string,
  messages: ThreadMessageDto[],
): void {
  const state = ctx.getState();
  const run = state.activeRunByThreadId[threadId];
  const shown = run === undefined ? messages : appendOnce(messages, run.prompt);
  ctx.currentThreadIds.add(threadId);
  ctx.updateState({
    messagesByThreadId: withMessages(state.messagesByThreadId, threadId, shown),
  });
}

export async function readThreadMessagesFromServer(
  ctx: BotsClientThreadContext,
  threadId: string,
): Promise<ThreadMessageDto[]> {
  await ctx.ws.call('threads.messages.list', { threadId }, ({ messages }) =>
    showStoredThreadMessages(ctx, threadId, messages),
  );
  return messagesOf(ctx.getState(), threadId);
}

export function followThreadRun(
  ctx: BotsClientThreadContext,
  threadId: string,
  cursor?: RunCursor,
): void {
  void ctx.sync.attach(threadId, cursor).catch(() => undefined);
}

export async function showThreadInClient(
  ctx: BotsClientThreadContext,
  threadId: string,
  reload: boolean,
): Promise<void> {
  if (reload || !ctx.currentThreadIds.has(threadId)) {
    await ctx.sync.settled(threadId);
    await readThreadMessagesFromServer(ctx, threadId);
  }
  followThreadRun(ctx, threadId);
}
