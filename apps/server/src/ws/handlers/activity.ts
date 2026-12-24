import { ActivityListParamsSchema, type ErrorCode } from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { BotsRepository } from '../../repositories/types.js';

export interface ActivityHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

export async function handleActivityList(
  ctx: ActivityHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ActivityListParamsSchema,
    'Invalid activity.list params',
  );
  if (params === null) {
    return;
  }
  const items = await ctx.repository.listRecentRoutineRunsByUser(
    ctx.conn.userId,
    params?.limit,
    params?.status,
  );
  ctx.reply.ok({ items });
}
