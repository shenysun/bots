import type { MemoryDto, MemoryScope } from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientMemoryContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export function reduceMemoriesUpdated(
  state: ClientState,
  payload: {
    readonly scope: MemoryScope;
    readonly botId: string | null;
    readonly memories: MemoryDto[];
  },
): Partial<ClientState> {
  if (payload.scope === 'user') {
    return { userMemories: payload.memories };
  }
  if (!payload.botId) {
    return {};
  }
  return {
    botMemoriesByBotId: {
      ...state.botMemoriesByBotId,
      [payload.botId]: payload.memories,
    },
  };
}

export async function refreshMemoriesInClient(
  ctx: BotsClientMemoryContext,
  params?: { scope?: MemoryScope; botId?: string },
): Promise<MemoryDto[]> {
  const { memories } = await ctx.ws.call('memories.list', params ?? {});
  if (params?.scope === 'bot' && params.botId) {
    ctx.updateState(
      reduceMemoriesUpdated(ctx.getState(), {
        scope: 'bot',
        botId: params.botId,
        memories,
      }),
    );
  } else if (!params?.scope || params.scope === 'user') {
    ctx.updateState({
      userMemories: memories.filter((m) => m.scope === 'user'),
    });
    if (params?.botId) {
      ctx.updateState(
        reduceMemoriesUpdated(ctx.getState(), {
          scope: 'bot',
          botId: params.botId,
          memories: memories.filter(
            (m) => m.scope === 'bot' && m.botId === params.botId,
          ),
        }),
      );
    }
  }
  return memories;
}

export async function deleteMemoryInClient(
  ctx: BotsClientMemoryContext,
  input: { scope: MemoryScope; memoryId: string; botId?: string },
): Promise<void> {
  await ctx.ws.call('memories.delete', input);
  const state = ctx.getState();
  if (input.scope === 'user') {
    ctx.updateState({
      userMemories: state.userMemories.filter((m) => m.id !== input.memoryId),
    });
    return;
  }
  if (input.botId) {
    const current = state.botMemoriesByBotId[input.botId] ?? [];
    ctx.updateState({
      botMemoriesByBotId: {
        ...state.botMemoriesByBotId,
        [input.botId]: current.filter((m) => m.id !== input.memoryId),
      },
    });
  }
}
