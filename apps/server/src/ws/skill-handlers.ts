import {
  SkillsCreateParamsSchema,
  SkillsDeleteParamsSchema,
  SkillsDraftFromSessionParamsSchema,
  SkillsListParamsSchema,
  type ChatMessageDto,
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
  SKILL_DRAFT_TIMEOUT_MS,
  SkillDraftMalformedError,
  SkillDraftUnavailableError,
  buildTranscriptExcerpt,
  normalizeDraft,
  type SkillDraftGenerator,
} from '../skills/skill-drafter.js';
import {
  MissingMountedBotsError,
  SkillSecretBlockedError,
  broadcastSkillMutation,
  createSkillWithGuard,
} from '../skills/skill-mutation.js';
import { mergeSkillSafetyFindings } from '../skills/skill-secret-guard.js';
import type { ActiveConnection, WsConnectionRegistry } from './connection.js';

export interface SkillHandlerContext {
  readonly conn: Pick<ActiveConnection, 'userId' | 'socket'>;
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly orchestrator?: SessionOrchestrator;
  readonly skillDraftGenerator?: SkillDraftGenerator;
  readonly skillDraftTimeoutMs?: number;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

// Per-instance single-flight lock scoped to each server's WsConnectionRegistry.
const inFlightDraftsByRegistry = new WeakMap<WsConnectionRegistry, Set<string>>();

function getInFlightDrafts(registry: WsConnectionRegistry): Set<string> {
  let set = inFlightDraftsByRegistry.get(registry);
  if (!set) {
    set = new Set<string>();
    inFlightDraftsByRegistry.set(registry, set);
  }
  return set;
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

export async function handleSkillsDraftFromSession(
  ctx: SkillHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    SkillsDraftFromSessionParamsSchema,
    'Invalid skills.draftFromSession params',
  );
  if (!params) {
    return;
  }
  if (!ctx.orchestrator) {
    ctx.reply.error('INTERNAL_ERROR', 'Session orchestrator unavailable');
    return;
  }
  if (!ctx.skillDraftGenerator) {
    ctx.reply.error('SERVICE_UNAVAILABLE', 'Skill drafting is unavailable');
    return;
  }

  const inFlight = getInFlightDrafts(ctx.registry);
  if (inFlight.has(ctx.conn.userId)) {
    ctx.reply.error(
      'RATE_LIMITED',
      'A skill draft is already in progress. Please wait for it to finish.',
    );
    return;
  }
  inFlight.add(ctx.conn.userId);

  const controller = new AbortController();
  let timedOut = false;
  let clientClosed = ctx.conn.socket.readyState !== ctx.conn.socket.OPEN;
  const onSocketClose = () => {
    clientClosed = true;
    controller.abort();
  };
  if (clientClosed) {
    controller.abort();
  } else {
    ctx.conn.socket.once('close', onSocketClose);
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ctx.skillDraftTimeoutMs ?? SKILL_DRAFT_TIMEOUT_MS);
  timer.unref?.();

  try {
    if (clientClosed) {
      return;
    }

    let settledMessages: ChatMessageDto[] = [];
    const delivered = await ctx.orchestrator.deliverSessionMessages(
      params.sessionId,
      ctx.conn.userId,
      (messages) => {
        settledMessages = messages;
      },
    );
    if (!delivered) {
      ctx.reply.error('NOT_FOUND', 'Session not found');
      return;
    }
    if (settledMessages.length === 0) {
      ctx.reply.error(
        'VALIDATION_ERROR',
        'Session has no settled messages to draft a skill from',
      );
      return;
    }

    const bots = await ctx.repository.listBotsByUserId(ctx.conn.userId);
    const botNames = new Map(bots.map((bot) => [bot.id, bot.name]));
    const excerpt = buildTranscriptExcerpt(settledMessages, botNames);

    const rawDraft = await ctx.skillDraftGenerator.generate({
      transcript: excerpt.text,
      ...(params.focusHint ? { focusHint: params.focusHint } : {}),
      signal: controller.signal,
    });
    if (clientClosed || ctx.conn.socket.readyState !== ctx.conn.socket.OPEN) {
      return;
    }

    const existingSkills = await ctx.repository.listSkillsByUserId(
      ctx.conn.userId,
    );
    const activeSlugs = new Set(existingSkills.map((skill) => skill.slug));
    const normalized = normalizeDraft(rawDraft, activeSlugs);
    const redactions = mergeSkillSafetyFindings([
      ...excerpt.redactions,
      ...normalized.redactions,
    ]);

    ctx.reply.ok({
      draft: normalized.draft,
      redactions,
      warnings: normalized.warnings,
      sourceMessageCount: excerpt.sourceMessageCount,
      truncated: excerpt.truncated,
    });
  } catch (err) {
    if (clientClosed) {
      return;
    }
    if (timedOut) {
      ctx.reply.error('REQUEST_TIMEOUT', 'Skill draft generation timed out');
      return;
    }
    if (err instanceof SkillDraftUnavailableError) {
      ctx.reply.error('SERVICE_UNAVAILABLE', err.message);
      return;
    }
    if (err instanceof SkillDraftMalformedError) {
      ctx.reply.error('INTERNAL_ERROR', err.message);
      return;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    ctx.conn.socket.off('close', onSocketClose);
    inFlight.delete(ctx.conn.userId);
  }
}

export const skillRequestHandlers = {
  'skills.list': (_req: unknown, ctx: SkillHandlerContext) =>
    handleSkillsList(ctx),
  'skills.create': (_req: unknown, ctx: SkillHandlerContext) =>
    handleSkillsCreate(ctx),
  'skills.delete': (_req: unknown, ctx: SkillHandlerContext) =>
    handleSkillsDelete(ctx),
  'skills.draftFromSession': (_req: unknown, ctx: SkillHandlerContext) =>
    handleSkillsDraftFromSession(ctx),
};
