import {
  SkillsDeleteParamsSchema,
  SkillsListParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from './connection.js';

export interface SkillHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly orchestrator?: SessionOrchestrator;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

export async function handleSkillsList(
  ctx: SkillHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SkillsListParamsSchema,
    'Invalid skills.list params',
  );
  if (params === null) {
    return;
  }
  const skills = await ctx.repository.listSkillsByUserId(ctx.conn.userId);
  ctx.reply.ok({ skills });
}

export async function handleSkillsDelete(
  ctx: SkillHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SkillsDeleteParamsSchema,
    'Invalid skills.delete params',
  );
  if (!params) {
    return;
  }

  const { deleted, affectedBotIds } = await ctx.repository.deleteSkill(
    params.skillId,
    ctx.conn.userId,
  );
  if (!deleted) {
    ctx.reply.error('NOT_FOUND', 'Skill not found');
    return;
  }

  // State-before-Broadcast: release affected Bot leases before emitting events.
  if (affectedBotIds.length > 0 && ctx.orchestrator) {
    await Promise.all(
      affectedBotIds.map((botId) => ctx.orchestrator!.releaseLeasesForBot(botId)),
    );
  }

  const [skills, bots] = await Promise.all([
    ctx.repository.listSkillsByUserId(ctx.conn.userId),
    affectedBotIds.length > 0
      ? ctx.repository.listBotsByUserId(ctx.conn.userId)
      : Promise.resolve(null),
  ]);

  ctx.registry.broadcastToUser(ctx.conn.userId, 'skills.updated', { skills });
  if (bots) {
    ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.updated', { bots });
  }
  ctx.reply.ok({ deleted: true as const, skillId: params.skillId });
}
