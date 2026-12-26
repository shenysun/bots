import {
  SkillsCreateParamsSchema,
  SkillsDeleteParamsSchema,
  SkillsListParamsSchema,
  type ErrorCode,
  type SkillDto,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { SessionOrchestrator } from '../orchestrator/session-orchestrator.js';
import {
  DuplicateSkillSlugError,
  SkillLimitExceededError,
  SkillValidationError,
  type BotsRepository,
} from '../repositories/types.js';
import {
  MissingMountedBotsError,
  SkillSecretBlockedError,
  broadcastSkillMutation,
  createSkillWithGuard,
} from '../skills/skill-mutation.js';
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

export async function handleSkillsCreate(
  ctx: SkillHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SkillsCreateParamsSchema,
    'Invalid skills.create params',
  );
  if (!params) {
    return;
  }

  let skill: SkillDto;
  try {
    skill = await createSkillWithGuard(
      {
        userId: ctx.conn.userId,
        name: params.name,
        slug: params.slug,
        description: params.description,
        content: params.content,
        mountBotIds: params.mountBotIds ?? [],
      },
      ctx.repository,
    );
  } catch (err) {
    if (err instanceof MissingMountedBotsError) {
      ctx.reply.error('NOT_FOUND', err.message);
      return;
    }
    if (err instanceof DuplicateSkillSlugError) {
      ctx.reply.error('CONFLICT', err.message);
      return;
    }
    if (err instanceof SkillSecretBlockedError) {
      ctx.reply.error('VALIDATION_ERROR', err.message, {
        findings: err.findings,
      });
      return;
    }
    if (
      err instanceof SkillValidationError ||
      err instanceof SkillLimitExceededError
    ) {
      ctx.reply.error('VALIDATION_ERROR', err.message);
      return;
    }
    throw err;
  }

  await broadcastSkillMutation({
    userId: ctx.conn.userId,
    repository: ctx.repository,
    registry: ctx.registry,
    affectedBotIds: skill.mountedBotIds,
    broadcastBots: skill.mountedBotIds.length > 0,
    releaseBotLease: ctx.orchestrator
      ? (botId) => ctx.orchestrator!.releaseLeasesForBot(botId)
      : undefined,
  });

  ctx.reply.ok({ skill });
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

  await broadcastSkillMutation({
    userId: ctx.conn.userId,
    repository: ctx.repository,
    registry: ctx.registry,
    affectedBotIds,
    broadcastBots: affectedBotIds.length > 0,
    releaseBotLease: ctx.orchestrator
      ? (botId) => ctx.orchestrator!.releaseLeasesForBot(botId)
      : undefined,
  });

  ctx.reply.ok({ deleted: true as const, skillId: params.skillId });
}

export const skillRequestHandlers = {
  'skills.list': (_req: unknown, ctx: SkillHandlerContext) =>
    handleSkillsList(ctx),
  'skills.create': (_req: unknown, ctx: SkillHandlerContext) =>
    handleSkillsCreate(ctx),
  'skills.delete': (_req: unknown, ctx: SkillHandlerContext) =>
    handleSkillsDelete(ctx),
};
