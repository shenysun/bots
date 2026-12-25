import type { MemoryDto, MemoryScope } from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientMemoryContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

const syncSeqByClient = new WeakMap<WsClient, Map<string, number>>();

function memoryScopeKey(
  scope: MemoryScope,
  botId?: string | null,
): string | null {
  if (scope === 'user') {
    return 'user';
  }
  return botId ? `bot:${botId}` : null;
}

function getScopeMap(ws: WsClient): Map<string, number> {
  let map = syncSeqByClient.get(ws);
  if (!map) {
    map = new Map<string, number>();
    syncSeqByClient.set(ws, map);
  }
  return map;
}

function getMemorySyncSeq(
  ws: WsClient,
  scope: MemoryScope,
  botId?: string | null,
): number {
  const key = memoryScopeKey(scope, botId);
  if (!key) {
    return 0;
  }
  return getScopeMap(ws).get(key) ?? 0;
}

export function advanceMemorySyncSeq(
  ws: WsClient,
  scope: MemoryScope,
  botId?: string | null,
): number {
  const key = memoryScopeKey(scope, botId);
  if (!key) {
    return 0;
  }
  const map = getScopeMap(ws);
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
}

function cloneMemory(memory: MemoryDto): MemoryDto {
  return {
    ...memory,
    ...(memory.categories ? { categories: [...memory.categories] } : {}),
  };
}

export function reduceMemoriesUpdated(
  state: ClientState,
  payload: {
    readonly scope: MemoryScope;
    readonly botId: string | null;
    readonly memories: MemoryDto[];
  },
): Partial<ClientState> {
  const nextMemories = payload.memories.map(cloneMemory);
  if (payload.scope === 'user') {
    return { userMemories: nextMemories };
  }
  if (!payload.botId) {
    return {};
  }
  return {
    botMemoriesByBotId: {
      ...state.botMemoriesByBotId,
      [payload.botId]: nextMemories,
    },
  };
}

export function handleMemoriesUpdatedBroadcast(
  ws: WsClient,
  state: ClientState,
  payload: {
    readonly scope: MemoryScope;
    readonly botId: string | null;
    readonly memories: MemoryDto[];
  },
): Partial<ClientState> {
  advanceMemorySyncSeq(ws, payload.scope, payload.botId);
  return reduceMemoriesUpdated(state, payload);
}

function reduceMemoryPatched(
  state: ClientState,
  memory: MemoryDto,
  scope: MemoryScope,
  botId?: string,
): Partial<ClientState> {
  if (scope === 'user') {
    if (!state.userMemories.some((m) => m.id === memory.id)) {
      return {};
    }
    return {
      userMemories: state.userMemories.map((m) =>
        m.id === memory.id ? cloneMemory(memory) : m,
      ),
    };
  }
  const targetBotId = memory.botId ?? botId;
  if (!targetBotId) {
    return {};
  }
  const current = state.botMemoriesByBotId[targetBotId] ?? [];
  if (!current.some((m) => m.id === memory.id)) {
    return {};
  }
  return {
    botMemoriesByBotId: {
      ...state.botMemoriesByBotId,
      [targetBotId]: current.map((m) =>
        m.id === memory.id ? cloneMemory(memory) : m,
      ),
    },
  };
}

export async function refreshMemoriesInClient(
  ctx: BotsClientMemoryContext,
  params?: { scope?: MemoryScope; botId?: string },
): Promise<MemoryDto[]> {
  const userSeqBefore =
    !params?.scope || params.scope === 'user'
      ? getMemorySyncSeq(ctx.ws, 'user')
      : null;
  const botSeqBefore = params?.botId
    ? getMemorySyncSeq(ctx.ws, 'bot', params.botId)
    : null;

  const { memories } = await ctx.ws.call('memories.list', params ?? {});
  if (params?.scope === 'bot' && params.botId) {
    if (
      botSeqBefore !== null &&
      getMemorySyncSeq(ctx.ws, 'bot', params.botId) === botSeqBefore
    ) {
      advanceMemorySyncSeq(ctx.ws, 'bot', params.botId);
      ctx.updateState(
        reduceMemoriesUpdated(ctx.getState(), {
          scope: 'bot',
          botId: params.botId,
          memories,
        }),
      );
    }
  } else if (!params?.scope || params.scope === 'user') {
    if (
      userSeqBefore !== null &&
      getMemorySyncSeq(ctx.ws, 'user') === userSeqBefore
    ) {
      advanceMemorySyncSeq(ctx.ws, 'user');
      ctx.updateState(
        reduceMemoriesUpdated(ctx.getState(), {
          scope: 'user',
          botId: null,
          memories: memories.filter((m) => m.scope === 'user'),
        }),
      );
    }
    if (
      params?.botId &&
      botSeqBefore !== null &&
      getMemorySyncSeq(ctx.ws, 'bot', params.botId) === botSeqBefore
    ) {
      advanceMemorySyncSeq(ctx.ws, 'bot', params.botId);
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
  return memories.map(cloneMemory);
}

export async function updateMemoryInClient(
  ctx: BotsClientMemoryContext,
  input: {
    scope: MemoryScope;
    memoryId: string;
    content: string;
    botId?: string;
  },
): Promise<MemoryDto> {
  const seqBefore = getMemorySyncSeq(ctx.ws, input.scope, input.botId);
  const { memory } = await ctx.ws.call('memories.update', input);
  if (getMemorySyncSeq(ctx.ws, input.scope, input.botId) === seqBefore) {
    advanceMemorySyncSeq(ctx.ws, input.scope, input.botId);
    const patch = reduceMemoryPatched(
      ctx.getState(),
      memory,
      input.scope,
      input.botId,
    );
    if (Object.keys(patch).length > 0) {
      ctx.updateState(patch);
    }
  }
  return cloneMemory(memory);
}

export async function deleteMemoryInClient(
  ctx: BotsClientMemoryContext,
  input: { scope: MemoryScope; memoryId: string; botId?: string },
): Promise<void> {
  const seqBefore = getMemorySyncSeq(ctx.ws, input.scope, input.botId);
  await ctx.ws.call('memories.delete', input);
  if (getMemorySyncSeq(ctx.ws, input.scope, input.botId) !== seqBefore) {
    return;
  }
  advanceMemorySyncSeq(ctx.ws, input.scope, input.botId);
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
