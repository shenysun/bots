import {
  MemoriesDeleteParamsSchema,
  MemoriesListParamsSchema,
  MemoriesUpdateParamsSchema,
  type ErrorCode,
  type MemoryScope,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { MemoryProvider, MemoryScopeTarget } from '../memory/types.js';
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

async function resolveWritableMemoryTarget(
  ctx: MemoryHandlerContext,
  scope: MemoryScope,
  botId: string | undefined,
  action: 'delete' | 'update',
): Promise<{ provider: MemoryProvider; target: MemoryScopeTarget } | null> {
  const provider = ctx.memoryProvider;
  if (!provider || provider.kind === 'disabled') {
    ctx.reply.error('NOT_FOUND', 'Memory not found');
    return null;
  }
  if (scope === 'bot') {
    if (!botId) {
      ctx.reply.error(
        'VALIDATION_ERROR',
        `botId is required to ${action} a bot memory`,
      );
      return null;
    }
    const bot = await ctx.repository.findBotByIdForUser(botId, ctx.conn.userId);
    if (!bot) {
      ctx.reply.error('NOT_FOUND', 'Bot not found');
      return null;
    }
  }
  return {
    provider,
    target: {
      userId: ctx.conn.userId,
      scope,
      ...(scope === 'bot' && botId ? { botId } : {}),
    },
  };
}

async function broadcastUpdatedMemories(
  ctx: MemoryHandlerContext,
  provider: MemoryProvider,
  target: MemoryScopeTarget,
): Promise<void> {
  const memories = await provider.list(target);
  ctx.registry.broadcastToUser(ctx.conn.userId, 'memories.updated', {
    scope: target.scope,
    botId: target.scope === 'bot' ? (target.botId ?? null) : null,
    memories,
  });
}

export async function handleMemoriesDelete(
  ctx: MemoryHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    MemoriesDeleteParamsSchema,
    'Invalid memories.delete params',
  );
  if (!params) return;
  const resolved = await resolveWritableMemoryTarget(
    ctx,
    params.scope,
    params.botId,
    'delete',
  );
  if (!resolved) return;
  const deleted = await resolved.provider.delete(resolved.target, params.memoryId);
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Memory not found');
    return;
  }
  await broadcastUpdatedMemories(ctx, resolved.provider, resolved.target);
  ctx.reply.ok({ deleted: true as const, memoryId: params.memoryId });
}

export async function handleMemoriesUpdate(
  ctx: MemoryHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    MemoriesUpdateParamsSchema,
    'Invalid memories.update params',
  );
  if (!params) return;
  const resolved = await resolveWritableMemoryTarget(
    ctx,
    params.scope,
    params.botId,
    'update',
  );
  if (!resolved) return;
  const updated = await resolved.provider.update(
    resolved.target,
    params.memoryId,
    params.content,
  );
  if (!updated) {
    ctx.reply.error('NOT_FOUND', 'Memory not found');
    return;
  }
  await broadcastUpdatedMemories(ctx, resolved.provider, resolved.target);
  ctx.reply.ok({ memory: updated });
}
