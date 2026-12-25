import {
  MemoriesDeleteParamsSchema,
  MemoriesListParamsSchema,
  MemoriesUpdateParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { MemoryProvider } from '../memory/types.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from './connection.js';

export interface MemoryHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly memoryProvider?: MemoryProvider;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

export async function handleMemoriesList(
  ctx: MemoryHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    MemoriesListParamsSchema,
    'Invalid memories.list params',
  );
  if (!params) {
    return;
  }
  const provider = ctx.memoryProvider;
  if (!provider || provider.kind === 'disabled') {
    ctx.reply.ok({ memories: [] });
    return;
  }

  if (params.scope === 'bot') {
    if (!params.botId) {
      ctx.reply.error('VALIDATION_ERROR', 'botId is required for bot memories');
      return;
    }
    const bot = await ctx.repository.findBotByIdForUser(
      params.botId,
      ctx.conn.userId,
    );
    if (!bot) {
      ctx.reply.error('NOT_FOUND', 'Bot not found');
      return;
    }
    const memories = await provider.list({
      userId: ctx.conn.userId,
      scope: 'bot',
      botId: params.botId,
    });
    ctx.reply.ok({ memories });
    return;
  }

  const userMemories = await provider.list({
    userId: ctx.conn.userId,
    scope: 'user',
  });
  if (params.scope === 'user' || !params.botId) {
    ctx.reply.ok({ memories: userMemories });
    return;
  }
  const bot = await ctx.repository.findBotByIdForUser(
    params.botId,
    ctx.conn.userId,
  );
  if (!bot) {
    ctx.reply.ok({ memories: userMemories });
    return;
  }
  const botMemories = await provider.list({
    userId: ctx.conn.userId,
    scope: 'bot',
    botId: params.botId,
  });
  ctx.reply.ok({ memories: [...userMemories, ...botMemories] });
}

export async function handleMemoriesDelete(
  ctx: MemoryHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    MemoriesDeleteParamsSchema,
    'Invalid memories.delete params',
  );
  if (!params) {
    return;
  }
  const provider = ctx.memoryProvider;
  if (!provider || provider.kind === 'disabled') {
    ctx.reply.error('NOT_FOUND', 'Memory not found');
    return;
  }
  if (params.scope === 'bot') {
    if (!params.botId) {
      ctx.reply.error(
        'VALIDATION_ERROR',
        'botId is required to delete a bot memory',
      );
      return;
    }
    const bot = await ctx.repository.findBotByIdForUser(
      params.botId,
      ctx.conn.userId,
    );
    if (!bot) {
      ctx.reply.error('NOT_FOUND', 'Bot not found');
      return;
    }
  }

  const target = {
    userId: ctx.conn.userId,
    scope: params.scope,
    ...(params.scope === 'bot' && params.botId ? { botId: params.botId } : {}),
  };
  const deleted = await provider.delete(target, params.memoryId);
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Memory not found');
    return;
  }
  const updatedMemories = await provider.list(target);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'memories.updated', {
    scope: params.scope,
    botId: params.scope === 'bot' ? (params.botId ?? null) : null,
    memories: updatedMemories,
  });
  ctx.reply.ok({ deleted: true as const, memoryId: params.memoryId });
}

export async function handleMemoriesUpdate(
  ctx: MemoryHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    MemoriesUpdateParamsSchema,
    'Invalid memories.update params',
  );
  if (!params) {
    return;
  }
  const provider = ctx.memoryProvider;
  if (!provider || provider.kind === 'disabled') {
    ctx.reply.error('NOT_FOUND', 'Memory not found');
    return;
  }
  if (params.scope === 'bot') {
    if (!params.botId) {
      ctx.reply.error(
        'VALIDATION_ERROR',
        'botId is required to update a bot memory',
      );
      return;
    }
    const bot = await ctx.repository.findBotByIdForUser(
      params.botId,
      ctx.conn.userId,
    );
    if (!bot) {
      ctx.reply.error('NOT_FOUND', 'Bot not found');
      return;
    }
  }

  const target = {
    userId: ctx.conn.userId,
    scope: params.scope,
    ...(params.scope === 'bot' && params.botId ? { botId: params.botId } : {}),
  };
  const updated = await provider.update(target, params.memoryId, params.content);
  if (!updated) {
    ctx.reply.error('NOT_FOUND', 'Memory not found');
    return;
  }
  const updatedMemories = await provider.list(target);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'memories.updated', {
    scope: params.scope,
    botId: params.scope === 'bot' ? (params.botId ?? null) : null,
    memories: updatedMemories,
  });
  ctx.reply.ok({ memory: updated });
}
