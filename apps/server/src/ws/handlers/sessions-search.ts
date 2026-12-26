import {
  SessionsSearchParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { BotsRepository } from '../../repositories/types.js';
import { searchUserSessions } from '../../transcript/session-search.js';

export interface SessionsSearchHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(
      schema: S,
      message: string,
    ): S['_output'] | null;
  };
}

export async function handleSessionsSearch(
  ctx: SessionsSearchHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SessionsSearchParamsSchema,
    'Invalid sessions.search params',
  );
  if (!params) {
    return;
  }
  const result = await searchUserSessions(
    ctx.repository,
    ctx.conn.userId,
    params.query,
  );
  ctx.reply.ok(result);
}

export const sessionsSearchRequestHandlers = {
  'sessions.search': (_req: unknown, ctx: SessionsSearchHandlerContext) =>
    handleSessionsSearch(ctx),
};
