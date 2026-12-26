import {
  SessionsArchiveParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import {
  DefaultBotProtectedError,
  type BotsRepository,
} from '../../repositories/types.js';
import type { WsConnectionRegistry } from '../connection.js';

export interface SessionsArchiveHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(
      schema: S,
      message: string,
    ): S['_output'] | null;
  };
}

export async function handleSessionsArchive(
  ctx: SessionsArchiveHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SessionsArchiveParamsSchema,
    'Invalid sessions.archive params',
  );
  if (!params) {
    return;
  }

  let updatedBot = null;
  try {
    updatedBot = await ctx.repository.setBotArchived(
      params.sessionId,
      ctx.conn.userId,
      params.archived,
    );
  } catch (err) {
    if (err instanceof DefaultBotProtectedError) {
      ctx.reply.error('FORBIDDEN', err.message);
      return;
    }
    throw err;
  }

  if (updatedBot) {
    const bots = await ctx.repository.listBotsByUserId(ctx.conn.userId);
    ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.updated', { bots });
    ctx.reply.ok({
      sessionId: updatedBot.id,
      kind: 'bot' as const,
      archivedAt: updatedBot.archivedAt ?? null,
    });
    return;
  }

  const updatedGroup = await ctx.repository.setGroupArchived(
    params.sessionId,
    ctx.conn.userId,
    params.archived,
  );
  if (updatedGroup) {
    ctx.registry.broadcastToUser(ctx.conn.userId, 'groups.updated', {
      group: updatedGroup,
    });
    ctx.reply.ok({
      sessionId: updatedGroup.id,
      kind: 'group' as const,
      archivedAt: updatedGroup.archivedAt ?? null,
    });
    return;
  }

  ctx.reply.error('NOT_FOUND', 'Session not found');
}

export const sessionsArchiveRequestHandlers = {
  'sessions.archive': (_req: unknown, ctx: SessionsArchiveHandlerContext) =>
    handleSessionsArchive(ctx),
};
