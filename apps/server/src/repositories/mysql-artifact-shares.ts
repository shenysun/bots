import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type { ArtifactKind, ArtifactShareDto } from '@bots/protocol';
import {
  botsArtifactRevisions,
  botsArtifactShares,
  botsArtifactStates,
  botsArtifacts,
} from '../db/schema.js';
import type {
  CreateOrReplaceShareInput,
  CreateOrReplaceShareResult,
  GetShareResult,
  ResolvedArtifactShare,
  RevokeShareResult,
} from './artifact-types.js';

function mapShareDto(
  row: typeof botsArtifactShares.$inferSelect,
): ArtifactShareDto {
  return {
    artifactId: row.artifactId,
    tokenPrefix: row.tokenPrefix,
    snapshotVersion: row.snapshotVersion,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function getMysqlArtifactShare(
  db: MySql2Database,
  userId: string,
  artifactId: string,
): Promise<GetShareResult> {
  const parentRows = await db
    .select({ id: botsArtifacts.id })
    .from(botsArtifacts)
    .where(
      and(eq(botsArtifacts.id, artifactId), eq(botsArtifacts.userId, userId)),
    )
    .limit(1);
  if (!parentRows[0]) {
    return { status: 'not_found' };
  }

  const shareRows = await db
    .select()
    .from(botsArtifactShares)
    .where(eq(botsArtifactShares.artifactId, artifactId))
    .limit(1);
  const row = shareRows[0];
  return {
    status: 'ok',
    share: row ? mapShareDto(row) : null,
  };
}

export async function createOrReplaceMysqlArtifactShare(
  db: MySql2Database,
  input: CreateOrReplaceShareInput,
): Promise<CreateOrReplaceShareResult> {
  return db.transaction(async (tx) => {
    // Lock parent bots_artifacts row first inside the transaction
    const parentRows = await tx
      .select()
      .from(botsArtifacts)
      .where(
        and(
          eq(botsArtifacts.id, input.artifactId),
          eq(botsArtifacts.userId, input.userId),
        ),
      )
      .for('update')
      .limit(1);
    const parent = parentRows[0];
    if (!parent) {
      return { status: 'not_found' };
    }
    if (parent.kind !== 'html') {
      return { status: 'unsupported_kind', kind: parent.kind as ArtifactKind };
    }

    const revRows = await tx
      .select({ content: botsArtifactRevisions.content })
      .from(botsArtifactRevisions)
      .where(
        and(
          eq(botsArtifactRevisions.artifactId, input.artifactId),
          eq(botsArtifactRevisions.version, parent.currentVersion),
        ),
      )
      .limit(1);
    const stateRows = await tx
      .select({ stateJson: botsArtifactStates.stateJson })
      .from(botsArtifactStates)
      .where(eq(botsArtifactStates.artifactId, input.artifactId))
      .limit(1);

    const snapshotContent = revRows[0]?.content ?? '';
    const snapshotStateJson = stateRows[0]?.stateJson ?? '{}';
    const now = new Date();
    const id = randomUUID();

    await tx
      .delete(botsArtifactShares)
      .where(eq(botsArtifactShares.artifactId, input.artifactId));
    await tx.insert(botsArtifactShares).values({
      id,
      artifactId: input.artifactId,
      userId: input.userId,
      tokenHash: input.tokenHash,
      tokenPrefix: input.tokenPrefix,
      snapshotVersion: parent.currentVersion,
      snapshotContent,
      snapshotStateJson,
      createdAt: now,
    });

    return {
      status: 'ok',
      share: {
        artifactId: input.artifactId,
        tokenPrefix: input.tokenPrefix,
        snapshotVersion: parent.currentVersion,
        createdAt: now.toISOString(),
      },
    };
  });
}

export async function revokeMysqlArtifactShare(
  db: MySql2Database,
  userId: string,
  artifactId: string,
): Promise<RevokeShareResult> {
  return db.transaction(async (tx) => {
    // Lock parent bots_artifacts row first inside the transaction
    const parentRows = await tx
      .select({ id: botsArtifacts.id })
      .from(botsArtifacts)
      .where(
        and(
          eq(botsArtifacts.id, artifactId),
          eq(botsArtifacts.userId, userId),
        ),
      )
      .for('update')
      .limit(1);
    if (!parentRows[0]) {
      return { status: 'not_found' };
    }

    const existingRows = await tx
      .select({ id: botsArtifactShares.id })
      .from(botsArtifactShares)
      .where(eq(botsArtifactShares.artifactId, artifactId))
      .limit(1);
    if (!existingRows[0]) {
      return { status: 'share_not_found' };
    }

    await tx
      .delete(botsArtifactShares)
      .where(eq(botsArtifactShares.artifactId, artifactId));
    return { status: 'ok' };
  });
}

export async function resolveMysqlArtifactShareByTokenHash(
  db: MySql2Database,
  tokenHash: string,
): Promise<ResolvedArtifactShare | null> {
  const rows = await db
    .select()
    .from(botsArtifactShares)
    .where(eq(botsArtifactShares.tokenHash, tokenHash))
    .limit(1);
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    artifactId: row.artifactId,
    userId: row.userId,
    tokenHash: row.tokenHash,
    tokenPrefix: row.tokenPrefix,
    snapshotVersion: row.snapshotVersion,
    snapshotContent: row.snapshotContent,
    snapshotStateJson: row.snapshotStateJson,
    createdAt: row.createdAt.toISOString(),
  };
}
