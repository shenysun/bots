import {
  ArtifactsDeleteParamsSchema,
  ArtifactsGetParamsSchema,
  ArtifactsListParamsSchema,
  ArtifactsPinParamsSchema,
  ArtifactsShareCreateParamsSchema,
  ArtifactsShareGetParamsSchema,
  ArtifactsShareRevokeParamsSchema,
  ArtifactsStateGetParamsSchema,
  ArtifactsStatePatchParamsSchema,
  type ErrorCode,
} from '@bots/protocol';
import type { ZodTypeAny } from 'zod';
import {
  buildArtifactShareUrl,
  generateArtifactShareToken,
} from '../artifacts/share-token.js';
import type { BotsRepository } from '../repositories/types.js';
import type { WsConnectionRegistry } from './connection.js';

export interface ArtifactHandlerContext {
  readonly conn: { readonly userId: string };
  readonly repository: BotsRepository;
  readonly registry: WsConnectionRegistry;
  readonly buildArtifactShareUrlForToken?: (token: string) => string;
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

export async function handleArtifactsStateGet(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsStateGetParamsSchema,
    'Invalid artifacts.state.get params',
  );
  if (!params) {
    return;
  }
  const state = await ctx.repository.getArtifactState(
    ctx.conn.userId,
    params.artifactId,
  );
  if (!state) {
    ctx.reply.error('ARTIFACT_NOT_FOUND', 'Artifact not found');
    return;
  }
  ctx.reply.ok({ state });
}

export async function handleArtifactsStatePatch(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsStatePatchParamsSchema,
    'Invalid artifacts.state.patch params',
  );
  if (!params) {
    return;
  }
  const result = await ctx.repository.patchArtifactState({
    userId: ctx.conn.userId,
    artifactId: params.artifactId,
    patch: params.patch,
    expectedVersion: params.expectedVersion,
    updatedBy: ctx.conn.userId,
  });
  if (result.status === 'not_found') {
    ctx.reply.error('ARTIFACT_NOT_FOUND', 'Artifact not found');
    return;
  }
  if (result.status === 'conflict') {
    ctx.reply.error(
      'ARTIFACT_STATE_CONFLICT',
      'Artifact state version conflict',
      {
        version: result.current.version,
        state: result.current.state,
      },
    );
    return;
  }
  if (result.status === 'too_large') {
    ctx.reply.error('ARTIFACT_STATE_TOO_LARGE', result.message);
    return;
  }
  if (result.status === 'invalid') {
    ctx.reply.error('ARTIFACT_STATE_INVALID', result.message);
    return;
  }
  // State-before-Broadcast: emit state-only update (no sourceSessionId/runId) after DB settles
  ctx.registry.broadcastToUser(ctx.conn.userId, 'artifacts.state.updated', {
    state: result.state,
  });
  ctx.reply.ok({ state: result.state });
}

export async function handleArtifactsShareGet(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsShareGetParamsSchema,
    'Invalid artifacts.share.get params',
  );
  if (!params) {
    return;
  }
  const result = await ctx.repository.getShare(
    ctx.conn.userId,
    params.artifactId,
  );
  if (result.status === 'not_found') {
    ctx.reply.error('ARTIFACT_NOT_FOUND', 'Artifact not found');
    return;
  }
  ctx.reply.ok({ share: result.share });
}

export async function handleArtifactsShareCreate(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsShareCreateParamsSchema,
    'Invalid artifacts.share.create params',
  );
  if (!params) {
    return;
  }
  const generated = generateArtifactShareToken();
  const result = await ctx.repository.createOrReplaceShare({
    userId: ctx.conn.userId,
    artifactId: params.artifactId,
    tokenHash: generated.tokenHash,
    tokenPrefix: generated.tokenPrefix,
  });
  if (result.status === 'not_found') {
    ctx.reply.error('ARTIFACT_NOT_FOUND', 'Artifact not found');
    return;
  }
  if (result.status === 'unsupported_kind') {
    ctx.reply.error(
      'ARTIFACT_SHARE_UNSUPPORTED_KIND',
      `Sharing is only supported for html artifacts (got ${result.kind})`,
    );
    return;
  }
  const url = ctx.buildArtifactShareUrlForToken
    ? ctx.buildArtifactShareUrlForToken(generated.token)
    : buildArtifactShareUrl(generated.token);
  ctx.reply.ok({ share: result.share, url });
}

export async function handleArtifactsShareRevoke(
  ctx: ArtifactHandlerContext,
): Promise<void> {
  const params = ctx.reply.params(
    ArtifactsShareRevokeParamsSchema,
    'Invalid artifacts.share.revoke params',
  );
  if (!params) {
    return;
  }
  const result = await ctx.repository.revokeShare(
    ctx.conn.userId,
    params.artifactId,
  );
  if (result.status === 'not_found') {
    ctx.reply.error('ARTIFACT_NOT_FOUND', 'Artifact not found');
    return;
  }
  if (result.status === 'share_not_found') {
    ctx.reply.error('ARTIFACT_SHARE_NOT_FOUND', 'Share link not found');
    return;
  }
  ctx.reply.ok({ revoked: true as const, artifactId: params.artifactId });
}
