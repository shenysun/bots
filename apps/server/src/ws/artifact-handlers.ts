import {
  ArtifactsDeleteParamsSchema,
  ArtifactsGetParamsSchema,
  ArtifactsListParamsSchema,
  ArtifactsPinParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from './connection.js';

export interface ArtifactHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly reply: {
    ok(data: unknown): void;
    error(code: ErrorCode, message: string, details?: unknown): void;
    params<S extends ZodTypeAny>(schema: S, message: string): S['_output'] | null;
  };
}

export async function handleArtifactsList(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsListParamsSchema,
    'Invalid artifacts.list params',
  );
  if (!params) {
    return;
  }
  const artifacts = await ctx.repository.listArtifactsByUserId(
    ctx.conn.userId,
    { pinnedOnly: params.pinnedOnly },
  );
  ctx.reply.ok({ artifacts });
}

export async function handleArtifactsGet(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsGetParamsSchema,
    'Invalid artifacts.get params',
  );
  if (!params) {
    return;
  }
  const result = await ctx.repository.getArtifactForUser(
    ctx.conn.userId,
    params.artifactId,
    params.version,
  );
  if (result.status === 'not_found') {
    ctx.reply.error('ARTIFACT_NOT_FOUND', 'Artifact not found');
    return;
  }
  if (result.status === 'version_not_found') {
    ctx.reply.error(
      'ARTIFACT_VERSION_NOT_FOUND',
      'Artifact revision not found',
      { availableVersions: result.availableVersions },
    );
    return;
  }
  ctx.reply.ok(result.detail);
}

export async function handleArtifactsPin(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsPinParamsSchema,
    'Invalid artifacts.pin params',
  );
  if (!params) {
    return;
  }
  const artifact = await ctx.repository.setArtifactPinned(
    ctx.conn.userId,
    params.artifactId,
    params.pinned,
  );
  if (!artifact) {
    ctx.reply.error('ARTIFACT_NOT_FOUND', 'Artifact not found');
    return;
  }
  // State-before-Broadcast: emit metadata-only update after DB mutation settles
  ctx.registry.broadcastToUser(ctx.conn.userId, 'artifacts.updated', {
    artifact,
  });
  ctx.reply.ok({ artifact });
}

export async function handleArtifactsDelete(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsDeleteParamsSchema,
    'Invalid artifacts.delete params',
  );
  if (!params) {
    return;
  }
  const deleted = await ctx.repository.deleteArtifactForUser(
    ctx.conn.userId,
    params.artifactId,
  );
  if (!deleted) {
    ctx.reply.error('ARTIFACT_NOT_FOUND', 'Artifact not found');
    return;
  }
  // State-before-Broadcast: emit delete event after DB mutation settles
  ctx.registry.broadcastToUser(ctx.conn.userId, 'artifacts.deleted', {
    artifactId: params.artifactId,
  });
  ctx.reply.ok({ deleted: true as const, artifactId: params.artifactId });
}
