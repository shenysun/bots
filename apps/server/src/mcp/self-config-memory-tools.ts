import { MemoryScopeSchema } from '@bots/protocol';
import { z } from 'zod';
import type { MemoryProvider } from '../memory/types.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import type { SelfConfigToolResult } from './self-config-mcp.js';

export interface SelfConfigMemoryToolContext {
  readonly userId: string;
  readonly currentBotId: string;
  readonly registry: WsConnectionRegistry;
  readonly memoryProvider?: MemoryProvider;
  readonly guardRoutineWrite?: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<SelfConfigToolResult | null>;
}

export const MemorySearchShape = {
  scope: z.enum(['user', 'bot', 'all']).optional(),
  query: z.string().trim().max(500).optional(),
  limit: z.number().int().min(1).max(50).optional(),
};

export const MemorySaveShape = {
  scope: MemoryScopeSchema,
  content: z.string().trim().min(1).max(2_000),
  category: z.string().trim().min(1).max(64).optional(),
};

export const MemoryDeleteShape = {
  scope: MemoryScopeSchema,
  memoryId: z.string().trim().min(1).max(128),
};

const MemorySearchSchema = z.object(MemorySearchShape);
const MemorySaveSchema = z.object(MemorySaveShape);
const MemoryDeleteSchema = z.object(MemoryDeleteShape);

function unavailableResult(): SelfConfigToolResult {
  return {
    ok: false,
    code: 'MEMORY_UNAVAILABLE',
    message: 'Memory service is currently disabled on this server.',
  };
}

async function broadcastScopeMemories(
  ctx: SelfConfigMemoryToolContext,
  scope: 'user' | 'bot',
): Promise<void> {
  if (!ctx.memoryProvider || ctx.memoryProvider.kind === 'disabled') {
    return;
  }
  const botId = scope === 'bot' ? ctx.currentBotId : null;
  const memories = await ctx.memoryProvider.list({
    userId: ctx.userId,
    scope,
    ...(botId ? { botId } : {}),
  });
  ctx.registry.broadcastToUser(ctx.userId, 'memories.updated', {
    scope,
    botId,
    memories,
  });
}

export async function handleMemorySearch(
  rawArgs: unknown,
  ctx: SelfConfigMemoryToolContext,
): Promise<SelfConfigToolResult> {
  if (!ctx.memoryProvider || ctx.memoryProvider.kind === 'disabled') {
    return unavailableResult();
  }
  const parsed = MemorySearchSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const scope = parsed.data.scope ?? 'all';
  const query = parsed.data.query ?? '';
  const limit = parsed.data.limit ?? 15;

  const [userMemories, botMemories] = await Promise.all([
    scope === 'user' || scope === 'all'
      ? query
        ? ctx.memoryProvider.search(
            { userId: ctx.userId, scope: 'user' },
            query,
            { limit },
          )
        : ctx.memoryProvider.list({ userId: ctx.userId, scope: 'user' }, { limit })
      : Promise.resolve([]),
    scope === 'bot' || scope === 'all'
      ? query
        ? ctx.memoryProvider.search(
            { userId: ctx.userId, scope: 'bot', botId: ctx.currentBotId },
            query,
            { limit },
          )
        : ctx.memoryProvider.list(
            { userId: ctx.userId, scope: 'bot', botId: ctx.currentBotId },
            { limit },
          )
      : Promise.resolve([]),
  ]);

  const memories = [...userMemories, ...botMemories];
  return {
    ok: true,
    code: 'MEMORIES_LISTED',
    message: `Found ${memories.length} memory item(s).`,
    data: { memories, userMemories, botMemories },
  };
}

export async function handleMemorySave(
  rawArgs: unknown,
  ctx: SelfConfigMemoryToolContext,
): Promise<SelfConfigToolResult> {
  if (!ctx.memoryProvider || ctx.memoryProvider.kind === 'disabled') {
    return unavailableResult();
  }
  const parsed = MemorySaveSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const { scope, content, category } = parsed.data;
  if (scope === 'user') {
    const blocked = await ctx.guardRoutineWrite?.('memory_save', parsed.data);
    if (blocked) {
      return blocked;
    }
  }
  const saved = await ctx.memoryProvider.save(
    {
      userId: ctx.userId,
      scope,
      ...(scope === 'bot' ? { botId: ctx.currentBotId } : {}),
    },
    content,
    category ? { category } : undefined,
  );
  await broadcastScopeMemories(ctx, scope);
  return {
    ok: true,
    code: 'MEMORY_SAVED',
    message: `Saved ${scope === 'user' ? 'User Memory' : 'Bot Memory'}.`,
    data: { memories: saved },
  };
}

export async function handleMemoryDelete(
  rawArgs: unknown,
  ctx: SelfConfigMemoryToolContext,
): Promise<SelfConfigToolResult> {
  if (!ctx.memoryProvider || ctx.memoryProvider.kind === 'disabled') {
    return unavailableResult();
  }
  const parsed = MemoryDeleteSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const { scope, memoryId } = parsed.data;
  if (scope === 'user') {
    const blocked = await ctx.guardRoutineWrite?.('memory_delete', parsed.data);
    if (blocked) {
      return blocked;
    }
  }
  const deleted = await ctx.memoryProvider.delete(
    {
      userId: ctx.userId,
      scope,
      ...(scope === 'bot' ? { botId: ctx.currentBotId } : {}),
    },
    memoryId,
  );
  if (!deleted) {
    return {
      ok: false,
      code: 'MEMORY_NOT_FOUND',
      message: `Memory not found: ${memoryId}`,
    };
  }
  await broadcastScopeMemories(ctx, scope);
  return {
    ok: true,
    code: 'MEMORY_DELETED',
    message: `Deleted ${scope === 'user' ? 'User Memory' : 'Bot Memory'} (${memoryId}).`,
    data: { memoryId, scope },
  };
}
