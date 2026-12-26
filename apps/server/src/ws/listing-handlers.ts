import {
  ListingsGetParamsSchema,
  ListingsInstallParamsSchema,
  ListingsListParamsSchema,
  ListingsPreviewParamsSchema,
  ListingsPublishParamsSchema,
  ListingsUnpublishParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import {
  ListingForbiddenError,
  ListingLimitExceededError,
  ListingNotFoundError,
  ListingSecretBlockedError,
  ListingSourceBotNotFoundError,
  SkillLimitExceededError,
  type BotsRepository,
} from '../repositories/types.js';
import { scanListingSnapshot } from '../skills/skill-secret-guard.js';
import type { WsConnectionRegistry } from './connection.js';

export interface ListingHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

export async function handleListingsList(
  ctx: ListingHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ListingsListParamsSchema,
    'Invalid listings.list params',
  );
  if (!params) {
    return;
  }
  const listings = await ctx.repository.listListings();
  ctx.reply.ok({ listings });
}

export async function handleListingsGet(
  ctx: ListingHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ListingsGetParamsSchema,
    'Invalid listings.get params',
  );
  if (!params) {
    return;
  }
  const listing = await ctx.repository.getListingById(params.listingId);
  if (!listing) {
    ctx.reply.error('NOT_FOUND', 'Listing not found');
    return;
  }
  ctx.reply.ok({ listing });
}

export async function handleListingsPreview(
  ctx: ListingHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ListingsPreviewParamsSchema,
    'Invalid listings.preview params',
  );
  if (!params) {
    return;
  }
  try {
    const snapshot = await ctx.repository.previewListing(
      params.botId,
      ctx.conn.userId,
    );
    const safetyFindings = scanListingSnapshot(snapshot);
    ctx.reply.ok({ snapshot, safetyFindings });
  } catch (err) {
    if (err instanceof ListingSourceBotNotFoundError) {
      ctx.reply.error('NOT_FOUND', err.message);
      return;
    }
    throw err;
  }
}

export async function handleListingsPublish(
  ctx: ListingHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ListingsPublishParamsSchema,
    'Invalid listings.publish params',
  );
  if (!params) {
    return;
  }
  try {
    const listing = await ctx.repository.publishListing(
      params.botId,
      ctx.conn.userId,
    );
    ctx.reply.ok({ listing });
  } catch (err) {
    if (err instanceof ListingSourceBotNotFoundError) {
      ctx.reply.error('NOT_FOUND', err.message);
      return;
    }
    if (err instanceof ListingSecretBlockedError) {
      ctx.reply.error('VALIDATION_ERROR', err.message, {
        findings: err.findings,
      });
      return;
    }
    if (err instanceof ListingLimitExceededError) {
      ctx.reply.error('LISTING_LIMIT_EXCEEDED', err.message);
      return;
    }
    throw err;
  }
}

export async function handleListingsUnpublish(
  ctx: ListingHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ListingsUnpublishParamsSchema,
    'Invalid listings.unpublish params',
  );
  if (!params) {
    return;
  }
  try {
    await ctx.repository.unpublishListing(params.listingId, ctx.conn.userId);
    ctx.reply.ok({ deleted: true as const, listingId: params.listingId });
  } catch (err) {
    if (err instanceof ListingNotFoundError) {
      ctx.reply.error('NOT_FOUND', err.message);
      return;
    }
    if (err instanceof ListingForbiddenError) {
      ctx.reply.error('FORBIDDEN', err.message);
      return;
    }
    throw err;
  }
}

export async function handleListingsInstall(
  ctx: ListingHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ListingsInstallParamsSchema,
    'Invalid listings.install params',
  );
  if (!params) {
    return;
  }
  try {
    // State-before-Broadcast: await atomic repository commit and read settled
    // skills list before emitting bots.created / skills.updated frames.
    const result = await ctx.repository.installListing(
      params.listingId,
      ctx.conn.userId,
    );
    const skills =
      result.clonedSkills.length > 0
        ? await ctx.repository.listSkillsByUserId(ctx.conn.userId)
        : null;
    ctx.registry.broadcastToUser(ctx.conn.userId, 'bots.created', {
      bot: result.bot,
    });
    if (skills) {
      ctx.registry.broadcastToUser(ctx.conn.userId, 'skills.updated', {
        skills,
      });
    }
    ctx.reply.ok(result);
  } catch (err) {
    if (err instanceof ListingNotFoundError) {
      ctx.reply.error('NOT_FOUND', err.message);
      return;
    }
    if (err instanceof SkillLimitExceededError) {
      ctx.reply.error('VALIDATION_ERROR', err.message);
      return;
    }
    throw err;
  }
}
